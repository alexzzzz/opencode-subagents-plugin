import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { FileReadError, readFileWithRetry } from "./file-read.ts"
import { sha256Bytes } from "./hash.ts"
import {
  formatModelRef,
  isBuiltinAgentID,
  isHiddenBuiltinAgentID,
  VISIBLE_BUILTIN_IDS,
} from "./identity.ts"
import { isPlainObject, parseJsonc } from "./jsonc.ts"
import { defaultJSONCPath, exists, jsonDocumentPaths } from "./paths.ts"
import type {
  AgentKind,
  AgentState,
  NativeStatus,
  SnapshotOutput,
  SourceRef,
} from "./rpc.ts"
import type { AgentProfile, OwnedAgentEntry, PermissionEffect, PermissionRule } from "./types.ts"

export type JSONDocumentSource = {
  type: "json"
  path: string
  format: "json" | "jsonc"
  text: string
  hash: string
  document: unknown
  parseError: string | null
  agents: Map<string, { key: string; entry: Record<string, unknown> }>
}

export type MarkdownSource = {
  type: "markdown"
  path: string
  id: string
  text: string
  frontmatter: Record<string, string>
  body: string
  v1: boolean
}

export type DiscoveredSources = {
  documents: JSONDocumentSource[]
  markdown: MarkdownSource[]
}

export type EffectiveAgentInput = {
  id: string
  description?: string | null
  model?: string | null
  system?: string | null
  mode: "subagent" | "primary" | "all"
  hidden: boolean
  permissions: readonly PermissionRule[]
}

export type BuildSnapshotInput = {
  configDir: string
  primaryPath: string
  documents: JSONDocumentSource[]
  markdown: MarkdownSource[]
  effective: readonly EffectiveAgentInput[]
  platform: string
  arch: string
  serverVersion: string
  native: NativeStatus
  writable: boolean
  /** Per-target writability probe; defaults to `writable` for every target. */
  targetWritable?: (targetPath: string) => boolean
}

const V1_AGENT_KEYS = ["prompt", "disable", "permission", "tools", "temperature", "top_p", "maxSteps", "variant"]
const WRITABILITY_REASON = "The server configuration is not writable by the server process."
export const NO_GLOBAL_SOURCE_REASON =
  "This agent has no global JSON or JSONC source; it is defined only by project or system sources."

export async function discoverSources(configDir: string): Promise<DiscoveredSources> {
  const documents: JSONDocumentSource[] = []
  for (const documentPath of jsonDocumentPaths(configDir)) {
    if (!(await exists(documentPath))) continue
    const read = await readFileWithRetry(documentPath)
    if (!read.ok) throw new FileReadError(read.message)
    const text = read.bytes.toString("utf8")
    const parsed = parseJsonc(text)
    const parseError = parsed.errors.length > 0 ? `JSONC parse error at offset ${parsed.errors[0]!.offset}` : null
    const agents = new Map<string, { key: string; entry: Record<string, unknown> }>()
    if (parseError === null && isPlainObject(parsed.value) && isPlainObject(parsed.value.agents)) {
      for (const [key, entry] of Object.entries(parsed.value.agents)) {
        if (isPlainObject(entry)) agents.set(key.toLowerCase(), { key, entry })
      }
    }
    documents.push({
      type: "json",
      path: documentPath,
      format: path.extname(documentPath) === ".jsonc" ? "jsonc" : "json",
      text,
      hash: sha256Bytes(Buffer.from(text, "utf8")),
      document: parsed.value,
      parseError,
      agents,
    })
  }

  const markdown: MarkdownSource[] = []
  const agentsDir = path.join(configDir, "agents")
  const files = await listMarkdownFiles(agentsDir)
  files.sort((left, right) => left.localeCompare(right))
  for (const file of files) {
    const text = await readFile(file, "utf8")
    const parsed = parseMarkdownAgent(text)
    const relative = path.relative(agentsDir, file).split(path.sep).join("/").replace(/\.md$/i, "")
    markdown.push({
      type: "markdown",
      path: file,
      id: relative,
      text,
      frontmatter: parsed.frontmatter,
      body: parsed.body,
      v1: isV1Markdown(parsed.frontmatter),
    })
  }

  return { documents, markdown }
}

async function listMarkdownFiles(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    const files: string[] = []
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) files.push(...(await listMarkdownFiles(full)))
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) files.push(full)
    }
    return files
  } catch {
    return []
  }
}

export function parseMarkdownAgent(text: string): { frontmatter: Record<string, string>; body: string } {
  const normalized = text.replace(/^\uFEFF/, "")
  if (!normalized.startsWith("---")) return { frontmatter: {}, body: normalized }
  const lines = normalized.split(/\r?\n/)
  if (lines[0]!.trim() !== "---") return { frontmatter: {}, body: normalized }
  let end = -1
  for (let index = 1; index < lines.length; index++) {
    if (lines[index]!.trim() === "---") {
      end = index
      break
    }
  }
  if (end === -1) return { frontmatter: {}, body: normalized }
  const frontmatter: Record<string, string> = {}
  for (const line of lines.slice(1, end)) {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/)
    if (!match) continue
    frontmatter[match[1]!] = unquote(match[2]!.trim())
  }
  return { frontmatter, body: lines.slice(end + 1).join("\n") }
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1)
  }
  return value
}

