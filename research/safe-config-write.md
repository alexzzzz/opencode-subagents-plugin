# Safe global-agent configuration writes in OpenCode V2

Research for [`alexzzzz/opencode-subagents-plugin#2`](https://github.com/alexzzzz/opencode-subagents-plugin/issues/2), read with [`#1`](https://github.com/alexzzzz/opencode-subagents-plugin/issues/1) for product scope.

**Decision:** use targeted JSONC edits in the existing global `opencode.jsonc` as the primary persistence format. Read effective agents and ordered configuration sources through the V2 client, but perform the agent write through a plugin-owned persistence module. The built-in config PATCH endpoint cannot write agents, and Markdown agent files are a poor primary format for the existing `general` and `explore` JSONC overrides because they layer above JSONC and append permissions rather than replacing them.

The safe implementation is a TUI/server plugin pair: the TUI collects edits, a server RPC method owns the read-modify-write transaction on the host whose configuration is loaded, and the TUI verifies the reloaded result. This split is recommended only if “global” means the connected OpenCode server's global configuration. If the feature must edit the terminal user's local configuration even when connected to a remote server, persistence must instead run in the TUI process; that filesystem capability is not documented as a TUI plugin API and remains a design blocker.

## Evidence baseline

- The installed CLI reports `opencode v2.4.1`. The npm package at `C:/Users/alexz/AppData/Roaming/npm/node_modules/@opencode/cli/package.json` also reports `2.4.1`. Source claims below are pinned to the [`v2.4.1` tag](https://github.com/anomalyco/opencode/tree/v2.4.1), commit `6f0514052a3c859894ad01bb14cc14dda1e44b96`.
- `opencode debug paths config` resolves to `C:/Users/alexz/.config/opencode` on this Windows installation.
- Privacy-preserving inspection found:
  - `C:/Users/alexz/.config/opencode/opencode.jsonc` exists; `opencode.json` does not.
  - The JSONC file contains line comments and trailing commas.
  - Its top-level keys are `$schema`, `update`, `policies`, `agents`, `mcp`, `skills`, `commands`, `plugins`, `providers`, and `experimental`.
  - `agents` has override keys `general` and `explore`.
  - `C:/Users/alexz/.config/opencode/agents` does not exist, so there are no global Markdown agent files.
  - No unrelated values, prompts, credentials, or full file contents were copied into this report.
- The running server's `/openapi.json` and the generated v2.4.1 client agree that `PATCH /api/experimental/config` accepts only `{ "shell": string | null }`: [`Config.Patch` source](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/config.ts#L123-L140), [protocol route](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/protocol/src/groups/config.ts#L35-L43), [generated input type](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/client/src/promise/generated/types.ts#L5029-L5031).

Reproduce the private inspection without printing values:

```powershell
opencode --version
opencode debug paths config

$target = 'C:/Users/alexz/.config/opencode/opencode.jsonc'
$raw = & opencode api get /api/config
$response = $raw | ConvertFrom-Json
$entries = if ($response -is [array]) { $response } else { $response.data }
$entry = $entries | Where-Object {
  $_.type -eq 'document' -and ([string]$_.path).Replace('\', '/') -eq $target
} | Select-Object -First 1
[pscustomobject]@{
  Path = $entry.path
  TopLevelKeys = @($entry.info.PSObject.Properties.Name)
  AgentOverrideKeys = @($entry.info.agents.PSObject.Properties.Name)
} | ConvertTo-Json -Compress
```

## Documented source and merge model

OpenCode supports both JSON and JSONC, including comments and trailing commas ([config format](https://opencode.ai/docs/config#format)). Global configuration lives at `~/.config/opencode/opencode.json(c)`, and global Markdown agents live at `~/.config/opencode/agents/<name>.md` ([config locations](https://opencode.ai/docs/config#locations), [agent locations](https://opencode.ai/docs/agents#locations)).

For the native V2 global directory, v2.4.1 loads sources in this order:

1. `opencode.json`
2. `opencode.jsonc`
3. Markdown files under `agents/**/*.md`, sorted by path

Legacy `agent/`, `mode/`, and `modes/` directories are also discovered for V1 compatibility ([migration rules](https://opencode.ai/docs/migrate-v1#agent-files)). The JSON-before-JSONC order is [defined by the discovery source](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/discovery.ts#L13-L25) and [covered by a source test](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/test/config/config.test.ts#L1722-L1748). Each config directory is emitted after its JSON/JSONC documents, and the agent plugin scans Markdown files when it receives that directory entry ([loader](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config.ts#L281-L288), [agent scan](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/agent.ts#L42-L60)). A Markdown file therefore overrides matching scalar fields from the same directory's JSONC, but its permission rules append to earlier rules.

Project configuration is layered above global configuration, `.opencode` configuration above direct project configuration, and system/managed settings above both ([official precedence](https://opencode.ai/docs/config#locations), [v2.4.1 load order](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config.ts#L382-L404)). `GET /api/config` returns native config documents and directory sources from lowest to highest priority, so it is the authoritative inventory for those sources at a location; it does not replace effective agent reads or describe opaque plugin transforms ([protocol contract](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/protocol/src/groups/config.ts#L9-L22), [TUI client access](https://opencode.ai/docs/build/plugins/cli#client)).

Agent definitions merge as follows:

- Later scalar values replace earlier values.
- Request maps merge by key.
- Permission arrays append; the last matching rule wins.
- Global permission rules are applied before agent-specific rules.

These semantics are [documented](https://opencode.ai/docs/agents#merging) and [source-confirmed](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/agent.ts#L63-L103). The permissions guide explicitly says agent rules do not replace the global array ([permissions](https://opencode.ai/docs/permissions#agents)).

A subagent with no configured model inherits the parent session's model. Removing `model` therefore means inheritance only when no lower-precedence source still supplies a model ([model semantics](https://opencode.ai/docs/agents#model)).

### Reset and delete semantics

| Operation | Actual meaning |
| --- | --- |
| Delete `agents.<id>` from JSONC | Removes that document's contribution. A custom agent disappears unless another source defines it. A built-in returns to its bundled definition unless another override remains. |
| Delete `agents/<id>.md` | Removes that file's contribution and reveals the next lower source, which may be JSONC, another config layer, or the built-in. |
| Set `disabled: true` | Removes the agent at that point in loading. This is hiding, not resetting an override. A later source can define it again. |
| Set `permissions: []` | Adds no rules. It does not clear defaults, global rules, or rules from lower sources because permission arrays append. |
| Delete `model` | Inherits the parent model only if no lower source supplies a model. |
| Rename | Change the JSON object key or Markdown relative filename. This changes the agent ID. V2 agent config has no custom display `name` field. |

Built-ins are seeded first and then updated by same-ID configuration entries ([built-in definitions](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/plugin/agent.ts#L54-L116), [override application](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/agent.ts#L63-L103)). The official guide confirms same-ID built-in overrides ([built-ins](https://opencode.ai/docs/agents#built-ins)). Source tests confirm Markdown wins over a same-ID JSON definition and that permissions accumulate ([agent tests](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/test/config/agent.test.ts#L279-L366), [Markdown precedence test](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/test/config/agent.test.ts#L468-L524)).

**Product mismatch:** issue #1 lists editable “name”, but [`ConfigAgent.Info`](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/config/agent.ts#L11-L26) has no `name` field, and [normalization reports JSON agent `name` as unsupported](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/normalize.ts#L646-L652). Treat “name” as agent ID/rename unless the product scope changes. Renaming also requires updating references such as `subagent` permission resources that name the old ID ([permission actions](https://opencode.ai/docs/permissions#actions)).

When multiple global sources contribute the same `agents.<id>`, adding a new JSONC entry creates another layer: later scalars shadow earlier values and permission rules append. A safe MVP must identify the existing owning source and block ambiguous multi-source saves until the user selects a source or approves a migration. It must not silently add a JSONC shadow.

### Generic filesystem write API: supported, but unsuitable

`POST /api/experimental/fs/write` is a supported experimental filesystem operation. The [official API reference](https://opencode.ai/docs/api#tag/filesystem) and [OpenAPI document](https://opencode.ai/docs/openapi.json) specify that it writes the raw request body to an absolute or location-relative path, creates parent directories, returns the resolved absolute path, and is not confined to the location. The v2.4.1 [read resolver is location-confined](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/filesystem.ts#L133-L151), while [`write()` resolves the path and calls `fs.writeWithDirs` directly](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/filesystem.ts#L203-L206).

It could technically overwrite the server's global config, but it is a whole-file raw write with no config parsing, compare-and-swap, lock, backup, or atomic replacement; [`writeWithDirs` is a direct write](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/util/src/fs-util.ts#L121-L139). This is not a config-aware agent-write API. Such an API still does not exist, and the generic filesystem route is unsuitable for the MVP.

## Option comparison

| Dimension | Targeted JSONC edits | Managed Markdown agent files | Supported server/config APIs |
| --- | --- | --- | --- |
| Comments | `jsonc-parser.modify` + `applyEdits` changes only targeted ranges. OpenCode's own shell update preserves an unrelated comment in a source test. Comments inside a replaced or deleted subtree can still be lost; this is not an absolute comment-preservation guarantee. | YAML frontmatter can contain comments, but OpenCode only parses with `gray-matter`; it provides no writer. A YAML CST/document editor is required to preserve comments and unknown frontmatter. The Markdown body can remain byte-for-byte except for intentional prompt edits. | The shell PATCH uses targeted JSONC edits. Generic FS write replaces the whole raw file, so comments survive only if the caller resends them unchanged. |
| Unrelated settings | Preserved if the plugin edits exact paths and verifies the semantic diff. Whole-document `JSON.stringify` is unsuitable. | Other agent files are untouched. Unknown fields in the same file survive only with a syntax-preserving YAML editor. | Shell PATCH preserves unrelated settings; generic FS write preserves only the bytes the caller resends. |
| Source precedence | Edit the existing owning document in place. If multiple global sources contribute the same ID, block the save pending source selection/migration. Create `opencode.jsonc` only when no global override exists. Project/system sources can still override the result. | A global Markdown file sits above global JSONC but below project/system sources. Adding one to shadow an existing JSONC override can make the effective source surprising. | PATCH targets the highest-precedence global JSON/JSONC document, not project or system configuration. The generic filesystem write can target any server path but has no config precedence logic. |
| Built-in overrides | Same-ID entry overrides a built-in; deleting the entry reveals the built-in or a lower override. | Same relative filename/ID overrides a built-in; deleting the file reveals the lower source or built-in. | No agent support. |
| Reset/delete | Delete the exact property. Permission reset requires removing contributions from every relevant source, not writing an empty array. | Delete the file. Permission reset has the same lower-layer problem, plus any same-ID JSONC rules remain. | `shell: null` deletes the shell property; no agent equivalent. |
| Concurrent edits | Not solved by `jsonc-parser`. Requires a cross-process lock plus a pre-commit content hash/stat check. | Same requirement per file. Renaming an ID may also require reference edits in other files; no host transaction covers them. | Config PATCH serializes calls with an in-process semaphore only; generic FS write has no config lock. Neither locks against external editors or other processes. |
| Atomic writes | Not provided by the editing library. The plugin must write a same-directory temporary file, flush it, and atomically replace the target. | Same requirement. | Not provided. `writeWithDirs` calls `writeFileString` directly. |
| Backups | Plugin must create a protected backup before replacement. A `.bak` suffix is not loaded as config in v2.4.1 tests. | Same requirement per file. | No backup is created. |
| Validation | Parse with comments/trailing commas allowed and reject parse errors; validate the edited V2 agent shape; reparse the result; verify only intended semantic paths changed; verify host reload. | Parse frontmatter and body; validate the V2 agent shape; preserve the file's V1-or-V2 format; verify host reload. | Config PATCH validates only `shell`; generic FS write validates the path and raw body, not configuration. Neither validates the resulting config document. |
| Verdict | **Primary.** Matches the existing storage and avoids a second permission layer. | **Secondary/optional.** Good for plugin-owned new profiles, risky for existing JSONC overrides and reset semantics. | **Not usable for agent persistence.** Config and agent reads are useful; config PATCH is shell-only and generic FS write is a raw whole-file write. |

Evidence for the API column: the endpoint is [documented as experimental](https://opencode.ai/docs/api), its [implementation uses `jsonc-parser`](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config.ts#L509-L530), [the test checks comment and unrelated-setting preservation](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/server/test/config.test.ts#L62-L92), and [`writeWithDirs` is a direct write](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/util/src/fs-util.ts#L121-L139). The in-process `updateLock` is visible in the same `Config.update` source. Atomicity, backup, and cross-process locking are absent from that source path; those are source inferences, not documented guarantees.

`jsonc-parser` 3.3.1 is the version used by OpenCode v2.4.1 ([Core package manifest](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/package.json)). Its [primary API documentation](https://github.com/microsoft/node-jsonc-parser#modify) describes `modify` as computing insert/remove/replace edits and `applyEdits` as applying them. OpenCode itself uses this exact pair. Markdown frontmatter is only parsed with `gray-matter`; this path provides no writer ([parser source](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/markdown.ts#L1-L21)).

## Primary persistence protocol

1. **Discover, do not guess.** Call `context.client.config.get({ location })` and use the returned low-to-high ordered entries to locate the global JSON/JSONC documents and agent directories. Respect `OPENCODE_CONFIG_DIR`/XDG resolution rather than hard-coding the home path. The v2.4.1 source resolves the global directory through the Global service ([global paths](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/util/src/global.ts)).
2. **Read effective state separately.** Use `context.client.agent.list`/`agent.get`, or the TUI's `context.data.location.agent`, for the effective agent shown in the UI. `Agent.Info` has no source/provenance field, so it cannot by itself identify which file owns an override ([agent schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/agent.ts), [TUI agent data](https://opencode.ai/docs/build/plugins/cli#location-data)).
3. **Select the owning source.** Discover every global source contributing `agents.<id>`, including both JSON/JSONC documents and a same-ID Markdown file. If exactly one owning override exists, edit it in place. If multiple sources contribute, block the save and require explicit source selection or migration; do not silently add a JSONC shadow, because scalars would be shadowed and permissions appended. Only when no global override exists, create `opencode.jsonc`. The actual machine has only `opencode.jsonc`, so its primary path has one owner.
4. **Detect V1 versus V2 before editing.** V2 normalizes both in memory, but nested agent entries are not meant to mix formats. A Markdown file containing any of `permissions`, `request`, `system`, or `disabled` is read wholly as V2, and legacy fields in it are ignored ([migration rules](https://opencode.ai/docs/migrate-v1#agent-files)). For a legacy JSONC entry, either preserve its legacy shape or migrate the entire entry explicitly; do not introduce a partially mixed entry.
5. **Lock and snapshot.** Take a plugin-owned cross-process advisory lock in the config directory, then read raw bytes and record a content hash plus file identity/stat. An in-process mutex alone is insufficient. Immediately before commit, re-read under the lock and abort if the content changed. External editors that do not take the lock can still race the final check; no portable host API eliminates that TOCTOU window.
6. **Validate before editing.** Parse the original with `allowTrailingComma: true` and fail on any parse error. Validate only the agent fields being written against the V2 shape: `model`, `description`, `system`, `mode`, and ordered `permissions` with string `action`/`resource` and `allow`/`ask`/`deny` effects ([agent schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/config/agent.ts#L11-L26), [permission schema](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/schema/src/permission.ts#L56-L66)). Do not reject unrelated legacy settings merely because they are not native V2.
7. **Apply minimal edits.** Use `modify`/`applyEdits` at `agents.<id>` and its exact child paths. Passing `undefined` removes a property. Preserve the existing EOL and indentation where practical. Reparse the result with no errors and compare parsed before/after objects to prove that only intended paths changed.
8. **Back up, then replace atomically.** Write a protected backup with a non-config suffix such as `.bak`; v2.4.1 treats `opencode.json.bak` as an unrelated watcher event and does not reload it ([source test](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/test/config/config.test.ts#L848-L855)). Write the new content to a temporary file in the same directory, flush it, preserve the target's permissions/ACL, atomically replace the target, and flush the directory where supported. Backups can contain secrets: keep them beside the config with equivalent protection, never in the repository or logs, and bound retention.

   **Windows caveat:** same-directory temporary-file replacement must be implemented and verified with Windows replacement and ACL semantics. Do not assume POSIX `rename` behavior. This is a portability limitation to test, not a blocker for the JSONC-first decision.
9. **Verify the live reload.** OpenCode watches config roots and reloads agents after changes; the agent observer debounces source changes and reacts to `config.updated` ([watcher inputs](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/watch.ts), [agent observer](https://github.com/anomalyco/opencode/blob/v2.4.1/packages/core/src/config/plugin/entry-observer.ts#L46-L69), [documented automatic reload](https://opencode.ai/docs/plugins#reload)). Wait for the corresponding update, re-read the selected document and effective agent, and report success only after verification. Keep the backup for explicit recovery; automatic rollback must reacquire the lock and must not overwrite a newer external edit.
10. **Do not manage running sessions.** Configuration reload does not rewrite an agent/model already stored on an existing session ([selection semantics](https://opencode.ai/docs/agents#selection)). This matches issue #1's scope.

### TUI/server placement

- A TUI plugin receives the generated client, and that client may point to a remote server ([TUI client](https://opencode.ai/docs/build/plugins/cli#client)).
- Plugin RPC is the supported way for a TUI to invoke custom server-side methods ([RPC guide](https://opencode.ai/docs/build/plugins/rpc)).
- Therefore, server-side persistence is correct when the managed global configuration belongs to the connected server. It also keeps filesystem access in the server plugin, where Node filesystem access is ordinary.
- If the required behavior is “always edit the local terminal user's config”, a server RPC is incorrect for remote connections. Direct TUI-process filesystem access may be possible in the runtime, but it is not a documented TUI context capability. Resolve this product/architecture question before implementation.
- Runtime `ctx.agent.transform` edits are not persistence. They rebuild from configuration and disappear when the registration is disposed or configuration reloads ([agent transform API](https://opencode.ai/docs/build/plugins/server#agent)). Plugin storage is likewise not an OpenCode agent source.

## Blockers and limitations

1. **No supported config-aware agent-write API.** V2.4.1 exposes agent reads, a shell-only experimental config PATCH, and a generic experimental whole-file filesystem write. None can safely persist agent definitions. The plugin must own persistence or wait for an upstream API.
2. **No host-provided transaction contract.** The host's JSONC editor preserves unrelated text for supported writes, but offers no cross-process lock, compare-and-swap, atomic replace, backup, or rollback API.
3. **Remote-server semantics are unresolved.** Server RPC edits the server's global config; local TUI filesystem access is undocumented.
4. **Display name is unsupported.** The MVP must treat name as ID/rename, including reference migration.
5. **Effective permissions have no provenance API.** The UI can show the effective ordered list, but attributing each rule to built-in/global/project/plugin sources requires reconstructing the merge and still cannot fully explain opaque plugin transforms.
6. **A global edit may not change the effective value.** Project, `.opencode`, system, managed, explicit, content, and enabled project-overlay sources can outrank it. The UI should label the edited source and verify the effective result rather than promising that every field changes everywhere.
7. **Markdown changes have no host transaction.** Renaming an ID may require a file move plus reference edits in other files; deleting a file is separate from any cleanup. No host API makes those changes atomic. This is another reason not to make Markdown the primary format.

## Decision-ready recommendation

Proceed with **JSONC-first persistence behind a server RPC**, editing the existing owning global JSONC document in place (`opencode.jsonc` on this machine) and creating it only when no global override exists. Block ambiguous multi-source saves pending source selection or migration. Treat Markdown files as read/import targets or an explicit future format for plugin-owned profiles, not as a shadow layer for existing overrides. Before implementation, settle the remote-versus-local ownership question and rename semantics. The implementation must supply its own lock, validation, backup, Windows-aware atomic replacement, and post-reload verification; none of those are guaranteed by the current OpenCode API.
