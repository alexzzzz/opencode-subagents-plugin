import { existingAgentIDs, isBuiltinAgentID, ownedAgentID, validateProfile, type ValidationIssue } from "../identity.ts"
import type { AgentState, SnapshotOutput, SourceRef } from "../rpc.ts"
import type { AgentProfile, PermissionRule } from "../types.ts"

export type Draft = AgentProfile

export type ManagerView = "main" | "model" | "permissions" | "confirm" | "save-confirm" | "discard" | "conflict" | "failure"
export type ManagerFocus = "list" | "id" | "description" | "model" | "system" | "permissions"

export type SaveConfirmation = Readonly<{
  builtInTarget: boolean
  rename: boolean
}>

/** Removal and reset require an actual global source; a built-in without an override only has a create target. */
export function canRemoveAgent(agent: AgentState | null): boolean {
  return agent !== null && agent.sources.length > 0 && agent.target !== null && agent.readOnlyReason === null
}

export function reloadShortcutEnabled(input: {
  view: ManagerView
  focus: ManagerFocus
  busy: boolean
  hasUnconfirmedReload: boolean
}): boolean {
  if (input.busy) return false
  if (input.view === "conflict") return true
  return input.view === "main" && input.focus === "list" && input.hasUnconfirmedReload
}

export function saveConfirmation(draft: Draft, agent: AgentState | null): SaveConfirmation | null {
  const originalId = ownedAgentID(agent)
  const rename = originalId !== null && draft.id.toLowerCase() !== originalId.toLowerCase()
  const builtInTarget = (originalId === null || rename) && isBuiltinAgentID(draft.id)
  if (!builtInTarget && !rename) return null
  return Object.freeze({ builtInTarget, rename })
}

export type OrderedSource = Readonly<{
  path: string
  highest: boolean
}>

export function orderedSources(sources: readonly SourceRef[]): OrderedSource[] {
  const ordered = [...sources].sort((left, right) => left.precedence - right.precedence)
  return ordered.map((source, index) => Object.freeze({ path: source.path, highest: index === ordered.length - 1 }))
}

export function emptyDraft(): Draft {
  return { id: "", description: "", model: null, system: "", permissions: [] }
}

export function draftFromAgent(agent: AgentState): Draft {
  return {
    id: ownedAgentID(agent) ?? agent.id,
    description: agent.description,
    model: agent.model,
    system: agent.system,
    permissions: agent.permissions.map(copyRule),
  }
}

export function copyRule(rule: PermissionRule): PermissionRule {
  return { action: rule.action, resource: rule.resource, effect: rule.effect }
}

export function draftEquals(left: Draft, right: Draft): boolean {
  if (left.id !== right.id) return false
  if (left.description !== right.description) return false
  if (left.model !== right.model) return false
  if (left.system !== right.system) return false
  if (left.permissions.length !== right.permissions.length) return false
  return left.permissions.every((rule, index) => {
    const other = right.permissions[index]
    return other !== undefined && rule.action === other.action && rule.resource === other.resource && rule.effect === other.effect
  })
}

export function readOnlyReason(snapshot: SnapshotOutput, agent: AgentState | null): string | null {
  if (agent !== null) {
    if (agent.readOnlyReason) return agent.readOnlyReason
    if (!snapshot.native.available) return snapshot.native.error ?? "The native ReplaceFileW helper is unavailable."
    return null
  }
  if (snapshot.config.readOnlyReason) return snapshot.config.readOnlyReason
  if (!snapshot.native.available) return snapshot.native.error ?? "The native ReplaceFileW helper is unavailable."
  return null
}

export function readOnlyBannerPath(snapshot: SnapshotOutput, agent: AgentState | null): string | null {
  if (agent === null) return snapshot.config.defaultPath
  const path = agent.target?.path ?? agent.sourcePath ?? null
  if (path !== null) return path
  // The host agent list exposes no source path for effective-only agents, so
  // name the source kind instead of omitting the banner's path line.
  if (agent.sources.length === 0 && agent.effective !== null) return "project or system configuration (no global source)"
  return null
}

export function localIssues(
  draft: Draft,
  agent: AgentState | null,
  snapshot: SnapshotOutput,
  availableModels: ReadonlySet<string>,
): ValidationIssue[] {
  // An effective-only agent has no owned global key, but its own listed ID is not a duplicate of itself.
  const originalId = ownedAgentID(agent) ?? agent?.id ?? null
  const existingIDs = existingAgentIDs(snapshot.agents)
  const issues = validateProfile(draft, { originalId, existingIDs })
  if (draft.model !== null && !availableModels.has(draft.model)) {
    issues.push({
      field: "model",
      message: "The stored model is not available. Choose an available model or Inherit parent model.",
    })
  }
  if (readOnlyReason(snapshot, agent) !== null) {
    issues.push({ field: "document", message: readOnlyReason(snapshot, agent)! })
  }
  return issues
}

export function issueFor(issues: readonly ValidationIssue[], field: ValidationIssue["field"]): string | null {
  return issues.find((issue) => issue.field === field)?.message ?? null
}

export function defaultDraftID(snapshot: SnapshotOutput): string {
  const existing = new Set(snapshot.agents.map((agent) => agent.id.toLowerCase()))
  let index = 1
  while (existing.has(`new-agent-${index}`)) index++
  return `new-agent-${index}`
}
