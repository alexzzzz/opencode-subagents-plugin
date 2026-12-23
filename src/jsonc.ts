import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  type FormattingOptions,
  type Node,
  type ParseError,
  type ParseOptions,
} from "jsonc-parser"
import type { AgentProfile, PermissionEffect, PermissionRule } from "./types.ts"
import {
  builtinMode,
  caseOnlyAgentIDMessage,
  findSubagentPermissionReferences,
  isCaseOnlyAgentIDChange,
  permissionRulesEqual,
  samePermissionRule,
} from "./identity.ts"

export type JsonPath = (string | number)[]

export type ParsedDocument = {
  value: unknown
  errors: ParseError[]
}

const JSONC_PARSE_OPTIONS: ParseOptions = {
  allowTrailingComma: true,
  disallowComments: false,
  allowEmptyContent: true,
}

const BOM = "\uFEFF"

function splitBom(text: string): { body: string; bom: boolean } {
  return text.startsWith(BOM) ? { body: text.slice(1), bom: true } : { body: text, bom: false }
}

function joinBom(text: string, bom: boolean): string {
  return bom ? BOM + text : text
}

export function parseJsonc(text: string): ParsedDocument {
  const errors: ParseError[] = []
  const { body } = splitBom(text)
  const value = parse(body, errors, JSONC_PARSE_OPTIONS)
  return { value, errors }
}

