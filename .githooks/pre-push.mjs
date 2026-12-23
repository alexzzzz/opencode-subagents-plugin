#!/usr/bin/env node
// Pre-push auto-publish for pushes to main.
//
// The publish scripts keep package.json bumped after a successful upload.
// This hook runs that script, commits the bump as `chore: release <version>`,
// and asks for one more `git push` so the release commit is included. A marker
// in the git directory makes that second push skip the publish step.
//
// Before publishing, the hook refuses untracked files that `npm pack` would
// include but the pushed commit lacks, including gitignored files under the
// manifest's `files` paths. Gitignored files under `publishGenerated` paths are
// allowed because the publish check rebuilds those generated outputs.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import process from "node:process"

const cwd = process.cwd()
const ZERO_SHA = /^0+$/
const ALWAYS_IGNORED = ["node_modules", ".git"]
const SEARCH_EXCLUDES = ["node_modules", ".git", ".worktrees", ".temp"]
const ignoreRuleCache = new Map()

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

function normalizePattern(entry) {
  const trimmed = entry.trim().replaceAll("\\", "/").replace(/^\.\//, "").replace(/^\/+/, "")
  const stripped = trimmed.replace(/\/+$/, "")
  return stripped === "" ? "." : stripped
}

function hasGlobMagic(pattern) {
  return /[*?[{[\]]/.test(pattern)
}

function expandBraces(pattern) {
  const open = pattern.indexOf("{")
  if (open === -1) return [pattern]
  let depth = 0
  let close = -1
  for (let index = open; index < pattern.length; index++) {
    if (pattern[index] === "{") depth += 1
    else if (pattern[index] === "}") {
      depth -= 1
      if (depth === 0) {
        close = index
        break
      }
    }
  }
  if (close === -1) return [pattern]
  const body = pattern.slice(open + 1, close)
  const alternatives = []
  let start = 0
  depth = 0
  for (let index = 0; index < body.length; index++) {
    if (body[index] === "{") depth += 1
    else if (body[index] === "}") depth -= 1
    else if (body[index] === "," && depth === 0) {
      alternatives.push(body.slice(start, index))
      start = index + 1
    }
  }
  alternatives.push(body.slice(start))
  if (alternatives.length === 1) return [pattern]
  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(close + 1)
  const expanded = []
  for (const alternative of alternatives) {
    for (const result of expandBraces(prefix + alternative + suffix)) expanded.push(result)
  }
  return expanded
}

function globSource(pattern) {
  let source = ""
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index]
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        while (pattern[index + 1] === "*") index += 1
        if (pattern[index + 1] === "/") {
          index += 1
          source += "(?:.*/)?"
        } else {
          source += ".*"
        }
      } else {
        source += "[^/]*"
      }
    } else if (char === "?") {
      source += "[^/]"
    } else if (char === "[") {
      const match = /^\[([!^]?)([^\]]+)\]/.exec(pattern.slice(index))
      if (match === null) {
        source += "\\["
      } else {
        source += `[${match[1] === "" ? "" : "^"}${match[2].replace(/\\/g, "\\\\")}]`
        index += match[0].length - 1
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    }
  }
  return source
}

function createPathMatcher(entry) {
  if (entry === ".") return () => true
  if (!hasGlobMagic(entry)) {
    return (file) => file === entry || file.startsWith(`${entry}/`)
  }
  const regexes = expandBraces(entry).map((pattern) => new RegExp(`^${globSource(pattern)}$`))
  return (file) => {
    if (regexes.some((regex) => regex.test(file))) return true
    let slash = file.indexOf("/")
    while (slash !== -1) {
      if (regexes.some((regex) => regex.test(file.slice(0, slash)))) return true
      slash = file.indexOf("/", slash + 1)
    }
    return false
  }
}

function packagedRules(pkg) {
  const entries = Array.isArray(pkg.files) ? pkg.files.filter((entry) => typeof entry === "string") : []
  const rules = []
  for (const raw of entries) {
    const entry = raw.trim()
    if (entry === "") continue
    const negated = entry.startsWith("!")
    const pattern = normalizePattern(negated ? entry.slice(1) : entry)
    if (pattern === "") continue
    rules.push({ negated, pattern, matches: createPathMatcher(pattern) })
  }
  return rules
}

function alwaysPackedSpecs(pkg) {
  const specs = ["package.json", "README*", "LICENSE*", "LICENCE*"]
  const addTarget = (value) => {
    if (typeof value === "string" && value.trim() !== "") specs.push(normalizePattern(value))
  }
  addTarget(pkg.main)
  if (typeof pkg.bin === "string") addTarget(pkg.bin)
  else if (pkg.bin && typeof pkg.bin === "object") {
    for (const value of Object.values(pkg.bin)) addTarget(value)
  }
  return [...new Set(specs)]
}

function matchesFilesRules(file, rules) {
  let included = false
  for (const rule of rules) {
    if (rule.matches(file)) included = !rule.negated
  }
  return included
}

function isPackagedPath(file, pkg, rules, alwaysMatchers) {
  if (file === "package.json") return true
  if (alwaysMatchers.some((matches) => matches(file))) return true
  if (!Array.isArray(pkg.files)) return true
  return matchesFilesRules(file, rules)
}

