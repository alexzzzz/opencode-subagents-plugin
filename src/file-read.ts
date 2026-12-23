import { readFile, stat as statFile } from "node:fs/promises"
import { errorMessage } from "./native.ts"

export const READ_RETRY_DELAYS = [50, 100, 200, 400] as const

export class FileReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FileReadError"
  }
}

export type FileReadFailure = {
  ok: false
  notFound: boolean
  code: string | null
  attempts: number
  message: string
}

export type FileReadResult = { ok: true; bytes: Buffer } | FileReadFailure

/** File identity in `volumeSerial:fileIndex` form, matching the native helper. */
export type FileIdentity = string

export function formatFileIdentity(dev: bigint | number, ino: bigint | number): FileIdentity {
  return `${dev}:${ino}`
}

export type FileStatInfo = {
  dev: bigint | number
  ino: bigint | number
}

export type FileReadOptions = {
  sleep?: (ms: number) => Promise<void>
  read?: (pathname: string) => Promise<Buffer>
  stat?: (pathname: string) => Promise<FileStatInfo>
  delays?: readonly number[]
}

export type FileIdentityResult = { ok: true; identity: FileIdentity } | FileReadFailure

export function isSharingViolationReadError(error: unknown): boolean {
  const code = readErrorCode(error)
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "EWOULDBLOCK") return true
  return /resource busy|sharing violation|lock violation/i.test(errorMessage(error))
}

async function retryReadOperation<T>(
  pathname: string,
  options: FileReadOptions,
  operation: (pathname: string) => Promise<T>,
): Promise<{ ok: true; value: T } | FileReadFailure> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const delays = options.delays ?? READ_RETRY_DELAYS

  for (let attempt = 0; ; attempt++) {
    try {
      return { ok: true, value: await operation(pathname) }
    } catch (error) {
      const code = readErrorCode(error)
      const retryable = isSharingViolationReadError(error)
      if (code === "ENOENT") {
        return { ok: false, notFound: true, code, attempts: attempt + 1, message: readErrorMessage(pathname, error, attempt + 1, false) }
      }
      if (retryable && attempt < delays.length) {
        await sleep(delays[attempt]!)
        continue
      }
      const attempts = attempt + 1
      return {
        ok: false,
        notFound: false,
        code,
        attempts,
        message: readErrorMessage(pathname, error, attempts, retryable),
      }
    }
  }
}

export async function readFileWithRetry(pathname: string, options: FileReadOptions = {}): Promise<FileReadResult> {
  const read = options.read ?? ((target: string) => readFile(target))
  const result = await retryReadOperation(pathname, options, read)
  if (!result.ok) return result
  return { ok: true, bytes: result.value }
}

export async function readFileIdentity(pathname: string, options: FileReadOptions = {}): Promise<FileIdentityResult> {
  const stat = options.stat ?? ((target: string) => statFile(target, { bigint: true }))
  const result = await retryReadOperation(pathname, options, stat)
  if (!result.ok) return result
  return { ok: true, identity: formatFileIdentity(result.value.dev, result.value.ino) }
}

function readErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

function readErrorMessage(pathname: string, error: unknown, attempts: number, exhaustedRetries: boolean): string {
  const code = readErrorCode(error)
  const detail = errorMessage(error)
  const withCode = code !== null && !detail.includes(code) ? `${code}: ${detail}` : detail
  if (exhaustedRetries) return `Reading ${pathname} failed after ${attempts} attempts: ${withCode}`
  return `Reading ${pathname} failed: ${withCode}`
}
