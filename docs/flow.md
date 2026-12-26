# AAMF Migration Flow

AAMF orchestrates large-scale language migrations as a deterministic six-stage pipeline backed by structural code analysis (**Lore / SCIP**), continuous DAG execution (**Cadre**), exclusive file-write locking (**`FileLockManager`**), cohesive parallel repair loops, immutable Git content storage, and a **14-table SQLite ledger**.

Reaching `final` never modifies your working branch; delivery is always an explicit `aamf export`.

## End-to-End Pipeline

```mermaid
flowchart LR
  Pre["Preflight"] --> S0["Stage 0: Source (init)"]
  S0 --> S1["Stage 1: Proposal (plan)"]
  S1 --> S2["Stage 2: Scaffold (skeleton)"]
  S2 --> S3["Stage 3: Units DAG (unit:id)"]
  S3 --> S4["Stage 4: Workspace Verify (oracle)"]
  S4 --> S5P["Stage 5: Workspace Parity (verified)"]
  S5P --> S5F["Stage 5: Finalization (final)"]
  S5F --> Exp["Explicit Export (Git ref)"]
```

Every named boundary (`init`, `plan`, `skeleton`, `unit:<id>`, `oracle`, `verified`, `final`) is a durable checkpoint that can be targeted with `--until <boundary>` and resumed cleanly with `aamf resume`.

## Stage Summary & Deep-Dive Guides

| Stage | Checkpoint | What Happens | Deep Dive |
| --- | --- | --- | --- |
| 0 · Source | `init` | Snapshot selected source & deliverable assets, build/reuse Lore SCIP index, capture optional oracle baseline, pin initial target Git tree. | [Planning & Decomposition](planning-and-decomposition.md) |
| 1 · Proposal | `plan` | Planner designs target architecture, Unit DAG, Task DAG, ownership (`fileMappings` / `symbolOwnership`), `retiredSources`, `seamBreaks`, contracts, and obligations. Runtime validates coverage, derives seam dependencies, and splits/coalesces tasks. | [Planning & Decomposition](planning-and-decomposition.md) |
| 2 · Scaffold | `skeleton` | Copy deliverable assets, author compiling workspace skeleton and manifests, run deterministic scaffold build gates, and activate the plan. | [Planning & Decomposition](planning-and-decomposition.md) |
| 3 · Units | `unit:<id>` | Continuous Unit DAG + Task DAG scheduling with exclusive file locks. Per task: edit-only code -> semantic audit -> bounded repair (default 3). Per unit: build/lint/test + repair -> semantic parity audit + cohesive parallel repair (default max 3) -> single merge with eager transitive blast-radius re-verification. | [Execution & Concurrency](execution-and-concurrency.md) |
| 4 · Workspace Verify | `oracle` | Full workspace and cold deterministic verification (build, full tests, lint, format, public boundaries, oracle) via unified `runVerifyCycle` with cohesive parallel repairs and non-regression fallback. | [Verification & Repair](verification-and-repair.md) |
| 5 · Workspace Parity | `verified` | Cross-unit seam, Stage 4 diff, workspace obligation, retired-source, and deferred-debt semantic parity via unified `runParityCycle`, followed by cold verification. | [Verification & Repair](verification-and-repair.md) |
| 5 · Finalization | `final` | Author E2E tests (pinning defect reproducers) and documentation, then pass final cold verification and parity checks. | [Verification & Repair](verification-and-repair.md) |
| State & Ops | `run.db` + Git | 14-table strict SQLite ledger, crash/pause recovery, generation transitions (`rewind`, `retry`, `adopt`), explicit compare-and-swap `export`, backup/restore, and live visualization. | [State & Recovery](state-and-recovery.md) |

## Core Design Principles

1. **Structural Decomposition Drives Scheduling**: Lore SCIP declarations, call/type seams, and line counts drive planning; both units and tasks execute continuously on the planned DAGs via Cadre (`PriorityWorkerPool`, critical-path tail priority) with no wave barriers.
2. **Exclusive Target File Locks**: Concurrent tasks and parallel repair clusters only run after acquiring exclusive prefix-overlap locks via `FileLockManager`; merges onto unit branches and the main head are serialized through `CommitQueue`.
3. **Justified Non-Blocking Spillover**: Implementers and repair agents are not blocked if a legitimate fix requires editing a file outside their declared scope. `git.captureEdits` captures all deliverable edits, persists structured `outOfScopeEdits` justifications (`{ path, reason }`), lets the post-audit confirm them (`spilloverReview`), 3-way merges them safely, and eagerly re-verifies any touched completed units and their transitive dependents.
4. **Separation of Authoring, Verification & Parity**:
   - **Per-task**: `implementer.task` is `edit`-only (no build/lint/test), followed immediately by read-only `auditor.task` semantic review and a bounded repair loop (`maxTaskAuditFailures`, default `3`).
   - **Per-unit**: Only after all tasks in a unit finish do deterministic build/lint/test gates run (`Phase B`), followed by unit semantic parity audit and cohesive partitioned repair across up to `maxParallelRepairs` (default `3`) `edit`-only `resolver.parity` agents (`Phase C`), backed by a single post-merge Phase B check.
5. **Informative Gates & Flexible Recovery**: Deterministic gates triage failures into `hard` vs `advisory`/deferred so minor warnings never halt progress. When a repair budget is exhausted, AAMF pauses cleanly by default (`escalationPolicy: "pause"`) preserving all completed work for `resume` or `retry` with guidance (or escalates open debt when `escalationPolicy: "escalate"`).

## Registered Agent Roles & Tool Grants

| Role | Job | Tools | Spillover Allowed | Purpose |
| --- | --- | --- | --- | --- |
| `planner` | `proposal` | `read` | No | Design initial Unit/Task DAG plan from Lore SCIP overview. |
| `planner` | `replan` | `read` | No | Return minimal `planPatch` for affected unfinished units on mid-migration replan. |
| `implementer` | `scaffold` | `shell` | Yes | Author compiling target skeleton, manifests, and lockfiles. |
| `implementer` | `task` | `edit` | Yes | Author task code and fix task audit findings (no build/lint/test). |
| `resolver` | `verify` | `shell` | Yes | Fix hard build, lint, test, oracle, or merge-conflict failures. |
| `resolver` | `parity` | `edit` | Yes | Fix a cohesive semantic parity finding cluster (post-merge Phase B verifies build/test). |
| `auditor` | `task` | `read` | No | Compare a single task's target diff against reference source and review `outOfScopeEdits`. |
| `auditor` | `parity` | `read` | No | Audit a complete unit or Stage 5 workspace scope for semantic parity and group findings via `repairGroup`. |
| `finalizer` | `test` | `shell` | No | Author executable E2E tests in planned finalization paths; pin defect reproducers. |
| `finalizer` | `docs` | `edit` | No | Author target documentation in planned documentation paths. |

See [verification.md](../verification.md) for deterministic gate commands, findings envelopes, source checks, and oracle protocols.
