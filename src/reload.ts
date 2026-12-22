import { formatModelRef, modelRefEquals } from "./identity.ts"
import type { EffectiveAgent, OwnedAgentEntry, PermissionRule } from "./types.ts"

export type ReloadAgentInfo = {
  id: string
  description?: string | null
  model?: { providerID: string; id: string; variant?: string } | null
  system?: string | null
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  permissions: readonly PermissionRule[]
}

export type ReloadContext = {
  agent: {
    // The host API wraps results as { location, data }; tests may pass the
    // bare value, so both shapes are accepted.
    get(input: { agentID: string }): Promise<ReloadAgentInfo | { data: ReloadAgentInfo }>
    list(): Promise<readonly ReloadAgentInfo[] | { data: readonly ReloadAgentInfo[] }>
    reload(): Promise<void>
  }
  event: {
    subscribe(options: {
      types?: readonly string[]
      signal?: AbortSignal
    }): AsyncIterable<{ type: string }>
  }
}

export type ReloadWatch = {
  event: Promise<boolean>
  dispose(): void
}

export function watchReload(context: ReloadContext): ReloadWatch {
  const controller = new AbortController()
  let resolveEvent: (value: boolean) => void = () => {}
  const event = new Promise<boolean>((resolve) => {
    resolveEvent = resolve
  })
  void (async () => {
    try {
      for await (const _event of context.event.subscribe({
        types: ["config.updated", "agent.updated"],
        signal: controller.signal,
      })) {
        resolveEvent(true)
        break
      }
    } catch {
      resolveEvent(false)
    }
  })()
  return {
    event,
    dispose: () => controller.abort(),
  }
}

