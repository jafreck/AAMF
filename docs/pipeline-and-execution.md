# Pipeline, DAG Execution & Agents

AAMF runs migrations through a deterministic 4-phase pipeline orchestrated by Cadre DAG scheduling, exclusive file-path locks, and serialized merge queues. Model reasoning is strictly isolated to three registered agent roles (`planner`, `worker`, and `reviewer`).

## End-to-End Migration Lifecycle

Every session acquires `run.lock`, `session.lock`, and a target-repository lock, claims ownership in `run.db`, binds/reuses the Lore SCIP source snapshot, and advances through named checkpoints until the requested `--until` boundary is reached.

```mermaid
flowchart TD
  Start(["run / resume / retry"]) --> Lock["Acquire run.lock, session.lock & repo lock\nClaim session in run.db"]
  Lock --> Index{"Existing source\nfingerprint & lore.db?"}
  Index -- "Valid match" --> Reuse["reuseSource()\nVerify digests & structure"]
  Index -- "First run or miss" --> BuildIndex["indexSource()\nSnapshot files + Lore SCIP build"]
  Reuse --> Init
  BuildIndex --> Init

  Init["Stage 0: init\nCapture target HEAD or empty tree\nSync config guidance\nCheckpoint: init"] --> Stop0{"--until init?"}
  Stop0 -- Yes --> Done(["Finish session & write reports"])
  Stop0 -- No --> Plan

  Plan["Stage 1: plan\nplanner -> Plan JSON\nValidate DAG, roots, coverage\nSave to SQLite · Checkpoint: plan"] --> Stop1{"--until plan?"}
  Stop1 -- Yes --> Done
  Stop1 -- No --> Scaffold

  Scaffold["Stage 2: scaffold\nCopy deliverable assets\nworker -> compiling skeleton\nCheck & repair loop · Checkpoint: skeleton"] --> Stop2{"--until skeleton?"}
  Stop2 -- Yes --> Done
  Stop2 -- No --> Units

  Units["Stage 3: units\nCadre weighted DAG over units & tasks\nPer-unit branch -> check/repair -> review -> merge\nCheckpoint: unit:{id}"] --> Stop3{"--until unit:{id}?"}
  Stop3 -- Yes --> Done
  Stop3 -- No --> Finalize

  Finalize["Stage 4: finalize\nWorkspace build, test, lint, format, oracle\nOptional workspace review\nCheckpoint: final"] --> Done
```

## Source Indexing & Plan Validation

### Lore SCIP Indexing (`src/knowledge/index.ts`)
1. **File selection:** Walks `source.path` with `source.include`, `source.exclude`, and extensions from `source.languages` adapters (automatically excluding `stateDir`, `target.path`, and configured `source.assets`).
2. **Immutable snapshot:** Copies selected source files and assets into a read-only (`0400`/`0500`) snapshot directory under `<stateDir>/source-<uuid>/snapshot`, recording SHA-256 digests, line counts, and POSIX executable bits.
3. **SCIP build & promotion:** Runs Lore SCIP indexing (`migration-grade` validation profile) in a staging copy, verifies every file hash matches, builds a structured `SourceOverview` (file line counts, declarations, module graph, dependency cycles, cross-file seams, unresolved references), and promotes `lore.db` into `<stateDir>/lore.db`.
4. **Resume reuse & identity guard:** On subsequent sessions, `reuseSource()` validates `source_manifest` and `source_fingerprint` against current files and `lore.db` without re-running SCIP indexers. If source contents change after `init`, AAMF aborts with `Source identity changed`.
5. **MCP retrieval:** Every agent invocation receives a read-only Lore MCP server (`lore mcp --db <stateDir>/lore.db`) plus `$AAMF_SOURCE_PATH` pointing to the immutable source snapshot.

### Structural Plan Validation (`src/knowledge/plan.ts`)
Before saving a plan (or applying a `planPatch` during replan), AAMF enforces deterministic invariants:
- **Unique IDs:** All unit IDs and task IDs are globally unique.
- **Acyclic DAGs:** Both the unit graph (`unit.dependsOn`) and each unit's task graph (`task.dependsOn`) must be valid acyclic DAGs (`planDag`).
- **Disjoint unit roots:** No two units may have overlapping `root` paths.
- **Task path confinement & concurrency safety:** Every `task.paths` entry must stay inside its `unit.root`, must not target adapter-ignored build artifacts or deliverable asset paths, and any two tasks with overlapping target paths must be ordered by `dependsOn`.
- **Complete source accounting:** Every indexed source file must appear in at least one `task.sources` or in `skippedSources` (with a non-empty reason), never both; configured `entryPoints` cannot be skipped; optional `task.ranges` must reference assigned sources within actual line counts.

On validation failure, `SemanticCorrection` is fed back to `planner` up to `1 + budgets.maxRepairAttempts` attempts.

## Concurrent Unit & Task Execution

Unit and task graphs are scheduled directly by Cadre (`planDag` + `FlowRunner` + shared `PriorityWorkerPool` bounded by `agents.concurrency`). Priority is set to `-criticalPathTail` (weighted by `task.estimatedLines ?? 1`) so the longest remaining dependency chains run first.

