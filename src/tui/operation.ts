import type { AgentState, SnapshotOutput } from "../rpc.ts"
import type { AgentProfile, PermissionRule } from "../types.ts"
import { copyRule, type Draft } from "./draft.ts"

export type SaveOperation = Readonly<{
  kind: "save"
  agentId: string
  originalId: string | null
  targetPath: string
  baseHash: string | null
  profile: AgentProfile
}>

export type RemoveOperation = Readonly<{
  kind: "remove"
  agentId: string
  originalId: string | null
  targetPath: string
  baseHash: string | null
  profile: null
}>

export type OperationRequest = SaveOperation | RemoveOperation

export function buildSaveRequest(input: {
  draft: Draft
  agent: AgentState | null
  snapshot: SnapshotOutput
}): SaveOperation {
  const permissions: PermissionRule[] = input.draft.permissions.map(copyRule)
  Object.freeze(permissions)
  const profile: AgentProfile = {
    id: input.draft.id,
    description: input.draft.description,
    model: input.draft.model,
    system: input.draft.system,
    permissions,
  }
  Object.freeze(profile)
  const agent = input.agent
  const targetPath = agent?.target?.path ?? input.snapshot.config.defaultPath
  const baseHash = agent?.target?.hash ?? input.snapshot.config.defaultHash
  const originalId = agent !== null && agent.sources.length > 0 ? agent.id : null
  return Object.freeze({
    kind: "save",
    agentId: profile.id,
    originalId,
    targetPath,
    baseHash,
    profile,
  })
}

export function buildRemoveRequest(agent: AgentState): RemoveOperation | null {
  if (agent.target === null) return null
  return Object.freeze({
    kind: "remove",
    agentId: agent.id,
    originalId: agent.id,
    targetPath: agent.target.path,
    baseHash: agent.target.hash,
    profile: null,
  })
}
