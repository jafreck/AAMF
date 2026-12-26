# AAMF

@AGENTS.md

- [README](README.md) for project setup, configuration, and CLI usage.
- [Flow guide](docs/flow.md) for the end-to-end migration pipeline, continuous DAG scheduling, cohesive repair loops, and the 14-table ledger.
- [Verification](verification.md) for deterministic gate contracts, findings envelopes, and oracle comparisons.

AAMF is pre-release. Avoid compatibility shims unless the task explicitly requires them.
Keep runtime orchestration deterministic (continuous Unit/Task DAGs, `FileLockManager` exclusive file locks, justified out-of-scope spillover with post-audit confirmation, and cohesive partitioned repair loops); delegate model reasoning to registered agent roles.
