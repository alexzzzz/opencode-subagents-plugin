export type PublishRunResult = {
  status: number | null
  stdout?: string | null
  stderr?: string | null
  error?: Error
}

export type PublishRunOptions = {
  capture?: boolean
  allowFail?: boolean
}

export type PublishFetchResponse = {
  status: number
  ok: boolean
  json(): Promise<unknown>
}

export type PublishOptions = {
  bump?: string
  cwd?: string
  env?: Record<string, string | undefined>
  platform?: string
  tempRoot?: string
  now?: () => Date
  stamp?: string
  run?: (command: string, args: string[], options?: PublishRunOptions) => PublishRunResult
  fetch?: (url: string, init?: { signal?: AbortSignal }) => Promise<PublishFetchResponse>
  log?: (...args: unknown[]) => void
  error?: (...args: unknown[]) => void
}

export type PublishResult = {
  exitCode: number
  error: string | null
  name: string | null
  version: string | null
  bumped: boolean
}

export function publishRegistry(options?: PublishOptions): Promise<PublishResult>
