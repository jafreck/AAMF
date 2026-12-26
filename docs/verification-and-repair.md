# Verification, Cohesive Repair & Finalization

AAMF uses **two unified, reusable cycles** in [repair.ts](../src/migration/repair.ts) across Unit Phase B/C, Stage 4 (`oracle`), and Stage 5 (`verified` & `final`):

1. **`runVerifyCycle`**: Deterministic build/lint/test/oracle verification + cohesive parallel repair (`resolver.verify`, `shell` + `edit`).
2. **`runParityCycle`**: Semantic parity audit (`auditor.parity`, read-only) + cohesive parallel repair (`resolver.parity`, `edit`-only) + single post-merge `runVerifyCycle`.

## Cohesive Finding Partitioner (`partitionFindings`)

Both cycles partition findings into at most `maxParallelRepairs` (configurable, default `3`) file-disjoint clusters so parallel repair agents fix cohesive defect sets without stepping on one another's files:

```mermaid
flowchart LR
  In["Actionable Findings"] --> RG["1. Group findings sharing the same repairGroup"]
  RG --> UF["2. Union-find merge any clusters with overlapping paths (pathsOverlap)"]
  UF --> Cap{"clusters.length > maxParallelRepairs (default 3)?"}
  Cap -->|"Yes"| Pack["3. Greedily merge best pair: shared parent dir -> shared obligation -> fewest combined findings"]
  Pack --> Cap
  Cap -->|"No"| Out["<= maxParallelRepairs cohesive, file-disjoint RepairClusters"]
```

Every cluster acquires exclusive locks on its `paths` via `FileLockManager` before dispatching.

## Unified Deterministic Verification Cycle (`runVerifyCycle`)

Used in **Unit Phase B**, **merge blast-radius re-verification**, **Stage 4 (`oracle:workspace`, `oracle:cold`)**, and **Stage 5 (`verified:cold`, `final:cold`)**:

```mermaid
flowchart TD
  Start["Subject revision"] --> Fmt["formatAndReconcile (skips protectedPaths during format)"]
  Fmt --> Gates["Run deterministic gates in Cadre sandbox (s.verify)"]
  Gates --> Triage["classifyGates: split failures into hard vs advisory"]
  Triage --> Record["Record gate_runs + deferred advisory findings"]
  Record --> Hard{"Any hard failures?"}
  Hard -->|"No"| Pass["Mark open findings repaired -> Return passed"]
  Hard -->|"Yes & round < maxRounds"| Part["partitionFindings(hardFindings, maxParallelRepairs)"]
  Part --> Fix["Parallel resolver.verify (shell + edit) under FileLockManager"]
  Fix --> Merge["3-way merge repair branches (mergeWithSpilloverRecovery)"]
  Merge --> Multi{"Multiple branches & prior passing gates?"}
  Multi -->|"Yes"| RegCheck{"Combined gates regressed a passing gate?"}
  RegCheck -->|"No"| Prefetch["Reuse verified gates & continue"]
  RegCheck -->|"Yes"| Fallback["Evaluate branches individually; keep only non-regressing branches"]
  Fallback --> Fmt
  Prefetch --> Gates
  Multi -->|"No"| Fmt
  Hard -->|"Round budget exhausted"| Policy{"escalationPolicy"}
  Policy -->|"pause (default)"| Pause["pauseStep + mark unit paused -> VerificationBudgetPausedError"]
  Policy -->|"escalate"| Escalate["Mark step escalated -> return openFindings"]
```

- **Informative gate triage**: `classifyGates` separates `hard` failures (compile errors, failing tests, prohibited dependencies, critical/major findings) from `advisory` failures (non-blocking `minor`/`info` or stage-deferred warnings). Advisory findings are persisted with `status = 'deferred'` so deterministic gates identify issues without blocking progress prematurely.
- **Fallback routing**: When a hard gate fails without emitting a structured `AAMF_GATE_FINDINGS_V1` envelope, `classifyGates` routes a fallback finding scoped to the unit root (or `.` at workspace scope) so repair still proceeds.
- **Protected-path enforcement**: During Stage 5 finalization, any repair branch that modifies a pinned E2E reproducer is rejected without touching the branch tree, and `formatAndReconcile` skips protected paths during formatting.

## Unified Semantic Parity Cycle (`runParityCycle`)

Used in **Unit Phase C** (after Phase B is green), **Stage 5 Workspace Parity (`verified`)**, and **Stage 5 Final Parity (`final`)**:

