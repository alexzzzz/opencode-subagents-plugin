# OpenCode V2 APIs for the Subagent Manager

Status: resolved for the MVP architecture.

## Recommendation

Build one package with three entrypoints:

- `.` is the server plugin. It owns a small typed plugin RPC contract, validation, global-source discovery, conflict checks, and persistence.
- `./tui` is a custom JSX dialog launched by a named keymap command. It reads the effective agent and model catalogs from the connected server and calls the RPC to save.
- `./rpc` exports the shared RPC schemas so the TUI does not duplicate the server contract.

Keep the runtime-only `ctx.agent.transform()` API out of the MVP. It is useful for policy overlays, but it is not durable configuration, has no per-agent source metadata, and is replayed after other plugins. Persist profiles in OpenCode's normal global configuration sources and let the host reload them.

The smallest safe writer runs inside the server plugin, not in the terminal process. It resolves the server's global config directory from `GET /api/config`, reads the JSONC source with server-local filesystem access, applies a JSONC text edit, and atomically replaces the file. A terminal-only writer can use the experimental filesystem endpoint for a whole-file write, but that is a reduced fallback without locking, atomic replacement, or delete semantics. Neither path may guess `~/.config/opencode`, because the server may use `XDG_CONFIG_HOME`, `OPENCODE_CONFIG_DIR`, a remote machine, or a different home directory.

Do not promise a complete "effective rights" view. V2 exposes the effective agent's ordered `permissions` array, which already includes the base and shipped-agent rules and configuration/plugin contributions visible to that location. It does not expose a complete runtime decision for a future child. That decision also depends on inherited session rules, saved project approvals, other plugins' permission hooks, and managed policy. The UI must label its rights panel as a location-specific approximation unless it restricts itself to rules the host actually returned.

## Evidence and confidence

