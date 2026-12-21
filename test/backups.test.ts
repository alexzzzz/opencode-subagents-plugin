import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { cleanupStaleTemps, listBackups, pruneBackups, temporaryPathFor } from "../src/backups.ts"

const dirs: string[] = []

async function fixture(): Promise<{ dir: string; target: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "subagents-backups-"))
  dirs.push(dir)
  const target = path.join(dir, "opencode.jsonc")
  await writeFile(target, "{}", "utf8")
  return { dir, target }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("backup retention", () => {
  test("keeps the newest three plugin backups and leaves unrelated files", async () => {
    const { dir, target } = await fixture()
    const names = [
      "opencode.jsonc.subagents-20260101T000000Z-a.bak",
      "opencode.jsonc.subagents-20260102T000000Z-b.bak",
      "opencode.jsonc.subagents-20260103T000000Z-c.bak",
      "opencode.jsonc.subagents-20260104T000000Z-d.bak",
    ]
    for (const name of names) await writeFile(path.join(dir, name), "old", "utf8")
    await writeFile(path.join(dir, "opencode.jsonc.bak"), "unrelated", "utf8")
    await writeFile(path.join(dir, "other.subagents-20260101T000000Z-x.bak"), "unrelated", "utf8")

    const removed = await pruneBackups(target, 3)
    expect(removed).toHaveLength(1)
    const backups = await listBackups(target)
    expect(backups.map((backup) => path.basename(backup))).toEqual(names.slice(1))
    expect(await readdir(dir)).toContain("opencode.jsonc.bak")
    expect(await readdir(dir)).toContain("other.subagents-20260101T000000Z-x.bak")
  })

  test("selects backups to keep by modification time rather than filename", async () => {
    const { dir, target } = await fixture()
    const entries = [
      { name: "opencode.jsonc.subagents-20260101T000000Z-a.bak", time: new Date("2026-01-04T00:00:00Z") },
      { name: "opencode.jsonc.subagents-20260102T000000Z-b.bak", time: new Date("2026-01-01T00:00:00Z") },
      { name: "opencode.jsonc.subagents-20260103T000000Z-c.bak", time: new Date("2026-01-03T00:00:00Z") },
      { name: "opencode.jsonc.subagents-20260104T000000Z-d.bak", time: new Date("2026-01-02T00:00:00Z") },
    ]
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      await writeFile(full, "old", "utf8")
      await utimes(full, entry.time, entry.time)
    }
    const removed = await pruneBackups(target, 3)
    expect(removed.map((backup) => path.basename(backup))).toEqual([entries[1]!.name])
    const remaining = (await listBackups(target)).map((backup) => path.basename(backup)).sort()
    expect(remaining).toEqual([entries[0]!.name, entries[2]!.name, entries[3]!.name].sort())
  })

  test("uses the filename as a tiebreaker when modification times match", async () => {
    const { dir, target } = await fixture()
    const same = new Date("2026-01-05T00:00:00Z")
    const names = [
      "opencode.jsonc.subagents-20260101T000000Z-a.bak",
      "opencode.jsonc.subagents-20260102T000000Z-b.bak",
    ]
    for (const name of names) {
      const full = path.join(dir, name)
      await writeFile(full, "old", "utf8")
      await utimes(full, same, same)
    }
    const removed = await pruneBackups(target, 1)
    expect(removed.map((backup) => path.basename(backup))).toEqual([names[0]!])
    expect((await listBackups(target)).map((backup) => path.basename(backup))).toEqual([names[1]!])
  })

  test("never deletes the protected current backup even when its name and mtime are oldest", async () => {
    const { dir, target } = await fixture()
    const old = [
      "opencode.jsonc.subagents-20990101T000000Z-a.bak",
      "opencode.jsonc.subagents-20990102T000000Z-b.bak",
      "opencode.jsonc.subagents-20990103T000000Z-c.bak",
    ]
    const future = new Date("2099-01-01T00:00:00Z")
    for (const name of old) {
      const full = path.join(dir, name)
      await writeFile(full, "old", "utf8")
      await utimes(full, future, future)
    }
    const protectedBackup = path.join(dir, "opencode.jsonc.subagents-20200101T000000Z-new.bak")
    await writeFile(protectedBackup, "current", "utf8")
    await utimes(protectedBackup, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"))
    await writeFile(path.join(dir, "opencode.jsonc.bak"), "unrelated", "utf8")

    const removed = await pruneBackups(target, 3, protectedBackup)
    expect(removed.map((backup) => path.basename(backup))).toEqual([old[0]!])
    const remaining = (await listBackups(target)).map((backup) => path.basename(backup)).sort()
    expect(remaining).toEqual([old[1]!, old[2]!, path.basename(protectedBackup)].sort())
    expect(await readdir(dir)).toContain("opencode.jsonc.bak")
  })

  test("removes only stale plugin temporary files", async () => {
    const { dir, target } = await fixture()
    const stale = temporaryPathFor(target, "stale")
    const fresh = temporaryPathFor(target, "fresh")
    const unrelated = path.join(dir, "opencode.jsonc.tmp")
    await writeFile(stale, "x", "utf8")
    await writeFile(fresh, "x", "utf8")
    await writeFile(unrelated, "x", "utf8")
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000)
    await utimes(stale, old, old)

    const removed = await cleanupStaleTemps(target, 24 * 60 * 60 * 1000)
    expect(removed).toEqual([stale])
    const remaining = await readdir(dir)
    expect(remaining).toContain(path.basename(fresh))
    expect(remaining).toContain(path.basename(unrelated))
  })
})
