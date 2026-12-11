# AGENTS.md

## Roles (Paseo: `agy` + `codex`)
- **Architect / Reviewer (`antigravity` / `agy`)**: Research, architecture, specs, task breakdown, delegation, diff/test review. Avoid writing large implementation code directly.
- **Coder (`codex`)**: Pure implementation, unit tests, refactoring, build/lint fixes strictly within the assigned spec and scope. No unapproved architectural changes.

## Paseo Provider Defaults
- Architect: `antigravity/gemini-4-neon` (`plan`/`default`, thinking `high`)
- Standard coding: `codex/gpt-6.2-sol` (`auto`, thinking `low`/`medium`)
- Complex plugins/refactors: `codex/gpt-6.2-astra` (`auto-review`, thinking `medium`/`high`)
- Vision / Computer Use: `codex/gpt-6.1-terra` (`auto`, thinking `medium`)

## Delegation Brief (`agy` -> `codex`)
Every `create_agent` prompt must include:
1. **Task**: One-line goal.
2. **Scope**: Allowed vs forbidden paths.
3. **Spec**: Types, interfaces, constraints.
4. **Verification**: Exact commands to run and pass.
5. **Report**: Changed files, command results, remaining risks.

## Hard Rules
- **Public APIs only**: SketchUp and D5 Lite integrations must use public plugin APIs, public CLI, and public DSL only. Never include proprietary code, internal docs, or secrets.
- **Pin `dsh`**: Keep `@deepseek-ai/dsh` pinned (`0.2.2-rc.5`); test upgrades in an isolated branch.
- **AI-facing docs**: Write `AGENTS.md`, `skills/**`, and agent prompts in concise English.
- **Observability**: Emit structured JSONL traces for loops, tool calls, routing, compaction, and visual evals.
- **Windows shell**: Prefer `npm.cmd` / `npx.cmd` in PowerShell; `gh` is at `C:\Program Files\GitHub CLI\gh.exe`.
