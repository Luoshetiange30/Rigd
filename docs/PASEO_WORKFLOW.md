# Paseo Workflow (`agy` + `codex`)

## Workspace Setup
- Open the repository root as a Paseo workspace (uses [`paseo.json`](../paseo.json) for `worktree.setup` and the `dsh-web` service script).

## Flow
1. **Plan (`agy`)**: Clarify requirements, design interfaces, define verification commands.
2. **Delegate (`agy` -> `codex`)**: Call `create_agent` (`notifyOnFinish: true`) with the 5-part brief from [`AGENTS.md`](../AGENTS.md). Use `create_workspace(isolation: "worktree")` for parallel tasks.
3. **Implement (`codex`)**: Code within scope, run verification commands, return a concise report.
4. **Review (`agy`)**: Inspect `git diff` and test output; use `send_agent_prompt` for fixes before merge.

## Optional Paseo Profiles
- `rigd-architect`: `antigravity/gemini-4-neon`, mode `plan`, thinking `high`
- `rigd-coder`: `codex/gpt-6.2-sol` (or `codex/gpt-6.2-astra`), mode `auto`, thinking `medium`
