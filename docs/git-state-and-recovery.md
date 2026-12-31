# Git-Native State, SQLite Ledger & Recovery

RAA separates **target file state** (native Git commits and refs) from **orchestration metadata** (a 9-table `STRICT` SQLite ledger). Every state mutation is atomic, auditable, and reversible without losing unrelated work.

## Git-Native State Model (`src/workspace/`)

RAA never touches the user's checked-out branch during execution. All work happens in isolated worktrees leased from Cadre's `PrivateWorktreePool` (stored under `<stateDir>/workspaces/<runId>`), with deterministic commit metadata (`GIT_AUTHOR_DATE` / `GIT_COMMITTER_DATE` fixed, hooks disabled, `core.fsync=all`, symlinks and gitlinks rejected, and language adapter `ignorePatterns` excluded before staging).

### Ref Namespace

| Ref Pattern | Purpose |
|---|---|
| `refs/raa/<runId>/head` | Current verified migration tip |
| `refs/raa/<runId>/units/<unitId>` | Active branch tip for an in-progress or merged unit |
| `refs/raa/<runId>/checkpoints/init` | Stage 0 base tree (existing `HEAD` or empty tree) |
| `refs/raa/<runId>/checkpoints/plan` | Stage 1 checkpoint (same tree as `init`, plan saved in SQLite) |
| `refs/raa/<runId>/checkpoints/skeleton` | Stage 2 verified scaffold tree |
| `refs/raa/<runId>/checkpoints/unit/<unitId>` | Stage 3 head commit after merging `<unitId>` |
| `refs/raa/<runId>/checkpoints/final` | Stage 4 verified full-workspace commit |
| `refs/raa/<runId>/archive/<label>-<ts>-<rand>` | Immutable snapshot of the prior `head` or unit ref before `undo` or `rewind` |

### Commit Trailers

Every commit created by `commitWorktree()` or `merge()` carries structured Git trailers parsed during `undo` replay:

```text
task(core/t1): implement parser

RAA-Run: <runId>
RAA-Unit: core
RAA-Task: t1
RAA-Attempt: 14
RAA-Kind: task
```

Supported `RAA-Kind` values: `init`, `scaffold`, `task`, `check`, `repair`, `conflict`, `merge`, `finalize`.

### Safe Export (`raa export`)

`raa export [source] (--ref <branch|refs/...> | --tag <name>) [--expect <oid>]` writes `head` or a recorded checkpoint (`init`, `plan`, `skeleton`, `unit:<id>`, `final`) to a destination under `refs/heads/` or `refs/tags/` using compare-and-swap (`git update-ref --no-deref <ref> <new> <old>`). Short branch names passed to `--ref` normalize to `refs/heads/<name>`, and `--tag <name>` normalizes to `refs/tags/<name>`. It refuses symbolic refs and branches currently checked out in any worktree, and logs an `export` event in SQLite.

## Relational SQLite Ledger (`run.db`)

Schema version `302` (`src/state/sql/schema.sql`) uses 9 `STRICT` tables with foreign keys enabled, WAL journal mode, `synchronous=FULL`, and monotonic `runs.revision` increments on every write transaction.

```mermaid
erDiagram
  runs {
    TEXT id PK
    TEXT name
    TEXT identity
    TEXT owner
    INTEGER revision
    TEXT status
    TEXT head_commit
    TEXT head_tree
    TEXT source_fingerprint
    TEXT architecture
  }
  units {
    TEXT id PK
    TEXT root
    TEXT package_name
    TEXT contract
    TEXT sources_json
    TEXT ranges_json
    INTEGER source_lines
    TEXT status
    TEXT base_commit
    TEXT branch_commit
    TEXT merged_commit
    INTEGER needs_reverify
    INTEGER repair_attempts
    INTEGER review_rounds
  }
  unit_deps {
    TEXT unit_id PK,FK
    TEXT depends_on PK,FK
  }
  tasks {
    TEXT id PK
    TEXT unit_id FK
    TEXT description
    TEXT sources_json
    TEXT paths_json
    TEXT ranges_json
    INTEGER estimated_lines
    TEXT status
    TEXT base_commit
    TEXT commit_sha
    INTEGER attempts
  }
  task_deps {
    TEXT task_id PK,FK
    TEXT depends_on PK,FK
  }
  guidance {
    INTEGER id PK
    TEXT scope
    TEXT target_id
    TEXT body
    INTEGER active
    TEXT origin
  }
  attempts {
    INTEGER id PK
    TEXT session_id
    TEXT unit_id
    TEXT task_id
    TEXT scope
    TEXT kind
    TEXT role
    TEXT model
    TEXT status
    TEXT base_commit
    TEXT result_commit
    REAL cost
  }
  checkpoints {
    TEXT name PK
    INTEGER stage
    TEXT commit_sha
    TEXT tree_sha
    TEXT unit_id
  }
  events {
    INTEGER id PK
    TEXT session_id
    TEXT kind
    TEXT target
    TEXT from_commit
    TEXT to_commit
    TEXT archive_ref
  }

  units ||--o{ unit_deps : "depends on"
  units ||--o{ tasks : "contains"
  tasks ||--o{ task_deps : "depends on"
  units ||--o{ attempts : "unit_id"
  tasks ||--o{ attempts : "task_id"
  units ||--o{ checkpoints : "unit_id"
```

