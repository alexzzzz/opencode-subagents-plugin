# Subagent Manager specification

## Purpose

The Subagent Manager is an OpenCode V2 TUI plugin for creating, editing, resetting, and deleting global subagent profiles. It selects a model, edits the system prompt, and edits ordered permission rules. It does not start, stop, or inspect running child sessions.

The target environment is an OpenCode V2 server on Windows x64. The plugin edits the global configuration of the connected server. It does not edit the terminal user's local configuration when the server is remote.

## Scope

The MVP includes:

- A split-pane TUI dialog with a persistent agent list and profile editor.
- Global JSONC persistence through a server RPC.
- Built-in overrides for `build`, `plan`, `general`, and `explore`.
- Model selection with an inherit option.
- A system prompt editor.
- An ordered permission-rule editor with an effective preview.
- Safe Save, conflict handling, backup, atomic replacement, and reload verification.

The MVP excludes:

- Project-local agent storage.
- OpenCode Desktop GUI.
- Managing running child sessions.
- Permission presets, search, favorites, cloning, import, and export.
- Provider and model configuration.
- Organization policy administration.
- Linux and macOS server persistence.
- Automatic migration of multi-source agents.
- Public npm publishing and marketplace distribution.

## Terms

**Agent ID**: The technical identifier stored as the JSONC key or Markdown path. OpenCode V2 has no separate display name.

**Subagent profile**: A global agent definition with a fixed `subagent` mode, description, optional system prompt, model selection, and ordered permission rules.

**Built-in override**: A configuration entry with the same ID as a bundled agent. Removing the entry restores the bundled definition.

**Multi-source agent**: An agent ID defined by more than one global configuration source. Scalar fields follow source precedence, and permission rules append across sources.

**Configured permission rules**: The merged ordered rules exposed by OpenCode. They approximate effective rights but exclude runtime approvals, plugin hooks, and managed policy.

## Architecture

The package has four parts:

1. A server plugin owns validation, source discovery, locking, backup, JSONC edits, atomic replacement, and reload verification.
2. A TUI plugin renders the dialog, collects edits, and calls the server through RPC.
3. A shared RPC contract defines the request and response types used by both parts.
4. A small native helper calls Windows `ReplaceFileW` for ACL-preserving replacement.

The package name is `@alexzzzz/opencode-subagents-plugin`. It loads from a private local plugin directory. It is not published to a public registry in the MVP.

## Data model

```ts
type PermissionRule = {
  action: string
  resource: string
  effect: "allow" | "ask" | "deny"
}

type AgentProfile = {
  id: string
  description: string
  model: string | null
  system: string
  permissions: PermissionRule[]
}
```

A new profile always uses `mode: "subagent"`. The manager does not edit `mode`, `steps`, `hidden`, `color`, `request`, or other advanced fields.

`model: null` means inherit the parent session model. An explicit model is stored as `provider/model` with an optional `#variant`.

System prompt ownership follows key presence. An entry without a `system` key inherits the bundled or lower-source prompt: saving it with an empty edited prompt leaves the key absent. An entry that has a `system` key keeps an explicit value, including an empty string. A new entry omits the `system` key when its prompt is empty. The dialog shows the inherited effective system prompt as an informational hint for an entry that does not own one; the hint is never written back as an override, and typing text adds ownership.

## Identity rules

- New and renamed IDs use lower-case kebab-case.
- An ID starts with a letter and contains only ASCII letters, digits, and hyphens.
- An ID is at most 64 characters.
- IDs compare case-insensitively and duplicates are rejected.
- An existing non-conforming ID stays editable while the ID is unchanged. The format applies to new IDs and renames.
- `description` is required and must not be empty.
- The system prompt may be empty. Its key presence preserves ownership as described under the data model.

Creating or renaming to a visible built-in ID opens that built-in as an override after confirmation. Hidden `title`, `summary`, and `compaction` agents are not listed or edited.

A rename updates exact `action: "subagent"` permission references in the same global configuration. The UI warns that project, system, command, and other external references are not scanned.

## Source rules

OpenCode global configuration can contribute agents from `opencode.json`, `opencode.jsonc`, and Markdown files under `agents/`.

The manager writes JSONC. It does not create Markdown shadows.

- If exactly one JSON or JSONC source owns the ID, edit that source in place.
- If no global source defines the ID, create `opencode.jsonc` and add the profile.
- If a Markdown-only source defines the ID, show the agent read-only with a manual migration note.
- If more than one global source defines the ID, show the agent read-only, list every source path and the highest-precedence source, and block edit, rename, Delete, and Reset.
- If a V1-shaped entry owns the ID, show it read-only with a manual migration note.
- If a project, system, or managed source supplies a different effective value, the global save still succeeds and the UI shows a warning with the effective result.

