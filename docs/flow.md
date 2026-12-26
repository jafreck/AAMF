# Migration flow

This guide describes the end-to-end AAMF migration pipeline, from Lore SCIP structural indexing through final verification and export. Reaching `final` never modifies your working branch; delivery is always an explicit `export`.

## At a glance

```text
Preflight
   |
   v
0 Source --> 1 Proposal --> 2 Scaffold --> 3 Units (DAG) --> 4 Workspace Verify --> 5 Parity & Finalization
  init         plan          skeleton        unit:<id>             oracle             verified -> final
                                                                                                   |
                                                                                                   v
                                                                                           explicit export
```

Each named checkpoint can be used to stop a run with `--until <boundary>`. On `resume`, AAMF continues from persisted checkpoints, unit phases, and task statuses rather than redoing completed work. Requesting a boundary already behind the current head is an error; rewind first.

| Stage | Checkpoint | Result |
| --- | --- | --- |
| 0 · Source | `init` | Bound source snapshot, Lore SCIP index, and optional oracle baseline. |
| 1 · Proposal | `plan` | Validated structural plan: Unit DAG, Task DAG, ownership, contracts, obligations, retired sources, and seam breaks. |
| 2 · Scaffold | `skeleton` | Compiling target scaffold, copied deliverable assets, and active frozen DAG plan. |
| 3 · Units | `unit:<id>` | Continuous DAG execution of units: Task DAG (edit-only + semantic audit) -> Unit build/lint/test & repair -> Unit semantic parity audit & cohesive parallel repair -> single merge. |
| 4 · Workspace Verify | `oracle` | Combined workspace passes workspace, cold, and configured oracle verification. |
| 5 · Parity | `verified` | Cross-unit seams, workspace obligations, retired sources, Stage 4 diffs, and deferred debt audited and repaired, then cold-verified. |
| 5 · Finalization | `final` | End-to-end tests and documentation added, then final cold verification and parity pass. |

## Stage 0 — Source (`init`)

```text
Selected source + assets
          |
          v
    Lore / SCIP index ------> Declarations, call/type seams, cycles, line counts
          |
          +---------------> Optional oracle baseline capture
          |
          v
   Pin initial target revision
          |
          v
         init
```

AAMF snapshots the selected source files and deliverable assets, builds or reuses a Lore SCIP index, and binds the resulting source identity to the run. If an oracle is configured, its behavioral baseline is captured from the source. No migration code is authored in this stage.

## Stage 1 — Proposal (`plan`)

```text
Source overview (SCIP declarations, seams, modules) + policy
          |
          v
   Planner proposes
  units, tasks, mappings,
  symbol ownership, contracts,
  obligations, seam breaks
          |
          v
 Runtime validates coverage,
 ownership, acyclic DAGs,
 scopes, contracts
       /       \
 invalid       valid
   |             |
 feedback       plan
 to planner
```

The planner designs the target architecture around the indexed source structure. Runtime validation checks that every source file (or top-level SCIP symbol) is either owned or explicitly retired, derives cross-unit dependency edges from unbroken SCIP seams, verifies acyclic Unit and Task DAGs, and splits oversized tasks along declaration boundaries (optionally coalescing small connected tasks).

## Stage 2 — Scaffold (`skeleton`)

```text
Validated proposal
       |
       +--> Copy deliverable assets
       +--> Implementer generates compiling target skeleton & manifests
       +--> Format/reconcile + deterministic scaffold build checks
       |
       v
 Active plan recorded --> skeleton
```

The implementer creates the compiling target skeleton and manifests for every planned unit root without modifying deliverable assets. Once deterministic scaffold checks pass, AAMF activates the plan revision and records the `skeleton` checkpoint.

## Stage 3 — Continuous DAG Unit Execution (`unit:<id>`)

Units run continuously on the **Unit DAG** via Cadre's `PriorityWorkerPool` (prioritized by critical-path tail) with **no wave barriers**. As soon as a unit's `dependsOn` prerequisites have recorded `unit:<dep>` checkpoints, that unit starts immediately.

