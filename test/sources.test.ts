import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { sha256Text } from "../src/hash.ts"
import { buildSnapshot, discoverSources, type EffectiveAgentInput } from "../src/sources.ts"

const dirs: string[] = []

async function fixture(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "subagents-sources-"))
  dirs.push(dir)
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(dir, relative)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content, "utf8")
  }
  return dir
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const nativeAvailable = { available: true, error: null, sha256: "x" }

async function snapshot(
  dir: string,
  options: {
    effective?: EffectiveAgentInput[]
    platform?: string
    arch?: string
    native?: { available: boolean; error: string | null; sha256: string | null }
    writable?: boolean
  } = {},
) {
  const sources = await discoverSources(dir)
  const primaryPath = path.join(dir, "opencode.jsonc")
  return buildSnapshot({
    configDir: dir,
    primaryPath,
    documents: sources.documents,
    markdown: sources.markdown,
    effective: options.effective ?? [],
    platform: options.platform ?? "win32",
    arch: options.arch ?? "x64",
    serverVersion: "2.4.1",
    native: options.native ?? nativeAvailable,
    writable: options.writable ?? true,
  })
}

describe("source discovery", () => {
  test("reads JSON, JSONC, and Markdown sources with precedence", async () => {
    const dir = await fixture({
      "opencode.json": JSON.stringify({ agents: { jsonagent: { description: "json" } } }),
      "opencode.jsonc": `{ "agents": { "jsoncagent": { "description": "jsonc", } } }`,
      "agents/mdagent.md": `---\ndescription: markdown\n---\nPrompt body`,
    })
    const sources = await discoverSources(dir)
    expect(sources.documents.map((document) => document.format)).toEqual(["json", "jsonc"])
    expect(sources.markdown.map((source) => source.id)).toEqual(["mdagent"])
    expect(sources.markdown[0]!.frontmatter.description).toBe("markdown")
    expect(sources.markdown[0]!.body).toBe("Prompt body")
  })

  test("treats a parse error as a global read-only reason", async () => {
    const dir = await fixture({ "opencode.jsonc": `{ "agents": {` })
    const snap = await snapshot(dir)
    expect(snap.config.readOnlyReason).toContain("parse error")
    expect(snap.agents.every((agent) => agent.editable)).toBe(false)
  })
})

describe("BOM-prefixed sources", () => {
  test("discovers and lists agents from a BOM-prefixed JSONC document with raw-text hash", async () => {
    const raw =
      "\uFEFF" +
      `{
  // keep this note
  "agents": {
    "reviewer": { "description": "Reviews", "mode": "subagent" },
  },
}
`
    const dir = await fixture({ "opencode.jsonc": raw })
    const sources = await discoverSources(dir)
    const document = sources.documents[0]!
    expect(document.parseError).toBeNull()
    expect(document.agents.get("reviewer")?.key).toBe("reviewer")
    expect(document.hash).toBe(sha256Text(raw))
    const snap = await snapshot(dir, {
      effective: [{ id: "reviewer", description: "Reviews", mode: "subagent", hidden: false, permissions: [] }],
    })
    expect(snap.config.readOnlyReason).toBeNull()
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.editable).toBe(true)
    expect(agent.target).toEqual({ path: path.join(dir, "opencode.jsonc"), exists: true, hash: sha256Text(raw) })
  })

  test("discovers a BOM-prefixed opencode.json document", async () => {
    const raw = "\uFEFF" + JSON.stringify({ agents: { jsonagent: { description: "json", mode: "subagent" } } })
    const dir = await fixture({ "opencode.json": raw })
    const sources = await discoverSources(dir)
    expect(sources.documents[0]!.parseError).toBeNull()
    expect(sources.documents[0]!.agents.get("jsonagent")?.key).toBe("jsonagent")
    expect(sources.documents[0]!.hash).toBe(sha256Text(raw))
  })
})

