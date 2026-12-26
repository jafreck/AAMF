# AAMF

@AGENTS.md

- [README](README.md) for project setup, configuration, and CLI usage.
- [docs/pipeline-and-execution.md](docs/pipeline-and-execution.md), [docs/git-state-and-recovery.md](docs/git-state-and-recovery.md), [docs/languages-and-verification.md](docs/languages-and-verification.md), and [docs/observability.md](docs/observability.md) for end-to-end architecture and flows.

AAMF is pre-release. Avoid compatibility shims unless the task explicitly requires them.
Keep runtime orchestration deterministic (Cadre weighted DAGs, `FileLockManager` exclusive file locks, `CommitQueue` serialized merges, Git-native state & selective undo, and a 9-table strict SQLite ledger); delegate model reasoning to registered agent roles (`planner`, `worker`, `reviewer`).
