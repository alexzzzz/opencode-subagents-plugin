import { readdir, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { randomBytes } from "node:crypto"

export const BACKUP_SUFFIX = ".subagents-"
export const BACKUP_EXTENSION = ".bak"
export const TEMP_EXTENSION = ".tmp"

export function backupPathFor(targetPath: string, now = new Date(), random = randomSuffix()): string {
  return `${targetPath}${BACKUP_SUFFIX}${timestamp(now)}-${random}${BACKUP_EXTENSION}`
}

export function temporaryPathFor(targetPath: string, random = randomSuffix()): string {
  return `${targetPath}${BACKUP_SUFFIX}${random}${TEMP_EXTENSION}`
}

export function timestamp(date: Date): string {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")
}

export function randomSuffix(): string {
  return randomBytes(8).toString("hex")
}

export async function listBackups(targetPath: string): Promise<string[]> {
  const dir = path.dirname(targetPath)
  const prefix = `${path.basename(targetPath)}${BACKUP_SUFFIX}`
  try {
    const entries = await readdir(dir)
    return entries
      .filter((entry) => entry.startsWith(prefix) && entry.endsWith(BACKUP_EXTENSION))
      .map((entry) => path.join(dir, entry))
      .sort()
  } catch {
    return []
  }
}

export async function pruneBackups(targetPath: string, keep = 3, protectedPath: string | null = null): Promise<string[]> {
  const backups = await listBackups(targetPath)
  if (backups.length === 0) return []
  const entries = await Promise.all(
    backups.map(async (backup) => {
      try {
        const info = await stat(backup)
        return { backup, mtimeMs: info.mtimeMs }
      } catch {
        return { backup, mtimeMs: -Infinity }
      }
    }),
  )
  entries.sort((left, right) => {
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs
    const leftName = path.basename(left.backup)
    const rightName = path.basename(right.backup)
    if (rightName > leftName) return 1
    if (rightName < leftName) return -1
    return 0
  })

  const keepCount = Math.max(0, keep)
  const retained = new Set(entries.slice(0, keepCount).map((entry) => entry.backup))
  if (protectedPath !== null) {
    const protectedKey = backupKey(protectedPath)
    const protectedEntry = entries.find((entry) => backupKey(entry.backup) === protectedKey)
    if (protectedEntry !== undefined && !retained.has(protectedEntry.backup)) {
      retained.add(protectedEntry.backup)
      const limit = Math.max(keepCount, 1)
      while (retained.size > limit) {
        const drop = [...entries]
          .reverse()
          .find((entry) => retained.has(entry.backup) && backupKey(entry.backup) !== protectedKey)
        if (drop === undefined) break
        retained.delete(drop.backup)
      }
    }
  }

  const excess = entries.map((entry) => entry.backup).filter((backup) => !retained.has(backup))
  const removed: string[] = []
  for (const backup of excess) {
    try {
      await unlink(backup)
      removed.push(backup)
    } catch {
      // A backup that cannot be removed is reported by the caller's next verification.
    }
  }
  return removed
}

function backupKey(pathname: string): string {
  const resolved = path.resolve(pathname)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export async function cleanupStaleTemps(targetPath: string, olderThanMs = 24 * 60 * 60 * 1000, now = Date.now()): Promise<string[]> {
  const dir = path.dirname(targetPath)
  const prefix = `${path.basename(targetPath)}${BACKUP_SUFFIX}`
  const removed: string[] = []
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return removed
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith(TEMP_EXTENSION)) continue
    const full = path.join(dir, entry)
    try {
      const info = await stat(full)
      if (now - info.mtimeMs > olderThanMs) {
        await unlink(full)
        removed.push(full)
      }
    } catch {
      // Ignore a temp file that disappeared or cannot be inspected.
    }
  }
  return removed
}
