import { afterEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, rmSync, statSync, writeFileSync } from "node:fs"
import { mkdtemp as mkdtempAsync, readdir, readFile, rm as rmAsync, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { backupPathFor, listBackups } from "../src/backups.ts"
import { formatFileIdentity } from "../src/file-read.ts"
import { sha256Text } from "../src/hash.ts"
import { acquireLock, lockPathFor } from "../src/lock.ts"
import { persistProfile, persistRemove, type PersistOptions } from "../src/persist.ts"
import { applyAgentEdit, parseJsoncStrict } from "../src/jsonc.ts"
import type { NativeHelper } from "../src/native.ts"
import type { AgentProfile } from "../src/types.ts"

const base = `{
  // keep me
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "system": "Old prompt",
      "permissions": [{ "action": "edit", "resource": "*", "effect": "ask" }],
    },
  },
}
`

const nextProfile: AgentProfile = {
  id: "reviewer",
  description: "New description",
  model: null,
  system: "New prompt",
  permissions: [{ action: "edit", resource: "*", effect: "allow" }],
}

type FakeOptions = {
  script?: number[]
  onReplace?: (target: string) => void
  onWrite?: (pathname: string) => void
  daclMatches?: boolean
  backupContent?: string
  skipBackup?: boolean
  writeError?: number
  writeContent?: string
}

type FakeNative = NativeHelper & {
  attempts: number
  delays: number[]
  lastTemporary: string | null
}

function fakeNative(options: FakeOptions = {}): FakeNative {
  const script = [...(options.script ?? [])]
  const fake: FakeNative = {
    attempts: 0,
    delays: [],
    lastTemporary: null,
    writeTemporary(pathname, data) {
      fake.lastTemporary = pathname
      options.onWrite?.(pathname)
      if (options.writeError !== undefined) return { ok: false, win32Error: options.writeError }
      try {
        writeFileSync(pathname, options.writeContent ?? data, { flag: "wx" })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EEXIST") return { ok: false, win32Error: 80 }
        if (code === "ENOENT") return { ok: false, win32Error: 3 }
        if (code === "EACCES" || code === "EPERM") return { ok: false, win32Error: 5 }
        throw error
      }
      return { ok: true, win32Error: 0, identity: identityFor(pathname) }
    },
    replaceFile(target, temporary, backup) {
      fake.attempts++
      options.onReplace?.(target)
      const code = script.shift()
      if (code !== undefined) return { ok: false, win32Error: code }
      if (!options.skipBackup) {
        if (options.backupContent !== undefined) writeFileSync(backup, options.backupContent)
        else copyFileSync(target, backup)
      }
      copyFileSync(temporary, target)
      rmSync(temporary, { force: true })
      return { ok: true, win32Error: 0 }
    },
    sameDacl() {
      return { ok: true, matches: options.daclMatches ?? true, win32Error: 0 }
    },
  }
  return fake
}

function identityFor(pathname: string): string {
  const info = statSync(pathname, { bigint: true })
  return formatFileIdentity(info.dev, info.ino)
}

const dirs: string[] = []

async function fixture(text = base): Promise<{ dir: string; target: string }> {
  const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-"))
  dirs.push(dir)
  const target = path.join(dir, "opencode.jsonc")
  await writeFile(target, text, "utf8")
  return { dir, target }
}

function options(native: NativeHelper | null, overrides: Partial<PersistOptions> = {}): PersistOptions {
  return {
    native,
    now: () => new Date("2026-11-25T12:00:00Z"),
    random: () => "abc123",
    sleep: async (ms) => {
      const fake = native as FakeNative | null
      fake?.delays.push(ms)
    },
    lockTimeoutMs: 500,
    ...overrides,
  }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rmAsync(dir, { recursive: true, force: true })))
})

