import { afterEach, describe, expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { acquireLock, LockTimeoutError, readLock, type LockHandle } from "../src/lock.ts"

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

  test("does not reclaim an old lock held by a live process on the same host", async () => {
    const lockPath = await fixture()
    let clock = 1_000_000
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 111, host: "test", token: "live-holder", createdAt: clock - 10 * 60_000 }),
      "utf8",
    )
    await expect(
      acquireLock(lockPath, {
        pid: 222,
        host: "test",
        token: "contender",
        staleMs: 1_000,
        timeoutMs: 100,
        pollMs: 10,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        isProcessAlive: (pid) => pid === 111,
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError)
    const record = await readLock(lockPath)
    expect(record?.token).toBe("live-holder")
    expect(record?.pid).toBe(111)
    const dir = path.dirname(lockPath)
    expect((await readdir(dir)).filter((name) => name.endsWith(".quarantine"))).toEqual([])
  })

  test("recovers a lock older than the stale window even when the process is unknown", async () => {
    const lockPath = await fixture()
    const old = Date.now() - 10 * 60_000
    await writeFile(lockPath, JSON.stringify({ pid: 1, host: "remote", token: "stale", createdAt: old }), "utf8")
    const lock = await acquireLock(lockPath, { staleMs: 1_000, timeoutMs: 50, sleep: async () => {} })
    expect((await readLock(lockPath))?.token).not.toBe("stale")
    await lock.release()
  })

  test("keeps waiting on a fresh lock from another host", async () => {
    const lockPath = await fixture()
    let clock = 1_000_000
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 1, host: "remote", token: "remote-holder", createdAt: clock }),
      "utf8",
    )
    await expect(
      acquireLock(lockPath, {
        pid: 222,
        host: "test",
        token: "contender",
        staleMs: 1_000,
        timeoutMs: 100,
        pollMs: 10,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
        isProcessAlive: () => true,
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError)
    expect((await readLock(lockPath))?.token).toBe("remote-holder")
  })

  test("recovers an old unreadable lock using its file age", async () => {
    const lockPath = await fixture()
    await writeFile(lockPath, "{not json", "utf8")
    const old = new Date(Date.now() - 10 * 60_000)
    await utimes(lockPath, old, old)
    const lock = await acquireLock(lockPath, {
      pid: 222,
      host: "test",
      token: "contender",
      staleMs: 1_000,
      timeoutMs: 50,
      sleep: async () => {},
    })
    expect((await readLock(lockPath))?.token).toBe("contender")
    await lock.release()
  })

  test("keeps waiting on a fresh unreadable lock", async () => {
    const lockPath = await fixture()
    await writeFile(lockPath, "{not json", "utf8")
    let clock = Date.now()
    await expect(
      acquireLock(lockPath, {
        pid: 222,
        host: "test",
        token: "contender",
        staleMs: 1_000,
        timeoutMs: 100,
        pollMs: 10,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms
        },
      }),
    ).rejects.toBeInstanceOf(LockTimeoutError)
    expect((await readFile(lockPath, "utf8"))).toBe("{not json")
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

  test("stale reclamation restores a fresh lock created after inspection", async () => {
    const lockPath = await fixture()
    let clock = 1_000_000
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 111, host: "test", token: "stale", createdAt: clock }),
      "utf8",
    )
    let injected = false
    const contender = acquireLock(lockPath, {
      pid: 222,
      host: "test",
      token: "contender",
      staleMs: 1_000,
      timeoutMs: 50,
      pollMs: 10,
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      isProcessAlive: () => {
        if (!injected) {
          injected = true
          writeFileSync(
            lockPath,
            JSON.stringify({ pid: 333, host: "remote", token: "successor", createdAt: clock }),
            "utf8",
          )
        }
        return false
      },
    })
    await expect(contender).rejects.toBeInstanceOf(LockTimeoutError)
    expect(injected).toBe(true)
    expect((await readLock(lockPath))?.token).toBe("successor")
  })

  test("release never deletes a successor lock installed while releasing", async () => {
    const lockPath = await fixture()
    const first = await acquireLock(lockPath, { pid: 111, host: "test", token: "first" })
    const originalParse = JSON.parse
    let swapped = false
    // Install a successor lock after release reads its own record, simulating a concurrent reclaim.
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      const parsed = originalParse(text, reviver)
      if (!swapped && (parsed as { token?: string } | null)?.token === "first") {
        swapped = true
        writeFileSync(
          lockPath,
          JSON.stringify({ pid: 222, host: "test", token: "second", createdAt: Date.now() }),
          "utf8",
        )
      }
      return parsed
    }) as typeof JSON.parse
    try {
      await first.release()
    } finally {
      JSON.parse = originalParse
    }
    expect(swapped).toBe(true)
    expect((await readLock(lockPath))?.token).toBe("second")
  })

  test("release restores a successor lock that reclaimed the path", async () => {
    const lockPath = await fixture()
    const dir = path.dirname(lockPath)
    const first = await acquireLock(lockPath, { pid: 111, host: "test", token: "first" })
    await rm(lockPath)
    const second = await acquireLock(lockPath, { pid: 222, host: "test", token: "second" })
    await first.release()
    expect((await readLock(lockPath))?.token).toBe("second")
    expect(await readdir(dir)).toEqual([path.basename(lockPath)])
    await second.release()
    expect(await readdir(dir)).toEqual([])
  })

  test("two concurrent waiters on one stale lock keep only the winner's lock", async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const lockPath = await fixture()
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 111, host: "test", token: "stale", createdAt: Date.now() }),
        "utf8",
      )
      const outcomes = await Promise.allSettled([
        acquireLock(lockPath, {
          pid: 222,
          host: "test",
          token: "waiter-a",
          timeoutMs: 50,
          pollMs: 5,
          isProcessAlive: (pid) => pid !== 111,
        }),
        acquireLock(lockPath, {
          pid: 333,
          host: "test",
          token: "waiter-b",
          timeoutMs: 50,
          pollMs: 5,
          isProcessAlive: (pid) => pid !== 111,
        }),
      ])
      const fulfilled = outcomes.filter((outcome): outcome is PromiseFulfilledResult<LockHandle> => outcome.status === "fulfilled")
      const rejected = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)
      expect(rejected[0]!.reason).toBeInstanceOf(LockTimeoutError)
      const winnerToken = outcomes[0]?.status === "fulfilled" ? "waiter-a" : "waiter-b"
      expect((await readLock(lockPath))?.token).toBe(winnerToken)
      await fulfilled[0]!.value.release()
      expect(await readLock(lockPath)).toBeNull()
    }
  })
})
