# AAMF

@AGENTS.md

- [README](README.md) for project setup, configuration, and CLI usage.
- [Migration flow](docs/flow.md) for the end-to-end pipeline overview, with deep dives in [Planning & Decomposition](docs/planning-and-decomposition.md), [Execution & Concurrency](docs/execution-and-concurrency.md), [Verification & Repair](docs/verification-and-repair.md), and [State & Recovery](docs/state-and-recovery.md).
- [Verification](verification.md) for deterministic gate contracts, findings envelopes, and oracle comparisons.

AAMF is pre-release. Avoid compatibility shims unless the task explicitly requires them.
Keep runtime orchestration deterministic (continuous Unit/Task DAGs, `FileLockManager` exclusive file locks, justified out-of-scope spillover with post-audit confirmation, and cohesive partitioned repair loops); delegate model reasoning to registered agent roles.
