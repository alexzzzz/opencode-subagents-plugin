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

  test("renaming an entry keeps comments inside the renamed entry", () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "reviewer", "effect": "allow" },
  ],
  "agents": {
    "reviewer": {
      // describes what this agent does
      "description": "Old description",
      "mode": "subagent",
      "model": "anthropic/claude-sonnet-5-5", // model note
      "steps": 4, // advanced step budget
      "permissions": [],
    }, // reviewer trailing note
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({ id: "critic", description: "New description", model: null, system: "", permissions: [] }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// describes what this agent does")
    expect(result.text).toContain("// model note")
    expect(result.text).toContain("// advanced step budget")
    expect(result.text).toContain("// reviewer trailing note")
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer).toBeUndefined()
    expect(parsed.agents.critic.description).toBe("New description")
    expect(parsed.agents.critic.mode).toBe("subagent")
    expect(parsed.agents.critic.steps).toBe(4)
    expect(parsed.agents.critic.model).toBeUndefined()
    expect(parsed.permissions[0].resource).toBe("critic")
  })

  test("removes an entry and rejects a second removal", () => {
    const result = applyAgentRemove({ text: base, id: "reviewer" })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer).toBeUndefined()
    expect(parsed.mcp).toEqual({ servers: {} })
    expect(() => applyAgentRemove({ text: result.text, id: "reviewer" })).toThrow()
  })

  test("removing the last key keeps the previous sibling's trailing comment and formatting", () => {
    const text = `{
  "agents": {
    "first": {
      "description": "First agent",
      "mode": "subagent",
    }, // note for first
    "last": {
      "description": "Last agent",
      "mode": "subagent",
    }
  }
}
`
    const result = applyAgentRemove({ text, id: "last" })
    expect(result.text).toContain(
      `    "first": {\n      "description": "First agent",\n      "mode": "subagent",\n    } // note for first`,
    )
    expect(result.text).not.toContain("Last agent")
    expect((parseJsoncStrict(result.text) as any).agents).toEqual({
      first: { description: "First agent", mode: "subagent" },
    })
  })

  test("removing the first key keeps later sibling comments, layout, trailing commas, indentation, and CRLF", () => {
    const text = [
      "{",
      '  "agents": {',
      '    "first": { "description": "First" }, // note first',
      '    "middle": { "description": "Middle" }, // note middle',
      '    "last": { "description": "Last" },',
      "  },",
      "}",
      "",
    ].join("\r\n")
    const result = applyAgentRemove({ text, id: "first" })
    expect(result.text).toContain(
      '    "middle": { "description": "Middle" }, // note middle\r\n    "last": { "description": "Last" },\r\n  },',
    )
    expect(result.text).not.toContain("First")
    expect(result.text.replaceAll("\r\n", "")).not.toContain("\n")
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.keys(parsed.agents)).toEqual(["middle", "last"])
    expect(parsed.agents.middle.description).toBe("Middle")
  })

  test("removing a middle key leaves untouched siblings, comments, trailing commas, and indentation intact", () => {
    const text = `{
\t"agents": {
\t\t"first": { "description": "First" }, // note first
\t\t"middle": { "description": "Middle" }, // note middle
\t\t"last": { "description": "Last" },
\t},
}
`
    const result = applyAgentRemove({ text, id: "middle" })
    expect(result.text).toContain('\t\t"first": { "description": "First" }, // note first')
    expect(result.text).toContain('// note middle')
    expect(result.text).toContain('\t\t"last": { "description": "Last" },')
    expect(result.text).not.toContain("Middle")
    const parsed = parseJsoncStrict(result.text) as any
    expect(Object.keys(parsed.agents)).toEqual(["first", "last"])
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

  test("editing only the description preserves commented permission rules and array layout exactly", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
      ], // after permissions
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "New description",
        system: "",
        model: null,
        permissions: [
          { action: "edit", resource: "*", effect: "ask" },
          { action: "read", resource: "src/**", effect: "allow" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toBe(text.replace('"Old description"', '"New description"'))
    expect(result.changedPaths).toEqual([["agents", "reviewer", "description"]])
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "read", resource: "src/**", effect: "allow" },
    ])
  })

  test("skips the permissions edit when normalized stored rules equal requested rules", () => {
    const cases = [
      {
        name: "empty commented array",
        permissions: "[ /* keep empty */ ]",
        requested: [] as AgentProfile["permissions"],
      },
      {
        name: "rule with extra stored fields and comments",
        permissions: `[
        // keep rule comment
        { "action": "edit", "resource": "*", "effect": "ask", "reason": "legacy" },
      ]`,
        requested: [{ action: "edit", resource: "*", effect: "ask" as const }],
      },
    ]
    for (const { name, permissions, requested } of cases) {
      const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": ${permissions},
    },
  },
}
`
      const result = applyAgentEdit({
        text,
        profile: profile({ description: "New description", system: "", model: null, permissions: requested }),
        originalId: "reviewer",
      })
      expect(result.text, name).toBe(text.replace('"Old description"', '"New description"'))
      expect(result.changedPaths, name).toEqual([["agents", "reviewer", "description"]])
    }
  })

  test("changes one permission rule field in place and keeps comments beside untouched rules and fields", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        {
          "action": "edit", // action note
          "resource": "*",
          "effect": "ask", // effect note
        }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
        // tail note
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "edit", resource: "*", effect: "ask" },
          { action: "read", resource: "src/**", effect: "deny" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// first rule note")
    expect(result.text).toContain('"action": "edit", // action note')
    expect(result.text).toContain('"effect": "ask", // effect note')
    expect(result.text).toContain("}, // beside first")
    expect(result.text).toContain("// second rule note")
    expect(result.text).toContain('{ "action": "read", "resource": "src/**", "effect": "deny" }, // beside second')
    expect(result.text).toContain("// tail note")
    expect(result.changedPaths).toEqual([["agents", "reviewer", "permissions", 1, "effect"]])
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "read", resource: "src/**", effect: "deny" },
    ])
  })

  test("removing a tail permission rule keeps comments and layout of earlier rules", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
        // third rule note
        { "action": "bash", "resource": "*", "effect": "deny" }, // beside third
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "edit", resource: "*", effect: "ask" },
          { action: "read", resource: "src/**", effect: "allow" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// first rule note")
    expect(result.text).toContain('{ "action": "edit", "resource": "*", "effect": "ask" }, // beside first')
    expect(result.text).toContain("// second rule note")
    expect(result.text).toContain('{ "action": "read", "resource": "src/**", "effect": "allow" }, // beside second')
    expect(result.changedPaths).toEqual([["agents", "reviewer", "permissions", 2]])
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "read", resource: "src/**", effect: "allow" },
    ])
  })

  test("appending a permission rule keeps existing rules, comments, and layout", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" } // beside first
        // tail note
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "edit", resource: "*", effect: "ask" },
          { action: "bash", resource: "*", effect: "deny" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// first rule note")
    expect(result.text).toContain('{ "action": "edit", "resource": "*", "effect": "ask" }, // beside first')
    expect(result.text).toContain("// tail note")
    expect(result.text).toContain('{ "action": "bash", "resource": "*", "effect": "deny" }')
    expect(result.changedPaths).toEqual([["agents", "reviewer", "permissions", 1]])
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "bash", resource: "*", effect: "deny" },
    ])
  })

  test("appending a rule to an empty commented permissions array keeps the comment", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // later
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [{ action: "edit", resource: "*", effect: "ask" }],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// later")
    expect(result.changedPaths).toEqual([["agents", "reviewer", "permissions", 0]])
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([{ action: "edit", resource: "*", effect: "ask" }])
  })

  test("removing the first permission rule keeps comments beside untouched later rules", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
        // third rule note
        { "action": "bash", "resource": "*", "effect": "deny" }, // beside third
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "read", resource: "src/**", effect: "allow" },
          { action: "bash", resource: "*", effect: "deny" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// second rule note")
    expect(result.text).toContain('{ "action": "read", "resource": "src/**", "effect": "allow" }, // beside second')
    expect(result.text).toContain("// third rule note")
    expect(result.text).toContain('{ "action": "bash", "resource": "*", "effect": "deny" }, // beside third')
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "read", resource: "src/**", effect: "allow" },
      { action: "bash", resource: "*", effect: "deny" },
    ])
  })

  test("removing a middle permission rule keeps comments beside untouched rules", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
        // third rule note
        { "action": "bash", "resource": "*", "effect": "deny" }, // beside third
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "edit", resource: "*", effect: "ask" },
          { action: "bash", resource: "*", effect: "deny" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// first rule note")
    expect(result.text).toContain('{ "action": "edit", "resource": "*", "effect": "ask" }, // beside first')
    expect(result.text).toContain("// third rule note")
    expect(result.text).toContain('{ "action": "bash", "resource": "*", "effect": "deny" }, // beside third')
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "bash", resource: "*", effect: "deny" },
    ])
  })

  test("reordering permission rules moves each rule together with its adjacent comments", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
        // tail note
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "read", resource: "src/**", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// second rule note\n        { \"action\": \"read\", \"resource\": \"src/**\", \"effect\": \"allow\" }, // beside second")
    expect(result.text).toContain("// first rule note\n        { \"action\": \"edit\", \"resource\": \"*\", \"effect\": \"ask\" }, // beside first")
    expect(result.text).toContain("// tail note")
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "read", resource: "src/**", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ])
    expect(result.changedPaths.every((path) => path[0] === "agents" && path[1] === "reviewer" && path[2] === "permissions")).toBe(true)
  })

  test("reordering an edited rule keeps the edited rule's comments with it", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "read", resource: "src/**", effect: "deny" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      originalId: "reviewer",
    })
    expect(result.text).toContain("// second rule note\n        { \"action\": \"read\", \"resource\": \"src/**\", \"effect\": \"deny\" }, // beside second")
    expect(result.text).toContain("// first rule note\n        { \"action\": \"edit\", \"resource\": \"*\", \"effect\": \"ask\" }, // beside first")
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "read", resource: "src/**", effect: "deny" },
      { action: "edit", resource: "*", effect: "ask" },
    ])
  })

  test("reordering rules without a trailing comma keeps valid JSONC comma placement", () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        { "action": "edit", "resource": "*", "effect": "ask" },
        { "action": "read", "resource": "src/**", "effect": "allow" }
      ],
    },
  },
}
`
    const result = applyAgentEdit({
      text,
      profile: profile({
        description: "Old description",
        system: "",
        model: null,
        permissions: [
          { action: "read", resource: "src/**", effect: "allow" },
          { action: "edit", resource: "*", effect: "ask" },
        ],
      }),
      originalId: "reviewer",
    })
    const parsed = parseJsoncStrict(result.text) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "read", resource: "src/**", effect: "allow" },
      { action: "edit", resource: "*", effect: "ask" },
    ])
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

