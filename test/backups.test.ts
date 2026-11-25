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
