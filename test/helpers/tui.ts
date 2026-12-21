import type { AgentState } from "../../src/rpc.ts"

export function agentState(overrides: Partial<AgentState> = {}): AgentState {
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
