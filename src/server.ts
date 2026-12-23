import { Plugin } from "@opencode/plugin"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { pruneBackups } from "./backups.ts"
import {
  DUPLICATE_AGENT_ID_MESSAGE,
  existingAgentIDs,
  formatModelRef,
  ownedAgentID,
  parseModelRef,
  validateProfile,
  type ValidationIssue,
} from "./identity.ts"
import { FileReadError, readFileWithRetry, type FileReadOptions } from "./file-read.ts"
import { sha256Bytes } from "./hash.ts"
import { loadNativeHelper, type LoadedNative, type NativeHelper } from "./native.ts"
import {
  defaultJSONCPath,
  exists,
  isDirectoryWritable,
  isFileWritable,
  jsonDocumentPaths,
  resolveGlobalConfigDir,
} from "./paths.ts"
import { persistProfile, persistRemove, type PersistOptions, type PersistResult } from "./persist.ts"
import {
  verifyReload,
  verifyRemoval,
  watchReload,
  type PreWriteState,
  type ReloadContext,
  type ReloadWaitOptions,
  type ReloadWatch,
  type VerifyReloadResult,
  type VerifyRemovalKind,
} from "./reload.ts"
import {
  SubagentManagerRpc,
  RecheckInputSchema,
  type AgentState,
  type NativeStatus,
  type RecheckDescriptor,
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
  NO_GLOBAL_SOURCE_REASON,
  ownedEntryFromRecord,
  type DiscoveredSources,
  type EffectiveAgentInput,
  type JSONDocumentSource,
} from "./sources.ts"
import type { AgentProfile, EffectiveAgent, OwnedAgentEntry, PermissionRule } from "./types.ts"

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
  reloadTiming?: ReloadWaitOptions
  fileReadOptions?: FileReadOptions
  keepBackups?: number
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
        reloadTiming: dependencies.reloadTiming ?? {},
        fileReadOptions: dependencies.fileReadOptions ?? {},
        keepBackups: dependencies.keepBackups ?? 3,
        pendingRechecks: new Map<string, RecheckDescriptor>(),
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
  reloadTiming: ReloadWaitOptions
  fileReadOptions: FileReadOptions
  keepBackups: number
  pendingRechecks: Map<string, RecheckDescriptor>
}

async function buildSnapshotFor(ctx: ServerContext, state: ManagerState): Promise<SnapshotOutput> {
  return (await buildSnapshotWithSourcesFor(ctx, state)).snapshot
}

async function buildSnapshotWithSourcesFor(
  ctx: ServerContext,
  state: ManagerState,
): Promise<{ snapshot: SnapshotOutput; sources: DiscoveredSources }> {
  const sources = await discoverSources(state.configDir)
  const primaryPath = await resolvePrimaryPath(state.configDir)
  const defaultPath = defaultJSONCPath(state.configDir)
  const targetPaths = new Set<string>([defaultPath, primaryPath, ...sources.documents.map((document) => document.path)])
  const writableByPath = new Map<string, boolean>()
  for (const targetPath of targetPaths) {
    writableByPath.set(targetPath, await configurationWritable(targetPath, state.helper))
  }
  const writable = writableByPath.get(defaultPath) ?? false
  const agents = (await ctx.agent.list()).data
  const effective: EffectiveAgentInput[] = agents.map((agent) => ({
    id: agent.id,
    description: agent.description ?? null,
    model: agent.model ? formatModelRef({ providerID: agent.model.providerID, modelID: agent.model.id, variant: agent.model.variant }) : null,
    system: agent.system ?? null,
    mode: agent.mode,
    hidden: agent.hidden,
    permissions: agent.permissions as PermissionRule[],
  }))

  return {
    sources,
    snapshot: buildSnapshot({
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
      targetWritable: (targetPath) => writableByPath.get(targetPath) ?? false,
    }),
  }
}

function preWriteOwnedEntry(documents: readonly JSONDocumentSource[], id: string): OwnedAgentEntry | null {
  let entry: Record<string, unknown> | null = null
  for (const document of documents) {
    const found = document.agents.get(id.toLowerCase())
    if (found) entry = found.entry
  }
  return entry === null ? null : ownedEntryFromRecord(entry)
}

async function resolvePrimaryPath(configDir: string): Promise<string> {
  const [jsonPath, jsoncPath] = jsonDocumentPaths(configDir)
  if (await exists(jsoncPath!)) return jsoncPath!
  if (await exists(jsonPath!)) return jsonPath!
  return defaultJSONCPath(configDir)
}

