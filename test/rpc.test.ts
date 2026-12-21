import { describe, expect, test } from "bun:test"
import { z } from "zod"
import {
  AgentProfileSchema,
  EffectiveAgentSchema,
  OwnedAgentEntrySchema,
  RecheckDescriptorSchema,
  RecheckInputSchema,
  SaveProfileInputSchema,
  SaveResultSchema,
  SnapshotSchema,
  SubagentManagerRpc,
} from "../src/rpc.ts"
import type {
  AgentState,
  ConflictResult,
  FailedResult,
  NativeStatus,
  ReadOnlyResult,
  RecheckDescriptor,
  RecheckInput,
  RecheckOutput,
  ReloadUnconfirmedResult,
  RemoveInput,
  SavedResult,
  SaveInput,
  SaveResult,
  SnapshotOutput,
  SourceRef,
  TargetState,
} from "../src/rpc.ts"
import type { AgentProfile, EffectiveAgent, OwnedAgentEntry } from "../src/types.ts"

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <Value>() => Value extends Left ? 1 : 2
      ? true
      : false
    : false
type Expect<Value extends true> = Value

export type RpcContractTypeAssertions = [
  Expect<Equal<AgentProfile, z.infer<typeof AgentProfileSchema>>>,
  Expect<Equal<EffectiveAgent, z.infer<typeof EffectiveAgentSchema>>>,
  Expect<Equal<OwnedAgentEntry, z.infer<typeof OwnedAgentEntrySchema>>>,
  Expect<Equal<RecheckDescriptor, z.infer<typeof RecheckDescriptorSchema>>>,
  Expect<Equal<SnapshotOutput, z.infer<typeof SnapshotSchema>>>,
  Expect<Equal<SaveInput, z.infer<typeof SaveProfileInputSchema>>>,
  Expect<Equal<RemoveInput, z.infer<typeof SubagentManagerRpc.methods.remove.input>>>,
  Expect<Equal<RecheckInput, z.infer<typeof RecheckInputSchema>>>,
  Expect<Equal<RecheckOutput, z.infer<typeof SaveResultSchema>>>,
  Expect<Equal<SaveResult, z.infer<typeof SaveResultSchema>>>,
  Expect<Equal<SaveResult, SavedResult | ConflictResult | ReadOnlyResult | FailedResult | ReloadUnconfirmedResult>>,
  Expect<Equal<AgentState, SnapshotOutput["agents"][number]>>,
  Expect<Equal<SourceRef, AgentState["sources"][number]>>,
  Expect<Equal<TargetState, NonNullable<AgentState["target"]>>>,
  Expect<Equal<NativeStatus, SnapshotOutput["native"]>>,
]

const saveDescriptor: RecheckDescriptor = {
  kind: "save",
  agentId: "reviewer",
  saved: { description: "Reviews", model: null, system: null, permissions: [] },
  before: {
    effective: {
      id: "reviewer",
      description: "Old",
      model: null,
      system: "Old prompt",
      mode: "subagent",
      hidden: false,
      permissions: [],
    },
    owned: { description: "Old", model: null, system: "Old prompt", permissions: [] },
  },
  path: "opencode.jsonc",
  hash: "h",
  backupPath: "backup",
  removed: false,
}

const removeDescriptor: RecheckDescriptor = {
  kind: "remove",
  agentId: "reviewer",
  saved: null,
  before: { effective: null, owned: null },
  path: "opencode.jsonc",
  hash: "h",
  backupPath: null,
  removed: true,
}

const resetDescriptor: RecheckDescriptor = {
  kind: "reset",
  agentId: "general",
  saved: null,
  before: { effective: null, owned: null },
  path: "opencode.jsonc",
  hash: "h",
  backupPath: "backup",
  removed: true,
}

describe("RPC contract", () => {
  test("parses recheck input with a save, remove, or reset descriptor from the method schema", () => {
    expect(RecheckInputSchema.parse({ descriptor: saveDescriptor })).toEqual({ descriptor: saveDescriptor })
    expect(RecheckInputSchema.parse({ descriptor: removeDescriptor })).toEqual({ descriptor: removeDescriptor })
    expect(RecheckInputSchema.parse({ descriptor: resetDescriptor })).toEqual({ descriptor: resetDescriptor })
    expect(SubagentManagerRpc.methods.recheck.input).toBe(RecheckInputSchema)
  })

  test("rejects missing or inconsistent recheck descriptors", () => {
    expect(RecheckInputSchema.safeParse({}).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...saveDescriptor, hash: "" } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...saveDescriptor, removed: true } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...saveDescriptor, saved: null } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...removeDescriptor, saved: saveDescriptor.saved } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...removeDescriptor, removed: false } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...resetDescriptor, saved: saveDescriptor.saved } }).success).toBe(false)
    expect(RecheckInputSchema.safeParse({ descriptor: { ...resetDescriptor, removed: false } }).success).toBe(false)
  })

  test("accepts every save-result variant", () => {
    const variants: SaveResult[] = [
      {
        status: "saved",
        path: "opencode.jsonc",
        hash: "h",
        backupPath: null,
        created: false,
        masked: false,
        effective: null,
        warning: null,
      },
      {
        status: "conflict",
        path: "opencode.jsonc",
        expectedHash: "a",
        currentHash: "b",
        message: "changed",
      },
      {
        status: "read-only",
        path: "opencode.jsonc",
        reason: "Windows only",
      },
      {
        status: "failed",
        path: "opencode.jsonc",
        stage: "validation",
        message: "bad",
        win32Error: null,
        backupPath: null,
        recoveryRequired: false,
      },
      {
        status: "reload-unconfirmed",
        path: "opencode.jsonc",
        hash: "h",
        backupPath: "backup",
        message: "unconfirmed",
        recheck: saveDescriptor,
      },
    ]
    for (const variant of variants) {
      expect(SaveResultSchema.safeParse(variant).success).toBe(true)
    }
    expect(SaveResultSchema.safeParse({ status: "unknown" }).success).toBe(false)
  })
})
