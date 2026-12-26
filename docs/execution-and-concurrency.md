# Execution, Concurrency, Locking & Spillover (Stage 3)

Stage 3 migrates the codebase continuously along the **Unit DAG** and per-unit **Task DAGs** produced in planning. There are no wave barriers, no per-task `.aamf-wiring/` stubs, and no blocking scope rejections.

## Continuous Unit DAG Scheduling

```mermaid
flowchart TD
  Skel["skeleton checkpoint"] --> Core["unit: core (Phase A -> B -> C -> Merge)"]
  Core --> Parser["unit: parser (concurrent)"]
  Core --> Runtime["unit: runtime (concurrent)"]
  Parser --> App["unit: application"]
  Runtime --> App
  App --> S4["Stage 4: oracle"]
```

- `migrateUnits` ([unit-runner.ts](../src/migration/unit-runner.ts)) feeds all unfinished target units directly into Cadre's `FlowRunner` with `concurrent = true` and `PriorityWorkerPool`, prioritized by negative critical-path tail so bottleneck chains finish first.
- Every unit runs in an isolated branch tracked in `unit_states` (`base_oid`, `current_oid`, `merged_oid`), progressing through **Phase A (Task DAG)** -> **Phase B (Build/Lint/Test)** -> **Phase C (Semantic Parity)** -> **Serialized Main Merge**.

## Exclusive File Locking & Serialized Commits

Concurrent tasks within a unit (and concurrent units or repair clusters across the run) coordinate through two deterministic primitives in [locks.ts](../src/migration/locks.ts):

- **`FileLockManager`**: Enforces exclusive write locks using path-overlap semantics (`a === b`, directory prefix overlap, or workspace root `.`). `acquire(ownerId, paths, signal)` blocks without busy-polling, wakes waiters in FIFO order on `release(ownerId)`, and supports `AbortSignal` cancellation.
- **`CommitQueue`**: Serializes branch commits (one per unit branch, plus `mainQueue` for merging units onto the main integration head).

```mermaid
sequenceDiagram
  participant T1 as Task A (paths: src/a.ts)
  participant T2 as Task B (paths: src/a.ts)
  participant FL as FileLockManager
  participant CQ as Unit CommitQueue

  T1->>FL: acquire("task:u:A", ["src/a.ts"])
  FL-->>T1: granted
  T2->>FL: acquire("task:u:B", ["src/a.ts"])
  Note over T2,FL: queued (overlaps src/a.ts)
  T1->>T1: implementer.task (edit-only) -> auditor.task
  T1->>CQ: commit(base, result)
  CQ-->>T1: unit tip updated
  T1->>FL: release("task:u:A")
  FL-->>T2: granted (FIFO wakeup)
  Note over T2: checks out updated unit tip containing Task A edits
```

## Phase A — Per-Task Loop (`runTask`)

Every task runs through [task-runner.ts](../src/migration/task-runner.ts) with strict separation between code authoring and verification:

```mermaid
flowchart TD
  Ready["Task ready on Task DAG"] --> Lock["Acquire exclusive locks on task.paths"]
  Lock --> Checkout["Checkout current unit branch tip"]
  Checkout --> Impl["implementer.task (edit-only, NO build/lint/test)"]
  Impl --> Capture["git.captureEdits (captures declared + out-of-scope edits)"]
  Capture --> Spill["Record outOfScopeEdits justifications in ledger"]
  Spill --> Audit["auditor.task (read-only: semantic correctness + spilloverReview)"]
  Audit --> Decision{"Actionable findings?"}
  Decision -->|"None"| Commit["Commit to unit branch via CommitQueue (3-way merge) & release locks"]
  Decision -->|"Yes & failures < maxTaskAuditFailures (default 3)"| Repair["implementer.task (edit-only repair)"]
  Repair --> Audit
  Decision -->|"Budget exhausted"| Policy{"escalationPolicy"}
  Policy -->|"pause (default)"| Pause["Save task result + open findings -> pause unit & throw TaskBudgetPausedError"]
  Policy -->|"escalate"| Escalate["Commit best tree + keep findings open -> mark task escalated"]
```

