#!/usr/bin/env node
// Publishes the package in the current repository to the static npm registry on spb.
//
//   node scripts/publish-registry.mjs [patch|minor|major]
//
// The command snapshots package.json and package-lock.json, bumps the version when it
// already exists in the registry (default: patch), runs the repo check, packs the package,
// updates the packument and uploads the tarball and metadata over SSH/SCP.

import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const REGISTRY_URL = (process.env.NPM_REGISTRY_URL ?? "https://npm.bunny-kingsnake.ts.net").replace(/\/$/, "")
const SSH_HOST = process.env.NPM_REGISTRY_SSH_HOST ?? "spb-ipv4"
const REMOTE_ROOT = "/srv/npm-registry"
const bump = process.argv[2] ?? "patch"

if (!["patch", "minor", "major"].includes(bump)) {
  console.error(`unknown bump "${bump}"; expected patch, minor or major`)
  process.exit(2)
}

function fail(message) {
  console.error(message)
  process.exit(1)
}

function quoteForCmd(value) {
  return /[\s"]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function run(command, args, options = {}) {
  const useShell = process.platform === "win32" && command === "npm"
  const r = useShell
    ? spawnSync(`npm ${args.map(quoteForCmd).join(" ")}`, {
        stdio: options.capture ? "pipe" : "inherit",
        encoding: "utf8",
        shell: true,
        ...options,
      })
    : spawnSync(command, args, {
        stdio: options.capture ? "pipe" : "inherit",
        encoding: "utf8",
        ...options,
      })
  if (r.error) throw r.error
  if (r.status !== 0 && !options.allowFail) {
    throw new Error(`${command} ${args.join(" ")} exited with ${r.status}`)
  }
  return r
}

function parseVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!m) fail(`unsupported version "${version}" in package.json`)
  return m.slice(1).map(Number)
}

function nextVersion(version, kind) {
  let [major, minor, patch] = parseVersion(version)
  if (kind === "major") {
    major += 1
    minor = 0
    patch = 0
  } else if (kind === "minor") {
    minor += 1
    patch = 0
  } else {
    patch += 1
  }
  return `${major}.${minor}.${patch}`
}

function fetchPackument(name) {
  const encoded = encodeURIComponent(name)
  return fetch(`${REGISTRY_URL}/${encoded}`, { signal: AbortSignal.timeout(15000) }).then(async (res) => {
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`registry returned ${res.status} for ${name}`)
    return res.json()
  })
}

function sha1Hex(buffer) {
  return createHash("sha1").update(buffer).digest("hex")
}

function sha512Base64(buffer) {
  return `sha512-${createHash("sha512").update(buffer).digest("base64")}`
}

function upload(source, remoteDest) {
  run("scp", ["-O", "-q", source, `${SSH_HOST}:${remoteDest}`])
}

