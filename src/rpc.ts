import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"
import type { AgentProfile, EffectiveAgent, OwnedAgentEntry } from "./types.ts"

export const PermissionRuleSchema = z.object({
  action: z.string(),
  resource: z.string(),
  effect: z.enum(["allow", "ask", "deny"]),
})

export const AgentProfileSchema = z.object({
  id: z.string(),
  description: z.string(),
  model: z.string().nullable(),
  system: z.string(),
  permissions: z.array(PermissionRuleSchema),
})

export const EffectiveAgentSchema = z.object({
  id: z.string(),
  description: z.string().nullable(),
  model: z.string().nullable(),
  system: z.string().nullable(),
  mode: z.enum(["subagent", "primary", "all"]),
  hidden: z.boolean(),
  permissions: z.array(PermissionRuleSchema),
})

export const OwnedAgentEntrySchema = z.object({
  description: z.string(),
  model: z.string().nullable(),
  system: z.string().nullable(),
  permissions: z.array(PermissionRuleSchema),
})

export const PreWriteStateSchema = z.object({
  effective: EffectiveAgentSchema.nullable(),
  owned: OwnedAgentEntrySchema.nullable(),
})

const recheckDescriptorFields = {
  agentId: z.string().min(1),
  before: PreWriteStateSchema,
  path: z.string().min(1),
  hash: z.string().min(1),
  backupPath: z.string().nullable(),
}

export const RecheckDescriptorSchema = z.discriminatedUnion("kind", [
  z.object({
    ...recheckDescriptorFields,
    kind: z.literal("save"),
    saved: OwnedAgentEntrySchema,
    removed: z.literal(false),
  }),
  z.object({
    ...recheckDescriptorFields,
    kind: z.literal("remove"),
    saved: z.null(),
    removed: z.literal(true),
  }),
])

export const SourceRefSchema = z.object({
  path: z.string(),
  format: z.enum(["json", "jsonc", "markdown"]),
  precedence: z.number(),
  id: z.string(),
})

export const TargetStateSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  hash: z.string().nullable(),
})

export const AgentStateSchema = z.object({
  id: z.string(),
  description: z.string(),
  model: z.string().nullable(),
  system: z.string(),
  inheritedSystem: z.string().nullable(),
  permissions: z.array(PermissionRuleSchema),
  kind: z.enum(["builtin", "override", "custom"]),
  builtIn: z.boolean(),
  sources: z.array(SourceRefSchema),
  sourcePath: z.string().nullable(),
  target: TargetStateSchema.nullable(),
  editable: z.boolean(),
  readOnlyReason: z.string().nullable(),
  multiSource: z.boolean(),
  markdownOnly: z.boolean(),
  v1: z.boolean(),
  effective: EffectiveAgentSchema.nullable(),
})

export const SnapshotSchema = z.object({
  server: z.object({
    version: z.string(),
    platform: z.string(),
    arch: z.string(),
  }),
  config: z.object({
    dir: z.string(),
    primaryPath: z.string(),
    defaultPath: z.string(),
    defaultHash: z.string().nullable(),
    writable: z.boolean(),
    readOnlyReason: z.string().nullable(),
  }),
  native: z.object({
    available: z.boolean(),
    error: z.string().nullable(),
    sha256: z.string().nullable(),
  }),
  agents: z.array(AgentStateSchema),
  generatedAt: z.string(),
})

export const SaveProfileInputSchema = z.object({
  id: z.string(),
  originalId: z.string().nullable(),
  description: z.string(),
  model: z.string().nullable(),
  system: z.string(),
  permissions: z.array(PermissionRuleSchema),
  targetPath: z.string(),
  baseHash: z.string().nullable(),
})

export const RemoveProfileInputSchema = z.object({
  id: z.string(),
  targetPath: z.string(),
  baseHash: z.string().nullable(),
})

export const RecheckInputSchema = z.object({ descriptor: RecheckDescriptorSchema })

