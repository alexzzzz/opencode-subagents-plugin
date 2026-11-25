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

export async function pruneBackups(targetPath: string, keep = 3): Promise<string[]> {
  const backups = await listBackups(targetPath)
  const excess = backups.slice(0, Math.max(0, backups.length - keep))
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
