# Glossary

**Agent ID**: The stable technical identifier of an agent, stored as the configuration key or Markdown path. It is also the only name OpenCode V2 exposes; there is no separate display name.

**Global configuration**: The configuration of the connected OpenCode server. On a remote connection it lives on that server, not on the terminal user's machine.

**Configuration source**: One global JSON or JSONC document, or one Markdown agent file, that contributes agent definitions.

**Multi-source agent**: An agent ID defined by more than one configuration source. Scalar fields follow source precedence, while permission rules append across sources.

**Subagent profile**: A globally stored agent definition managed by the plugin. It carries an agent ID, description, optional system prompt, model selection, and ordered permission rules. Its mode is derived from the target ID: `build` and `plan` overrides use `primary`, while `general`, `explore`, and custom IDs use `subagent`. In-place edits of the same ID keep the stored mode.

**Built-in override**: A configuration entry whose agent ID matches a bundled agent. It changes that agent through the normal merge rules rather than creating a second agent.

**Reset**: Removing the plugin's override contribution so the next lower source or the bundled definition becomes effective again.

**Effective agent**: The merged agent definition OpenCode uses after applying all configuration sources and permission rules.

**Permission rule**: An ordered `action`, `resource`, and `allow`, `ask`, or `deny` effect. The last matching rule wins.

**Configured permission rules**: The merged ordered rules exposed by OpenCode for an agent. They approximate effective rights but exclude runtime approvals, plugin hooks, and managed policy.