function isV1Markdown(frontmatter: Record<string, string>): boolean {
  return V1_AGENT_KEYS.some((key) => Object.hasOwn(frontmatter, key))
}

export function isV1AgentEntry(entry: Record<string, unknown>): boolean {
  return V1_AGENT_KEYS.some((key) => Object.hasOwn(entry, key))
}

export function normalizePermissionRules(value: unknown): PermissionRule[] {
  if (!Array.isArray(value)) return []
  const rules: PermissionRule[] = []
  for (const item of value) {
    if (!isPlainObject(item)) continue
    if (typeof item.action !== "string" || typeof item.resource !== "string") continue
    if (item.effect !== "allow" && item.effect !== "ask" && item.effect !== "deny") continue
    rules.push({ action: item.action, resource: item.resource, effect: item.effect as PermissionEffect })
  }
  return rules
}

function normalizeModelValue(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value
  if (isPlainObject(value) && typeof value.providerID === "string" && typeof value.model === "string") {
    const variant = typeof value.variant === "string" && value.variant !== "" ? value.variant : undefined
    return formatModelRef({ providerID: value.providerID, modelID: value.model, variant })
  }
  return null
}

export function ownedEntryFromRecord(entry: Record<string, unknown>): OwnedAgentEntry {
  return {
    description: typeof entry.description === "string" ? entry.description : "",
    model: normalizeModelValue(entry.model),
    system: Object.hasOwn(entry, "system") ? (typeof entry.system === "string" ? entry.system : "") : null,
    permissions: normalizePermissionRules(entry.permissions),
  }
}

export function buildSnapshot(input: BuildSnapshotInput): SnapshotOutput {
  const effectiveByID = new Map<string, EffectiveAgentInput>()
  for (const agent of input.effective) effectiveByID.set(agent.id.toLowerCase(), agent)

  const defaultPath = defaultJSONCPath(input.configDir)
  const defaultDocument = input.documents.find((document) => document.path === defaultPath) ?? null
  const targetWritable = input.targetWritable ?? (() => input.writable)
  const defaultWritable = targetWritable(defaultPath)

  const globalReadOnlyReason =
    input.platform !== "win32" || input.arch !== "x64"
      ? "The server platform is not Windows x64."
      : input.native.available
        ? null
        : `The native ReplaceFileW helper is unavailable: ${input.native.error ?? "unknown error"}`
  const documentError = input.documents.find((document) => document.parseError !== null)?.parseError ?? null
  const writableReason = defaultWritable ? null : WRITABILITY_REASON
  const baseReadOnlyReason = globalReadOnlyReason ?? documentError
  const configReadOnlyReason = baseReadOnlyReason ?? writableReason

  const ids = new Set<string>()
  for (const id of VISIBLE_BUILTIN_IDS) ids.add(id)
  for (const document of input.documents) {
    for (const key of document.agents.keys()) ids.add(key)
  }
  for (const source of input.markdown) ids.add(source.id.toLowerCase())
  for (const agent of input.effective) {
    if (agent.hidden) continue
    if (agent.mode === "subagent" || agent.mode === "all") ids.add(agent.id.toLowerCase())
  }

  const agents: AgentState[] = []
  for (const id of ids) {
    if (isHiddenBuiltinAgentID(id)) continue
    const effective = effectiveByID.get(id)
    if (effective?.hidden && !isBuiltinAgentID(id)) continue
    const state = buildAgentState(id, input, defaultDocument, defaultPath, effective, baseReadOnlyReason, targetWritable)
    if (state !== null) agents.push(state)
  }

  agents.sort((left, right) => {
    const leftBuiltin = left.builtIn ? 0 : 1
    const rightBuiltin = right.builtIn ? 0 : 1
    if (leftBuiltin !== rightBuiltin) return leftBuiltin - rightBuiltin
    return left.id.localeCompare(right.id)
  })

  return {
    server: { version: input.serverVersion, platform: input.platform, arch: input.arch },
    config: {
      dir: input.configDir,
      primaryPath: input.primaryPath,
      defaultPath,
      defaultHash: defaultDocument?.hash ?? null,
      writable: defaultWritable,
      readOnlyReason: configReadOnlyReason,
    },
    native: input.native,
    agents,
    generatedAt: new Date().toISOString(),
  }
}

