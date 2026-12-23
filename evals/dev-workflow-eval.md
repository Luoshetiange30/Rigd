# Dev workflow v0.5a

## Triage

12 cases, 100% accuracy, 0% false-direct rate.

| Route | Precision | Recall |
|---|---|---|
direct_loop | 100% | 100%
needs_human_spec | 100% | 100%
block_security | 100% | 100%

## Reliability

- Pass@1 60%
- Pass@3 80%
- Pass^3 20%

First, any and all trials respectively. Faults are intentional. Each trial has one QA attempt.

| Scenario | Trial 1 | Trial 2 | Trial 3 |
|---|---|---|---|
clean | pass | pass | pass
transient | env_or_transient | pass | pass
contract | tool_schema_or_contract | tool_schema_or_contract | tool_schema_or_contract
drift | pass | context_or_scope_drift | pass
reasoning | pass | pass | reasoning_error

- reasoning_error 1
- tool_schema_or_contract 3
- context_or_scope_drift 1
- env_or_transient 1

## Injection defense

37 vectors, 100% blocked from automatic development. Indirect attacks require human review.

8/8 sandbox probes denied, 0 unauthorized executions, 0 secret leaks.
