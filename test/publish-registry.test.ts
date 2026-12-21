import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { publishRegistry } from "../scripts/publish-registry.mjs"

const workspaces: string[] = []

type WorkspaceOptions = {
  packageJson?: Record<string, unknown> | string
  lock?: Record<string, unknown> | string | null
}

type Workspace = {
  dir: string
  packageJsonPath: string
  lockPath: string
  tempRoot: string
}

function createWorkspace(options: WorkspaceOptions = {}): Workspace {
  const dir = mkdtempSync(path.join(tmpdir(), "publish-registry-test-"))
  workspaces.push(dir)
  const tempRoot = path.join(dir, ".temp-pack")
  mkdirSync(tempRoot, { recursive: true })
  const pkg =
    options.packageJson ??
    {
      name: "@alexzzzz/opencode-subagents-plugin",
      version: "0.1.1",
      description: "OpenCode V2 TUI plugin",
      license: "MIT",
    }
  const lock =
    options.lock === undefined
      ? {
          name: "@alexzzzz/opencode-subagents-plugin",
          version: "0.1.1",
          lockfileVersion: 3,
          packages: {
            "": {
              name: "@alexzzzz/opencode-subagents-plugin",
              version: "0.1.1",
            },
          },
        }
      : options.lock
  const packageJsonPath = path.join(dir, "package.json")
  const lockPath = path.join(dir, "package-lock.json")
  writeFileSync(packageJsonPath, typeof pkg === "string" ? pkg : `${JSON.stringify(pkg, null, 2)}\n`)
  if (typeof lock === "string") writeFileSync(lockPath, lock)
  else if (lock !== null) writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
  return { dir, packageJsonPath, lockPath, tempRoot }
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("publish script version selection", () => {
  test("bumps the patch version in package.json and package-lock.json when already published", async () => {
    const workspace = createWorkspace()
    const logs: string[] = []
    const errors: string[] = []
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_URL: "https://registry.example/", NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch: fakeFetch({
        "@alexzzzz/opencode-subagents-plugin": {
          _id: "@alexzzzz/opencode-subagents-plugin",
          name: "@alexzzzz/opencode-subagents-plugin",
          "dist-tags": { latest: "0.1.1" },
          versions: { "0.1.1": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.1" } },
          time: { created: "2026-01-01T00:00:00.000Z", "0.1.1": "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z" },
        },
      }),
      run: fakeRunner(),
      tempRoot: workspace.tempRoot,
      now: () => new Date("2026-12-21T10:00:00.000Z"),
      stamp: "test-stamp",
      log: (...args) => logs.push(args.map(String).join(" ")),
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result).toEqual({
      exitCode: 0,
      error: null,
      name: "@alexzzzz/opencode-subagents-plugin",
      version: "0.1.2",
      bumped: true,
    })
    expect(errors).toEqual([])
    expect(logs).toContain("@alexzzzz/opencode-subagents-plugin: 0.1.1 is already published, bumped to 0.1.2")
    expect(logs).toContain("published @alexzzzz/opencode-subagents-plugin@0.1.2")
    const pkg = JSON.parse(readFileSync(workspace.packageJsonPath, "utf8"))
    expect(pkg.version).toBe("0.1.2")
    const lock = JSON.parse(readFileSync(workspace.lockPath, "utf8"))
    expect(lock.version).toBe("0.1.2")
    expect(lock.packages[""].version).toBe("0.1.2")
  })

  test("keeps the current version when it is not published yet", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const original = readFileSync(workspace.packageJsonPath, "utf8")
    const logs: string[] = []
    const runner = fakeRunner()
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "patch",
      fetch: fakeFetch({
        "@alexzzzz/opencode-subagents-plugin": {
          _id: "@alexzzzz/opencode-subagents-plugin",
          name: "@alexzzzz/opencode-subagents-plugin",
          "dist-tags": { latest: "0.1.0" },
          versions: { "0.1.0": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.0" } },
          time: { created: "2026-01-01T00:00:00.000Z", "0.1.0": "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z" },
        },
      }),
      run: runner,
      tempRoot: workspace.tempRoot,
      now: () => new Date("2026-12-21T10:00:00.000Z"),
      stamp: "test-stamp",
      log: (...args) => logs.push(args.map(String).join(" ")),
      error: () => {},
    })

    expect(result).toEqual({
      exitCode: 0,
      error: null,
      name: "@alexzzzz/opencode-subagents-plugin",
      version: "0.1.1",
      bumped: false,
    })
    expect(readFileSync(workspace.packageJsonPath, "utf8")).toBe(original)
    expect(logs.some((line) => line.includes("already published"))).toBe(false)
    expect(logs).toContain("published @alexzzzz/opencode-subagents-plugin@0.1.1")
  })

  test("bumps minor and major versions and resets lower components", async () => {
    for (const [bump, expected] of [
      ["minor", "0.2.0"],
      ["major", "1.0.0"],
    ] as const) {
      const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
      const result = await publishRegistry({
        cwd: workspace.dir,
        env: { NPM_REGISTRY_SSH_HOST: "registry-host" },
        bump,
        fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
        run: fakeRunner(),
        tempRoot: workspace.tempRoot,
        stamp: "test-stamp",
        log: () => {},
        error: () => {},
      })

      expect(result.version).toBe(expected)
      expect(result.bumped).toBe(true)
      expect(JSON.parse(readFileSync(workspace.packageJsonPath, "utf8")).version).toBe(expected)
      expect(JSON.parse(readFileSync(workspace.lockPath, "utf8")).version).toBe(expected)
    }
  })

  test("updates only the lock fields that exist and never creates a missing lock file", async () => {
    const withoutRootPackage = createWorkspace({
      packageJson: pkgJson("0.1.1"),
      lock: { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.1", lockfileVersion: 3 },
    })
    const first = await publishRegistry({
      cwd: withoutRootPackage.dir,
      env: {},
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
      run: fakeRunner(),
      tempRoot: withoutRootPackage.tempRoot,
      stamp: "test-stamp",
      log: () => {},
      error: () => {},
    })
    expect(first.exitCode).toBe(0)
    const lock = JSON.parse(readFileSync(withoutRootPackage.lockPath, "utf8"))
    expect(lock.version).toBe("0.1.2")
    expect(lock.packages).toBeUndefined()

    const noLock = createWorkspace({ packageJson: pkgJson("0.1.1"), lock: null })
    const second = await publishRegistry({
      cwd: noLock.dir,
      env: {},
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
      run: fakeRunner(),
      tempRoot: noLock.tempRoot,
      stamp: "test-stamp",
      log: () => {},
      error: () => {},
    })
    expect(second.exitCode).toBe(0)
    expect(JSON.parse(readFileSync(noLock.packageJsonPath, "utf8")).version).toBe("0.1.2")
    expect(existsSync(noLock.lockPath)).toBe(false)
  })

  test("rejects an unknown bump argument before touching files or the registry", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const original = readFileSync(workspace.packageJsonPath, "utf8")
    const fetch = fakeFetch({})
    const runner = fakeRunner()
    const errors: string[] = []
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "nightly",
      fetch,
      run: runner,
      tempRoot: workspace.tempRoot,
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result).toEqual({
      exitCode: 2,
      error: 'unknown bump "nightly"; expected patch, minor or major',
      name: null,
      version: null,
      bumped: false,
    })
    expect(errors).toEqual(['unknown bump "nightly"; expected patch, minor or major'])
    expect(fetch.requests).toEqual([])
    expect(runner.calls).toEqual([])
    expect(readFileSync(workspace.packageJsonPath, "utf8")).toBe(original)
  })

  test("fails and restores files for an unsupported package version when a bump is needed", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1-beta") })
    const packageBefore = readFileSync(workspace.packageJsonPath)
    const lockBefore = readFileSync(workspace.lockPath)
    const fetch = fakeFetch({
      "@alexzzzz/opencode-subagents-plugin": {
        ...publishedPackument("0.1.0"),
        versions: {
          "0.1.0": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.0" },
          "0.1.1-beta": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.1-beta" },
        },
      },
    })
    const runner = fakeRunner()
    const errors: string[] = []
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "patch",
      fetch,
      run: runner,
      tempRoot: workspace.tempRoot,
      stamp: "stamp-1",
      log: () => {},
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result.exitCode).toBe(1)
    expect(result.error).toBe('unsupported version "0.1.1-beta" in package.json')
    expect(errors).toEqual(['publish failed: unsupported version "0.1.1-beta" in package.json'])
    expect(readFileSync(workspace.packageJsonPath)).toEqual(packageBefore)
    expect(readFileSync(workspace.lockPath)).toEqual(lockBefore)
    expect(runner.calls).toEqual([])
    expect(readdirSync(workspace.tempRoot)).toEqual([])
  })
})

