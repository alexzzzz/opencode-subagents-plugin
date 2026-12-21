import { describe, expect, test } from "bun:test"
import type { AgentState, SnapshotOutput, SourceRef } from "../src/rpc.ts"
import { NO_GLOBAL_SOURCE_REASON } from "../src/sources.ts"
import {
  canRemoveAgent,
  draftFromAgent,
  issueFor,
  localIssues,
  orderedSources,
  readOnlyBannerPath,
  readOnlyReason,
  reloadShortcutEnabled,
  saveConfirmation,
  type Draft,
  type ManagerFocus,
  type ManagerView,
} from "../src/tui/draft.ts"
import { agentState as agent } from "./helpers/tui.ts"

function snapshot(overrides: Partial<SnapshotOutput["config"]> = {}): SnapshotOutput {
  return {
    server: { version: "2.4.1", platform: "win32", arch: "x64" },
    config: {
      dir: "C:/config",
      primaryPath: "C:/config/opencode.json",
      defaultPath: "C:/config/opencode.jsonc",
      defaultHash: null,
      writable: false,
      readOnlyReason: "The server configuration is not writable by the server process.",
      ...overrides,
    },
    native: { available: true, error: null, sha256: "abc" },
    agents: [],
    generatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function draft(overrides: Partial<Draft> = {}): Draft {
  return {
    id: "reviewer",
    description: "Reviews changes",
    model: null,
    system: "",
    permissions: [],
    ...overrides,
  }
}

const source = (path: string, precedence: number, format: SourceRef["format"] = "jsonc"): SourceRef => ({
  path,
  format,
  precedence,
  id: "reviewer",
})

function writableSnapshot(agents: SnapshotOutput["agents"]): SnapshotOutput {
  const snap = snapshot({ writable: true, readOnlyReason: null })
  snap.agents = agents
  return snap
}

function effectiveOnlyAgent(id: string) {
  return agent({
    id,
    description: "Project agent",
    model: null,
    system: "",
    inheritedSystem: "Project prompt",
    permissions: [],
    sources: [],
    sourcePath: null,
    target: null,
    editable: false,
    readOnlyReason: NO_GLOBAL_SOURCE_REASON,
    effective: {
      id,
      description: "Project agent",
      model: null,
      system: "Project prompt",
      mode: "subagent",
      hidden: false,
      permissions: [],
    },
  })
}

function builtInWithoutGlobalSource(id: string) {
  return agent({
    id,
    description: "",
    model: null,
    system: "",
    permissions: [],
    kind: "builtin",
    builtIn: true,
    sources: [],
    sourcePath: null,
    target: { path: "C:/config/opencode.jsonc", exists: false, hash: null },
  })
}

describe("save confirmation decision", () => {
  test("does not confirm a new custom profile", () => {
    expect(saveConfirmation(draft({ id: "writer" }), null)).toBeNull()
  })

  test("does not confirm an in-place edit of an existing profile", () => {
    expect(saveConfirmation(draft(), agent())).toBeNull()
  })

  test("confirms creating a new override for a visible built-in ID", () => {
    expect(saveConfirmation(draft({ id: "general" }), null)).toEqual({ builtInTarget: true, rename: false })
  })

  test("confirms writing an override from a listed built-in without a global entry", () => {
    const builtIn = agent({
      id: "general",
      kind: "builtin",
      builtIn: true,
      sources: [],
      sourcePath: null,
      target: { path: "C:/config/opencode.jsonc", exists: false, hash: null },
    })
    expect(saveConfirmation(draft({ id: "general" }), builtIn)).toEqual({ builtInTarget: true, rename: false })
  })

  test("does not confirm editing an existing built-in override in place", () => {
    const override = agent({ id: "general", kind: "override", builtIn: true })
    expect(saveConfirmation(draft({ id: "general" }), override)).toBeNull()
  })

  test("does not confirm a case-only ID difference as a rename", () => {
    const stored = agent({
      id: "myagent",
      sources: [{ path: "C:/config/opencode.jsonc", format: "jsonc", precedence: 0, id: "MyAgent" }],
    })
    expect(saveConfirmation(draft({ id: "myagent" }), stored)).toBeNull()
    expect(saveConfirmation(draft({ id: "MyAgent" }), stored)).toBeNull()
  })

  test("confirms renaming an existing profile without a built-in target", () => {
    expect(saveConfirmation(draft({ id: "critic" }), agent())).toEqual({ builtInTarget: false, rename: true })
  })

  test("confirms renaming an existing profile to a visible built-in ID for both reasons", () => {
    expect(saveConfirmation(draft({ id: "explore" }), agent())).toEqual({ builtInTarget: true, rename: true })
  })

  test("confirms renaming a built-in override away to a custom ID only as a rename", () => {
    const override = agent({ id: "general", kind: "override", builtIn: true })
    expect(saveConfirmation(draft({ id: "reviewer" }), override)).toEqual({ builtInTarget: false, rename: true })
  })

  test("does not confirm creating a custom profile from a listed built-in under a new ID", () => {
    const builtIn = agent({
      id: "general",
      kind: "builtin",
      builtIn: true,
      sources: [],
      sourcePath: null,
      target: { path: "C:/config/opencode.jsonc", exists: false, hash: null },
    })
    expect(saveConfirmation(draft({ id: "reviewer" }), builtIn)).toBeNull()
  })
})

describe("multi-source precedence display", () => {
  test("orders every source from lowest to highest precedence and marks only the highest", () => {
    const sources = [
      source("C:/config/agents/reviewer.md", 2, "markdown"),
      source("C:/config/opencode.json", 0, "json"),
      source("C:/config/opencode.jsonc", 1),
    ]

    expect(orderedSources(sources)).toEqual([
      { path: "C:/config/opencode.json", highest: false },
      { path: "C:/config/opencode.jsonc", highest: false },
      { path: "C:/config/agents/reviewer.md", highest: true },
    ])
  })

  test("returns an empty list when no sources contribute", () => {
    expect(orderedSources([])).toEqual([])
  })
})

describe("profile read-only reason", () => {
  test("uses the config writability reason for a new profile", () => {
    expect(readOnlyReason(snapshot(), null)).toBe("The server configuration is not writable by the server process.")
  })

  test("uses the owning agent's reason for an existing profile instead of the default-target reason", () => {
    expect(readOnlyReason(snapshot(), agent())).toBeNull()
    expect(readOnlyReason(snapshot({ readOnlyReason: "parse error" }), agent({ readOnlyReason: "Multi-source." }))).toBe(
      "Multi-source.",
    )
  })
})

describe("read-only banner path selection", () => {
  test("uses the selected agent's global target path", () => {
    const selected = agent({ target: { path: "C:/config/opencode.json", exists: true, hash: "hash-1" } })
    expect(readOnlyBannerPath(snapshot(), selected)).toBe("C:/config/opencode.json")
  })

  test("uses the source path for a read-only agent with no global target", () => {
    const sourceOnly = agent({
      target: null,
      sourcePath: "C:/config/agents/reviewer.md",
      sources: [{ path: "C:/config/agents/reviewer.md", format: "markdown", precedence: 0, id: "reviewer" }],
      markdownOnly: true,
      editable: false,
      readOnlyReason: "This agent is defined by a global Markdown file. Migrate it to JSONC before editing.",
    })
    expect(readOnlyBannerPath(snapshot(), sourceOnly)).toBe("C:/config/agents/reviewer.md")
  })

  test("states the project or system source kind for an effective-only agent whose path the host does not expose", () => {
    const proj = effectiveOnlyAgent("proj")
    expect(readOnlyBannerPath(writableSnapshot([proj]), proj)).toBe("project or system configuration (no global source)")
  })

  test("uses the default global JSONC target path for a new profile", () => {
    expect(readOnlyBannerPath(snapshot(), null)).toBe("C:/config/opencode.jsonc")
  })
})

describe("local draft validation for Agent IDs", () => {
  const noModels = new Set<string>()
  const storedAgent = (id: string, storedKey: string): AgentState =>
    agent({
      id,
      sources: [{ path: "C:/config/opencode.jsonc", format: "jsonc", precedence: 0, id: storedKey }],
    })
  const editableSnapshot = (agents: AgentState[]): SnapshotOutput => ({
    ...snapshot({ writable: true, readOnlyReason: null }),
    agents,
  })
  const helper = storedAgent("helper", "helper")
  const legacy = storedAgent("myagent", "MyAgent")

  test("rejects a case-only change of a conforming stored ID with a clear message", () => {
    const issues = localIssues(draft({ id: "Helper" }), helper, editableSnapshot([helper]), noModels)
    expect(issueFor(issues, "id")).toBe(
      'Agent IDs are case-insensitive. Keep the stored casing "helper" or choose a different Agent ID.',
    )
  })

  test("seeds a non-conforming stored ID exactly so it stays editable", () => {
    const seeded = draftFromAgent(legacy)
    expect(seeded.id).toBe("MyAgent")
    expect(issueFor(localIssues(seeded, legacy, editableSnapshot([legacy]), noModels), "id")).toBeNull()

    const changed = { ...seeded, description: "Updated description" }
    expect(issueFor(localIssues(changed, legacy, editableSnapshot([legacy]), noModels), "id")).toBeNull()
  })

  test("rejects a case-only change of a non-conforming stored ID", () => {
    const issues = localIssues(draft({ id: "myagent" }), legacy, editableSnapshot([legacy]), noModels)
    expect(issueFor(issues, "id")).toBe(
      'Agent IDs are case-insensitive. Keep the stored casing "MyAgent" or choose a different Agent ID.',
    )
  })

  test("allows a normal rename to a different lower-case ID", () => {
    const issues = localIssues(draft({ id: "critic" }), helper, editableSnapshot([helper]), noModels)
    expect(issueFor(issues, "id")).toBeNull()
  })

  test("rejects case-only creates against conforming and non-conforming stored IDs", () => {
    const conforming = localIssues(draft({ id: "Helper" }), null, editableSnapshot([helper]), noModels)
    expect(conforming.some((issue) => issue.field === "id" && issue.message.includes("lower-case kebab-case"))).toBe(true)
    expect(conforming.some((issue) => issue.field === "id" && issue.message.includes("already exists"))).toBe(true)

    const nonConforming = localIssues(draft({ id: "myagent" }), null, editableSnapshot([legacy]), noModels)
    expect(issueFor(nonConforming, "id")).toBe("An agent with this ID already exists.")
  })
})

describe("draft validation against effective-only Agent IDs", () => {
  test("rejects creating a new profile with the Agent ID of an effective-only project or system agent", () => {
    for (const id of ["proj", "sys"]) {
      const snap = writableSnapshot([effectiveOnlyAgent(id)])
      const issues = localIssues(draft({ id, description: "New profile" }), null, snap, new Set())
      expect(issues).toEqual([{ field: "id", message: "An agent with this ID already exists." }])
    }
  })

  test("rejects renaming a global profile onto the Agent ID of an effective-only agent", () => {
    for (const id of ["proj", "sys"]) {
      const reviewer = agent()
      const snap = writableSnapshot([reviewer, effectiveOnlyAgent(id)])
      const issues = localIssues(draft({ id, description: reviewer.description }), reviewer, snap, new Set())
      expect(issues).toEqual([{ field: "id", message: "An agent with this ID already exists." }])
    }
  })

  test("keeps an effective-only agent read-only with the no-global-source reason when it is selected", () => {
    const proj = effectiveOnlyAgent("proj")
    const snap = writableSnapshot([proj])
    const issues = localIssues(draft({ id: "proj", description: proj.description }), proj, snap, new Set())
    expect(issues).toEqual([{ field: "document", message: NO_GLOBAL_SOURCE_REASON }])
  })

  test("does not reject creating or renaming to a visible built-in without a global source", () => {
    const general = builtInWithoutGlobalSource("general")
    const reviewer = agent()
    const snap = writableSnapshot([reviewer, general])
    expect(localIssues(draft({ id: "general" }), null, snap, new Set())).toEqual([])
    expect(localIssues(draft({ id: "general", description: "Overrides general" }), reviewer, snap, new Set())).toEqual([])
  })

  test("still rejects hidden built-in Agent IDs from effective-only agents in the snapshot", () => {
    const snap = writableSnapshot([effectiveOnlyAgent("proj")])
    for (const id of ["title", "summary", "compaction"]) {
      const issues = localIssues(draft({ id }), null, snap, new Set())
      expect(issues.some((issue) => issue.field === "id" && issue.message.toLowerCase().includes("hidden"))).toBe(true)
    }
  })
})

describe("remove action availability", () => {
  test("allows removal only for an editable agent with a global configuration source", () => {
    expect(canRemoveAgent(agent())).toBe(true)
    expect(canRemoveAgent(agent({ sources: [] }))).toBe(false)
    expect(canRemoveAgent(agent({ target: null }))).toBe(false)
    expect(canRemoveAgent(agent({ readOnlyReason: "Read-only." }))).toBe(false)
    expect(canRemoveAgent(null)).toBe(false)
  })

  test("hides Reset and Delete for a built-in without a global override", () => {
    const builtIn = agent({
      id: "general",
      kind: "builtin",
      builtIn: true,
      sources: [],
      sourcePath: null,
      target: { path: "C:/config/opencode.jsonc", exists: false, hash: null },
    })
    expect(canRemoveAgent(builtIn)).toBe(false)
  })

  test("hides Delete for an effective-only custom agent with no writable target", () => {
    const effectiveOnly = agent({
      id: "proj",
      kind: "custom",
      sources: [],
      sourcePath: null,
      target: null,
      editable: false,
      readOnlyReason: "This agent has no global JSON or JSONC source; it is defined only by project or system sources.",
    })
    expect(canRemoveAgent(effectiveOnly)).toBe(false)
  })
})

describe("reload shortcut guard", () => {
  const idle = { view: "main" as ManagerView, focus: "list" as ManagerFocus, busy: false, hasUnconfirmedReload: false }

  test("works in the conflict view and on the main list with an unconfirmed reload", () => {
    expect(reloadShortcutEnabled({ ...idle, view: "conflict" })).toBe(true)
    expect(reloadShortcutEnabled({ ...idle, view: "conflict", focus: "id" })).toBe(true)
    expect(reloadShortcutEnabled({ ...idle, hasUnconfirmedReload: true })).toBe(true)
  })

  test("does not consume r in any text field, overlay, or other view", () => {
    expect(reloadShortcutEnabled(idle)).toBe(false)
    const conflicting: ManagerView[] = ["model", "permissions", "confirm", "save-confirm", "discard", "failure"]
    for (const view of conflicting) {
      expect(reloadShortcutEnabled({ ...idle, view, hasUnconfirmedReload: true })).toBe(false)
    }
    const nonListFocus: ManagerFocus[] = ["id", "description", "model", "system", "permissions"]
    for (const focus of nonListFocus) {
      expect(reloadShortcutEnabled({ ...idle, focus, hasUnconfirmedReload: true })).toBe(false)
    }
  })

  test("is disabled while busy", () => {
    expect(reloadShortcutEnabled({ ...idle, view: "conflict", busy: true })).toBe(false)
    expect(reloadShortcutEnabled({ ...idle, hasUnconfirmedReload: true, busy: true })).toBe(false)
  })
})
