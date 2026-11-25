import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { acquireLock, LockTimeoutError, readLock } from "../src/lock.ts"

const dirs: string[] = []

async function fixture(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "subagents-lock-"))
  dirs.push(dir)
  return path.join(dir, "opencode.jsonc.subagents.lock")
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("configuration lock", () => {
  test("acquires and releases a lock with a PID and timestamp", async () => {
    const lockPath = await fixture()
    const lock = await acquireLock(lockPath, { pid: 1234, host: "test", token: "token-a" })
    const record = await readLock(lockPath)
    expect(record?.pid).toBe(1234)
    expect(record?.host).toBe("test")
    expect(record?.token).toBe("token-a")
    expect(record?.createdAt).toBeNumber()
    await lock.release()
    expect(await readLock(lockPath)).toBeNull()
  })

  test("recovers a stale lock from a dead process on the same host", async () => {
    const lockPath = await fixture()
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999999, host: "test", token: "stale", createdAt: Date.now() }),
      "utf8",
    )
    const lock = await acquireLock(lockPath, {
      host: "test",
      isProcessAlive: () => false,
      timeoutMs: 50,
      sleep: async () => {},
    })
    expect((await readLock(lockPath))?.token).not.toBe("stale")
    await lock.release()
  })

  test("recovers a lock older than the stale window even when the process is unknown", async () => {
    const lockPath = await fixture()
    const old = Date.now() - 10 * 60_000
    await writeFile(lockPath, JSON.stringify({ pid: 1, host: "remote", token: "stale", createdAt: old }), "utf8")
    const lock = await acquireLock(lockPath, { staleMs: 1_000, timeoutMs: 50, sleep: async () => {} })
    await lock.release()
  })

  test("times out while a live lock is held", async () => {
    const lockPath = await fixture()
    const first = await acquireLock(lockPath, { pid: 111, host: "test", token: "first" })
    let now = 0
    const started = performance.now()
    await expect(
      acquireLock(lockPath, {
        host: "test",
        timeoutMs: 120,
        pollMs: 20,
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
        isProcessAlive: () => true,
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError)
    expect(performance.now() - started).toBeLessThan(2_000)
    await first.release()
  })

  test("a released token never deletes another process's lock", async () => {
    const lockPath = await fixture()
    const first = await acquireLock(lockPath, { pid: 111, host: "test", token: "first" })
    await first.release()
    const second = await acquireLock(lockPath, { pid: 222, host: "test", token: "second" })
    const record = await readLock(lockPath)
    expect(record?.token).toBe("second")
    await second.release()
    expect((await readFile(lockPath, "utf8").catch(() => null))).toBeNull()
  })
})
