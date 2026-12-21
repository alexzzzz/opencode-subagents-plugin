import { applyEdits, modify, parse, type FormattingOptions, type ParseError } from "jsonc-parser"
import type { AgentProfile } from "./types.ts"
import { builtinMode, findSubagentPermissionReferences, type PermissionReference } from "./identity.ts"

export type JsonPath = (string | number)[]

export type ParsedDocument = {
  value: unknown
  errors: ParseError[]
}

export function parseJsonc(text: string): ParsedDocument {
  const errors: ParseError[] = []
  const value = parse(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
    allowEmptyContent: true,
  })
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

export function getAtPath(value: unknown, path: JsonPath): unknown {
  let current = value
  for (const key of path) {
    if (Array.isArray(current)) {
      if (typeof key !== "number") return undefined
      current = current[key]
    } else if (isPlainObject(current)) {
      if (typeof key !== "string") return undefined
      current = current[key]
    } else {
      return undefined
    }
  }
  return current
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
  /** @deprecated Ignored; the mode is always derived from the target profile ID. */
  createMode?: "subagent" | "primary"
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
  const before = parseJsoncStrict(input.text)
  const formatting = detectFormatting(input.text)
  let text = input.text
  const referencePaths: JsonPath[] = []

  const existing = input.originalId === null ? null : getAgentEntry(before, input.originalId)
  const renaming = existing !== null && existing.key !== input.profile.id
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
    const nextEntry: Record<string, unknown> = { ...existing.entry, mode: targetMode }
    applyProfileToEntry(nextEntry, input.profile)
    // Add the new key before removing the old one so a single-key agents
    // object never passes through an invalid intermediate document.
    text = applyModify(text, ["agents", input.profile.id], nextEntry, formatting)
    text = applyModify(text, ["agents", existing.key], undefined, formatting)
    change = { kind: "rename", oldKey: existing.key, newKey: input.profile.id, referencePaths }
  } else {
    const entry = existing.entry
    const changes: Array<[JsonPath, unknown]> = [
      [["agents", existing.key, "description"], input.profile.description],
    ]
    if (Object.hasOwn(entry, "system") || input.profile.system !== "") {
      changes.push([["agents", existing.key, "system"], input.profile.system])
    }
    changes.push(
      [["agents", existing.key, "model"], input.profile.model === null ? undefined : input.profile.model],
      [["agents", existing.key, "permissions"], input.profile.permissions.length === 0 ? undefined : input.profile.permissions],
    )
    for (const [path, value] of changes) {
      text = applyModify(text, path, value, formatting)
    }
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
  return { text, before, after, changedPaths, targetKey }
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
  const before = parseJsoncStrict(input.text)
  const existing = getAgentEntry(before, input.id)
  if (existing === null) throw new Error(`Agent "${input.id}" was not found in the target document.`)
  const formatting = detectFormatting(input.text)
  let text = applyModify(input.text, ["agents", existing.key], undefined, formatting)
  let after = parseJsonc(text)
  if (after.errors.length > 0) {
    // jsonc-parser leaves a stray comma when the removed property was the
    // only member of an object. Replacing the agents map is the safe fallback;
    // comments inside that subtree can be lost, which removal already permits.
    const agents = isPlainObject(before) && isPlainObject(before.agents) ? { ...before.agents } : {}
    delete agents[existing.key]
    text = applyModify(input.text, ["agents"], agents, formatting)
    after = parseJsonc(text)
  }
  if (after.errors.length > 0) {
    const first = after.errors[0]!
    throw new Error(`JSONC parse error at offset ${first.offset}: ${first.error}`)
  }
  const changedPaths = assertOnlyIntendedAgentChanges(before, after.value, { kind: "remove", oldKey: existing.key })
  return { text, before, after: after.value, changedPaths }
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

function applyProfileToEntry(entry: Record<string, unknown>, profile: AgentProfile): void {
  entry.description = profile.description
  if (profile.system !== "" || Object.hasOwn(entry, "system")) entry.system = profile.system
  if (profile.model === null) delete entry.model
  else entry.model = profile.model
  if (profile.permissions.length === 0) delete entry.permissions
  else entry.permissions = profile.permissions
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

export function collectReferencePaths(references: readonly PermissionReference[]): JsonPath[] {
  return references.map((reference) => reference.path)
}
