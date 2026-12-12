# AGENTS.md

Project instructions for coding agents working in `Rigd`.

## Repository Layout
- `packages/smart-loop`: Core agent loop, tool pipeline, multi-provider router, context management, and JSONL tracer.
- `packages/sketchup-bridge`: SketchUp Ruby plugin and MCP bridge (Undo-safe transactions).
- `packages/d5lite-dsl`: D5 Lite CLI/DSL integration, validation, and VLM self-check loop.
- `packages/computer-use`: GUI fallback channel for desktop control.
- `packages/dev-workflow`: Git-worktree multi-step engineering workflow and approval gates.
- `skills/`: On-demand domain skills (DSL specs, modeling conventions).
- `evals/`: Automated evaluation suites and latency/cost benchmarks.
- `docs/`: Architecture (`docs/ARCHITECTURE.md`) and roadmap (`docs/ROADMAP.md`).

## Verification Commands
Run package checks before reporting completion (PowerShell on Windows uses `npm.cmd`):
- `npm.cmd --workspace packages/smart-loop run typecheck`
- `npm.cmd --workspace packages/smart-loop run test`

## Project Conventions
- **Public APIs only**: Use public plugin APIs, CLI, and DSL for SketchUp and D5 Lite. Never commit proprietary code or secrets (keep API keys in gitignored `.env` files, never `.env.example`).
- **Pinned `dsh`**: Keep `@deepseek-ai/dsh` pinned in `package.json`; validate upgrades on a separate branch.
- **Observability**: Emit structured JSONL traces for loops, tool calls, routing, compaction, and evals. Keep transient live events separate from settled session events.
- **Immutability & contracts**: Treat settled events and tool inputs/outputs as immutable JSON-safe data.
- **AI-facing docs**: Write `AGENTS.md`, `skills/**`, and agent prompts in concise English.
- **Scope & testing**: Stay within the requested scope, flag architectural ambiguities before making breaking interface changes, and add/update unit tests for behavioral changes.
