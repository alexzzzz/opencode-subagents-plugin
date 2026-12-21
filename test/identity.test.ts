import { describe, expect, test } from "bun:test"
import {
  builtinMode,
  findSubagentPermissionReferences,
  formatModelRef,
  isExistingAgentIDEditable,
  isValidNewAgentID,
  modelRefEquals,
  parseModelRef,
  permissionKey,
  validateProfile,
} from "../src/identity.ts"
import type { AgentProfile } from "../src/types.ts"

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "reviewer",
    description: "Reviews changes",
    model: null,
    system: "",
    permissions: [],
    ...overrides,
  }
}

describe("agent identity", () => {
  test("accepts lower-case kebab-case and rejects other shapes", () => {
    expect(isValidNewAgentID("reviewer")).toBe(true)
    expect(isValidNewAgentID("a1-b2")).toBe(true)
    expect(isValidNewAgentID("Reviewer")).toBe(false)
    expect(isValidNewAgentID("1reviewer")).toBe(false)
    expect(isValidNewAgentID("reviewer_name")).toBe(false)
    expect(isValidNewAgentID("reviewer--name")).toBe(true)
    expect(isValidNewAgentID("a".repeat(65))).toBe(false)
  })

  test("keeps an existing non-conforming ID editable while unchanged, ignoring letter case", () => {
    expect(isExistingAgentIDEditable("Reviewer_Name", "Reviewer_Name")).toBe(true)
    expect(isExistingAgentIDEditable("reviewer_name", "Reviewer_Name")).toBe(true)
    expect(isExistingAgentIDEditable("Reviewer_Name", "reviewer_name")).toBe(true)
    expect(isExistingAgentIDEditable("Reviewer_Name", null)).toBe(false)
    expect(isExistingAgentIDEditable("Other_Name", "Reviewer_Name")).toBe(false)
  })

  test("treats a case-insensitive match to the original ID as unchanged in validation", () => {
    const unchanged = validateProfile(profile({ id: "reviewer_name" }), { originalId: "Reviewer_Name" })
    expect(unchanged.some((issue) => issue.field === "id")).toBe(false)

    const renamed = validateProfile(profile({ id: "other_name" }), { originalId: "Reviewer_Name" })
    expect(renamed.some((issue) => issue.field === "id")).toBe(true)
  })

  test("rejects duplicate IDs case-insensitively but allows built-in overrides", () => {
    const duplicate = validateProfile(profile({ id: "Reviewer" }), {
      originalId: null,
      existingIDs: ["reviewer"],
    })
    expect(duplicate.some((issue) => issue.field === "id")).toBe(true)

    const builtin = validateProfile(profile({ id: "build", description: "Override build" }), {
      originalId: null,
      existingIDs: [],
    })
    expect(builtin.some((issue) => issue.field === "id")).toBe(false)
  })

  test("requires a description and complete permission rules", () => {
    const issues = validateProfile(
      profile({
        description: "  ",
        permissions: [
          { action: "", resource: "*", effect: "allow" },
          { action: "edit", resource: " ", effect: "allow" },
        ],
      }),
    )
    expect(issues.some((issue) => issue.field === "description")).toBe(true)
    expect(issues.filter((issue) => issue.field === "permissions").length).toBe(2)
  })

  test("rejects exact duplicate permission rules only", () => {
    const rule = { action: "edit", resource: "*", effect: "allow" as const }
    const issues = validateProfile(profile({ permissions: [rule, { ...rule }] }))
    expect(issues.some((issue) => issue.message.includes("duplicate"))).toBe(true)

    const differentEffect = validateProfile(profile({ permissions: [rule, { ...rule, effect: "deny" }] }))
    expect(differentEffect.some((issue) => issue.message.includes("duplicate"))).toBe(false)
    expect(permissionKey(rule)).toBe(permissionKey({ ...rule }))
  })

  test("rejects hidden built-in Agent IDs for new IDs and renames", () => {
    for (const hidden of ["title", "summary", "compaction"]) {
      const created = validateProfile(profile({ id: hidden }), { originalId: null })
      expect(created.some((issue) => issue.field === "id" && issue.message.toLowerCase().includes("hidden"))).toBe(true)

      const renamed = validateProfile(profile({ id: hidden }), { originalId: "reviewer" })
      expect(renamed.some((issue) => issue.field === "id" && issue.message.toLowerCase().includes("hidden"))).toBe(true)
    }
  })

  test("keeps an unchanged existing hidden ID allowed by validation", () => {
    const unchanged = validateProfile(profile({ id: "summary" }), { originalId: "summary" })
    expect(unchanged.some((issue) => issue.field === "id")).toBe(false)
  })

  test("maps built-in modes and hidden IDs", () => {
    expect(builtinMode("build")).toBe("primary")
    expect(builtinMode("general")).toBe("subagent")
    expect(builtinMode("custom")).toBe("subagent")
  })
})

describe("model references", () => {
  test("parses provider/model and an optional variant", () => {
    expect(parseModelRef("anthropic/claude-sonnet-5-5#high")).toEqual({
      ok: true,
      providerID: "anthropic",
      modelID: "claude-sonnet-5-5",
      variant: "high",
      value: "anthropic/claude-sonnet-5-5#high",
    })
    expect(parseModelRef("openrouter/anthropic/claude").ok && formatModelRef({ providerID: "openrouter", modelID: "anthropic/claude" })).toBe(
      "openrouter/anthropic/claude",
    )
    expect(parseModelRef("missing-slash").ok).toBe(false)
    expect(parseModelRef("provider/").ok).toBe(false)
    expect(parseModelRef("provider/model#").ok).toBe(false)
  })

  test("compares model references by provider, model, and variant", () => {
    expect(modelRefEquals("a/b", "a/b")).toBe(true)
    expect(modelRefEquals("a/b#x", "a/b#x")).toBe(true)
    expect(modelRefEquals("a/b#x", "a/b#y")).toBe(false)
    expect(modelRefEquals(null, null)).toBe(true)
    expect(modelRefEquals(null, "a/b")).toBe(false)
  })
})

describe("rename references", () => {
  test("finds exact subagent permission references only", () => {
    const document = {
      permissions: [
        { action: "subagent", resource: "reviewer", effect: "allow" },
        { action: "subagent", resource: "other", effect: "allow" },
        { action: "edit", resource: "reviewer", effect: "allow" },
      ],
      agents: {
        lead: {
          permissions: [{ action: "subagent", resource: "Reviewer", effect: "deny" }],
        },
      },
    }
    const references = findSubagentPermissionReferences(document, "reviewer")
    expect(references.map((reference) => reference.path)).toEqual([
      ["permissions", 0, "resource"],
      ["agents", "lead", "permissions", 0, "resource"],
    ])
  })
})
