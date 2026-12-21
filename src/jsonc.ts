import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parse,
  parseTree,
  type FormattingOptions,
  type ParseError,
  type ParseOptions,
} from "jsonc-parser"
import type { AgentProfile } from "./types.ts"
import { builtinMode, caseOnlyAgentIDMessage, findSubagentPermissionReferences, isCaseOnlyAgentIDChange } from "./identity.ts"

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
    const entry = existing.entry
    text = applyModify(text, ["agents", existing.key, "description"], input.profile.description, formatting)
    if (Object.hasOwn(entry, "system") || input.profile.system !== "") {
      text = applyModify(text, ["agents", existing.key, "system"], input.profile.system, formatting)
    }
    text = setOrRemoveEntryField(
      text,
      existing.key,
      "model",
      input.profile.model === null ? undefined : input.profile.model,
      formatting,
    )
    text = setOrRemoveEntryField(
      text,
      existing.key,
      "permissions",
      input.profile.permissions.length === 0 ? undefined : input.profile.permissions,
      formatting,
    )
    text = applyModify(text, ["agents", existing.key, "mode"], targetMode, formatting)
    // Rename the key token in source instead of rebuilding the entry from a
    // plain object, so comments and layout inside the entry survive.
    text = renameAgentKeyByRange(text, existing.key, input.profile.id)
    change = { kind: "rename", oldKey: existing.key, newKey: input.profile.id, referencePaths }
  } else {
    const entry = existing.entry
    text = applyModify(text, ["agents", existing.key, "description"], input.profile.description, formatting)
    if (Object.hasOwn(entry, "system") || input.profile.system !== "") {
      text = applyModify(text, ["agents", existing.key, "system"], input.profile.system, formatting)
    }
    text = setOrRemoveEntryField(
      text,
      existing.key,
      "model",
      input.profile.model === null ? undefined : input.profile.model,
      formatting,
    )
    text = setOrRemoveEntryField(
      text,
      existing.key,
      "permissions",
      input.profile.permissions.length === 0 ? undefined : input.profile.permissions,
      formatting,
    )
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
  const property = parent.children.find((child) => child.type === "property" && child.children?.[0]?.value === key)
  if (property === undefined) return null
  if (parent.children.length <= 1) return null
  const index = parent.children.indexOf(property)
  const previous = index > 0 ? parent.children[index - 1] : undefined
  const next = index < parent.children.length - 1 ? parent.children[index + 1] : undefined
  const propertyEnd = property.offset + property.length
  const forwardLimit = next !== undefined ? next.offset : parent.offset + parent.length
  const commaOffset =
    findCommaOffset(text, propertyEnd, forwardLimit) ??
    (previous !== undefined
      ? findLastCommaOffset(text, previous.offset + previous.length, property.offset)
      : null)
  if (commaOffset === null) return null
  return applyEdits(text, [
    { offset: property.offset, length: property.length, content: "" },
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
