import { formatModelRef, modelRefEquals, permissionRulesEqual, samePermissionRule } from "./identity.ts"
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
  const { context, id, saved, before, watch, timeoutMs, pollMs, settleMs, sleep, now, identityChanged = false } = input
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
        ? renamedEntryMatches(before, saved, latest, observation)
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
): boolean {
  if (current.description !== saved.description) return false
  const settled = observation.eventObserved && observation.settled
  // On rename, before.effective is the target ID's pre-write baseline when that
  // ID already existed. An absent target baseline is unknown, not an empty one.
  const baseline = before.effective
  const baselineKnown = baseline !== null
  if (!renamedModelMatches(saved.model, current.model, baseline, baselineKnown, settled)) return false
  if (!renamedSystemMatches(saved.system, current.system, baseline, baselineKnown, settled)) return false
  return renamedPermissionsMatch(before, saved, current, baseline, baselineKnown, settled)
}

function renamedModelMatches(
  savedModel: string | null,
  currentModel: string | null,
  baseline: EffectiveAgent | null,
  baselineKnown: boolean,
  settled: boolean,
): boolean {
  if (savedModel !== null) return modelRefEquals(currentModel, savedModel)
  if (baselineKnown) return modelRefEquals(currentModel, baseline?.model ?? null)
  return settled
}

function renamedSystemMatches(
  savedSystem: string | null,
  currentSystem: string | null,
  baseline: EffectiveAgent | null,
  baselineKnown: boolean,
  settled: boolean,
): boolean {
  if (savedSystem !== null) return savedSystemMatches(savedSystem, currentSystem)
  if (baselineKnown) return currentSystem === (baseline?.system ?? null)
  return settled
}

function renamedPermissionsMatch(
  before: PreWriteState,
  saved: OwnedAgentEntry,
  current: EffectiveAgent,
  baseline: EffectiveAgent | null,
  baselineKnown: boolean,
  settled: boolean,
): boolean {
  const savedRules = saved.permissions
  const previousOwned = before.owned?.permissions ?? []
  const lowerRules = baseline?.permissions ?? []
  if (savedRules.length > 0) {
    return ownedPermissionsMatch(previousOwned, savedRules, current.permissions, lowerRules)
  }
  if (!removedRulesAbsent(previousOwned, [], current.permissions, lowerRules)) return false
  if (baselineKnown) return permissionRulesEqual(current.permissions, lowerRules)
  return settled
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
  if (saved.system !== null) return savedSystemMatches(saved.system, current.system)
  const previousOwned = before.owned?.system ?? null
  if (previousOwned !== null) return current.system !== previousOwned
  return current.system === (before.effective?.system ?? null)
}

function savedSystemMatches(savedSystem: string, currentSystem: string | null): boolean {
  if (savedSystem === "") return currentSystem === null || currentSystem === ""
  return currentSystem === savedSystem
}

function permissionsMatch(before: PreWriteState, saved: OwnedAgentEntry, current: EffectiveAgent): boolean {
  const savedRules = saved.permissions
  const previousOwned = before.owned?.permissions ?? []
  const lowerRulesBefore = lowerSourceRules(before)
  if (savedRules.length > 0) {
    return ownedPermissionsMatch(previousOwned, savedRules, current.permissions, lowerRulesBefore)
  }
  if (previousOwned.length > 0) {
    return removedRulesAbsent(previousOwned, [], current.permissions, lowerRulesBefore)
  }
  return permissionRulesEqual(current.permissions, before.effective?.permissions ?? [])
}

function ownedPermissionsMatch(
  previousOwned: readonly PermissionRule[],
  savedRules: readonly PermissionRule[],
  currentRules: readonly PermissionRule[],
  lowerRulesBefore: readonly PermissionRule[],
): boolean {
  if (!containsInOrder(currentRules, savedRules)) return false
  return removedRulesAbsent(previousOwned, savedRules, currentRules, lowerRulesBefore)
}

function lowerSourceRules(before: PreWriteState): PermissionRule[] {
  const remaining = [...(before.effective?.permissions ?? [])]
  for (const rule of before.owned?.permissions ?? []) {
    const index = remaining.findIndex((candidate) => samePermissionRule(candidate, rule))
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
    if (savedRules.some((savedRule) => samePermissionRule(savedRule, rule))) continue
    if (lowerRulesBefore.some((lowerRule) => samePermissionRule(lowerRule, rule))) continue
    if (effectiveRules.some((effectiveRule) => samePermissionRule(effectiveRule, rule))) return false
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
    permissionRulesEqual(left.permissions, right.permissions)
  )
}

function containsInOrder(haystack: readonly PermissionRule[], needles: readonly PermissionRule[]): boolean {
  let index = 0
  for (const rule of haystack) {
    if (samePermissionRule(rule, needles[index]!)) index++
    if (index === needles.length) return true
  }
  return needles.length === 0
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
