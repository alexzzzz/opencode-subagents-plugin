import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { createHash } from "node:crypto"

const root = path.resolve(import.meta.dir, "..")
const nativeDir = path.join(root, "native")
const built = path.join(nativeDir, "build", "Release", "replace_file.node")
const target = path.join(nativeDir, "replace-file.win32-x64.node")
const hashFile = path.join(nativeDir, "replace-file.win32-x64.sha256")

if (process.platform !== "win32" || process.arch !== "x64") {
  console.error(`build:native requires win32-x64; this host is ${process.platform}/${process.arch}.`)
  process.exit(1)
}

const nodeGypScript = path.join(root, "node_modules", "node-gyp", "bin", "node-gyp.js")
const result = spawnSync(process.env.NODE_BINARY ?? "node", [nodeGypScript, "rebuild", "--arch=x64"], {
  cwd: nativeDir,
  stdio: "inherit",
  shell: process.platform === "win32",
})

if (result.error) {
  console.error(`Unable to start node-gyp: ${result.error.message}`)
  process.exit(1)
}
if (result.status !== 0) {
  console.error(`node-gyp failed with exit code ${result.status ?? "unknown"}.`)
  console.error("Blocker: a working Visual Studio C++ toolchain and Python are required for build:native.")
  process.exit(result.status ?? 1)
}

await mkdir(nativeDir, { recursive: true })
await copyFile(built, target)
const bytes = await readFile(target)
const hash = createHash("sha256").update(bytes).digest("hex")
await writeFile(hashFile, `${hash}  ${path.basename(target)}\n`, "utf8")
console.log(`Built ${target}`)
console.log(`SHA-256 ${hash}`)