async function configurationWritable(targetPath: string, native: NativeHelper | null): Promise<boolean> {
  if (await exists(targetPath)) return isFileWritable(targetPath)
  const directory = path.dirname(targetPath)
  if (await exists(directory)) return isDirectoryWritable(directory, native)
  return isDirectoryWritable(path.dirname(directory), native)
}

async function saveProfile(ctx: ServerContext, state: ManagerState, input: SaveInput): Promise<SaveResult> {
  const profile: AgentProfile = {
    id: input.id,
    description: input.description,
    model: input.model,
    system: input.system,
    permissions: input.permissions,
  }
  let prepared: PreparedEdit
  try {
    prepared = await prepareEdit(ctx, state, {
      profile,
      originalId: input.originalId,
      targetPath: input.targetPath,
      baseHash: input.baseHash,
    })
  } catch (error) {
    if (error instanceof FileReadError) return readFailure(input.targetPath, error.message)
    throw error
  }
  if (prepared.status !== "ready") return prepared.result

  const reloadContext = ctx as unknown as ReloadContext
  const ownsSystem = (prepared.before.owned?.system ?? null) !== null || profile.system !== ""
  const saved: OwnedAgentEntry = {
    description: profile.description,
    model: profile.model,
    system: ownsSystem ? profile.system : null,
    permissions: profile.permissions,
  }
  return runPersistTransaction(state, reloadContext, {
    kind: "save",
    agentId: profile.id,
    unchangedEffective: prepared.agent?.effective ?? null,
    persist: (options) =>
      persistProfile(
        {
          targetPath: prepared.targetPath,
          baseHash: prepared.baseHash,
          profile,
          originalId: prepared.persistOriginalId,
          updateReferences:
            prepared.persistOriginalId !== null && prepared.persistOriginalId.toLowerCase() !== input.id.toLowerCase(),
        },
        options,
      ),
    verify: ({ context, watch }) =>
      verifyReload({
        context,
        id: profile.id,
        saved,
        before: prepared.verificationBefore,
        identityChanged: prepared.identityChanged,
        watch,
        ...state.reloadTiming,
      }),
    recheck: (persisted) => ({
      kind: "save",
      agentId: profile.id,
      saved,
      before: prepared.verificationBefore,
      ...(prepared.identityChanged ? { identityChanged: true } : {}),
      path: persisted.path,
      hash: persisted.hash,
      backupPath: persisted.backupPath,
      removed: false,
    }),
  })
}

type TransactionContext = {
  context: ReloadContext
  watch: ReloadWatch | undefined
}

type CommittedPersist = Extract<PersistResult, { status: "committed" }>

type PersistTransaction = {
  kind: RecheckDescriptor["kind"]
  agentId: string
  unchangedEffective: EffectiveAgent | null
  persist(options: Pick<PersistOptions, "native" | "onBeforeWrite">): Promise<PersistResult>
  verify(input: TransactionContext): Promise<VerifyReloadResult>
  recheck(persisted: CommittedPersist): RecheckDescriptor
}

async function runPersistTransaction(
  state: ManagerState,
  reloadContext: ReloadContext,
  transaction: PersistTransaction,
): Promise<SaveResult> {
  const watchHolder: { current: ReloadWatch | null } = { current: null }
  try {
    const persisted = await transaction.persist({
      native: state.helper,
      onBeforeWrite: () => {
        watchHolder.current = watchReload(reloadContext)
      },
    })
    if (persisted.status !== "committed") return mapPersistFailure(persisted)
    if (!persisted.changed) {
      return {
        status: "saved",
        path: persisted.path,
        hash: persisted.hash,
        backupPath: null,
        created: false,
        masked: false,
        effective: transaction.unchangedEffective,
        warning: null,
      }
    }
    const verified = await transaction.verify({ context: reloadContext, watch: watchHolder.current ?? undefined })
    if (!verified.verified) {
      const recheck = transaction.recheck(persisted)
      state.pendingRechecks.set(transaction.agentId.toLowerCase(), recheck)
      return {
        status: "reload-unconfirmed",
        path: persisted.path,
        hash: persisted.hash,
        backupPath: persisted.backupPath,
        message: verified.reason ?? "The host did not confirm the configuration reload.",
        recheck,
      }
    }
    state.pendingRechecks.delete(transaction.agentId.toLowerCase())
    await pruneConfirmedBackups(state, persisted.path, persisted.backupPath)
    return {
      status: "saved",
      path: persisted.path,
      hash: persisted.hash,
      backupPath: persisted.backupPath,
      created: persisted.created,
      masked: verified.masked,
      effective: verified.effective,
      warning: verified.masked ? maskedWarning(transaction.kind) : null,
    }
  } finally {
    watchHolder.current?.dispose()
  }
}