This research targets the installed CLI, `opencode v2.4.1`, and official V2 source at tag [`v2.4.1`](https://github.com/anomalyco/opencode/tree/v2.4.1), commit `6f0514052a3c859894ad01bb14cc14dda1e44b96`. The live read-only checks below used `opencode api get`; they did not change OpenCode configuration. The source checks used the official repository at the same tag.

Confidence labels used in this document:

- **Documented**: stated in the V2 documentation or generated API reference.
- **Source-backed**: visible in the official V2 source or SDK types, but not promised as a stable public contract.
- **Inference**: a design conclusion from the documented merge/evaluation rules.
- **Gap**: no public V2 surface provides the required information or operation.

The V2 docs are the source of truth. Source links explain exact behavior where the docs are intentionally higher-level. V1 plugin APIs and V1 server routes are not candidates.

## Capability matrix

| Needed capability | Documented API or endpoint | Availability | Gap or limitation | Recommended fallback |
| --- | --- | --- | --- | --- |
| Effective agent catalog | `GET /api/agent`; `GET /api/agent/{agentID}`; TUI `context.data.location.agent.list/sync/invalidate`; server `ctx.agent.list/get` | Documented; read-only, location-scoped | Includes effective `Agent.Info`, including hidden maintenance agents; not a source/ownership map | Filter `mode !== "primary"` and normally `hidden === false`; classify sources separately |
| Effective agent definition | `Agent.Info` contains `id`, `name`, optional `model`, `system`, `description`, `mode`, `hidden`, `color`, `steps`, `request`, and ordered `permissions` | Documented | Values are already merged; absent optional fields can mean inherit, omitted, or unavailable in the result | Show effective values; use source documents for editable/override state |
| Built-in baseline | `/agents#built-ins`, `/permissions#defaults`; server `ctx.agent.transform` can inspect the registry after earlier transforms | Documented behavior; no dedicated baseline endpoint | No public `baseline`, `origin`, `builtin`, or per-field provenance on `Agent.Info` | Classify known built-in IDs and calculate reset behavior from source ownership; do not synthesize a baseline from another project's catalog |
| Global JSON agent sources and precedence | `GET /api/config` returns config documents/directories in low-to-high priority order; `/config#locations`; `/agents#formats` | Documented | Directory entries do not enumerate agent Markdown files; document contents can include project/system sources | Keep only the server-reported global document/directory; ignore project sources for the manager |
| Global Markdown agent files | `~/.config/opencode/agents/<name>.md` or `$XDG_CONFIG_HOME/opencode/agents/<name>.md`; `GET /api/fs/list`, `GET /api/fs/read/*` | Documented format; filesystem routes are experimental | Read is location-confined; config response names the directory but not its files | Resolve the global directory first, then list/read it as the location root; alternatively use local filesystem access when available |
| Additional global compatibility sources | Official discovery also includes `~/.agents`, legacy `agent/`, `agents/`, `mode/`, `modes/`, and `~/.claude`; `/migrate-v1#agent-files` documents the legacy directories | Source-backed | No provenance in effective catalog; source trees are broader than the documented MVP store | Restrict MVP writes to the canonical global `agents/` directory and global JSON; surface other contributors as read-only/unknown |
| Model catalog and variants | `GET /api/model` (chat by default); `GET /api/model/default`; TUI `context.data.location.model.*`; `ctx.model.list/default` | Documented; model routes are labelled experimental | Snapshot may precede initial plugin settlement; availability is location- and account-specific; inactive source models are not in the normal list | Sync again after startup/provider events; validate `(providerID, id)` and `variants[].id`; retain an unavailable configured value as a warning rather than silently changing it |
| Inherit parent model | Omit `agents.<id>.model`; `/agents#model` | Documented | No separate sentinel in `Agent.Info`; a child may also have an explicit session model or a transient tool override | Represent inheritance as absence in editable source; explain that runtime parent selection can still win in specific paths |
| Edit profile fields | `agents` entries in global JSONC or Markdown frontmatter/body; `Agent.Info` for current values | Documented format; no agent mutation endpoint | JSON config has no `name` field; Markdown `system` comes from the body; source precedence must be preserved | Edit description, not name, for existing profiles; keep `mode: "subagent"`; treat profile identity as issue #4's concern |
| Runtime agent mutation | Server `ctx.agent.transform(editor => editor.update/remove/default)` and `ctx.agent.reload()` | Documented plugin-only API | Not durable, not exposed to a TUI plugin or HTTP client, and cannot identify source ownership | Do not use for the manager; an optional later policy-overlay plugin is a separate feature |
| Direct global agent config mutation | `PATCH /api/experimental/config` | Endpoint documented, but **not suitable**: `Config.Patch` contains only required `shell` in V2.4.1 | No `agents`, permissions, JSONC-preserving patch, compare-and-swap, or conflict response | Use a plugin-owned writer plus JSONC-aware filesystem or local file access |
| Generic server-side file write | `POST /api/experimental/fs/write` with absolute or location-relative path; returns `FileSystem.Write.path` | Documented experimental route; source confirms writes are not location-confined | Whole-body replacement, not JSONC edit or atomic replace/CAS; does not run the config-update reload path | Read current text, apply an in-process JSONC edit, then write; re-read and verify; own locking/conflict detection |
| Local file persistence | Server plugin runs on the server and can use Node/Bun filesystem APIs | Source-backed capability of the runtime, not a cross-platform plugin SDK API | Remote TUI cannot safely edit the server's home; server-side plugin code still needs portable path and locking logic | Require a colocated writer for MVP, or use server fs endpoints only after resolving the server path |
| Delete a managed custom profile | No agent-delete endpoint; filesystem write exists but no delete route | Gap | Removing a global JSON entry or Markdown file needs separate source operations | Keep delete outside the first persistence slice, or implement a narrowly scoped server-local writer with explicit source semantics |
| Reset a built-in override | Remove only the global same-ID override; host reload reveals lower-priority definition | Derivable from documented source precedence; no host reset operation | Host catalog has no source ownership or baseline field | Plugin classifies its global source entry, removes only that entry, and verifies the effective catalog |
| Automatic reload after config save | Config watcher; `config.updated`, `agent.updated`, `model.updated` events; TUI data `sync`/`invalidate`; server `ctx.agent.reload` | Documented behavior and events | Event delivery is not a save acknowledgement; domain rebuilds can be asynchronous; remote fs write must reach a watched global source | Wait for a matching post-save sync; show "saved, applying" until verified; use manual reload only as recovery |
| Explicit full reload | `POST /api/location/reload`; `location.reload` keybind; `/reload` | Documented | Rebuilds every loaded location, cancels pending permissions/forms, and is too broad for routine Save | Do not call after every save; reserve for an explicit user recovery action |
| Effective permission rules for an agent | `Agent.Info.permissions`, `Permission.Rule`, `Permission.Ruleset`; `/permissions` | Documented | Effective rule list is not a precomputed decision for every action/resource; defaults depend on no-match behavior | Display returned ordered rules and explain last-match-wins; label the view as location-specific |
| Complete effective permission policy for a future child | Session permissions, saved approvals, policy, and permission hooks participate at runtime | **Not exposed as one host API** | No endpoint returns the merged runtime ruleset or evaluates an arbitrary hypothetical child without creating one; policy can turn allow/ask into deny; later hooks can change the result | Render an explicitly labelled approximation; do not claim "will be allowed/denied" for arbitrary resources |
| Permission request evaluation | `POST /api/session/{sessionID}/permission` evaluates action/resources and returns `{id, effect}`; server `ctx.permission.assert`; `ctx.permission.hook("evaluate")` | Documented | Needs a real session and may prompt; `ctx.permission.assert` can wait for approval; hooks only run when a check occurs | Not suitable for passive profile inspection; do not create sessions just to compute rights |
| Saved approvals | `GET /api/permission/saved`; TUI `context.data.project.permission.*` | Documented | Project-scoped and mutable at runtime; not part of the global profile definition | Optional separate read-only section; never write them as profile permissions |
| Custom JSX dialog | `context.ui.dialog.set({size, centered})`, `show(render, onClose?)`, `clear()`; `alert`, `confirm`, `prompt`, `select` | Documented | Built-ins cover one value at a time; there is no declarative multi-field form or automatic tab/focus order | Use one custom Solid/OpenTUI dialog with explicit state and focus handling |
| Form controls | JSX with OpenTUI/Solid; official `input` and `textarea` usage; peers `@opentui/core`, `@opentui/solid`, `solid-js` | Documented extension model; low-level controls are OpenTUI API | Host form components are not plugin API; no stable field validation/layout abstraction | Compose accessible labels, multiline prompt, selectors, and an ordered-rule list directly; prototype focus in issue #7 |
| Command launch and keymap | `context.keymap.layer` with named command, `bind`, `palette`, `slash`; `mode`, `priority`, `target`, `enabled` | Documented plugin API; custom `cli.json` override is not supported in V2.4.1 | Plugin layer lifecycle and reactive factory rules apply; the `cli.json` override schema contains only built-in command IDs, so an arbitrary plugin ID is not a persistent override | Give the command a stable prefixed ID for palette/slash and dispatch; supply its default `bind` in the plugin layer or expose plugin options; use a dialog-local layer for edit actions |
| Errors and feedback | `context.ui.toast.show({title, message, variant, duration})`; `ui.dialog.alert/confirm`; typed client/RPC errors | Documented | Toast is transient; client error payloads and transport failures need normalization; no global field-error store | Inline field errors for validation; toast for save result; blocking alert for unrecoverable write/conflict errors |
| Typed TUI-to-server operation | `Rpc.define`, `ctx.rpc.register`, `context.client.rpc(Acme)`; `POST /api/rpc/{rpcID}/{method}` | Documented | Requires server plugin to be loaded; RPC is live-only for events; importing a definition does not register it | Export `./rpc`; return structured save/validation/conflict results; refresh catalogs through normal host APIs |

## What "effective agent" means in V2

The live `GET /api/agent` response on V2.4.1 returns `general` and `explore` as subagents with `system`, `permissions`, `mode`, and `hidden`. It also returns hidden `compaction`, `title`, and `summary` entries. The `permissions` arrays are not just user overrides: they contain the ordered base/shipped policy, and configuration has already appended its rules.

The official source shows why:

1. The built-in agent plugin contributes the shipped definitions.
2. The config-agent plugin loads config documents in order. For each agent it appends top-level permissions and agent-specific permissions, while scalar fields replace earlier values.
3. Other agent transforms run in registration order and see earlier contributions.
4. `Agent.Info` is the output of that replay. It has no field for source, baseline, or override ownership.

This makes `Agent.Info.permissions` a good **effective configured ruleset for the current location**, but a poor editable representation. Saving that whole array into one global override would duplicate base and project rules, and could change behavior when another source is added later. The editor must edit only the rules owned by the selected global source.

Sources:

- [TUI location data](https://opencode.ai/docs/build/plugins/cli#location-data)
- [Server agent API](https://opencode.ai/docs/build/plugins/server#agent)
- [Agent merging](https://opencode.ai/docs/agents#merging)
- [Permission defaults and order](https://opencode.ai/docs/permissions#defaults)
- [`Agent.Info` schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/agent.ts)
- [Built-in agent contributions](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/plugin/agent.ts)
- [Config-to-agent replay](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/agent.ts)
- [Transform replay semantics](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/state.ts)

## Configuration reads and writes

### What the host provides

`GET /api/config` returns `Config.Entry[]` in low-to-high precedence order. A document has `type: "document"`, `path`, and decoded `info`; a directory has `type: "directory"` and `path`. This is enough to find the user's actual global config directory without guessing the home path.

The live check returned the global JSONC document and directory, followed by other location sources. Only the entry matching the server's global config directory belongs in this manager's write scope.

`PATCH /api/experimental/config` looks tempting but is not an agent editor. In V2.4.1 its `Config.Patch` schema is:

```ts
{ shell: string | null }
```

`shell` is required, and `additionalProperties` is false. The server implementation only calls `modify(text, ["shell"], ...)`. It cannot create, update, or delete an agent.

The generic `POST /api/experimental/fs/write` accepts a raw body and a path that may be absolute. The source confirms that unlike read, write is not confined to the location. Its result contains only the resolved `path`. It provides neither JSONC preservation nor conflict detection nor atomic replacement.

### Smallest viable persistence seam

Use a server RPC method such as `saveProfile(input)` with a deliberately narrow contract:

1. Read `GET /api/config` and locate the global document/directory.
2. Reject a remote or unsupported writer unless the server path can be accessed safely.
3. Read the current JSONC text and hash it.
4. Compare the hash with the edit's base revision; on mismatch return `conflict` without writing.
5. Parse and apply edits with a JSONC-aware library. Preserve comments, key order, formatting, trailing commas, and unrelated settings.
6. Validate the resulting agent entry against the supported V2 fields.
7. Serialize saves per config file. Use a lock and a last read-before-write check to avoid two plugin instances overwriting each other.
8. Write to a sibling temporary file and atomically replace the target when the runtime supports it. The host fs endpoint cannot do this; a server-local filesystem can.
9. Read back and verify the target. Let the config watcher trigger the normal reload.
10. Return `saved` with the source path and revision. The TUI then syncs agents/models and shows a success toast only after verification.

For a colocated MVP, server-local filesystem access is the recommended implementation because it permits locking, atomic replacement, Markdown file deletion, and reliable path resolution. A filesystem-endpoint-only implementation is possible for whole-file writes but must disclose that it cannot provide the same atomicity or delete semantics.

### Source identity and built-in reset

The host does not say whether `general` came from a built-in, global JSON, global Markdown, project config, or another plugin. The manager therefore needs its own narrow source classifier:

- Known shipped IDs are built-in-capable: `build`, `plan`, `general`, `explore`, plus hidden maintenance agents where relevant.
- A same-ID global JSON or Markdown definition is an override.
- Absence of a managed global definition means "inherit" for that source.
- Project-local definitions are displayed as external contributors but are never edited.

"Remove override" means removing only the manager-owned global source entry, then verifying that the effective catalog returns to the lower-priority definition. It must not mean "delete agent ID" or "reset all permissions". Issue #2 should settle the exact JSON-versus-Markdown ownership rules and concurrency contract.

Sources:

- [Config locations and precedence](https://opencode.ai/docs/config#locations)
- [Agent file formats](https://opencode.ai/docs/agents#formats)
- [Config routes](https://opencode.ai/docs/api#tag-config)
- [`Config.Patch` schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/config.ts)
- [Server config update implementation](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config.ts)
- [Filesystem route contract](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/protocol/src/groups/fs.ts)
- [Filesystem write implementation](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/filesystem.ts)
- [Config watcher inputs](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/watch.ts)
- [Global path resolution](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/util/src/global.ts)

## Models and variants

`GET /api/model` returns available chat models by default. Each `Model.Info` has catalog `id`, `modelID`, `providerID`, `name`, `capabilities`, `variants`, `status`, `enabled`, limits, and other provider metadata. Use `providerID` plus catalog `id` for the stored reference. Do not use display names or `modelID` alone.

An agent model can be omitted to inherit the parent model. A configured reference is `provider/model` or the expanded object with `providerID`, `model`, and optional `variant`. Validate the variant against the returned model's `variants`; an unknown variant is a model-resolution error.

Two details matter for the UI:

- `context.ui.model.current()` and `variant.list()` describe the **prompt's selected session model**, not the profile being edited. They are not a substitute for the model catalog.
- Model availability is location/account-specific and can change after the initial snapshot. Refresh on `provider.updated`, `model.updated`, and `models-dev.refreshed`, and re-sync after opening the dialog.

If a saved model is absent from the current catalog, keep it visible as unavailable and require an explicit choice. Do not silently turn it into inheritance.

Sources:

- [Models and variants](https://opencode.ai/docs/models#variants)
- [Agent model inheritance](https://opencode.ai/docs/agents#model)
- [Model API](https://opencode.ai/docs/api#tag-model)
- [TUI model data](https://opencode.ai/docs/build/plugins/cli#location-data)
- [Current prompt model API](https://opencode.ai/docs/build/plugins/cli#model)
- [Subagent model resolution](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/tool/plugin/subagent.ts)

## Permission policy: exact answer

**The host exposes the effective agent's configured ordered rules, not a complete effective permission policy for a hypothetical future child.**

The runtime merges the resolved agent's permissions with the session's permissions, checks configured denies first, appends saved project approvals, invokes permission evaluation hooks, and finally applies managed policy. A new child inherits the parent's stored session permissions at creation time. Later plugins, saved approvals, location, project, account, and parent session can all change the result.

The public API offers:

- `Agent.Info.permissions`: the effective configured ruleset visible for that agent at that location.
- `Session.Info.permissions`: rules attached to one real session.
- Saved permission list/update/remove endpoints: durable project approvals.
- Permission request endpoints and `ctx.permission.assert`: evaluate a real action, possibly prompting.
- `ctx.permission.hook("evaluate")`: participate in a live check, not query a complete policy.

It does **not** offer:

- a `GET effective-permissions?agent=...` endpoint;
- a field containing runtime precedence/provenance for each rule;
- a side-effect-free arbitrary-resource evaluator for a future child;
- an enumeration of managed/Console policy statements guaranteed to be visible to plugins;
- a guarantee that the returned agent rule list is the final runtime decision.

Therefore the safe UI is:

1. Show "Rules reported for `<agent>` at `<location>`" using `Agent.Info.permissions` in order.
2. Show global and selected source rules separately when they are known from config reads.
3. Explain the base defaults and last-match-wins behavior.
4. Mark the panel "Approximation: session rules, saved approvals, plugins, and organization policy can change the result."
5. Never turn a computed preview into a security guarantee.

A more exact "check this action" feature would need a real session and should be a separate, explicitly interactive capability. Even then it proves only that check at that time, not every future child execution.

Sources:

- [Permission matching, defaults, and policies](https://opencode.ai/docs/permissions)
- [Policy precedence and tightening](https://opencode.ai/docs/policies#precedence)
- [Server permission API](https://opencode.ai/docs/build/plugins/server#permissions)
- [Permission request API](https://opencode.ai/docs/api#tag-permission)
- [`Session.Info.permissions`](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/session.ts)
- [Runtime permission evaluation](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/permission.ts)
- [Policy permission hook](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/policy.ts)
- [Child permission inheritance](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/session.ts)

## TUI surface

### Dialog and controls

The documented extension point is `context.ui.dialog.show(() => JSX.Element, onClose?)`, with `set({size, centered})` and `clear()`. Dialog sizes are `medium`, `large`, and `xlarge`. Built-in promise dialogs cover alert, confirm, single-line prompt, and selection, including select search and footer actions. They do not provide a multi-field profile form.

Use a custom dialog for the manager. Compose OpenTUI/Solid controls directly, with semantic theme colors from `context.theme`. Keep a small explicit view model:

- profile identity/source summary;
- description;
- model selector plus inherit option;
- multiline system prompt;
- ordered permission rule list;
- inherited/effective-rights approximation;
- Save, Cancel, Reset Override, and error area.

The host owns modal dismissal and refocusing. A custom dialog is replaced when another dialog opens, and its local keymap layers are disposed with it. Therefore unsaved edits need an explicit Cancel/close policy; do not assume the host will ask for confirmation.

The public docs explicitly warn that host renderables are not plugin API. Do not import internal dialog layouts, form helpers, or focus controllers from OpenCode's TUI source. Use those files only as evidence that custom OpenTUI controls are the intended low-level building blocks.

### Keymaps

Register one stable, plugin-prefixed command ID, for example `subagent-manager.open`, with `palette: true`, a slash command, and an optional default `bind`.

Use a dialog-local `context.keymap.layer` for Save, Cancel, rule movement, and field navigation. Scope it with `target` when a control owns focus, choose priorities deliberately, and return `false` from a command when lower-priority dispatch should continue. Do not bind `ctrl+n` or `ctrl+p` inside built-in select dialogs; the host reserves them for navigation.

Do not document `keybinds.subagent-manager.open` as a supported user override. In V2.4.1 the `cli.json` keybind schema is generated from the built-in `Definitions` map, and the parser rejects unknown command IDs. A plugin can provide its own default `bind`, expose configurable plugin options, and register additional keymap layers, but it cannot add a new persistent `cli.json` keybind entry. The stable command ID remains useful for palette/slash discovery and programmatic dispatch.

### Feedback

Use inline errors for field validation, an error toast for failed writes, and a blocking alert when the user must acknowledge a conflict or unsupported remote writer. A successful write should show "Saved" only after read-back verification; until the catalog refresh completes, show "Saved, applying changes".

Sources:

- [Custom dialogs and toasts](https://opencode.ai/docs/build/plugins/cli#dialogs-and-toasts)
- [Keymap layers](https://opencode.ai/docs/build/plugins/cli#commands-and-keymaps)
- [CLI keybind reference](https://opencode.ai/docs/cli/keybinds)
- [V2.4.1 keybind override schema and unknown-ID rejection (source-only)](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/tui/src/config/keybind.ts)
- [TUI plugin context types](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/plugin/src/tui/context.ts)
- [Host dialog behavior (source-only)](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/tui/src/ui/dialog.tsx)
- [OpenTUI prompt control example (source-only)](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/tui/src/ui/dialog-prompt.tsx)

## Reload and invalidation

Normal config saves should rely on the host watcher. The watcher includes the global config document, global `agents/` files, and relevant roots; config changes produce `config.updated`, and the agent/model domains publish their own update events. The TUI data APIs provide `sync` and `invalidate` for refresh.

Use this sequence after Save:

1. RPC verifies the durable write.
2. TUI invalidates and syncs `context.data.location.agent` and `context.data.location.model`.
3. Subscribe to `agent.updated`, `model.updated`, and `config.updated` while waiting for the post-save state.
4. If the expected change does not appear, show a recoverable "saved but not yet applied" state and offer explicit reload.
5. Use `POST /api/location/reload` only when the user chooses full recovery. It rebuilds all loaded locations and cancels pending permissions/forms.

A TUI-only plugin can refresh its own data, but it cannot call the server plugin's `ctx.agent.reload()` directly. That is another reason to keep durable config as the source of truth rather than runtime transforms.

Sources:

- [Configuration watcher and reload behavior](https://opencode.ai/docs/config)
- [TUI sync/invalidate APIs](https://opencode.ai/docs/build/plugins/cli#location-data)
- [Location reload endpoint](https://opencode.ai/docs/api#tag-location)
- [Config/agent event types](https://opencode.ai/docs/api#schema-V2Event)
- [Location reload semantics](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/protocol/src/groups/location.ts)
- [Config source observer](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/entry-observer.ts)

## Blockers and unstable APIs

### MVP blockers

1. **No durable agent mutation API.** The config patch endpoint only supports `shell`. A plugin-owned writer is mandatory.
2. **No source provenance on `Agent.Info`.** Correct reset, rename, and source ownership require config-file classification outside the host catalog.
3. **No complete effective-permission API.** A truthful rights view must be an approximation or an interactive check against a real session.
4. **Remote writes are not solved by the generic fs route.** Safe cross-machine editing requires server-side filesystem access, locking, and atomic replacement; the endpoint alone is insufficient.

### Unstable or version-sensitive surfaces

- The whole HTTP API is described as experimental. Agent reads and plugin RPC are documented, but the package must pin and test compatible OpenCode versions.
- Model routes and filesystem routes are explicitly experimental. `POST /api/experimental/fs/write` may change without compatibility guarantees.
- `PATCH /api/experimental/config` is both experimental and currently too narrow for agents.
- `ctx.agent.transform()` is a documented plugin API, but using it as durable profile storage would depend on runtime replay order and would diverge from normal config semantics.
- Host-internal dialog, focus, keymap, and form components are source-only. Only `@opencode/plugin/tui` context APIs and OpenTUI/Solid peers are supported extension points.
- Persistent `cli.json` overrides are limited to built-in command IDs in V2.4.1. A plugin command can have a default `bind`, palette/slash entry, and local layers, but cannot add a new `keybinds.<plugin-id>` setting.
- Permission evaluation hooks and managed policy can change runtime outcomes without changing the agent catalog. Any preview must carry that caveat.

## Decision-ready implementation boundary

Proceed with a custom-dialog TUI plus a narrow server RPC and a server-local global JSONC writer for the first end-to-end slice. Add Markdown source editing only after issue #2 fixes source ownership and delete/reset semantics. Reuse host agent/model catalogs and automatic config reload. Do not implement a parallel agent registry, a custom permission engine, or a full remote configuration service.

The architecture is viable without new OpenCode APIs, provided the product accepts three explicit limits: global-source ownership is plugin-maintained, complete effective rights are unavailable, and remote-safe persistence requires a server-local writer rather than the experimental whole-file endpoint alone.

## Verification performed

- Read map issue #1 and ticket #3 before research.
- Claimed issue #3 before any research work.
- Read the V2 docs for plugins, TUI plugins, RPC, server plugins, agents, config, models, permissions, policies, API, client, CLI settings/keybinds, CLI plugins, and V1 migration boundaries.
- Inspected official V2.4.1 source and SDK types for agent/config/model/permission/filesystem/TUI behavior.
- Read the live `/openapi.json`, `/api/agent`, `/api/model`, and `/api/config` responses without writing OpenCode configuration.
- Confirmed that `Config.Patch` contains only `shell`, `Agent.Info` has no source metadata, model entries contain variants, and the filesystem write result contains only a path.
