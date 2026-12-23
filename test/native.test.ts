import { afterEach, describe, expect, test } from "bun:test"
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { readFileSync, statSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { formatFileIdentity } from "../src/file-read.ts"
import { loadNativeHelper } from "../src/native.ts"

const dirs: string[] = []
const supported = process.platform === "win32" && process.arch === "x64"

async function fixture(): Promise<{ dir: string; target: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "subagents-native-test-"))
  dirs.push(dir)
  const target = path.join(dir, "opencode.jsonc")
  await writeFile(target, "old", "utf8")
  return { dir, target }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("native helper loading", () => {
  test("refuses unsupported platforms", async () => {
    const loaded = await loadNativeHelper({ platform: "linux", arch: "x64" })
    expect(loaded.status.available).toBe(false)
    expect(loaded.status.error).toContain("Unsupported platform")
  })

  test("refuses a missing or unverified addon", async () => {
    const loaded = await loadNativeHelper({ packageRoot: path.join(tmpdir(), "does-not-exist-subagents") })
    expect(loaded.status.available).toBe(false)
  })

  test("refuses a missing hash file when the addon exists", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "subagents-native-missing-hash-"))
    dirs.push(dir)
    await mkdir(path.join(dir, "native"), { recursive: true })
    await writeFile(path.join(dir, "native", "replace-file.win32-x64.node"), "binary", "utf8")
    const loaded = await loadNativeHelper({ packageRoot: dir })
    expect(loaded.status).toEqual({
      available: false,
      error: expect.stringContaining("Native helper or hash file is missing:"),
      sha256: null,
    })
    expect(loaded.helper).toBeNull()
  })

  test("refuses an addon whose SHA-256 does not match", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "subagents-native-hash-"))
    dirs.push(dir)
    await mkdir(path.join(dir, "native"), { recursive: true })
    await writeFile(path.join(dir, "native", "replace-file.win32-x64.node"), "binary", "utf8")
    await writeFile(path.join(dir, "native", "replace-file.win32-x64.sha256"), "0000  replace-file.win32-x64.node\n", "utf8")
    const loaded = await loadNativeHelper({ packageRoot: dir })
    expect(loaded.status.available).toBe(false)
    expect(loaded.status.error).toBe("Native helper SHA-256 verification failed.")
    expect(loaded.status.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(loaded.helper).toBeNull()
  })

  test("refuses a hash-verified addon that fails to load", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "subagents-native-bad-"))
    dirs.push(dir)
    await mkdir(path.join(dir, "native"), { recursive: true })
    const binary = path.join(dir, "native", "replace-file.win32-x64.node")
    await writeFile(binary, "not a native addon", "utf8")
    const hash = createHash("sha256").update(readFileSync(binary)).digest("hex")
    await writeFile(path.join(dir, "native", "replace-file.win32-x64.sha256"), `${hash}  replace-file.win32-x64.node\n`, "utf8")
    const loaded = await loadNativeHelper({ packageRoot: dir })
    expect(loaded.status.available).toBe(false)
    expect(loaded.status.error).toContain("Native helper failed to load:")
    expect(loaded.status.sha256).toBe(hash)
    expect(loaded.helper).toBeNull()
  })
})