const SavedResultSchema = z.object({
  status: z.literal("saved"),
  path: z.string(),
  hash: z.string(),
  backupPath: z.string().nullable(),
  created: z.boolean(),
  masked: z.boolean(),
  effective: EffectiveAgentSchema.nullable(),
  warning: z.string().nullable(),
})

const ConflictResultSchema = z.object({
  status: z.literal("conflict"),
  path: z.string(),
  expectedHash: z.string().nullable(),
  currentHash: z.string().nullable(),
  message: z.string(),
})

const ReadOnlyResultSchema = z.object({
  status: z.literal("read-only"),
  path: z.string(),
  reason: z.string(),
})

const FailedResultSchema = z.object({
  status: z.literal("failed"),
  path: z.string(),
  stage: z.string(),
  message: z.string(),
  win32Error: z.number().nullable(),
  backupPath: z.string().nullable(),
  recoveryRequired: z.boolean(),
})

const ReloadUnconfirmedResultSchema = z.object({
  status: z.literal("reload-unconfirmed"),
  path: z.string(),
  hash: z.string(),
  backupPath: z.string().nullable(),
  message: z.string(),
  recheck: RecheckDescriptorSchema,
})

export const SaveResultSchema = z.discriminatedUnion("status", [
  SavedResultSchema,
  ConflictResultSchema,
  ReadOnlyResultSchema,
  FailedResultSchema,
  ReloadUnconfirmedResultSchema,
])

export const SubagentManagerRpc = Rpc.define({
  id: "subagents.manager",
  methods: {
    snapshot: {
      input: z.object({}),
      output: SnapshotSchema,
    },
    save: {
      input: SaveProfileInputSchema,
      output: SaveResultSchema,
    },
    remove: {
      input: RemoveProfileInputSchema,
      output: SaveResultSchema,
    },
    recheck: {
      input: RecheckInputSchema,
      output: SaveResultSchema,
    },
  },
  events: {},
})

export type SnapshotOutput = z.infer<typeof SnapshotSchema>
export type AgentState = z.infer<typeof AgentStateSchema>
export type SourceRef = z.infer<typeof SourceRefSchema>
export type SourceFormat = SourceRef["format"]
export type TargetState = z.infer<typeof TargetStateSchema>
export type AgentKind = AgentState["kind"]
export type NativeStatus = SnapshotOutput["native"]
export type SaveInput = z.infer<typeof SaveProfileInputSchema>
export type RemoveInput = z.infer<typeof RemoveProfileInputSchema>
export type RecheckInput = z.infer<typeof RecheckInputSchema>
export type RecheckDescriptor = z.infer<typeof RecheckDescriptorSchema>
export type SavedResult = z.infer<typeof SavedResultSchema>
export type ConflictResult = z.infer<typeof ConflictResultSchema>
export type ReadOnlyResult = z.infer<typeof ReadOnlyResultSchema>
export type FailedResult = z.infer<typeof FailedResultSchema>
export type ReloadUnconfirmedResult = z.infer<typeof ReloadUnconfirmedResultSchema>
export type SaveResult =
  | SavedResult
  | ConflictResult
  | ReadOnlyResult
  | FailedResult
  | ReloadUnconfirmedResult
export type RecheckOutput = z.infer<typeof SaveResultSchema>

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <Value>() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <Value>() => Value extends Left ? 1 : 2
      ? true
      : false
    : false
type Assert<Value extends true> = Value

export type RpcContractAssertions = [
  Assert<Equal<AgentProfile, z.infer<typeof AgentProfileSchema>>>,
  Assert<Equal<EffectiveAgent, z.infer<typeof EffectiveAgentSchema>>>,
  Assert<Equal<OwnedAgentEntry, z.infer<typeof OwnedAgentEntrySchema>>>,
  Assert<Equal<SaveResult, z.infer<typeof SaveResultSchema>>>,
]
