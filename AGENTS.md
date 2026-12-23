## Publishing

Pushing `main` publishes: the pre-push hook runs `publish:registry`; when the version is taken it bumps it, commits `chore: release <version>` and stops the push, so push again. Then run `opencode plugin update @alexzzzz/opencode-subagents-plugin@latest` and `opencode plugin check`; the host loads the published package from the registry, never a local copy. Registry, hook and manual-publish procedure: "Плагины OpenCode" in the global `AGENTS.md`.

## Local references

Writing an entrypoint, a TUI component or an RPC handler: `docs/agents/opencode-v2-api.md`.

## Agent skills

### Issue tracker

Opening, reading or triaging an issue: `docs/agents/issue-tracker.md`.

### Triage labels

Applying or reading triage labels: `docs/agents/triage-labels.md`.

### Domain docs

Glossary and ADR conventions: `docs/agents/domain.md`.
