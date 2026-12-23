import type { AgentProfile, PermissionRule } from "./types.ts"

export const MAX_AGENT_ID_LENGTH = 64
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*$/

export const BUILTIN_AGENTS = {
  build: "primary",
  plan: "primary",
  general: "subagent",
  explore: "subagent",
} as const

export type BuiltinAgentID = keyof typeof BUILTIN_AGENTS

export const VISIBLE_BUILTIN_IDS: readonly BuiltinAgentID[] = ["build", "plan", "general", "explore"]

const HIDDEN_BUILTIN_IDS = new Set(["title", "summary", "compaction"])

export function isBuiltinAgentID(id: string): id is BuiltinAgentID {
  return Object.hasOwn(BUILTIN_AGENTS, id.toLowerCase())
}

export function isHiddenBuiltinAgentID(id: string): boolean {
  return HIDDEN_BUILTIN_IDS.has(id.toLowerCase())
}

export function builtinMode(id: string): "primary" | "subagent" {
  return isBuiltinAgentID(id) ? BUILTIN_AGENTS[id.toLowerCase() as BuiltinAgentID] : "subagent"
}

export function normalizeAgentID(id: string): string {
  return id.trim().toLowerCase()
}

/** Returns the exact stored key from the owning source only when a global source owns the entry. */
export function ownedAgentID(agent: { id: string; sources: readonly { id: string }[] } | null): string | null {
  if (agent === null || agent.sources.length === 0) return null
  return agent.sources[agent.sources.length - 1]!.id
}

/**
 * Existing Agent IDs shared by dialog and server validation: every global source key contributes,
 * and a non-built-in effective agent without a global source (project or system only) still owns its ID.
 */
export function existingAgentIDs(
  agents: readonly { id: string; builtIn: boolean; sources: readonly { id: string }[] }[],
): string[] {
  return agents.flatMap((agent) =>
    agent.sources.length > 0
      ? agent.sources.map((source) => source.id)
      : agent.builtIn
        ? []
        : [agent.id],
  )
}

export function isValidNewAgentID(id: string): boolean {
  return id.length <= MAX_AGENT_ID_LENGTH && AGENT_ID_PATTERN.test(id)
}

export function isCaseOnlyAgentIDChange(id: string, originalId: string | null): boolean {
  return originalId !== null && id !== originalId && id.toLowerCase() === originalId.toLowerCase()
}

export function caseOnlyAgentIDMessage(originalId: string): string {
  return `Agent IDs are case-insensitive. Keep the stored casing "${originalId}" or choose a different Agent ID.`
}

export const DUPLICATE_AGENT_ID_MESSAGE = "An agent with this ID already exists."

export function isExistingAgentIDEditable(id: string, originalId: string | null): boolean {
  if (originalId !== null && id === originalId) return true
  if (isCaseOnlyAgentIDChange(id, originalId)) return false
  return isValidNewAgentID(id)
}

export type ValidationIssue = {
  field: "id" | "description" | "model" | "permissions" | "document"
  message: string
}

export type ValidateProfileOptions = {
  originalId?: string | null
  /** IDs already taken in the snapshot, including effective-only project or system agents. */
  existingIDs?: readonly string[]
}

export function validateProfile(profile: AgentProfile, options: ValidateProfileOptions = {}): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const originalId = options.originalId ?? null
  const id = profile.id
  const unchangedExisting = originalId !== null && id === originalId

  if (id.trim() === "") {
    issues.push({ field: "id", message: "Agent ID is required." })
  } else if (id !== id.trim()) {
    issues.push({ field: "id", message: "Agent ID must not start or end with whitespace." })
  } else if (isCaseOnlyAgentIDChange(id, originalId)) {
    issues.push({ field: "id", message: caseOnlyAgentIDMessage(originalId!) })
  } else if (!isExistingAgentIDEditable(id, originalId)) {
    issues.push({
      field: "id",
      message: "Use lower-case kebab-case: a letter first, then letters, digits, or hyphens, at most 64 characters.",
    })
  }

  if (!unchangedExisting && isHiddenBuiltinAgentID(id)) {
    issues.push({
      field: "id",
      message: "Hidden built-in Agent IDs (title, summary, compaction) cannot be created or renamed to.",
    })
  }

  const duplicate = (options.existingIDs ?? []).some(
    (existing) => normalizeAgentID(existing) === normalizeAgentID(id) && normalizeAgentID(existing) !== normalizeAgentID(originalId ?? ""),
  )
  if (duplicate) {
    issues.push({ field: "id", message: DUPLICATE_AGENT_ID_MESSAGE })
  }

  if (profile.description.trim() === "") {
    issues.push({ field: "description", message: "Description is required." })
  }

  if (profile.model !== null) {
    const parsed = parseModelRef(profile.model)
    if (!parsed.ok) {
      issues.push({ field: "model", message: parsed.message })
    }
  }

  const seen = new Set<string>()
  profile.permissions.forEach((rule, index) => {
    const problem = validatePermissionRule(rule)
    if (problem) {
      issues.push({ field: "permissions", message: `Rule ${index + 1}: ${problem}` })
    }
    const key = permissionKey(rule)
    if (seen.has(key)) {
      issues.push({ field: "permissions", message: `Rule ${index + 1}: duplicate permission rule.` })
    }
    seen.add(key)
  })

  return issues
}