export function parseJsoncStrict(text: string): unknown {
  const parsed = parseJsonc(text)
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0]!
    throw new Error(`JSONC parse error at offset ${first.offset}: ${first.error}`)
  }
  return parsed.value
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function normalizePermissionRules(value: unknown): PermissionRule[] {
  if (!Array.isArray(value)) return []
  const rules: PermissionRule[] = []
  for (const item of value) {
    if (!isPlainObject(item)) continue
    if (typeof item.action !== "string" || typeof item.resource !== "string") continue
    if (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") continue
    rules.push({ action: item.action, resource: item.resource, effect: item.effect as PermissionEffect })
  }
  return rules
}

export function findAgentKey(document: unknown, id: string): string | null {
  const agents = isPlainObject(document) ? document.agents : undefined
  if (!isPlainObject(agents)) return null
  const target = id.toLowerCase()
  for (const key of Object.keys(agents)) {
    if (key.toLowerCase() === target) return key
  }
  return null
}

export function getAgentEntry(document: unknown, id: string): { key: string; entry: Record<string, unknown> } | null {
  const key = findAgentKey(document, id)
  if (key === null) return null
  const agents = (document as Record<string, unknown>).agents as Record<string, unknown>
  const entry = agents[key]
  return isPlainObject(entry) ? { key, entry } : null
}

export function detectFormatting(text: string): FormattingOptions {
  const eol = text.includes("\r\n") ? "\r\n" : "\n"
  const indented = text.match(/^(?:\r?\n)?([ \t]+)"/m)
  if (!indented) return { insertSpaces: true, tabSize: 2, eol }
  const whitespace = indented[1]!
  if (whitespace.startsWith("\t")) return { insertSpaces: false, tabSize: 1, eol }
  return { insertSpaces: true, tabSize: whitespace.length, eol }
}

export type ApplyAgentEditInput = {
  text: string
  profile: AgentProfile
  /** Exact ID of the entry being edited, or null when creating. */
  originalId: string | null
  /** Update exact action "subagent" references when the ID changes. */
  updateReferences?: boolean
}

export type ApplyAgentEditResult = {
  text: string
  before: unknown
  after: unknown
  changedPaths: JsonPath[]
  targetKey: string
}

export function applyAgentEdit(input: ApplyAgentEditInput): ApplyAgentEditResult {
  const { body: inputText, bom } = splitBom(input.text)
  const before = parseJsoncStrict(inputText)
  const formatting = detectFormatting(inputText)
  let text = inputText
  const referencePaths: JsonPath[] = []

  const existing = input.originalId === null ? null : getAgentEntry(before, input.originalId)
  if (existing !== null && isCaseOnlyAgentIDChange(input.profile.id, existing.key)) {
    throw new Error(caseOnlyAgentIDMessage(existing.key))
  }
  const renaming = existing !== null && existing.key.toLowerCase() !== input.profile.id.toLowerCase()
  const creating = existing === null
  const targetMode = builtinMode(input.profile.id)
  let change: AgentChange

  if (creating && input.originalId !== null) {
    throw new Error(`Agent "${input.originalId}" was not found in the target document.`)
  }

  if (creating) {
    const entry = buildNewEntry(input.profile, targetMode)
    text = applyModify(text, ["agents", input.profile.id], entry, formatting)
    change = { kind: "create", targetKey: input.profile.id }
  } else if (renaming) {
    text = applyEntryFields(text, existing, input.profile, formatting)
    text = applyModify(text, ["agents", existing.key, "mode"], targetMode, formatting)
    // Rename the key token in source instead of rebuilding the entry from a
    // plain object, so comments and layout inside the entry survive.
    text = renameAgentKeyByRange(text, existing.key, input.profile.id)
    change = { kind: "rename", oldKey: existing.key, newKey: input.profile.id, referencePaths }
  } else {
    text = applyEntryFields(text, existing, input.profile, formatting)
    change = { kind: "edit", targetKey: existing.key }
  }

  if (renaming && input.updateReferences !== false && input.originalId !== null) {
    const current = parseJsoncStrict(text)
    const references = findSubagentPermissionReferences(current, input.originalId)
    for (const reference of references) {
      text = applyModify(text, reference.path, input.profile.id, formatting)
      referencePaths.push(reference.path)
    }
  }

  const after = parseJsoncStrict(text)
  const changedPaths = assertOnlyIntendedAgentChanges(before, after, change)

  const targetKey = findAgentKey(after, input.profile.id)
  if (targetKey === null) throw new Error(`Agent "${input.profile.id}" was not written to the target document.`)
  return { text: joinBom(text, bom), before, after, changedPaths, targetKey }
}

export type ApplyAgentRemoveInput = {
  text: string
  /** Exact ID of the entry being removed. */
  id: string
}

export type ApplyAgentRemoveResult = {
  text: string
  before: unknown
  after: unknown
  changedPaths: JsonPath[]
}

export function applyAgentRemove(input: ApplyAgentRemoveInput): ApplyAgentRemoveResult {
  const { body: inputText, bom } = splitBom(input.text)
  const before = parseJsoncStrict(inputText)
  const existing = getAgentEntry(before, input.id)
  if (existing === null) throw new Error(`Agent "${input.id}" was not found in the target document.`)
  const formatting = detectFormatting(inputText)
  let text = removeObjectPropertyByRange(inputText, ["agents"], existing.key)
  let after: ParsedDocument
  if (text === null) {
    text = applyModify(inputText, ["agents", existing.key], undefined, formatting)
    after = parseJsonc(text)
    if (after.errors.length > 0) {
      // jsonc-parser leaves a stray comma when the removed property was the
      // only member of an object. Replacing the agents map is the safe fallback;
      // comments inside that subtree can be lost, which removal already permits.
      const agents = isPlainObject(before) && isPlainObject(before.agents) ? { ...before.agents } : {}
      delete agents[existing.key]
      text = applyModify(inputText, ["agents"], agents, formatting)
      after = parseJsonc(text)
    }
  } else {
    after = parseJsonc(text)
  }
  if (after.errors.length > 0) {
    const first = after.errors[0]!
    throw new Error(`JSONC parse error at offset ${first.offset}: ${first.error}`)
  }
  const changedPaths = assertOnlyIntendedAgentChanges(before, after.value, { kind: "remove", oldKey: existing.key })
  return { text: joinBom(text, bom), before, after: after.value, changedPaths }
}

function applyEntryFields(
  text: string,
  existing: { key: string; entry: Record<string, unknown> },
  profile: AgentProfile,
  formatting: FormattingOptions,
): string {
  let next = applyModify(text, ["agents", existing.key, "description"], profile.description, formatting)
  if (Object.hasOwn(existing.entry, "system") || profile.system !== "") {
    next = applyModify(next, ["agents", existing.key, "system"], profile.system, formatting)
  }
  next = setOrRemoveEntryField(
    next,
    existing.key,
    "model",
    profile.model === null ? undefined : profile.model,
    formatting,
  )
  if (!permissionRulesEqual(normalizePermissionRules(existing.entry.permissions), profile.permissions)) {
    next = editPermissions(next, existing.key, profile.permissions, formatting)
  }
  return next
}

const PERMISSION_RULE_FIELDS = ["action", "resource", "effect"] as const

function editPermissions(
  text: string,
  entryKey: string,
  requested: readonly PermissionRule[],
  formatting: FormattingOptions,
): string {
  if (requested.length === 0) {
    return (
      removeObjectPropertyByRange(text, ["agents", entryKey], "permissions") ??
      applyModify(text, ["agents", entryKey, "permissions"], undefined, formatting)
    )
  }
  const existing = getAgentEntry(parseJsoncStrict(text), entryKey)
  const raw = existing?.entry.permissions
  if (!Array.isArray(raw)) {
    return applyModify(text, ["agents", entryKey, "permissions"], requested, formatting)
  }
  return editPermissionArray(text, entryKey, raw, requested, formatting)
}

function editPermissionArray(
  text: string,
  entryKey: string,
  raw: readonly unknown[],
  requested: readonly PermissionRule[],
  formatting: FormattingOptions,
): string {
  const existingRules = raw.map(normalizePermissionRuleValue)
  const matched = matchPermissionRules(existingRules, requested)
  const matchedExisting = new Set(matched.filter((index): index is number => index !== null))
  let next = text
  for (let index = 0; index < requested.length; index++) {
    const existingIndex = matched[index]
    if (existingIndex === null) continue
    const current = raw[existingIndex]
    const target = requested[index]!
    if (isPlainObject(current)) {
      for (const field of PERMISSION_RULE_FIELDS) {
        if (current[field] !== target[field]) {
          next = applyModify(next, ["agents", entryKey, "permissions", existingIndex, field], target[field], formatting)
        }
      }
    } else {
      next = applyModify(next, ["agents", entryKey, "permissions", existingIndex], target, formatting)
    }
  }
  if (hasReorderOrMiddleInsertion(matched)) {
    return rebuildPermissionArray(next, entryKey, raw, matched, requested, formatting)
  }
  for (let index = raw.length - 1; index >= 0; index--) {
    if (matchedExisting.has(index)) continue
    next =
      removeArrayItemByRange(next, ["agents", entryKey, "permissions"], index) ??
      applyModify(next, ["agents", entryKey, "permissions", index], undefined, formatting)
  }
  for (let index = 0; index < requested.length; index++) {
    if (matched[index] !== null) continue
    const rule = requested[index]!
    next =
      appendPermissionRule(next, ["agents", entryKey, "permissions"], rule, formatting) ??
      applyModify(next, ["agents", entryKey, "permissions", currentPermissionCount(next, entryKey)], rule, formatting)
  }
  return next
}

function normalizePermissionRuleValue(value: unknown): PermissionRule | null {
  if (!isPlainObject(value)) return null
  if (typeof value.action !== "string" || typeof value.resource !== "string") return null
  if (value.effect !== "allow" && value.effect !== "ask" && value.effect !== "deny") return null
  return { action: value.action, resource: value.resource, effect: value.effect }
}

function matchPermissionRules(
  existing: readonly (PermissionRule | null)[],
  requested: readonly PermissionRule[],
): (number | null)[] {
  const matched: (number | null)[] = requested.map(() => null)
  const used = new Set<number>()
  const take = (predicate: (rule: PermissionRule, index: number) => boolean, requestIndex: number): boolean => {
    for (let index = 0; index < existing.length; index++) {
      if (used.has(index)) continue
      const rule = existing[index]
      if (rule === null || !predicate(rule, index)) continue
      matched[requestIndex] = index
      used.add(index)
      return true
    }
    return false
  }
  for (let requestIndex = 0; requestIndex < requested.length; requestIndex++) {
    take((rule) => samePermissionRule(rule, requested[requestIndex]!), requestIndex)
  }
  for (let requestIndex = 0; requestIndex < requested.length; requestIndex++) {
    if (matched[requestIndex] !== null) continue
    const target = requested[requestIndex]!
    take((rule) => rule.action === target.action && rule.resource === target.resource, requestIndex)
  }
  for (let requestIndex = 0; requestIndex < requested.length; requestIndex++) {
    if (matched[requestIndex] !== null) continue
    if (requestIndex < existing.length && !used.has(requestIndex)) {
      matched[requestIndex] = requestIndex
      used.add(requestIndex)
    }
  }
  return matched
}

function hasReorderOrMiddleInsertion(matched: readonly (number | null)[]): boolean {
  let previous = -1
  let sawNew = false
  for (const existingIndex of matched) {
    if (existingIndex === null) {
      sawNew = true
      continue
    }
    if (sawNew) return true
    if (existingIndex <= previous) return true
    previous = existingIndex
  }
  return false
}

function currentPermissionCount(text: string, entryKey: string): number {
  const permissions = getAgentEntry(parseJsoncStrict(text), entryKey)?.entry.permissions
  return Array.isArray(permissions) ? permissions.length : 0
}

type PermissionItemLine = {
  leading: string
  item: string
  between: string
  after: string
  eol: string
}

type PermissionLineBlocks = {
  prefix: string
  suffix: string
  items: PermissionItemLine[]
  trailingCommaStyle: boolean
  indent: string
  eol: string
}

function rebuildPermissionArray(
  text: string,
  entryKey: string,
  raw: readonly unknown[],
  matched: readonly (number | null)[],
  requested: readonly PermissionRule[],
  formatting: FormattingOptions,
): string {
  const arrayPath: JsonPath = ["agents", entryKey, "permissions"]
  const root = parseTree(text, undefined, JSONC_PARSE_OPTIONS)
  const array = root === undefined ? undefined : findNodeAtLocation(root, arrayPath)
  if (array === undefined || array.type !== "array") {
    return applyModify(text, arrayPath, requested, formatting)
  }
  const children = array.children ?? []
  if (children.length !== raw.length) return applyModify(text, arrayPath, requested, formatting)
  const blocks = extractPermissionLineBlocks(text, array, children)
  if (blocks === null) return applyModify(text, arrayPath, requested, formatting)

  const ordered: Array<{ item: PermissionItemLine; leading: string; itemText: string }> = []
  for (let index = 0; index < requested.length; index++) {
    const existingIndex = matched[index]
    if (existingIndex !== null) {
      const block = blocks.items[existingIndex]!
      ordered.push({ item: block, leading: block.leading, itemText: block.item })
    } else {
      ordered.push({
        item: { leading: blocks.indent, item: "", between: "", after: "", eol: blocks.eol },
        leading: blocks.indent,
        itemText: formatPermissionRule(requested[index]!),
      })
    }
  }
  const body = ordered
    .map((entry, index) => {
      const needsComma = blocks.trailingCommaStyle || index < ordered.length - 1
      const comma = needsComma ? "," : ""
      return `${entry.leading}${entry.itemText}${entry.item.between}${comma}${entry.item.after}${entry.item.eol}`
    })
    .join("")
  return `${text.slice(0, array.offset + 1)}${blocks.prefix}${body}${blocks.suffix}${text.slice(array.offset + array.length - 1)}`
}

function extractPermissionLineBlocks(
  text: string,
  array: Node,
  children: readonly Node[],
): PermissionLineBlocks | null {
  const openOffset = array.offset
  const closeOffset = array.offset + array.length - 1
  if (text[closeOffset] !== "]") return null
  const firstLineBreak = text.indexOf("\n", openOffset)
  if (firstLineBreak === -1) return null
  const openLineEnd = firstLineBreak + 1
  if (openLineEnd > closeOffset) return null

  const lines: Array<{ lineStart: number; lineEnd: number; contentEnd: number; node: Node }> = []
  let previousLineEnd = openLineEnd
  for (const child of children) {
    if (child.offset < openLineEnd) return null
    const lineStart = text.lastIndexOf("\n", child.offset - 1) + 1
    if (lineStart < previousLineEnd) return null
    const lineBreak = text.indexOf("\n", child.offset)
    if (lineBreak === -1) return null
    const contentEnd = lineBreak > 0 && text[lineBreak - 1] === "\r" ? lineBreak - 1 : lineBreak
    if (child.offset + child.length > contentEnd) return null
    if (child.offset !== lineStart && !/^[ \t]*$/.test(text.slice(lineStart, child.offset))) return null
    const lineEnd = lineBreak + 1
    if (lineEnd > closeOffset) return null
    lines.push({ lineStart, lineEnd, contentEnd, node: child })
    previousLineEnd = lineEnd
  }
  if (lines.length === 0) return null
  const closeLineStart = text.lastIndexOf("\n", closeOffset - 1) + 1
  if (closeLineStart < previousLineEnd) return null
  if (!/^[ \t]*$/.test(text.slice(closeLineStart, closeOffset))) return null

  const first = lines[0]!
  const indent = text.slice(first.lineStart, first.node.offset)
  if (!/^[ \t]*$/.test(indent)) return null
  const eol = text.slice(first.contentEnd, first.lineEnd)
  if (eol === "") return null
  const last = lines[lines.length - 1]!
  const trailingCommaStyle =
    scanTriviaRegion(text, last.node.offset + last.node.length, last.contentEnd).commas.length > 0

  const items: PermissionItemLine[] = []
  let blockStart = openLineEnd
  for (const line of lines) {
    const itemEnd = line.node.offset + line.node.length
    const commas = scanTriviaRegion(text, itemEnd, line.contentEnd).commas
    const commaOffset = commas.length > 0 ? commas[0]! : null
    const between = commaOffset === null ? "" : text.slice(itemEnd, commaOffset)
    const after = commaOffset === null ? text.slice(itemEnd, line.contentEnd) : text.slice(commaOffset + 1, line.contentEnd)
    items.push({
      leading: text.slice(blockStart, line.node.offset),
      item: text.slice(line.node.offset, itemEnd),
      between,
      after,
      eol: text.slice(line.contentEnd, line.lineEnd),
    })
    blockStart = line.lineEnd
  }
  return {
    prefix: text.slice(openOffset + 1, openLineEnd),
    suffix: text.slice(blockStart, closeOffset),
    items,
    trailingCommaStyle,
    indent,
    eol,
  }
}

function appendPermissionRule(
  text: string,
  arrayPath: JsonPath,
  rule: PermissionRule,
  formatting: FormattingOptions,
): string | null {
  const root = parseTree(text, undefined, JSONC_PARSE_OPTIONS)
  if (root === undefined) return null
  let array = findNodeAtLocation(root, arrayPath)
  if (array === undefined || array.type !== "array") return null

  let current = text
  const firstChildren = array.children ?? []
  const firstLast = firstChildren[firstChildren.length - 1]
  let trailingCommaStyle = false
  if (firstLast !== undefined) {
    const closeOffset = array.offset + array.length - 1
    const hasComma = scanTriviaRegion(current, firstLast.offset + firstLast.length, closeOffset).commas.length > 0
    trailingCommaStyle = hasComma
    if (!hasComma) {
      current = applyEdits(current, [{ offset: firstLast.offset + firstLast.length, length: 0, content: "," }])
      const updatedRoot = parseTree(current, undefined, JSONC_PARSE_OPTIONS)
      const updated = updatedRoot === undefined ? undefined : findNodeAtLocation(updatedRoot, arrayPath)
      if (updated === undefined || updated.type !== "array") return null
      array = updated
    }
  }

  const closeOffset = array.offset + array.length - 1
  if (current[closeOffset] !== "]") return null
  const children = array.children ?? []
  const last = children[children.length - 1]
  const ruleText = formatPermissionRule(rule)
  const suffix = trailingCommaStyle ? "," : ""
  const newlineBeforeClose = current.lastIndexOf("\n", closeOffset - 1)
  const closingLineStart = newlineBeforeClose + 1
  const closingIndent = current.slice(closingLineStart, closeOffset)
  if (newlineBeforeClose !== -1 && /^[ \t]*$/.test(closingIndent)) {
    const indentUnit = formatting.insertSpaces ? " ".repeat(formatting.tabSize ?? 2) : "\t"
    let itemIndent = closingIndent + indentUnit
    if (last !== undefined) {
      const lastLineStart = current.lastIndexOf("\n", last.offset - 1) + 1
      const lastIndent = current.slice(lastLineStart, last.offset)
      if (/^[ \t]*$/.test(lastIndent)) itemIndent = lastIndent
    }
    const eol = formatting.eol ?? "\n"
    const content = `${itemIndent}${ruleText}${suffix}${eol}`
    return applyEdits(current, [{ offset: closingLineStart, length: 0, content }])
  }

  const spacer = last !== undefined && closeOffset > 0 && !/\s/.test(current[closeOffset - 1]!) ? " " : ""
  return applyEdits(current, [{ offset: closeOffset, length: 0, content: `${spacer}${ruleText}${suffix}` }])
}

function formatPermissionRule(rule: PermissionRule): string {
  return `{ "action": ${JSON.stringify(rule.action)}, "resource": ${JSON.stringify(rule.resource)}, "effect": ${JSON.stringify(rule.effect)} }`
}

function setOrRemoveEntryField(
  text: string,
  entryKey: string,
  field: string,
  value: unknown,
  formatting: FormattingOptions,
): string {
  if (value !== undefined) return applyModify(text, ["agents", entryKey, field], value, formatting)
  return (
    removeObjectPropertyByRange(text, ["agents", entryKey], field) ??
    applyModify(text, ["agents", entryKey, field], undefined, formatting)
  )
}

function renameAgentKeyByRange(text: string, oldKey: string, newKey: string): string {
  const root = parseTree(text, undefined, JSONC_PARSE_OPTIONS)
  const agents = root === undefined ? undefined : findNodeAtLocation(root, ["agents"])
  const property = agents?.children?.find((child) => child.type === "property" && child.children?.[0]?.value === oldKey)
  const keyNode = property?.children?.[0]
  if (keyNode === undefined) throw new Error(`Agent "${oldKey}" was not found in the target document.`)
  return applyEdits(text, [{ offset: keyNode.offset, length: keyNode.length, content: JSON.stringify(newKey) }])
}

/**
 * Removes only the target property node and one adjacent comma from the
 * containing object source text, leaving sibling entries, comments, and
 * whitespace intact. Returns null when the target is the only member (caller
 * uses the safe fallback).
 */
function removeObjectPropertyByRange(text: string, parentPath: JsonPath, key: string): string | null {
  const root = parseTree(text, undefined, JSONC_PARSE_OPTIONS)
  if (root === undefined) return null
  const parent = findNodeAtLocation(root, parentPath)
  if (parent === undefined || parent.type !== "object" || parent.children === undefined) return null
  const index = parent.children.findIndex((child) => child.type === "property" && child.children?.[0]?.value === key)
  if (index === -1) return null
  return removeChildWithComma(text, parent, index)
}

function removeArrayItemByRange(text: string, parentPath: JsonPath, index: number): string | null {
  const root = parseTree(text, undefined, JSONC_PARSE_OPTIONS)
  if (root === undefined) return null
  const parent = findNodeAtLocation(root, parentPath)
  if (parent === undefined || parent.type !== "array" || parent.children === undefined) return null
  if (index < 0 || index >= parent.children.length) return null
  return removeChildWithComma(text, parent, index)
}

function removeChildWithComma(text: string, parent: Node, index: number): string | null {
  const children = parent.children
  if (children === undefined || children.length <= 1) return null
  const child = children[index]
  if (child === undefined) return null
  const previous = index > 0 ? children[index - 1] : undefined
  const next = index < children.length - 1 ? children[index + 1] : undefined
  const childEnd = child.offset + child.length
  const forwardLimit = next !== undefined ? next.offset : parent.offset + parent.length
  const commaOffset =
    findCommaOffset(text, childEnd, forwardLimit) ??
    (previous !== undefined ? findLastCommaOffset(text, previous.offset + previous.length, child.offset) : null)
  if (commaOffset === null) return null
  return applyEdits(text, [
    { offset: child.offset, length: child.length, content: "" },
    { offset: commaOffset, length: 1, content: "" },
  ])
}

function findCommaOffset(text: string, start: number, end: number): number | null {
  const scanned = scanTriviaRegion(text, start, end)
  return scanned.commas.length > 0 ? scanned.commas[0]! : null
}

function findLastCommaOffset(text: string, start: number, end: number): number | null {
  const scanned = scanTriviaRegion(text, start, end)
  return scanned.commas.length > 0 ? scanned.commas[scanned.commas.length - 1]! : null
}

/** Collects commas outside strings and comments in a JSONC separator region. */
function scanTriviaRegion(text: string, start: number, end: number): { commas: number[] } {
  const commas: number[] = []
  let index = start
  while (index < end) {
    const char = text[index]!
    if (/\s/.test(char)) {
      index++
      continue
    }
    if (char === "/" && text[index + 1] === "/") {
      index += 2
      while (index < end && text[index] !== "\n" && text[index] !== "\r") index++
      continue
    }
    if (char === "/" && text[index + 1] === "*") {
      index += 2
      while (index < end && !(text[index] === "*" && text[index + 1] === "/")) index++
      index = Math.min(index + 2, end)
      continue
    }
    if (char === ",") {
      commas.push(index)
      index++
      continue
    }
    index++
  }
  return { commas }
}

function buildNewEntry(profile: AgentProfile, mode: "subagent" | "primary"): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    description: profile.description,
    mode,
  }
  if (profile.system !== "") entry.system = profile.system
  if (profile.model !== null) entry.model = profile.model
  if (profile.permissions.length > 0) entry.permissions = profile.permissions
  return entry
}