describe("BOM-prefixed JSONC", () => {
  const bom = "\uFEFF"
  test("does not add a BOM when the input has none", () => {
    const result = applyAgentEdit({ text: base, profile: profile(), originalId: "reviewer" })
    expect(result.text.startsWith(bom)).toBe(false)
  })

  const bomText =
    bom +
    `{
  // keep this note
  "agents": {
    "reviewer": {
      // field note
      "description": "Old description",
      "mode": "subagent",
    },
  },
}
`

  test("edits a BOM-prefixed document and keeps exactly one leading BOM", () => {
    const result = applyAgentEdit({
      text: bomText,
      profile: profile({ id: "reviewer", description: "New description", system: "", model: null, permissions: [] }),
      originalId: "reviewer",
    })
    expect(result.text.startsWith(bom)).toBe(true)
    expect(result.text.startsWith(bom + bom)).toBe(false)
    expect(result.text).toContain("// keep this note")
    expect(result.text).toContain("// field note")
    expect((parseJsoncStrict(result.text) as any).agents.reviewer.description).toBe("New description")
  })

  test("renames and removes a profile in a BOM-prefixed document preserving the BOM", () => {
    const renamed = applyAgentEdit({
      text: bomText,
      profile: profile({ id: "critic", description: "Renamed", system: "", model: null, permissions: [] }),
      originalId: "reviewer",
    })
    expect(renamed.text.startsWith(bom)).toBe(true)
    expect(renamed.text.startsWith(bom + bom)).toBe(false)
    expect(renamed.text).toContain("// field note")
    expect((parseJsoncStrict(renamed.text) as any).agents.critic.description).toBe("Renamed")

    const removed = applyAgentRemove({ text: bomText, id: "reviewer" })
    expect(removed.text.startsWith(bom)).toBe(true)
    expect(removed.text.startsWith(bom + bom)).toBe(false)
    expect((parseJsoncStrict(removed.text) as any).agents).toEqual({})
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

  test("accepts a source-range removal and rejects any additional path change", () => {
    const text = `{
  "agents": {
    "first": { "description": "First" }, // note first
    "middle": { "description": "Middle" }, // note middle
    "last": { "description": "Last" },
  },
  "model": "anthropic/claude-sonnet-5-5",
}
`
    const result = applyAgentRemove({ text, id: "middle" })
    expect(() =>
      assertOnlyIntendedAgentChanges(result.before, result.after, { kind: "remove", oldKey: "middle" }),
    ).not.toThrow()
    expect(result.changedPaths).toEqual([["agents", "middle"]])

    const tampered = parseJsoncStrict(result.text) as any
    tampered.model = "tampered/model"
    expect(() =>
      assertOnlyIntendedAgentChanges(result.before, tampered, { kind: "remove", oldKey: "middle" }),
    ).toThrow(/Unexpected document changes at: model/)
  })

  test("accepts a source-range rename with updated references and rejects an unintended path", () => {
    const text = `{
  "permissions": [
    { "action": "subagent", "resource": "reviewer", "effect": "allow" },
  ],
  "agents": {
    "reviewer": {
      // keep this comment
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
    const referencePaths: (string | number)[][] = [["permissions", 0, "resource"]]
    expect(() =>
      assertOnlyIntendedAgentChanges(result.before, result.after, {
        kind: "rename",
        oldKey: "reviewer",
        newKey: "critic",
        referencePaths,
      }),
    ).not.toThrow()
    expect(result.changedPaths).toHaveLength(3)
    expect(result.changedPaths).toEqual(
      expect.arrayContaining([["agents", "reviewer"], ["agents", "critic"], ["permissions", 0, "resource"]]),
    )

    const tampered = parseJsoncStrict(result.text) as any
    tampered.agents.critic.steps = 9
    expect(() =>
      assertOnlyIntendedAgentChanges(result.before, tampered, {
        kind: "rename",
        oldKey: "reviewer",
        newKey: "critic",
        referencePaths,
      }),
    ).not.toThrow()
    tampered.agents.other = { description: "Unexpected" }
    expect(() =>
      assertOnlyIntendedAgentChanges(result.before, tampered, {
        kind: "rename",
        oldKey: "reviewer",
        newKey: "critic",
        referencePaths,
      }),
    ).toThrow(/Unexpected document changes at: agents\.other/)
  })
})
