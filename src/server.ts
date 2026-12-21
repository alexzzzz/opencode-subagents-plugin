import { Plugin } from "@opencode/plugin"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { builtinMode, parseModelRef, validateProfile, type ValidationIssue } from "./identity.ts"
import { sha256File } from "./hash.ts"
import { loadNativeHelper, type LoadedNative, type NativeHelper } from "./native.ts"
import {
  defaultJSONCPath,
  exists,
  isDirectoryWritable,
  isFileWritable,
  jsonDocumentPaths,
  resolveGlobalConfigDir,
} from "./paths.ts"
import { persistProfile, persistRemove } from "./persist.ts"
import { verifyReload, verifyRemoval, watchReload, type ReloadContext, type ReloadWatch } from "./reload.ts"
import {
  SubagentManagerRpc,
  type AgentState,
  type NativeStatus,
  type RecheckInput,
  type RecheckOutput,
  type RemoveInput,
  type SaveInput,
  type SaveResult,
  type SnapshotOutput,
} from "./rpc.ts"
import {
  buildSnapshot,
  discoverSources,
  type EffectiveAgentInput,
  type JSONDocumentSource,
  type MarkdownSource,
} from "./sources.ts"
import type { AgentProfile, EffectiveAgent, PermissionRule } from "./types.ts"

type ServerContext = Parameters<NonNullable<Parameters<typeof Plugin.define>[0]["setup"]>>[0]

type ModelCatalogEntry = {
  id: string
  providerID: string
  enabled?: boolean
  status?: string
  variants?: readonly { id: string }[]
}

export type ServerPluginDependencies = {
  loadNative?: () => Promise<LoadedNative>
}

export function createServerPlugin(dependencies: ServerPluginDependencies = {}) {
  return Plugin.define({
    id: "subagents.manager",
    async setup(ctx) {
      const configDir = resolveGlobalConfigDir({
        configDir: typeof ctx.options.configDir === "string" ? ctx.options.configDir : undefined,
      })
      const native = await (dependencies.loadNative ?? loadNativeHelper)()
      const state = {
        configDir,
        native: native.status,
        helper: native.helper,
      }

      const registration = await ctx.rpc.register(SubagentManagerRpc, {
        snapshot: async (): Promise<SnapshotOutput> => buildSnapshotFor(ctx, state),
        save: async (input: SaveInput): Promise<SaveResult> => saveProfile(ctx, state, input),
        remove: async (input: RemoveInput): Promise<SaveResult> => removeProfile(ctx, state, input),
        recheck: async (input: RecheckInput): Promise<RecheckOutput> => recheckReload(ctx, state, input),
      })

      return async () => {
        await registration.dispose()
      }
    },
  })
}

export default createServerPlugin()

type ManagerState = {
  configDir: string
  native: NativeStatus
  helper: NativeHelper | null
}

async function buildSnapshotFor(ctx: ServerContext, state: ManagerState): Promise<SnapshotOutput> {
  const sources = await discoverSources(state.configDir)
  const primaryPath = await resolvePrimaryPath(state.configDir)
  const writable = await configurationWritable(state.configDir, primaryPath, state.helper)
  const agents = (await ctx.agent.list()).data
  const effective: EffectiveAgentInput[] = agents.map((agent) => ({
    id: agent.id,
    description: agent.description ?? null,
    model: agent.model
      ? `${agent.model.providerID}/${agent.model.id}${agent.model.variant ? `#${agent.model.variant}` : ""}`
      : null,
    system: agent.system ?? null,
    mode: agent.mode,
    hidden: agent.hidden,
    permissions: agent.permissions as PermissionRule[],
  }))

  return buildSnapshot({
    configDir: state.configDir,
    primaryPath,
    documents: sources.documents,
    markdown: sources.markdown,
    effective,
    platform: process.platform,
    arch: process.arch,
    serverVersion: ctx.app.version,
    native: state.native,
    writable,
  })
}

async function resolvePrimaryPath(configDir: string): Promise<string> {
  const [jsonPath, jsoncPath] = jsonDocumentPaths(configDir)
  if (await exists(jsoncPath!)) return jsoncPath!
  if (await exists(jsonPath!)) return jsonPath!
  return defaultJSONCPath(configDir)
}

