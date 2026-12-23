#!/usr/bin/env node
// Pre-push auto-publish for pushes to main.
//
// The publish scripts keep package.json bumped after a successful upload.
// This hook runs that script, commits the bump as `chore: release <version>`,
// and asks for one more `git push` so the release commit is included. A marker
// in the git directory makes that second push skip the publish step.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import process from "node:process"

const cwd = process.cwd()
const ZERO_SHA = /^0+$/

function fail(message) {
  console.error(`[pre-push] ${message}`)
  process.exit(1)
}

function git(args, options = {}) {
  return spawnSync("git", args, { cwd, encoding: "utf8", ...options })
}

function runGit(args) {
  const result = git(args)
  if (result.error) fail(`git ${args.join(" ")} failed: ${result.error.message}`)
  if (result.status !== 0) fail(result.stderr.trim() || `git ${args.join(" ")} exited with ${result.status}`)
  return result.stdout.trim()
}

function readPackage() {
  try {
    return JSON.parse(readFileSync(packageJsonPath, "utf8"))
  } catch (error) {
    fail(`cannot read package.json: ${error.message}`)
  }
}

const input = readFileSync(0, "utf8")
const mainUpdates = input
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => line.trim().split(/\s+/))
  .filter(
    (parts) =>
      parts.length >= 4 &&
      parts[2] === "refs/heads/main" &&
      !ZERO_SHA.test(parts[1]) &&
      parts[1] !== parts[3],
  )

if (mainUpdates.length === 0) process.exit(0)

const head = runGit(["rev-parse", "HEAD"])
if (!mainUpdates.some((parts) => parts[1] === head)) {
  fail("Only a push of the checked-out main commit can auto-publish. Switch to main and push it.")
}

const packageJsonPath = path.join(cwd, "package.json")
const publishScript = path.join(cwd, "scripts", "publish-registry.mjs")
if (!existsSync(packageJsonPath) || !existsSync(publishScript)) {
  fail("package.json or scripts/publish-registry.mjs is missing; cannot publish.")
}

let pkg = readPackage()
const name = pkg.name ?? "package"
const packagedPaths = (Array.isArray(pkg.files) ? pkg.files : [])
  .filter((entry) => typeof entry === "string")
  .map((entry) => entry.replace(/^\.\//, "").replace(/\/+$/, ""))
  .filter(Boolean)

if (packagedPaths.length > 0) {
  const untracked = git(["ls-files", "--others", "-z", "--", ...packagedPaths])
  if (untracked.error) fail(`git ls-files failed: ${untracked.error.message}`)
  if (untracked.status !== 0) fail(untracked.stderr.trim() || `git ls-files exited with ${untracked.status}`)
  const untrackedFiles = untracked.stdout.split("\0").filter(Boolean)
  if (untrackedFiles.length > 0) {
    fail(
      `Refusing to publish with untracked packaged files absent from the commit:\n${untrackedFiles
        .map((file) => `  ${file}`)
        .join("\n")}\nCommit or remove them before pushing main.`,
    )
  }
}

const gitDir = runGit(["rev-parse", "--absolute-git-dir"])
const markerPath = path.join(gitDir, "pre-push-published-head")

if (existsSync(markerPath) && readFileSync(markerPath, "utf8").trim() === head) {
  console.log(`[pre-push] ${name}@${pkg.version} was already published for ${head.slice(0, 7)}; continuing push.`)
  process.exit(0)
}

const dirty = runGit(["status", "--porcelain", "--untracked-files=no"])
if (dirty !== "") {
  fail("Working tree has uncommitted tracked changes. Commit or stash them before pushing main so the published package matches the commit.")
}

console.log(`[pre-push] Publishing ${name}@${pkg.version} before pushing main...`)
const published = spawnSync(process.execPath, [publishScript], { cwd, stdio: "inherit", env: process.env })
if (published.error) fail(`Could not run publish-registry.mjs: ${published.error.message}`)
if (published.status !== 0) fail(`Publish failed with exit code ${published.status ?? "unknown"}; push aborted.`)

pkg = readPackage()
const version = pkg.version ?? "unknown"
const changed = runGit(["status", "--porcelain", "--untracked-files=no"])

if (changed !== "") {
  const staged = git(["add", "--update"])
  if (staged.status !== 0) {
    fail(`Published ${name}@${version}, but staging the release changes failed. Commit them manually before pushing.`)
  }
  const committed = spawnSync("git", ["commit", "-m", `chore: release ${version}`], { cwd, stdio: "inherit" })
  if (committed.error || committed.status !== 0) {
    fail(`Published ${name}@${version}, but committing the release changes failed. Commit them manually before pushing.`)
  }
  const releaseHead = runGit(["rev-parse", "HEAD"])
  writeFileSync(markerPath, `${releaseHead}\n`, "utf8")
  console.log(`[pre-push] Published ${name}@${version} and created release commit ${releaseHead.slice(0, 7)}. Push again to send it.`)
  process.exit(1)
}

writeFileSync(markerPath, `${head}\n`, "utf8")
console.log(`[pre-push] Published ${name}@${version}.`)