async function pruneConfirmedBackups(state: ManagerState, targetPath: string, backupPath: string | null): Promise<void> {
  if (backupPath === null) return
  await pruneBackups(targetPath, state.keepBackups, backupPath)
}

function maskedWarning(kind: RecheckDescriptor["kind"]): string {
  return kind === "save"
    ? "Saved globally, but a higher-precedence project, system, or managed source supplies a different effective value."
    : "The global entry was removed, but a higher-precedence source still defines this agent."
}

function recheckFailure(path: string, message: string, backupPath: string | null = null): RecheckOutput {
  return {
    status: "failed",
    path,
    stage: "recheck",
    message,
    win32Error: null,
    backupPath,
    recoveryRequired: false,
  }
}

async function recheckReload(ctx: ServerContext, state: ManagerState, input: RecheckInput): Promise<RecheckOutput> {
  const parsed = RecheckInputSchema.safeParse(input)
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`)
      .join("; ")
    return recheckFailure("", `Invalid recheck input: ${detail}`)
  }
  const descriptor = state.pendingRechecks.get(parsed.data.agentId.toLowerCase())
  if (descriptor === undefined) {
    return recheckFailure("", `No unconfirmed operation is recorded for agent "${parsed.data.agentId}".`)
  }
  const reloadContext = ctx as unknown as ReloadContext
  let watch: ReloadWatch | null = null
  try {
    watch = watchReload(reloadContext)
    const verified =
      descriptor.kind === "save"
        ? await verifyReload({
            context: reloadContext,
            id: descriptor.agentId,
            saved: descriptor.saved,
            before: descriptor.before,
            identityChanged: descriptor.identityChanged,
            watch,
            ...state.reloadTiming,
          })
        : await verifyRemoval({
            context: reloadContext,
            id: descriptor.agentId,
            before: descriptor.before.effective,
            kind: descriptor.kind,
            watch,
            ...state.reloadTiming,
          })
    if (!verified.verified) {
      return {
        status: "reload-unconfirmed",
        path: descriptor.path,
        hash: descriptor.hash,
        backupPath: descriptor.backupPath,
        message: verified.reason ?? "The host did not confirm the configuration reload.",
        recheck: descriptor,
      }
    }
    state.pendingRechecks.delete(descriptor.agentId.toLowerCase())
    await pruneConfirmedBackups(state, descriptor.path, descriptor.backupPath)
    return {
      status: "saved",
      path: descriptor.path,
      hash: descriptor.hash,
      backupPath: descriptor.backupPath,
      created: false,
      masked: verified.masked,
      effective: verified.effective,
      warning: verified.masked ? maskedWarning(descriptor.kind) : null,
    }
  } catch (error) {
    return recheckFailure(descriptor.path, error instanceof Error ? error.message : String(error), descriptor.backupPath)
  } finally {
    watch?.dispose()
  }
}

async function removeProfile(ctx: ServerContext, state: ManagerState, input: RemoveInput): Promise<SaveResult> {
  let snapshot: SnapshotOutput
  let sources: DiscoveredSources
  try {
    const current = await buildSnapshotWithSourcesFor(ctx, state)
    snapshot = current.snapshot
    sources = current.sources
  } catch (error) {
    if (error instanceof FileReadError) return readFailure(input.targetPath, error.message)
    throw error
  }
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
  if (agent.sources.length === 0) {
    return {
      status: "read-only",
      path: input.targetPath,
      reason: agent.builtIn ? "No global override exists to reset." : NO_GLOBAL_SOURCE_REASON,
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
  if (!(await configurationWritable(input.targetPath, state.helper))) {
    return { status: "read-only", path: input.targetPath, reason: "The server configuration is not writable by the server process." }
  }

  const beforeOwned = preWriteOwnedEntry(sources.documents, agent.id)
  const removalKind: VerifyRemovalKind = agent.builtIn && agent.sources.length > 0 ? "reset" : "remove"
  const reloadContext = ctx as unknown as ReloadContext
  return runPersistTransaction(state, reloadContext, {
    kind: removalKind,
    agentId: agent.id,
    unchangedEffective: agent.effective,
    persist: (options) => persistRemove({ targetPath: input.targetPath, baseHash: input.baseHash, id: agent.id }, options),
    verify: ({ context, watch }) =>
      verifyRemoval({
        context,
        id: agent.id,
        before: agent.effective,
        kind: removalKind,
        watch,
        ...state.reloadTiming,
      }),
    recheck: (persisted) => ({
      kind: removalKind,
      agentId: agent.id,
      saved: null,
      before: { effective: agent.effective, owned: beforeOwned },
      path: persisted.path,
      hash: persisted.hash,
      backupPath: persisted.backupPath,
      removed: true,
    }),
  })
}

type PreparedEdit =
  | {
      status: "ready"
      targetPath: string
      baseHash: string | null
      persistOriginalId: string | null
      agent: AgentState | null
      before: PreWriteState
      verificationBefore: PreWriteState
      identityChanged: boolean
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
  const { snapshot, sources } = await buildSnapshotWithSourcesFor(ctx, state)
  const original = input.originalId === null
    ? null
    : snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.originalId!.toLowerCase()) ?? null
  const existing = original ?? snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.profile.id.toLowerCase()) ?? null
  const storedOriginalId = input.originalId === null ? null : ownedAgentID(original)

  if (input.originalId !== null && original === null) {
    return validationFailure(input.targetPath, `Agent "${input.originalId}" was not found.`)
  }
  if (existing !== null) {
    if (input.originalId === null && existing.sources.length === 0 && !existing.builtIn) {
      return validationFailure(input.targetPath, DUPLICATE_AGENT_ID_MESSAGE)
    }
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
    const currentHash = await hashIfExists(defaultPath, state.fileReadOptions)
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

  const existingIDs = existingAgentIDs(snapshot.agents)
  const issues = validateProfile(input.profile, { originalId: storedOriginalId ?? input.originalId, existingIDs })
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
  if (!(await configurationWritable(input.targetPath, state.helper))) {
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

  const originalId = ownedAgentID(existing)
  const identityChanged =
    existing !== null && existing.id.toLowerCase() !== input.profile.id.toLowerCase()
  const before: PreWriteState = {
    effective: existing?.effective ?? null,
    owned: originalId === null ? null : preWriteOwnedEntry(sources.documents, originalId),
  }
  // A rename moves ownership to the new Agent ID. Its inherited fields belong
  // to that ID's pre-write baseline, not to the old ID's effective agent.
  const targetBaseline = identityChanged
    ? snapshot.agents.find((candidate) => candidate.id.toLowerCase() === input.profile.id.toLowerCase())?.effective ?? null
    : null
  const verificationBefore: PreWriteState = identityChanged
    ? { effective: targetBaseline, owned: before.owned }
    : before
  return {
    status: "ready",
    targetPath: input.targetPath,
    baseHash: input.baseHash,
    persistOriginalId: originalId,
    agent: existing,
    before,
    verificationBefore,
    identityChanged,
  }
}

function validationFailure(targetPath: string, message: string): PreparedEdit {
  return {
    status: "not-ready",
    result: readFailure(targetPath, message, "validation"),
  }
}

function readFailure(path: string, message: string, stage = "read"): SaveResult {
  return {
    status: "failed",
    path,
    stage,
    message,
    win32Error: null,
    backupPath: null,
    recoveryRequired: false,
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
  const baseModel = formatModelRef({ providerID: parsed.providerID, modelID: parsed.modelID })
  const found = models.find(
    (candidate) => candidate.providerID === parsed.providerID && (candidate.id === parsed.modelID || (candidate as { modelID?: string }).modelID === parsed.modelID),
  )
  if (!found) return `Model "${baseModel}" is not available.`
  if (found.enabled === false || found.status === "deprecated") return `Model "${baseModel}" is not available.`
  if (parsed.variant !== undefined) {
    const variants = found.variants ?? []
    if (!variants.some((variant) => variant.id === parsed.variant)) {
      return `Model variant "${parsed.variant}" is not available for "${baseModel}".`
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

async function hashIfExists(targetPath: string, options: FileReadOptions): Promise<string | null> {
  const result = await readFileWithRetry(targetPath, options)
  if (!result.ok) {
    if (result.notFound) return null
    throw new FileReadError(result.message)
  }
  return sha256Bytes(result.bytes)
}
