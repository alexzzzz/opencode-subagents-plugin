import { readFile, stat } from "node:fs/promises"
import { errorMessage } from "./native.ts"

export const READ_RETRY_DELAYS = [50, 100, 200, 400] as const

export class FileReadError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FileReadError"
  }
}

export type FileReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; notFound: boolean; code: string | null; attempts: number; message: string }

export type FileReadOptions = {
  sleep?: (ms: number) => Promise<void>
  read?: (pathname: string) => Promise<Buffer>
  delays?: readonly number[]
}

export function isSharingViolationReadError(error: unknown): boolean {
  const code = readErrorCode(error)
  if (code === "EBUSY" || code === "EPERM" || code === "EACCES" || code === "EWOULDBLOCK") return true
  return /resource busy|sharing violation|lock violation/i.test(errorMessage(error))
}

export async function readFileWithRetry(pathname: string, options: FileReadOptions = {}): Promise<FileReadResult> {
  const read = options.read ?? readFile
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const delays = options.delays ?? READ_RETRY_DELAYS

  for (let attempt = 0; ; attempt++) {
    try {
      return { ok: true, bytes: await read(pathname) }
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

export async function readFileIdentity(pathname: string): Promise<string | null> {
  try {
    const info = await stat(pathname, { bigint: true })
    return `${info.dev}:${info.ino}`
  } catch {
    return null
  }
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
