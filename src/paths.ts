import { randomUUID } from "node:crypto"
import { mkdir, open, stat, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { NativeHelper } from "./native.ts"

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

export type ConfigDirOptions = {
  /** Explicit server-side override supplied through plugin options. */
  configDir?: string
  env?: NodeJS.ProcessEnv
  home?: string
}

export function resolveGlobalConfigDir(options: ConfigDirOptions = {}): string {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  if (options.configDir && options.configDir.trim() !== "") return path.resolve(options.configDir)
  if (env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR.trim() !== "") return path.resolve(env.OPENCODE_CONFIG_DIR)
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== "") return path.join(path.resolve(env.XDG_CONFIG_HOME), "opencode")
  return path.join(home, ".config", "opencode")
}

export function jsonDocumentPaths(configDir: string): string[] {
  return [path.join(configDir, "opencode.json"), path.join(configDir, "opencode.jsonc")]
}

export function defaultJSONCPath(configDir: string): string {
  return path.join(configDir, "opencode.jsonc")
}

export async function exists(pathname: string): Promise<boolean> {
  try {
    await stat(pathname)
    return true
  } catch {
    return false
  }
}

// "r+" opens an existing file for write access without O_TRUNC, so an ACL or
// read-only-attribute denial fails here without changing the file content.
export async function isFileWritable(pathname: string): Promise<boolean> {
  try {
    const handle = await open(pathname, "r+")
    try {
      await handle.close()
      return true
    } catch {
      return false
    }
  } catch {
    return false
  }
}

// writeTemporary creates the probe with CREATE_NEW and a protected DACL. The
// probe is removed only after a successful create, so a pre-existing path is
// never deleted.
export async function isDirectoryWritable(directory: string, native: NativeHelper | null): Promise<boolean> {
  if (native === null) return false
  const probePath = path.join(directory, `.subagents-write-probe-${randomUUID()}.tmp`)
  let created: boolean
  try {
    created = native.writeTemporary(probePath, Buffer.alloc(0)).ok
  } catch {
    return false
  }
  if (!created) return false
  try {
    await unlink(probePath)
    return true
  } catch {
    return false
  }
}

export async function ensureConfigDir(configDir: string): Promise<void> {
  await mkdir(configDir, { recursive: true })
}

export function nativeHelperPaths(packageRoot = PACKAGE_ROOT): { binary: string; hash: string } {
  return {
    binary: path.join(packageRoot, "native", "replace-file.win32-x64.node"),
    hash: path.join(packageRoot, "native", "replace-file.win32-x64.sha256"),
  }
}

export function isSupportedPlatform(platform = process.platform, arch = process.arch): boolean {
  return platform === "win32" && arch === "x64"
}
