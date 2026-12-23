import { createRequire } from "node:module"
import { readFile } from "node:fs/promises"
import type { FileIdentity } from "./file-read.ts"
import { sha256File } from "./hash.ts"
import { nativeHelperPaths } from "./paths.ts"
import type { NativeStatus } from "./rpc.ts"

export type NativeResult = {
  ok: boolean
  win32Error: number
  /** File identity captured from the open handle when this call created a file. */
  identity?: FileIdentity | null
}

export type DaclResult = {
  ok: boolean
  matches: boolean
  win32Error: number
}

export type NativeHelper = {
  writeTemporary(path: string, data: Uint8Array): NativeResult
  replaceFile(target: string, temporary: string, backup: string): NativeResult
  sameDacl(first: string, second: string): DaclResult
}

export type LoadedNative = {
  status: NativeStatus
  helper: NativeHelper | null
}

export async function loadNativeHelper(options: {
  packageRoot?: string
  platform?: string
  arch?: string
} = {}): Promise<LoadedNative> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  if (platform !== "win32" || arch !== "x64") {
    return {
      status: {
        available: false,
        error: `Unsupported platform ${platform}/${arch}; the native helper is win32-x64 only.`,
        sha256: null,
      },
      helper: null,
    }
  }

  const paths = nativeHelperPaths(options.packageRoot)
  let expectedHash: string
  let actualHash: string
  try {
    expectedHash = (await readFile(paths.hash, "utf8")).trim().split(/\s+/)[0] ?? ""
    actualHash = await sha256File(paths.binary)
  } catch (error) {
    return {
      status: {
        available: false,
        error: `Native helper or hash file is missing: ${errorMessage(error)}`,
        sha256: null,
      },
      helper: null,
    }
  }

  if (expectedHash === "" || expectedHash.toLowerCase() !== actualHash.toLowerCase()) {
    return {
      status: {
        available: false,
        error: "Native helper SHA-256 verification failed.",
        sha256: actualHash,
      },
      helper: null,
    }
  }

  try {
    const require = createRequire(import.meta.url)
    const loaded = require(paths.binary) as Partial<NativeHelper>
    if (
      typeof loaded.writeTemporary !== "function" ||
      typeof loaded.replaceFile !== "function" ||
      typeof loaded.sameDacl !== "function"
    ) {
      throw new Error("addon does not export writeTemporary, replaceFile, and sameDacl")
    }
    return {
      status: { available: true, error: null, sha256: actualHash },
      helper: loaded as NativeHelper,
    }
  } catch (error) {
    return {
      status: {
        available: false,
        error: `Native helper failed to load: ${errorMessage(error)}`,
        sha256: actualHash,
      },
      helper: null,
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const WIN32_ERROR = {
  ACCESS_DENIED: 5,
  SHARING_VIOLATION: 32,
  LOCK_VIOLATION: 33,
  VIRUS_INFECTED: 225,
  VIRUS_DELETED: 226,
  UNABLE_TO_REMOVE_REPLACED: 1175,
  UNABLE_TO_MOVE_REPLACEMENT: 1176,
  UNABLE_TO_MOVE_REPLACEMENT_2: 1177,
} as const

export function isRetryableWin32Error(code: number): boolean {
  return code === WIN32_ERROR.SHARING_VIOLATION || code === WIN32_ERROR.LOCK_VIOLATION
}

export function isPermanentWin32Error(code: number): boolean {
  return code === WIN32_ERROR.ACCESS_DENIED || code === WIN32_ERROR.VIRUS_INFECTED || code === WIN32_ERROR.VIRUS_DELETED
}