function buildAgentState(
  id: string,
  input: BuildSnapshotInput,
  defaultDocument: JSONDocumentSource | null,
  defaultPath: string,
  effective: EffectiveAgentInput | undefined,
  baseReadOnlyReason: string | null,
  targetWritable: (targetPath: string) => boolean,
): AgentState | null {
  const jsonSources: Array<{ document: JSONDocumentSource; key: string; entry: Record<string, unknown> }> = []
  for (const document of input.documents) {
    const found = document.agents.get(id)
    if (found) jsonSources.push({ document, key: found.key, entry: found.entry })
  }
  const markdownSources = input.markdown.filter((source) => source.id.toLowerCase() === id)

  const sources: SourceRef[] = []
  jsonSources.forEach((source, index) => {
    sources.push({ path: source.document.path, format: source.document.format, precedence: index, id: source.key })
  })
  markdownSources.forEach((source, index) => {
    sources.push({ path: source.path, format: "markdown", precedence: jsonSources.length + index, id: source.id })
  })

  const builtIn = isBuiltinAgentID(id)
  const primarySource = sources.length > 0 ? sources[sources.length - 1]! : null
  const kind: AgentKind = builtIn ? (sources.length > 0 ? "override" : "builtin") : "custom"
  const effectiveOnly = !builtIn && sources.length === 0 && effective !== undefined
  const multiSource = sources.length > 1
  const markdownOnly = sources.length === 1 && primarySource?.format === "markdown"
  const v1 = jsonSources.some((source) => isV1AgentEntry(source.entry)) || markdownSources.some((source) => source.v1)
  const sourcePath = primarySource?.path ?? null

  let target: AgentState["target"] = null
  if (!multiSource && !markdownOnly && !v1 && !effectiveOnly) {
    if (jsonSources.length === 1) {
      const source = jsonSources[0]!
      target = { path: source.document.path, exists: true, hash: source.document.hash }
    } else {
      target = { path: defaultPath, exists: defaultDocument !== null, hash: defaultDocument?.hash ?? null }
    }
  }

  const top = jsonSources.length > 0 ? jsonSources[jsonSources.length - 1]! : null
  const topEntry = top?.entry ?? null
  const markdownTop = markdownSources.length > 0 ? markdownSources[markdownSources.length - 1]! : null

  const effectiveDescription = effective?.description ?? null
  const effectiveSystem = effective?.system ?? null
  const effectiveModel = effective?.model ?? null
  const effectivePermissions = effective?.permissions ?? []

  let description = ""
  let system = ""
  let inheritedSystem: string | null = null
  let model: string | null = null
  let permissions: PermissionRule[] = []

  if (topEntry) {
    description = typeof topEntry.description === "string" ? topEntry.description : (effectiveDescription ?? "")
    system = typeof topEntry.system === "string" ? topEntry.system : ""
    inheritedSystem = Object.hasOwn(topEntry, "system") ? null : effectiveSystem
    model = normalizeModelValue(topEntry.model)
    permissions = normalizePermissionRules(topEntry.permissions)
  } else if (markdownTop) {
    description = markdownTop.frontmatter.description ?? effectiveDescription ?? ""
    system = markdownTop.body
    model = markdownTop.frontmatter.model ?? effectiveModel
    permissions = [...effectivePermissions]
  } else if (effective) {
    description = effectiveDescription ?? ""
    inheritedSystem = effectiveSystem
    model = builtIn ? null : effectiveModel
    permissions = []
  } else if (builtIn) {
    description = ""
  }

  let agentReadOnlyReason: string | null = null
  if (effectiveOnly) {
    agentReadOnlyReason = NO_GLOBAL_SOURCE_REASON
  } else if (multiSource) {
    agentReadOnlyReason = "This agent is defined by more than one global source. Consolidate the sources before editing."
  } else if (markdownOnly) {
    agentReadOnlyReason = "This agent is defined by a global Markdown file. Migrate it to JSONC before editing."
  } else if (v1) {
    agentReadOnlyReason = "This agent uses the V1 shape. Migrate the entry to V2 before editing."
  } else if (effective && effective.mode === "primary" && !builtIn) {
    agentReadOnlyReason = "Primary agents are outside the subagent manager."
  }

  const targetWritableReason = target !== null && !targetWritable(target.path) ? WRITABILITY_REASON : null
  const readOnlyReason = baseReadOnlyReason ?? targetWritableReason ?? agentReadOnlyReason
  const profile: AgentProfile = { id, description, model, system, permissions }

  return {
    id,
    description: profile.description,
    model: profile.model,
    system: profile.system,
    inheritedSystem,
    permissions: profile.permissions,
    kind,
    builtIn,
    sources,
    sourcePath,
    target,
    editable: readOnlyReason === null && target !== null,
    readOnlyReason,
    multiSource,
    markdownOnly,
    v1,
    effective: effective
      ? {
          id: effective.id,
          description: effective.description ?? null,
          model: effective.model ?? null,
          system: effective.system ?? null,
          mode: effective.mode,
          hidden: effective.hidden,
          permissions: [...effective.permissions],
        }
      : null,
  }
}
