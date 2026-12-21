import { readFile, stat, unlink } from "node:fs/promises"
import path from "node:path"
import { backupPathFor, cleanupStaleTemps, pruneBackups, temporaryPathFor } from "./backups.ts"
import { sha256Bytes } from "./hash.ts"
import { applyAgentEdit, applyAgentRemove } from "./jsonc.ts"
import { acquireLock, lockPathFor, LockTimeoutError } from "./lock.ts"
import {
  errorMessage,
  isPermanentWin32Error,
  isRetryableWin32Error,
  WIN32_ERROR,
  type NativeHelper,
} from "./native.ts"
import type { AgentProfile } from "./types.ts"

export type PersistInput = {
  targetPath: string
  baseHash: string | null
  profile: AgentProfile
  originalId: string | null
  /** @deprecated Ignored; the mode is always derived from the target profile ID. */
  createMode?: "subagent" | "primary"
  updateReferences?: boolean
}

export type PersistOptions = {
  native: NativeHelper | null
  now?: () => Date
  random?: () => string
  sleep?: (ms: number) => Promise<void>
  lockTimeoutMs?: number
  staleLockMs?: number
  keepBackups?: number
  /** Called once only when a committed change is about to be written. */
  onBeforeWrite?: () => void
}

export type PersistResult =
  | {
      status: "committed"
      path: string
      hash: string
      backupPath: string | null
      created: boolean
      changed: boolean
    }
  | {
      status: "conflict"
      path: string
      expectedHash: string | null
      currentHash: string | null
      message: string
    }
  | {
      status: "read-only"
      path: string
      reason: string
    }
  | {
      status: "failed"
      path: string
      stage: string
      message: string
      win32Error: number | null
      backupPath: string | null
      recoveryRequired: boolean
    }

const RETRY_DELAYS = [50, 100, 200, 400]

export type PersistRemoveInput = {
  targetPath: string
  baseHash: string | null
  id: string
}

export async function persistProfile(input: PersistInput, options: PersistOptions): Promise<PersistResult> {
  return persistEdit(
    {
      targetPath: input.targetPath,
      baseHash: input.baseHash,
      edit: (text) =>
        applyAgentEdit({
          text,
          profile: input.profile,
          originalId: input.originalId,
          updateReferences: input.updateReferences,
        }).text,
    },
    options,
  )
}

export async function persistRemove(input: PersistRemoveInput, options: PersistOptions): Promise<PersistResult> {
  return persistEdit(
    {
      targetPath: input.targetPath,
      baseHash: input.baseHash,
      edit: (text) => applyAgentRemove({ text, id: input.id }).text,
    },
    options,
  )
}

type PersistEditInput = {
  targetPath: string
  baseHash: string | null
  edit: (text: string) => string
}

