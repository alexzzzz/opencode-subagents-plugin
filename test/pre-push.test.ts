import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const workspaces: string[] = []

setDefaultTimeout(120_000)

type Fixture = {
  root: string
  dir: string
  remote: string
  marker: string
  git: (args: string[], options?: { cwd?: string; env?: Record<string, string> }) => ReturnType<typeof spawnSync>
}

afterEach(() => {
  for (const dir of workspaces.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function createFixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "pre-push-test-"))
  workspaces.push(root)
  const dir = path.join(root, "repo")
  const remote = path.join(root, "remote.git")
  const marker = path.join(root, "publisher-ran")
  const gitConfig = path.join(root, "gitconfig")
  mkdirSync(path.join(dir, ".githooks"), { recursive: true })
  mkdirSync(path.join(dir, "scripts"), { recursive: true })
  mkdirSync(path.join(dir, "src"), { recursive: true })
  mkdirSync(path.join(dir, "native"), { recursive: true })
  writeFileSync(gitConfig, "")

  copyFileSync(path.join(repoRoot, ".githooks", "pre-push"), path.join(dir, ".githooks", "pre-push"))
  copyFileSync(path.join(repoRoot, ".githooks", "pre-push.mjs"), path.join(dir, ".githooks", "pre-push.mjs"))
  writeFileSync(
    path.join(dir, "scripts", "publish-registry.mjs"),
    'import { writeFileSync } from "node:fs"\nwriteFileSync(process.env.PUBLISH_MARKER, "published\\n")\n',
  )
  writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "@alexzzzz/opencode-subagents-plugin",
        version: "0.1.7",
        type: "module",
        files: ["src", "native", "scripts", "README.md"],
      },
      null,
      2,
    )}\n`,
  )
  writeFileSync(path.join(dir, ".gitignore"), "native/build/\n")
  writeFileSync(path.join(dir, "README.md"), "# Fixture\n")
  writeFileSync(path.join(dir, "src", "index.ts"), "export {}\n")
  writeFileSync(path.join(dir, "native", "placeholder.txt"), "native\n")

  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Hook Test",
    GIT_AUTHOR_EMAIL: "hook-test@example.com",
    GIT_COMMITTER_NAME: "Hook Test",
    GIT_COMMITTER_EMAIL: "hook-test@example.com",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "commit.gpgsign",
    GIT_CONFIG_VALUE_0: "false",
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: ".githooks",
  }
  const git: Fixture["git"] = (args, options = {}) =>
    spawnSync("git", args, {
      cwd: options.cwd ?? dir,
      encoding: "utf8",
      env: { ...env, ...options.env },
      windowsHide: true,
    })

  expectStatus(git(["init", "--bare", remote], { cwd: root }), "init bare remote")
  expectStatus(git(["init", "-b", "main"]), "init local repo")
  expectStatus(git(["add", "-A"]), "stage fixture")
  expectStatus(git(["update-index", "--chmod=+x", ".githooks/pre-push"]), "mark hook executable")
  expectStatus(git(["commit", "-m", "initial commit"]), "commit fixture")
  expectStatus(git(["remote", "add", "origin", remote]), "add remote")

  return { root, dir, remote, marker, git }
}

function expectStatus(result: ReturnType<typeof spawnSync>, label: string): void {
  if (result.status !== 0) {
    throw new Error(`${label} failed (${result.status}): ${String(result.stderr ?? "")}${String(result.stdout ?? "")}`)
  }
}

function commitChange(fixture: Fixture): void {
  writeFileSync(path.join(fixture.dir, "README.md"), "# Fixture\n\nchanged\n")
  expectStatus(fixture.git(["add", "README.md"]), "stage README change")
  expectStatus(fixture.git(["commit", "-m", "update readme"]), "commit README change")
}

function combinedOutput(result: ReturnType<typeof spawnSync>): string {
  return `${String(result.stdout ?? "")}\n${String(result.stderr ?? "")}`
}

describe("pre-push hook untracked packaged files", () => {
  for (const [relativePath, kind] of [
    ["src/untracked.ts", "source"],
    ["native/untracked.txt", "native"],
    ["scripts/untracked.mjs", "script"],
    ["native/build/generated.bin", "ignored native build"],
  ] as const) {
    test(`refuses a push to main when an untracked packaged ${kind} file exists`, () => {
      const fixture = createFixture()
      commitChange(fixture)
      const filePath = path.join(fixture.dir, relativePath)
      mkdirSync(path.dirname(filePath), { recursive: true })
      writeFileSync(filePath, "untracked\n")

      const result = fixture.git(["push", "origin", "main"], { env: { PUBLISH_MARKER: fixture.marker } })

      expect(result.status).not.toBe(0)
      expect(combinedOutput(result)).toContain(relativePath)
      expect(combinedOutput(result)).toMatch(/untracked/iu)
      expect(existsSync(fixture.marker)).toBe(false)
      expect(existsSync(filePath)).toBe(true)
    })
  }

  test("allows a clean committed tree to reach the publisher", () => {
    const fixture = createFixture()
    commitChange(fixture)
    const head = String(fixture.git(["rev-parse", "HEAD"]).stdout).trim()

    const result = fixture.git(["push", "origin", "main"], { env: { PUBLISH_MARKER: fixture.marker } })

    expect(result.status).toBe(0)
    expect(existsSync(fixture.marker)).toBe(true)
    expect(readFileSync(fixture.marker, "utf8")).toBe("published\n")
    const remoteHead = String(fixture.git(["rev-parse", "refs/heads/main"], { cwd: fixture.remote }).stdout).trim()
    expect(remoteHead).toBe(head)
    expect(combinedOutput(result)).toContain("[pre-push] Publishing")
  })
})
