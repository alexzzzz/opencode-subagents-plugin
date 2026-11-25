# Glossary

**Agent ID**: The stable technical identifier of an agent, stored as the configuration key or Markdown path. It is also the only name OpenCode V2 exposes; there is no separate display name.

**Subagent profile**: A globally stored agent definition whose mode is `subagent`. It carries an agent ID, description, optional system prompt, model selection, and ordered permission rules.

**Built-in override**: A configuration entry whose agent ID matches a bundled agent. It changes that agent through the normal merge rules rather than creating a second agent.

**Reset**: Removing the plugin's override contribution so the next lower source or the bundled definition becomes effective again.

**Effective agent**: The merged agent definition OpenCode uses after applying all configuration sources and permission rules.

**Permission rule**: An ordered `action`, `resource`, and `allow`, `ask`, or `deny` effect. The last matching rule wins.