```text
Unit DAG (continuous scheduling, no wave barriers):

       core
      /    \
   parser  runtime       <- run concurrently as soon as core merges
      \    /
   application           <- starts as soon as both parser and runtime merge
```

Every unit progresses through three phases, followed by a single serialized merge onto the main integration tree:

```text
Phase A: Task DAG (concurrent with FileLockManager exclusive locks)
   For each task:
     Acquire exclusive lock on task.paths
       -> implementer.task (edit-only, NO build/lint/test; justified outOfScopeEdits allowed)
       -> auditor.task (read-only semantic check + spilloverReview)
       -> bounded edit-only repair loop (up to maxTaskAuditFailures, default 3)
       -> serialized 3-way merge onto unit branch & release locks
   (Optional shared unit barrel wiring if unowned entry files remain untouched)
          |
          v
Phase B: Unit Build / Lint / Test (runVerifyCycle)
   Auto-format + reconcile -> deterministic unit gates (build, lint, unit test, boundary)
     -> Hard failures partitioned into <= maxParallelRepairs (default 3) cohesive file-disjoint sets
     -> Parallel resolver.verify (shell + edit) under FileLockManager -> 3-way merge -> re-verify
     -> Advisory / stage-deferred warnings recorded without blocking Phase C
          |
          v
Phase C: Unit Semantic Parity Audit & Cohesive Repair (runParityCycle)
   auditor.parity compares complete unit vs reference source + open debt + pending spillovers
     -> Actionable findings partitioned by repairGroup + file overlap + locality (<= maxParallelRepairs, default 3)
     -> Parallel resolver.parity (edit-only, NO shell) under FileLockManager -> 3-way merge
     -> Single post-merge Phase B build/lint/test recheck (repairs any regression via resolver.verify)
     -> Re-audit parity (up to maxUnitParityRounds, default 3)
          |
          v
Single Unit Merge (mainQueue)
   3-way merge onto main head + reconcile
     -> If spillover touched any completed upstream unit: eagerly re-verify that upstream unit
     -> If merge overlapped concurrent main changes: quick post-merge unit re-verify
     -> Record unit:<id> checkpoint
```

### Exclusive File Locking & Justified Out-of-Scope Spillover

- **Exclusive target file locks (`FileLockManager`)**: A concurrent task or repair cluster is only dispatched once it acquires exclusive prefix-overlap locks on all of its declared target paths. Overlapping tasks automatically wait in FIFO order and check out the updated branch tip once the lock releases.
- **Non-blocking out-of-scope edits (`outOfScopeEdits`)**: `git.captureEdits` captures all deliverable edits (still blocking `.git`, escaping symlinks, hard links, and build artifacts). If an implementer or repair agent edits a file outside its assigned paths, it posts a `{ path, reason }` justification instead of being blocked. Every out-of-scope edit is persisted in `out_of_scope_edits`, reviewed by the auditor (`spilloverReview`), and 3-way merged on commit (with targeted single-file conflict resolution if concurrent spillovers collide).
- **Eager upstream re-verification**: If a unit's confirmed spillover modified files inside an already-completed upstream unit, AAMF immediately re-runs deterministic build/lint/test on that upstream unit during the serialized merge so regressions never cascade downstream.
- **On-demand replanning**: If Stage 3 reveals a genuine structural mismatch, an agent can return `replanRequest`, triggering `replanUnit` (bounded by `maxReplansPerUnit` and `maxGlobalReplans`), syncing changed workspace roots, resetting only affected unfinished units, and resuming the DAG.
- **Flexible recovery on budget exhaustion**: By default (`escalationPolicy: "pause"`), exhausting `maxTaskAuditFailures`, `maxUnitVerifyRepairs`, or `maxUnitParityRounds` persists all completed work and open findings and pauses cleanly for `resume` or `retry` with guidance. Setting `escalationPolicy: "escalate"` carries unresolved findings forward as open debt.

## Stage 4 — Workspace Verification (`oracle`)

