import { open, readFile, stat, unlink } from "node:fs/promises"
import { hostname } from "node:os"
import { randomBytes } from "node:crypto"

export type LockRecord = {
  pid: number
  host: string
  token: string
  createdAt: number
}

export type LockOptions = {
  staleMs?: number
  timeoutMs?: number
  pollMs?: number
  now?: () => number
  pid?: number
  host?: string
  token?: string
  sleep?: (ms: number) => Promise<void>
  isProcessAlive?: (pid: number) => boolean
}

export type LockHandle = {
  path: string
  release(): Promise<void>
}

export class LockTimeoutError extends Error {
  constructor(
    readonly path: string,
    readonly holder: LockRecord | null,
  ) {
    super(
      holder
        ? `Configuration is locked by PID ${holder.pid} since ${new Date(holder.createdAt).toISOString()}.`
        : `Configuration lock at ${path} could not be acquired.`,
    )
    this.name = "LockTimeoutError"
  }
}

export function lockPathFor(targetPath: string): string {
  return `${targetPath}.subagents.lock`
}

export async function acquireLock(lockPath: string, options: LockOptions = {}): Promise<LockHandle> {
  const staleMs = options.staleMs ?? 120_000
  const timeoutMs = options.timeoutMs ?? 5_000
  const pollMs = options.pollMs ?? 50
  const now = options.now ?? Date.now
  const pid = options.pid ?? process.pid
  const host = options.host ?? hostname()
  const token = options.token ?? randomBytes(12).toString("hex")
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive
  const started = now()

  for (;;) {
    const record: LockRecord = { pid, host, token, createdAt: now() }
    try {
      const handle = await open(lockPath, "wx")
      try {
        await handle.writeFile(JSON.stringify(record), "utf8")
        await handle.sync()
      } finally {
        await handle.close()
      }
      return {
        path: lockPath,
        release: async () => {
          try {
            const current = await readLock(lockPath)
            if (current?.token === token) await unlink(lockPath)
          } catch {
            // A missing lock is already released.
          }
        },
      }
    } catch (error) {
      if (!isAlreadyExists(error)) throw error
    }

    const holder = await readLock(lockPath)
    if (await isStale(lockPath, holder, staleMs, now(), host, isProcessAlive)) {
      try {
        await unlink(lockPath)
      } catch {
        // Another process may have recovered it first.
      }
      continue
    }

    if (now() - started >= timeoutMs) throw new LockTimeoutError(lockPath, holder)
    await sleep(pollMs)
  }
}

export async function readLock(lockPath: string): Promise<LockRecord | null> {
  try {
    const text = await readFile(lockPath, "utf8")
    const parsed = JSON.parse(text) as Partial<LockRecord>
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.host !== "string" ||
      typeof parsed.token !== "string" ||
      typeof parsed.createdAt !== "number"
    ) {
      return null
    }
    return parsed as LockRecord
  } catch {
    return null
  }
}

async function isStale(
  lockPath: string,
  holder: LockRecord | null,
  staleMs: number,
  now: number,
  host: string,
  isProcessAlive: (pid: number) => boolean,
): Promise<boolean> {
  if (holder === null) {
    try {
      const info = await stat(lockPath)
      return now - info.mtimeMs > staleMs
    } catch {
      return false
    }
  }
  if (now - holder.createdAt > staleMs) return true
  if (holder.host === host && !isProcessAlive(holder.pid)) return true
  return false
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST"
}
