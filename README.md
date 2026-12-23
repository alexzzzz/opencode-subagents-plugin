# @alexzzzz/opencode-subagents-plugin

An OpenCode V2 TUI plugin for managing global subagent profiles. The plugin creates, edits, resets, and deletes profiles, selects models, edits system prompts, and edits ordered permission rules. It edits the owning global JSONC document in place, keeps comments and unrelated settings, and reports a changed save as successful only after the server confirms the configuration reload; an unchanged save writes nothing and claims no reload.

Status: implemented on `main`. The MVP targets a Windows x64 OpenCode server. The package lives in the private registry `https://npm.bunny-kingsnake.ts.net/`; it does not publish to a public registry.

- Specification: [docs/spec/subagent-manager.md](docs/spec/subagent-manager.md)
- Wayfinder map: [issue #1](https://github.com/alexzzzz/opencode-subagents-plugin/issues/1)
- Domain terms: [GLOSSARY.md](GLOSSARY.md)

## Install

```sh
opencode plugin add @alexzzzz/opencode-subagents-plugin
```

Or keep `@alexzzzz/opencode-subagents-plugin@latest` in the `plugins` array of
`~/.config/opencode/opencode.jsonc`. Update with
`opencode plugin update @alexzzzz/opencode-subagents-plugin@latest`.

Restart OpenCode, open the command palette, and run the Subagent Manager command.

## What it does

- Lists built-in and custom agents with their kind, model, rule count, and read-only state.
- Edits the ID, description, model, system prompt, and ordered permission rules, cycling each rule's effect through `allow`, `ask`, and `deny` while action and resource stay free-form.
- Creates `opencode.jsonc` for a new profile or a built-in override when no global source defines the profile ID, including when only `opencode.json` exists, using the native helper's exclusive protected creation so a target that appears first is a conflict and keeps its content untouched.
- Resets a built-in override, or deletes a custom entry after typing its ID. A custom agent that exists only in project or system sources has no global source to edit or delete and is shown read-only.
- Shows a read-only effective preview that is explicitly an approximation.
- Publishes an existing file through a same-directory temporary file and `ReplaceFileW`, verifies content hashes, the DACL, and the host reload, and prunes backups to the last three only after reload is confirmed, keeping every backup while confirmation is pending and protecting the current backup during pruning. New files are created exclusively with a protected DACL, written and flushed, verified by hash, and never published with a plain filesystem rename; a failed verification keeps the file and reports recovery required.

## Read-only cases

Save is disabled when any of these holds:

- The platform is not Windows x64.
- The native addon is missing, fails its SHA-256 check, or is blocked.
- The agent is defined by more than one global source, by a Markdown file only, or by a V1-shaped entry.
- The agent is a custom agent defined only by project or system sources, with no global JSON or JSONC source.
- The global configuration is not writable by the server process. The check opens an existing target for write without truncating and closes it immediately, or for a missing target creates and immediately removes a unique protected probe file in the target directory through the native helper.

The reason and the target path are shown in the dialog.

## Native helper

`native/replace-file.win32-x64.node` is an unsigned private build from `native/replace_file.cc`. Its SHA-256 is recorded in `native/replace-file.win32-x64.sha256` and verified at load time. The addon exposes only `writeTemporary`, `replaceFile`, and `sameDacl`. `writeTemporary` creates a file exclusively with a protected DACL, writes and flushes the content, reports the created file's identity, and treats identity capture failure as a failed creation; the plugin uses it directly to create a missing configuration target and for the same-directory temporary file of an existing target. `replaceFile` calls `ReplaceFileW` with `dwReplaceFlags = 0`. Every operation returns exact Win32 error codes, and the plugin never publishes a configuration with a plain filesystem rename.

Rebuild it with `bun run build:native`. The build needs Visual Studio C++ tools, Python, and `node-gyp`.

## Development

```sh
bun install
bun run verify      # typecheck and unit tests
bun run build:native
```

Unit tests use temporary fixtures. They never touch the real global configuration. The TUI is checked by hand in a terminal at 120 and 80 columns.

## Publishing

Publishing to the private registry is documented in [`AGENTS.md`](AGENTS.md#publishing).
