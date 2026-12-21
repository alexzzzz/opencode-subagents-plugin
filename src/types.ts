import type { z } from "zod"
import type { OwnedAgentEntrySchema } from "./rpc.ts"

export type PermissionEffect = "allow" | "ask" | "deny"

export type PermissionRule = {
  action: string
  resource: string
  effect: PermissionEffect
}

export type AgentProfile = {
  id: string
  description: string
  model: string | null
  system: string
  permissions: PermissionRule[]
}

export type EffectiveAgent = {
  id: string
  description: string | null
  model: string | null
  system: string | null
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  permissions: PermissionRule[]
}

/** Owned fields of a global agent entry; null system means the key is absent and inherits. */
export type OwnedAgentEntry = z.infer<typeof OwnedAgentEntrySchema>

