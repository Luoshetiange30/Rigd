# AGENTS.md

Project instructions for coding agents working in `Rigd`.

## Repository Layout
- `packages/smart-loop`: Core micro-level agent loop, plugin/hook framework, skill loader, sandbox policy, subagent delegation, tool pipeline, multi-provider router, context management, and JSONL tracer.
- `packages/sketchup-bridge`: SketchUp Ruby plugin and MCP bridge (Undo-safe transactions).
- `packages/d5lite-dsl`: D5 Lite CLI/DSL integration, validation, and VLM self-check loop.
- `packages/computer-use`: GUI fallback channel for desktop control.
- `packages/knowledge-rag`: Hybrid RAG engine (structure-aware doc/code chunking, BM25 + vector + RRF, SQLite incremental index, citations) for internal docs and codebase knowledge.
- `packages/dev-workflow`: Macro-level R&D workflow orchestrated with `LangGraph.js` (`StateGraph`, SQLite checkpointer, `interrupt()` approval gates, Git worktree isolation) consuming `smart-loop` and `knowledge-rag`.
- `skills/`: On-demand domain skills (DSL specs, modeling conventions).
- `evals/`: Automated evaluation suites (3D workflows, R&D workflows, RAG retrieval benchmarks, latency/cost ablations).
- `docs/`: Architecture (`docs/ARCHITECTURE.md`) and roadmap (`docs/ROADMAP.md`).

## Verification Commands
Run package checks before reporting completion (PowerShell on Windows uses `npm.cmd`):
- `npm.cmd --workspace packages/smart-loop run typecheck`
- `npm.cmd --workspace packages/smart-loop run test`

## Project Conventions
- **Public APIs only**: Use public plugin APIs, CLI, and DSL for SketchUp and D5 Lite. Never commit proprietary code or secrets (keep API keys in gitignored `.env` files, never `.env.example`).
- **Pinned `dsh`**: Keep `@deepseek-ai/dsh` pinned in `package.json`; validate upgrades on a separate branch.
- **Layer boundaries**: Keep token-level execution loops and provider routing in `packages/smart-loop`; keep stateful multi-stage workflow graphs (`LangGraph.js`) in `packages/dev-workflow` and retrieval/indexing in `packages/knowledge-rag`.
- **Observability**: Emit structured JSONL traces for loops, tool calls, routing, compaction, RAG retrieval, graph transitions, and evals. Keep transient live events separate from settled session events.
- **Immutability & contracts**: Treat settled events and tool inputs/outputs as immutable JSON-safe data.
- **AI-facing docs**: Write `AGENTS.md`, `skills/**`, and agent prompts in concise English.
- **Scope & testing**: Stay within the requested scope, flag architectural ambiguities before making breaking interface changes, and add/update unit tests for behavioral changes.
