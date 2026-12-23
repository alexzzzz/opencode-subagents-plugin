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

**Subagent profile**: A global agent definition managed by the plugin, with a mode derived from its target ID, description, optional system prompt, model selection, and ordered permission rules.

**Built-in override**: A configuration entry with the same ID as a bundled agent. Removing the entry restores the bundled definition.

**Multi-source agent**: An agent ID defined by more than one global configuration source. Scalar fields follow source precedence, and permission rules append across sources.

**Configured permission rules**: The merged ordered rules exposed by OpenCode. They approximate effective rights but exclude runtime approvals, plugin hooks, and managed policy.

## Architecture

The package has four parts:

1. A server plugin owns validation, source discovery, locking, backup, JSONC edits, exclusive protected creation, atomic replacement, and reload verification.
2. A TUI plugin renders the dialog, collects edits, and calls the server through RPC.
3. A shared RPC contract defines the request and response types used by both parts.
4. A small native helper creates protected files exclusively and calls Windows `ReplaceFileW` for ACL-preserving replacement.

The package name is `@alexzzzz/opencode-subagents-plugin`. It is installed from the private registry `https://npm.bunny-kingsnake.ts.net/` and updated with `opencode plugin update @alexzzzz/opencode-subagents-plugin@latest`. It is not published to a public registry in the MVP.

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

Entry mode is derived from the target ID on create and rename: `build` and `plan` overrides use `mode: "primary"`; `general`, `explore`, and custom IDs use `mode: "subagent"`. Renaming a built-in override to a custom ID writes `subagent` mode, and renaming any profile to a visible built-in ID writes that built-in's bundled mode. In-place edits of the same ID preserve the stored mode and advanced fields. The manager does not edit `steps`, `hidden`, `color`, `request`, or other advanced fields.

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

Creating a new override for a visible built-in ID, or renaming an existing profile to a visible built-in ID, requires a dedicated confirmation view before Save proceeds. Cancelling confirmation returns to editing with the draft intact. Saving writes or opens the visible built-in agent as a global override. Hidden `title`, `summary`, and `compaction` agents are not listed or edited.

Renaming an existing profile requires confirmation with a clear warning that only exact same-config `action: "subagent"` references are updated; project, system, command, and other external references are not scanned or updated.

## Source rules

OpenCode global configuration can contribute agents from `opencode.json`, `opencode.jsonc`, and Markdown files under `agents/`.

The manager writes JSONC. It does not create Markdown shadows.

- If exactly one JSON or JSONC source owns the ID, edit that source in place.
- If no global source defines the ID, create `opencode.jsonc` with the native helper's exclusive, protected creation when the agent is new or the ID is a visible built-in without a global override.
- If a custom agent is defined only by project or system sources with no global JSON or JSONC source, show it read-only with the no-global-source reason and block edit, rename, Delete, and Reset.
- If a Markdown-only source defines the ID, show the agent read-only with a manual migration note.
- If more than one global source defines the ID, show the agent read-only with the read-only reason, list every contributing source path in precedence order, mark the highest-precedence source, and block edit, rename, Delete, and Reset.
- If a V1-shaped entry owns the ID, show it read-only with a manual migration note.
- When a global source owns the ID, if a project, system, or managed source supplies a different effective value, the global save still succeeds and the UI shows a warning with the effective result.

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

Read-only profiles show a banner that names the reason and shows the agent's target or source path. A multi-source agent also lists every contributing source path in precedence order and marks the highest-precedence source. The host agent list exposes no source path for an agent defined only by project or system configuration, so for such an effective-only agent the banner states that its source is project or system configuration with no global source. Fields and destructive actions are disabled before Save can start. Save is also disabled when the draft is unchanged.

### Model picker

The model picker is a nested dialog with a search field. The first option is "Inherit parent model". The list shows model name, ID, and provider. Selecting an unavailable model is not possible. A stored model that becomes unavailable later shows a warning and is never rewritten automatically.

### Permission editor

The permission editor is a nested dialog with two columns.

The left column lists the profile rules in configuration order. Each row shows action, resource, and effect; the selected row is edited in a composer, new rules append to the end, and move-up, move-down, and remove actions change the list. A new rule starts with empty action and resource and effect `allow`. The composer cannot commit an empty action, an empty resource, or an exact duplicate rule, and shows the reason inline; the profile Save stays disabled while any rule is invalid or duplicated.

