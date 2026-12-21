import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import {
  createFakeNativeHelper,
  createServerFixture,
  readConfigObject,
  type ServerFixture,
} from "./helpers/server.ts"
import { listBackups } from "../src/backups.ts"
import { sha256Text } from "../src/hash.ts"
import type { ReloadWaitOptions } from "../src/reload.ts"
import type { PermissionRule } from "../src/types.ts"

const fixtures: ServerFixture[] = []

async function fixture(options: Parameters<typeof createServerFixture>[0] = {}): Promise<ServerFixture> {
  const value = await createServerFixture(options)
  fixtures.push(value)
  return value
}

function fastReloadTiming(overrides: Partial<ReloadWaitOptions> = {}): ReloadWaitOptions {
  let now = 0
  return {
    timeoutMs: 100,
    pollMs: 10,
    settleMs: 30,
    now: () => now,
    sleep: async (ms: number) => {
      now += ms
    },
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((value) => value.cleanup()))
})

describe("server orchestration snapshot", () => {
  test("lists configured and built-in agents through the RPC handler boundary", async () => {
    const f = await fixture({
      files: {
        "opencode.jsonc": `{\n  // keep me\n  "agents": {\n    "reviewer": {\n      "description": "Reviews changes",\n      "mode": "subagent",\n      "system": "Be strict",\n      "permissions": [{ "action": "edit", "resource": "*", "effect": "ask" }],\n    },\n  },\n}\n`,
      },
      agents: [
        { id: "build", description: "Builds", mode: "primary", hidden: false },
        { id: "general", description: "General", mode: "subagent", hidden: false },
      ],
      models: [{ id: "claude-sonnet-5-5", providerID: "anthropic" }],
    })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.server).toEqual({ version: "2.4.1", platform: process.platform, arch: process.arch })
    expect(snapshot.config.dir).toBe(f.configDir)
    expect(snapshot.config.primaryPath).toBe(f.jsoncPath)
    expect(snapshot.config.writable).toBe(true)
    expect(snapshot.native.available).toBe(true)
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.kind).toBe("custom")
    expect(reviewer?.description).toBe("Reviews changes")
    expect(reviewer?.permissions).toEqual([{ action: "edit", resource: "*", effect: "ask" }])
    expect(reviewer?.target).toEqual({
      path: f.jsoncPath,
      exists: true,
      hash: reviewer?.target?.hash ?? null,
    })
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(
      expect.arrayContaining(["build", "explore", "general", "plan", "reviewer"]),
    )
    expect(f.host.eventSubscriptions).toBe(0)
  })
})

describe("server save orchestration", () => {
  test("creates a new profile in the default JSONC document and confirms the reload", async () => {
    const native = createFakeNativeHelper()
    const f = await fixture({ nativeHelper: native })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes documentation",
      model: null,
      system: "You write docs.",
      permissions: [{ action: "edit", resource: "docs/**", effect: "allow" }],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.path).toBe(f.jsoncPath)
    expect(native.writeAttempts).toBe(1)
    expect(native.lastTemporary).toBe(f.jsoncPath)
    expect(result.created).toBe(true)
    expect(result.backupPath).toBeNull()
    expect(result.masked).toBe(false)
    expect(result.effective?.id).toBe("writer")
    expect(result.effective?.description).toBe("Writes documentation")
    expect(result.effective?.system).toBe("You write docs.")
    expect(result.effective?.permissions).toEqual([{ action: "edit", resource: "docs/**", effect: "allow" }])
    expect(f.host.reloadCalls).toBe(1)
    expect(f.host.activeEventSubscriptions()).toBe(0)
    const config = readConfigObject(f.jsoncPath)
    expect(config).toEqual({
      agents: {
        writer: {
          description: "Writes documentation",
          mode: "subagent",
          system: "You write docs.",
          permissions: [{ action: "edit", resource: "docs/**", effect: "allow" }],
        },
      },
    })
  })

  test("omits the system key when creating a new entry with an empty prompt", async () => {
    const f = await fixture()
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes documentation",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result.status).toBe("saved")
    const config = readConfigObject(f.jsoncPath) as { agents: Record<string, Record<string, unknown>> }
    expect(Object.hasOwn(config.agents.writer!, "system")).toBe(false)
    expect(config.agents.writer).toEqual({ description: "Writes documentation", mode: "subagent" })
  })

  test("accepts an available model with a valid variant", async () => {
    const f = await fixture({
      files: {
        "opencode.jsonc": JSON.stringify({
          agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old" } },
        }),
      },
      models: [
        { id: "claude-sonnet-5-5", providerID: "anthropic", variants: [{ id: "high" }] },
      ],
    })

    const saved = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: "anthropic/claude-sonnet-5-5#high",
      system: "New",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(readFileSync(f.jsoncPath, "utf8")),
    })

    expect(saved.status).toBe("saved")
    if (saved.status !== "saved") return
    expect(saved.effective?.model).toBe("anthropic/claude-sonnet-5-5#high")
    const config = readConfigObject(f.jsoncPath) as { agents: Record<string, Record<string, unknown>> }
    expect(config.agents.reviewer?.model).toBe("anthropic/claude-sonnet-5-5#high")
  })
})

