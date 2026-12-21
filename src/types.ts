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

