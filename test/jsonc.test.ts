import { describe, expect, test } from "bun:test"
import {
  applyAgentEdit,
  applyAgentRemove,
  assertOnlyIntendedAgentChanges,
  assertOnlyIntendedChanges,
  diffPaths,
  parseJsoncStrict,
} from "../src/jsonc.ts"
import type { AgentProfile } from "../src/types.ts"

const base = `{
  // Keep this comment.
  "$schema": "https://opencode.ai/config.json",
  "model": "anthropic/claude-sonnet-5-5",
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "system": "Old prompt",
      "steps": 4,
      "permissions": [
        { "action": "edit", "resource": "*", "effect": "ask" },
      ],
    },
  },
  "mcp": {
    "servers": {},
  },
}
`

function profile(overrides: Partial<AgentProfile> = {}): AgentProfile {
  return {
    id: "reviewer",
    description: "New description",
    model: null,
    system: "New prompt",
    permissions: [{ action: "edit", resource: "*", effect: "allow" }],
    ...overrides,
  }
}

describe("targeted JSONC edits", () => {
  test("preserves comments, trailing commas, unrelated settings, and advanced fields", () => {
    const result = applyAgentEdit({
      text: base,
      profile: profile(),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// Keep this comment.")
    expect(result.text).toContain('"$schema"')
    expect(result.text).toContain('"steps": 4')
    expect(result.text).toContain('"mcp"')
    expect(result.text).toContain("New description")
    expect(result.text).not.toContain("Old description")
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.steps).toBe(4)
    expect(parsed.agents.reviewer.description).toBe("New description")
    expect(parsed.agents.reviewer.permissions).toEqual([{ action: "edit", resource: "*", effect: "allow" }])
  })

  test("removes the model property when inheriting and does not write permissions: []", () => {
    const result = applyAgentEdit({
      text: base,
      profile: profile({ model: null, permissions: [] }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.model).toBeUndefined()
    expect(parsed.agents.reviewer.permissions).toBeUndefined()
  })

  test("creates a new subagent entry without touching other agents", () => {
    const result = applyAgentEdit({
      text: base,
      profile: profile({ id: "writer", description: "Writes docs" }),
      originalId: null,
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.writer.mode).toBe("subagent")
    expect(parsed.agents.writer.description).toBe("Writes docs")
    expect(parsed.agents.reviewer.description).toBe("Old description")
  })

  test("creates build and plan overrides with the bundled primary mode", () => {
    const build = applyAgentEdit({
      text: base,
      profile: profile({ id: "build", description: "Overrides build" }),
      originalId: null,
    })
    expect((parseJsoncStrict(build.text) as any).agents.build.mode).toBe("primary")

    const plan = applyAgentEdit({
      text: base,
      profile: profile({ id: "plan", description: "Overrides plan" }),
      originalId: null,
    })
    expect((parseJsoncStrict(plan.text) as any).agents.plan.mode).toBe("primary")
  })

  test("creates general, explore, and custom profiles with subagent mode", () => {
    for (const id of ["general", "explore", "writer"]) {
      const result = applyAgentEdit({
        text: base,
        profile: profile({ id, description: `Creates ${id}` }),
        originalId: null,
      })
      expect((parseJsoncStrict(result.text) as any).agents[id].mode).toBe("subagent")
    }
  })

  test("leaves the system key absent when adding a rule to an entry that has none", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Reviews",
      "mode": "subagent",
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Reviews",
        system: "",
        permissions: [{ action: "read", resource: "*", effect: "deny" }],
      }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.hasOwn(parsed.agents.reviewer, "system")).toBe(false)
    expect(parsed.agents.reviewer.permissions).toEqual([{ action: "read", resource: "*", effect: "deny" }])
  })

  test("writes the system key when a prompt is added to an entry without one", () => {
    const text = `{"agents":{"reviewer":{"description":"Reviews","mode":"subagent"}}}`
    const result = applyAgentEdit({
      text,
      profile: profile({ description: "Reviews", system: "Added prompt", permissions: [] }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.system).toBe("Added prompt")
  })

  test("keeps an explicit empty system value explicit on save", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Reviews",
      "mode": "subagent",
      "system": "",
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ description: "Reviews again", system: "", permissions: [] }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.hasOwn(parsed.agents.reviewer, "system")).toBe(true)
    expect(parsed.agents.reviewer.system).toBe("")
  })

  test("omits the system key for a new entry with an empty prompt", () => {
    const result = applyAgentEdit({
      text: base,
      profile: profile({ id: "writer", description: "Writes docs", system: "", permissions: [] }),
      originalId: null,
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.hasOwn(parsed.agents.writer, "system")).toBe(false)
  })

  test("keeps an absent system key absent when renaming with an empty prompt", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ id: "critic", description: "New description", system: "", permissions: [] }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.hasOwn(parsed.agents.critic, "system")).toBe(false)
  })

  test("creates a new agent in an empty document", () => {
    const result = applyAgentEdit({
      text: "",
      profile: profile({ id: "writer", description: "Writes docs" }),
      originalId: null,
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.writer.description).toBe("Writes docs")
  })

  test("creates a new agent in a document without an agents map", () => {
    const result = applyAgentEdit({
      text: `{\n  "model": "anthropic/claude-sonnet-5-5",\n}\n`,
      profile: profile({ id: "writer", description: "Writes docs" }),
      originalId: null,
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.model).toBe("anthropic/claude-sonnet-5-5")
    expect(parsed.agents.writer.description).toBe("Writes docs")
  })

  test("renames an entry, preserves advanced fields, and updates exact subagent references", () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "reviewer", "effect": "allow" },
    { "action": "subagent", "resource": "other", "effect": "allow" },
  ],
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "steps": 4,
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ id: "critic" }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer).toBeUndefined()
    expect(parsed.agents.critic.steps).toBe(4)
    expect(parsed.permissions[0].resource).toBe("critic")
    expect(parsed.permissions[1].resource).toBe("other")
  })

  test("derives mode from the target ID when renaming out of and into built-in IDs", () => {
    const buildText = `{
  "agents": {
    "build": {
      "description": "Old build override",
      "mode": "primary",
      "steps": 6,
    },
  },
}
`
    const away = applyAgentEdit({
      text: buildText,
      profile: profile({ id: "reviewer", description: "Custom build-derived agent" }),
      originalId: "build",
    })
    const awayParsed = parseJsoncStrict(away.text) as any
    expect(awayParsed.agents.reviewer.mode).toBe("subagent")
    expect(awayParsed.agents.reviewer.steps).toBe(6)

    const generalText = `{
  "agents": {
    "general": {
      "description": "General override",
      "mode": "subagent",
    },
  },
}
`
    const intoBuild = applyAgentEdit({
      text: generalText,
      profile: profile({ id: "build", description: "Override build" }),
      originalId: "general",
    })
    expect((parseJsoncStrict(intoBuild.text) as any).agents.build.mode).toBe("primary")

    const customText = `{
  "agents": {
    "reviewer": {
      "description": "Custom reviewer",
      "mode": "subagent",
    },
  },
}
`
    const intoPlan = applyAgentEdit({
      text: customText,
      profile: profile({ id: "plan", description: "Override plan" }),
      originalId: "reviewer",
    })
    expect((parseJsoncStrict(intoPlan.text) as any).agents.plan.mode).toBe("primary")
  })

  test("edits a non-conforming stored key in place when the draft ID matches it exactly", () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "MyAgent", "effect": "allow" },
  ],
  "agents": {
    "MyAgent": {
      "description": "Old description",
      "mode": "all",
      "steps": 4,
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ id: "MyAgent", description: "Updated description" }),
      originalId: "MyAgent",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(result.targetKey).toBe("MyAgent")
    expect(parsed.agents.MyAgent).toBeDefined()
    expect(parsed.agents.myagent).toBeUndefined()
    expect(parsed.agents.MyAgent.description).toBe("Updated description")
    expect(parsed.agents.MyAgent.steps).toBe(4)
    expect(parsed.agents.MyAgent.mode).toBe("all")
    expect(parsed.permissions[0].resource).toBe("MyAgent")
  })

  test("rejects case-only ID changes instead of reporting success with the old key", () => {
    const cases = [
      { stored: "helper", draft: "Helper" },
      { stored: "MyAgent", draft: "myagent" },
    ]
    for (const { stored, draft } of cases) {
      const text = JSON.stringify({
        agents: {
          [stored]: {
            description: "Old description",
            mode: "subagent",
          },
        },
      })
      expect(() =>
        applyAgentEdit({
          text,
          profile: profile({ id: draft, description: "New description", system: "", permissions: [] }),
          originalId: stored,
        }),
      ).toThrow(`Agent IDs are case-insensitive. Keep the stored casing "${stored}" or choose a different Agent ID.`)
    }
  })

  test("preserves the stored mode and advanced fields on an in-place edit", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "all",
      "steps": 7,
      "color": "blue",
      "hidden": false,
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ id: "reviewer", description: "Updated description" }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.mode).toBe("all")
    expect(parsed.agents.reviewer.steps).toBe(7)
    expect(parsed.agents.reviewer.color).toBe("blue")
    expect(parsed.agents.reviewer.hidden).toBe(false)
    expect(parsed.agents.reviewer.description).toBe("Updated description")
  })

  test("removes an entry and rejects a second removal", () => {
    const result = applyAgentRemove({ text: base, id: "reviewer" })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer).toBeUndefined()
    expect(parsed.mcp).toEqual({ servers: {} })
    expect(() => applyAgentRemove({ text: result.text, id: "reviewer" })).toThrow()
  })

  test("preserves CRLF line endings where practical", () => {
    const crlf = base.replaceAll("\n", "\r\n")
    const result = applyAgentEdit({
      text: crlf,
      profile: profile(),
      originalId: "reviewer",
    })
    expect(result.text).toContain("\r\n")
  })

  test("rejects parse errors instead of rewriting the document", () => {
    expect(() =>
      applyAgentEdit({
        text: '{ "agents": { "reviewer": { "description": "x", } ',
        profile: profile(),
        originalId: "reviewer",
      }),
    ).toThrow(/parse error/i)
  })
})

