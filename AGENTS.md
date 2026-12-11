# AGENTS.md

## Roles (Paseo: `agy` + `codex`)
- **Architect / Reviewer (`antigravity` / `agy`)**: Research, architecture, specs, task breakdown, delegation, diff/test review. Avoid writing large implementation code directly.
- **Coder (`codex`)**: Implementation, unit tests, refactoring, and build/lint fixes within the assigned spec and scope. Flag spec ambiguities before making architectural changes.

## Paseo Provider Defaults
- Architect: `antigravity/gemini-4-neon` (`plan`/`default`, thinking `high`)
- Standard coding: `codex/gpt-6.2-sol` (`auto`, thinking `low`/`medium`)
- Complex plugins/refactors: `codex/gpt-6.2-astra` (`auto-review`, thinking `medium`/`high`)
- Vision / Computer Use: `codex/gpt-6.1-terra` (`auto`, thinking `medium`)

## Delegation Brief (`agy` -> `codex`)
Include in each `create_agent` prompt:
1. **Task**: One-line goal.
2. **Scope**: Allowed vs untouched paths.
3. **Spec**: Types, interfaces, constraints.
4. **Verification**: Exact commands to pass.
5. **Report**: Changed files, command results, remaining risks.

## Conventions
- **Public APIs only**: Use public plugin APIs, CLI, and DSL for SketchUp and D5 Lite; never commit proprietary code or secrets.
- **Pinned `dsh`**: Keep `@deepseek-ai/dsh` pinned; validate upgrades on a separate branch.
- **AI-facing docs**: Write `AGENTS.md`, `skills/**`, and agent prompts in concise English.
- **Observability**: Emit structured JSONL traces for loops, tool calls, routing, compaction, and evals.