## UI

### Main layout

The main surface is a split pane.

The header shows the connected server, the resolved global configuration path, the platform, and the fact that Save is explicit. The left pane lists agents. Each row shows the ID, kind badge, description, model, rule count, and read-only state. The right pane shows the selected profile.

The profile form contains:

- Agent ID.
- Description.
- Model row with the current model and a "Choose model" action.
- System prompt textarea. For an entry that does not own a system prompt, the inherited effective prompt appears as a read-only hint; the editable draft stays empty and typing text adds ownership.
- Permission summary with the rule count and an "Edit permissions" action.
- Save, Cancel, and Delete or Reset actions.

Read-only profiles show a banner that names the reason. Fields and destructive actions are disabled before Save can start. Save is also disabled when the draft is unchanged.

### Model picker

The model picker is a nested dialog with a search field. The first option is "Inherit parent model". The list shows model name, ID, and provider. Selecting an unavailable model is not possible. A stored model that becomes unavailable later shows a warning and is never rewritten automatically.

### Permission editor

The permission editor is a nested dialog with two columns.

The left column edits the profile rules in configuration order. Each row has action, resource, and effect fields plus move-up, move-down, and remove actions. New rules append to the end. A new rule starts blank, and Save stays disabled until action, resource, and effect are complete. An exact duplicate rule is rejected with an inline warning.

The action field accepts known actions and free-form strings for plugin and MCP tools. `*` is an explicit option. The resource field is free-form, must not be empty, and accepts `*` and `?`. Hints depend on the selected action. The plugin does not validate that a path, command, URL, skill, or agent exists.

The right column shows the effective preview. It is read-only and labelled as an approximation. It shows merged configured rules in order. It attributes no rule to a source and does not claim to include runtime approvals, saved approvals, plugin hooks, or managed policy.

There is no clear-all action. Users remove rules individually. The preview explains that base, global, and lower-source rules remain because permission arrays append and the last matching rule wins.

### Keyboard flow

Browse:

- `Up` and `Down` move the selection.
- `Enter` opens the selected agent.
- `n` creates a new agent.
- `Esc` closes the dialog.

Edit:

- `Tab` and `Shift+Tab` move between fields.
- `m` opens the model picker.
- `p` opens the permission editor.
- `Ctrl+S` saves.
- `Esc` cancels or closes with a discard confirmation when the draft is dirty.

Model picker:

- Typing filters the list.
- `Up` and `Down` move the selection.
- `Enter` selects.
- `Esc` closes.

Permission editor:

- `Up` and `Down` select a rule.
- `a` focuses the new-rule composer.
- `x` removes the selected rule.
- `Shift+Up` and `Shift+Down` reorder the selected rule.
- `Esc` closes.

Destructive actions require typing the agent ID, then `Enter`. Delete and Reset require this confirmation. A dirty draft requires confirmation before Cancel, Escape, or close.

Focus starts in the agent list. Opening an editor moves focus to the first field. Closing returns focus to the list.

### Narrow terminals

Below 86 columns the split stacks. A short agent list sits above the editor, and nested dialogs use the full width. The status bar drops the least important hints first.

## Save transaction

Save is one server-side transaction:

1. Validate the draft against the V2 agent shape and the local identity rules.
2. Acquire the plugin lock next to the target configuration file.
3. Re-read the target and compare its content hash with the hash from the edit session.
4. Apply targeted `jsonc-parser.modify` edits at the exact agent paths.
5. Reparse the result and compare the parsed before and after objects. Only intended paths may change.
6. Create a protected backup with a non-config suffix.
7. Write a same-directory temporary file with a protected DACL.
8. Flush the file.
9. Replace the target with `ReplaceFileW` through the native helper.
10. Verify the target hash and DACL.
11. Wait for the host configuration reload and verify the effective agent.

Before taking the lock, the server applies the edit to the current target content. When the edited document would be identical, the save is a no-op: it performs no locking, file write, backup, watcher subscription, or reload verification, and does not report a reload. The dialog disables Save for an unchanged draft, and the server still treats identical edited text as unchanged when called directly.

The dialog is busy for the whole operation. Duplicate Save, field edits, Cancel, and close are disabled until it settles.

### Conflict

If the content hash changes before commit, abort without writing. Keep the draft in memory and show a "config changed on disk" state. Offer Reload, with a confirmation that the draft will be discarded, or Cancel. Never merge automatically.

### Write failure

A lock, backup, or replacement failure is a failed save. The target remains unchanged or is restored from the backup when that is safe. Show the exact path and error, and offer retry after the cause is fixed.

### Reload not confirmed

If replacement succeeds but the host does not confirm reload within the bounded timeout, show "saved, reload unconfirmed", keep the backup, and offer retry. Do not roll back automatically because a newer external edit may exist.

