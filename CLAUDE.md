# AAMF

@AGENTS.md

- [README](README.md) for project setup, configuration, and CLI usage.

AAMF is pre-release. Avoid compatibility shims unless the task explicitly requires them.
Keep runtime orchestration deterministic (Cadre weighted DAGs, `FileLockManager` exclusive file locks, `CommitQueue` serialized merges, Git-native state & selective undo, and a 9-table strict SQLite ledger); delegate model reasoning to registered agent roles (`planner`, `worker`, `reviewer`).
