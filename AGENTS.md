## Publishing

The package lives in the private registry `https://npm.bunny-kingsnake.ts.net/`. Pushing `main`
publishes it through the tracked `.githooks/pre-push` hook (enabled by `prepare`, or run
`git config core.hooksPath .githooks` once): it refuses uncommitted tracked changes and
untracked files that `npm pack` would include, including gitignored files, except gitignored files
under `publishGenerated` paths, which the publish check rebuilds, and skips branches, tags, and
up-to-date pushes. If the
local version is unpublished, it publishes
and the push continues; if the version is already published, `scripts/publish-registry.mjs`
bumps the patch version, the hook commits `chore: release <version>`, and the push stops, so
run `git push` again. The script runs `npm run check`, packs the tarball and uploads it over
SSH to the registry host. To publish manually instead, run `bun run publish:registry`, commit
the bumped manifest, and push with `git push --no-verify`.

Every change to the plugin is published and installed. After pushing `main`, run
`opencode plugin update @alexzzzz/opencode-subagents-plugin@latest` and `opencode plugin check`;
the host loads the published package from the registry, never a local copy. A change that is
not published and updated is not done.

## Local references

Plugin, TUI, and RPC shapes live in `docs/agents/opencode-v2-api.md`.

## Agent skills

### Issue tracker

Issues live in GitHub Issues (`alexzzzz/opencode-subagents-plugin`), driven by the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Use the five canonical triage roles: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, and `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` and `docs/adr/` at the repo root. See `docs/agents/domain.md`.