const packageJsonPath = join(process.cwd(), "package.json")
const lockPath = join(process.cwd(), "package-lock.json")
if (!existsSync(packageJsonPath)) fail(`no package.json in ${process.cwd()}`)
const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"))
if (!pkg.name || !pkg.version) fail("package.json needs name and version")
const m = /^@([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/i.exec(pkg.name)
if (!m) fail(`package name must be scoped @scope/name, got "${pkg.name}"`)
const scope = `@${m[1]}`
const shortName = m[2]

const packageSnapshot = readFileSync(packageJsonPath)
const lockSnapshot = existsSync(lockPath) ? readFileSync(lockPath) : null
const tempDir = mkdtempSync(join(tmpdir(), `${shortName}-pack-`))
let uploadedMetadata = false
let metadataTempRemote = null

function restore() {
  writeFileSync(packageJsonPath, packageSnapshot)
  if (lockSnapshot) writeFileSync(lockPath, lockSnapshot)
  else if (existsSync(lockPath)) rmSync(lockPath, { force: true })
}

try {
  const existing = await fetchPackument(pkg.name)
  const currentVersion = pkg.version
  let version = currentVersion

  if (existing?.versions?.[currentVersion]) {
    version = nextVersion(currentVersion, bump)
    pkg.version = version
    writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`)
    if (existsSync(lockPath)) {
      const lock = JSON.parse(readFileSync(lockPath, "utf8"))
      lock.version = version
      if (lock.packages?.[""]) lock.packages[""].version = version
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
    }
    console.log(`${pkg.name}: ${currentVersion} is already published, bumped to ${version}`)
  }

  run("npm", ["run", "check", "--if-present"])

  run("npm", ["pack", "--pack-destination", tempDir, "--silent"])
  const packed = readdirSync(tempDir).filter((f) => f.endsWith(".tgz"))
  if (packed.length !== 1) throw new Error(`expected one packed tarball, got ${packed.join(", ")}`)
  const tarballPath = join(tempDir, packed[0])
  const tarballName = `${shortName}-${version}.tgz`
  const tarballLocal = join(tempDir, tarballName)
  renameSync(tarballPath, tarballLocal)
  const tarball = readFileSync(tarballLocal)

  const tarballUrl = `${REGISTRY_URL}/tarballs/${scope}/${shortName}/${tarballName}`
  const versionMeta = {
    ...pkg,
    _id: `${pkg.name}@${version}`,
    dist: {
      tarball: tarballUrl,
      shasum: sha1Hex(tarball),
      integrity: sha512Base64(tarball),
    },
  }
  const now = new Date().toISOString()
  const packument = existing ?? {
    _id: pkg.name,
    name: pkg.name,
    "dist-tags": {},
    versions: {},
    time: { created: now },
  }
  delete packument.readme
  packument.name = pkg.name
  packument._id = pkg.name
  packument["dist-tags"] = { ...(packument["dist-tags"] ?? {}), latest: version }
  packument.versions = { ...(packument.versions ?? {}), [version]: versionMeta }
  packument.time = { ...(packument.time ?? { created: now }), [version]: now, modified: now }
  packument.modified = now
  if (pkg.description) packument.description = pkg.description
  if (pkg.license) packument.license = pkg.license

  const metadataPath = join(tempDir, shortName)
  writeFileSync(metadataPath, `${JSON.stringify(packument)}\n`)
  const stamp = `${Date.now()}-${process.pid}`
  metadataTempRemote = `${REMOTE_ROOT}/.metadata-${shortName}-${stamp}.tmp`
  const tarballTempRemote = `${REMOTE_ROOT}/.tarball-${shortName}-${stamp}.tmp`

  const remoteTarballDir = `${REMOTE_ROOT}/tarballs/${scope}/${shortName}`
  const remoteTarballFinal = `${remoteTarballDir}/${tarballName}`
  const remoteMetadataDir = `${REMOTE_ROOT}/${scope}`
  const remoteMetadataFinal = `${remoteMetadataDir}/${shortName}`

  run("ssh", [SSH_HOST, `mkdir -p '${remoteMetadataDir}' '${remoteTarballDir}' && chmod 755 '${remoteMetadataDir}' '${remoteTarballDir}'`])
  upload(tarballLocal, tarballTempRemote)
  run("ssh", [SSH_HOST, `chmod 644 '${tarballTempRemote}' && mv -f '${tarballTempRemote}' '${remoteTarballFinal}'`])
  upload(metadataPath, metadataTempRemote)
  run("ssh", [SSH_HOST, `chmod 644 '${metadataTempRemote}' && mv -f '${metadataTempRemote}' '${remoteMetadataFinal}'`])
  uploadedMetadata = true

  console.log(`published ${pkg.name}@${version}`)
  console.log(`  ${tarballUrl}`)
  console.log(`  ${REGISTRY_URL}/${encodeURIComponent(pkg.name)}`)
} catch (error) {
  if (!uploadedMetadata) restore()
  if (metadataTempRemote) {
    run("ssh", [SSH_HOST, `rm -f '${metadataTempRemote}'`], { allowFail: true })
  }
  console.error(`publish failed: ${error.message}`)
  process.exit(1)
} finally {
  rmSync(tempDir, { recursive: true, force: true })
}
