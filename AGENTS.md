# Agent instructions

## Product boundary

`tilori-agy` is a general-purpose Antigravity plugin for Tilori and Universal
Market. People use it with their own agents, teams, and workflows, so it must
not assume or name any particular person, team, agent, issue tracker, or
team-specific workflow.

- Keep code, skills, rules, README, and error messages generic.
- Keep the implementation small and direct: prefer simple files, standard
  Antigravity primitives (`plugin.json`, `mcp_config.json`, `hooks.json`,
  `rules/AGENTS.md`, `skills/`), and zero unnecessary background daemons or
  state machines.
- Never let API keys or claim tokens enter chat, env, argv, or logs.