async function configurationWritable(
  configDir: string,
  primaryPath: string,
  native: NativeHelper | null,
): Promise<boolean> {
  if (await exists(primaryPath)) return isFileWritable(primaryPath)
  if (await exists(configDir)) return isDirectoryWritable(configDir, native)
  return isDirectoryWritable(path.dirname(configDir), native)
}

async function saveProfile(ctx: ServerContext, state: ManagerState, input: SaveInput): Promise<SaveResult> {
  const profile: AgentProfile = {
    id: input.id,
    description: input.description,
    model: input.model,
    system: input.system,
    permissions: input.permissions,
  }
  const prepared = await prepareEdit(ctx, state, {
    profile,
    originalId: input.originalId,
    targetPath: input.targetPath,
    baseHash: input.baseHash,
  })
  if (prepared.status !== "ready") return prepared.result

  const reloadContext = ctx as unknown as ReloadContext
  const watchHolder: { current: ReloadWatch | null } = { current: null }
  try {
    const persisted = await persistProfile(
      {
        targetPath: prepared.targetPath,
        baseHash: prepared.baseHash,
        profile,
        originalId: prepared.persistOriginalId,
        createMode: prepared.createMode,
        updateReferences:
          prepared.persistOriginalId !== null && prepared.persistOriginalId.toLowerCase() !== input.id.toLowerCase(),
      },
      {
        native: state.helper,
        onBeforeWrite: () => {
          watchHolder.current = watchReload(reloadContext)
        },
      },
    )

    if (persisted.status !== "committed") return mapPersistFailure(persisted)
    if (!persisted.changed) {
      return {
        status: "saved",
        path: persisted.path,
        hash: persisted.hash,
        backupPath: null,
        created: false,
        masked: false,
        effective: prepared.agent?.effective ?? null,
        warning: null,
      }
    }

    const verified = await verifyReload({
      context: reloadContext,
      expected: profile,
      watch: watchHolder.current ?? undefined,
    })
    if (!verified.verified) {
      return {
        status: "reload-unconfirmed",
        path: persisted.path,
        hash: persisted.hash,
        backupPath: persisted.backupPath,
        message: verified.reason ?? "The host did not confirm the configuration reload.",
      }
    }

    return {
      status: "saved",
      path: persisted.path,
      hash: persisted.hash,
      backupPath: persisted.backupPath,
      created: persisted.created,
      masked: verified.masked,
      effective: verified.effective,
      warning: verified.masked
        ? "Saved globally, but a higher-precedence project, system, or managed source supplies a different effective value."
        : null,
    }
  } finally {
    watchHolder.current?.dispose()
  }
}

async function recheckReload(ctx: ServerContext, state: ManagerState, input: RecheckInput): Promise<RecheckOutput> {
  const id = input.id
  const snapshot = await buildSnapshotFor(ctx, state)
  const agent = snapshot.agents.find((candidate) => candidate.id.toLowerCase() === id.toLowerCase())
  if (!agent) {
    return {
      status: "failed",
      path: snapshot.config.primaryPath,
      stage: "recheck",
      message: `Agent "${id}" was not found.`,
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    }
  }
  const profile: AgentProfile = {
    id: agent.id,
    description: agent.description,
    model: agent.model,
    system: agent.system,
    permissions: agent.permissions,
  }
  const verified = await verifyReload({ context: ctx as unknown as ReloadContext, expected: profile })
  if (!verified.verified) {
    return {
      status: "reload-unconfirmed",
      path: agent.target?.path ?? snapshot.config.primaryPath,
      hash: agent.target?.hash ?? "",
      backupPath: null,
      message: verified.reason ?? "The host did not confirm the configuration reload.",
    }
  }
  return {
    status: "saved",
    path: agent.target?.path ?? snapshot.config.primaryPath,
    hash: agent.target?.hash ?? "",
    backupPath: null,
    created: false,
    masked: verified.masked,
    effective: verified.effective,
    warning: verified.masked
      ? "Saved globally, but a higher-precedence source supplies a different effective value."
      : null,
  }
}