The action field is a free-form non-empty string with no fixed action catalog, and it offers a selectable `*` wildcard action. The resource field is a free-form non-empty string and accepts `*` and `?` wildcards. The effect is chosen only by cycling through `allow`, `ask`, and `deny`; it is never free-typed, and no other value can enter the composer. There are no per-action hints, and the plugin does not validate that an action, path, command, URL, skill, or agent exists.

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
- `Enter` edits the selected rule.
- `a` opens the new-rule composer.
- `x` removes the selected rule.
- `Shift+Up` and `Shift+Down` reorder the selected rule.
- `Esc` closes.

Rule composer:

- `Tab` and `Shift+Tab` move between action, resource, and effect.
- `Left` and `Right` cycle the effect through `allow`, `ask`, and `deny`; clicking the effect row also cycles it.
- `Enter` moves to the next field, and commits from the effect field.
- `Esc` returns to the rule list without committing.

Destructive actions require typing the agent ID, then `Enter`. Delete and Reset require this confirmation. A dirty draft requires confirmation before Cancel, Escape, or close.

Saving a new override for a visible built-in ID, or renaming an existing profile to a visible built-in ID, opens a dedicated confirmation view before Save proceeds. Renaming any existing profile also opens that view with the unscanned-external-reference warning. In the confirmation view, `Enter` confirms Save and `Esc` returns to editing with the draft intact.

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
6. Publish the edited document using the path that matches whether the target exists.
7. Wait for the host configuration reload and verify the effective agent.

Reload verification captures the pre-write effective agent and the pre-write owned entry before persistence, then compares the post-write effective state strictly on every field, including empty, null, cleared, inherited, and permission fields. A field is never skipped because its expected value is empty. An owned non-empty value must match the effective value, an already-inherited field may keep its unchanged inherited value, and a cleared owned value must no longer appear in the effective state, except for an inherited-equal model reset described below. A cleared prompt matches an empty or absent effective prompt. Permission rules compare owned ordered rules while allowing rules appended from lower sources, and removed owned rules must disappear unless they were already supplied by a lower source before the save. When a saved model is inherit and a previous owned model existed, an effective model equal to that previous owned model verifies as saved and unmasked only after a reload event has been observed and the settle window has elapsed; with no observed reload event it remains unconfirmed, and a differing effective model still reports masking. Clearing a prompt, a model reset whose effective model differs from the previous owned model, or removing all rules without a reload event reports reload unconfirmed rather than saved.

A rename verifies owned fields against the new Agent ID. For fields the renamed entry does not own, verification compares against the target Agent ID's pre-write baseline when one existed, or requires the observed reload event and settle window instead of comparing against the old Agent ID's inherited effective values.

Save verification and removal or reset verification share one waiter that owns the timeout, polling, sleep, settle window, event observation, and result classification. A reload watcher is created only when a committed change needs verification and is disposed on every exit path, including conflict, failure, read-only, unchanged, committed, masked, and unconfirmed outcomes.

Removal and reset verification compares the current effective agent strictly with the pre-removal effective snapshot in every field, including empty and null fields, and also accepts disappearance. A host read error is not disappearance: verification keeps polling until its timeout and reports unconfirmed with the read error, and a failed read never confirms a masked result. A built-in override that differed only in empty or null fields is confirmed when the bundled or lower-precedence agent becomes effective. Stale effective state never confirms a reset.

An existing target is published by creating a protected backup with a non-config suffix, writing a same-directory temporary file with a protected DACL, flushing it, replacing the target with `ReplaceFileW` through the native helper, and verifying the target hash and DACL against the written content and the backup.

A missing target is created directly at its path by the native helper's exclusive protected creation operation (`CREATE_NEW` with a protected DACL), which writes and flushes the content and captures the created file's identity. The server then verifies the resulting target hash. If the target exists when creation is attempted, the save returns a conflict and leaves the external file untouched. A failed creation operation removes only output created by that attempt. A failed post-creation verification keeps the file and reports recovery required instead of unlinking content that may have been changed in place; when verification cannot read the target or its identity after retries, the save returns a structured read failure. Plain filesystem rename is never used to publish the new configuration.

Before taking the lock, the server applies the edit to the current target content. When the edited document would be identical, the save is a no-op: it performs no locking, file write, backup, watcher subscription, or reload verification, and does not report a reload. The dialog disables Save for an unchanged draft, and the server still treats identical edited text as unchanged when called directly.

