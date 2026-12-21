export type FailedOperationKind = "save" | "remove" | "load"

export type FailedOperation = Readonly<{
  kind: FailedOperationKind
  message: string
  targetPath: string | null
}>

export function failurePath(resultPath: string | null | undefined, fallback: string | null = null): string | null {
  if (typeof resultPath === "string" && resultPath.length > 0) return resultPath
  if (typeof fallback === "string" && fallback.length > 0) return fallback
  return null
}

export function beginOperation(): null {
  return null
}

export function recordFailure(
  kind: FailedOperationKind,
  message: string,
  targetPath: string | null = null,
): FailedOperation {
  return Object.freeze({ kind, message, targetPath })
}

export function failureTitle(failure: FailedOperation | null): string {
  if (failure === null) return "Operation failed"
  if (failure.kind === "save") return "Save failed"
  if (failure.kind === "remove") return "Removal failed"
  return "Load failed"
}

export function failureSaveRetryEnabled(failure: FailedOperation | null, canSave: boolean): boolean {
  return failure?.kind === "save" && canSave
}

export type FailureHintOptions = Readonly<{
  retrySave: boolean
  busy: boolean
}>

export function failureHint(failure: FailedOperation | null, options: FailureHintOptions): string {
  if (failure === null) return "Press Esc to close this message."
  if (failure.kind === "load") return "The configuration could not be loaded. Press Esc to try loading again."
  const base = "The target was left unchanged or is recoverable from its protected backup."
  if (failure.kind === "remove") return `${base} Press Esc to close this message.`
  if (options.retrySave) return `${base} Press Ctrl+S to retry after fixing the cause, or Esc to close this message.`
  if (options.busy) return base
  return `${base} Press Esc to close this message.`
}

export function loadRetryOnClose(failure: FailedOperation | null): boolean {
  return failure?.kind === "load"
}
