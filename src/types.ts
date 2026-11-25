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

export type SourceFormat = "json" | "jsonc" | "markdown"

export type SourceRef = {
  path: string
  format: SourceFormat
  /** Low to high precedence within the global configuration. */
  precedence: number
  id: string
}

export type AgentKind = "builtin" | "override" | "custom"

export type TargetState = {
  path: string
  exists: boolean
  hash: string | null
}

export type AgentState = {
  id: string
  description: string
  model: string | null
  system: string
  permissions: PermissionRule[]
  kind: AgentKind
  builtIn: boolean
  sources: SourceRef[]
  sourcePath: string | null
  target: TargetState | null
  editable: boolean
  readOnlyReason: string | null
  multiSource: boolean
  markdownOnly: boolean
  v1: boolean
  effective: EffectiveAgent | null
}

export type NativeStatus = {
  available: boolean
  error: string | null
  sha256: string | null
}

export type ManagerSnapshot = {
  server: {
    version: string
    platform: string
    arch: string
  }
  config: {
    dir: string
    primaryPath: string
    defaultPath: string
    defaultHash: string | null
    writable: boolean
    readOnlyReason: string | null
  }
  native: NativeStatus
  agents: AgentState[]
  generatedAt: string
}

export type SaveProfileInput = {
  id: string
  originalId: string | null
  description: string
  model: string | null
  system: string
  permissions: PermissionRule[]
  targetPath: string
  baseHash: string | null
}

export type RemoveProfileInput = {
  id: string
  targetPath: string
  baseHash: string | null
}

export type SaveResult =
  | {
      status: "saved"
      path: string
      hash: string
      backupPath: string | null
      created: boolean
      masked: boolean
      effective: EffectiveAgent | null
      warning: string | null
    }
  | {
      status: "conflict"
      path: string
      expectedHash: string | null
      currentHash: string | null
      message: string
    }
  | {
      status: "read-only"
      path: string
      reason: string
    }
  | {
      status: "failed"
      path: string
      stage: string
      message: string
      win32Error: number | null
      backupPath: string | null
      recoveryRequired: boolean
    }
  | {
      status: "reload-unconfirmed"
      path: string
      hash: string
      backupPath: string | null
      message: string
    }