- **Edit-only implementation**: `implementer.task` has `read` + `write` capabilities only — never shell execution, builds, lints, or tests.
- **Immediate semantic audit**: `auditor.task` inspects the exact diff against the assigned reference source ranges, unit contract, task obligations, and any `outOfScopeEdits` justifications. Read-only integrity is verified via `git.snapshot(cwd, candidate, [], ...)`.
- **Optional shared entry wiring**: After all tasks in a unit complete, if the language pack declares unowned shared unit barrel/entry files (e.g., `mod.rs`, `index.ts`, `__init__.py`) that no task modified, a lightweight `wire:<unit>` edit step registers the new modules before Phase B runs.

## Justified Out-of-Scope Spillover & Conflict Recovery

When an implementer or repair agent legitimately needs to edit a file outside its declared `paths` (such as registering a module export, updating an import, or adjusting a shared type):

1. **No upfront rejection**: `git.captureEdits` snapshots all deliverable changes (still rejecting `.git`, escaping symlinks, hard links, and build artifacts) and separates `changed` from `extra` paths outside the declared scope.
2. **Justification & post-audit review**: Extra paths are matched against `output.outOfScopeEdits` (`[{ path, reason }]`) and persisted in `out_of_scope_edits` (missing justifications are stored with `justification = null` rather than discarded). The auditor reviews every spillover and returns `spilloverReview` (`confirmed` / `rejected` + note); harmful spillovers become normal repair findings.
3. **3-way merge & conflict recovery**: `mergeWithSpilloverRecovery` runs `git.merge(base, delta, onto)`. Lockfile conflicts delegate to the language pack `reconcile` hook; text conflict markers on a spillover file trigger a targeted single-file `resolver.verify` conflict-resolution step instead of crashing the run.

## Serialized Unit Merge & Transitive Blast-Radius Re-Verification

After a unit passes **Phase B** (build/lint/test) and **Phase C** (semantic parity audit & cohesive repair), it enters `mainQueue` for a single clean merge onto the main integration head:

```mermaid
flowchart TD
  DoneC["Unit passes Phase B & Phase C"] --> MainQ["Enter mainQueue"]
  MainQ --> Merge["3-way merge unit branch onto latest main checkpoint + reconcile"]
  Merge --> Blast["Compute completedBlastRadius (touched completed units + their transitive completed dependents)"]
  Blast --> Loop{"Affected completed units?"}
  Loop -->|"Yes (topological order)"| Reverify["markUnitNeedsReverify -> runVerifyCycle (scope: unit) -> clear flag"]
  Reverify --> Loop
  Loop -->|"None remaining"| Overlap{"Concurrent changes touched unit root, unit files, or transitive upstream roots — OR blast-radius reverify mutated tree?"}
  Overlap -->|"Yes"| PostVerify["Run post-merge runVerifyCycle on current unit"]
  Overlap -->|"No (disjoint fast path)"| CP["Record unit:id checkpoint & mark unit done"]
  PostVerify --> CP
```

- **Eager blast-radius re-verification**: If Unit B's justified spillover modified a file inside completed Unit A, AAMF eagerly re-verifies Unit A **and** any already-completed transitive dependents of Unit A in topological order before releasing `mainQueue`. Regressions are repaired immediately while the diff is fresh rather than cascading downstream.
- **Upstream dependency drift protection**: If another concurrent unit modified one of Unit B's transitive upstream dependencies while Unit B was in flight (or if blast-radius re-verification mutated the merged tree), Unit B receives a post-merge `runVerifyCycle` check. Otherwise, completely disjoint merges promote immediately without redundant re-verification.

## On-Demand Mid-Migration Replanning

If an implementer or resolver in Stage 3 discovers that the structural decomposition itself must change, returning `status: "failed"` with `replanRequest: { reason }` raises `ReplanRequestedError`:

1. Active Stage 3 work in the current pass aborts cleanly.
2. `replanUnit` ([planning.ts](../src/migration/planning.ts)) enforces `maxReplansPerUnit` (default `2`) and `maxGlobalReplans` (default `10`), invokes `planner.replan` with the live target tree and unit states, validates `planPatch` without altering completed units, and activates a new plan revision.
3. If unit roots changed, `syncWorkspace` runs `implementer.scaffold` (`mode: "replan"`) protecting completed unit roots.
4. `resetUnitForReplan` resets only affected unfinished units, and `migrateUnits` immediately resumes continuous DAG execution on the updated plan.