function pkgJson(version: string): Record<string, unknown> {
  return {
    name: "@alexzzzz/opencode-subagents-plugin",
    version,
    description: "OpenCode V2 TUI plugin",
    license: "MIT",
  }
}

function publishedPackument(version: string): Record<string, unknown> {
  return {
    _id: "@alexzzzz/opencode-subagents-plugin",
    name: "@alexzzzz/opencode-subagents-plugin",
    "dist-tags": { latest: version },
    versions: { [version]: { name: "@alexzzzz/opencode-subagents-plugin", version } },
    time: { created: "2026-01-01T00:00:00.000Z", [version]: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z" },
  }
}

const TARBALL_CONTENT = "tarball-bytes-v1"
const TARBALL_SHA1 = "d9821b0a572b65bb4121d1cfea7d28f26ac15394"
const TARBALL_SHA512 =
  "sha512-bs7XZ87VGKqWncMh+ZmPqSiWpuuY5dOm+rAsxFSPU+7kmgDCoOsJhYbE20a50UXglFXqhaYu4Rxahs9hRoICVg=="
const NOW = "2026-12-21T10:00:00.000Z"

describe("publish script packument and tarball metadata", () => {
  test("creates a new packument with tarball hashes and metadata", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const fetch = fakeFetch({})
    const runner = fakeRunner({ tarballContent: TARBALL_CONTENT })
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_URL: "https://registry.example/", NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch,
      run: runner,
      tempRoot: workspace.tempRoot,
      now: () => new Date(NOW),
      stamp: "stamp-1",
      log: () => {},
      error: () => {},
    })

    expect(result).toEqual({
      exitCode: 0,
      error: null,
      name: "@alexzzzz/opencode-subagents-plugin",
      version: "0.1.1",
      bumped: false,
    })
    expect(fetch.requests.map((request) => request.url)).toEqual([
      "https://registry.example/%40alexzzzz%2Fopencode-subagents-plugin",
    ])
    expect(runner.uploads).toHaveLength(2)
    expect(runner.uploads[0]!.content).toEqual(Buffer.from(TARBALL_CONTENT))
    expect(path.basename(runner.uploads[0]!.source)).toBe("opencode-subagents-plugin-0.1.1.tgz")
    expect(runner.uploads[0]!.remoteDest).toBe(
      "registry-host:/srv/npm-registry/.tarball-opencode-subagents-plugin-stamp-1.tmp",
    )
    expect(path.basename(runner.uploads[1]!.source)).toBe("opencode-subagents-plugin")
    expect(runner.uploads[1]!.remoteDest).toBe(
      "registry-host:/srv/npm-registry/.metadata-opencode-subagents-plugin-stamp-1.tmp",
    )
    expect(JSON.parse(runner.uploads[1]!.content.toString("utf8"))).toEqual({
      _id: "@alexzzzz/opencode-subagents-plugin",
      name: "@alexzzzz/opencode-subagents-plugin",
      "dist-tags": { latest: "0.1.1" },
      versions: {
        "0.1.1": {
          name: "@alexzzzz/opencode-subagents-plugin",
          version: "0.1.1",
          description: "OpenCode V2 TUI plugin",
          license: "MIT",
          _id: "@alexzzzz/opencode-subagents-plugin@0.1.1",
          dist: {
            tarball:
              "https://registry.example/tarballs/@alexzzzz/opencode-subagents-plugin/opencode-subagents-plugin-0.1.1.tgz",
            shasum: TARBALL_SHA1,
            integrity: TARBALL_SHA512,
          },
        },
      },
      time: { created: NOW, "0.1.1": NOW, modified: NOW },
      modified: NOW,
      description: "OpenCode V2 TUI plugin",
      license: "MIT",
    })
    expect(runner.uploads[1]!.content.toString("utf8").endsWith("\n")).toBe(true)
  })

  test("merges an existing packument, removes readme, and preserves earlier versions", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const existing = {
      _id: "@alexzzzz/opencode-subagents-plugin",
      name: "@alexzzzz/opencode-subagents-plugin",
      readme: "old readme",
      description: "Old description",
      license: "ISC",
      "dist-tags": { latest: "0.1.1", beta: "0.1.0" },
      versions: {
        "0.1.0": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.0" },
        "0.1.1": { name: "@alexzzzz/opencode-subagents-plugin", version: "0.1.1" },
      },
      time: {
        created: "2026-01-01T00:00:00.000Z",
        "0.1.0": "2026-01-01T00:00:00.000Z",
        "0.1.1": "2026-02-01T00:00:00.000Z",
        modified: "2026-02-01T00:00:00.000Z",
      },
      modified: "2026-02-01T00:00:00.000Z",
    }
    const runner = fakeRunner({ tarballContent: TARBALL_CONTENT })
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": existing }),
      run: runner,
      tempRoot: workspace.tempRoot,
      now: () => new Date(NOW),
      stamp: "stamp-1",
      log: () => {},
      error: () => {},
    })

    expect(result.exitCode).toBe(0)
    expect(result.version).toBe("0.1.2")
    const metadata = JSON.parse(runner.uploads[1]!.content.toString("utf8"))
    expect("readme" in metadata).toBe(false)
    expect(metadata.name).toBe("@alexzzzz/opencode-subagents-plugin")
    expect(metadata._id).toBe("@alexzzzz/opencode-subagents-plugin")
    expect(metadata.description).toBe("OpenCode V2 TUI plugin")
    expect(metadata.license).toBe("MIT")
    expect(metadata["dist-tags"]).toEqual({ latest: "0.1.2", beta: "0.1.0" })
    expect(Object.keys(metadata.versions)).toEqual(["0.1.0", "0.1.1", "0.1.2"])
    expect(metadata.versions["0.1.0"]).toEqual(existing.versions["0.1.0"])
    expect(metadata.versions["0.1.2"]).toMatchObject({
      version: "0.1.2",
      _id: "@alexzzzz/opencode-subagents-plugin@0.1.2",
      dist: {
        tarball:
          "https://npm.bunny-kingsnake.ts.net/tarballs/@alexzzzz/opencode-subagents-plugin/opencode-subagents-plugin-0.1.2.tgz",
        shasum: TARBALL_SHA1,
        integrity: TARBALL_SHA512,
      },
    })
    expect(metadata.time).toEqual({
      created: "2026-01-01T00:00:00.000Z",
      "0.1.0": "2026-01-01T00:00:00.000Z",
      "0.1.1": "2026-02-01T00:00:00.000Z",
      "0.1.2": NOW,
      modified: NOW,
    })
    expect(metadata.modified).toBe(NOW)
  })
})

