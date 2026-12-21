import { describe, expect, test } from "bun:test"
import { z } from "zod"
import {
  AgentProfileSchema,
  EffectiveAgentSchema,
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
import type { AgentProfile, EffectiveAgent } from "../src/types.ts"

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

describe("RPC contract", () => {
  test("parses recheck input from the method schema", () => {
    expect(RecheckInputSchema.parse({ id: "reviewer" })).toEqual({ id: "reviewer" })
    expect(RecheckInputSchema.safeParse({}).success).toBe(false)
    expect(SubagentManagerRpc.methods.recheck.input).toBe(RecheckInputSchema)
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
      },
    ]
    for (const variant of variants) {
      expect(SaveResultSchema.safeParse(variant).success).toBe(true)
    }
    expect(SaveResultSchema.safeParse({ status: "unknown" }).success).toBe(false)
  })
})