describe("source ownership decisions", () => {
  test("edits a single owning JSONC source in place", async () => {
    const text = `{\n  "agents": { "reviewer": { "description": "Reviews", "mode": "subagent" } }\n}\n`
    const dir = await fixture({ "opencode.jsonc": text })
    const snap = await snapshot(dir, {
      effective: [{ id: "reviewer", description: "Reviews", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.editable).toBe(true)
    expect(agent.kind).toBe("custom")
    expect(agent.target).toEqual({ path: path.join(dir, "opencode.jsonc"), exists: true, hash: sha256Text(text) })
  })

  test("blocks an agent defined by more than one global source", async () => {
    const dir = await fixture({
      "opencode.json": JSON.stringify({ agents: { reviewer: { description: "json" } } }),
      "opencode.jsonc": JSON.stringify({ agents: { reviewer: { description: "jsonc" } } }),
    })
    const snap = await snapshot(dir, {
      effective: [{ id: "reviewer", description: "jsonc", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.multiSource).toBe(true)
    expect(agent.editable).toBe(false)
    expect(agent.target).toBeNull()
    expect(agent.sources.map((source) => source.path)).toHaveLength(2)
    expect(agent.sourcePath).toBe(path.join(dir, "opencode.jsonc"))
  })

  test("blocks a Markdown-only agent with a migration note", async () => {
    const dir = await fixture({ "agents/reviewer.md": `---\ndescription: Reviews\n---\nPrompt` })
    const snap = await snapshot(dir, {
      effective: [{ id: "reviewer", description: "Reviews", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.markdownOnly).toBe(true)
    expect(agent.editable).toBe(false)
    expect(agent.readOnlyReason).toContain("Markdown")
  })

  test("blocks a V1-shaped JSON entry", async () => {
    const dir = await fixture({
      "opencode.jsonc": JSON.stringify({ agents: { reviewer: { prompt: "Old", permission: { edit: "deny" } } } }),
    })
    const snap = await snapshot(dir, {
      effective: [{ id: "reviewer", description: "Reviews", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.v1).toBe(true)
    expect(agent.editable).toBe(false)
    expect(agent.readOnlyReason).toContain("V1")
  })

  test("shows a built-in and targets the default JSONC file for a new override", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, {
      effective: [{ id: "general", description: "General", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "general")!
    expect(agent.kind).toBe("builtin")
    expect(agent.builtIn).toBe(true)
    expect(agent.editable).toBe(true)
    expect(agent.target).toEqual({ path: path.join(dir, "opencode.jsonc"), exists: false, hash: null })
  })

  test("shows an effective-only custom agent read-only with no writable target", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, {
      effective: [
        { id: "proj", description: "Project agent", system: "Project prompt", mode: "subagent", hidden: false, permissions: [] },
      ],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "proj")!
    expect(agent.kind).toBe("custom")
    expect(agent.sources).toEqual([])
    expect(agent.target).toBeNull()
    expect(agent.editable).toBe(false)
    expect(agent.readOnlyReason).toContain("no global JSON or JSONC source")
  })

  test("classifies an existing same-ID entry as a built-in override", async () => {
    const dir = await fixture({
      "opencode.jsonc": JSON.stringify({ agents: { general: { description: "Custom general", mode: "subagent" } } }),
    })
    const snap = await snapshot(dir, {
      effective: [{ id: "general", description: "Custom general", mode: "subagent", hidden: false, permissions: [] }],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "general")!
    expect(agent.kind).toBe("override")
    expect(agent.editable).toBe(true)
  })

  test("exposes the inherited effective prompt as a hint for an entry without a system key", async () => {
    const dir = await fixture({
      "opencode.jsonc": JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent" } } }),
    })
    const snap = await snapshot(dir, {
      effective: [
        { id: "reviewer", description: "Reviews", system: "Inherited prompt", mode: "subagent", hidden: false, permissions: [] },
      ],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.system).toBe("")
    expect(agent.inheritedSystem).toBe("Inherited prompt")
  })

  test("does not expose an inherited hint when the entry owns a system key", async () => {
    const text = JSON.stringify({ agents: { reviewer: { description: "Reviews", mode: "subagent", system: "" } } })
    const dir = await fixture({ "opencode.jsonc": text })
    const snap = await snapshot(dir, {
      effective: [
        { id: "reviewer", description: "Reviews", system: "Should not be used", mode: "subagent", hidden: false, permissions: [] },
      ],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "reviewer")!
    expect(agent.system).toBe("")
    expect(agent.inheritedSystem).toBeNull()
  })

  test("exposes the bundled system prompt as a hint for a built-in without a global entry", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, {
      effective: [
        { id: "general", description: "General", system: "Bundled prompt", mode: "subagent", hidden: false, permissions: [] },
      ],
    })
    const agent = snap.agents.find((candidate) => candidate.id === "general")!
    expect(agent.system).toBe("")
    expect(agent.inheritedSystem).toBe("Bundled prompt")
  })

  test("hides maintenance agents", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, {
      effective: [
        { id: "title", description: "Title", mode: "subagent", hidden: true, permissions: [] },
        { id: "summary", description: "Summary", mode: "subagent", hidden: true, permissions: [] },
        { id: "compaction", description: "Compaction", mode: "subagent", hidden: true, permissions: [] },
      ],
    })
    expect(snap.agents.map((agent) => agent.id)).not.toContain("title")
    expect(snap.agents.map((agent) => agent.id)).not.toContain("summary")
    expect(snap.agents.map((agent) => agent.id)).not.toContain("compaction")
  })
})

describe("read-only states", () => {
  test("blocks writes on an unsupported platform", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, { platform: "linux", arch: "x64" })
    expect(snap.config.readOnlyReason).toContain("Windows x64")
    expect(snap.agents.every((agent) => !agent.editable)).toBe(true)
  })

  test("blocks writes when the native helper is unavailable", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, { native: { available: false, error: "hash mismatch", sha256: null } })
    expect(snap.config.readOnlyReason).toContain("hash mismatch")
    expect(snap.agents.every((agent) => !agent.editable)).toBe(true)
  })

  test("blocks writes when the configuration is not writable", async () => {
    const dir = await fixture({})
    const snap = await snapshot(dir, { writable: false })
    expect(snap.config.readOnlyReason).toContain("not writable")
    expect(snap.agents.every((agent) => !agent.editable)).toBe(true)
  })
})