describe("server validation and conflicts", () => {
  test("rejects renaming onto an existing agent ID", async () => {
    const text = JSON.stringify({
      agents: {
        reviewer: { description: "Reviews", mode: "subagent" },
        writer: { description: "Writes", mode: "subagent" },
      },
    })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "writer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("validation")
    expect(result.message).toContain("An agent with this ID already exists.")
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("rejects invalid IDs, descriptions, and duplicate permission rules", async () => {
    const f = await fixture()
    const rule = { action: "edit", resource: "*", effect: "allow" as const }
    const result = await f.handlers.save({
      id: "Bad_ID",
      originalId: null,
      description: " ",
      model: null,
      system: "",
      permissions: [rule, { ...rule }],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("validation")
    expect(result.message).toContain("lower-case kebab-case")
    expect(result.message).toContain("Description is required.")
    expect(result.message).toContain("duplicate permission rule")
    expect(existsSync(f.jsoncPath)).toBe(false)
  })

  test("rejects an invalid or unavailable model", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const base = {
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    }

    const invalid = await f.handlers.save({ ...base, model: "not-a-model" })
    expect(invalid.status).toBe("failed")
    if (invalid.status === "failed") expect(invalid.message).toContain("Model reference must use provider/model")

    const missing = await f.handlers.save({ ...base, model: "anthropic/missing" })
    expect(missing.status).toBe("failed")
    if (missing.status === "failed") expect(missing.message).toContain('Model "anthropic/missing" is not available.')

    f.host.setModels([{ id: "old", providerID: "anthropic", enabled: false }])
    const disabled = await f.handlers.save({ ...base, model: "anthropic/old" })
    expect(disabled.status).toBe("failed")
    if (disabled.status === "failed") expect(disabled.message).toContain('Model "anthropic/old" is not available.')

    f.host.setModels([{ id: "old", providerID: "anthropic", status: "deprecated" }])
    const deprecated = await f.handlers.save({ ...base, model: "anthropic/old" })
    expect(deprecated.status).toBe("failed")
    if (deprecated.status === "failed") expect(deprecated.message).toContain('Model "anthropic/old" is not available.')

    f.host.setModels([{ id: "claude", providerID: "anthropic", variants: [{ id: "low" }] }])
    const variant = await f.handlers.save({ ...base, model: "anthropic/claude#high" })
    expect(variant.status).toBe("failed")
    if (variant.status === "failed") {
      expect(variant.message).toContain('Model variant "high" is not available for "anthropic/claude".')
    }
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("rejects a target path mismatch for existing and new profiles", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })

    const existing = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsonPath,
      baseHash: sha256Text(text),
    })
    expect(existing.status).toBe("failed")
    if (existing.status === "failed") {
      expect(existing.stage).toBe("validation")
      expect(existing.message).toBe("The target path changed since the edit session started.")
    }

    const created = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsonPath,
      baseHash: null,
    })
    expect(created.status).toBe("failed")
    if (created.status === "failed") {
      expect(created.stage).toBe("validation")
      expect(created.message).toBe("A new profile must be written to the default global JSONC document.")
    }
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("returns conflict when the base hash does not match an existing document", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: "stale-hash",
    })

    expect(result).toEqual({
      status: "conflict",
      path: f.jsoncPath,
      expectedHash: "stale-hash",
      currentHash: sha256Text(text),
      message: "The configuration changed on disk after this edit session started.",
    })
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(f.host.eventSubscriptions).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("returns conflict when creating a profile but the default document already exists", async () => {
    const text = JSON.stringify({ agents: {} })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result.status).toBe("conflict")
    if (result.status !== "conflict") return
    expect(result.expectedHash).toBeNull()
    expect(result.currentHash).toBe(sha256Text(text))
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("treats an identical save as a no-op without backup or reload", async () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Reviews",
      "mode": "subagent",
      "system": "Review carefully",
      "permissions": [
        {
          "action": "edit",
          "resource": "*",
          "effect": "ask"
        }
      ]
    }
  }
}
`
    const native = createFakeNativeHelper()
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [{ id: "reviewer", description: "Reviews", system: "Review carefully", mode: "subagent" }],
      nativeHelper: native,
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "Review carefully",
      permissions: [{ action: "edit", resource: "*", effect: "ask" }],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.backupPath).toBeNull()
    expect(result.created).toBe(false)
    expect(result.effective?.id).toBe("reviewer")
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(await listBackups(f.jsoncPath)).toEqual([])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.eventSubscriptions).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
    expect(native.attempts).toBe(0)
    expect(native.writeAttempts).toBe(0)
  })
})

describe("server system prompt ownership", () => {
  test("adds a rule to an entry without a system key and leaves the key absent", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }, null, 2) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [{ id: "reviewer", description: "Reviews", mode: "subagent", system: "Inherited prompt" }],
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [{ action: "read", resource: "*", effect: "deny" }],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.effective?.system).toBe("Inherited prompt")
    const config = readConfigObject(f.jsoncPath) as { agents: Record<string, Record<string, unknown>> }
    expect(Object.hasOwn(config.agents.reviewer!, "system")).toBe(false)
    expect(config.agents.reviewer?.permissions).toEqual([{ action: "read", resource: "*", effect: "deny" }])
  })

  test("keeps an explicit empty system value explicit on save", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent", system: "" } } }, null, 2) + "\n"
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews changes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.effective?.system).toBe("")
    const config = readConfigObject(f.jsoncPath) as { agents: Record<string, Record<string, unknown>> }
    expect(Object.hasOwn(config.agents.reviewer!, "system")).toBe(true)
    expect(config.agents.reviewer?.system).toBe("")
  })

  test("snapshot exposes the inherited prompt hint without making it owned", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }, null, 2) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [{ id: "reviewer", description: "Reviews", mode: "subagent", system: "Inherited prompt" }],
    })
    const snapshot = await f.handlers.snapshot({})
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.system).toBe("")
    expect(reviewer?.inheritedSystem).toBe("Inherited prompt")
    expect(reviewer?.effective?.system).toBe("Inherited prompt")
  })

  test("treats an unchanged save without a system key as inert", async () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Reviews",
      "mode": "subagent"
    }
  }
}
`
    const native = createFakeNativeHelper()
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [{ id: "reviewer", description: "Reviews", mode: "subagent", system: "Inherited prompt" }],
      nativeHelper: native,
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.backupPath).toBeNull()
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(await listBackups(f.jsoncPath)).toEqual([])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.eventSubscriptions).toBe(0)
    expect(native.attempts).toBe(0)
    expect(native.writeAttempts).toBe(0)
  })
})