describe("native ReplaceFileW helper", () => {
  test.skipIf(!supported)("loads with a verified SHA-256 on win32-x64", async () => {
    const loaded = await loadNativeHelper()
    expect(loaded.status.available).toBe(true)
    expect(loaded.status.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(loaded.helper).not.toBeNull()
  })

  test.skipIf(!supported)("replaces a file, keeps a backup, and preserves the DACL", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir, target } = await fixture()
    const temporary = path.join(dir, "new.tmp")
    const backup = path.join(dir, "old.bak")

    const written = loaded.helper.writeTemporary(temporary, Buffer.from("new"))
    const createdInfo = statSync(temporary, { bigint: true })
    expect(written).toEqual({
      ok: true,
      win32Error: 0,
      identity: formatFileIdentity(createdInfo.dev, createdInfo.ino),
    })
    expect(loaded.helper.replaceFile(target, temporary, backup)).toEqual({ ok: true, win32Error: 0 })
    expect(await readFile(target, "utf8")).toBe("new")
    expect(await readFile(backup, "utf8")).toBe("old")
    expect(loaded.helper.sameDacl(target, backup)).toEqual({ ok: true, matches: true, win32Error: 0 })
  })

  test.skipIf(!supported)("ignores the auto-inherited control bit when comparing DACL entries", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir, target } = await fixture()
    // Tools such as Set-Content write an explicit DACL without the
    // SE_DACL_AUTO_INHERITED bit, while ReplaceFileW sets that bit on the
    // replacement. The entries stay identical, so the DACL must compare equal.
    const written = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `Set-Content -LiteralPath '${target.replaceAll("'", "''")}' -Value 'old' -Encoding utf8`],
      { stdio: "ignore", windowsHide: true },
    )
    expect(written.status).toBe(0)
    const temporary = path.join(dir, "new.tmp")
    const backup = path.join(dir, "old.bak")
    expect(loaded.helper.writeTemporary(temporary, Buffer.from("new")).ok).toBe(true)
    expect(loaded.helper.replaceFile(target, temporary, backup).ok).toBe(true)
    expect(loaded.helper.sameDacl(target, backup)).toEqual({ ok: true, matches: true, win32Error: 0 })
  }, 20_000)

  test.skipIf(!supported)("detects a DACL that differs in its entries", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir, target } = await fixture()
    const other = path.join(dir, "other.jsonc")
    await writeFile(other, "old", "utf8")
    const granted = spawnSync("icacls", [other, "/grant", "*S-1-1-0:(R)"], {
      stdio: "ignore",
      windowsHide: true,
    })
    expect(granted.status).toBe(0)
    expect(loaded.helper.sameDacl(target, other)).toEqual({ ok: true, matches: false, win32Error: 0 })
  }, 20_000)

  test.skipIf(!supported)("creates a protected temporary file exclusively", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir } = await fixture()
    const temporary = path.join(dir, "existing.tmp")
    await writeFile(temporary, "already here", "utf8")
    const result = loaded.helper.writeTemporary(temporary, Buffer.from("new"))
    expect(result.ok).toBe(false)
    expect(result.win32Error).toBeGreaterThan(0)
    expect(await readFile(temporary, "utf8")).toBe("already here")
  })

  test.skipIf(!supported)("creates a new file with a protected DACL", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir } = await fixture()
    const target = path.join(dir, "created.jsonc")
    const result = loaded.helper.writeTemporary(target, Buffer.from('{"agents":{}}'))
    expect(result.ok).toBe(true)
    expect(result.win32Error).toBe(0)
    expect(result.identity).toMatch(/^\d+:\d+$/)
    expect(await readFile(target, "utf8")).toBe('{"agents":{}}')
    const escaped = target.replaceAll("'", "''")
    const acl = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", `[Console]::Out.Write((Get-Item -LiteralPath '${escaped}').GetAccessControl().AreAccessRulesProtected)`],
      { encoding: "utf8", windowsHide: true },
    )
    expect(acl.status).toBe(0)
    expect(acl.stdout.trim()).toBe("True")
  })

  test.skipIf(!supported)("returns the exact sharing violation while a target handle has share mode 0", async () => {
    const loaded = await loadNativeHelper()
    if (loaded.helper === null) return
    const { dir, target } = await fixture()
    const temporary = path.join(dir, "new.tmp")
    const backup = path.join(dir, "old.bak")
    const marker = path.join(dir, "ready")
    const escapedTarget = target.replaceAll("'", "''")
    const escapedMarker = marker.replaceAll("'", "''")
    const script = [
      `$handle = [System.IO.File]::Open('${escapedTarget}', 'Open', 'ReadWrite', 'None')`,
      `Set-Content -Path '${escapedMarker}' -Value 'ready'`,
      "Start-Sleep -Seconds 15",
      "$handle.Close()",
    ].join("; ")
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      stdio: "ignore",
      windowsHide: true,
    })
    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      child.kill()
      await Promise.race([once(child, "exit"), new Promise((resolve) => setTimeout(resolve, 2_000))])
    }
    try {
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          await readFile(marker)
          break
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
      }
      expect(loaded.helper.writeTemporary(temporary, Buffer.from("new")).ok).toBe(true)
      const result = loaded.helper.replaceFile(target, temporary, backup)
      expect(result.ok).toBe(false)
      expect(result.win32Error).toBe(32)
      await stop()
      expect(await readFile(target, "utf8")).toBe("old")
    } finally {
      await stop()
    }
  }, 20_000)
})
