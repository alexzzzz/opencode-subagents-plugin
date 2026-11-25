# Domain Docs

This repo uses a single domain context: `GLOSSARY.md` and `docs/adr/` at the repo root.

## Before exploring

Read `GLOSSARY.md` and ADRs under `docs/adr/` that touch the topic. If a file does not exist, proceed silently. `/domain-modeling` creates these files lazily when terms or decisions are resolved.

## Vocabulary and conflicts

Use the terms defined in `GLOSSARY.md` in issue titles, proposals, hypotheses, and test names. If work contradicts an ADR, surface the conflict explicitly instead of silently overriding it.