```mermaid
flowchart TD
  Start["Verified subject revision"] --> Shard["buildParityShards (split only when > 128 files or > 60 KiB)"]
  Shard --> Audit["Parallel read-only auditor.parity (verify read-only via git.snapshot)"]
  Audit --> Review["Apply spilloverReview + record deferred findings"]
  Review --> Act{"Actionable findings (non-info, non-deferred)?"}
  Act -->|"None"| Done["Confirm repaired findings -> Return passed"]
  Act -->|"Yes & round < maxRounds"| Part["partitionFindings(actionable, maxParallelRepairs=3)"]
  Part --> Fix["Parallel resolver.parity (edit-only, NO shell) under FileLockManager"]
  Fix --> Merge["3-way merge repair branches"]
  Merge --> Recheck["Single post-merge runVerifyCycle (build/lint/test; fixes regressions via resolver.verify)"]
  Recheck --> Shard
  Act -->|"Round budget exhausted"| Policy{"escalationPolicy"}
  Policy -->|"pause (default)"| Pause["Mark unit paused -> ParityBudgetPausedError"]
  Policy -->|"escalate"| Escalate["Return openFindings"]
```

- **Why `resolver.parity` is `edit`-only**: Up to 3 parity repair agents edit disjoint cohesive finding clusters in parallel without triggering 3x redundant parallel compilations across worktrees. Immediately after 3-way merging their branches, a single post-merge `runVerifyCycle` verifies compilation, lint, and tests on the combined tree (handing any compile/test regression to `resolver.verify` with `shell` access).
- **Unit Phase C inputs**: Includes all files under the unit root, task paths, pending `out_of_scope_edits`, and any carried-forward open findings so unit parity sees the full unit state.

## Stage 4 — Workspace Verification (`oracle`)

```mermaid
flowchart LR
  S3["Merged Stage 3 head"] --> WS["runVerifyCycle (scope: workspace, maxWorkspaceVerifyRounds=5)"]
  WS --> Cold["runVerifyCycle (scope: cold, fresh cache-free environment + oracle)"]
  Cold --> CP["Record oracle checkpoint"]
```

Stage 4 runs the full workspace build, full test suite, workspace lint, format check, public boundary checks, and configured oracle comparisons (`oracle-verify`, optional `oracle-differential`), then repeats them in a cold environment without cache seeds.

## Stage 5 — Workspace Parity (`verified`) & Finalization (`final`)

### Scoped Workspace Parity (`verified`)

Because every task was semantically audited and every unit already passed full Unit Phase C parity, `selectStage5ParityScope` ([workspace.ts](../src/migration/workspace.ts)) focuses Stage 5 parity on:

- Files outside unit roots (workspace manifests, top-level entry points, shared configs)
- Unit files modified between their `unit:<id>` checkpoint and `oracle` (i.e., Stage 4 edits)
- Files and obligations referenced by open or deferred findings
- Workspace-scoped obligations not owned by individual unit tasks
- Mapped targets of `retiredSources`

After `runParityCycle` (`maxWorkspaceParityRounds`, default `3`) passes, Stage 5 runs a cold verification pass (`verified:cold`) and records `verified`.

### Finalization (`final`)

```mermaid
flowchart TD
  Ver["verified checkpoint"] --> E2E["finalizer.test (shell, scoped to plan.finalization.tests)"]
  E2E --> E2ERes{"Defects reproduced?"}
  E2ERes -->|"Yes (findings with test identities)"| Pin["Pin reproducer test paths + requiredTests"]
  Pin --> Rep["runVerifyCycle (repairs production code while protecting pinned tests)"]
  Rep --> Docs["finalizer.docs (edit, scoped to plan.finalization.documentation)"]
  E2ERes -->|"Pass"| Docs
  Docs --> Missing["Verify all planned test & doc files exist"]
  Missing --> Cold["runVerifyCycle (scope: cold, requiredTests + protectedPaths)"]
  Cold --> Assert1["assertPinnedReproducers unchanged"]
  Assert1 --> FinalParity["runParityCycle (tests + docs + Stage 5 diffs, verifyScope: cold)"]
  FinalParity --> Assert2["assertPinnedReproducers unchanged"]
  Assert2 --> CP["Record final checkpoint"]
```

If finalization fails, `verified` remains the active checkpoint until retried or resumed.
