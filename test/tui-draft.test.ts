import { describe, expect, test } from "bun:test"
import type { AgentState, SourceRef } from "../src/rpc.ts"
import { orderedSources, saveConfirmation, type Draft } from "../src/tui/draft.ts"

function agent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: "reviewer",
    description: "Reviews changes",
    model: "provider/model",
    system: "Review carefully",
    inheritedSystem: null,
    permissions: [],
    kind: "custom",
    builtIn: false,
    sources: [{ path: "C:/config/opencode.jsonc", format: "jsonc", precedence: 0, id: "reviewer" }],
    sourcePath: "C:/config/opencode.jsonc",
    target: { path: "C:/config/opencode.jsonc", exists: true, hash: "hash-1" },
    editable: true,
    readOnlyReason: null,
    multiSource: false,
    markdownOnly: false,
    v1: false,
    effective: null,
    ...overrides,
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