async function removeProfile(ctx: ServerContext, state: ManagerState, input: RemoveInput): Promise<SaveResult> {
  const snapshot = await buildSnapshotFor(ctx, state)
  const agent = snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.id.toLowerCase())
  if (!agent) {
    return {
      status: "failed",
      path: input.targetPath,
      stage: "validation",
      message: `Agent "${input.id}" was not found.`,
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    }
  }
  if (agent.readOnlyReason !== null) return { status: "read-only", path: input.targetPath, reason: agent.readOnlyReason }
  if (agent.target === null) {
    return {
      status: "read-only",
      path: input.targetPath,
      reason: "This agent has no writable global JSON or JSONC source.",
    }
  }
  if (agent.target.path !== input.targetPath) {
    return {
      status: "failed",
      path: input.targetPath,
      stage: "validation",
      message: "The target path changed since the edit session started.",
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    }
  }
  if (agent.target.hash !== input.baseHash) {
    return {
      status: "conflict",
      path: input.targetPath,
      expectedHash: input.baseHash,
      currentHash: agent.target.hash,
      message: "The configuration changed on disk after this edit session started.",
    }
  }
  if (!agent.multiSource && agent.kind === "builtin") {
    return {
      status: "read-only",
      path: input.targetPath,
      reason: "No global override exists to reset.",
    }
  }
  if (!(await configurationWritable(state.configDir, input.targetPath, state.helper))) {
    return { status: "read-only", path: input.targetPath, reason: "The server configuration is not writable by the server process." }
  }

  const removed: AgentProfile = {
    id: agent.id,
    description: agent.description,
    model: agent.model,
    system: agent.system,
    permissions: agent.permissions,
  }
  const watch = watchReload(ctx as unknown as ReloadContext)
  const persisted = await persistRemove(
    { targetPath: input.targetPath, baseHash: input.baseHash, id: agent.id },
    { native: state.helper },
  )
  if (persisted.status !== "committed") return mapPersistFailure(persisted)
  if (!persisted.changed) {
    return {
      status: "saved",
      path: persisted.path,
      hash: persisted.hash,
      backupPath: null,
      created: false,
      masked: false,
      effective: agent.effective,
      warning: null,
    }
  }

  const verified = await verifyRemoval({
    context: ctx as unknown as ReloadContext,
    removed,
    watch,
  })
  if (!verified.verified) {
    return {
      status: "reload-unconfirmed",
      path: persisted.path,
      hash: persisted.hash,
      backupPath: persisted.backupPath,
      message: verified.reason ?? "The host did not confirm the configuration reload.",
    }
  }
  return {
    status: "saved",
    path: persisted.path,
    hash: persisted.hash,
    backupPath: persisted.backupPath,
    created: false,
    masked: verified.masked,
    effective: verified.effective,
    warning: verified.masked
      ? "The global entry was removed, but a higher-precedence source still defines this agent."
      : null,
  }
}

type PreparedEdit =
  | {
      status: "ready"
      targetPath: string
      baseHash: string | null
      createMode: "subagent" | "primary"
      persistOriginalId: string | null
      agent: AgentState | null
    }
  | { status: "not-ready"; result: SaveResult }

