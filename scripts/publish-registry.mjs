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
import { pathToFileURL } from "node:url"

const DEFAULT_REGISTRY_URL = "https://npm.bunny-kingsnake.ts.net"
const DEFAULT_SSH_HOST = "spb-ipv4"
const REMOTE_ROOT = "/srv/npm-registry"

function quoteForCmd(value) {
  return /[\s"]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function defaultRunner(platform, cwd) {
  return (command, args, options = {}) => {
    const useShell = platform === "win32" && command === "npm"
    const capture = Boolean(options.capture)
    if (useShell) {
      return spawnSync(`npm ${args.map(quoteForCmd).join(" ")}`, {
        stdio: capture ? "pipe" : "inherit",
        encoding: "utf8",
        shell: true,
        cwd,
      })
    }
    return spawnSync(command, args, {
      stdio: capture ? "pipe" : "inherit",
      encoding: "utf8",
      cwd,
    })
  }
}

function parseVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!m) throw new Error(`unsupported version "${version}" in package.json`)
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

function sha1Hex(buffer) {
  return createHash("sha1").update(buffer).digest("hex")
}

function sha512Base64(buffer) {
  return `sha512-${createHash("sha512").update(buffer).digest("base64")}`
}

export async function publishRegistry(options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const registryUrl = (env.NPM_REGISTRY_URL ?? DEFAULT_REGISTRY_URL).replace(/\/$/, "")
  const sshHost = env.NPM_REGISTRY_SSH_HOST ?? DEFAULT_SSH_HOST
  const bump = options.bump ?? process.argv[2] ?? "patch"
  const fetchImpl = options.fetch ?? globalThis.fetch
  const spawnCommand = options.run ?? defaultRunner(platform, cwd)
  const tempRoot = options.tempRoot ?? tmpdir()
  const now = options.now ?? (() => new Date())
  const stamp = options.stamp ?? `${Date.now()}-${process.pid}`
  const log = options.log ?? ((...args) => console.log(...args))
  const logError = options.error ?? ((...args) => console.error(...args))

  const fail = (exitCode, message, fields = {}) => {
    logError(message)
    return { exitCode, error: message, name: null, version: null, bumped: false, ...fields }
  }

  if (!["patch", "minor", "major"].includes(bump)) {
    return fail(2, `unknown bump "${bump}"; expected patch, minor or major`)
  }

  function run(command, args, runOptions = {}) {
    const r = spawnCommand(command, args, runOptions)
    if (r.error) throw r.error
    if (r.status !== 0 && !runOptions.allowFail) {
      throw new Error(`${command} ${args.join(" ")} exited with ${r.status}`)
    }
    return r
  }

  async function fetchPackument(name) {
    const encoded = encodeURIComponent(name)
    const res = await fetchImpl(`${registryUrl}/${encoded}`, { signal: AbortSignal.timeout(15000) })
    if (res.status === 404) return null
    if (!res.ok) throw new Error(`registry returned ${res.status} for ${name}`)
    return res.json()
  }

  function upload(source, remoteDest) {
    run("scp", ["-O", "-q", source, `${sshHost}:${remoteDest}`])
  }

  const packageJsonPath = join(cwd, "package.json")
  const lockPath = join(cwd, "package-lock.json")
  if (!existsSync(packageJsonPath)) return fail(1, `no package.json in ${cwd}`)
  let pkg
  try {
    pkg = JSON.parse(readFileSync(packageJsonPath, "utf8"))
  } catch (error) {
    return fail(1, error instanceof Error ? error.message : String(error))
  }
  if (!pkg.name || !pkg.version) return fail(1, "package.json needs name and version")
  const m = /^@([a-z0-9][a-z0-9._-]*)\/([a-z0-9][a-z0-9._-]*)$/i.exec(pkg.name)
  if (!m) return fail(1, `package name must be scoped @scope/name, got "${pkg.name}"`)
  const scope = `@${m[1]}`
  const shortName = m[2]

  const packageSnapshot = readFileSync(packageJsonPath)
  const lockSnapshot = existsSync(lockPath) ? readFileSync(lockPath) : null
  const tempDir = mkdtempSync(join(tempRoot, `${shortName}-pack-`))
  let uploadedMetadata = false
  let metadataTempRemote = null
  let version = pkg.version
  let bumped = false

  function restore() {
    writeFileSync(packageJsonPath, packageSnapshot)
    if (lockSnapshot) writeFileSync(lockPath, lockSnapshot)
    else if (existsSync(lockPath)) rmSync(lockPath, { force: true })
  }

  try {
    const existing = await fetchPackument(pkg.name)
    const currentVersion = pkg.version
    version = currentVersion

    if (existing?.versions?.[currentVersion]) {
      version = nextVersion(currentVersion, bump)
      bumped = true
      pkg.version = version
      writeFileSync(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`)
      if (existsSync(lockPath)) {
        const lock = JSON.parse(readFileSync(lockPath, "utf8"))
        lock.version = version
        if (lock.packages?.[""]) lock.packages[""].version = version
        writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
      }
      log(`${pkg.name}: ${currentVersion} is already published, bumped to ${version}`)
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

    const tarballUrl = `${registryUrl}/tarballs/${scope}/${shortName}/${tarballName}`
    const versionMeta = {
      ...pkg,
      _id: `${pkg.name}@${version}`,
      dist: {
        tarball: tarballUrl,
        shasum: sha1Hex(tarball),
        integrity: sha512Base64(tarball),
      },
    }
    const timestamp = now().toISOString()
    const packument = existing ?? {
      _id: pkg.name,
      name: pkg.name,
      "dist-tags": {},
      versions: {},
      time: { created: timestamp },
    }
    delete packument.readme
    packument.name = pkg.name
    packument._id = pkg.name
    packument["dist-tags"] = { ...(packument["dist-tags"] ?? {}), latest: version }
    packument.versions = { ...(packument.versions ?? {}), [version]: versionMeta }
    packument.time = { ...(packument.time ?? { created: timestamp }), [version]: timestamp, modified: timestamp }
    packument.modified = timestamp
    if (pkg.description) packument.description = pkg.description
    if (pkg.license) packument.license = pkg.license

    const metadataPath = join(tempDir, shortName)
    writeFileSync(metadataPath, `${JSON.stringify(packument)}\n`)
    metadataTempRemote = `${REMOTE_ROOT}/.metadata-${shortName}-${stamp}.tmp`
    const tarballTempRemote = `${REMOTE_ROOT}/.tarball-${shortName}-${stamp}.tmp`

    const remoteTarballDir = `${REMOTE_ROOT}/tarballs/${scope}/${shortName}`
    const remoteTarballFinal = `${remoteTarballDir}/${tarballName}`
    const remoteMetadataDir = `${REMOTE_ROOT}/${scope}`
    const remoteMetadataFinal = `${remoteMetadataDir}/${shortName}`

    run("ssh", [sshHost, `mkdir -p '${remoteMetadataDir}' '${remoteTarballDir}' && chmod 755 '${remoteMetadataDir}' '${remoteTarballDir}'`])
    upload(tarballLocal, tarballTempRemote)
    run("ssh", [sshHost, `chmod 644 '${tarballTempRemote}' && mv -f '${tarballTempRemote}' '${remoteTarballFinal}'`])
    upload(metadataPath, metadataTempRemote)
    run("ssh", [sshHost, `chmod 644 '${metadataTempRemote}' && mv -f '${metadataTempRemote}' '${remoteMetadataFinal}'`])
    uploadedMetadata = true

    log(`published ${pkg.name}@${version}`)
    log(`  ${tarballUrl}`)
    log(`  ${registryUrl}/${encodeURIComponent(pkg.name)}`)
    return { exitCode: 0, error: null, name: pkg.name, version, bumped }
  } catch (error) {
    if (!uploadedMetadata) restore()
    if (metadataTempRemote) {
      try {
        run("ssh", [sshHost, `rm -f '${metadataTempRemote}'`], { allowFail: true })
      } catch {
        // Remote cleanup is best effort; the original failure is reported below.
      }
    }
    const message = error instanceof Error ? error.message : String(error)
    logError(`publish failed: ${message}`)
    return { exitCode: 1, error: message, name: pkg.name, version, bumped }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const result = await publishRegistry()
  if (result.exitCode !== 0) process.exit(result.exitCode)
}