### Persistent Scoped Guidance
Guidance lives in the `guidance` table with three scopes (`global`, `unit`, `task`) and three origins (`config`, `operator`, `replan`):
- Config `guidance` strings are synced into `global` (`origin = 'config'`) on every session start; editing `migration.config.json` automatically activates new entries and disables removed ones.
- Operator guidance added via `raa guidance add`, `raa retry --guidance`, or `raa replan --guidance` persists across resumes and can be toggled with `raa guidance enable|disable <id>`.
- When dispatching an agent for `(unitId, taskId)`, `activeGuidanceFor()` injects all active `global` guidance plus matching `unit` and `task` entries.

## Selective Subtask & Unit Undo (`raa undo`)

Unlike a linear rollback, `raa undo <target>` surgically removes a single task or unit (and only its transitive DAG dependents) while preserving independent sibling commits on both `head` and the affected unit branch.

To inspect the blast radius without locking or modifying `run.db` or Git refs, pass `--dry-run`:
- `raa undo <target> --dry-run` computes the `UndoPreview` (target, invalidated units/tasks, and preserved units/tasks) and prints it in human-readable or `--json` format.
- `raa retry <target> --dry-run` includes the same `undoPreview` blast radius in its `DryRunPreview` output before any rollback or agent dispatch occurs.

```mermaid
flowchart TD
  Cmd["raa undo {target}\n(unit:id | task:id | bare id)"] --> Resolve["resolveSelector()\nIdentify unit or task"]
  Resolve --> Dependents["Compute transitive DAG dependents\n• Unit undo: unit + downstream units\n• Task undo: task + downstream tasks + downstream units"]
  Dependents --> ArchiveHead["Archive current head to\nrefs/raa/{runId}/archive/undo-..."]
  ArchiveHead --> ReplayHead["replayHeadExcludingUnits()\nWalk commits skeleton..head\nExclude impacted units & finalize commits\nReplay remaining commits via git merge-tree --write-tree"]

  ReplayHead --> HeadConflict{"Textual merge\nconflict?"}
  HeadConflict -- "Lockfiles only" --> LockRec["Run adapter lockfile reconcile"]
  HeadConflict -- "Code files" --> WorkerConf["Dispatch worker (job: conflict)\nVerify no conflict markers remain"]
  HeadConflict -- "Clean" --> RebaseUnits
  LockRec --> RebaseUnits
  WorkerConf --> FlagReverify["Flag affected preserved unit\nneeds_reverify = 1"] --> RebaseUnits

  RebaseUnits["Rebase unaffected unit branches onto new head\nUpdate preserved unit checkpoints & task SHAs"] --> Kind{"Target kind?"}

  Kind -- "Unit undo" --> ResetUnits["Reset invalidated units & tasks to pending\nDelete invalidated unit & checkpoint refs"]
  Kind -- "Task undo" --> HasSiblings{"Preserved sibling\ntasks in unit?"}

  HasSiblings -- "No" --> ResetUnits
  HasSiblings -- "Yes" --> ReplayBranch["Archive unit branch\nreplayCommitsOnto() excluding undone tasks\nKeep sibling commits & mark unit running\nReset undone tasks to pending"]

  ResetUnits --> Record["Update head, set status paused\nRecord 'undo' event with archiveRef"]
  ReplayBranch --> Record
```

## Recovery Operations Compared

| Command | Scope of Rollback | Sibling Work Preserved? | Archives Prior Ref? | Typical Use Case |
|---|---|---|---|---|
| `raa undo <unit\|task>` | Target + transitive DAG dependents (plus `final`); pass `--dry-run` to preview without modifying state | **Yes** (sibling units and sibling tasks replayed via `merge-tree`) | Yes (`archive/undo-*`) | Discard a bad task or unit without losing parallel progress |
| `raa rewind <checkpoint>` | Everything after checkpoint (`init`, `plan`, `skeleton`, `unit:<id>`); rewinding to `init` also clears the plan | Only ancestors of `<checkpoint>` | Yes (`archive/rewind-*`) | Reset wholesale to an earlier pipeline stage |
| `raa retry <unit\|task>` | Same as `undo`, then immediately executes `resume` (with optional `--guidance` and `--model` override; `--dry-run` includes `undoPreview`) | **Yes** | Yes (`archive/undo-*`) | Steer and re-run a failed or suboptimal unit/task in one command |
| `raa replan <unitId>` | Unfinished target unit (and any units modified/removed by `planPatch`) | **Yes** (all `done` and unchanged units kept intact) | No (`head` unchanged) | Reshape task breakdown or architecture mid-migration |

### Crash & Interrupt Recovery
- On `SIGINT` or `SIGTERM`, the active session aborts its `AbortSignal`, marks running attempts `cancelled` and in-progress units/tasks `paused`, releases locks, and writes session reports.
- On an unclean crash (`SIGKILL` / power loss), the next `resume` claims the run in `claim()`, marks stale `running` attempts `interrupted` and stale in-progress units/tasks `paused`, cleans orphaned temp snapshots, and resumes from the last committed unit/task state in Git and SQLite.