async function prepareEdit(
  ctx: ServerContext,
  state: ManagerState,
  input: {
    profile: AgentProfile
    originalId: string | null
    targetPath: string
    baseHash: string | null
  },
): Promise<PreparedEdit> {
  const snapshot = await buildSnapshotFor(ctx, state)
  const original = input.originalId === null
    ? null
    : snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.originalId!.toLowerCase()) ?? null
  const existing = original ?? snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.profile.id.toLowerCase()) ?? null

  if (input.originalId !== null && original === null) {
    return validationFailure(input.targetPath, `Agent "${input.originalId}" was not found.`)
  }
  if (existing !== null) {
    if (existing.readOnlyReason !== null) {
      return { status: "not-ready", result: { status: "read-only", path: input.targetPath, reason: existing.readOnlyReason } }
    }
    if (existing.target === null) {
      return validationFailure(input.targetPath, "This agent has no writable global JSON or JSONC source.")
    }
    if (existing.target.path !== input.targetPath) {
      return validationFailure(input.targetPath, "The target path changed since the edit session started.")
    }
    if (existing.target.hash !== input.baseHash) {
      return {
        status: "not-ready",
        result: {
          status: "conflict",
          path: input.targetPath,
          expectedHash: input.baseHash,
          currentHash: existing.target.hash,
          message: "The configuration changed on disk after this edit session started.",
        },
      }
    }
  } else {
    const defaultPath = defaultJSONCPath(state.configDir)
    if (input.targetPath !== defaultPath) {
      return validationFailure(input.targetPath, "A new profile must be written to the default global JSONC document.")
    }
    const currentHash = await hashIfExists(defaultPath)
    if (currentHash !== input.baseHash) {
      return {
        status: "not-ready",
        result: {
          status: "conflict",
          path: input.targetPath,
          expectedHash: input.baseHash,
          currentHash,
          message: "The configuration changed on disk after this edit session started.",
        },
      }
    }
  }

  const existingIDs = snapshot.agents.flatMap((agent) => agent.sources.map((source) => source.id))
  const issues = validateProfile(input.profile, { originalId: input.originalId, existingIDs })
  const modelIssue = await validateModel(ctx, input.profile.model)
  if (modelIssue !== null) issues.push({ field: "model", message: modelIssue })
  if (issues.length > 0) {
    return {
      status: "not-ready",
      result: {
        status: "failed",
        path: input.targetPath,
        stage: "validation",
        message: formatIssues(issues),
        win32Error: null,
        backupPath: null,
        recoveryRequired: false,
      },
    }
  }

  if (state.helper === null) {
    return {
      status: "not-ready",
      result: { status: "read-only", path: input.targetPath, reason: state.native.error ?? "The native helper is unavailable." },
    }
  }
  if (!(await configurationWritable(state.configDir, input.targetPath, state.helper))) {
    return {
      status: "not-ready",
      result: { status: "read-only", path: input.targetPath, reason: "The server configuration is not writable by the server process." },
    }
  }
  try {
    await mkdir(state.configDir, { recursive: true })
  } catch (error) {
    return validationFailure(input.targetPath, `The global configuration directory could not be created: ${String(error)}`)
  }

  return {
    status: "ready",
    targetPath: input.targetPath,
    baseHash: input.baseHash,
    createMode: builtinMode(input.profile.id),
    persistOriginalId: existing !== null && existing.sources.length > 0 ? existing.id : null,
    agent: existing,
  }
}

function validationFailure(targetPath: string, message: string): PreparedEdit {
  return {
    status: "not-ready",
    result: {
      status: "failed",
      path: targetPath,
      stage: "validation",
      message,
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    },
  }
}

function formatIssues(issues: readonly ValidationIssue[]): string {
  return issues.map((issue) => issue.message).join(" ")
}

async function validateModel(ctx: ServerContext, model: string | null): Promise<string | null> {
  if (model === null) return null
  const parsed = parseModelRef(model)
  if (!parsed.ok) return parsed.message
  const models = (await ctx.model.list()).data as unknown as ModelCatalogEntry[]
  const found = models.find(
    (candidate) => candidate.providerID === parsed.providerID && (candidate.id === parsed.modelID || (candidate as { modelID?: string }).modelID === parsed.modelID),
  )
  if (!found) return `Model "${parsed.providerID}/${parsed.modelID}" is not available.`
  if (found.enabled === false || found.status === "deprecated") return `Model "${parsed.providerID}/${parsed.modelID}" is not available.`
  if (parsed.variant !== undefined) {
    const variants = found.variants ?? []
    if (!variants.some((variant) => variant.id === parsed.variant)) {
      return `Model variant "${parsed.variant}" is not available for "${parsed.providerID}/${parsed.modelID}".`
    }
  }
  return null
}

function mapPersistFailure(result: Exclude<Awaited<ReturnType<typeof persistProfile>>, { status: "committed" }>): SaveResult {
  if (result.status === "conflict") {
    return {
      status: "conflict",
      path: result.path,
      expectedHash: result.expectedHash,
      currentHash: result.currentHash,
      message: result.message,
    }
  }
  if (result.status === "read-only") {
    return { status: "read-only", path: result.path, reason: result.reason }
  }
  return {
    status: "failed",
    path: result.path,
    stage: result.stage,
    message: result.message,
    win32Error: result.win32Error,
    backupPath: result.backupPath,
    recoveryRequired: result.recoveryRequired,
  }
}

async function hashIfExists(targetPath: string): Promise<string | null> {
  try {
    return await sha256File(targetPath)
  } catch {
    return null
  }
}

export type { EffectiveAgent, JSONDocumentSource, MarkdownSource }
