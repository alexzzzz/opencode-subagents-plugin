import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import {
  createFakeNativeHelper,
  createServerFixture,
  readConfigObject,
  type ServerFixture,
} from "./helpers/server.ts"
import { listBackups } from "../src/backups.ts"
import { sha256Text } from "../src/hash.ts"
import { NO_GLOBAL_SOURCE_REASON } from "../src/sources.ts"
import type { ReloadWaitOptions } from "../src/reload.ts"
import type { PermissionRule } from "../src/types.ts"

const fixtures: ServerFixture[] = []
const DENY_WRITE_RIGHTS = "*S-1-1-0:(WD,AD,WEA,WA)"

function icacls(args: string[]): boolean {
  return spawnSync("icacls", args, { stdio: "ignore", windowsHide: true }).status === 0
}

function denyWriteAcl(pathname: string): boolean {
  return icacls([pathname, "/deny", DENY_WRITE_RIGHTS])
}

function restoreAcl(pathname: string): void {
  icacls([pathname, "/remove:d", "*S-1-1-0"])
}

function canDenyWriteAcl(): boolean {
  if (process.platform !== "win32" || process.arch !== "x64") return false
  const dir = mkdtempSync(path.join(tmpdir(), "subagents-dacl-check-"))
  const file = path.join(dir, "probe.txt")
  try {
    writeFileSync(file, "probe", "utf8")
    const fileDenied = denyWriteAcl(file)
    restoreAcl(file)
    const dirDenied = denyWriteAcl(dir)
    restoreAcl(dir)
    return fileDenied && dirDenied
  } catch {
    return false
  } finally {
    restoreAcl(file)
    restoreAcl(dir)
    rmSync(dir, { recursive: true, force: true })
  }
}