function applyModify(text: string, path: JsonPath, value: unknown, formatting: FormattingOptions): string {
  const edits = modify(text, path, value, { formattingOptions: formatting })
  return applyEdits(text, edits)
}

export function diffPaths(before: unknown, after: unknown, base: JsonPath = []): JsonPath[] {
  if (Object.is(before, after)) return []
  if (Array.isArray(before) && Array.isArray(after)) {
    const changed: JsonPath[] = []
    const length = Math.max(before.length, after.length)
    for (let index = 0; index < length; index++) {
      if (index >= before.length || index >= after.length) {
        changed.push([...base, index])
        continue
      }
      changed.push(...diffPaths(before[index], after[index], [...base, index]))
    }
    return changed
  }
  if (isPlainObject(before) && isPlainObject(after)) {
    const changed: JsonPath[] = []
    const keys = new Set([...Object.keys(before), ...Object.keys(after)])
    for (const key of keys) {
      if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key)) {
        changed.push([...base, key])
        continue
      }
      changed.push(...diffPaths(before[key], after[key], [...base, key]))
    }
    return changed
  }
  return base.length === 0 ? [[]] : [base]
}

export function pathStartsWith(path: JsonPath, prefix: JsonPath): boolean {
  if (path.length < prefix.length) return false
  return prefix.every((part, index) => path[index] === part)
}

