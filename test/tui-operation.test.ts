import { describe, expect, test } from "bun:test"
import { buildRemoveRequest, buildSaveRequest } from "../src/tui/operation.ts"
import type { AgentState, SnapshotOutput } from "../src/rpc.ts"
import type { PermissionRule } from "../src/types.ts"

const allowEdit: PermissionRule = { action: "edit", resource: "*", effect: "allow" }

function agent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: "reviewer",
    description: "Reviews changes",
    model: "provider/model",
    system: "Review carefully",
    inheritedSystem: null,
    permissions: [allowEdit],
    kind: "custom",
    builtIn: false,
    sources: [{ path: "C:/config/opencode.jsonc", format: "jsonc", precedence: 1, id: "reviewer" }],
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

function snapshot(overrides: Partial<SnapshotOutput["config"]> = {}): SnapshotOutput {
  return {
    server: { version: "2.4.1", platform: "win32", arch: "x64" },
    config: {
      dir: "C:/config",
      primaryPath: "C:/config/opencode.jsonc",
      defaultPath: "C:/config/opencode.jsonc",
      defaultHash: "default-hash",
      writable: true,
      readOnlyReason: null,
      ...overrides,
    },
    native: { available: true, error: null, sha256: "abc" },
    agents: [],
    generatedAt: "2026-01-01T00:00:00.000Z",
  }
}

describe("operation request snapshots", () => {
  test("save snapshot keeps the submitted profile, original ID, target path, and base hash", () => {
    const original = agent()
    const draft = {
      id: "reviewer-renamed",
      description: "Reviews changes carefully",
      model: null,
      system: "Updated prompt",
      permissions: [{ action: "read", resource: "*", effect: "deny" as const }],
    }
    const request = buildSaveRequest({ draft, agent: original, snapshot: snapshot() })

    expect(request.kind).toBe("save")
    expect(request.agentId).toBe("reviewer-renamed")
    expect(request.originalId).toBe("reviewer")
    expect(request.targetPath).toBe("C:/config/opencode.jsonc")
    expect(request.baseHash).toBe("hash-1")
    expect(request.profile).toEqual({
      id: "reviewer-renamed",
      description: "Reviews changes carefully",
      model: null,
      system: "Updated prompt",
      permissions: [{ action: "read", resource: "*", effect: "deny" }],
    })
  })

  test("save snapshot uses the default target for a new agent", () => {
    const request = buildSaveRequest({
      draft: {
        id: "new-agent-1",
        description: "New agent",
        model: null,
        system: "",
        permissions: [],
      },
      agent: null,
      snapshot: snapshot({ defaultPath: "C:/config/opencode.jsonc", defaultHash: null }),
    })

    expect(request.originalId).toBeNull()
    expect(request.targetPath).toBe("C:/config/opencode.jsonc")
    expect(request.baseHash).toBeNull()
  })

  test("save snapshot is immutable and isolated from later draft edits", () => {
    const draft = {
      id: "reviewer",
      description: "Reviews changes",
      model: null,
      system: "Prompt",
      permissions: [{ ...allowEdit }],
    }
    const request = buildSaveRequest({ draft, agent: agent(), snapshot: snapshot() })

    draft.description = "Changed after save started"
    draft.permissions[0]!.effect = "deny"
    draft.permissions.push({ action: "shell", resource: "*", effect: "allow" })

    expect(request.profile?.description).toBe("Reviews changes")
    expect(request.profile?.permissions).toEqual([{ action: "edit", resource: "*", effect: "allow" }])
    expect(Object.isFrozen(request)).toBe(true)
    expect(Object.isFrozen(request.profile)).toBe(true)
    expect(Object.isFrozen(request.profile?.permissions)).toBe(true)
  })

  test("remove snapshot captures the agent ID and target", () => {
    const request = buildRemoveRequest(agent())

    expect(request).toEqual({
      kind: "remove",
      agentId: "reviewer",
      originalId: "reviewer",
      targetPath: "C:/config/opencode.jsonc",
      baseHash: "hash-1",
      profile: null,
    })
    expect(Object.isFrozen(request)).toBe(true)
  })

  test("remove snapshot is unavailable when the agent has no target", () => {
    expect(buildRemoveRequest(agent({ target: null }))).toBeNull()
  })
})