describe("server rename references", () => {
  test("updates only exact same-config subagent references on rename", async () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "reviewer", "effect": "allow" },
    { "action": "subagent", "resource": "other", "effect": "allow" },
    { "action": "edit", "resource": "reviewer", "effect": "allow" },
  ],
  "agents": {
    "reviewer": {
      "description": "Reviews",
      "mode": "subagent",
      "steps": 4,
    },
    "lead": {
      "description": "Leads",
      "mode": "subagent",
      "permissions": [
        { "action": "subagent", "resource": "Reviewer", "effect": "deny" },
        { "action": "edit", "resource": "reviewer", "effect": "ask" },
      ],
    },
  },
}
`
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "critic",
      originalId: "reviewer",
      description: "Critiques",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.effective?.id).toBe("critic")
    const config = readConfigObject(f.jsoncPath) as {
      permissions: PermissionRule[]
      agents: Record<string, { steps?: number; permissions?: PermissionRule[] }>
    }
    expect(config.agents.reviewer).toBeUndefined()
    expect(config.agents.critic?.steps).toBe(4)
    expect(config.permissions[0]?.resource).toBe("critic")
    expect(config.permissions[1]?.resource).toBe("other")
    expect(config.permissions[2]?.resource).toBe("reviewer")
    expect(config.agents.lead?.permissions?.[0]?.resource).toBe("critic")
    expect(config.agents.lead?.permissions?.[1]?.resource).toBe("reviewer")
    expect(f.host.reloadCalls).toBe(1)
  })
})

describe("server read-only states", () => {
  test("blocks writes when the native helper is unavailable", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({
      files: { "opencode.jsonc": text },
      nativeHelper: null,
      nativeStatus: { available: false, error: "Native helper SHA-256 verification failed.", sha256: null },
    })

    const snapshot = await f.handlers.snapshot({})
    expect(snapshot.config.writable).toBe(true)
    expect(snapshot.config.readOnlyReason).toBe(
      "The native ReplaceFileW helper is unavailable: Native helper SHA-256 verification failed.",
    )
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.editable).toBe(false)
    expect(reviewer?.readOnlyReason).toBe(snapshot.config.readOnlyReason)

    const saved = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })
    expect(saved.status).toBe("read-only")
    if (saved.status === "read-only") {
      expect(saved.reason).toBe("The native ReplaceFileW helper is unavailable: Native helper SHA-256 verification failed.")
    }

    const created = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: sha256Text(text),
    })
    expect(created.status).toBe("read-only")
    if (created.status === "read-only") expect(created.reason).toBe("Native helper SHA-256 verification failed.")

    const removed = await f.handlers.remove({ id: "reviewer", targetPath: f.jsoncPath, baseHash: sha256Text(text) })
    expect(removed.status).toBe("read-only")
    expect(f.host.activeEventSubscriptions()).toBe(0)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("blocks an agent defined by more than one global source", async () => {
    const json = JSON.stringify({ agents: { reviewer: { description: "From json", mode: "subagent" } } })
    const jsonc = JSON.stringify({ agents: { reviewer: { description: "From jsonc", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.json": json, "opencode.jsonc": jsonc } })

    const snapshot = await f.handlers.snapshot({})
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.multiSource).toBe(true)
    expect(reviewer?.editable).toBe(false)
    expect(reviewer?.readOnlyReason).toContain("more than one global source")

    const saved = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(jsonc),
    })
    expect(saved.status).toBe("read-only")
    if (saved.status === "read-only") expect(saved.reason).toContain("more than one global source")

    const removed = await f.handlers.remove({ id: "reviewer", targetPath: f.jsoncPath, baseHash: sha256Text(jsonc) })
    expect(removed.status).toBe("read-only")
    if (removed.status === "read-only") expect(removed.reason).toContain("more than one global source")
    expect(readFileSync(f.jsonPath, "utf8")).toBe(json)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(jsonc)
  })

  test("blocks a Markdown-only agent", async () => {
    const markdown = `---\ndescription: Reviews\n---\nReview carefully.`
    const f = await fixture({ files: { "agents/reviewer.md": markdown } })

    const snapshot = await f.handlers.snapshot({})
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.markdownOnly).toBe(true)
    expect(reviewer?.editable).toBe(false)
    expect(reviewer?.readOnlyReason).toContain("Markdown")

    const saved = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(saved.status).toBe("read-only")
    if (saved.status === "read-only") expect(saved.reason).toContain("Markdown")
    const removed = await f.handlers.remove({ id: "reviewer", targetPath: f.defaultPath, baseHash: null })
    expect(removed.status).toBe("read-only")
    expect(existsSync(f.jsoncPath)).toBe(false)
  })

  test("blocks a V1-shaped JSON entry", async () => {
    const text = JSON.stringify({ agents: { reviewer: { prompt: "Old", permission: { edit: "deny" } } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })

    const snapshot = await f.handlers.snapshot({})
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.v1).toBe(true)
    expect(reviewer?.editable).toBe(false)
    expect(reviewer?.readOnlyReason).toContain("V1")

    const saved = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })
    expect(saved.status).toBe("read-only")
    if (saved.status === "read-only") expect(saved.reason).toContain("V1")
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })

  test("blocks a non-writable configuration file", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    chmodSync(f.jsoncPath, 0o444)
    try {
      const snapshot = await f.handlers.snapshot({})
      expect(snapshot.config.writable).toBe(false)
      expect(snapshot.config.readOnlyReason).toBe("The server configuration is not writable by the server process.")
      const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
      expect(reviewer?.editable).toBe(false)
      expect(reviewer?.readOnlyReason).toBe(snapshot.config.readOnlyReason)

      const saved = await f.handlers.save({
        id: "reviewer",
        originalId: "reviewer",
        description: "Changed",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })
      expect(saved.status).toBe("read-only")
      if (saved.status === "read-only") {
        expect(saved.reason).toBe("The server configuration is not writable by the server process.")
      }
      expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    } finally {
      chmodSync(f.jsoncPath, 0o666)
    }
  })

  test("blocks a primary agent that is outside the subagent manager", async () => {
    const text = JSON.stringify({ agents: { boss: { description: "Boss", mode: "primary" } } })
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [{ id: "boss", description: "Boss", mode: "primary" }],
    })

    const snapshot = await f.handlers.snapshot({})
    const boss = snapshot.agents.find((agent) => agent.id === "boss")
    expect(boss?.editable).toBe(false)
    expect(boss?.readOnlyReason).toBe("Primary agents are outside the subagent manager.")

    const saved = await f.handlers.save({
      id: "boss",
      originalId: "boss",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })
    expect(saved.status).toBe("read-only")
    if (saved.status === "read-only") expect(saved.reason).toBe("Primary agents are outside the subagent manager.")
  })

  test("blocks resetting a built-in without a global override", async () => {
    const f = await fixture({
      agents: [{ id: "general", description: "General", mode: "subagent", hidden: false }],
    })
    const result = await f.handlers.remove({ id: "general", targetPath: f.defaultPath, baseHash: null })
    expect(result).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "No global override exists to reset.",
    })
  })
})

describe("server remove orchestration", () => {
  test("removes a custom agent and confirms its disappearance", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.remove({
      id: "reviewer",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.effective).toBeNull()
    expect(result.masked).toBe(false)
    expect(result.backupPath).not.toBeNull()
    expect(readConfigObject(f.jsoncPath)).toEqual({ agents: {} })
    expect(f.host.reloadCalls).toBe(1)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("rejects a remove with a changed target path or base hash", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })

    const pathMismatch = await f.handlers.remove({ id: "reviewer", targetPath: f.jsonPath, baseHash: sha256Text(text) })
    expect(pathMismatch.status).toBe("failed")
    if (pathMismatch.status === "failed") {
      expect(pathMismatch.stage).toBe("validation")
      expect(pathMismatch.message).toBe("The target path changed since the edit session started.")
    }

    const conflict = await f.handlers.remove({ id: "reviewer", targetPath: f.jsoncPath, baseHash: "stale" })
    expect(conflict.status).toBe("conflict")
    if (conflict.status === "conflict") {
      expect(conflict.expectedHash).toBe("stale")
      expect(conflict.currentHash).toBe(sha256Text(text))
    }

    const missing = await f.handlers.remove({ id: "nobody", targetPath: f.jsoncPath, baseHash: null })
    expect(missing.status).toBe("failed")
    if (missing.status === "failed") {
      expect(missing.stage).toBe("validation")
      expect(missing.message).toBe('Agent "nobody" was not found.')
    }
    expect(f.host.activeEventSubscriptions()).toBe(0)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
  })
})

describe("server persistence failure mapping", () => {
  test("returns conflict when an external file appears before exclusive creation", async () => {
    const external = JSON.stringify({ external: true })
    const native = createFakeNativeHelper({
      onWrite: (target) => writeFileSync(target, external, "utf8"),
    })
    const f = await fixture({ nativeHelper: native })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result).toEqual({
      status: "conflict",
      path: f.defaultPath,
      expectedHash: null,
      currentHash: sha256Text(external),
      message: "The configuration changed on disk after this edit session started.",
    })
    expect(native.writeAttempts).toBe(1)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(external)
    expect(f.host.reloadCalls).toBe(0)
    expect(await listBackups(f.jsoncPath)).toEqual([])
  })

  test("maps a failed exclusive creation of a new configuration", async () => {
    const native = createFakeNativeHelper({ writeError: 5 })
    const f = await fixture({ nativeHelper: native })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result).toEqual({
      status: "failed",
      path: f.defaultPath,
      stage: "publish",
      message: "Exclusive protected creation of the new configuration failed with Win32 error 5.",
      win32Error: 5,
      backupPath: null,
      recoveryRequired: false,
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("maps an external edit during replacement to a conflict", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({
      script: [32],
      onReplace: (target) => writeFileSync(target, "external edit", "utf8"),
    })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result).toEqual({
      status: "conflict",
      path: f.jsoncPath,
      expectedHash: sha256Text(text),
      currentHash: sha256Text("external edit"),
      message: "The configuration changed on disk after this edit session started.",
    })
    expect(readFileSync(f.jsoncPath, "utf8")).toBe("external edit")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("maps a protected temporary-file failure", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ writeError: 5 })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("temporary")
    expect(result.win32Error).toBe(5)
    expect(result.backupPath).toBeNull()
    expect(result.recoveryRequired).toBe(false)
    expect(result.message).toBe("Protected temporary file creation failed with Win32 error 5.")
    expect(native.writeAttempts).toBe(1)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("maps a permanent replacement failure", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ script: [5] })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("replace")
    expect(result.win32Error).toBe(5)
    expect(result.backupPath).not.toBeNull()
    expect(result.recoveryRequired).toBe(false)
    expect(native.attempts).toBe(1)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("retries a sharing violation through the native helper and then commits", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ script: [32] })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    expect(native.attempts).toBe(2)
    expect(readFileSync(f.jsoncPath, "utf8")).toContain("Changed")
  })

  test("maps Win32 error 1177 to a recovery-required failure and keeps the temporary file", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ script: [1177] })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("recovery")
    expect(result.win32Error).toBe(1177)
    expect(result.recoveryRequired).toBe(true)
    expect(result.backupPath).not.toBeNull()
    expect(result.message).toContain("1177")
    expect(native.lastTemporary).not.toBeNull()
    expect(existsSync(native.lastTemporary!)).toBe(true)
  })

  test("retries Win32 errors 1175 and 1176 through the native helper", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ script: [1175, 1176] })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    expect(native.attempts).toBe(3)
    expect(readFileSync(f.jsoncPath, "utf8")).toContain("Changed")
  })

  test("maps a DACL mismatch after replacement to a verify failure", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ daclMatches: false })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.win32Error).toBeNull()
    expect(result.backupPath).not.toBeNull()
    expect(result.recoveryRequired).toBe(true)
    expect(result.message).toBe("The target DACL differs from the original backup DACL.")
    expect(readFileSync(f.jsoncPath, "utf8")).toContain("Changed")
  })

  test("maps a DACL comparison error after replacement", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ daclError: 5 })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.recoveryRequired).toBe(true)
    expect(result.message).toBe("DACL comparison failed with Win32 error 5.")
  })
})

describe("server reload verification", () => {
  test("reports reload-unconfirmed when a cleared prompt has not been applied without an event", async () => {
    const text = JSON.stringify(
      { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old prompt" } } },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    if (result.status === "reload-unconfirmed") {
      expect(result.message).toContain("did not confirm")
      expect(result.backupPath).not.toBeNull()
    }
    expect(f.host.reloadCalls).toBe(1)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports reload-unconfirmed when resetting a model to inherit leaves the old model effective", async () => {
    const text = JSON.stringify(
      {
        agents: {
          reviewer: {
            description: "Reviews",
            mode: "subagent",
            model: "anthropic/claude",
            system: "Prompt",
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "Prompt",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports reload-unconfirmed when removing all rules leaves the old rules effective", async () => {
    const text = JSON.stringify(
      {
        agents: {
          reviewer: {
            description: "Reviews",
            mode: "subagent",
            permissions: [{ action: "edit", resource: "*", effect: "ask" }],
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("confirms cleared prompt, model, and rules when the reload applies them", async () => {
    const text = JSON.stringify(
      {
        agents: {
          reviewer: {
            description: "Reviews",
            mode: "subagent",
            model: "anthropic/claude",
            system: "Old prompt",
            permissions: [{ action: "edit", resource: "*", effect: "ask" }],
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(false)
    expect(result.effective?.model).toBeNull()
    expect(result.effective?.system).toBe("")
    expect(result.effective?.permissions).toEqual([])
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports a masked saved warning after an observed event when the effective agent stays stale", async () => {
    const text = JSON.stringify(
      { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Prompt" } } },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      emitReloadEvent: true,
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "Prompt",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(true)
    expect(result.warning).toContain("higher-precedence")
    expect(result.effective?.description).toBe("Reviews")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("confirms a built-in reset when the bundled agent differs only in empty or null fields", async () => {
    const text = JSON.stringify(
      {
        agents: {
          general: {
            description: "General",
            mode: "subagent",
            system: "",
            model: null,
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        {
          id: "general",
          description: "General",
          mode: "subagent",
          hidden: false,
          system: "Bundled prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [],
        },
      ],
    })
    const result = await f.handlers.remove({
      id: "general",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(false)
    expect(result.effective?.system).toBe("Bundled prompt")
    expect(result.effective?.model).toBe("anthropic/claude")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports reload-unconfirmed when a built-in reset leaves stale effective state", async () => {
    const text = JSON.stringify(
      {
        agents: {
          general: {
            description: "General",
            mode: "subagent",
            system: "",
            model: null,
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        {
          id: "general",
          description: "General",
          mode: "subagent",
          hidden: false,
          system: "Bundled prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [],
        },
      ],
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.remove({
      id: "general",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports a masked removal warning after an observed event when stale state remains", async () => {
    const text = JSON.stringify(
      {
        agents: {
          general: {
            description: "General",
            mode: "subagent",
            system: "",
            model: null,
          },
        },
      },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        {
          id: "general",
          description: "General",
          mode: "subagent",
          hidden: false,
          system: "Bundled prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [],
        },
      ],
      emitReloadEvent: true,
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.remove({
      id: "general",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(true)
    expect(result.warning).toContain("higher-precedence")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("disposes the watcher when a removal fails after commit begins", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({ script: [5] })
    const f = await fixture({ files: { "opencode.jsonc": text }, nativeHelper: native })
    const result = await f.handlers.remove({
      id: "reviewer",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("failed")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })
})