```text
Merged Stage 3 head
        |
        v
 runVerifyCycle(scope: 'workspace')  -->  runVerifyCycle(scope: 'cold')
   (build, full tests, lint, format,         (fresh cold environment +
    public boundaries, oracle)                oracle verification)
        |                                           |
        +---- unified cohesive repair loop ---------+
              (<= maxParallelRepairs, default 3,
               non-regression multi-branch fallback)
        |
        v
      oracle
```

Stage 4 reuses the exact same `runVerifyCycle` primitive from Unit Phase B across the full workspace (`maxWorkspaceVerifyRounds`, default `5`). If a multi-agent repair merge regresses a previously passing gate, AAMF evaluates branches individually and keeps only non-regressing fixes.

## Stage 5 — Workspace Parity (`verified`) & Finalization (`final`)

### Workspace Parity (`verified`)

Because every task was semantically audited and every unit passed full unit parity in Stage 3, Stage 5 focuses its parity scope on cross-unit files, files changed during Stage 4, workspace-scoped obligations, retired sources, and any open or deferred findings. It runs the unified `runParityCycle` (`maxWorkspaceParityRounds`, default `3`, `<= maxParallelRepairs` parallel `edit`-only `resolver.parity` agents with post-merge verification), followed by a cold verification pass, and records `verified`.

### Finalization (`final`)

```text
verified checkpoint
       |
       v
 finalizer.test adds E2E tests (pinned reproducers protected)
       |
       v
 finalizer.docs adds documentation
       |
       v
 Cold verification + final parity audit (pinned reproducers verified unchanged)
      /                 \
 failure                pass
   |                      |
 keep verified head      final
```

Every path declared in `plan.finalization.tests` and `plan.finalization.documentation` must exist in the final tree. End-to-end tests that reproduce a defect are pinned and protected from mutation during subsequent repair and formatting passes.

## Durable 14-Table Ledger & Delivery

```text
Disposable Cadre worktrees & verification sandboxes
                    |
            pinned Git objects
               /          \
              v            v
        Git repository   SQLite ledger (14 strict tables)
        stores trees     runs, sessions, sources, plans, git_objects,
                         checkpoints, unit_states, task_states, steps,
                         invocations, out_of_scope_edits, gate_runs,
                         findings, exports
               \          /
                checkpoints
                     |
              explicit export
                     |
              Git branch or tag
```

Git stores immutable content-addressed trees; SQLite records every session, plan revision, checkpoint, unit phase, task status, step, invocation/usage, justified out-of-scope edit, gate run (hard vs advisory), finding (`repair_group`, status, deferral), and export/operator action.

`resume`, `retry`, `rewind`, and `adopt` operate on ledger state across generations. `export` is always explicit (`head`, `safe:<name>`, or `unit:<id>[@vN]`) to a named destination ref.

## Seeing the flow in the visualizer

`aamf visualize` projects the 14-table ledger through `src/state/read-model.ts` (`src/state/sql/read-model/*.sql`) with zero inferred state:

| Stage | Graph groups | Nodes |
| --- | --- | --- |
| 0–2 Setup | `setup` | `source` (`init`), `proposal` (`plan`), and `scaffold` (`skeleton`) checkpoints chained in order. |
| 3 Units | One group per unit | Planned tasks (showing task status, audit retries, and `outOfScopeEdits`), followed by unit verification (`Phase B`), parity audit (`Phase C`), and merge (`unit:<id>`). Edges follow the plan's Task and Unit DAGs. |
| 4 Workspace Verify | `stage:4` | Workspace and cold `verify` / `verify-repair` steps chained to `oracle`. |
| 5 Parity & Finalization | `stage:5` | `parity-audit` / `parity-repair` steps chained to `verified`, then `final:test`, `final:docs`, cold verification, and `final`. |

The inspector surfaces step invocations, token/cost attribution, hard vs advisory gate diagnostics, cohesive finding `repairGroup`s, and `outOfScopeEdits` justifications with their post-audit review status.