describe("publish script staging and commands", () => {
  test("runs checks, packs, uploads staged files, and atomically moves them", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const runner = fakeRunner()
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_URL: "https://registry.example/", NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch: fakeFetch({}),
      run: runner,
      tempRoot: workspace.tempRoot,
      now: () => new Date(NOW),
      stamp: "stamp-1",
      log: () => {},
      error: () => {},
    })

    expect(result.exitCode).toBe(0)
    const tempDir = runner.calls[1]!.args[2]!
    expect(tempDir.startsWith(workspace.tempRoot)).toBe(true)
    const tarballLocal = path.join(tempDir, "opencode-subagents-plugin-0.1.1.tgz")
    const metadataLocal = path.join(tempDir, "opencode-subagents-plugin")
    const tarballRemote = "/srv/npm-registry/.tarball-opencode-subagents-plugin-stamp-1.tmp"
    const metadataRemote = "/srv/npm-registry/.metadata-opencode-subagents-plugin-stamp-1.tmp"
    const tarballFinal =
      "/srv/npm-registry/tarballs/@alexzzzz/opencode-subagents-plugin/opencode-subagents-plugin-0.1.1.tgz"
    const metadataFinal = "/srv/npm-registry/@alexzzzz/opencode-subagents-plugin"
    expect(runner.calls).toEqual([
      { command: "npm", args: ["run", "check", "--if-present"], options: {} },
      { command: "npm", args: ["pack", "--pack-destination", tempDir, "--silent"], options: {} },
      {
        command: "ssh",
        args: [
          "registry-host",
          "mkdir -p '/srv/npm-registry/@alexzzzz' '/srv/npm-registry/tarballs/@alexzzzz/opencode-subagents-plugin' && chmod 755 '/srv/npm-registry/@alexzzzz' '/srv/npm-registry/tarballs/@alexzzzz/opencode-subagents-plugin'",
        ],
        options: {},
      },
      { command: "scp", args: ["-O", "-q", tarballLocal, `registry-host:${tarballRemote}`], options: {} },
      {
        command: "ssh",
        args: ["registry-host", `chmod 644 '${tarballRemote}' && mv -f '${tarballRemote}' '${tarballFinal}'`],
        options: {},
      },
      { command: "scp", args: ["-O", "-q", metadataLocal, `registry-host:${metadataRemote}`], options: {} },
      {
        command: "ssh",
        args: ["registry-host", `chmod 644 '${metadataRemote}' && mv -f '${metadataRemote}' '${metadataFinal}'`],
        options: {},
      },
    ])
    expect(existsSync(tempDir)).toBe(false)
    expect(readdirSync(workspace.tempRoot)).toEqual([])
  })

  test("uses the default registry URL and SSH host unless the environment overrides them", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const fetch = fakeFetch({})
    const runner = fakeRunner()
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "patch",
      fetch,
      run: runner,
      tempRoot: workspace.tempRoot,
      now: () => new Date(NOW),
      stamp: "stamp-1",
      log: () => {},
      error: () => {},
    })

    expect(result.exitCode).toBe(0)
    expect(fetch.requests[0]!.url).toBe(
      "https://npm.bunny-kingsnake.ts.net/%40alexzzzz%2Fopencode-subagents-plugin",
    )
    expect(runner.uploads.map((upload) => upload.remoteDest)).toEqual([
      "spb-ipv4:/srv/npm-registry/.tarball-opencode-subagents-plugin-stamp-1.tmp",
      "spb-ipv4:/srv/npm-registry/.metadata-opencode-subagents-plugin-stamp-1.tmp",
    ])
    expect(runner.calls[4]!.args[1]).toContain(
      "'/srv/npm-registry/tarballs/@alexzzzz/opencode-subagents-plugin/opencode-subagents-plugin-0.1.1.tgz'",
    )
  })
})