const daclDenySupported = canDenyWriteAcl()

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
    expect(native.writeAttempts).toBeGreaterThan(0)
    expect(native.lastTemporary).toBe(f.jsoncPath)
    expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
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

  test("creates built-in overrides with each built-in's bundled mode", async () => {
    const cases = [
      { id: "build", expected: "primary" },
      { id: "plan", expected: "primary" },
      { id: "general", expected: "subagent" },
      { id: "explore", expected: "subagent" },
    ] as const
    for (const { id, expected } of cases) {
      const f = await fixture()
      const result = await f.handlers.save({
        id,
        originalId: null,
        description: `Overrides ${id}`,
        model: null,
        system: "",
        permissions: [],
        targetPath: f.defaultPath,
        baseHash: null,
      })

      expect(result.status).toBe("saved")
      if (result.status !== "saved") continue
      expect(result.effective?.mode).toBe(expected)
      const config = readConfigObject(f.jsoncPath) as { agents: Record<string, Record<string, unknown>> }
      expect(config.agents[id]?.mode).toBe(expected)
    }
  })

  test("renames a built-in override to a custom ID with subagent mode and keeps advanced fields", async () => {
    const text = `{
  "agents": {
    "build": {
      "description": "Old build override",
      "mode": "primary",
      "steps": 6,
    },
  },
}
`
    const f = await fixture({
      files: { "opencode.jsonc": text },
      emitReloadEvent: true,
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "build",
      description: "Custom reviewer",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    const config = readConfigObject(f.jsoncPath) as {
      agents: Record<string, { mode?: string; steps?: number }>
    }
    expect(config.agents.build).toBeUndefined()
    expect(config.agents.reviewer?.mode).toBe("subagent")
    expect(config.agents.reviewer?.steps).toBe(6)
  })

  test("edits a non-conforming stored key in place when the draft ID matches it exactly", async () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "MyAgent", "effect": "allow" },
  ],
  "agents": {
    "MyAgent": {
      "description": "Old description",
      "mode": "subagent",
      "steps": 4,
    },
  },
}
`
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const snapshot = await f.handlers.snapshot({})
    const listed = snapshot.agents.find((agent) => agent.id === "myagent")
    expect(listed?.sources[0]?.id).toBe("MyAgent")

    const result = await f.handlers.save({
      id: "MyAgent",
      originalId: listed?.sources[0]?.id ?? "MyAgent",
      description: "Updated description",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    const config = readConfigObject(f.jsoncPath) as {
      permissions: PermissionRule[]
      agents: Record<string, { description?: string; steps?: number }>
    }
    expect(config.agents.MyAgent?.description).toBe("Updated description")
    expect(config.agents.MyAgent?.steps).toBe(4)
    expect(config.agents.myagent).toBeUndefined()
    expect(config.permissions[0]?.resource).toBe("MyAgent")
    expect(readFileSync(f.jsoncPath, "utf8")).toContain('"MyAgent"')
  })

  test("renames a differently-cased stored key and updates exact subagent references", async () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "MyAgent", "effect": "allow" },
    { "action": "subagent", "resource": "other", "effect": "allow" },
  ],
  "agents": {
    "MyAgent": {
      "description": "Old description",
      "mode": "subagent",
    },
  },
}
`
    const f = await fixture({
      files: { "opencode.jsonc": text },
      emitReloadEvent: true,
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "critic",
      originalId: "MyAgent",
      description: "Critiques",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    const config = readConfigObject(f.jsoncPath) as {
      permissions: PermissionRule[]
      agents: Record<string, unknown>
    }
    expect(config.agents.MyAgent).toBeUndefined()
    expect(config.agents.critic).toBeDefined()
    expect(config.permissions[0]?.resource).toBe("critic")
    expect(config.permissions[1]?.resource).toBe("other")
  })

  test("renames into visible built-in IDs with their bundled mode", async () => {
    const cases = [
      { from: "general", fromMode: "subagent", to: "plan", expected: "primary" },
      { from: "reviewer", fromMode: "subagent", to: "build", expected: "primary" },
      { from: "build", fromMode: "primary", to: "general", expected: "subagent" },
    ] as const
    for (const { from, fromMode, to, expected } of cases) {
      const text = JSON.stringify(
        { agents: { [from]: { description: `Old ${from}`, mode: fromMode, steps: 5 } } },
        null,
        2,
      ) + "\n"
      const f = await fixture({
        files: { "opencode.jsonc": text },
        emitReloadEvent: true,
        reloadTiming: fastReloadTiming(),
      })
      const result = await f.handlers.save({
        id: to,
        originalId: from,
        description: `Overrides ${to}`,
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })

      expect(result.status).toBe("saved")
      if (result.status !== "saved") continue
      const config = readConfigObject(f.jsoncPath) as {
        agents: Record<string, { mode?: string; steps?: number }>
      }
      expect(config.agents[from]).toBeUndefined()
      expect(config.agents[to]?.mode).toBe(expected)
      expect(config.agents[to]?.steps).toBe(5)
    }
  })

  test("preserves stored mode and advanced fields on an in-place edit", async () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "all",
      "steps": 5,
      "color": "blue",
    },
  },
}
`
    const f = await fixture({ files: { "opencode.jsonc": text } })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Updated description",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    const config = readConfigObject(f.jsoncPath) as {
      agents: Record<string, { mode?: string; steps?: number; color?: string }>
    }
    expect(config.agents.reviewer?.mode).toBe("all")
    expect(config.agents.reviewer?.steps).toBe(5)
    expect(config.agents.reviewer?.color).toBe("blue")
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

  test("rejects case-only ID changes for conforming and non-conforming stored keys", async () => {
    const cases = [
      { stored: "helper", draft: "Helper" },
      { stored: "MyAgent", draft: "myagent" },
      { stored: "MyAgent", draft: "MYAGENT" },
    ]
    for (const { stored, draft } of cases) {
      const text = JSON.stringify({ agents: { [stored]: { description: "Old description", mode: "subagent" } } })
      const f = await fixture({ files: { "opencode.jsonc": text } })
      const snapshot = await f.handlers.snapshot({})
      const listed = snapshot.agents.find((agent) => agent.id === stored.toLowerCase())
      const result = await f.handlers.save({
        id: draft,
        originalId: listed?.sources[0]?.id ?? stored,
        description: "Updated description",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })

      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe("validation")
      expect(result.message).toContain("Agent IDs are case-insensitive")
      expect(result.message).toContain(`Keep the stored casing "${stored}"`)
      expect(result.message).toContain("choose a different Agent ID")
      expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
      expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
    }
  })

  test("rejects a case-only draft even when the caller supplies a differently-cased original ID", async () => {
    const cases = [
      { stored: "helper", callerOriginalId: "Helper", draft: "Helper" },
      { stored: "MyAgent", callerOriginalId: "myagent", draft: "myagent" },
    ]
    for (const { stored, callerOriginalId, draft } of cases) {
      const text = JSON.stringify({ agents: { [stored]: { description: "Old description", mode: "subagent" } } })
      const f = await fixture({ files: { "opencode.jsonc": text } })
      const result = await f.handlers.save({
        id: draft,
        originalId: callerOriginalId,
        description: "Updated description",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })

      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe("validation")
      expect(result.message).toContain("Agent IDs are case-insensitive")
      expect(result.message).toContain(`Keep the stored casing "${stored}"`)
      expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
      expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
    }
  })

  test("rejects case-only creates against conforming and non-conforming stored IDs", async () => {
    const conformingText = JSON.stringify({ agents: { helper: { description: "Helps", mode: "subagent" } } })
    const conforming = await fixture({ files: { "opencode.jsonc": conformingText } })
    const createConforming = await conforming.handlers.save({
      id: "Helper",
      originalId: null,
      description: "New profile",
      model: null,
      system: "",
      permissions: [],
      targetPath: conforming.jsoncPath,
      baseHash: sha256Text(conformingText),
    })
    expect(createConforming.status).toBe("failed")
    if (createConforming.status === "failed") {
      expect(createConforming.stage).toBe("validation")
      expect(createConforming.message).toContain("lower-case kebab-case")
      expect(createConforming.message).toContain("An agent with this ID already exists.")
    }
    expect(readFileSync(conforming.jsoncPath, "utf8")).toBe(conformingText)

    const nonConformingText = JSON.stringify({ agents: { MyAgent: { description: "Legacy", mode: "subagent" } } })
    const nonConforming = await fixture({ files: { "opencode.jsonc": nonConformingText } })
    const createNonConforming = await nonConforming.handlers.save({
      id: "myagent",
      originalId: null,
      description: "New profile",
      model: null,
      system: "",
      permissions: [],
      targetPath: nonConforming.jsoncPath,
      baseHash: sha256Text(nonConformingText),
    })
    expect(createNonConforming.status).toBe("failed")
    if (createNonConforming.status === "failed") {
      expect(createNonConforming.stage).toBe("validation")
      expect(createNonConforming.message).toBe("An agent with this ID already exists.")
    }
    expect(readFileSync(nonConforming.jsoncPath, "utf8")).toBe(nonConformingText)
  })

  test("rejects creating a profile with the Agent ID of an effective-only project or system agent", async () => {
    const f = await fixture({
      agents: [
        { id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false },
        { id: "sys", description: "System agent", system: "System prompt", mode: "subagent", hidden: false },
      ],
    })
    for (const id of ["proj", "sys"]) {
      const result = await f.handlers.save({
        id,
        originalId: null,
        description: "Shadowing profile",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.defaultPath,
        baseHash: null,
      })

      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe("validation")
      expect(result.message).toContain("An agent with this ID already exists.")
      expect(existsSync(f.jsoncPath)).toBe(false)
      expect(readdirSync(f.configDir)).toEqual([])
      expect(f.host.reloadCalls).toBe(0)
      expect(f.host.activeEventSubscriptions()).toBe(0)
    }
  })

  test("rejects renaming a global profile onto the Agent ID of an effective-only project or system agent", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        { id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false },
        { id: "sys", description: "System agent", system: "System prompt", mode: "subagent", hidden: false },
      ],
    })
    for (const id of ["proj", "sys"]) {
      const result = await f.handlers.save({
        id,
        originalId: "reviewer",
        description: "Reviews",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })

      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe("validation")
      expect(result.message).toContain("An agent with this ID already exists.")
      expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
      expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
      expect(f.host.reloadCalls).toBe(0)
      expect(f.host.activeEventSubscriptions()).toBe(0)
    }
  })

  test("keeps an effective-only agent read-only with the no-global-source reason when saving it directly", async () => {
    const f = await fixture({
      agents: [{ id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false }],
    })

    const snapshot = await f.handlers.snapshot({})
    const proj = snapshot.agents.find((agent) => agent.id === "proj")
    expect(proj?.sources).toEqual([])
    expect(proj?.target).toBeNull()
    expect(proj?.editable).toBe(false)
    expect(proj?.readOnlyReason).toBe(NO_GLOBAL_SOURCE_REASON)

    const edited = await f.handlers.save({
      id: "proj",
      originalId: "proj",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(edited).toEqual({ status: "read-only", path: f.defaultPath, reason: NO_GLOBAL_SOURCE_REASON })

    const renamed = await f.handlers.save({
      id: "renamed",
      originalId: "proj",
      description: "Changed",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(renamed).toEqual({ status: "read-only", path: f.defaultPath, reason: NO_GLOBAL_SOURCE_REASON })

    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(readdirSync(f.configDir)).toEqual([])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("keeps visible built-in overrides available when an effective-only agent exists", async () => {
    const f = await fixture({
      agents: [
        { id: "general", description: "General", mode: "subagent", hidden: false },
        { id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false },
      ],
    })
    const created = await f.handlers.save({
      id: "general",
      originalId: null,
      description: "Overrides general",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(created.status).toBe("saved")
    if (created.status !== "saved") return
    const config = readConfigObject(f.jsoncPath) as { agents: Record<string, { mode?: string }> }
    expect(config.agents.general?.mode).toBe("subagent")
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

  test("rejects hidden built-in Agent IDs for new profiles and renames", async () => {
    const empty = await fixture()
    const created = await empty.handlers.save({
      id: "summary",
      originalId: null,
      description: "Summary override",
      model: null,
      system: "",
      permissions: [],
      targetPath: empty.defaultPath,
      baseHash: null,
    })
    expect(created.status).toBe("failed")
    if (created.status === "failed") {
      expect(created.stage).toBe("validation")
      expect(created.message.toLowerCase()).toContain("hidden")
    }
    expect(existsSync(empty.jsoncPath)).toBe(false)

    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    for (const hidden of ["title", "summary", "compaction"]) {
      const renamed = await f.handlers.save({
        id: hidden,
        originalId: "reviewer",
        description: "Reviews",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      })
      expect(renamed.status).toBe("failed")
      if (renamed.status === "failed") {
        expect(renamed.stage).toBe("validation")
        expect(renamed.message.toLowerCase()).toContain("hidden")
      }
    }
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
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

  test("retries a sharing violation while reading the default target and then saves", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }, null, 2) + "\n"
    const delays: number[] = []
    let readCalls = 0
    const f = await fixture({
      files: { "opencode.jsonc": text },
      fileReadOptions: {
        sleep: async (ms) => {
          delays.push(ms)
        },
        read: async (pathname) => {
          readCalls++
          if (readCalls === 1) throw Object.assign(new Error("resource busy"), { code: "EBUSY" })
          if (readCalls === 2) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" })
          return readFileSync(pathname)
        },
      },
    })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes docs",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(readCalls).toBe(3)
    expect(delays).toEqual([50, 100])
    expect(result.created).toBe(false)
    expect(f.host.reloadCalls).toBe(1)
    expect(readFileSync(f.jsoncPath, "utf8")).toContain("Writes docs")
  })

  test("reports a structured read failure after exhausting target read retries", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const delays: number[] = []
    let readCalls = 0
    const f = await fixture({
      files: { "opencode.jsonc": text },
      fileReadOptions: {
        sleep: async (ms) => {
          delays.push(ms)
        },
        read: async () => {
          readCalls++
          throw Object.assign(new Error("sharing violation"), { code: "EPERM" })
        },
      },
    })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes docs",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: sha256Text(text),
    })

    expect(result).toEqual({
      status: "failed",
      path: f.defaultPath,
      stage: "read",
      message: `Reading ${f.defaultPath} failed after 5 attempts: EPERM: sharing violation`,
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    })
    expect(readCalls).toBe(5)
    expect(delays).toEqual([50, 100, 200, 400])
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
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
    const f = await fixture({
      files: { "opencode.jsonc": text },
      emitReloadEvent: true,
      reloadTiming: fastReloadTiming(),
    })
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

  test("blocks a configuration file with the read-only attribute", async () => {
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
      expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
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
    const mismatched = await f.handlers.remove({ id: "general", targetPath: f.jsonPath, baseHash: "stale" })
    expect(mismatched).toEqual({
      status: "read-only",
      path: f.jsonPath,
      reason: "No global override exists to reset.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("refuses removal of an effective-only custom agent with a read-only result", async () => {
    const f = await fixture({
      agents: [{ id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false }],
    })

    const snapshot = await f.handlers.snapshot({})
    const proj = snapshot.agents.find((agent) => agent.id === "proj")
    expect(proj?.sources).toEqual([])
    expect(proj?.target).toBeNull()
    expect(proj?.editable).toBe(false)
    expect(proj?.readOnlyReason).toContain("no global JSON or JSONC source")

    const removed = await f.handlers.remove({ id: "proj", targetPath: f.defaultPath, baseHash: null })
    expect(removed.status).toBe("read-only")
    if (removed.status === "read-only") {
      expect(removed.reason).toContain("no global JSON or JSONC source")
    }
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("refuses resetting a built-in without a global override when the native helper is unavailable", async () => {
    const f = await fixture({
      agents: [{ id: "general", description: "General", mode: "subagent", hidden: false }],
      nativeHelper: null,
    })
    const snapshot = await f.handlers.snapshot({})
    const general = snapshot.agents.find((agent) => agent.id === "general")
    expect(general?.readOnlyReason).toContain("native ReplaceFileW helper is unavailable")

    const result = await f.handlers.remove({ id: "general", targetPath: f.defaultPath, baseHash: null })
    expect(result).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "No global override exists to reset.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("refuses resetting a built-in without a global override when the configuration is not writable", async () => {
    const native = createFakeNativeHelper({ writeError: 5 })
    const f = await fixture({
      agents: [{ id: "general", description: "General", mode: "subagent", hidden: false }],
      nativeHelper: native,
    })
    const snapshot = await f.handlers.snapshot({})
    expect(snapshot.config.writable).toBe(false)

    const result = await f.handlers.remove({ id: "general", targetPath: f.defaultPath, baseHash: null })
    expect(result).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "No global override exists to reset.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("refuses removal of an effective-only custom agent with the no-global reason when the native helper is unavailable", async () => {
    const f = await fixture({
      agents: [{ id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false }],
      nativeHelper: null,
    })
    const snapshot = await f.handlers.snapshot({})
    const proj = snapshot.agents.find((agent) => agent.id === "proj")
    expect(proj?.readOnlyReason).toContain("native ReplaceFileW helper is unavailable")

    const removed = await f.handlers.remove({ id: "proj", targetPath: f.defaultPath, baseHash: null })
    expect(removed).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "This agent has no global JSON or JSONC source; it is defined only by project or system sources.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("refuses removal of an effective-only custom agent with the no-global reason when the configuration has a parse error", async () => {
    const f = await fixture({
      files: { "opencode.jsonc": "{ invalid" },
      agents: [{ id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false }],
    })
    const snapshot = await f.handlers.snapshot({})
    const proj = snapshot.agents.find((agent) => agent.id === "proj")
    expect(proj?.readOnlyReason).toContain("JSONC parse error")

    const removed = await f.handlers.remove({ id: "proj", targetPath: f.jsoncPath, baseHash: null })
    expect(removed).toEqual({
      status: "read-only",
      path: f.jsoncPath,
      reason: "This agent has no global JSON or JSONC source; it is defined only by project or system sources.",
    })
    expect(readFileSync(f.jsoncPath, "utf8")).toBe("{ invalid")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("keeps a built-in without a global override editable while refusing removal", async () => {
    const f = await fixture({
      agents: [{ id: "general", description: "General", mode: "subagent", hidden: false }],
    })

    const snapshot = await f.handlers.snapshot({})
    const general = snapshot.agents.find((agent) => agent.id === "general")
    expect(general?.sources).toEqual([])
    expect(general?.target).toEqual({ path: f.defaultPath, exists: false, hash: null })
    expect(general?.editable).toBe(true)
    expect(general?.readOnlyReason).toBeNull()
  })
})

describe("configuration writability", () => {
  test("checks a writable existing file without changing its content", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(true)
    expect(snapshot.config.readOnlyReason).toBeNull()
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.editable).toBe(true)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(text)
    expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
  })

  test("probes a missing target directory and removes only its own probe file", async () => {
    const f = await fixture({ files: { "keep.txt": "keep me" } })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(true)
    expect(snapshot.config.readOnlyReason).toBeNull()
    expect(readdirSync(f.configDir)).toEqual(["keep.txt"])
    expect(readFileSync(path.join(f.configDir, "keep.txt"), "utf8")).toBe("keep me")
  })

  test("reports a missing target directory as read-only when the native probe fails", async () => {
    const native = createFakeNativeHelper({ writeError: 5 })
    const f = await fixture({ files: { "keep.txt": "keep me" }, nativeHelper: native })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(false)
    expect(snapshot.config.readOnlyReason).toBe("The server configuration is not writable by the server process.")
    expect(native.writeAttempts).toBeGreaterThan(0)
    expect(readdirSync(f.configDir)).toEqual(["keep.txt"])

    const saved = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(saved).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "The server configuration is not writable by the server process.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(readdirSync(f.configDir)).toEqual(["keep.txt"])
  })

  test("probes the default target directory for a new profile when opencode.json exists", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper()
    const f = await fixture({ files: { "opencode.json": text }, nativeHelper: native })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(true)
    expect(snapshot.config.readOnlyReason).toBeNull()
    expect(native.writeAttempts).toBeGreaterThan(0)
    expect(path.dirname(native.lastTemporary!)).toBe(f.configDir)
    expect(path.basename(native.lastTemporary!)).toStartWith(".subagents-write-probe-")
    expect(readdirSync(f.configDir)).toEqual(["opencode.json"])
    expect(existsSync(f.jsoncPath)).toBe(false)
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.editable).toBe(true)
    expect(reviewer?.readOnlyReason).toBeNull()
  })

  test("reports a missing default target in an unwritable directory as read-only even when opencode.json exists", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const native = createFakeNativeHelper({
      writeError: (pathname) => (path.basename(pathname).startsWith(".subagents-write-probe-") ? 5 : undefined),
    })
    const f = await fixture({ files: { "opencode.json": text }, nativeHelper: native })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(false)
    expect(snapshot.config.readOnlyReason).toBe("The server configuration is not writable by the server process.")
    expect(native.writeAttempts).toBeGreaterThan(0)
    expect(readdirSync(f.configDir)).toEqual(["opencode.json"])
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")
    expect(reviewer?.editable).toBe(true)
    expect(reviewer?.readOnlyReason).toBeNull()

    const saved = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })
    expect(saved).toEqual({
      status: "read-only",
      path: f.defaultPath,
      reason: "The server configuration is not writable by the server process.",
    })
    expect(existsSync(f.jsoncPath)).toBe(false)
    expect(readFileSync(f.jsonPath, "utf8")).toBe(text)
    expect(readdirSync(f.configDir)).toEqual(["opencode.json"])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test.skipIf(!daclDenySupported)("reports a missing default target in a DACL-denied directory as read-only when opencode.json exists", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.json": text } })
    try {
      expect(denyWriteAcl(f.configDir)).toBe(true)
      const snapshot = await f.handlers.snapshot({})
      expect(snapshot.config.writable).toBe(false)
      expect(snapshot.config.readOnlyReason).toBe("The server configuration is not writable by the server process.")

      const saved = await f.handlers.save({
        id: "writer",
        originalId: null,
        description: "Writes",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.defaultPath,
        baseHash: null,
      })
      expect(saved.status).toBe("read-only")
      if (saved.status === "read-only") {
        expect(saved.reason).toBe("The server configuration is not writable by the server process.")
      }
      expect(existsSync(f.jsoncPath)).toBe(false)
      expect(readdirSync(f.configDir)).toEqual(["opencode.json"])
      expect(readFileSync(f.jsonPath, "utf8")).toBe(text)
      expect(f.host.reloadCalls).toBe(0)
    } finally {
      restoreAcl(f.configDir)
    }
  }, 20_000)

  test("does not remove an existing path when the directory probe fails to create one", async () => {
    let probed: string | null = null
    const native = createFakeNativeHelper({
      writeError: 80,
      onWrite: (pathname) => {
        probed = pathname
        writeFileSync(pathname, "existing", "utf8")
      },
    })
    const f = await fixture({ files: { "keep.txt": "keep me" }, nativeHelper: native })

    const snapshot = await f.handlers.snapshot({})

    expect(snapshot.config.writable).toBe(false)
    expect(probed).not.toBeNull()
    expect(path.dirname(probed!)).toBe(f.configDir)
    expect(readFileSync(probed!, "utf8")).toBe("existing")
    expect(readFileSync(path.join(f.configDir, "keep.txt"), "utf8")).toBe("keep me")
  })

  test.skipIf(!daclDenySupported)("blocks an existing file whose DACL denies write access", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } })
    const f = await fixture({ files: { "opencode.jsonc": text } })
    try {
      expect(denyWriteAcl(f.jsoncPath)).toBe(true)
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
      expect(readdirSync(f.configDir)).toEqual(["opencode.jsonc"])
    } finally {
      restoreAcl(f.jsoncPath)
    }
  }, 20_000)

  test.skipIf(!daclDenySupported)("reports a missing target in an unwritable directory as read-only", async () => {
    const f = await fixture({ files: { "keep.txt": "keep me" } })
    try {
      expect(denyWriteAcl(f.configDir)).toBe(true)
      const snapshot = await f.handlers.snapshot({})
      expect(snapshot.config.writable).toBe(false)
      expect(snapshot.config.readOnlyReason).toBe("The server configuration is not writable by the server process.")
      const general = snapshot.agents.find((agent) => agent.id === "general")
      expect(general?.editable).toBe(false)
      expect(general?.readOnlyReason).toBe(snapshot.config.readOnlyReason)

      const saved = await f.handlers.save({
        id: "writer",
        originalId: null,
        description: "Writes",
        model: null,
        system: "",
        permissions: [],
        targetPath: f.defaultPath,
        baseHash: null,
      })
      expect(saved.status).toBe("read-only")
      if (saved.status === "read-only") {
        expect(saved.reason).toBe("The server configuration is not writable by the server process.")
      }
      expect(existsSync(f.jsoncPath)).toBe(false)
      expect(readdirSync(f.configDir)).toEqual(["keep.txt"])
      expect(readFileSync(path.join(f.configDir, "keep.txt"), "utf8")).toBe("keep me")
    } finally {
      restoreAcl(f.configDir)
    }
  }, 20_000)
})

describe("server remove orchestration", () => {
  test("lists, edits, and renames a BOM-prefixed configuration with raw-text hashes and backups", async () => {
    const bom = "\uFEFF"
    const text =
      bom +
      `{
  // keep global note
  "agents": {
    "reviewer": {
      "description": "Reviews changes",
      "mode": "subagent",
      "system": "Be strict",
    },
  },
}
`
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        { id: "reviewer", description: "Reviews changes", mode: "subagent", system: "Be strict", hidden: false },
        { id: "general", description: "General", mode: "subagent", hidden: false },
      ],
      emitReloadEvent: true,
    })

    const snapshot = await f.handlers.snapshot({})
    expect(snapshot.config.readOnlyReason).toBeNull()
    const reviewer = snapshot.agents.find((agent) => agent.id === "reviewer")!
    expect(reviewer.editable).toBe(true)
    expect(reviewer.target).toEqual({ path: f.jsoncPath, exists: true, hash: sha256Text(text) })

    const edited = await f.handlers.save({
      id: "reviewer",
      originalId: "reviewer",
      description: "Reviews more changes",
      model: null,
      system: "Be strict",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })
    expect(edited.status).toBe("saved")
    if (edited.status !== "saved") return
    const editedText = readFileSync(f.jsoncPath, "utf8")
    expect(editedText.startsWith(bom)).toBe(true)
    expect(editedText.startsWith(bom + bom)).toBe(false)
    expect(editedText).toContain("// keep global note")
    expect(edited.hash).toBe(sha256Text(editedText))
    expect(edited.backupPath).not.toBeNull()
    expect(readFileSync(edited.backupPath!, "utf8")).toBe(text)

    const renamed = await f.handlers.save({
      id: "critic",
      originalId: "reviewer",
      description: "Reviews more changes",
      model: null,
      system: "Be strict",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: edited.hash,
    })
    expect(renamed.status).toBe("saved")
    if (renamed.status !== "saved") return
    const renamedText = readFileSync(f.jsoncPath, "utf8")
    expect(renamedText.startsWith(bom)).toBe(true)
    expect(renamedText.startsWith(bom + bom)).toBe(false)
    expect(renamedText).toContain("// keep global note")
    expect(renamed.hash).toBe(sha256Text(renamedText))
    expect(readFileSync(renamed.backupPath!, "utf8")).toBe(editedText)
    const parsed = readConfigObject(f.jsoncPath) as { agents: Record<string, unknown> }
    expect(parsed.agents.reviewer).toBeUndefined()
    expect(parsed.agents.critic).toBeDefined()
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("resets a built-in override and removes a custom profile in a BOM-prefixed configuration", async () => {
    const bom = "\uFEFF"
    const text =
      bom +
      `{
  "agents": {
    "general": { "description": "Custom general", "mode": "subagent" },
    "reviewer": { "description": "Reviews", "mode": "subagent" },
  },
}
`
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        { id: "general", description: "Custom general", mode: "subagent", hidden: false },
        { id: "reviewer", description: "Reviews", mode: "subagent", hidden: false },
      ],
      emitReloadEvent: true,
    })

    const reset = await f.handlers.remove({ id: "general", targetPath: f.jsoncPath, baseHash: sha256Text(text) })
    expect(reset.status).toBe("saved")
    if (reset.status !== "saved") return
    const resetText = readFileSync(f.jsoncPath, "utf8")
    expect(resetText.startsWith(bom)).toBe(true)
    expect(resetText.startsWith(bom + bom)).toBe(false)
    expect(reset.hash).toBe(sha256Text(resetText))
    expect(readFileSync(reset.backupPath!, "utf8")).toBe(text)
    const afterReset = readConfigObject(f.jsoncPath) as { agents: Record<string, unknown> }
    expect(afterReset.agents.general).toBeUndefined()
    expect(afterReset.agents.reviewer).toBeDefined()

    const removed = await f.handlers.remove({ id: "reviewer", targetPath: f.jsoncPath, baseHash: reset.hash })
    expect(removed.status).toBe("saved")
    if (removed.status !== "saved") return
    const removedText = readFileSync(f.jsoncPath, "utf8")
    expect(removedText.startsWith(bom)).toBe(true)
    expect(removedText.startsWith(bom + bom)).toBe(false)
    expect(removed.hash).toBe(sha256Text(removedText))
    expect(readFileSync(removed.backupPath!, "utf8")).toBe(resetText)
    expect(readConfigObject(f.jsoncPath)).toEqual({ agents: {} })
  })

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
    let targetPath = ""
    const native = createFakeNativeHelper({
      onWrite: (target) => {
        if (target === targetPath) writeFileSync(target, external, "utf8")
      },
    })
    const f = await fixture({ nativeHelper: native })
    targetPath = f.defaultPath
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
    expect(native.lastTemporary).toBe(f.defaultPath)
    expect(readFileSync(f.jsoncPath, "utf8")).toBe(external)
    expect(f.host.reloadCalls).toBe(0)
    expect(await listBackups(f.jsoncPath)).toEqual([])
  })

  test("maps a failed exclusive creation of a new configuration", async () => {
    let targetPath = ""
    const native = createFakeNativeHelper({
      writeError: (pathname) => (pathname === targetPath ? 5 : undefined),
    })
    const f = await fixture({ nativeHelper: native })
    targetPath = f.defaultPath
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
    expect(readdirSync(f.configDir)).toEqual([])
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("maps an unreadable configuration to a structured read failure", async () => {
    const f = await fixture({ files: { "opencode.jsonc": '{"agents":{}}' } })
    rmSync(f.jsoncPath, { force: true })
    mkdirSync(f.jsoncPath)
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: null,
      description: "Reviews",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: null,
    })

    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("read")
    expect(result.win32Error).toBeNull()
    expect(result.message).toContain("EISDIR")
    expect(result.backupPath).toBeNull()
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

  test("confirms an inherited-equal model reset after an observed reload event and settle window", async () => {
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
      emitReloadEvent: true,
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

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(false)
    expect(result.warning).toBeNull()
    expect(result.effective?.model).toBe("anthropic/claude")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("reports a masked warning for a model reset to inherit whose effective model differs after an observed event", async () => {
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
      emitReloadEvent: true,
      onReload: (host) =>
        host.setAgent({
          id: "reviewer",
          description: "Reviews",
          model: { providerID: "openai", id: "gpt" },
          system: "Prompt",
          mode: "subagent",
          hidden: false,
          permissions: [],
        }),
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

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(true)
    expect(result.warning).toContain("higher-precedence")
    expect(result.effective?.model).toBe("openai/gpt")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("confirms an unconfirmed inherited-equal model reset on recheck once the reload event arrives", async () => {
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
    if (result.status !== "reload-unconfirmed") return
    expect(result.recheck.kind).toBe("save")
    if (result.recheck.kind !== "save") return
    expect(result.recheck.before.owned?.model).toBe("anthropic/claude")

    const stale = await f.handlers.recheck({ agentId: "reviewer" })
    expect(stale.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)

    f.host.emitReloadEvent = true
    const confirmed = await f.handlers.recheck({ agentId: "reviewer" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.masked).toBe(false)
    expect(confirmed.warning).toBeNull()
    expect(confirmed.effective?.model).toBe("anthropic/claude")
    expect(confirmed.path).toBe(result.path)
    expect(confirmed.hash).toBe(result.hash)
    expect(confirmed.backupPath).toBe(result.backupPath)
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

  test("confirms a cleared prompt when the effective prompt becomes absent", async () => {
    const text = JSON.stringify(
      { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old prompt" } } },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: (host) =>
        host.setAgent({
          id: "reviewer",
          description: "Reviews",
          model: null,
          system: null,
          mode: "subagent",
          hidden: false,
          permissions: [],
        }),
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

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.effective?.system).toBeNull()
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("disposes the watcher when save verification throws", async () => {
    const text = JSON.stringify(
      { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old prompt" } } },
      null,
      2,
    ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming({
        sleep: async () => {
          throw new Error("save verification interrupted")
        },
      }),
    })
    await expect(
      f.handlers.save({
        id: "reviewer",
        originalId: "reviewer",
        description: "Changed",
        model: null,
        system: "Old prompt",
        permissions: [],
        targetPath: f.jsoncPath,
        baseHash: sha256Text(text),
      }),
    ).rejects.toThrow("save verification interrupted")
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

  test("reports custom removal unconfirmed when a changed agent is still present", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }, null, 2) + "\n"
    const changed = {
      id: "reviewer",
      description: "Changed elsewhere",
      model: null,
      system: null,
      mode: "subagent" as const,
      hidden: false,
      permissions: [],
    }
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: (host) => host.setAgent(changed),
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.remove({
      id: "reviewer",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    if (result.status !== "reload-unconfirmed") return
    expect(result.recheck.kind).toBe("remove")
    expect(result.recheck.before.effective?.description).toBe("Reviews")
    expect(f.host.activeEventSubscriptions()).toBe(0)

    const recheck = await f.handlers.recheck({ agentId: "reviewer" })
    expect(recheck.status).toBe("reload-unconfirmed")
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

describe("server recheck after unconfirmed operations", () => {
  test("confirms an unconfirmed save against its saved intent with the descriptor path, hash, and backup", async () => {
    const text =
      JSON.stringify(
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
    if (result.status !== "reload-unconfirmed") return
    const hashAfterSave = sha256Text(readFileSync(f.jsoncPath, "utf8"))
    expect(result.path).toBe(f.jsoncPath)
    expect(result.hash).toBe(hashAfterSave)
    expect(result.backupPath).not.toBeNull()
    expect(result.recheck).toEqual({
      kind: "save",
      agentId: "reviewer",
      saved: {
        description: "Reviews",
        model: null,
        system: "",
        permissions: [],
      },
      before: {
        effective: {
          id: "reviewer",
          description: "Reviews",
          model: "anthropic/claude",
          system: "Old prompt",
          mode: "subagent",
          hidden: false,
          permissions: [{ action: "edit", resource: "*", effect: "ask" }],
        },
        owned: {
          description: "Reviews",
          model: "anthropic/claude",
          system: "Old prompt",
          permissions: [{ action: "edit", resource: "*", effect: "ask" }],
        },
      },
      path: f.jsoncPath,
      hash: hashAfterSave,
      backupPath: result.backupPath,
      removed: false,
    })
    expect(f.host.activeEventSubscriptions()).toBe(0)

    const stale = await f.handlers.recheck({ agentId: "reviewer" })
    expect(stale.status).toBe("reload-unconfirmed")
    if (stale.status === "reload-unconfirmed") {
      expect(stale.path).toBe(result.path)
      expect(stale.hash).toBe(result.hash)
      expect(stale.backupPath).toBe(result.backupPath)
      expect(stale.recheck).toEqual(result.recheck)
    }
    expect(f.host.activeEventSubscriptions()).toBe(0)

    f.host.setAgent({
      id: "reviewer",
      description: "Reviews",
      model: null,
      system: "",
      mode: "subagent",
      hidden: false,
      permissions: [],
    })
    const confirmed = await f.handlers.recheck({ agentId: "reviewer" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.path).toBe(result.path)
    expect(confirmed.hash).toBe(result.hash)
    expect(confirmed.backupPath).toBe(result.backupPath)
    expect(confirmed.masked).toBe(false)
    expect(confirmed.effective?.system).toBe("")
    expect(confirmed.effective?.model).toBeNull()
    expect(confirmed.effective?.permissions).toEqual([])
    expect(f.host.activeEventSubscriptions()).toBe(0)

    const replay = await f.handlers.recheck({ agentId: "reviewer" })
    expect(replay.status).toBe("failed")
    if (replay.status === "failed") {
      expect(replay.stage).toBe("recheck")
      expect(replay.message).toContain("No unconfirmed operation is recorded")
    }
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("records absent system ownership in an unconfirmed save descriptor", async () => {
    const f = await fixture({ onReload: () => {}, reloadTiming: fastReloadTiming() })
    const result = await f.handlers.save({
      id: "writer",
      originalId: null,
      description: "Writes docs",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.defaultPath,
      baseHash: null,
    })

    expect(result.status).toBe("reload-unconfirmed")
    if (result.status !== "reload-unconfirmed") return
    expect(result.recheck.kind).toBe("save")
    if (result.recheck.kind !== "save") return
    expect(result.recheck.saved.system).toBeNull()
    expect(result.recheck.before).toEqual({ effective: null, owned: null })
    expect(result.backupPath).toBeNull()

    f.host.setAgent({ id: "writer", description: "Writes docs", model: null, system: null, mode: "subagent", hidden: false, permissions: [] })
    const confirmed = await f.handlers.recheck({ agentId: "writer" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.path).toBe(result.recheck.path)
    expect(confirmed.hash).toBe(result.recheck.hash)
    expect(confirmed.backupPath).toBeNull()
    expect(confirmed.effective?.system).toBeNull()
  })

  test("confirms an unconfirmed custom-agent removal when the agent is gone", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }, null, 2) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const removed = await f.handlers.remove({
      id: "reviewer",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(removed.status).toBe("reload-unconfirmed")
    if (removed.status !== "reload-unconfirmed") return
    const expectedHash = sha256Text(readFileSync(f.jsoncPath, "utf8"))
    expect(removed.backupPath).not.toBeNull()
    expect(removed.recheck).toEqual({
      kind: "remove",
      agentId: "reviewer",
      saved: null,
      before: {
        effective: {
          id: "reviewer",
          description: "Reviews",
          model: null,
          system: null,
          mode: "subagent",
          hidden: false,
          permissions: [],
        },
        owned: {
          description: "Reviews",
          model: null,
          system: null,
          permissions: [],
        },
      },
      path: f.jsoncPath,
      hash: expectedHash,
      backupPath: removed.backupPath,
      removed: true,
    })

    const stale = await f.handlers.recheck({ agentId: "reviewer" })
    expect(stale.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)

    f.host.removeAgent("reviewer")
    const confirmed = await f.handlers.recheck({ agentId: "reviewer" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.path).toBe(f.jsoncPath)
    expect(confirmed.hash).toBe(expectedHash)
    expect(confirmed.backupPath).toBe(removed.backupPath)
    expect(confirmed.effective).toBeNull()
    expect(confirmed.masked).toBe(false)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("confirms an unconfirmed built-in reset against the pre-reset effective state", async () => {
    const text =
      JSON.stringify(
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
    const removed = await f.handlers.remove({
      id: "general",
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(removed.status).toBe("reload-unconfirmed")
    if (removed.status !== "reload-unconfirmed") return
    const expectedHash = sha256Text(readFileSync(f.jsoncPath, "utf8"))
    expect(removed.recheck.kind).toBe("reset")
    expect(removed.recheck.removed).toBe(true)
    expect(removed.recheck.before.effective?.system).toBe("")
    expect(removed.recheck.before.effective?.model).toBeNull()
    expect(removed.recheck.path).toBe(f.jsoncPath)
    expect(removed.recheck.hash).toBe(expectedHash)
    expect(removed.recheck.backupPath).toBe(removed.backupPath)

    const stale = await f.handlers.recheck({ agentId: "general" })
    expect(stale.status).toBe("reload-unconfirmed")
    expect(f.host.activeEventSubscriptions()).toBe(0)

    f.host.onReload = null
    const confirmed = await f.handlers.recheck({ agentId: "general" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.path).toBe(f.jsoncPath)
    expect(confirmed.hash).toBe(expectedHash)
    expect(confirmed.backupPath).toBe(removed.backupPath)
    expect(confirmed.masked).toBe(false)
    expect(confirmed.effective?.system).toBe("Bundled prompt")
    expect(confirmed.effective?.model).toBe("anthropic/claude")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("returns structured failures for invalid recheck input and unrecorded retries", async () => {
    const f = await fixture()
    const saveDescriptor = {
      kind: "save",
      agentId: "reviewer",
      saved: { description: "Reviews", model: null, system: null, permissions: [] },
      before: { effective: null, owned: null },
      path: f.jsoncPath,
      hash: "hash",
      backupPath: null,
      removed: false,
    }
    const invalidInputs: unknown[] = [
      {},
      { agentId: "" },
      { agentId: 5 },
      { descriptor: saveDescriptor },
    ]
    for (const input of invalidInputs) {
      const result = await f.handlers.recheck(input as never)
      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe("recheck")
      expect(result.message).toContain("Invalid recheck input")
    }
    const unrecorded = await f.handlers.recheck({ agentId: "reviewer" })
    expect(unrecorded.status).toBe("failed")
    if (unrecorded.status === "failed") {
      expect(unrecorded.stage).toBe("recheck")
      expect(unrecorded.message).toContain("No unconfirmed operation is recorded")
    }
    expect(f.host.reloadCalls).toBe(0)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("retries the server-recorded operation instead of client-supplied descriptor fields", async () => {
    const text =
      JSON.stringify(
        { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old prompt" } } },
        null,
        2,
      ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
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
    expect(saved.status).toBe("reload-unconfirmed")
    if (saved.status !== "reload-unconfirmed") return

    const forged = {
      kind: "remove",
      agentId: "reviewer",
      saved: null,
      before: { effective: null, owned: null },
      path: "forged.jsonc",
      hash: "forged-hash",
      backupPath: null,
      removed: true,
    }
    const stale = await f.handlers.recheck({ agentId: "reviewer", descriptor: forged } as never)
    expect(stale.status).toBe("reload-unconfirmed")
    if (stale.status === "reload-unconfirmed") {
      expect(stale.path).toBe(saved.recheck.path)
      expect(stale.hash).toBe(saved.recheck.hash)
      expect(stale.recheck).toEqual(saved.recheck)
    }

    f.host.setAgent({
      id: "reviewer",
      description: "Reviews",
      model: null,
      system: null,
      mode: "subagent",
      hidden: false,
      permissions: [],
    })
    const confirmed = await f.handlers.recheck({ agentId: "reviewer", descriptor: forged } as never)
    expect(confirmed.status).toBe("saved")
    if (confirmed.status === "saved") {
      expect(confirmed.path).toBe(saved.recheck.path)
      expect(confirmed.hash).toBe(saved.recheck.hash)
      expect(confirmed.backupPath).toBe(saved.recheck.backupPath)
      expect(confirmed.effective?.system).toBeNull()
    }
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("returns a structured failure when recheck verification throws", async () => {
    const text =
      JSON.stringify(
        { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Old prompt" } } },
        null,
        2,
      ) + "\n"
    const timing = fastReloadTiming()
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: timing,
    })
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
    expect(saved.status).toBe("reload-unconfirmed")
    if (saved.status !== "reload-unconfirmed") return

    timing.sleep = async () => {
      throw new Error("recheck transport failed")
    }
    const result = await f.handlers.recheck({ agentId: "reviewer" })
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("recheck")
    expect(result.path).toBe(saved.recheck.path)
    expect(result.message).toContain("recheck transport failed")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })
})

describe("server backup retention after reload confirmation", () => {
  const text =
    JSON.stringify(
      { agents: { reviewer: { description: "Reviews", mode: "subagent", system: "Prompt" } } },
      null,
      2,
    ) + "\n"

  const oldBackups = [
    { name: "opencode.jsonc.subagents-20200101T000000Z-a.bak", time: "2020-01-01T00:00:00Z" },
    { name: "opencode.jsonc.subagents-20200102T000000Z-b.bak", time: "2020-01-02T00:00:00Z" },
    { name: "opencode.jsonc.subagents-20200103T000000Z-c.bak", time: "2020-01-03T00:00:00Z" },
  ]

  function seedBackups(dir: string, entries: readonly { name: string; time: string }[]): void {
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      writeFileSync(full, "old", "utf8")
      const time = new Date(entry.time)
      utimesSync(full, time, time)
    }
  }

  async function backupNames(target: string): Promise<string[]> {
    return (await listBackups(target)).map((backup) => path.basename(backup)).sort()
  }

  function saveInput(f: ServerFixture) {
    return {
      id: "reviewer",
      originalId: "reviewer",
      description: "Changed",
      model: null,
      system: "Prompt",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    }
  }

  test("keeps every backup while reload is unconfirmed and prunes only after recheck confirms", async () => {
    const f = await fixture({
      files: { "opencode.jsonc": text },
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    seedBackups(f.configDir, oldBackups)
    const result = await f.handlers.save(saveInput(f))

    expect(result.status).toBe("reload-unconfirmed")
    if (result.status !== "reload-unconfirmed") return
    expect(result.backupPath).not.toBeNull()
    const newBackup = path.basename(result.backupPath!)
    expect(readFileSync(result.backupPath!, "utf8")).toBe(text)
    const beforeConfirmation = [...oldBackups.map((entry) => entry.name), newBackup].sort()
    expect(await backupNames(f.jsoncPath)).toEqual(beforeConfirmation)

    const stale = await f.handlers.recheck({ agentId: "reviewer" })
    expect(stale.status).toBe("reload-unconfirmed")
    expect(await backupNames(f.jsoncPath)).toEqual(beforeConfirmation)

    f.host.setAgent({
      id: "reviewer",
      description: "Changed",
      model: null,
      system: "Prompt",
      mode: "subagent",
      hidden: false,
      permissions: [],
    })
    const confirmed = await f.handlers.recheck({ agentId: "reviewer" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.backupPath).toBe(result.backupPath)
    const afterConfirmation = [oldBackups[1]!.name, oldBackups[2]!.name, newBackup].sort()
    expect(await backupNames(f.jsoncPath)).toEqual(afterConfirmation)
  })

  test("prunes to the configured retention limit on a confirmed save", async () => {
    const f = await fixture({
      files: { "opencode.jsonc": text },
      keepBackups: 2,
    })
    seedBackups(f.configDir, oldBackups)
    const result = await f.handlers.save(saveInput(f))

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.backupPath).not.toBeNull()
    const expected = [oldBackups[2]!.name, path.basename(result.backupPath!)].sort()
    expect(await backupNames(f.jsoncPath)).toEqual(expected)
  })

  test("keeps the current backup protected when older-named backups are newer", async () => {
    const futureBackups = [
      { name: "opencode.jsonc.subagents-20990101T000000Z-a.bak", time: "2099-01-01T00:00:00Z" },
      { name: "opencode.jsonc.subagents-20990102T000000Z-b.bak", time: "2099-01-02T00:00:00Z" },
      { name: "opencode.jsonc.subagents-20990103T000000Z-c.bak", time: "2099-01-03T00:00:00Z" },
    ]
    const f = await fixture({ files: { "opencode.jsonc": text } })
    seedBackups(f.configDir, futureBackups)
    const result = await f.handlers.save(saveInput(f))

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.backupPath).not.toBeNull()
    const expected = [futureBackups[1]!.name, futureBackups[2]!.name, path.basename(result.backupPath!)].sort()
    expect(await backupNames(f.jsoncPath)).toEqual(expected)
  })

  test("does not prune backups when a save fails before replacement", async () => {
    const cases: { name: string; options: { writeError?: number; script?: number[] }; stage: string }[] = [
      { name: "temporary creation failure", options: { writeError: 5 }, stage: "temporary" },
      { name: "permanent replacement failure", options: { script: [5] }, stage: "replace" },
    ]
    for (const failure of cases) {
      const f = await fixture({
        files: { "opencode.jsonc": text },
        nativeHelper: createFakeNativeHelper(failure.options),
      })
      seedBackups(f.configDir, oldBackups)
      const result = await f.handlers.save(saveInput(f))

      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.stage).toBe(failure.stage)
      expect(await backupNames(f.jsoncPath)).toEqual(oldBackups.map((entry) => entry.name).sort())
    }
  })
})

describe("server rename identity verification", () => {
  const promptRule: PermissionRule = { action: "read", resource: "*", effect: "allow" }
  const ownedRule: PermissionRule = { action: "edit", resource: "*", effect: "ask" }

  test("confirms renaming a built-in override without an owned prompt to a custom ID when the new effective agent has no prompt", async () => {
    const text =
      JSON.stringify(
        {
          agents: {
            build: { description: "Old build override", mode: "primary", steps: 5 },
          },
        },
        null,
        2,
      ) + "\n"
    const f = await fixture({
      files: { "opencode.jsonc": text },
      agents: [
        {
          id: "build",
          description: "Bundled build",
          mode: "primary",
          system: "Build prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [promptRule],
        },
      ],
      emitReloadEvent: true,
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "reviewer",
      originalId: "build",
      description: "Renamed build",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(false)
    expect(result.effective?.id).toBe("reviewer")
    expect(result.effective?.system).toBeNull()
    expect(result.effective?.model).toBeNull()
    expect(result.effective?.permissions).toEqual([])
    expect(f.host.reloadCalls).toBe(1)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("confirms renaming a custom agent to a built-in ID without a false masked result from inherited fields", async () => {
    const text =
      JSON.stringify(
        {
          agents: {
            reviewer: { description: "Old reviewer", mode: "subagent", steps: 3 },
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
          system: "General prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [promptRule],
        },
      ],
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "general",
      originalId: "reviewer",
      description: "Overrides general",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("saved")
    if (result.status !== "saved") return
    expect(result.masked).toBe(false)
    expect(result.effective?.id).toBe("general")
    expect(result.effective?.system).toBe("General prompt")
    expect(result.effective?.model).toBe("anthropic/claude")
    expect(result.effective?.permissions).toEqual([promptRule])
    const config = readConfigObject(f.jsoncPath) as {
      agents: Record<string, Record<string, unknown>>
    }
    expect(config.agents.reviewer).toBeUndefined()
    expect(config.agents.general?.description).toBe("Overrides general")
    expect(config.agents.general?.mode).toBe("subagent")
    expect(config.agents.general?.steps).toBe(3)
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("keeps a rename unconfirmed when the host reload never applies it", async () => {
    const text =
      JSON.stringify(
        {
          agents: {
            reviewer: { description: "Old reviewer", mode: "subagent" },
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
          system: "General prompt",
          model: null,
          permissions: [promptRule],
        },
      ],
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const result = await f.handlers.save({
      id: "general",
      originalId: "reviewer",
      description: "Overrides general",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })

    expect(result.status).toBe("reload-unconfirmed")
    if (result.status !== "reload-unconfirmed") return
    expect(result.message).toContain("did not confirm")
    if (result.recheck.kind !== "save") return
    expect(result.recheck.identityChanged).toBe(true)
    expect(result.recheck.before.effective?.id).toBe("general")
    expect(result.recheck.before.effective?.system).toBe("General prompt")
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("rechecks an unconfirmed rename against the new identity baseline", async () => {
    const text =
      JSON.stringify(
        {
          agents: {
            reviewer: { description: "Old reviewer", mode: "subagent" },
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
          system: "General prompt",
          model: { providerID: "anthropic", id: "claude" },
          permissions: [promptRule],
        },
      ],
      onReload: () => {},
      reloadTiming: fastReloadTiming(),
    })
    const saved = await f.handlers.save({
      id: "general",
      originalId: "reviewer",
      description: "Overrides general",
      model: null,
      system: "",
      permissions: [],
      targetPath: f.jsoncPath,
      baseHash: sha256Text(text),
    })
    expect(saved.status).toBe("reload-unconfirmed")

    f.host.setAgent({
      id: "general",
      description: "Overrides general",
      mode: "subagent",
      hidden: false,
      system: "General prompt",
      model: { providerID: "anthropic", id: "claude" },
      permissions: [promptRule],
    })
    const confirmed = await f.handlers.recheck({ agentId: "general" })
    expect(confirmed.status).toBe("saved")
    if (confirmed.status !== "saved") return
    expect(confirmed.masked).toBe(false)
    expect(confirmed.warning).toBeNull()
    expect(confirmed.effective?.description).toBe("Overrides general")
    expect(confirmed.effective?.system).toBe("General prompt")
    expect(confirmed.effective?.model).toBe("anthropic/claude")
    expect(confirmed.effective?.permissions).toEqual([promptRule])
    expect(f.host.activeEventSubscriptions()).toBe(0)
  })

  test("verifies owned fields after rename and reports unconfirmed when an owned value is missing", async () => {
    const text =
      JSON.stringify(
        {
          agents: {
            reviewer: { description: "Old reviewer", mode: "subagent" },
          },
        },
        null,
        2,
      ) + "\n"
    const models = [{ id: "claude", providerID: "anthropic" }]
    const ownedSave = {
      id: "writer",
      originalId: "reviewer",
      description: "Owned rename",
      model: "anthropic/claude",
      system: "Owned prompt",
      permissions: [ownedRule],
      targetPath: "",
      baseHash: sha256Text(text),
    }

    const applied = await fixture({
      files: { "opencode.jsonc": text },
      models,
      reloadTiming: fastReloadTiming(),
    })
    const saved = await applied.handlers.save({ ...ownedSave, targetPath: applied.jsoncPath })
    expect(saved.status).toBe("saved")
    if (saved.status !== "saved") return
    expect(saved.masked).toBe(false)
    expect(saved.effective?.id).toBe("writer")
    expect(saved.effective?.description).toBe("Owned rename")
    expect(saved.effective?.model).toBe("anthropic/claude")
    expect(saved.effective?.system).toBe("Owned prompt")
    expect(saved.effective?.permissions).toEqual([ownedRule])

    const stale = await fixture({
      files: { "opencode.jsonc": text },
      models,
      onReload: (host) =>
        host.setAgent({
          id: "writer",
          description: "Owned rename",
          mode: "subagent",
          hidden: false,
          model: { providerID: "anthropic", id: "claude" },
          system: null,
          permissions: [ownedRule],
        }),
      reloadTiming: fastReloadTiming(),
    })
    const unconfirmed = await stale.handlers.save({ ...ownedSave, targetPath: stale.jsoncPath })
    expect(unconfirmed.status).toBe("reload-unconfirmed")
    if (unconfirmed.status === "reload-unconfirmed") {
      expect(unconfirmed.message).toContain("did not confirm")
    }
    expect(stale.host.activeEventSubscriptions()).toBe(0)
  })
})
