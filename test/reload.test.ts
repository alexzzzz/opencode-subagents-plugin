import { describe, expect, test } from "bun:test"
import {
  verifyReload,
  verifyRemoval,
  watchReload,
  type PreWriteState,
  type ReloadAgentInfo,
  type ReloadContext,
} from "../src/reload.ts"
import type { EffectiveAgent, OwnedAgentEntry, PermissionRule } from "../src/types.ts"

const oldRule: PermissionRule = { action: "edit", resource: "*", effect: "ask" }
const newRule: PermissionRule = { action: "edit", resource: "*", effect: "allow" }
const baseRule: PermissionRule = { action: "read", resource: "*", effect: "allow" }

function effective(overrides: Partial<EffectiveAgent> = {}): EffectiveAgent {
  return {
    id: "reviewer",
    description: "New description",
    model: null,
    system: "New prompt",
    mode: "subagent",
    hidden: false,
    permissions: [baseRule, newRule],
    ...overrides,
  }
}

function owned(overrides: Partial<OwnedAgentEntry> = {}): OwnedAgentEntry {
  return {
    description: "Old description",
    model: null,
    system: "Old prompt",
    permissions: [oldRule],
    ...overrides,
  }
}

function before(overrides: Partial<PreWriteState> = {}): PreWriteState {
  return {
    effective: effective({
      description: "Old description",
      model: null,
      system: "Old prompt",
      permissions: [oldRule],
    }),
    owned: owned(),
    ...overrides,
  }
}

const saved: OwnedAgentEntry = {
  description: "New description",
  model: null,
  system: "New prompt",
  permissions: [newRule],
}

function agentInfo(agent: EffectiveAgent): ReloadAgentInfo {
  let model: ReloadAgentInfo["model"] = null
  if (agent.model !== null) {
    const hash = agent.model.lastIndexOf("#")
    const base = hash >= 0 ? agent.model.slice(0, hash) : agent.model
    const variant = hash >= 0 ? agent.model.slice(hash + 1) : undefined
    const slash = base.indexOf("/")
    model = {
      providerID: base.slice(0, slash),
      id: base.slice(slash + 1),
      ...(variant !== undefined ? { variant } : {}),
    }
  }
  return {
    id: agent.id,
    description: agent.description,
    model,
    system: agent.system,
    mode: agent.mode,
    hidden: agent.hidden,
    permissions: agent.permissions,
  }
}

function agentNotFoundError(): Error & { _tag: "AgentNotFoundError" } {
  return Object.assign(new Error("Agent not found"), { _tag: "AgentNotFoundError" as const })
}

function context(
  initial: EffectiveAgent | null,
  failGet?: (call: number) => unknown,
): ReloadContext & {
  set(value: EffectiveAgent | null): void
  trigger(): void
  activeSubscriptions(): number
} {
  let current = initial
  let pending: Array<(result: IteratorResult<{ type: string }>) => void> = []
  let active = 0
  let getCalls = 0
  return {
    agent: {
      async get() {
        const failure = failGet?.(++getCalls)
        if (failure !== undefined) throw failure
        if (current === null) throw agentNotFoundError()
        return { data: agentInfo(current) }
      },
      async list() {
        return { data: current === null ? [] : [agentInfo(current)] }
      },
      async reload() {},
    },
    event: {
      subscribe(options) {
        active++
        let closed = false
        const close = () => {
          if (closed) return
          closed = true
          active--
          const waiters = pending
          pending = []
          for (const resolve of waiters) resolve({ done: true, value: undefined })
        }
        if (options.signal?.aborted) close()
        else options.signal?.addEventListener("abort", close, { once: true })
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (closed) return Promise.resolve({ done: true as const, value: undefined })
                return new Promise<IteratorResult<{ type: string }>>((resolve) => pending.push(resolve))
              },
            }
          },
        }
      },
    },
    set(value) {
      current = value
    },
    trigger() {
      const waiters = pending
      pending = []
      for (const resolve of waiters) resolve({ value: { type: "config.updated" }, done: false })
    },
    activeSubscriptions() {
      return active
    },
  }
}