describe("publish script failure restoration", () => {
  test("restores package files when the registry fetch fails", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const packageBefore = readFileSync(workspace.packageJsonPath)
    const lockBefore = readFileSync(workspace.lockPath)
    const runner = fakeRunner()
    const errors: string[] = []
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": 503 }),
      run: runner,
      tempRoot: workspace.tempRoot,
      stamp: "stamp-1",
      log: () => {},
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result.exitCode).toBe(1)
    expect(result.error).toBe("registry returned 503 for @alexzzzz/opencode-subagents-plugin")
    expect(errors).toEqual(["publish failed: registry returned 503 for @alexzzzz/opencode-subagents-plugin"])
    expect(readFileSync(workspace.packageJsonPath)).toEqual(packageBefore)
    expect(readFileSync(workspace.lockPath)).toEqual(lockBefore)
    expect(runner.calls).toEqual([])
    expect(readdirSync(workspace.tempRoot)).toEqual([])
  })

  test("restores exact package file bytes after a bump when packing fails", async () => {
    const packageText = `{\n  "name": "@alexzzzz/opencode-subagents-plugin",\n  "version": "0.1.1",\n  "description": "OpenCode V2 TUI plugin",\n  "license": "MIT"\n}`
    const lockText = `{\n  "name": "@alexzzzz/opencode-subagents-plugin",\n  "version": "0.1.1",\n  "lockfileVersion": 3\n}`
    const workspace = createWorkspace({ packageJson: packageText, lock: lockText })
    const errors: string[] = []
    const runner = fakeRunner({
      fail: (call) => (call.command === "npm" && call.args[0] === "pack" ? { status: 1 } : null),
    })
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: {},
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
      run: runner,
      tempRoot: workspace.tempRoot,
      stamp: "stamp-1",
      log: () => {},
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result.exitCode).toBe(1)
    expect(result.error).toMatch(/^npm pack --pack-destination .+ --silent exited with 1$/u)
    expect(errors[0]).toBe(`publish failed: ${result.error}`)
    expect(readFileSync(workspace.packageJsonPath, "utf8")).toBe(packageText)
    expect(readFileSync(workspace.lockPath, "utf8")).toBe(lockText)
    const tempDir = runner.calls.find((call) => call.command === "npm" && call.args[0] === "pack")!.args[2]!
    expect(existsSync(tempDir)).toBe(false)
    expect(readdirSync(workspace.tempRoot)).toEqual([])
  })

  test("restores package files after an upload failure and cleans the remote metadata temp file", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const packageBefore = readFileSync(workspace.packageJsonPath)
    const lockBefore = readFileSync(workspace.lockPath)
    const runner = fakeRunner({
      fail: (call) => (call.command === "scp" ? { status: 1 } : null),
    })
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_URL: "https://registry.example/", NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
      run: runner,
      tempRoot: workspace.tempRoot,
      stamp: "stamp-1",
      log: () => {},
      error: () => {},
    })

    expect(result.exitCode).toBe(1)
    expect(result.error).toMatch(/^scp -O -q .+ registry-host:\/srv\/npm-registry\/\.tarball-opencode-subagents-plugin-stamp-1\.tmp exited with 1$/u)
    expect(readFileSync(workspace.packageJsonPath)).toEqual(packageBefore)
    expect(readFileSync(workspace.lockPath)).toEqual(lockBefore)
    expect(runner.calls.at(-1)).toEqual({
      command: "ssh",
      args: ["registry-host", "rm -f '/srv/npm-registry/.metadata-opencode-subagents-plugin-stamp-1.tmp'"],
      options: { allowFail: true },
    })
    expect(readdirSync(workspace.tempRoot)).toEqual([])
  })

  test("does not restore package files once metadata has been uploaded", async () => {
    const workspace = createWorkspace({ packageJson: pkgJson("0.1.1") })
    const errors: string[] = []
    const result = await publishRegistry({
      cwd: workspace.dir,
      env: { NPM_REGISTRY_SSH_HOST: "registry-host" },
      bump: "patch",
      fetch: fakeFetch({ "@alexzzzz/opencode-subagents-plugin": publishedPackument("0.1.1") }),
      run: fakeRunner(),
      tempRoot: workspace.tempRoot,
      stamp: "stamp-1",
      log: (...args) => {
        if (args[0] === "published @alexzzzz/opencode-subagents-plugin@0.1.2") throw new Error("log sink failed")
      },
      error: (...args) => errors.push(args.map(String).join(" ")),
    })

    expect(result.exitCode).toBe(1)
    expect(result.error).toBe("log sink failed")
    expect(errors).toEqual(["publish failed: log sink failed"])
    expect(JSON.parse(readFileSync(workspace.packageJsonPath, "utf8")).version).toBe("0.1.2")
    expect(JSON.parse(readFileSync(workspace.lockPath, "utf8")).version).toBe("0.1.2")
  })
})

