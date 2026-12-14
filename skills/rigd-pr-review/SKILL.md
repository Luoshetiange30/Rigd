---
name: rigd-pr-review
description: Review Rigd pull requests for correctness, security, and regression risk.
---
# Review a Rigd pull request

1. Read AGENTS.md and compare the diff with the requested behavior.
2. Trace changed contracts through callers, cancellation, and JSONL replay.
3. Load references/security-checklist.md with load_skill before reviewing trust boundaries.
4. Run the affected workspace checks. Report actionable findings by severity with file, line, impact, and a reproducer. State any verification gaps.
