import { afterEach, describe, expect, test } from "bun:test"
import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp as mkdtempAsync, readFile, rm as rmAsync, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { backupPathFor, listBackups } from "../src/backups.ts"
import { sha256Text } from "../src/hash.ts"
import { acquireLock, lockPathFor } from "../src/lock.ts"
import { persistProfile, type PersistOptions } from "../src/persist.ts"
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
  daclMatches?: boolean
  backupContent?: string
  skipBackup?: boolean
  writeError?: number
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
      if (options.writeError !== undefined) return { ok: false, win32Error: options.writeError }
      writeFileSync(pathname, data, { flag: "wx" })
      return { ok: true, win32Error: 0 }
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
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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
          createMode: "subagent",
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
      { targetPath: target, baseHash: "wrong", profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("conflict")
    expect(await readFile(target, "utf8")).toBe("external")
  })

  test("retries sharing and lock violations with 50, 100, 200, and 400 ms delays", async () => {
    const { target } = await fixture()
    const native = fakeNative({ script: [32, 33] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("committed")
    expect(native.attempts).toBe(3)
    expect(native.delays).toEqual([50, 100])
  })

  test("stops after five attempts and leaves the target unchanged", async () => {
    const { target } = await fixture()
    const native = fakeNative({ script: [32, 32, 32, 32, 32] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("replace")
    expect(native.attempts).toBe(5)
    expect(native.delays).toEqual([50, 100, 200, 400])
    expect(await readFile(target, "utf8")).toBe(base)
  })

  test("does not retry access denied or security-product blocks", async () => {
    for (const code of [5, 225, 226]) {
      const { target } = await fixture()
      const native = fakeNative({ script: [code] })
      const result = await persistProfile(
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
        options(native),
      )
      expect(result.status).toBe("failed")
      expect(native.attempts).toBe(1)
      expect(await readFile(target, "utf8")).toBe(base)
    }
  })

  test("routes 1177 to recovery and preserves the temporary file", async () => {
    const { target } = await fixture()
    const native = fakeNative({ script: [1177] })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("recovery")
    expect(result.recoveryRequired).toBe(true)
    expect(native.lastTemporary).not.toBeNull()
    expect(existsSync(native.lastTemporary!)).toBe(true)
  })

  test("fails a DACL mismatch after commit and keeps the backup", async () => {
    const { target } = await fixture()
    const native = fakeNative({ daclMatches: false })
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("failed")
    if (result.status !== "failed") return
    expect(result.stage).toBe("temporary")
    expect(await readFile(target, "utf8")).toBe(base)
  })

  test("creates a new configuration file without a backup", async () => {
    const dir = await mkdtempAsync(path.join(tmpdir(), "subagents-persist-new-"))
    dirs.push(dir)
    const target = path.join(dir, "opencode.jsonc")
    const native = fakeNative()
    const result = await persistProfile(
      { targetPath: target, baseHash: null, profile: nextProfile, originalId: null, createMode: "subagent" },
      options(native),
    )
    expect(result.status).toBe("committed")
    if (result.status !== "committed") return
    expect(result.created).toBe(true)
    expect(result.backupPath).toBeNull()
    expect(await readFile(target, "utf8")).toContain("New description")
    expect(native.attempts).toBe(0)
  })

  test("becomes read-only without the native helper", async () => {
    const { target } = await fixture()
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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
        createMode: "subagent",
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
        { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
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

  test("keeps exactly three plugin backups after a successful save", async () => {
    const { dir, target } = await fixture()
    for (const name of [
      "opencode.jsonc.subagents-20260101T000000Z-a.bak",
      "opencode.jsonc.subagents-20260102T000000Z-b.bak",
      "opencode.jsonc.subagents-20260103T000000Z-c.bak",
      "opencode.jsonc.subagents-20260104T000000Z-d.bak",
    ]) {
      writeFileSync(path.join(dir, name), "old", "utf8")
    }
    const result = await persistProfile(
      { targetPath: target, baseHash: sha256Text(base), profile: nextProfile, originalId: "reviewer", createMode: "subagent" },
      options(fakeNative()),
    )
    expect(result.status).toBe("committed")
    expect(await listBackups(target)).toHaveLength(3)
  })

  test("uses a same-directory backup name with a non-config suffix", () => {
    const backup = backupPathFor("C:/config/opencode.jsonc", new Date("2026-11-25T12:00:00Z"), "abcd")
    expect(backup).toBe("C:/config/opencode.jsonc.subagents-20261125T120000Z-abcd.bak")
  })
})
