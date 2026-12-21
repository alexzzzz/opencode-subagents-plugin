export type FailedOperationKind = "save" | "remove" | "load"

export type FailedOperation = Readonly<{
  kind: FailedOperationKind
  message: string
  targetPath: string | null
}>

export type FailureResult =
  | Readonly<{ status: "read-only"; path: string; reason: string }>
  | Readonly<{ status: "conflict"; path: string; message: string }>
  | Readonly<{ status: "failed"; path: string; stage: string; message: string }>

export type FailureHintOptions = Readonly<{
  retrySave: boolean
  busy: boolean
}>

type FailureDescriptor = Readonly<{
  title: string
  retrySave: boolean
  retryLoadOnClose: boolean
  hint: (options: FailureHintOptions) => string
}>

const TARGET_REASSURANCE = "The target was left unchanged or is recoverable from its protected backup."
const CLOSE_HINT = "Press Esc to close this message."

function saveHint(options: FailureHintOptions): string {
  if (options.retrySave) {
    return `${TARGET_REASSURANCE} Press Ctrl+S to retry after fixing the cause, or Esc to close this message.`
  }
  if (options.busy) return TARGET_REASSURANCE
  return `${TARGET_REASSURANCE} ${CLOSE_HINT}`
}

const FAILURE_DESCRIPTORS: Record<FailedOperationKind, FailureDescriptor> = {
  save: {
    title: "Save failed",
    retrySave: true,
    retryLoadOnClose: false,
    hint: saveHint,
  },
  remove: {
    title: "Removal failed",
    retrySave: false,
    retryLoadOnClose: false,
    hint: () => `The agent was not removed. ${TARGET_REASSURANCE} ${CLOSE_HINT}`,
  },
  load: {
    title: "Load failed",
    retrySave: false,
    retryLoadOnClose: true,
    hint: () => "The configuration could not be loaded. Press Esc to try loading again.",
  },
}

export function failurePath(resultPath: string | null | undefined, fallback: string | null = null): string | null {
  if (typeof resultPath === "string" && resultPath.length > 0) return resultPath
  if (typeof fallback === "string" && fallback.length > 0) return fallback
  return null
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function recordFailure(
  kind: FailedOperationKind,
  message: string,
  targetPath: string | null = null,
): FailedOperation {
  return Object.freeze({ kind, message, targetPath })
}

export function recordResultFailure(
  kind: FailedOperationKind,
  result: FailureResult,
  fallbackPath: string | null = null,
): FailedOperation {
  const targetPath = failurePath(result.path, fallbackPath)
  if (result.status === "read-only") return recordFailure(kind, result.reason, targetPath)
  if (result.status === "conflict") return recordFailure(kind, result.message, targetPath)
  return recordFailure(kind, `${result.stage}: ${result.message}`, targetPath)
}

export function failureTitle(failure: FailedOperation | null): string {
  if (failure === null) return "Operation failed"
  return FAILURE_DESCRIPTORS[failure.kind].title
}

export function failureSaveRetryEnabled(failure: FailedOperation | null, canSave: boolean): boolean {
  return failure !== null && FAILURE_DESCRIPTORS[failure.kind].retrySave && canSave
}

export function failureHint(failure: FailedOperation | null, options: FailureHintOptions): string {
  if (failure === null) return CLOSE_HINT
  return FAILURE_DESCRIPTORS[failure.kind].hint(options)
}

export function loadRetryOnClose(failure: FailedOperation | null): boolean {
  return failure !== null && FAILURE_DESCRIPTORS[failure.kind].retryLoadOnClose
}
