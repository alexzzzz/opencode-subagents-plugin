import { mkdir } from "node:fs/promises"
import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const outdir = path.join(root, "dist")
await mkdir(outdir, { recursive: true })

const external = [
  "@opencode/plugin",
  "@opencode/plugin/rpc",
  "@opencode/plugin/tui",
  "@opencode/plugin/tui/context",
  "@opencode/client",
  "@opencode/theme",
  "@opentui/core",
  "@opentui/solid",
  "solid-js",
]

const server = await Bun.build({
  entrypoints: [path.join(root, "src", "server.ts"), path.join(root, "src", "rpc.ts")],
  outdir,
  target: "bun",
  format: "esm",
  external,
})

if (!server.success) {
  for (const log of server.logs) console.error(log)
  process.exit(1)
}

const tui = await Bun.build({
  entrypoints: [path.join(root, "src", "tui.tsx")],
  outdir,
  target: "bun",
  format: "esm",
  external,
})

if (!tui.success) {
  for (const log of tui.logs) console.error(log)
  process.exit(1)
}

console.log(`Built ${server.outputs.length + tui.outputs.length} files into ${outdir}`)
