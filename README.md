<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/node-26%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 6" src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

**Migrate large codebases to another language with coordinated coding agents, Git-native undo, and deterministic checks you can review.**

AAMF is an agent orchestration framework for large-scale language migrations, such as C to Rust or Python to TypeScript. It structurally indexes the source with Lore (SCIP), builds Unit and Task DAGs in planning, scaffolds the target, schedules tasks and units continuously via Cadre weighted DAGs with exclusive file-write locking, and verifies changes with confined exit-code invariant checks and unit-level semantic review.

Every task, repair, conflict resolution, and unit merge is stored as a native Git commit with structured trailers (`AAMF-Run`, `AAMF-Unit`, `AAMF-Task`, `AAMF-Attempt`, `AAMF-Kind`), paired with a 9-table strict SQLite ledger (`runs`, `units`, `unit_deps`, `tasks`, `task_deps`, `guidance`, `attempts`, `checkpoints`, `events`) and a React Flow monitoring dashboard.

**Delivery is explicit:** AAMF retains checkpoints under `refs/aamf/<runId>/` in Git without touching your working branch. Use `aamf export` to publish a checkpoint to a destination ref you choose.

## Quick Start

### Prerequisites

- **Node.js 26+** and npm.
- **Git 2.38+** (`git merge-tree --write-tree`) and a local filesystem supporting SQLite WAL, file locking, and Git worktrees.
- Working OS confinement: `/usr/bin/sandbox-exec` on macOS, `/usr/bin/bwrap` (bubblewrap) on Linux, or Windows AppContainer + Job Object on Windows.
- A **SCIP indexer** for each source language and the target's compiler/build/test toolchain.
- A supported agent runtime: `copilot` (default), `claude-code`, `deepseek`, `antigravity`, or `replay` for deterministic offline runs.

### Minimal Configuration (`migration.config.json`)

```json
{
  "name": "my-migration",
  "source": {
    "path": "../legacy-app",
    "languages": ["python"]
  },
  "target": {
    "path": "./migrated",
    "language": "typescript"
  }
}
```

See [src/config.ts](src/config.ts) for all configuration options (`source.languages`, `target.commands`, `target.oracle`, `guidance`, `policy`, `checks`, `budgets`, `agents.models`, and custom `languages`).

### CLI Commands

```bash
aamf --help

# 1. Verify prerequisites and configuration
aamf preflight -c migration.config.json

# 2. Preview without dispatching agents
aamf run -c migration.config.json --dry-run

# 3. Run or resume to any boundary (init, plan, skeleton, unit:<id>, final)
aamf run -c migration.config.json --until plan
aamf resume -c migration.config.json --until skeleton
aamf resume -c migration.config.json

# 4. Manage persistent scoped guidance (global, unit, or task)
aamf guidance add "Preserve invalid-input errors" --unit parser -c migration.config.json
aamf guidance list --active -c migration.config.json
aamf guidance disable 1 -c migration.config.json

# 5. Selectively undo, retry, rewind, or replan
aamf undo task:parse -c migration.config.json
aamf undo unit:parser -c migration.config.json
aamf retry unit:parser --guidance "Avoid recursion" -c migration.config.json
aamf rewind skeleton -c migration.config.json
aamf replan parser --reason "Split lexer and parser" -c migration.config.json

# 6. Inspect state, render reports, export, or open the live dashboard
aamf inspect -c migration.config.json
aamf inspect units -c migration.config.json
aamf report -c migration.config.json
aamf export head -c migration.config.json --ref refs/heads/my-migration
aamf visualize -c migration.config.json --port 4173 --open
```

## Operate and Recover

- **Selective undo (`aamf undo <unit|task>`):** Replays `git merge-tree --write-tree` excluding the target and its transitive DAG dependents while preserving independent sibling commits, archiving the prior ref under `refs/aamf/<runId>/archive/*`, and invoking a `worker` agent automatically if a textual conflict occurs.
- **Rewind (`aamf rewind <checkpoint>`):** Moves `head` back to `init`, `plan`, `skeleton`, or `unit:<id>`, discarding downstream checkpoints and resetting affected units.
- **Live config updates:** `guidance`, `target.commands`, `checks`, `budgets`, and `agents.models` can be updated between resumes without rewinding to `init`; only `name`, `source.path`, `target.path`, `stateDir`, and the bound source snapshot fingerprint are immutable.
- **Inspect views:** `overview`, `units`, `tasks`, `guidance`, `checkpoints`, `cost`, `failures`, `events`, `attempts`, and `attempt <id>`.