export type ReloadWaitOptions = {
  timeoutMs?: number
  pollMs?: number
  settleMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export type PreWriteState = {
  /** Effective agent before persistence, or null when the agent was absent. */
  effective: EffectiveAgent | null
  /** Global entry owned before persistence, or null when the agent had no global entry. */
  owned: OwnedAgentEntry | null
}

export type VerifyReloadInput = ReloadWaitOptions & {
  context: ReloadContext
  id: string
  saved: OwnedAgentEntry
  before: PreWriteState
  watch?: ReloadWatch
  /** True when persistence moved an existing entry from another Agent ID to id. */
  identityChanged?: boolean
  /** Alias for identityChanged. */
  renamed?: boolean
  /** Pre-write effective agent of the target ID on rename; null when the target was absent. */
  targetBefore?: EffectiveAgent | null
  /** Alias for targetBefore. */
  targetBaseline?: EffectiveAgent | null
}

export type VerifyReloadResult = {
  verified: boolean
  masked: boolean
  effective: EffectiveAgent | null
  reason: string | null
  eventObserved: boolean
}

export type VerifyRemovalKind = "remove" | "reset"

export type VerifyRemovalInput = ReloadWaitOptions & {
  context: ReloadContext
  id: string
  /** Effective agent before removal or reset, or null when it was absent. */
  before: EffectiveAgent | null
  /** Custom-agent removal confirms only absence; built-in reset confirms absence or a changed effective agent. */
  kind: VerifyRemovalKind
  watch?: ReloadWatch
}

type ReloadObservation = {
  eventObserved: boolean
  settled: boolean
}

type WaitForReloadInput = ReloadWaitOptions & {
  context: ReloadContext
  id: string
  watch?: ReloadWatch
  matches(latest: EffectiveAgent | null, observation: ReloadObservation): boolean
  maskedReason: string
}

type EffectiveRead =
  | { status: "found"; agent: EffectiveAgent }
  | { status: "absent" }
  | { status: "error"; message: string }

async function waitForReload(input: WaitForReloadInput): Promise<VerifyReloadResult> {
  const timeoutMs = input.timeoutMs ?? 5_000
  const pollMs = input.pollMs ?? 100
  // An event only says the host noticed the file. The rebuilt agent state
  // arrives shortly after, so keep polling for a settle window before calling
  // the result masked.
  const settleMs = input.settleMs ?? 1_000
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = input.now ?? Date.now
  const started = now()
  let eventObserved = false
  let eventAt: number | null = null
  let eventTimer: ReturnType<typeof setTimeout> | null = null
  if (input.watch) {
    eventTimer = setTimeout(() => {
      input.watch?.dispose()
    }, timeoutMs)
    void input.watch.event.then((observed) => {
      eventObserved = observed
      if (observed) eventAt = now()
    })
  }

  try {
    await input.context.agent.reload().catch(() => {})
  } catch {
    // Reload is best effort; the config watcher is the normal path.
  }

  try {
    let latest: EffectiveAgent | null = null
    let readError: string | null = null
    for (;;) {
      const read = await readEffective(input.context, input.id)
      if (read.status === "error") {
        readError = read.message
      } else {
        readError = null
        latest = read.status === "found" ? read.agent : null
        const settled = eventAt !== null && now() - eventAt >= settleMs
        if (input.matches(latest, { eventObserved, settled })) {
          return { verified: true, masked: false, effective: latest, reason: null, eventObserved }
        }
        if (settled) {
          return {
            verified: true,
            masked: true,
            effective: latest,
            reason: input.maskedReason,
            eventObserved,
          }
        }
      }
      if (now() - started >= timeoutMs) {
        if (readError !== null) {
          return {
            verified: false,
            masked: false,
            effective: latest,
            reason: `The host agent state could not be read: ${readError}`,
            eventObserved,
          }
        }
        if (eventObserved) {
          return {
            verified: true,
            masked: true,
            effective: latest,
            reason: input.maskedReason,
            eventObserved,
          }
        }
        return {
          verified: false,
          masked: false,
          effective: latest,
          reason: `The host did not confirm the configuration reload within ${timeoutMs} ms.`,
          eventObserved,
        }
      }
      await sleep(pollMs)
    }
  } finally {
    if (eventTimer !== null) clearTimeout(eventTimer)
    input.watch?.dispose()
  }
}

export async function verifyReload(input: VerifyReloadInput): Promise<VerifyReloadResult> {
  const { context, id, saved, before, watch, timeoutMs, pollMs, settleMs, sleep, now } = input
  const explicitBaseline = input.targetBefore !== undefined ? input.targetBefore : input.targetBaseline
  const explicitBaselineGiven = explicitBaseline !== undefined
  const beforeMatchesTargetID =
    before.effective === null || before.effective.id.toLowerCase() === id.toLowerCase()
  const identityChanged =
    input.identityChanged === true ||
    input.renamed === true ||
    (before.effective !== null && !beforeMatchesTargetID)
  const baselineKnown = explicitBaselineGiven || beforeMatchesTargetID
  const targetBaseline = explicitBaselineGiven ? explicitBaseline : beforeMatchesTargetID ? before.effective : null
  return waitForReload({
    context,
    id,
    watch,
    timeoutMs,
    pollMs,
    settleMs,
    sleep,
    now,
    matches: (latest, observation) =>
      latest !== null &&
      (identityChanged
        ? renamedEntryMatches(before, saved, latest, observation, targetBaseline, baselineKnown)
        : savedEntryMatches(before, saved, latest, observation)),
    maskedReason: "The host reloaded the configuration, but the effective agent differs from the saved global entry.",
  })
}

export async function verifyRemoval(input: VerifyRemovalInput): Promise<VerifyReloadResult> {
  const { context, id, before, kind, watch, timeoutMs, pollMs, settleMs, sleep, now } = input
  return waitForReload({
    context,
    id,
    watch,
    timeoutMs,
    pollMs,
    settleMs,
    sleep,
    now,
    matches: (latest) => removalMatches(kind, before, latest),
    maskedReason: "The host reloaded the configuration, but a higher-precedence source still defines this agent.",
  })
}

function removalMatches(kind: VerifyRemovalKind, before: EffectiveAgent | null, latest: EffectiveAgent | null): boolean {
  if (latest === null) return true
  if (kind === "remove") return false
  return !effectiveAgentsEqual(before, latest)
}

function savedEntryMatches(
  before: PreWriteState,
  saved: OwnedAgentEntry,
  current: EffectiveAgent,
  observation: ReloadObservation,
): boolean {
  if (current.description !== saved.description) return false
  if (!modelMatches(before, saved, current, observation)) return false
  if (!systemMatches(before, saved, current)) return false
  return permissionsMatch(before, saved, current)
}

function renamedEntryMatches(
  before: PreWriteState,
  saved: OwnedAgentEntry,
  current: EffectiveAgent,
  observation: ReloadObservation,
  targetBaseline: EffectiveAgent | null,
  baselineKnown: boolean,
): boolean {
  if (current.description !== saved.description) return false
  const settled = observation.eventObserved && observation.settled
  if (saved.model !== null) {
    if (!modelRefEquals(current.model, saved.model)) return false
  } else if (baselineKnown) {
    if (!modelRefEquals(current.model, targetBaseline?.model ?? null)) return false
  } else if (!settled && current.model !== null) {
    return false
  }
  if (saved.system !== null) {
    if (saved.system === "") {
      if (current.system !== null && current.system !== "") return false
    } else if (current.system !== saved.system) {
      return false
    }
  } else if (baselineKnown) {
    if (current.system !== (targetBaseline?.system ?? null)) return false
  } else if (!settled && current.system !== null) {
    return false
  }
  const savedRules = saved.permissions
  const previousOwned = before.owned?.permissions ?? []
  const lowerRules = targetBaseline?.permissions ?? []
  if (savedRules.length > 0) {
    if (!containsInOrder(current.permissions, savedRules)) return false
    if (baselineKnown) return removedRulesAbsent(previousOwned, savedRules, current.permissions, lowerRules)
    return settled || removedRulesAbsent(previousOwned, savedRules, current.permissions, [])
  }
  if (baselineKnown) return permissionsEqual(current.permissions, lowerRules)
  if (settled) return true
  return current.permissions.length === 0
}

function modelMatches(
  before: PreWriteState,
  saved: OwnedAgentEntry,
  current: EffectiveAgent,
  observation: ReloadObservation,
): boolean {
  if (saved.model !== null) return modelRefEquals(current.model, saved.model)
  const previousOwned = before.owned?.model ?? null
  if (previousOwned !== null) {
    if (current.model === null) return true
    if (modelRefEquals(current.model, previousOwned)) return observation.eventObserved && observation.settled
    return false
  }
  return modelRefEquals(current.model, before.effective?.model ?? null)
}

function systemMatches(before: PreWriteState, saved: OwnedAgentEntry, current: EffectiveAgent): boolean {
  if (saved.system !== null) {
    if (saved.system === "") return current.system === null || current.system === ""
    return current.system === saved.system
  }
  const previousOwned = before.owned?.system ?? null
  if (previousOwned !== null) return current.system !== previousOwned
  return current.system === (before.effective?.system ?? null)
}

function permissionsMatch(before: PreWriteState, saved: OwnedAgentEntry, current: EffectiveAgent): boolean {
  const savedRules = saved.permissions
  const previousOwned = before.owned?.permissions ?? []
  const lowerRulesBefore = lowerSourceRules(before)
  if (savedRules.length > 0) {
    if (!containsInOrder(current.permissions, savedRules)) return false
    return removedRulesAbsent(previousOwned, savedRules, current.permissions, lowerRulesBefore)
  }
  if (previousOwned.length > 0) {
    return removedRulesAbsent(previousOwned, [], current.permissions, lowerRulesBefore)
  }
  return permissionsEqual(current.permissions, before.effective?.permissions ?? [])
}

function lowerSourceRules(before: PreWriteState): PermissionRule[] {
  const remaining = [...(before.effective?.permissions ?? [])]
  for (const rule of before.owned?.permissions ?? []) {
    const index = remaining.findIndex((candidate) => sameRule(candidate, rule))
    if (index >= 0) remaining.splice(index, 1)
  }
  return remaining
}

function removedRulesAbsent(
  previousOwned: readonly PermissionRule[],
  savedRules: readonly PermissionRule[],
  effectiveRules: readonly PermissionRule[],
  lowerRulesBefore: readonly PermissionRule[],
): boolean {
  for (const rule of previousOwned) {
    if (savedRules.some((savedRule) => sameRule(savedRule, rule))) continue
    if (lowerRulesBefore.some((lowerRule) => sameRule(lowerRule, rule))) continue
    if (effectiveRules.some((effectiveRule) => sameRule(effectiveRule, rule))) return false
  }
  return true
}

function effectiveAgentsEqual(left: EffectiveAgent | null, right: EffectiveAgent | null): boolean {
  if (left === null || right === null) return left === right
  return (
    left.id === right.id &&
    left.description === right.description &&
    modelRefEquals(left.model, right.model) &&
    left.system === right.system &&
    left.mode === right.mode &&
    left.hidden === right.hidden &&
    permissionsEqual(left.permissions, right.permissions)
  )
}

function permissionsEqual(left: readonly PermissionRule[], right: readonly PermissionRule[]): boolean {
  return left.length === right.length && left.every((rule, index) => sameRule(rule, right[index]!))
}

function containsInOrder(haystack: readonly PermissionRule[], needles: readonly PermissionRule[]): boolean {
  let index = 0
  for (const rule of haystack) {
    if (sameRule(rule, needles[index]!)) index++
    if (index === needles.length) return true
  }
  return needles.length === 0
}

function sameRule(left: PermissionRule, right: PermissionRule): boolean {
  return left.action === right.action && left.resource === right.resource && left.effect === right.effect
}

async function readEffective(context: ReloadContext, id: string): Promise<EffectiveRead> {
  try {
    const response = await context.agent.get({ agentID: id })
    const agent = "data" in response ? response.data : response
    return {
      status: "found",
      agent: {
        id: agent.id,
        description: agent.description ?? null,
        model: agent.model ? formatModelRef({ providerID: agent.model.providerID, modelID: agent.model.id, variant: agent.model.variant }) : null,
        system: agent.system ?? null,
        mode: agent.mode,
        hidden: agent.hidden,
        permissions: [...agent.permissions],
      },
    }
  } catch (error) {
    if (isAgentNotFoundError(error)) return { status: "absent" }
    return { status: "error", message: describeAgentReadError(error) }
  }
}

function isAgentNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "AgentNotFoundError"
}

function describeAgentReadError(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message
    if (typeof message === "string") return message
  }
  return String(error)
}
