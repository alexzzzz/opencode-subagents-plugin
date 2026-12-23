import { unlink } from "node:fs/promises"
import { backupPathFor, cleanupStaleTemps, temporaryPathFor } from "./backups.ts"
import {
  readFileIdentity,
  readFileWithRetry,
  type FileIdentity,
  type FileReadOptions,
  type FileStatInfo,
} from "./file-read.ts"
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
import { exists } from "./paths.ts"
import type { AgentProfile } from "./types.ts"

export type PersistInput = {
  targetPath: string
  baseHash: string | null
  profile: AgentProfile
  originalId: string | null
  updateReferences?: boolean
}

export type PersistOptions = {
  native: NativeHelper | null
  now?: () => Date
  random?: () => string
  sleep?: (ms: number) => Promise<void>
  lockTimeoutMs?: number
  staleLockMs?: number
  /** Overrides the filesystem read used for target and backup reads. */
  readFile?: (pathname: string) => Promise<Buffer>
  /** Overrides the filesystem identity probe used for created-file verification. */
  statFile?: (pathname: string) => Promise<FileStatInfo>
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
  const readOptions: FileReadOptions = { sleep, read: options.readFile, stat: options.statFile }

  const preflightResult = await readCurrent(input.targetPath, readOptions)
  if (!preflightResult.ok) return failed(input.targetPath, "read", preflightResult.message, null, null, false)
  const preflight = preflightResult.file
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
    const currentResult = await readCurrent(input.targetPath, readOptions)
    if (!currentResult.ok) return failed(input.targetPath, "read", currentResult.message, null, backupPath, false)
    const current = currentResult.file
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

      const beforeReplaceResult = await readCurrent(input.targetPath, readOptions)
      if (!beforeReplaceResult.ok) {
        return failed(input.targetPath, "read", beforeReplaceResult.message, null, backupPath, false)
      }
      const beforeReplace = beforeReplaceResult.file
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
        readCurrent: (pathname) => readCurrent(pathname, readOptions),
      })

      if (replacement.status === "conflict") {
        await removeIfExists(temporaryPath)
        temporaryPath = null
        return conflictResult(input.targetPath, current.hash, replacement.currentHash)
      }
      if (replacement.status === "failed") {
        if (!replacement.preserveTemporary) {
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
        readCurrent: (pathname) => readCurrent(pathname, readOptions),
      })
      if (verified !== null) return failed(input.targetPath, "verify", verified, null, backupPath, true)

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
      const appeared = await readAfterFailedCreate(input.targetPath, readOptions)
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
    const createdIdentity = created.identity ?? null
    const afterResult = await readCurrent(input.targetPath, readOptions)
    if (!afterResult.ok) {
      return createdVerificationFailure({
        targetPath: input.targetPath,
        createdIdentity,
        readOptions,
        readFailureMessage: afterResult.message,
      })
    }
    const after = afterResult.file
    if (!after.exists) {
      return failed(input.targetPath, "verify", "The new configuration disappeared during verification.", null, null, true)
    }
    if (after.hash !== newHash) {
      // An in-place external write keeps the created file's identity, so a hash
      // mismatch never proves the path is still only this attempt's output.
      // Keep the target and report recovery required instead of unlinking an
      // external edit.
      return createdVerificationFailure({
        targetPath: input.targetPath,
        createdIdentity,
        readOptions,
        readFailureMessage: null,
      })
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
type CurrentRead = { ok: true; file: CurrentFile } | { ok: false; message: string }

async function readCurrent(targetPath: string, readOptions: FileReadOptions): Promise<CurrentRead> {
  const result = await readFileWithRetry(targetPath, readOptions)
  if (!result.ok) {
    if (result.notFound) return { ok: true, file: { exists: false, text: "", hash: null } }
    return { ok: false, message: result.message }
  }
  const bytes = result.bytes
  return { ok: true, file: { exists: true, text: bytes.toString("utf8"), hash: sha256Bytes(bytes) } }
}

async function readAfterFailedCreate(
  targetPath: string,
  readOptions: FileReadOptions,
): Promise<{ exists: boolean; hash: string | null }> {
  const current = await readCurrent(targetPath, readOptions)
  if (current.ok) return { exists: current.file.exists, hash: current.file.hash }
  return { exists: await exists(targetPath), hash: null }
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

type FailedReplacement = {
  status: "failed"
  stage: string
  message: string
  win32Error: number | null
  recoveryRequired: boolean
  preserveTemporary?: boolean
}

type ReplaceResult =
  | { status: "ok" }
  | { status: "conflict"; currentHash: string | null }
  | FailedReplacement

function inspectReplacementFailure(code: number): FailedReplacement {
  return {
    status: "failed",
    stage: "replace",
    message: `ReplaceFileW reported Win32 error ${code}; target, temporary, and backup state must be inspected.`,
    win32Error: code,
    recoveryRequired: true,
    preserveTemporary: true,
  }
}

async function replaceWithRetry(input: {
  native: NativeHelper
  target: string
  temporary: string
  backup: string
  originalHash: string
  newHash: string
  sleep: (ms: number) => Promise<void>
  readCurrent: (path: string) => Promise<CurrentRead>
}): Promise<ReplaceResult> {
  for (let attempt = 0; attempt < RETRY_DELAYS.length + 1; attempt++) {
    const result = input.native.replaceFile(input.target, input.temporary, input.backup)
    if (result.ok) return { status: "ok" }

    const code = result.win32Error
    const needsInspection =
      code === WIN32_ERROR.UNABLE_TO_REMOVE_REPLACED || code === WIN32_ERROR.UNABLE_TO_MOVE_REPLACEMENT
    const currentResult = await input.readCurrent(input.target)
    if (!currentResult.ok) {
      if (needsInspection) return inspectReplacementFailure(code)
      return {
        status: "failed",
        stage: "read",
        message: currentResult.message,
        win32Error: code,
        recoveryRequired: false,
      }
    }
    const current = currentResult.file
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
      }
    }

    if (needsInspection) {
      if (current.hash === input.originalHash && attempt < RETRY_DELAYS.length) {
        await input.sleep(RETRY_DELAYS[attempt]!)
        continue
      }
      return inspectReplacementFailure(code)
    }

    if (code === WIN32_ERROR.UNABLE_TO_MOVE_REPLACEMENT_2) {
      return {
        status: "failed",
        stage: "recovery",
        message:
          "ReplaceFileW reported Win32 error 1177. The original may be at the backup path and the replacement may have inherited metadata. Inspect the target, temporary, and backup before retrying.",
        win32Error: code,
        recoveryRequired: true,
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
      }
    }

    return {
      status: "failed",
      stage: "replace",
      message: `ReplaceFileW failed with Win32 error ${code}.`,
      win32Error: code,
      recoveryRequired: false,
    }
  }
  return {
    status: "failed",
    stage: "replace",
    message: "ReplaceFileW exhausted its retry budget.",
    win32Error: null,
    recoveryRequired: false,
  }
}