async function persistEdit(input: PersistEditInput, options: PersistOptions): Promise<PersistResult> {
  const now = options.now ?? (() => new Date())
  const random = options.random ?? (() => crypto.randomUUID().replaceAll("-", "").slice(0, 16))
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))

  const preflight = await readCurrent(input.targetPath)
  const preflightConflict = checkBaseHash(input, preflight)
  if (preflightConflict) return preflightConflict
  let preflightEdited: string
  try {
    preflightEdited = input.edit(preflight.text)
  } catch (error) {
    return failed(input.targetPath, "edit", errorMessage(error), null, null, false)
  }
  if (preflightEdited === preflight.text) {
    return {
      status: "committed",
      path: input.targetPath,
      hash: preflight.hash!,
      backupPath: null,
      created: false,
      changed: false,
    }
  }

  const lockPath = lockPathFor(input.targetPath)
  let lock: Awaited<ReturnType<typeof acquireLock>>
  try {
    lock = await acquireLock(lockPath, {
      staleMs: options.staleLockMs,
      timeoutMs: options.lockTimeoutMs,
      sleep,
    })
  } catch (error) {
    return {
      status: "failed",
      path: input.targetPath,
      stage: "lock",
      message: error instanceof LockTimeoutError ? error.message : errorMessage(error),
      win32Error: null,
      backupPath: null,
      recoveryRequired: false,
    }
  }

  let temporaryPath: string | null = null
  let backupPath: string | null = null
  try {
    await cleanupStaleTemps(input.targetPath)
    const current = await readCurrent(input.targetPath)
    const conflict = checkBaseHash(input, current)
    if (conflict) return conflict

    let editedText: string
    try {
      editedText = input.edit(current.text)
    } catch (error) {
      return failed(input.targetPath, "edit", errorMessage(error), null, null, false)
    }

    if (editedText === current.text) {
      return {
        status: "committed",
        path: input.targetPath,
        hash: current.hash!,
        backupPath: null,
        created: false,
        changed: false,
      }
    }

    if (options.native === null) {
      return {
        status: "read-only",
        path: input.targetPath,
        reason: "The native ReplaceFileW helper is unavailable.",
      }
    }
    options.onBeforeWrite?.()
    const bytes = Buffer.from(editedText, "utf8")
    const newHash = sha256Bytes(bytes)

    if (current.exists) {
      temporaryPath = temporaryPathFor(input.targetPath, random())
      const written = options.native.writeTemporary(temporaryPath, bytes)
      if (!written.ok) {
        await removeIfExists(temporaryPath)
        temporaryPath = null
        return failed(input.targetPath, "temporary", `Protected temporary file creation failed with Win32 error ${written.win32Error}.`, written.win32Error, null, false)
      }

      const beforeReplace = await readCurrent(input.targetPath)
      if (!beforeReplace.exists || beforeReplace.hash !== current.hash) {
        await removeIfExists(temporaryPath)
        temporaryPath = null
        return conflictResult(input.targetPath, current.hash, beforeReplace.hash ?? null)
      }

      backupPath = backupPathFor(input.targetPath, now(), random())
      const replacement = await replaceWithRetry({
        native: options.native,
        target: input.targetPath,
        temporary: temporaryPath,
        backup: backupPath,
        originalHash: current.hash!,
        newHash,
        sleep,
        readCurrent,
      })

      if (replacement.status === "conflict") {
        await removeIfExists(temporaryPath)
        temporaryPath = null
        return conflictResult(input.targetPath, current.hash, replacement.currentHash)
      }
      if (replacement.status === "failed") {
        if (!replacement.committed && !replacement.preserveTemporary) {
          await removeIfExists(temporaryPath)
        }
        temporaryPath = null
        return failed(
          input.targetPath,
          replacement.stage,
          replacement.message,
          replacement.win32Error,
          backupPath,
          replacement.recoveryRequired,
        )
      }

      temporaryPath = null
      const verified = await verifyCommitted({
        native: options.native,
        target: input.targetPath,
        backup: backupPath,
        newHash,
        originalHash: current.hash!,
      })
      if (verified !== null) return failed(input.targetPath, "verify", verified, null, backupPath, true)

      await pruneBackups(input.targetPath, options.keepBackups ?? 3)
      return {
        status: "committed",
        path: input.targetPath,
        hash: newHash,
        backupPath,
        created: false,
        changed: true,
      }
    }

    // Publish the missing target directly with the native helper's exclusive,
    // protected creation (CREATE_NEW plus a protected DACL). The helper removes
    // only the output it created when its write or flush fails.
    const created = options.native.writeTemporary(input.targetPath, bytes)
    if (!created.ok) {
      const appeared = await readAfterFailedCreate(input.targetPath)
      if (appeared.exists) return conflictResult(input.targetPath, null, appeared.hash)
      return failed(
        input.targetPath,
        "publish",
        `Exclusive protected creation of the new configuration failed with Win32 error ${created.win32Error}.`,
        created.win32Error,
        null,
        false,
      )
    }
    const after = await readCurrent(input.targetPath)
    if (!after.exists || after.hash !== newHash) {
      return failed(input.targetPath, "verify", "The new configuration hash does not match the written content.", null, null, true)
    }
    return {
      status: "committed",
      path: input.targetPath,
      hash: newHash,
      backupPath: null,
      created: true,
      changed: true,
    }
  } finally {
    if (temporaryPath !== null) await removeIfExists(temporaryPath)
    await lock.release()
  }
}

type CurrentFile = { exists: boolean; text: string; hash: string | null }

async function readCurrent(targetPath: string): Promise<CurrentFile> {
  try {
    const bytes = await readFile(targetPath)
    return { exists: true, text: bytes.toString("utf8"), hash: sha256Bytes(bytes) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, text: "", hash: null }
    throw error
  }
}

async function readAfterFailedCreate(targetPath: string): Promise<{ exists: boolean; hash: string | null }> {
  try {
    const current = await readCurrent(targetPath)
    return { exists: current.exists, hash: current.hash }
  } catch {
    return { exists: await targetExists(targetPath), hash: null }
  }
}

function checkBaseHash(input: { targetPath: string; baseHash: string | null }, current: CurrentFile): PersistResult | null {
  if (input.baseHash === null) {
    if (current.exists) return conflictResult(input.targetPath, null, current.hash)
    return null
  }
  if (!current.exists) return conflictResult(input.targetPath, input.baseHash, null)
  if (current.hash !== input.baseHash) return conflictResult(input.targetPath, input.baseHash, current.hash)
  return null
}

function conflictResult(path: string, expectedHash: string | null, currentHash: string | null): PersistResult {
  return {
    status: "conflict",
    path,
    expectedHash,
    currentHash,
    message: "The configuration changed on disk after this edit session started.",
  }
}