describe("save transaction", () => {
  test("writes only the intended JSONC paths, keeps a backup, and verifies hashes", async () => {
    const { target } = await fixture()
    const native = fakeNative()
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("committed")
    if (result.status !== "committed") return
    expect(result.changed).toBe(true)
    expect(result.created).toBe(false)
    expect(await readFile(target, "utf8")).toContain("New description")
    expect(await readFile(target, "utf8")).toContain("// keep me")
    expect(result.backupPath).not.toBeNull()
    expect(await readFile(result.backupPath!, "utf8")).toBe(base)
    expect(native.attempts).toBe(1)
  })

  test("reports an identical save as unchanged without taking the lock or writing", async () => {
    const text = `{
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "system": "Old prompt"
    }
  }
}
`
    const { target } = await fixture(text)
    const held = await acquireLock(lockPathFor(target), { pid: process.pid, host: "test", token: "held" })
    const native = fakeNative()
    try {
      const result = await persistProfile(
        {
          targetPath: target,
          baseHash: sha256Text(text),
          profile: {
            id: "reviewer",
            description: "Old description",
            model: null,
            system: "Old prompt",
            permissions: [],
          },
          originalId: "reviewer",
        },
        options(native, { lockTimeoutMs: 30 }),
      )
      expect(result.status).toBe("committed")
      if (result.status !== "committed") return
      expect(result.changed).toBe(false)
      expect(result.hash).toBe(sha256Text(text))
      expect(result.backupPath).toBeNull()
      expect(native.attempts).toBe(0)
      expect(await readFile(target, "utf8")).toBe(text)
    } finally {
      await held.release()
    }
  })

  test("aborts before writing when the base hash does not match", async () => {
    const { target } = await fixture()
    const native = fakeNative()
    const result = await persistProfile(
      { targetPath: target, baseHash: "wrong", profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("conflict")
    expect(await readFile(target, "utf8")).toBe(base)
    expect(native.attempts).toBe(0)
  })

  test("detects an external edit made between the read and the replacement", async () => {
    const { target } = await fixture()
    const native = fakeNative({
      script: [32],
      onReplace: () => writeFileSync(target, "external"),
    })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("conflict")
    expect(await readFile(target, "utf8")).toBe("external")
  })

  test("retries sharing and lock violations with 50, 100, 200, and 400 ms delays", async () => {
    const { target } = await fixture()
    const native = fakeNative({ script: [32, 33] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("committed")
    expect(native.attempts).toBe(3)
    expect(native.delays).toEqual([50, 100])
  })

  test("stops after five attempts and leaves the target unchanged", async () => {
    const { dir, target } = await fixture()
    const native = fakeNative({ script: [32, 32, 32, 32, 32] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("replace")
    expect(result.recoveryRequired).toBe(false)
    expect(native.attempts).toBe(5)
    expect(native.delays).toEqual([50, 100, 200, 400])
    expect(await readFile(target, "utf8")).toBe(base)
    expect(native.lastTemporary).not.toBeNull()
    expect(existsSync(native.lastTemporary!)).toBe(false)
    expect(await readdir(dir)).toEqual(["opencode.jsonc"])
  })

  test("retries resource-busy target reads with 50, 100, 200, and 400 ms delays and then commits", async () => {
    const { target } = await fixture()
    const native = fakeNative()
    const failures = [
      { code: "EBUSY", message: "EBUSY: resource busy or locked" },
      { code: "EPERM", message: "EPERM: operation not permitted" },
      { code: undefined, message: "resource busy or locked" },
      { code: "EBUSY", message: "EBUSY: resource busy or locked" },
    ]
    let readCalls = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native, {
        readFile: async (pathname) => {
          const failure = failures[readCalls]
          readCalls++
          if (failure !== undefined) {
            const error = new Error(failure.message) as NodeJS.ErrnoException
            if (failure.code !== undefined) error.code = failure.code
            throw error
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("committed")
    expect(native.delays).toEqual([50, 100, 200, 400])
    expect(await readFile(target, "utf8")).toContain("New description")
  })

  test("returns a structured failure after read retries exhaust and cleans up the lock and temporary file", async () => {
    const { dir, target } = await fixture()
    const native = fakeNative()
    let targetReads = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native, {
        readFile: async (pathname) => {
          if (pathname === target) {
            targetReads++
            if (targetReads >= 3) {
              const error = new Error(`EBUSY: resource busy or locked, open '${pathname}'`) as NodeJS.ErrnoException
              error.code = "EBUSY"
              throw error
            }
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("read")
    expect(result.win32Error).toBeNull()
    expect(result.message).toContain("EBUSY")
    expect(result.message).toContain("5 attempts")
    expect(native.delays).toEqual([50, 100, 200, 400])
    expect(await readFile(target, "utf8")).toBe(base)
    expect(await readdir(dir)).toEqual(["opencode.jsonc"])
  })

  test("retries a sharing violation during post-replacement verification reads", async () => {
    const { target } = await fixture()
    const native = fakeNative()
    let targetReads = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native, {
        readFile: async (pathname) => {
          if (pathname === target) {
            targetReads++
            if (targetReads === 4) {
              const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException
              error.code = "EBUSY"
              throw error
            }
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("committed")
    expect(native.delays).toEqual([50])
  })

  test("does not retry access denied or security-product blocks", async () => {
    for (const code of [5, 225, 226]) {
      const { dir, target } = await fixture()
      const native = fakeNative({ script: [code] })
      const result = await persistProfile(
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
        options(native),
      )
      expect(result.status).toBe("failed")
      if (result.status !== "failed") continue
      expect(result.recoveryRequired).toBe(false)
      expect(native.attempts).toBe(1)
      expect(await readFile(target, "utf8")).toBe(base)
      expect(native.lastTemporary).not.toBeNull()
      expect(existsSync(native.lastTemporary!)).toBe(false)
      expect(await readdir(dir)).toEqual(["opencode.jsonc"])
    }
  })

  test("preserves the temporary file when 1175 and 1176 exhaust retries", async () => {
    const expected = applyAgentEdit({ text: base, profile: nextProfile, originalId: "reviewer" }).text
    for (const code of [1175, 1176]) {
      const { dir, target } = await fixture()
      const unrelated = path.join(dir, "keep.txt")
      await writeFile(unrelated, "keep me", "utf8")
      const native = fakeNative({ script: [code, code, code, code, code] })
      const result = await persistProfile(
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
        options(native),
      )
      expect(result.status).toBe("failed")
      if (result.status !== "failed") return
      expect(result.stage).toBe("replace")
      expect(result.win32Error).toBe(code)
      expect(result.recoveryRequired).toBe(true)
      expect(result.message).toBe(`ReplaceFileW reported Win32 error ${code}; target, temporary, and backup state must be inspected.`)
      expect(result.backupPath).toBe(backupPathFor(target, new Date("2026-11-25T12:00:00Z"), "abc123"))
      expect(native.attempts).toBe(5)
      expect(native.delays).toEqual([50, 100, 200, 400])
      expect(await readFile(target, "utf8")).toBe(base)
      expect(await readFile(unrelated, "utf8")).toBe("keep me")
      expect(native.lastTemporary).not.toBeNull()
      expect(path.dirname(native.lastTemporary!)).toBe(dir)
      expect(existsSync(native.lastTemporary!)).toBe(true)
      expect(await readFile(native.lastTemporary!, "utf8")).toBe(expected)
      expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc", path.basename(native.lastTemporary!)])
    }
  })

  test("keeps recovery state and the temporary file when a target read fails after 1175 or 1176", async () => {
    const expected = applyAgentEdit({ text: base, profile: nextProfile, originalId: "reviewer" }).text
    for (const code of [1175, 1176]) {
      const { target } = await fixture()
      const native = fakeNative({ script: [code] })
      let reads = 0
      const result = await persistProfile(
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
        options(native, {
          readFile: async (pathname) => {
            reads++
            if (reads >= 4) {
              const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException
              error.code = "EBUSY"
              throw error
            }
            return readFile(pathname)
          },
        }),
      )
      expect(result.status).toBe("failed")
      if (result.status !== "failed") return
      expect(result.stage).toBe("replace")
      expect(result.win32Error).toBe(code)
      expect(result.recoveryRequired).toBe(true)
      expect(result.message).toBe(`ReplaceFileW reported Win32 error ${code}; target, temporary, and backup state must be inspected.`)
      expect(native.attempts).toBe(1)
      expect(await readFile(target, "utf8")).toBe(base)
      expect(native.lastTemporary).not.toBeNull()
      expect(existsSync(native.lastTemporary!)).toBe(true)
      expect(await readFile(native.lastTemporary!, "utf8")).toBe(expected)
    }
  })

  test("routes 1177 to recovery and preserves the temporary file", async () => {
    const { target } = await fixture()
    const native = fakeNative({ script: [1177] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("recovery")
    expect(result.win32Error).toBe(1177)
    expect(result.recoveryRequired).toBe(true)
    expect(result.message).toContain("1177")
    expect(await readFile(target, "utf8")).toBe(base)
    expect(native.lastTemporary).not.toBeNull()
    expect(existsSync(native.lastTemporary!)).toBe(true)
    expect(await readFile(native.lastTemporary!, "utf8")).toContain("New description")
  })

  test("fails a DACL mismatch after commit and keeps the backup", async () => {
    const { target } = await fixture()
    const native = fakeNative({ daclMatches: false })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.backupPath).not.toBeNull()
    expect(await readFile(result.backupPath!, "utf8")).toBe(base)
    expect(await readFile(target, "utf8")).toContain("New description")
  })

  test("fails when the backup hash does not match the original", async () => {
    const { target } = await fixture()
    const native = fakeNative({ backupContent: "wrong" })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.message).toContain("backup hash")
  })

  test("fails before replacement when the protected temporary file cannot be created", async () => {
    const { target } = await fixture()
    const native = fakeNative({ writeError: 5 })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("temporary")
    expect(await readFile(target, "utf8")).toBe(base)
  })

  test("creates a new configuration file exclusively at the target without a backup", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-new-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const native = fakeNative()
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native),
    )
    expect(result.status).toBe("committed")
    if (result.status !== "committed") return
    expect(result.created).toBe(true)
    expect(result.backupPath).toBeNull()
    const written = await readFile(target, "utf8")
    expect(written).toContain("New description")
    expect(result.hash).toBe(sha256Text(written))
    expect(native.lastTemporary).toBe(target)
    expect(native.attempts).toBe(0)
    expect(await readdir(dir)).toEqual(["opencode.jsonc"])
  })

  test("returns conflict and keeps external content when the new target appears before creation", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-race-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const external = '{"external":true}\n'
    const native = fakeNative({
      onWrite: (pathname) => {
        if (pathname === target) writeFileSync(target, external, "utf8")
      },
    })
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native),
    )
    expect(result).toEqual({
      status: "conflict",
      path: target,
      expectedHash: null,
      currentHash: sha256Text(external),
      message: "The configuration changed on disk after this edit session started.",
    })
    expect(await readFile(target, "utf8")).toBe(external)
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc"])
  })

  test("reports a failed exclusive creation without deleting unrelated files", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-create-fail-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const native = fakeNative({ writeError: 5 })
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("publish")
    expect(result.win32Error).toBe(5)
    expect(result.backupPath).toBeNull()
    expect(result.recoveryRequired).toBe(false)
    expect(result.message).toBe("Exclusive protected creation of the new configuration failed with Win32 error 5.")
    expect(existsSync(target)).toBe(false)
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect(await readdir(dir)).toEqual(["keep.txt"])
  })

  test("keeps an external replacement made before verification and reports recovery required", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-external-verify-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const external = '{"external":true}\n'
    const native = fakeNative()
    let targetReads = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native, {
        readFile: async (pathname) => {
          if (pathname === target) {
            targetReads++
            if (targetReads === 3) {
              rmSync(target, { force: true })
              writeFileSync(target, external, "utf8")
            }
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.recoveryRequired).toBe(true)
    expect(result.backupPath).toBeNull()
    expect(result.message).toBe(
      "The new configuration changed on disk during verification. The external file was kept; recovery is required.",
    )
    expect(await readFile(target, "utf8")).toBe(external)
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc"])
  })

  test("keeps an external replacement when the verification read fails", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-external-read-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const external = '{"external":true}\n'
    const native = fakeNative()
    let targetReads = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native, {
        readFile: async (pathname) => {
          if (pathname === target) {
            targetReads++
            if (targetReads === 3) {
              rmSync(target, { force: true })
              writeFileSync(target, external, "utf8")
              const error = new Error("EIO: i/o error") as NodeJS.ErrnoException
              error.code = "EIO"
              throw error
            }
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.recoveryRequired).toBe(true)
    expect(result.backupPath).toBeNull()
    expect(result.message).toContain("EIO")
    expect(result.message).toContain("The external file was kept; recovery is required.")
    expect(await readFile(target, "utf8")).toBe(external)
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc"])
  })

  test("keeps an in-place external overwrite made before verification and reports recovery required", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-inplace-verify-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const external = '{"external":true}\n'
    const native = fakeNative()
    let targetReads = 0
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native, {
        readFile: async (pathname) => {
          if (pathname === target) {
            targetReads++
            if (targetReads === 3) {
              // Overwrite the created file in place: its dev:ino identity stays the same.
              writeFileSync(target, external, "utf8")
            }
          }
          return readFile(pathname)
        },
      }),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.recoveryRequired).toBe(true)
    expect(result.backupPath).toBeNull()
    expect(result.message).not.toContain("left unchanged")
    expect(result.message).toContain("recovery is required")
    expect(await readFile(target, "utf8")).toBe(external)
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc"])
  })

  test("keeps the new configuration when its hash differs from the written content", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-verify-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const unrelated = path.join(dir, "keep.txt")
    await writeFile(unrelated, "keep me", "utf8")
    const native = fakeNative({ writeContent: "{}" })
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("verify")
    expect(result.recoveryRequired).toBe(true)
    expect(result.message).toBe("The new configuration hash does not match the written content. The file was kept; recovery is required.")
    expect(await readFile(target, "utf8")).toBe("{}")
    expect(await readFile(unrelated, "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["keep.txt", "opencode.jsonc"])
  })

  test("retries identity reads after creation and returns a structured read failure when unreadable", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-identity-read-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const native = fakeNative({ writeContent: "{}" })
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null },
      options(native, {
        statFile: async () => {
          const error = new Error("EBUSY: resource busy or locked") as NodeJS.ErrnoException
          error.code = "EBUSY"
          throw error
        },
      }),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("read")
    expect(result.win32Error).toBeNull()
    expect(result.recoveryRequired).toBe(true)
    expect(result.message).toContain("EBUSY")
    expect(result.message).toContain("5 attempts")
    expect(native.delays).toEqual([50, 100, 200, 400])
    expect(await readFile(target, "utf8")).toBe("{}")
  })

  test("becomes read-only without the native helper", async () => {
    const { target } = await fixture()
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(null),
    )
    expect(result.status).toBe("read-only")
    expect(await readFile(target, "utf8")).toBe(base)
  })

  test("reports an edit failure without touching the target", async () => {
    const { target } = await fixture()
    const result = await persistProfile(
      {
        targetPath: target,
        baseHash: sha256Text(base),
        profile: nextProfile,
        originalId: "missing-agent",
      },
      options(fakeNative()),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("edit")
    expect(await readFile(target, "utf8")).toBe(base)
  })

  test("reports a lock timeout without writing", async () => {
    const { target } = await fixture()
    const held = await acquireLock(lockPathFor(target), { pid: process.pid, host: "test", token: "held" })
    try {
      const result = await persistProfile(
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
        options(fakeNative(), { lockTimeoutMs: 30 }),
      )
      expect(result.status).toBe("failed")
      if (result.status !== "failed") return
      expect(result.stage).toBe("lock")
      expect(await readFile(target, "utf8")).toBe(base)
    } finally {
      await held.release()
    }
  })

  test("returns the new backup path and leaves all existing backups for confirmed reload pruning", async () => {
    const { dir, target } = await fixture()
    const oldNames = [
      "opencode.jsonc.subagents-20260101T000000Z-a.bak",
      "opencode.jsonc.subagents-20260102T000000Z-b.bak",
      "opencode.jsonc.subagents-20260103T000000Z-c.bak",
    ]
    for (const name of oldNames) writeFileSync(path.join(dir, name), "old", "utf8")
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(fakeNative()),
    )
    expect(result.status).toBe("committed")
    if (result.status !== "committed") return
    expect(result.backupPath).not.toBeNull()
    expect(await readFile(result.backupPath!, "utf8")).toBe(base)
    const remaining = (await listBackups(target)).map((backup) => path.basename(backup)).sort()
    expect(remaining).toEqual([...oldNames, path.basename(result.backupPath!)].sort())
  })

  test("does not prune backups when replacement fails before replacing the target", async () => {
    const { dir, target } = await fixture()
    const oldNames = [
      "opencode.jsonc.subagents-20260101T000000Z-a.bak",
      "opencode.jsonc.subagents-20260102T000000Z-b.bak",
      "opencode.jsonc.subagents-20260103T000000Z-c.bak",
    ]
    for (const name of oldNames) writeFileSync(path.join(dir, name), "old", "utf8")
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(fakeNative({ writeError: 5 })),
    )
    expect(result.status).toBe("failed")
    const remaining = (await listBackups(target)).map((backup) => path.basename(backup)).sort()
    expect(remaining).toEqual([...oldNames].sort())
  })

  test("returns the reported backup after a clock rollback between saves without pruning", async () => {
    const { dir, target } = await fixture()
    const first = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: { ...nextProfile, description: "First" }, originalId: "reviewer" },
      options(fakeNative(), { now: () => new Date("2099-01-01T00:00:00Z"), random: () => "future" }),
    )
    expect(first.status).toBe("committed")
    if (first.status !== "committed") return
    expect(first.backupPath).not.toBeNull()
    const future = new Date("2099-01-01T00:00:00Z")
    await utimes(first.backupPath!, future, future)
    for (const name of [
      "opencode.jsonc.subagents-20990102T000000Z-b.bak",
      "opencode.jsonc.subagents-20990103T000000Z-c.bak",
    ]) {
      const full = path.join(dir, name)
      await writeFile(full, "old", "utf8")
      await utimes(full, future, future)
    }
    const second = await persistProfile(
      { targetPath: target, baseHash: first.hash, profile: { ...nextProfile, description: "Second" }, originalId: "reviewer" },
      options(fakeNative(), { now: () => new Date("2020-01-01T00:00:00Z"), random: () => "rolled" }),
    )
    expect(second.status).toBe("committed")
    if (second.status !== "committed") return
    expect(second.backupPath).not.toBeNull()
    expect(existsSync(second.backupPath!)).toBe(true)
    expect(await readFile(second.backupPath!, "utf8")).toContain('"description": "First"')
    const remaining = (await listBackups(target)).map((backup) => path.basename(backup))
    expect(remaining).toHaveLength(4)
    expect(remaining).toContain("opencode.jsonc.subagents-20200101T000000Z-rolled.bak")
    expect(remaining).toContain(path.basename(first.backupPath!))
  })

  test("round-trips commented permissions across description and single-rule saves on disk", async () => {
    const text = `{
  // global note
  "agents": {
    "reviewer": {
      "description": "Old description",
      "mode": "subagent",
      "permissions": [
        // first rule note
        { "action": "edit", "resource": "*", "effect": "ask" }, // beside first
        // second rule note
        { "action": "read", "resource": "src/**", "effect": "allow" }, // beside second
      ],
    },
  },
}
`
    const { target } = await fixture(text)
    const descriptionSave = await persistProfile(
      {
        targetPath: target,
        baseHash: sha256Text(text),
        profile: {
          id: "reviewer",
          description: "New description",
          model: null,
          system: "",
          permissions: [
            { action: "edit", resource: "*", effect: "ask" },
            { action: "read", resource: "src/**", effect: "allow" },
          ],
        },
        originalId: "reviewer",
      },
      options(fakeNative(), { now: () => new Date("2026-11-25T12:00:00Z"), random: () => "desc" }),
    )
    expect(descriptionSave.status).toBe("committed")
    if (descriptionSave.status !== "committed") return
    const afterDescription = await readFile(target, "utf8")
    expect(afterDescription).toBe(text.replace('"Old description"', '"New description"'))
    expect(afterDescription).toContain("// first rule note")
    expect(afterDescription).toContain("// beside first")
    expect(afterDescription).toContain("// second rule note")
    expect(afterDescription).toContain("// beside second")
    expect(await readFile(descriptionSave.backupPath!, "utf8")).toBe(text)

    const ruleSave = await persistProfile(
      {
        targetPath: target,
        baseHash: descriptionSave.hash,
        profile: {
          id: "reviewer",
          description: "New description",
          model: null,
          system: "",
          permissions: [
            { action: "edit", resource: "*", effect: "ask" },
            { action: "read", resource: "src/**", effect: "deny" },
          ],
        },
        originalId: "reviewer",
      },
      options(fakeNative(), { now: () => new Date("2026-11-25T12:01:00Z"), random: () => "rule" }),
    )
    expect(ruleSave.status).toBe("committed")
    if (ruleSave.status !== "committed") return
    const finalText = await readFile(target, "utf8")
    expect(finalText).toContain("// global note")
    expect(finalText).toContain("// first rule note")
    expect(finalText).toContain('{ "action": "edit", "resource": "*", "effect": "ask" }, // beside first')
    expect(finalText).toContain("// second rule note")
    expect(finalText).toContain('{ "action": "read", "resource": "src/**", "effect": "deny" }, // beside second')
    const parsed = parseJsoncStrict(finalText) as any
    expect(parsed.agents.reviewer.permissions).toEqual([
      { action: "edit", resource: "*", effect: "ask" },
      { action: "read", resource: "src/**", effect: "deny" },
    ])
    expect(await readFile(ruleSave.backupPath!, "utf8")).toBe(afterDescription)
  })

  test("uses a same-directory backup name with a non-config suffix", () => {
    const backup = backupPathFor("C:/config/opencode.jsonc", new Date("2026-11-25T12:00:00Z"), "abcd")
    expect(backup).toBe("C:/config/opencode.jsonc.subagents-20261125T120000Z-abcd.bak")
  })
})

describe("BOM-prefixed save transaction", () => {
  const bom = "\uFEFF"
  const rawBase = bom + base

  test("edits a BOM-prefixed configuration, preserves one BOM, and verifies backup and hashes over raw text", async () => {
    const { target } = await fixture(rawBase)
    const native = fakeNative()
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(rawBase), profile: nextProfile, originalId: "reviewer" },
      options(native),
    )
    expect(result.status).toBe("committed")
    if (result.status !== "committed") return
    const written = await readFile(target, "utf8")
    expect(written.startsWith(bom)).toBe(true)
    expect(written.startsWith(bom + bom)).toBe(false)
    expect(written).toContain("New description")
    expect(written).toContain("// keep me")
    expect(result.hash).toBe(sha256Text(written))
    expect(result.backupPath).not.toBeNull()
    expect(await readFile(result.backupPath!, "utf8")).toBe(rawBase)
    expect(native.attempts).toBe(1)
  })

  test("detects conflict and supports rename and removal with expected hashes on a BOM-prefixed file", async () => {
    const { target } = await fixture(rawBase)
    const conflict = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer" },
      options(fakeNative()),
    )
    expect(conflict.status).toBe("conflict")

    const renamed = await persistProfile(
      {
        targetPath: target,
        baseHash: sha256Text(rawBase),
        profile: { ...nextProfile, id: "critic" },
        originalId: "reviewer",
      },
      options(fakeNative()),
    )
    expect(renamed.status).toBe("committed")
    if (renamed.status !== "committed") return
    const renamedText = await readFile(target, "utf8")
    expect(renamedText.startsWith(bom)).toBe(true)
    expect(renamedText.startsWith(bom + bom)).toBe(false)
    expect(renamedText).toContain("// keep me")
    expect(renamed.hash).toBe(sha256Text(renamedText))
    expect(await readFile(renamed.backupPath!, "utf8")).toBe(rawBase)

    const removed = await persistRemove(
      { targetPath: target, baseHash: renamed.hash, id: "critic" },
      options(fakeNative()),
    )
    expect(removed.status).toBe("committed")
    if (removed.status !== "committed") return
    const removedText = await readFile(target, "utf8")
    expect(removedText.startsWith(bom)).toBe(true)
    expect(removedText.startsWith(bom + bom)).toBe(false)
    expect((parseJsoncStrict(removedText) as any).agents).toEqual({})
    expect(removed.hash).toBe(sha256Text(removedText))
    expect(await readFile(removed.backupPath!, "utf8")).toBe(renamedText)
  })
})