### Masking by a higher source

A successful global save remains saved when a project, system, or managed source supplies a different effective value. Show a warning and the effective result. Do not undo the global edit.

## Persistence details

- Use `jsonc-parser` `modify` and `applyEdits` for targeted edits. Do not stringify the whole document.
- Preserve comments, trailing commas, indentation, and line endings where practical.
- Keep a plugin-owned lock file next to the target with a PID and timestamp. Use an exclusive create and a stale-lock recovery path.
- Keep the last three backups per configuration file. Use names such as `.subagents-<timestamp>.bak`.
- Keep backups beside the config with the same protection as the target. Never write backups to the repository or logs.
- Do not write `permissions: []` as a reset. It adds no rules and does not clear inherited rules.
- Detect V1 versus V2 before editing. Never mix V1 and V2 fields in one partial rewrite.
- Treat a changed global edit as successful only after reload verification. Report success only for the verified result; an unchanged save performs no write or reload claim.

## Native helper

The helper is a small N-API addon with one operation. It calls `ReplaceFileW` with `dwReplaceFlags = 0` and returns the exact Win32 error code. It does not expose generic filesystem access.

Packaging:

- Prebuilt `win32-x64` addon and source in the package.
- No compilation and no binary download during installation.
- SHA-256 recorded and verified at load time.
- Unsigned private build. The documentation states this.
- Must load in both Node and Bun runtimes used by OpenCode.
- If the addon is missing, fails to load, fails hash verification, is blocked by Windows or antivirus, or has an unsupported architecture, the plugin becomes read-only.

Replacement behavior:

- Same-directory temporary file with a protected DACL.
- Retry sharing and lock violations 32 and 33 with delays of 50, 100, 200, and 400 ms.
- Inspect errors 1175 and 1176 before retry. Route 1177 to recovery.
- Never use `REPLACEFILE_IGNORE_ACL_ERRORS` or `REPLACEFILE_IGNORE_MERGE_ERRORS`.
- Verify target and backup hashes, DACL equality, cleanup, and reload before reporting success.

## Read-only states

Save is disabled before any transaction when any of these conditions holds:

- The platform is not Windows x64.
- The native helper is unavailable or failed verification.
- The agent has more than one global source.
- The agent is Markdown-only.
- The agent is V1-shaped.
- The server configuration is not writable by the server process.
- The dialog is connected to a server that cannot be written.

The UI shows the reason and the target path. It never falls back to a local file, `fs.rename`, PowerShell, or a whole-file write.

## Validation

- Agent ID follows the identity rules.
- Description is non-empty.
- Duplicate IDs are rejected.
- Explicit models and variants must exist when Save starts.
- Permission rules require non-empty action and resource, and a valid effect.
- Exact duplicate permission rules are rejected.
- The edited document parses with comments and trailing commas allowed.
- Only intended JSON paths change.
- The target hash and DACL are verified after replacement.
- The host reload is verified before success is reported.

## Tests and checks

Automated tests should cover the failures that can corrupt configuration or lose access:

- ID validation, duplicates, rename references, and built-in collisions.
- Source discovery and multi-source read-only decisions.
- JSONC edits preserving comments and unrelated settings, including system prompt key presence and the inherited prompt hint.
- Semantic diff checks that reject unintended changes.
- Unchanged saves that perform no write, backup, watcher subscription, or reload verification.
- Lock acquisition, stale lock recovery, hash conflict, and backup retention.
- Native helper replacement on Windows x64, including sharing violations and ACL equality.
- Reload timeout and unconfirmed state.
- Read-only states for unsupported platform, missing helper, Markdown-only, V1, and multi-source agents.

The TUI is checked by hand in a terminal. Open the dialog, move through the list, edit a profile, choose a model, edit and reorder permissions, trigger a conflict, and confirm a typed-ID delete. Check the layout at 120 and 80 columns.

## Acceptance criteria

The implementation is ready when all of these hold:

- A new global subagent profile can be created, saved, reloaded, and used by the parent agent.
- A built-in visible agent can be overridden and reset without losing unrelated settings.
- A profile can inherit the parent model or pin an available model.
- A profile without an owned system prompt keeps inheriting its bundled or lower-source prompt when saved, an explicit empty prompt stays explicit, and unchanged saves are inert.
- Permission rules can be added, edited, reordered, removed, and previewed.
- A multi-source, Markdown-only, V1, or unsupported-platform agent cannot be written.
- A conflicting external edit is detected and never overwritten.
- A failed replacement leaves the target unchanged or recoverable from a protected backup.
- A save reports success only after reload verification.
- The TUI works at 120 and 80 columns with the keyboard flow in this document.