```mermaid
flowchart TD
  UnitDAG["Unit DAG (Cadre FlowRunner)\nPriority = -unit.criticalPathTail"] --> UnitStart

  subgraph UnitExec["Per-Unit Lifecycle (runUnit)"]
    direction TB
    UnitStart["Fork unit branch from head\nrefs/aamf/{runId}/units/{unitId}"] --> TaskDAG["Task DAG (Cadre FlowRunner)\nPriority = -(unitTail - unitWeight + taskTail)"]
    TaskDAG --> Lock["FileLockManager.acquire(task.paths)"]
    Lock --> Work["worker: task\n(checkout branch tip in PrivateWorktreePool)"]
    Work --> TaskReview{"checks.review\n== 'task'?"}
    TaskReview -- Yes --> TRev["reviewer -> worker fix loop"]
    TaskReview -- No --> BCommit
    TRev --> BCommit["Per-unit CommitQueue\n3-way merge onto unit branch\n(conflict -> lockfile reconcile or worker conflict)"]
    BCommit --> Unlock["FileLockManager.release(task.paths)"]
    Unlock --> AllDone{"All unit tasks\ndone?"}
    AllDone -- No --> TaskDAG
    AllDone -- Yes --> UnitCheck["Unit Check & Repair Loop\n(format/reconcile -> deps -> build -> test -> lint)"]
    UnitCheck --> UnitRev{"checks.review\n== 'unit'?"}
    UnitRev -- Yes --> URev["reviewer -> worker fix -> recheck"]
    UnitRev -- No --> MainQ
    URev --> MainQ
  end

  subgraph Merge["Serialized Head Merge (mainQueue)"]
    direction TB
    MainQ["Acquire mainQueue"] --> HeadMerge["3-way merge unit branch onto head\n(conflict -> reconcile or worker conflict)"]
    HeadMerge --> Reconcile["Lockfile reconcile if changed"]
    Reconcile --> Overlap{"Concurrent head changes\noverlap unit/upstream?"}
    Overlap -- Yes --> PostCheck["Post-merge unit Check & Repair on head"]
    Overlap -- No --> Publish
    PostCheck --> Publish["Advance refs/aamf/{runId}/head\nRecord checkpoint unit:{id}\nMark unit done"]
  end
```

### Re-Verification After Selective Undo
If a previous `aamf undo` resolved a textual replay conflict on a preserved unit, that unit is flagged `needs_reverify = 1`. On the next `resume`, `runUnit` skips re-running tasks and executes a head-level unit check-and-repair under `mainQueue`, updating `checkpoints/unit/<id>` and clearing `needs_reverify`.

## Dynamic Replanning

Replanning can be triggered either autonomously by an agent returning `{ status: "failed", replanReason: "..." }` or manually via `aamf replan <unitId>`.

```mermaid
sequenceDiagram
  participant Runner as migrateUnits
  participant Agent as worker (unit/task)
  participant Planner as planner (job: replan)
  participant Store as SQLite & Git

  Agent-->>Runner: ReplanRequestedError(unitId, reason)
  Runner->>Runner: Abort current unit pass (in-flight units pause cleanly)
  Runner->>Store: Check replan count < budgets.maxReplans
  Runner->>Planner: Dispatch replan with currentPlan, unitStates, targetFiles, recentAttempts, guidance
  Planner-->>Runner: planPatch (units, removeUnits, architecture, skippedSources)
  Runner->>Runner: applyPlanPatch() + verify done units unchanged
  Runner->>Store: applyPlanUpdate() preserving done & unchanged units
  Runner->>Store: Delete branch refs for replaced units & record replan event
  Runner->>Runner: Restart unit DAG loop on updated plan
```

Completed (`done`) units can never be modified or removed by a replan—undo them first if they must change.

## 3-Role Agent Architecture & Prompt Assembly

All LLM reasoning flows through three roles (`src/agents/roles.ts`) with strict sandbox tool grants:

| Role | Grants (`read` / `write` / `shell`) | Jobs | Expected Output |
|---|---|---|---|
| `planner` | `read` only | `plan`, `replan` | `plan` (initial) or `planPatch` (replan) |
| `worker` | `read`, `write`, `shell` | `scaffold`, `task`, `repair`, `conflict`, `finalize` | `status`, `summary`, optional `replanReason` |
| `reviewer` | `read` only | `review` | `status`, `summary`, `findings[]` (`severity`, `paths`, `message`) |

### Single Prompt Pipeline (`src/agents/prompt.ts` & `src/agents/index.ts`)
- **Unified prompt assembly:** `buildPrompt()` generates deterministic system instructions, canonical JSON project/unit/task sections, active scoped guidance, output JSON schema (`z.toJSONSchema`), and a SHA-256 `promptHash`.
- **64 KiB attachment spillover:** Large payloads (`architecture`, `details`, `sourceContext`, `targetDiff`, `diagnostics`) exceeding 64 KiB are written read-only (`0400`) to a temporary directory exposed as `$AAMF_INPUT_PATH` and referenced inline.
- **Model routing & escalation:** `resolveModelRoute()` merges `agents.models.default` -> role override (`planner`/`worker`/`reviewer`) -> `agents.models.escalate` whenever `assignment.attempt >= escalate.onAttempt`.
- **Retries & budgets:** Cadre's `RetryExecutor` and `RateLimitGate` handle `transportRetries` (rate limits and transient CLI transport errors) and `schemaRetries` (re-prompting with the Zod validation error on `ResponseCorrection`). `budgets.tokenBudget` is checked before every dispatch, throwing `TokenBudgetExceededError` once reached.
- **Runtimes:** Supports `copilot`, `claude-code`, `deepseek`, `antigravity` (each confined via `SandboxService` with write access limited to the leased worktree and per-invocation caches), plus `replay` (loads `<replayDir>/<promptHash>.json` fixtures for deterministic offline testing).
