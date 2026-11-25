import { describe, expect, test } from "bun:test"
import {
  effectiveMatches,
  verifyReload,
  verifyRemoval,
  watchReload,
  type ReloadAgentInfo,
  type ReloadContext,
} from "../src/reload.ts"
import type { AgentProfile, EffectiveAgent } from "../src/types.ts"

const profile: AgentProfile = {
  id: "reviewer",
  description: "New description",
  model: null,
  system: "New prompt",
  permissions: [{ action: "edit", resource: "*", effect: "allow" }],
}

function effective(overrides: Partial<EffectiveAgent> = {}): EffectiveAgent {
  return {
    id: "reviewer",
    description: "New description",
    model: null,
    system: "New prompt",
    mode: "subagent",
    hidden: false,
    permissions: [
      { action: "read", resource: "*", effect: "allow" },
      { action: "edit", resource: "*", effect: "allow" },
    ],
    ...overrides,
  }
}

function context(initial: EffectiveAgent | null): ReloadContext & {
  set(value: EffectiveAgent | null): void
  trigger(): void
} {
  let current = initial
  let pending: Array<(result: IteratorResult<{ type: string }>) => void> = []
  return {
    agent: {
      async get() {
        if (current === null) throw new Error("not found")
        return { data: current as unknown as ReloadAgentInfo }
      },
      async list() {
        return { data: current === null ? [] : [current as unknown as ReloadAgentInfo] }
      },
      async reload() {},
    },
    event: {
      subscribe() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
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
      for (const resolve of pending) resolve({ value: { type: "config.updated" }, done: false })
      pending = []
    },
  }
}

describe("reload verification", () => {
  test("accepts a matching effective agent", async () => {
    const ctx = context(effective())
    const result = await verifyReload({ context: ctx, expected: profile, timeoutMs: 100, pollMs: 1 })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(false)
  })

  test("reports saved-but-unconfirmed when no event arrives and the effective value is stale", async () => {
    const ctx = context(effective({ description: "Old description" }))
    let now = 0
    const result = await verifyReload({
      context: ctx,
      expected: profile,
      timeoutMs: 50,
      pollMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
    expect(result.verified).toBe(false)
    expect(result.reason).toContain("did not confirm")
  })

  test("treats an observed reload event with a different effective value as masked", async () => {
    const ctx = context(effective({ description: "Higher source wins" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    let now = 0
    const result = await verifyReload({
      context: ctx,
      expected: profile,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(true)
    expect(result.reason).toContain("differs")
  })

  test("keeps polling after a reload event until the rebuilt agent settles", async () => {
    const ctx = context(effective({ description: "Old description" }))
    const watch = watchReload(ctx)
    ctx.trigger()
    let now = 0
    const result = await verifyReload({
      context: ctx,
      expected: profile,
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
  })

  test("treats a removal masked when another source still defines the agent", async () => {
    const ctx = context(effective())
    const watch = watchReload(ctx)
    ctx.trigger()
    let now = 0
    const result = await verifyRemoval({
      context: ctx,
      removed: profile,
      watch,
      timeoutMs: 100,
      pollMs: 10,
      settleMs: 30,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
    expect(result.verified).toBe(true)
    expect(result.masked).toBe(true)
  })

  test("confirms a removal when the effective agent disappears", async () => {
    const ctx = context(null)
    const result = await verifyRemoval({
      context: ctx,
      removed: profile,
      timeoutMs: 100,
      pollMs: 1,
    })
    expect(result.verified).toBe(true)
    expect(result.effective).toBeNull()
  })

  test("reports a removal as unconfirmed when the old value remains", async () => {
    const ctx = context(effective())
    let now = 0
    const result = await verifyRemoval({
      context: ctx,
      removed: profile,
      timeoutMs: 30,
      pollMs: 10,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })
    expect(result.verified).toBe(false)
  })

  test("matches permissions in order without requiring an exact full array", () => {
    expect(effectiveMatches(profile, effective())).toBe(true)
    expect(
      effectiveMatches(profile, effective({ permissions: [{ action: "edit", resource: "*", effect: "deny" }] })),
    ).toBe(false)
  })
})