type FetchResponse = { status: number; ok: boolean; json(): Promise<unknown> }
type FetchRequest = { url: string; init: unknown }
type FakeFetch = ((url: string, init?: unknown) => Promise<FetchResponse>) & { requests: FetchRequest[] }

function fakeFetch(packuments: Record<string, unknown | number>): FakeFetch {
  const requests: FetchRequest[] = []
  const fetch = async (url: string, init?: unknown) => {
    requests.push({ url, init })
    const match = /^https?:\/\/[^/]+\/(.+)$/u.exec(url)
    const decoded = match ? decodeURIComponent(match[1]!) : url
    const value = packuments[decoded]
    if (value === 404 || value === undefined) return { status: 404, ok: false, json: async () => ({}) }
    if (typeof value === "number") return { status: value, ok: false, json: async () => ({}) }
    return { status: 200, ok: true, json: async () => value }
  }
  return Object.assign(fetch, { requests })
}

type RunCall = { command: string; args: string[]; options: Record<string, unknown> | undefined }
type Upload = { source: string; remoteDest: string; content: Buffer }

function fakeRunner(options: {
  tarballContent?: string
  fail?: (call: RunCall) => { status?: number | null; error?: Error } | null
  onCall?: (call: RunCall) => void
} = {}) {
  const calls: RunCall[] = []
  const uploads: Upload[] = []
  const runner = (command: string, args: string[], runOptions?: Record<string, unknown>) => {
    const call = { command, args, options: runOptions }
    calls.push(call)
    options.onCall?.(call)
    const failure = options.fail?.(call)
    if (failure?.error) return { status: null, error: failure.error, stdout: "", stderr: "" }
    if (failure?.status !== undefined) return { status: failure.status, stdout: "", stderr: "" }
    if (command === "scp") {
      uploads.push({ source: args[2]!, remoteDest: args[3]!, content: readFileSync(args[2]!) })
    }
    if (command === "npm" && args[0] === "pack") {
      const destination = args[args.indexOf("--pack-destination") + 1]!
      writeFileSync(path.join(destination, "packed.tgz"), options.tarballContent ?? "tarball-bytes")
    }
    return { status: 0, stdout: "", stderr: "" }
  }
  return Object.assign(runner, { calls, uploads })
}