async function verifyCommitted(input: {
  native: NativeHelper
  target: string
  backup: string
  newHash: string
  originalHash: string
  readCurrent: (path: string) => Promise<CurrentRead>
}): Promise<string | null> {
  const targetResult = await input.readCurrent(input.target)
  if (!targetResult.ok) return targetResult.message
  const target = targetResult.file
  if (!target.exists || target.hash !== input.newHash) {
    return "The committed target hash does not match the written content."
  }
  const backupResult = await input.readCurrent(input.backup)
  if (!backupResult.ok) return backupResult.message
  const backup = backupResult.file
  if (!backup.exists) return "The protected backup was not created."
  if (backup.hash !== input.originalHash) return "The protected backup hash does not match the original content."
  const acl = input.native.sameDacl(input.target, input.backup)
  if (!acl.ok) return `DACL comparison failed with Win32 error ${acl.win32Error}.`
  if (!acl.matches) return "The target DACL differs from the original backup DACL."
  return null
}

type CreatedFileOwnership =
  | { kind: "owned" }
  | { kind: "replaced" }
  | { kind: "absent" }
  | { kind: "unreadable"; message: string }

async function createdFileOwnership(
  pathname: string,
  createdIdentity: FileIdentity | null,
  readOptions: FileReadOptions,
): Promise<CreatedFileOwnership> {
  const current = await readFileIdentity(pathname, readOptions)
  if (!current.ok) {
    if (current.notFound) return { kind: "absent" }
    return { kind: "unreadable", message: current.message }
  }
  if (createdIdentity !== null && current.identity === createdIdentity) return { kind: "owned" }
  return { kind: "replaced" }
}

async function createdVerificationFailure(input: {
  targetPath: string
  createdIdentity: FileIdentity | null
  readOptions: FileReadOptions
  readFailureMessage: string | null
}): Promise<PersistResult> {
  const ownership = await createdFileOwnership(input.targetPath, input.createdIdentity, input.readOptions)
  if (ownership.kind === "unreadable") {
    return failed(input.targetPath, "read", ownership.message, null, null, true)
  }
  let message: string
  if (input.readFailureMessage !== null) {
    if (ownership.kind === "replaced") {
      message = `${input.readFailureMessage} The external file was kept; recovery is required.`
    } else if (ownership.kind === "owned") {
      message = `${input.readFailureMessage} The new configuration was kept; recovery is required.`
    } else {
      message = input.readFailureMessage
    }
  } else if (ownership.kind === "replaced") {
    message = "The new configuration changed on disk during verification. The external file was kept; recovery is required."
  } else if (ownership.kind === "owned") {
    message = "The new configuration hash does not match the written content. The file was kept; recovery is required."
  } else {
    message = "The new configuration disappeared during verification."
  }
  return failed(input.targetPath, "verify", message, null, null, true)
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
