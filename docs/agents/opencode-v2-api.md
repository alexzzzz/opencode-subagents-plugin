# OpenCode v2 plugin API

Shapes this repository depends on, checked against the installed 2.4.1 packages. Read the source of truth when a detail matters:

- Server plugin: `node_modules/@opencode/plugin/dist/promise/`
- TUI plugin: `node_modules/@opencode/plugin/dist/tui/`
- Generated client types: `node_modules/@opencode/client/dist/promise/generated/types.d.ts`

## Entrypoints

`package.json` `exports` maps `.` to `src/server.ts`, `./tui` to `src/tui.tsx`, and `./rpc` to `src/rpc.ts`.

- Server: `Plugin.define({ id, setup(ctx) })` from `@opencode/plugin`.
- TUI: `Plugin.define({ id, setup(context) })` from `@opencode/plugin/tui`; the `Context` type comes from `@opencode/plugin/tui/context`.

## Result wrappers

Promise client methods such as `ctx.agent.list()`, `ctx.agent.get()`, and `ctx.plugin.list()` return `{ location, data }`. Read `.data`; a bare array is not the return value.

- `ctx.agent.get({ agentID })`, `ctx.agent.reload()`.
- `AgentInfo` from `ctx.agent.list()` / `ctx.agent.get()` has no source path field, so effective-only project or system agents expose no configuration file path to the plugin.
- The `agent.transform` editor and the TUI collections `context.data.location.*` return bare arrays.
- `ctx.options` is a loose `Record<string, any>`; `configDir` is read as `ctx.options.configDir`.
- `ctx.app` is `{ name, version, channel }`.

## RPC

```ts
Rpc.define({ id: "example.manager", methods: { ping: { input, output } }, events: {} })
```

- Server: `ctx.rpc.register(definition, handlers)`.
- Client: `context.client.rpc(definition).ping(input)`.
- HTTP: `POST /api/rpc/<id>/<method>` with body `{"input": ...}`.

A missing body answers `rpc.invalid_input: expected object, received undefined`. A call made before the plugin setup finished answers `rpc.unavailable`; call again. The `events` key is required by `Rpc.define`.

## Events

`ctx.event.subscribe({ types, signal })` yields `{ type }` entries. `config.updated` and `agent.updated` fire after a configuration write; the rebuilt agent state can trail the event by a moment, so poll the effective value before calling a result masked.

## TUI

- `context.client.rpc(definition)` for server methods.
- `context.data.location.<collection>.list(location)` returns the local store's array; `sync(location)` refreshes it.
- `context.ui.dialog.set/show/clear`, `context.ui.toast.show`.
- `context.keymap.layer(() => ({ mode, priority, commands }))`.
- Enter arrives as `key.name === "return"`.
- Textarea content is read through a `ref` to `TextareaRenderable` and its `plainText`.

## Live server

The running OpenCode server answers without a port or password:

```sh
opencode api get /api/plugin
opencode api post /api/rpc/<id>/<method> -d '{"input":{}}'
```