describe("semantic diff guard", () => {
  test("reports only changed paths", () => {
    expect(diffPaths({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } })).toEqual([["b", "c"]])
    expect(diffPaths({ a: [1, 2] }, { a: [1, 3] })).toEqual([["a", 1]])
  })

  test("rejects an unexpected path", () => {
    expect(() => assertOnlyIntendedChanges([["agents", "reviewer", "description"], ["model"]], [["agents", "reviewer"]], [])).toThrow(
      /Unexpected document changes/,
    )
  })

  test("rejects a neighboring agent change during create", () => {
    const before = {
      agents: {
        reviewer: { description: "Keep me" },
      },
    }
    const after = {
      agents: {
        reviewer: { description: "Tampered" },
        writer: { description: "Writes docs" },
      },
    }
    expect(() => assertOnlyIntendedAgentChanges(before, after, { kind: "create", targetKey: "writer" })).toThrow(
      /agents\.reviewer\.description/,
    )
  })

  test("rejects a neighboring agent change during rename", () => {
    const before = {
      agents: {
        reviewer: { description: "Moves" },
        other: { description: "Keep me" },
      },
    }
    const after = {
      agents: {
        critic: { description: "Moves" },
        other: { description: "Tampered" },
      },
    }
    expect(() =>
      assertOnlyIntendedAgentChanges(before, after, { kind: "rename", oldKey: "reviewer", newKey: "critic" }),
    ).toThrow(/agents\.other\.description/)
  })

  test("rejects a neighboring agent change during remove", () => {
    const before = {
      agents: {
        reviewer: { description: "Removed" },
        other: { description: "Keep me" },
      },
    }
    const after = {
      agents: {
        other: { description: "Tampered" },
      },
    }
    expect(() => assertOnlyIntendedAgentChanges(before, after, { kind: "remove", oldKey: "reviewer" })).toThrow(
      /agents\.other\.description/,
    )
  })
})
