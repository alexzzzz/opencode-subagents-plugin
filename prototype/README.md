# Throwaway prototype: Subagent Manager dialog

Open `subagent-manager.html` directly in a browser. No install or server is needed.

**Question:** Which dialog layout and keyboard flow best support browsing global agents, editing a profile, choosing a model, editing ordered permissions, and confirming destructive actions?

## Variants

- **A · Split pane** — persistent agent list on the left, profile form on the right, nested model and permission dialogs.
- **B · Wizard** — agent picker followed by Identity, Model, Prompt, Permissions, and Review steps.
- **C · Table + tabs** — dense agent table, then a full-screen editor with Profile, Prompt, Permissions, and Effective tabs.

Switch variants with the floating bottom bar or `Alt+←` / `Alt+→`. The URL carries `?variant=A|B|C`.

## Verdict

**A · Split pane** wins for the MVP. It keeps the agent list and the edited profile visible together, supports quick model and permission changes without a wizard, and maps cleanly to a keyboard-first TUI.

Rejected:

- **B · Wizard** adds too many steps for routine edits.
- **C · Table + tabs** hides the list during editing and requires tab hopping for common changes.

The prototype is throwaway. It contains no persistence, no real OpenCode calls, and no production code.