function failed(
  path: string,
  stage: string,
  message: string,
  win32Error: number | null,
  backupPath: string | null,
  recoveryRequired: boolean,
): PersistResult {
  return { status: "failed", path, stage, message, win32Error, backupPath, recoveryRequired }
}

type ReplaceResult =
  | { status: "ok" }
  | { status: "conflict"; currentHash: string | null }
  | {
      status: "failed"
      stage: string
      message: string
      win32Error: number | null
      recoveryRequired: boolean
      committed: boolean
      preserveTemporary?: boolean
    }

async function replaceWithRetry(input: {
  native: NativeHelper
  target: string
  temporary: string
  backup: string
  originalHash: string
  newHash: string
  sleep: (ms: number) => Promise<void>
  readCurrent: (path: string) => Promise<CurrentFile>
}): Promise<ReplaceResult> {
  for (let attempt = 0; attempt < RETRY_DELAYS.length + 1; attempt++) {
    const result = input.native.replaceFile(input.target, input.temporary, input.backup)
    if (result.ok) return { status: "ok" }

    const code = result.win32Error
    const current = await input.readCurrent(input.target)
    if (current.hash === input.newHash) return { status: "ok" }

    if (isRetryableWin32Error(code)) {
      if (current.hash !== input.originalHash) return { status: "conflict", currentHash: current.hash }
      if (attempt < RETRY_DELAYS.length) {
        await input.sleep(RETRY_DELAYS[attempt]!)
        continue
      }
      return {
        status: "failed",
        stage: "replace",
        message: `ReplaceFileW failed after ${attempt + 1} attempts with Win32 error ${code}.`,
        win32Error: code,
        recoveryRequired: false,
        committed: false,
      }
    }

    if (code === WIN32_ERROR.UNABLE_TO_REMOVE_REPLACED || code === WIN32_ERROR.UNABLE_TO_MOVE_REPLACEMENT) {
      if (current.hash === input.originalHash && attempt < RETRY_DELAYS.length) {
        await input.sleep(RETRY_DELAYS[attempt]!)
        continue
      }
      return {
        status: "failed",
        stage: "replace",
        message: `ReplaceFileW reported Win32 error ${code}; target, temporary, and backup state must be inspected.`,
        win32Error: code,
        recoveryRequired: true,
        committed: false,
      }
    }

    if (code === WIN32_ERROR.UNABLE_TO_MOVE_REPLACEMENT_2) {
      return {
        status: "failed",
        stage: "recovery",
        message:
          "ReplaceFileW reported Win32 error 1177. The original may be at the backup path and the replacement may have inherited metadata. Inspect the target, temporary, and backup before retrying.",
        win32Error: code,
        recoveryRequired: true,
        committed: false,
        preserveTemporary: true,
      }
    }

    if (isPermanentWin32Error(code)) {
      return {
        status: "failed",
        stage: "replace",
        message: `ReplaceFileW was denied or blocked by a security product (Win32 error ${code}). The target was not overwritten.`,
        win32Error: code,
        recoveryRequired: false,
        committed: false,
      }
    }

    return {
      status: "failed",
      stage: "replace",
      message: `ReplaceFileW failed with Win32 error ${code}.`,
      win32Error: code,
      recoveryRequired: false,
      committed: false,
    }
  }
  return {
    status: "failed",
    stage: "replace",
    message: "ReplaceFileW exhausted its retry budget.",
    win32Error: null,
    recoveryRequired: false,
    committed: false,
  }
}

async function verifyCommitted(input: {
  native: NativeHelper
  target: string
  backup: string
  newHash: string
  originalHash: string
}): Promise<string | null> {
  const target = await readCurrent(input.target)
  if (!target.exists || target.hash !== input.newHash) {
    return "The committed target hash does not match the written content."
  }
  const backup = await readCurrent(input.backup)
  if (!backup.exists) return "The protected backup was not created."
  if (backup.hash !== input.originalHash) return "The protected backup hash does not match the original content."
  const acl = input.native.sameDacl(input.target, input.backup)
  if (!acl.ok) return `DACL comparison failed with Win32 error ${acl.win32Error}.`
  if (!acl.matches) return "The target DACL differs from the original backup DACL."
  return null
}

async function removeIfExists(pathname: string): Promise<void> {
  try {
    await unlink(pathname)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      // The caller reports the primary failure; cleanup is best effort.
    }
  }
}

export async function targetExists(targetPath: string): Promise<boolean> {
  try {
    await stat(targetPath)
    return true
  } catch {
    return false
  }
}

export function targetDirectory(targetPath: string): string {
  return path.dirname(targetPath)
}
