import { copyFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { parseModelRef } from "../../src/identity.ts"
import { isPlainObject, normalizePermissionRules, parseJsoncStrict } from "../../src/jsonc.ts"
import { formatFileIdentity, type FileReadOptions } from "../../src/file-read.ts"
import type { LoadedNative, NativeHelper } from "../../src/native.ts"
import type { ReloadWaitOptions } from "../../src/reload.ts"
import type {
  NativeStatus,
  RecheckInput,
  RemoveInput,
  SaveInput,
  SaveResult,
  SnapshotOutput,
} from "../../src/rpc.ts"
import { createServerPlugin } from "../../src/server.ts"
import { discoverSources } from "../../src/sources.ts"
import type { PermissionRule } from "../../src/types.ts"

export type FakeAgent = {
  id: string
  description?: string | null
  model?: { providerID: string; id: string; variant?: string } | null
  system?: string | null
  mode?: "subagent" | "primary" | "all"
  hidden?: boolean
  permissions?: PermissionRule[]
}

export type FakeModel = {
  id: string
  providerID: string
  enabled?: boolean
  status?: string
  variants?: readonly { id: string }[]
}

export type ServerHandlers = {
  snapshot(input: Record<string, never>): Promise<SnapshotOutput>
  save(input: SaveInput): Promise<SaveResult>
  remove(input: RemoveInput): Promise<SaveResult>
  recheck(input: RecheckInput): Promise<SaveResult>
}

export type FakeHost = {
  readonly agents: Map<string, FakeAgent>
  models: FakeModel[]
  version: string
  emitReloadEvent: boolean
  onReload: ((host: FakeHost) => void | Promise<void>) | null
  reloadCalls: number
  eventSubscriptions: number
  setAgent(agent: FakeAgent): void
  removeAgent(id: string): void
  setModels(models: FakeModel[]): void
  triggerEvent(type?: string): void
  activeEventSubscriptions(): number
}

export type FakeNativeOptions = {
  script?: number[]
  writeError?: number | ((pathname: string) => number | undefined)
  onWrite?: (target: string) => void
  daclMatches?: boolean
  daclError?: number
  backupContent?: string
  skipBackup?: boolean
  onReplace?: (target: string) => void
}

export type FakeNativeHelper = NativeHelper & {
  attempts: number
  writeAttempts: number
  lastTemporary: string | null
}

export function createFakeNativeHelper(options: FakeNativeOptions = {}): FakeNativeHelper {
  const script = [...(options.script ?? [])]
  const fake: FakeNativeHelper = {
    attempts: 0,
    writeAttempts: 0,
    lastTemporary: null,
    writeTemporary(pathname, data) {
      fake.writeAttempts++
      fake.lastTemporary = pathname
      options.onWrite?.(pathname)
      const writeError = typeof options.writeError === "function" ? options.writeError(pathname) : options.writeError
      if (writeError !== undefined) return { ok: false, win32Error: writeError }
      try {
        writeFileSync(pathname, data, { flag: "wx" })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EEXIST") return { ok: false, win32Error: 80 }
        if (code === "ENOENT") return { ok: false, win32Error: 3 }
        if (code === "EACCES" || code === "EPERM") return { ok: false, win32Error: 5 }
        throw error
      }
      const info = statSync(pathname, { bigint: true })
      return { ok: true, win32Error: 0, identity: formatFileIdentity(info.dev, info.ino) }
    },
    replaceFile(target, temporary, backup) {
      fake.attempts++
      options.onReplace?.(target)
      const code = script.shift()
      if (code !== undefined) return { ok: false, win32Error: code }
      if (!options.skipBackup) {
        if (options.backupContent !== undefined) writeFileSync(backup, options.backupContent)
        else copyFileSync(target, backup)
      }
      copyFileSync(temporary, target)
      rmSync(temporary, { force: true })
      return { ok: true, win32Error: 0 }
    },
    sameDacl() {
      if (options.daclError !== undefined) return { ok: false, matches: false, win32Error: options.daclError }
      return { ok: true, matches: options.daclMatches ?? true, win32Error: 0 }
    },
  }
  return fake
}

export type ServerFixtureOptions = {
  files?: Record<string, string>
  agents?: FakeAgent[]
  models?: FakeModel[]
  version?: string
  nativeHelper?: NativeHelper | null
  nativeStatus?: NativeStatus
  emitReloadEvent?: boolean
  onReload?: (host: FakeHost) => void | Promise<void>
  reloadTiming?: ReloadWaitOptions
  fileReadOptions?: FileReadOptions
  keepBackups?: number
}

export type ServerFixture = {
  configDir: string
  jsonPath: string
  jsoncPath: string
  defaultPath: string
  host: FakeHost
  native: NativeHelper | null
  handlers: ServerHandlers
  cleanup(): Promise<void>
}

function normalizeAgent(agent: FakeAgent): FakeAgent {
  return {
    id: agent.id,
    description: agent.description ?? null,
    model: agent.model ?? null,
    system: agent.system ?? null,
    mode: agent.mode ?? "subagent",
    hidden: agent.hidden ?? false,
    permissions: [...(agent.permissions ?? [])],
  }
}

function cloneAgent(agent: FakeAgent): FakeAgent {
  return {
    ...agent,
    model: agent.model ? { ...agent.model } : null,
    permissions: [...(agent.permissions ?? [])],
  }
}

function modelFromEntry(value: unknown): { providerID: string; id: string; variant?: string } | null {
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = parseModelRef(value)
    if (!parsed.ok) return null
    return parsed.variant
      ? { providerID: parsed.providerID, id: parsed.modelID, variant: parsed.variant }
      : { providerID: parsed.providerID, id: parsed.modelID }
  }
  if (isPlainObject(value) && typeof value.providerID === "string" && typeof value.model === "string") {
    return typeof value.variant === "string" && value.variant !== ""
      ? { providerID: value.providerID, id: value.model, variant: value.variant }
      : { providerID: value.providerID, id: value.model }
  }
  return null
}