The dialog is busy for the whole operation. Duplicate Save, field edits, Cancel, and close are disabled until it settles.

### Conflict

If the content hash changes before commit, or a missing target appears before exclusive creation, abort without overwriting. Keep the draft in memory and show a "config changed on disk" state. Offer Reload, with a confirmation that the draft will be discarded, or Cancel. Never merge automatically.

### Write failure

A lock, backup, replacement, or exclusive creation failure is a failed save. The target remains unchanged or is restored from the backup when that is safe. Failed exclusive creation removes only its own partial output, and any external file at the target is never deleted. Show the exact path and error, and offer retry after the cause is fixed.

### Reload not confirmed

If replacement succeeds but the host does not confirm reload within the bounded timeout, show "saved, reload unconfirmed", keep the backup, and offer retry. Do not roll back automatically because a newer external edit may exist. Clearing a prompt, resetting a model to inherit, or removing all rules with no reload event is unconfirmed rather than saved. No reload event with unchanged effective state remains unconfirmed.

An unconfirmed result records a recheck descriptor on the server keyed by Agent ID with the operation kind, agent ID, saved intent including owned-field presence, pre-write state snapshot, target path, resulting hash, backup path, and removal marker; the result also returns the descriptor to the dialog. The dialog retries by Agent ID. The server looks up the recorded operation, starts a fresh watcher, reruns verification for that exact operation, and returns the recorded path, hash, and backup. A save is confirmed against its saved intent, custom-agent removal is confirmed when the agent is gone, and a built-in reset is confirmed against the pre-reset effective state. Retry returns a structured failure when no unconfirmed operation is recorded for that Agent ID, never guessing from the current snapshot. An RPC failure during retry is caught and shown as a warning or failure screen.

### Masking by a higher source

A successful global save remains saved when a project, system, or managed source supplies a different effective value. Show a warning and the effective result. Do not undo the global edit. Masked success after an observed reload event plus the settle window is preserved for save, removal, and reset verification.

## Persistence details

- Use `jsonc-parser` `modify` and `applyEdits` for targeted edits. Do not stringify the whole document.
- Preserve comments, trailing commas, indentation, and line endings where practical.
- A missing target configuration is created directly at its path through exclusive, protected creation. Existing targets use a same-directory temporary file, a protected backup, and `ReplaceFileW`. Plain filesystem rename is not used.
- Keep a plugin-owned lock file next to the target with a PID and timestamp. Use an exclusive create and a stale-lock recovery path.
- Read resource-busy or permission errors on a target during save as sharing violations, retry them with 50, 100, 200, and 400 ms delays, and after the retry budget return a structured failed result carrying stage `read` and error details.
- Keep the last three backups per configuration file after reload is confirmed. Prune only after reload verification succeeds, keeping the current backup protected while pruning; while reload is unconfirmed or a save failed, keep every older backup and the new backup. Use names such as `.subagents-<timestamp>.bak`.
- Keep backups beside the config with the same protection as the target. Never write backups to the repository or logs.
- Do not write `permissions: []` as a reset. It adds no rules and does not clear inherited rules.
- Detect V1 versus V2 before editing. Never mix V1 and V2 fields in one partial rewrite.
- Treat a changed global edit as successful only after reload verification. Report success only for the verified result; an unchanged save performs no write or reload claim.

## Native helper

The helper is a small N-API addon with three operations: `writeTemporary` creates a file exclusively with a protected DACL, writes and flushes the bytes, captures the created file's identity, and removes only its own failed output; `replaceFile` calls `ReplaceFileW` with `dwReplaceFlags = 0`; `sameDacl` compares the DACL entries of two paths. Every operation returns the exact Win32 error code, including when identity capture fails after creation. It does not expose generic filesystem access.

Packaging:

- Prebuilt `win32-x64` addon and source in the package.
- No compilation and no binary download during installation.
- SHA-256 recorded and verified at load time.
- Unsigned private build. The documentation states this.
- Must load in both Node and Bun runtimes used by OpenCode.
- If the addon is missing, fails to load, fails hash verification, is blocked by Windows or antivirus, or has an unsupported architecture, the plugin becomes read-only.

Creation and replacement behavior:

- Missing target: `writeTemporary` creates the target directly with `CREATE_NEW` and a protected DACL, writes and flushes the content, and the server verifies the resulting hash. An existing target returns a conflict and is never overwritten or deleted; only output created by a failed attempt is removed.
- Existing target: same-directory temporary file with a protected DACL.
- Retry sharing and lock violations 32 and 33 with delays of 50, 100, 200, and 400 ms.
- Inspect errors 1175 and 1176 before retry. Route 1177 to recovery.
- Never use `REPLACEFILE_IGNORE_ACL_ERRORS` or `REPLACEFILE_IGNORE_MERGE_ERRORS`.
- Verify target and backup hashes, DACL equality, cleanup, and reload before reporting success.

## Read-only states

Save is disabled before any transaction when any of these conditions holds:

- The platform is not Windows x64.
- The native helper is unavailable or failed verification.
- The agent has more than one global source.
- The agent is a custom agent defined only by project or system sources, with no global JSON or JSONC source. Save, rename, Delete, and Reset are refused with the no-global-source reason.
- The agent is Markdown-only.
- The agent is V1-shaped.
- The server configuration is not writable by the server process.
- The dialog is connected to a server that cannot be written.

Writability is decided by an actual write-access probe before Save starts. An existing target is opened for write access without truncation and closed immediately, proving file ACL write access without changing content. A missing target is checked by creating and then immediately removing a unique protected probe file in the target directory through the native helper, proving directory create permission. Any probe failure produces the existing read-only reason before a transaction or lock begins, and the dialog disables Save with that reason. Probe cleanup removes only the probe file the plugin created.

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
- JSONC edits preserving comments and unrelated settings, including system prompt key presence, mode derivation on create and rename, advanced-field preservation on in-place edits, and the inherited prompt hint.
- Semantic diff checks that reject unintended changes.
- Unchanged saves that perform no write, backup, watcher subscription, or reload verification.
- Lock acquisition, stale lock recovery, hash conflict, and backup retention.
- Exclusive creation of a missing configuration, conflict when the target appears before publish, protected DACL and hash verification, and failure cleanup limited to owned output.
- Native helper creation and replacement on Windows x64, including sharing violations and ACL equality.
- Reload timeout and unconfirmed state, including cleared prompt, model, and permission fields without a reload event.
- Strict save and removal verification against pre-write effective state, empty and null reset fields, stale effective state, and masked success after an observed event plus settle window.
- Reload watcher disposal on conflict, failure, read-only, unchanged, committed, masked, and unconfirmed exits.
- Recheck after unconfirmed save, custom-agent removal, and built-in reset using the operation recorded on the server by Agent ID, structured failures for invalid input and unrecorded retries, and a structured failure when retry verification throws.
- Read-only states for unsupported platform, missing helper, Markdown-only, V1, multi-source, and effective-only custom agents.
- Writability probes for a writable existing file, a read-only-attribute file, a Windows DACL-denied file, and a missing target with a writable or unwritable directory.

The TUI is checked by hand in a terminal. Open the dialog, move through the list, edit a profile, choose a model, edit and reorder permissions including cycling effects and the wildcard action, trigger a conflict, confirm a built-in collision and rename warning, inspect a multi-source agent, confirm a typed-ID delete, and retry an unconfirmed save, removal, and reset after the host applies the change including a simulated RPC failure. Check the layout at 120 and 80 columns.

## Acceptance criteria

The implementation is ready when all of these hold:

- A new global subagent profile can be created, saved, reloaded, and used by the parent agent.
- A built-in visible agent can be overridden and reset without losing unrelated settings.
- A profile can inherit the parent model or pin an available model.
- Creating or renaming a profile derives its mode from the target ID, while in-place edits keep the stored mode and advanced fields.
- A profile without an owned system prompt keeps inheriting its bundled or lower-source prompt when saved, an explicit empty prompt stays explicit, and unchanged saves are inert.
- Permission rules can be added, edited, reordered, removed, and previewed.
- A multi-source, Markdown-only, V1, or unsupported-platform agent cannot be written; a multi-source agent lists every source path in precedence order and marks the highest-precedence source.
- Creating or renaming to a visible built-in ID requires confirmation, renaming warns that external references are not scanned, and cancelling confirmation returns to editing with the draft intact.
- A conflicting external edit is detected and never overwritten.
- A failed replacement leaves the target unchanged or recoverable from a protected backup.
- A save reports success only after reload verification.
- The TUI works at 120 and 80 columns with the keyboard flow in this document.
