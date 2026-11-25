import type { AgentProfile, EffectiveAgent, PermissionRule } from "./types.ts"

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

export type VerifyReloadInput = {
  context: ReloadContext
  expected: AgentProfile
  watch?: ReloadWatch
  timeoutMs?: number
  pollMs?: number
  settleMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export type VerifyReloadResult = {
  verified: boolean
  masked: boolean
  effective: EffectiveAgent | null
  reason: string | null
  eventObserved: boolean
}

export async function verifyReload(input: VerifyReloadInput): Promise<VerifyReloadResult> {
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
    for (;;) {
      latest = await readEffective(input.context, input.expected.id)
      const matches = latest !== null && effectiveMatches(input.expected, latest)
    if (matches) {
      return { verified: true, masked: false, effective: latest, reason: null, eventObserved }
    }
    if (eventAt !== null && now() - eventAt >= settleMs) {
      return {
        verified: true,
        masked: true,
        effective: latest,
        reason: "The host reloaded the configuration, but the effective agent differs from the saved global entry.",
        eventObserved,
      }
    }
    if (now() - started >= timeoutMs) {
      if (eventObserved) {
        return {
          verified: true,
          masked: true,
          effective: latest,
          reason: "The host reloaded the configuration, but the effective agent differs from the saved global entry.",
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

async function readEffective(context: ReloadContext, id: string): Promise<EffectiveAgent | null> {
  try {
    const response = await context.agent.get({ agentID: id })
    const agent = "data" in response ? response.data : response
    return {
      id: agent.id,
      description: agent.description ?? null,
      model: agent.model ? `${agent.model.providerID}/${agent.model.id}${agent.model.variant ? `#${agent.model.variant}` : ""}` : null,
      system: agent.system ?? null,
      mode: agent.mode,
      hidden: agent.hidden,
      permissions: [...agent.permissions],
    }
  } catch {
    return null
  }
}

export type VerifyRemovalInput = {
  context: ReloadContext
  removed: AgentProfile
  watch?: ReloadWatch
  timeoutMs?: number
  pollMs?: number
  settleMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export async function verifyRemoval(input: VerifyRemovalInput): Promise<VerifyReloadResult> {
  const timeoutMs = input.timeoutMs ?? 5_000
  const pollMs = input.pollMs ?? 100
  const settleMs = input.settleMs ?? 1_000
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const now = input.now ?? Date.now
  const started = now()
  let eventObserved = false
  let eventAt: number | null = null
  let eventTimer: ReturnType<typeof setTimeout> | null = null
  if (input.watch) {
    eventTimer = setTimeout(() => input.watch?.dispose(), timeoutMs)
    void input.watch.event.then((observed) => {
      eventObserved = observed
      if (observed) eventAt = now()
    })
  }

  try {
    await input.context.agent.reload().catch(() => {})
  } catch {
    // Best effort; the config watcher is the normal path.
  }

  try {
    let latest: EffectiveAgent | null = null
    for (;;) {
      latest = await readEffective(input.context, input.removed.id)
      const changed = latest === null || !effectiveMatches(input.removed, latest)
    if (changed) {
      return { verified: true, masked: false, effective: latest, reason: null, eventObserved }
    }
    if (eventAt !== null && now() - eventAt >= settleMs) {
      return {
        verified: true,
        masked: true,
        effective: latest,
        reason: "The host reloaded the configuration, but a higher-precedence source still defines this agent.",
        eventObserved,
      }
    }
    if (now() - started >= timeoutMs) {
      if (eventObserved) {
        return {
          verified: true,
          masked: true,
          effective: latest,
          reason: "The host reloaded the configuration, but a higher-precedence source still defines this agent.",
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

export function effectiveMatches(expected: AgentProfile, effective: EffectiveAgent): boolean {
  if (expected.description !== "" && expected.description !== (effective.description ?? "")) return false
  if (expected.model !== null && expected.model !== effective.model) return false
  if (expected.system !== "" && expected.system !== (effective.system ?? "")) return false
  if (expected.permissions.length > 0 && !containsInOrder(effective.permissions, expected.permissions)) return false
  return true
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