export function validatePermissionRule(rule: PermissionRule): string | null {
  if (rule.action.trim() === "") return "Action is required."
  if (rule.resource.trim() === "") return "Resource is required."
  if (rule.effect !== "allow" && rule.effect !== "ask" && rule.effect !== "deny") return "Effect must be allow, ask, or deny."
  return null
}

export function permissionKey(rule: PermissionRule): string {
  return `${rule.action}\u0000${rule.resource}\u0000${rule.effect}`
}

export function samePermissionRule(left: PermissionRule, right: PermissionRule): boolean {
  return left.action === right.action && left.resource === right.resource && left.effect === right.effect
}

export function permissionRulesEqual(left: readonly PermissionRule[], right: readonly PermissionRule[]): boolean {
  return left.length === right.length && left.every((rule, index) => samePermissionRule(rule, right[index]!))
}

export type ParsedModelRef =
  | { ok: true; providerID: string; modelID: string; variant?: string; value: string }
  | { ok: false; message: string }

export function parseModelRef(value: string): ParsedModelRef {
  const trimmed = value.trim()
  if (trimmed === "") return { ok: false, message: "Model reference is empty." }
  const slash = trimmed.indexOf("/")
  if (slash <= 0 || slash === trimmed.length - 1) {
    return { ok: false, message: "Model reference must use provider/model with an optional #variant." }
  }
  const providerID = trimmed.slice(0, slash)
  let modelID = trimmed.slice(slash + 1)
  let variant: string | undefined
  const hash = modelID.lastIndexOf("#")
  if (hash >= 0) {
    variant = modelID.slice(hash + 1)
    modelID = modelID.slice(0, hash)
    if (variant === "") return { ok: false, message: "Model variant is empty." }
  }
  if (providerID === "" || modelID === "") {
    return { ok: false, message: "Model reference must use provider/model with an optional #variant." }
  }
  return { ok: true, providerID, modelID, variant, value: trimmed }
}

export function formatModelRef(input: { providerID: string; modelID: string; variant?: string }): string {
  return `${input.providerID}/${input.modelID}${input.variant ? `#${input.variant}` : ""}`
}

export function modelRefEquals(left: string | null, right: string | null): boolean {
  if (left === null || right === null) return left === right
  const a = parseModelRef(left)
  const b = parseModelRef(right)
  if (!a.ok || !b.ok) return left === right
  return a.providerID === b.providerID && a.modelID === b.modelID && (a.variant ?? "") === (b.variant ?? "")
}

export type PermissionReference = {
  path: (string | number)[]
  index: number
}

/**
 * Finds ordered permission entries with action "subagent" whose resource names the
 * renamed agent. Only exact whole-resource references are updated.
 */
export function findSubagentPermissionReferences(document: unknown, oldID: string): PermissionReference[] {
  const references: PermissionReference[] = []
  const target = oldID.toLowerCase()
  walk(document, [], references, target)
  return references
}

function walk(value: unknown, path: (string | number)[], references: PermissionReference[], target: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => walk(item, [...path, index], references, target))
    return
  }
  if (value === null || typeof value !== "object") return
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === "permissions" && Array.isArray(child)) {
      child.forEach((rule, index) => {
        if (rule === null || typeof rule !== "object") return
        const candidate = rule as Record<string, unknown>
        if (candidate.action === "subagent" && typeof candidate.resource === "string" && candidate.resource.toLowerCase() === target) {
          references.push({ path: [...path, key, index, "resource"], index })
        }
      })
    }
    walk(child, [...path, key], references, target)
  }
}