function staticRoot(pattern) {
  if (!hasGlobMagic(pattern)) return pattern
  const prefix = pattern.slice(0, pattern.search(/[*?[{[\]]/))
  if (prefix === "") return "."
  const slash = prefix.lastIndexOf("/")
  return slash === -1 ? "." : prefix.slice(0, slash) || "."
}

function searchRoots(pkg, rules) {
  const roots = new Set()
  for (const rule of rules) {
    if (!rule.negated) roots.add(staticRoot(rule.pattern))
  }
  for (const spec of alwaysPackedSpecs(pkg)) roots.add(staticRoot(spec))
  if (roots.size === 0) roots.add(".")
  return [...roots]
}

function pathspecs(roots) {
  const specs = roots.map((root) => (root === "." ? "." : `:(literal)${root}`))
  if (roots.includes(".")) {
    for (const dir of SEARCH_EXCLUDES) specs.push(`:(exclude)${dir}`)
  }
  return specs
}

function listUntracked(args, roots) {
  const output = runGit(["ls-files", "--others", "-z", ...args, "--", ...pathspecs(roots)])
  return output.split("\0").filter(Boolean)
}

function globToRegex(pattern) {
  let out = ""
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          out += "(?:.*/)?"
          index += 2
        } else {
          out += ".*"
          index += 1
        }
      } else {
        out += "[^/]*"
      }
    } else if (char === "?") {
      out += "[^/]"
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
    }
  }
  return out
}

function parseIgnoreRule(rawLine) {
  let line = rawLine.replace(/\r$/, "")
  if (line.trim() === "" || line.startsWith("#")) return null
  if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1)
  let negated = false
  if (line.startsWith("!")) {
    negated = true
    line = line.slice(1)
  }
  line = line.replace(/\s+$/, "")
  if (line === "") return null
  const directoryOnly = line.endsWith("/")
  if (directoryOnly) line = line.slice(0, -1)
  const anchored = line.startsWith("/") || line.includes("/")
  if (line.startsWith("/")) line = line.slice(1)
  if (line === "") return null
  const prefix = anchored ? "^" : "(?:^|/)"
  const suffix = directoryOnly ? "/" : "(?:$|/)"
  return { negated, regex: new RegExp(`${prefix}${globToRegex(line)}${suffix}`) }
}

function ignoreRulesFor(directory) {
  if (!ignoreRuleCache.has(directory)) {
    const npmignore = path.join(directory, ".npmignore")
    const gitignore = path.join(directory, ".gitignore")
    const ignoreFile = existsSync(npmignore) ? npmignore : existsSync(gitignore) ? gitignore : null
    const rules = ignoreFile
      ? readFileSync(ignoreFile, "utf8").split(/\r?\n/).map(parseIgnoreRule).filter(Boolean)
      : []
    ignoreRuleCache.set(directory, rules)
  }
  return ignoreRuleCache.get(directory)
}

function isExcludedByNpmIgnore(relativePath, filesSpecified) {
  if (ALWAYS_IGNORED.some((dir) => relativePath === dir || relativePath.startsWith(`${dir}/`))) {
    return true
  }
  const checks = []
  if (!filesSpecified) {
    checks.push({ directory: cwd, relative: relativePath })
  }
  let prefix = ""
  for (const directory of relativePath.split("/").slice(0, -1)) {
    prefix = prefix ? `${prefix}/${directory}` : directory
    checks.push({
      directory: path.join(cwd, prefix),
      relative: relativePath.slice(prefix.length + 1),
    })
  }
  let ignored = false
  for (const check of checks) {
    for (const rule of ignoreRulesFor(check.directory)) {
      if (rule.regex.test(check.relative)) ignored = !rule.negated
    }
  }
  return ignored
}

function untrackedPackagedFiles(pkg) {
  const filesSpecified = Array.isArray(pkg.files)
  const rules = packagedRules(pkg)
  const alwaysMatchers = alwaysPackedSpecs(pkg).map(createPathMatcher)
  const roots = searchRoots(pkg, rules)
  const normal = listUntracked(["--exclude-standard"], roots)
  const ignored = listUntracked(["--ignored", "--exclude-standard"], roots)
  const ignoredSet = new Set(ignored)
  const candidates = new Set(normal)
  if (filesSpecified) {
    for (const file of ignored) candidates.add(file)
  } else if (existsSync(path.join(cwd, ".npmignore"))) {
    for (const file of ignored) candidates.add(file)
  }
  const generated = Array.isArray(pkg.publishGenerated)
    ? pkg.publishGenerated
        .filter((entry) => typeof entry === "string")
        .map(normalizePattern)
        .filter((entry) => entry !== ".")
    : []
  const isGenerated = (file) => generated.some((entry) => file === entry || file.startsWith(`${entry}/`))
  return [...candidates]
    .filter((file) => isPackagedPath(file, pkg, rules, alwaysMatchers))
    .filter((file) => !isExcludedByNpmIgnore(file, filesSpecified))
    .filter((file) => !(ignoredSet.has(file) && isGenerated(file)))
    .sort()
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

const untracked = untrackedPackagedFiles(pkg)
if (untracked.length > 0) {
  fail(
    `Refusing to publish: untracked packaged files are absent from the pushed commit:\n${untracked
      .map((file) => `  ${file}`)
      .join("\n")}\nAdd or remove them before pushing main so the published package matches the commit.`,
  )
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