function fakeClock() {
  let now = 0
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
    },
  }
}

describe("save reload verification", () => {
  test("accepts a matching effective agent", async () => {
    const ctx = context(effective())
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("accepts owned permission rules in order with lower-source rules appended", async () => {
    const ctx = context(effective({ permissions: [baseRule, newRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, permissions: [newRule] },
      before: before(),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("reports unconfirmed when no event arrives and the effective description is stale", async () => {
    const ctx = context(effective({ description: "Old description" }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("reports unconfirmed when a cleared prompt has not been applied without a reload event", async () => {
    const ctx = context(effective({ system: "Old prompt" }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, system: "" },
      before: before(),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("confirms a cleared prompt when the effective prompt becomes empty", async () => {
    const ctx = context(effective({ system: "" }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, system: "" },
      before: before(),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("confirms a cleared prompt when the effective prompt is absent", async () => {
    const ctx = context(effective({ system: null }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, system: "" },
      before: before(),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("reports unconfirmed when resetting a model to inherit leaves the old model effective", async () => {
    const ctx = context(effective({ model: "anthropic/claude" }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null },
      before: before({
        owned: owned({ model: "anthropic/claude" }),
        effective: effective({ description: "Old description", model: "anthropic/claude", system: "Old prompt", permissions: [oldRule] }),
      }),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
  })

  test("confirms an inherited-equal model reset after an observed reload event and the settle window", async () => {
    const ctx = context(effective({ model: "anthropic/claude" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null },
      before: before({
        owned: owned({ model: "anthropic/claude" }),
        effective: effective({ description: "Old description", model: "anthropic/claude", system: "Old prompt", permissions: [oldRule] }),
      }),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
    expect(result.reason).toBeNull()
    expect(result.eventObserved).toBe(true)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("reports an inherited-equal model reset as unconfirmed without an observed reload event", async () => {
    const ctx = context(effective({ model: "anthropic/claude" }))
    const watch = watchReload(ctx)
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null },
      before: before({
        owned: owned({ model: "anthropic/claude" }),
        effective: effective({ description: "Old description", model: "anthropic/claude", system: "Old prompt", permissions: [oldRule] }),
      }),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.eventObserved).toBe(false)
    expect(result.reason).toContain("did not confirm")
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("treats a model reset to inherit with a different effective model as masked after an observed event", async () => {
    const ctx = context(effective({ model: "openai/gpt" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null },
      before: before({
        owned: owned({ model: "anthropic/claude" }),
        effective: effective({ description: "Old description", model: "anthropic/claude", system: "Old prompt", permissions: [oldRule] }),
      }),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(true)
    expect(result.reason).toContain("differs")
    expect(result.eventObserved).toBe(true)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("confirms a model reset to inherit when the old model clears", async () => {
    const ctx = context(effective({ model: null }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null },
      before: before({
        owned: owned({ model: "anthropic/claude" }),
        effective: effective({ description: "Old description", model: "anthropic/claude", system: "Old prompt", permissions: [oldRule] }),
      }),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("reports unconfirmed when removing all rules leaves the old owned rules effective", async () => {
    const ctx = context(effective({ permissions: [oldRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, permissions: [] },
      before: before(),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
  })

  test("confirms removed rules disappear while lower-source rules remain", async () => {
    const ctx = context(effective({ permissions: [baseRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, permissions: [] },
      before: before(),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("does not confirm while a removed owned rule still appears in effective rules", async () => {
    const ctx = context(effective({ permissions: [newRule, oldRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, permissions: [newRule] },
      before: before({ owned: owned({ permissions: [newRule, oldRule] }) }),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
  })

  test("accepts a removed owned rule that already came from a lower source before the save", async () => {
    const ctx = context(effective({ permissions: [oldRule, baseRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, permissions: [] },
      before: before({
        effective: effective({
          description: "Old description",
          model: null,
          system: "Old prompt",
          permissions: [oldRule, oldRule],
        }),
        owned: owned({ permissions: [oldRule] }),
      }),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("accepts unchanged inherited fields when the entry did not own them before or after", async () => {
    const ctx = context(effective({ system: "Inherited prompt", model: "anthropic/claude", permissions: [baseRule] }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, model: null, system: null, permissions: [] },
      before: before({
        owned: owned({ model: null, system: null, permissions: [] }),
        effective: effective({
          description: "Old description",
          model: "anthropic/claude",
          system: "Inherited prompt",
          permissions: [baseRule],
        }),
      }),
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("reports unconfirmed when an inherited field changes unexpectedly", async () => {
    const ctx = context(effective({ system: "Unexpected prompt" }))
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...saved, system: null },
      before: before({
        owned: owned({ system: null }),
        effective: effective({ description: "Old description", system: "Inherited prompt", permissions: [oldRule] }),
      }),
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
  })

  test("compares new entry empty, null, and absent fields strictly", async () => {
    const emptyBefore: PreWriteState = { effective: null, owned: null }
    const emptySaved: OwnedAgentEntry = {
      description: "Fresh",
      model: null,
      system: null,
      permissions: [],
    }
    const matching = context(
      effective({ description: "Fresh", model: null, system: null, permissions: [] }),
    )
    const accepted = await verifyReload({
      context: matching,
      id: "reviewer",
      saved: emptySaved,
      before: emptyBefore,
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(accepted.verified).toBe(true)

    const wrongEmptySystem = context(
      effective({ description: "Fresh", model: null, system: "", permissions: [] }),
    )
    const rejected = await verifyReload({
      context: wrongEmptySystem,
      id: "reviewer",
      saved: emptySaved,
      before: emptyBefore,
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(rejected.verified).toBe(false)
  })

  test("treats an observed reload event with a different effective value as masked", async () => {
    const ctx = context(effective({ description: "Higher source wins" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(true)
    expect(result.reason).toContain("differs")
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("keeps polling after a reload event until the rebuilt agent settles", async () => {
    const ctx = context(effective({ description: "Old description" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    let now = 0
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 50,
      now: () => now,
      sleep: async (ms) => {
        now += ms
        if (now >= 20) ctx.set(effective())
      },
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("disposes the watcher when verification ends unconfirmed", async () => {
    const ctx = context(effective({ description: "Old description" }))
    const watch = watchReload(ctx)
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      watch,
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("does not confirm a masked save while the host read is failing after an observed event", async () => {
    const ctx = context(effective(), () => Object.assign(new Error("permission denied"), { code: "EACCES" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved,
      before: before(),
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.reason).toContain("permission denied")
    expect(ctx.activeSubscriptions()).toBe(0)
  })
})

describe("removal and reset reload verification", () => {
  test("treats a removal masked when another source still defines the agent", async () => {
    const snapshot = effective()
    const ctx = context(effective())
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: snapshot,
      kind: "remove",
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(true)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("confirms a removal when the effective agent disappears", async () => {
    const ctx = context(null)
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: effective(),
      kind: "remove",
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.effective).toBeNull()
  })

  test("reports a removal as unconfirmed when stale effective state remains", async () => {
    const snapshot = effective()
    const ctx = context(snapshot)
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: snapshot,
      kind: "remove",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("reports a removal as unconfirmed when a changed agent is still present", async () => {
    const snapshot = effective()
    const ctx = context(effective({ description: "Changed elsewhere" }))
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: snapshot,
      kind: "remove",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.effective?.description).toBe("Changed elsewhere")
  })

  test("confirms a built-in reset when the bundled agent differs only in empty or null fields", async () => {
    const snapshot = effective({
      id: "general",
      description: "General",
      model: null,
      system: "",
      permissions: [],
    })
    const bundled = effective({
      id: "general",
      description: "General",
      model: "anthropic/claude",
      system: "Bundled prompt",
      permissions: [],
    })
    const ctx = context(bundled)
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: snapshot,
      kind: "reset",
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
    expect(result.effective).toEqual(bundled)
  })

  test("strictly detects a change between null and empty fields on reset", async () => {
    const snapshot = effective({ id: "general", description: "General", model: null, system: null, permissions: [] })
    const lower = effective({ id: "general", description: "General", model: null, system: "", permissions: [] })
    const ctx = context(lower)
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: snapshot,
      kind: "reset",
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("confirms a reset when the effective agent disappears", async () => {
    const ctx = context(null)
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: effective({ id: "general", description: "General", model: null, system: "", permissions: [] }),
      kind: "reset",
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.effective).toBeNull()
  })

  test("reports a reset as unconfirmed when stale effective state remains unchanged", async () => {
    const snapshot = effective({ id: "general", description: "General", model: null, system: "", permissions: [] })
    const ctx = context(snapshot)
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: snapshot,
      kind: "reset",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("confirms a removal when the pre-removal effective snapshot was absent and the agent stays absent", async () => {
    const ctx = context(null)
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: null,
      kind: "remove",
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
  })

  test("does not confirm a removal when the pre-removal snapshot was absent and an agent is present", async () => {
    const ctx = context(effective())
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: null,
      kind: "remove",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.effective).not.toBeNull()
  })

  test("disposes the watcher when removal verification ends unconfirmed", async () => {
    const snapshot = effective()
    const ctx = context(snapshot)
    const watch = watchReload(ctx)
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: snapshot,
      kind: "remove",
      watch,
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(ctx.activeSubscriptions()).toBe(0)
  })

  test("retries a removal after a transient read error and confirms once the agent disappears", async () => {
    let calls = 0
    const ctx = context(null, (call) => {
      calls = call
      return call <= 2 ? Object.assign(new Error("resource busy"), { code: "EBUSY" }) : undefined
    })
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: effective(),
      kind: "remove",
      timeoutMs: 100,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.effective).toBeNull()
    expect(calls).toBe(3)
  })

  test("reports a removal as unconfirmed when the host read keeps failing", async () => {
    const ctx = context(null, () => Object.assign(new Error("permission denied"), { code: "EACCES" }))
    const result = await verifyRemoval({
      context: ctx,
      id: "reviewer",
      before: effective(),
      kind: "remove",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.effective).toBeNull()
    expect(result.reason).toContain("permission denied")
  })

  test("reports a reset as unconfirmed when the host read returns a permission error", async () => {
    const snapshot = effective({ id: "general", description: "General", model: null, system: "", permissions: [] })
    const ctx = context(snapshot, () => Object.assign(new Error("permission denied"), { code: "EACCES" }))
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: snapshot,
      kind: "reset",
      timeoutMs: 30,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.reason).toContain("permission denied")
  })

  test("does not confirm a masked reset while the host read is failing after an observed event", async () => {
    const snapshot = effective({ id: "general", description: "General", model: null, system: "", permissions: [] })
    const ctx = context(snapshot, () => Object.assign(new Error("permission denied"), { code: "EACCES" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyRemoval({
      context: ctx,
      id: "general",
      before: snapshot,
      kind: "reset",
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.reason).toContain("permission denied")
    expect(ctx.activeSubscriptions()).toBe(0)
  })
})

describe("rename reload verification", () => {
  const oldOwned: OwnedAgentEntry = {
    description: "Old description",
    model: "anthropic/claude",
    system: null,
    permissions: [oldRule],
  }
  const renamedSaved: OwnedAgentEntry = {
    description: "Renamed profile",
    model: null,
    system: null,
    permissions: [],
  }

  test("reports unconfirmed when a built-in override is renamed to a new custom ID without an observed reload event", async () => {
    const ctx = context(
      effective({
        id: "reviewer",
        description: "Renamed profile",
        model: null,
        system: null,
        permissions: [],
      }),
    )
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: renamedSaved,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      timeoutMs: 100,
      pollMs: 1,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.masked).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("accepts a built-in override renamed to a custom Agent ID when the new effective agent has no prompt and the reload event settled", async () => {
    const ctx = context(
      effective({
        id: "reviewer",
        description: "Renamed profile",
        model: null,
        system: null,
        permissions: [],
      }),
    )
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: renamedSaved,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
    expect(result.eventObserved).toBe(true)
    expect(result.effective?.id).toBe("reviewer")
  })

  test("verifies a custom agent renamed to a built-in ID against the target baseline instead of the old identity", async () => {
    const baseline = effective({
      id: "general",
      description: "General",
      model: "anthropic/claude",
      system: "General prompt",
      permissions: [baseRule],
    })
    const ctx = context(effective({ ...baseline, description: "Custom general override" }))
    const result = await verifyReload({
      context: ctx,
      id: "general",
      saved: { description: "Custom general override", model: null, system: null, permissions: [] },
      before: { effective: baseline, owned: oldOwned },
      identityChanged: true,
      timeoutMs: 100,
      pollMs: 1,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("confirms a custom-to-built-in rename after an observed event and settle window without comparing old inherited values", async () => {
    const ctx = context(
      effective({
        id: "general",
        description: "Custom general override",
        model: "anthropic/claude",
        system: "General prompt",
        permissions: [baseRule],
      }),
    )
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "general",
      saved: { description: "Custom general override", model: null, system: null, permissions: [] },
      before: {
        effective: null,
        owned: oldOwned,
      },
      identityChanged: true,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
    expect(result.eventObserved).toBe(true)
  })

  test("reports unconfirmed when a renamed agent's owned description is missing without a reload event", async () => {
    const ctx = context(
      effective({
        id: "reviewer",
        description: "Stale description",
        model: null,
        system: null,
        permissions: [],
      }),
    )
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: renamedSaved,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("reports a stale removed owned permission rule as masked after a settled rename without a target baseline", async () => {
    const ctx = context(
      effective({
        id: "reviewer",
        description: "Renamed profile",
        model: null,
        system: null,
        permissions: [newRule, oldRule],
      }),
    )
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: { ...renamedSaved, permissions: [newRule] },
      before: { effective: null, owned: owned({ system: null, model: null, permissions: [oldRule, newRule] }) },
      identityChanged: true,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.masked).toBe(true)
    expect(result.eventObserved).toBe(true)
  })

  test("reports removed owned rules as masked when a renamed entry removes all rules without a target baseline", async () => {
    const ctx = context(
      effective({
        id: "reviewer",
        description: "Renamed profile",
        model: null,
        system: null,
        permissions: [oldRule],
      }),
    )
    const watch = watchReload(ctx)
    ctx.trigger()
    const result = await verifyReload({
      context: ctx,
      id: "reviewer",
      saved: renamedSaved,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      ...fakeClock(),
    })
    expect(result.masked).toBe(true)
    expect(result.eventObserved).toBe(true)
  })

  test("keeps owned description, model, system, and permission fields verified after rename", async () => {
    const savedOwned: OwnedAgentEntry = {
      description: "Owned rename",
      model: "anthropic/claude",
      system: "Owned prompt",
      permissions: [newRule],
    }
    const matching = context(
      effective({
        id: "renamed",
        description: "Owned rename",
        model: "anthropic/claude",
        system: "Owned prompt",
        permissions: [newRule],
      }),
    )
    const accepted = await verifyReload({
      context: matching,
      id: "renamed",
      saved: savedOwned,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      timeoutMs: 100,
      pollMs: 1,
      ...fakeClock(),
    })
    expect(accepted.verified).toBe(true)
    expect(accepted.masked).toBe(false)

    const missingSystem = context(
      effective({
        id: "renamed",
        description: "Owned rename",
        model: "anthropic/claude",
        system: null,
        permissions: [newRule],
      }),
    )
    const rejected = await verifyReload({
      context: missingSystem,
      id: "renamed",
      saved: savedOwned,
      before: { effective: null, owned: oldOwned },
      identityChanged: true,
      timeoutMs: 50,
      pollMs: 10,
      ...fakeClock(),
    })
    expect(rejected.verified).toBe(false)
    expect(rejected.reason).toContain("did not confirm")
  })
})