function applyConfigEntry(base: FakeAgent | undefined, id: string, entry: Record<string, unknown>): FakeAgent {
  const permissions = normalizePermissionRules(entry.permissions)
  return {
    id,
    description: typeof entry.description === "string" ? entry.description : (base?.description ?? null),
    model: Object.hasOwn(entry, "model") ? modelFromEntry(entry.model) : (base?.model ?? null),
    system: typeof entry.system === "string" ? entry.system : (base?.system ?? null),
    mode:
      entry.mode === "primary" || entry.mode === "subagent" || entry.mode === "all"
        ? entry.mode
        : (base?.mode ?? "subagent"),
    hidden: base?.hidden ?? false,
    permissions: Array.isArray(entry.permissions) ? permissions : [...(base?.permissions ?? [])],
  }
}

export async function createServerFixture(options: ServerFixtureOptions = {}): Promise<ServerFixture> {
  const configDir = await mkdtemp(path.join(tmpdir(), "subagents-server-"))
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    const full = path.join(configDir, relative)
    await mkdir(path.dirname(full), { recursive: true })
    await writeFile(full, content, "utf8")
  }
  const jsonPath = path.join(configDir, "opencode.json")
  const jsoncPath = path.join(configDir, "opencode.jsonc")
  const defaultPath = jsoncPath

  const baseline = new Map<string, FakeAgent>()
  for (const agent of options.agents ?? []) baseline.set(agent.id.toLowerCase(), normalizeAgent(agent))

  const readConfigEntries = async (): Promise<Map<string, { id: string; entry: Record<string, unknown> }>> => {
    const sources = await discoverSources(configDir)
    const merged = new Map<string, { id: string; entry: Record<string, unknown> }>()
    for (const document of sources.documents) {
      for (const [id, found] of document.agents) {
        const previous = merged.get(id)?.entry ?? {}
        merged.set(id, { id: found.key, entry: { ...previous, ...found.entry } })
      }
    }
    return merged
  }

  let current = new Map<string, FakeAgent>()
  const rebuild = async (): Promise<void> => {
    const next = new Map<string, FakeAgent>()
    for (const [id, agent] of baseline) next.set(id, cloneAgent(agent))
    for (const [id, { id: key, entry }] of await readConfigEntries()) {
      next.set(id, applyConfigEntry(next.get(id), key, entry))
    }
    current = next
  }
  await rebuild()

  const subscriptions = new Set<{
    types: readonly string[] | undefined
    push(type: string): void
    close(): void
  }>()
  let eventSubscriptions = 0
  let serverHandlers: ServerHandlers | null = null
  let disposed = false
  const host: FakeHost = {
    get agents() {
      return current
    },
    models: options.models ?? [],
    version: options.version ?? "2.4.1",
    emitReloadEvent: options.emitReloadEvent ?? false,
    onReload: options.onReload ?? null,
    reloadCalls: 0,
    get eventSubscriptions() {
      return eventSubscriptions
    },
    setAgent(agent: FakeAgent) {
      current.set(agent.id.toLowerCase(), normalizeAgent(agent))
    },
    removeAgent(id: string) {
      current.delete(id.toLowerCase())
    },
    setModels(models: FakeModel[]) {
      host.models = models
    },
    triggerEvent(type = "config.updated") {
      for (const subscription of [...subscriptions]) {
        if (subscription.types && !subscription.types.includes(type)) continue
        subscription.push(type)
      }
    },
    activeEventSubscriptions() {
      return subscriptions.size
    },
  }

  const context = {
    app: { name: "test", version: host.version, channel: "test" },
    options: { configDir },
    agent: {
      async list() {
        return { data: [...current.values()].map(cloneAgent) }
      },
      async get({ agentID }: { agentID: string }) {
        const agent = current.get(agentID.toLowerCase())
        if (!agent) throw Object.assign(new Error(`Agent "${agentID}" not found`), { _tag: "AgentNotFoundError" })
        return { data: cloneAgent(agent) }
      },
      async reload() {
        host.reloadCalls++
        if (host.onReload) await host.onReload(host)
        else await rebuild()
        if (host.emitReloadEvent) host.triggerEvent("config.updated")
      },
    },
    model: {
      async list() {
        return { data: host.models }
      },
    },
    event: {
      subscribe(subscribeOptions: { types?: readonly string[]; signal?: AbortSignal }) {
        eventSubscriptions++
        const queue: string[] = []
        let waiter: ((result: IteratorResult<{ type: string }>) => void) | null = null
        let closed = false
        const close = () => {
          if (closed) return
          closed = true
          subscriptions.delete(subscription)
          const pending = waiter
          waiter = null
          pending?.({ done: true, value: undefined })
        }
        const subscription = {
          types: subscribeOptions.types,
          push(type: string) {
            if (closed) return
            if (waiter) {
              const pending = waiter
              waiter = null
              pending({ done: false, value: { type } })
            } else {
              queue.push(type)
            }
          },
          close,
        }
        subscriptions.add(subscription)
        if (subscribeOptions.signal?.aborted) close()
        else subscribeOptions.signal?.addEventListener("abort", close, { once: true })
        return {
          [Symbol.asyncIterator]() {
            return {
              next() {
                if (queue.length > 0) return Promise.resolve({ done: false as const, value: { type: queue.shift()! } })
                if (closed) return Promise.resolve({ done: true as const, value: undefined })
                return new Promise<IteratorResult<{ type: string }>>((resolve) => {
                  waiter = resolve
                })
              },
            }
          },
        }
      },
    },
    rpc: {
      async register(_definition: unknown, handlers: ServerHandlers) {
        serverHandlers = handlers
        return {
          async dispose() {
            disposed = true
          },
        }
      },
    },
  }

  const nativeHelper = options.nativeHelper === undefined ? createFakeNativeHelper() : options.nativeHelper
  const nativeStatus: NativeStatus =
    options.nativeStatus ??
    (nativeHelper
      ? { available: true, error: null, sha256: "test-sha256" }
      : { available: false, error: "The native ReplaceFileW helper is unavailable.", sha256: null })
  const loadedNative: LoadedNative = { status: nativeStatus, helper: nativeHelper }
  const plugin = createServerPlugin({
    loadNative: async () => loadedNative,
    reloadTiming: options.reloadTiming,
    fileReadOptions: options.fileReadOptions,
    keepBackups: options.keepBackups,
  })
  const cleanupPlugin = await plugin.setup(context as never)
  if (serverHandlers === null) throw new Error("The server plugin did not register its RPC handlers.")

  return {
    configDir,
    jsonPath,
    jsoncPath,
    defaultPath,
    host,
    native: nativeHelper,
    handlers: serverHandlers,
    async cleanup() {
      if (!disposed) await cleanupPlugin?.()
      await rm(configDir, { recursive: true, force: true })
    },
  }
}

export function readConfigObject(pathname: string): Record<string, unknown> {
  return parseJsoncStrict(readFileSync(pathname, "utf8")) as Record<string, unknown>
}
