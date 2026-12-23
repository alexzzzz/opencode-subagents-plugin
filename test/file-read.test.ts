import { describe, expect, test } from "bun:test"
import { formatFileIdentity, readFileIdentity, type FileStatInfo } from "../src/file-read.ts"

describe("file identity reads", () => {
  test("returns the formatted identity from the stat adapter", async () => {
    const result = await readFileIdentity("target.jsonc", {
      stat: async () => ({ dev: 12n, ino: 34n }),
    })
    expect(result).toEqual({ ok: true, identity: formatFileIdentity(12n, 34n) })
    expect(result.ok && result.identity).toBe("12:34")
  })

  test("reports an absent file without retrying", async () => {
    let attempts = 0
    const delays: number[] = []
    const result = await readFileIdentity("missing.jsonc", {
      stat: async () => {
        attempts++
        throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" })
      },
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.notFound).toBe(true)
    expect(result.code).toBe("ENOENT")
    expect(result.attempts).toBe(1)
    expect(attempts).toBe(1)
    expect(delays).toEqual([])
  })

  test("retries sharing and permission errors with the read delays and then succeeds", async () => {
    const errors = [
      Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }),
      Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }),
      Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }),
    ]
    let calls = 0
    const delays: number[] = []
    const stat = async (): Promise<FileStatInfo> => {
      const error = errors[calls]
      calls++
      if (error !== undefined) throw error
      return { dev: 7n, ino: 9n }
    }
    const result = await readFileIdentity("target.jsonc", {
      stat,
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    expect(result).toEqual({ ok: true, identity: "7:9" })
    expect(calls).toBe(5)
    expect(delays).toEqual([50, 100, 200, 400])
  })

  test("returns a structured unreadable failure after the retry budget", async () => {
    let calls = 0
    const delays: number[] = []
    const result = await readFileIdentity("target.jsonc", {
      stat: async () => {
        calls++
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" })
      },
      sleep: async (ms) => {
        delays.push(ms)
      },
    })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.notFound).toBe(false)
    expect(result.code).toBe("EBUSY")
    expect(result.attempts).toBe(5)
    expect(result.message).toContain("EBUSY")
    expect(result.message).toContain("5 attempts")
    expect(calls).toBe(5)
    expect(delays).toEqual([50, 100, 200, 400])
  })
})
