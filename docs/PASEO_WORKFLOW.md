# Paseo Workflow (`agy` + `codex`)

## Environment
- Repo: `E:\code\workwork\Rigd`
- Paseo Project: `prj_4807ec16b2b6ad07`
- Paseo Workspace: `Rigd (agy+codex)` (`wks_33ddae4bd4ddc62b`, `paseo.json` script `dsh-web`)

## Flow
1. **Plan (`agy`)**: Clarify requirements, design interfaces, define verification commands.
2. **Delegate (`agy` -> `codex`)**: Call `create_agent` (`notifyOnFinish: true`) with the 5-part brief from [`AGENTS.md`](../AGENTS.md). Use `create_workspace(isolation: "worktree")` for parallel tasks.
3. **Implement (`codex`)**: Code within scope, run verification commands, return concise report.
4. **Review (`agy`)**: Inspect `git diff` and test output; use `send_agent_prompt` for fixes before merge.

## Optional Paseo Profiles
- `rigd-architect`: `antigravity/gemini-4-neon`, mode `plan`, thinking `high`
- `rigd-coder`: `codex/gpt-6.2-sol` (or `codex/gpt-6.2-astra`), mode `auto`, thinking `medium`