export function pathEquals(left: JsonPath, right: JsonPath): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index])
}

export type AgentChange =
  | { kind: "create"; targetKey: string }
  | { kind: "edit"; targetKey: string }
  | { kind: "rename"; oldKey: string; newKey: string; referencePaths?: readonly JsonPath[] }
  | { kind: "remove"; oldKey: string }

export function assertOnlyIntendedAgentChanges(before: unknown, after: unknown, change: AgentChange): JsonPath[] {
  const changedPaths = diffPaths(before, after)
  const allowedPrefixes: JsonPath[] = []
  const allowedExact: JsonPath[] = []

  switch (change.kind) {
    case "create":
      allowedPrefixes.push(["agents", change.targetKey])
      if (before === undefined) allowedExact.push([])
      else if (!hasAgentsMap(before)) allowedExact.push(["agents"])
      break
    case "edit":
      allowedPrefixes.push(["agents", change.targetKey])
      break
    case "rename":
      allowedExact.push(["agents", change.oldKey])
      allowedPrefixes.push(["agents", change.newKey])
      for (const referencePath of change.referencePaths ?? []) allowedExact.push(referencePath)
      break
    case "remove":
      allowedExact.push(["agents", change.oldKey])
      break
  }

  assertOnlyIntendedChanges(changedPaths, allowedPrefixes, allowedExact)
  return changedPaths
}

function hasAgentsMap(document: unknown): boolean {
  return isPlainObject(document) && isPlainObject(document.agents)
}

export function assertOnlyIntendedChanges(
  changedPaths: readonly JsonPath[],
  allowedPrefixes: readonly JsonPath[],
  allowedExact: readonly JsonPath[],
): void {
  const unexpected = changedPaths.filter((path) => {
    if (allowedExact.some((exact) => pathEquals(path, exact))) return false
    return !allowedPrefixes.some((prefix) => pathStartsWith(path, prefix))
  })
  if (unexpected.length > 0) {
    throw new Error(`Unexpected document changes at: ${unexpected.map(formatPath).join(", ")}`)
  }
}

export function formatPath(path: JsonPath): string {
  return path.map((part) => (typeof part === "number" ? `[${part}]` : part)).join(".")
}
