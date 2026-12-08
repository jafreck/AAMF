<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="docs/configuration.md#coverage"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2090%2F76%2F90%2F89-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

AAMF is a TypeScript runtime that orchestrates purpose-built AI agents to migrate large legacy codebases between languages and frameworks. It deterministically indexes the source repository, computes a dependency-ordered task DAG sized for single-agent context windows, and executes migration, verification, and convergence inside transactional, resumable checkpoints.

## Projects Ported Using AAMF

| Project | Source | Target | Model(s) | Migration Cost (Tokens) | Highlights | Repository |
|---------|--------|--------|----------|-------------------------|------------|------------|
| [zstd](https://github.com/facebook/zstd) 1.5.7 compression library & CLI | C (114 files) | Pure safe Rust (5 crates, 91 `.rs` files, 75.5k LOC) | `gpt-6.2-sol`, `gpt-6.2-astra` | **594.3M total** (`53.8M` uncached in · `533.7M` cached in · `6.8M` out; `~$323` est. public API cost) | **Zero `unsafe` code**, bit-for-bit identical compressed output (`-1`..`-19`, `-T4`, `--long`, `--train`/`-D`), 734 tests across 11 agent roles (947 invocations) · [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| lz4 compression library | C | Rust | `claude-sonnet-4.6` | `-` | Bit-for-bit identical compressed output across block, HC, and frame modes | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

<details>
<summary><strong>zstdr token breakdown by model (all 947 invocations, including retries/rollbacks)</strong></summary>

| Model | Invocations | Uncached Input | Cached Input | Output | Total Tokens |
|-------|------------:|---------------:|-------------:|-------:|-------------:|
| `gpt-6.2-sol` | 874 | 48,846,653 | 487,571,387 | 5,661,286 | 542,079,326 |
| `gpt-6.2-astra` | 73 | 4,992,599 | 46,139,721 | 1,110,580 | 52,242,900 |
| **Total** | **947** | **53,839,252** | **533,711,108** | **6,771,866** | **594,322,226** |

*Estimated total cost assuming public API pricing ($2.00 / 1M uncached input, $0.20 / 1M cached input, $16.00 / 1M output): **~$323** (`~$286` `gpt-6.2-sol` + `~$37` `gpt-6.2-astra`). Accepted-checkpoint total excluding rolled-back attempts: 586,367,665 tokens.*

</details>

---

## How It Works

AAMF models codebase migration as a deterministic **9-phase** pipeline (Phases 0–8) defined with the [`@cadre-dev/framework`](https://github.com/jafreck/CADRE) flow DSL. Each phase runs either deterministic runtime machinery or purpose-built agent scenarios compiled from AAMF's bundled Markdown templates.

Before any code-writing agent runs, AAMF uses [`@jafreck/lore`](https://github.com/jafreck/lore) to build a SCIP structural knowledge base of the source repository, construct the symbol call/type graph, and derive a dependency-ordered task graph. Cadre then drives progressive migration, verification, convergence loops, and durable checkpointing so migrations remain buildable and resumable across interruptions.

```mermaid
flowchart LR
  classDef phase fill:#E8F1FF,stroke:#2C5BFF,stroke-width:2px,color:#0F172A;
  classDef optional fill:#F5F3FF,stroke:#7C3AED,stroke-width:2px,color:#4C1D95;
  classDef task fill:#E8FFF4,stroke:#059669,stroke-width:1.5px,color:#064E3B;
  classDef gate fill:#FFF4D6,stroke:#D97706,stroke-width:2px,color:#7C2D12;
  classDef done fill:#EEFCE7,stroke:#65A30D,stroke-width:2px,color:#365314;

  phase0["Phase 0<br/>Lore SCIP indexing"]:::phase --> phase1["Phase 1<br/>Task graph + optional oracle capture"]:::phase
  phase1 --> phase2["Phase 2<br/>Knowledge base"]:::phase
  phase2 --> phase3["Phase 3<br/>Strategy, re-project & scaffold"]:::phase
  phase3 --> p4entry

  subgraph phase4Cluster["Phase 4 — Iterative Migration (sync-epoch)"]
    direction TB
    p4entry["DAG-ordered tasks<br/>grouped into epochs"]:::phase

    subgraph epoch0["Epoch 0 (parallel non-overlapping batches)"]
      direction LR
      t0["task-0<br/>Core types"]:::task
      t1["task-1<br/>Tokenizer"]:::task
      t2["task-2<br/>AST reader"]:::task
    end

    g0{"Quiescent barrier<br/>format · build · lint · test · accept"}:::gate

    subgraph epoch1["Epoch 1 (parallel non-overlapping batches)"]
      direction LR
      t3["task-3<br/>Parser API"]:::task
      t4["task-4<br/>Schema mapper"]:::task
      t5["task-5<br/>Planner"]:::task
    end

    g1{"Quiescent barrier<br/>format · build · lint · test · accept"}:::gate

    p4done["Accepted tree + target KB updated"]:::done

    p4entry --> t0
    p4entry --> t1
    p4entry --> t2

    t0 -.-> t3
    t1 -.-> t3
    t1 -.-> t4
    t2 -.-> t5

    t0 --> g0
    t1 --> g0
    t2 --> g0
    g0 --> t3
    g0 --> t4
    g0 --> t5
    t3 --> g1
    t4 --> g1
    t5 --> g1
    g1 --> p4done
  end

  p4done --> phase5["Phase 5<br/>Final parity + optional oracle verify"]:::phase
  phase5 --> phase6["Phase 6<br/>E2E suites & documentation"]:::phase
  phase6 --> phase7["Phase 7<br/>Idiomatic refactor (optional)"]:::optional
  phase7 --> phase8["Phase 8<br/>Completion & reports"]:::phase
```

### Cadre-Orchestrated Runtime

AAMF delegates flow orchestration and process primitives to `@cadre-dev/framework`:

- **Declarative pipeline:** `createMigrationFlow()` expresses phase ordering (`step`), budget and convergence checks (`gate`), optional paths (`conditional`), convergence cycles (`loop`), and dynamic Phase 4–7 fan-out (`subflow`, `parallel`).
- **Native execution state:** `MigrationRuntime` wires `CheckpointManager` into Cadre via `AamfFlowCheckpointAdapter` and `SubflowCheckpointAdapter`. Native Cadre snapshots (`__flowCheckpoint` and `subflowCheckpoints`) are the sole execution-state authority for resume.
- **Backend & pricing infrastructure:** Cadre owns CLI subprocess lifecycle, cancellation propagation, rate-limit gating, JSONL/JSON envelope parsing, fenced `aamf-json` extraction, and pricing math. AAMF owns scenario prompts, capability policies, model pricing definitions, and migration retry/recovery policy.

### From Lore Graph to Executable Tasks

Migration units are derived deterministically from Lore's indexed symbol graph before any code-writing agent runs:

1. **Structural indexing (Phase 0):** `@jafreck/lore` builds a SCIP-only SQLite index (`kb.db`) containing files, symbols, resolved call edges, and type-reference edges. LSP is explicitly disabled.
2. **Clustering & SCC handling (Phase 1):** AAMF uses Lore's symbol graph to identify strongly connected components (mutually dependent symbols). For a large multi-file component, it first tries stubbing a few hub symbols to break cycles. If that does not split the component sufficiently, it falls back to `[stubs]` tasks followed by sequential implementation chunks.
3. **Compilation-unit projection (Phase 3):** After `migration-planner` defines `compilation-units.json`, AAMF projects target paths, scaffolds the units, and optionally compiles their interfaces. The post-contract pass can combine a task with its direct dependency in the same unit, subject to size, ownership, and cycle checks. It does not merge stub tasks into implementation tasks.
4. **Incremental target KB (Phases 4–7):** As tasks and epochs are accepted, `TargetIndexer` incrementally indexes `target.outputPath` into `kb-target.db`, served alongside `kb.db` so downstream agents inspect already-migrated target symbols directly.

### Phase 4 execution modes and Git transactions

**New Git-enabled ready-DAG runs use one repository: the target's.** Workers start in detached linked worktrees. Saving a worker's output makes generation resumable; it does not release a dependent. After ownership and parity checks, integration advances a private Git ref and releases dependents. After the whole epoch passes its gates, one commit advances the local `migration/<project>-<run-id>` branch. The operator's checkout and index are not scratch space, and AAMF never pushes. `aamf status` reports the branch and the open integration tip. See [running and backing up a Git-native migration](docs/configuration.md#git-native-ready-dag-runs).

Other execution modes and already-started shadow-Git runs keep their existing storage and publication model. Resume does not convert an ongoing migration.

Phase 4 supports two scheduler policies via `pipeline.migration.mode`:

- **`sync-epoch` (default):** Groups consecutive topological levels into epochs (`pipeline.migration.epochs.levelsPerSync`), optionally expanding boundaries to keep compilation units intact (`preferCompilationUnitClosure`). Inside each epoch:
  1. Pin the verified baseline.
  2. Run non-overlapping task batches in parallel (up to `execution.maxParallelAgents`). With `epochs.scheduler: "ready-dag"`, workers prepare and validate private snapshots concurrently. One writer promotes each checked candidate and records its receipt before releasing dependents; if another worker advanced the epoch, the candidate is rechecked on the new base.
  3. At the exclusive quiescent barrier, run minor parity repasses, formatting, build/lint, and tests (every `testEveryNEpochs` epochs and on the final epoch).
  4. On validation failure, run bounded recovery iterations up to `pipeline.migration.epochs.maxConvergenceIterations` (`0` = unlimited).
  5. Durably accept the validated tree, update `kb-target.db`, optionally publish a Git commit of only the accepted change set, and checkpoint completion.
  - Set `levelsPerSync: 1`, `testEveryNEpochs: 1`, and `preferCompilationUnitClosure: false` for strict single-level barrier validation.
  - Ready-DAG keeps earlier epochs accepted. An edit to a historical implementation, facade, or known input rechecks the affected contracts, not every earlier task. See [ready-DAG validation and recovery](docs/configuration.md#change-scheduling-for-an-existing-phase-4-run) for handling unknown inputs.
- **`per-task`:** Runs one serial transaction and validation boundary per task (format → build → lint → parity → unit tests → target re-index → accept/commit) in topological order. Useful for fine-grained debugging.

---

## Pipeline Phases

| Phase | Name | Agents | Optional | Critical |
|-------|------|--------|----------|----------|
| 0 | **KB Indexing** | *(runtime — Lore)* | No | Yes |
| 1 | **Task Graph Construction** | *(runtime — Lore)* | No | Yes |
| 2 | **Knowledge Base Construction** | `knowledge-builder` | No | Yes |
| 3 | **Migration Strategy** | `migration-planner`, `adjudicator`, `interface-contract-designer` | No | Yes |
| 4 | **Iterative Migration** | `code-migrator`, `parity-verifier`, `test-writer`, `parity-failure-resolver` | No | Yes |
| 5 | **Final Parity Verification** | `final-parity-checker`, `code-migrator`, `parity-failure-resolver` | No | Yes |
| 6 | **E2E Testing & Documentation** | `e2e-test-crafter`, `test-writer`, `documentation-writer` | No | Yes |
| 7 | **Idiomatic Refactor** | `idiomatic-reviewer`, `idiomatic-planner`, `idiomatic-refactorer` | Yes | Yes |
| 8 | **Completion** | *(runtime summary)* | No | Yes |

Execution order is 0→1→2→3→4→5→6→7→8. Phase 7 requires `pipeline.idiomaticRefactor.enabled`. All active phases are critical — failure in any phase halts the flow.

### Execution Details by Phase

- **Phase 0 — KB Indexing:** Derives a host-owned SCIP scope from `source.languages`, `source.includePatterns`, and `source.excludePatterns`; builds a migration-grade structural index with explicit execution grants (`kb.execution`); validates required facts and v3 content/config/toolchain identity before reuse (rebuilding in a candidate database to preserve the last valid KB); optionally initializes embeddings; and starts an in-process `LoreHttpServer` (`aamf-kb`) for the duration of the run.
- **Phase 1 — Task Graph Construction:** Builds `dependency-summary.json`, `tasks-merged.json`, `sccs.json`, and initial `compilation-units.json` from `kb.db`. When `oracle.captureCommand` is configured, executes it in `source.path` to capture golden reference fixtures.
- **Phase 2 — Knowledge Base Construction:** Invokes `knowledge-builder` to author concise, decision-oriented documentation under `knowledge-base/`. Small or single-component repositories (≤12 files and ≤2,000 lines, or 1 connected component) run in a single invocation; larger multi-component codebases run balanced parallel chunk workers followed by a synthesis pass.
- **Phase 3 — Migration Strategy:** Runs five native steps:
  1. `phase-3-strategy`: `migration-planner` reads `dependency-summary.json` and `knowledge-base/index.md` and writes `strategy.md`, `compilation-units.json`, and optionally `competing-strategies.md`.
  2. `phase-3-adjudication` *(conditional)*: When `competing-strategies.md` exists, the read-only `adjudicator` returns a structured `decision` in `aamf-json`, and AAMF persists `artifacts/adjudication/adjudication-result.md`.
  3. `phase-3-reproject`: Re-projects the Lore task graph with compilation-unit assignments and target paths.
  4. `phase-3-scaffold`: Generates target directories and build manifests via the declarative Language Pack registry (built-in Rust, C#, Go, TypeScript/JavaScript, Python, generic directories, or a config-defined `languages.<id>.scaffoldCommand`) inside a bounded shadow-Git transaction and runs optional build verification.
  5. `phase-3-contracts` *(conditional)*: When `pipeline.interfaceContracts.enabled` is `true`, sibling units with disjoint target directories can run `interface-contract-designer` in parallel, up to `execution.maxParallelAgents`. Each group shares one shadow-Git transaction. Build verification runs after all writers finish, before contracts are persisted and indexed for downstream units. These Phase 3.5 groups are separate from Phase 4 migration epochs.
- **Phase 4 — Iterative Migration:** Executes the task graph in `sync-epoch` or `per-task` mode with deterministic checks (`formatCommand`, `buildCommand`/`unitBuildCommand`, `lintCommand`, `testCommand`/`unitTestCommand`), `parity-verifier` checks (skipped on `[stubs]` tasks), `test-writer` unit tests, `parity-failure-resolver` escalation on exhausted retries, and optional difficulty-based model routing (`normal`, `heavy`, `critical` tiers capped by `maxEscalatedTasks` and `maxEscalationCostUsd`).
- **Phase 5 — Final Parity Verification:** Loops up to 3 iterations (`requireConvergence: true`) running `final-parity-checker` (whole-repo or parallel per compilation unit) followed by bounded `code-migrator` fix batches until zero fixes remain. When `oracle.verifyCommand` or `oracle.differentialCommand` is configured, executes the oracle checks after parity convergence with `parity-failure-resolver` recovery on mismatch.
- **Phase 6 — E2E Testing & Documentation:** Runs sequentially: `e2e-test-crafter` emits a validated suite plan (`e2e-test-plan.json`), AAMF executes non-overlapping `test-writer` suite batches bounded by `execution.maxE2eSuiteConcurrency`, and `documentation-writer` produces target repository guides and inline docs.
- **Phase 7 — Idiomatic Refactor *(optional)*:** Runs up to `idiomaticRefactor.maxIterations` cycles (`0` = unlimited): chunked read-only `idiomatic-reviewer` per compilation unit → `idiomatic-planner` dependency-ordered refactoring DAG → bounded `idiomatic-refactorer` batches with verification and commits.
- **Phase 8 — Completion:** Writes the final progress summary and generates the observability report.

---

## Agent Architecture

### Scenario Catalog

AAMF defines 14 self-contained scenarios in `AGENT_REGISTRY` (`src/agents/scenarios/*.ts`), each paired with a bundled template in `agents/templates/` compiled into the immutable `ScenarioPromptCatalog`:

| Scenario | Phase(s) | Mode | Purpose |
|----------|----------|------|---------|
| `knowledge-builder` | 2 | Write | Documents modules, architecture, patterns, data models, and integrations |
| `migration-planner` | 3 | Write | Produces `strategy.md`, `compilation-units.json`, and optional `competing-strategies.md` |
| `adjudicator` | 3 | Read-only | Evaluates competing strategies and returns a structured `decision` |
| `interface-contract-designer` | 3 | Write + Exec | Compiles per-unit public target API contracts (types, errors, traits/interfaces, module paths) before Phase 4 fan-out |
| `code-migrator` | 4, 5 | Write + Exec | Translates source tasks and applies Phase 5 parity fixes |
| `parity-verifier` | 4 | Read-only + Exec | Evaluates behavioral equivalence and reports structured parity issues |
| `test-writer` | 4, 6 | Write + Exec | Writes unit tests (Phase 4) and planned E2E suites (Phase 6) |
| `parity-failure-resolver` | 4, 5 | Write + Exec | Diagnoses exhausted task/epoch/oracle failures and applies targeted fixes |
| `final-parity-checker` | 5 | Read-only + Exec | Audits the full migrated codebase (or per compilation unit) for remaining gaps |
| `e2e-test-crafter` | 6 | Read-only | Plans end-to-end test suites for runtime-owned `test-writer` fan-out |
| `documentation-writer` | 6 | Write | Authors architecture/API/developer guides and inline target documentation |
| `idiomatic-reviewer` | 7 | Read-only | Reviews migrated code for non-idiomatic target-language patterns |
| `idiomatic-planner` | 7 | Read-only | Builds a dependency-ordered refactoring task graph from review findings |
| `idiomatic-refactorer` | 7 | Write | Applies multi-file idiomatic refactoring tasks |

### Agent Runtime Support

Selected via `agent.runtime`:

| Runtime | Stable scenario instructions | Dynamic invocation request | MCP Config Flags |
|---------|------------------------------|----------------------------|------------------|
| **Copilot** (default) | Combined into `-p` | Appended in `-p` | `--additional-mcp-config` |
| **Claude Code** | `--append-system-prompt` | `-p` | `--mcp-config` + `--strict-mcp-config` |

AAMF compiles and validates every active scenario once into memory with SHA-256 metadata — parameterized by the active `policy` (`style`, `ffi`, `apiCompatibility`, `waivers`) and resolved target Language Pack hints — and injects instructions directly at launch time; no CLI custom-agent files are generated or installed. Backend-neutral capabilities (`read`, `search`, `write`, `execute`, `source-kb`, `target-kb`) are translated into CLI tool restrictions, delegation denials, and MCP server authorizations per invocation.

### Invocation Lifecycle & Structured Output

1. **Context assembly:** `ContextBuilder` validates and writes a minimal JSON context file containing file paths (never raw file contents), project `guidance`, phase/work-item metadata, and scoped payload.
2. **Launch & streaming:** `AgentLauncher` spawns the selected CLI in a clean environment (with VS Code env vars stripped and login/`extraPath` resolved), attaches authorized Lore MCP servers (`aamf-kb` and/or `aamf-kb-target`), streams output to `.live.log`, and enforces per-phase timeouts and global rate-limit backoff.
3. **Structured `aamf-json` validation:** Every scenario response must end with a fenced `aamf-json` block matching the scenario's canonical Zod schema (automatically appended to its compiled prompt). Missing, malformed, or schema-invalid output fails the invocation.
4. **Metrics & tracking:** Token usage (including cached input and cache-write tokens), premium requests, timing, and prompt hashes are persisted to `metrics/invocations.jsonl`.

### Knowledge Base Access via MCP

AAMF runs up to two in-process `LoreHttpServer` instances on random local ports:

- **`aamf-kb`** (source codebase, `kb.db`): Available from Phase 0 onward for symbol lookup, call/type graphs, architecture summaries, snippets, complexity metrics, and optional vector search.
- **`aamf-kb-target`** (migrated target codebase, `kb-target.db`): Updated incrementally as Phase 4–7 changes are accepted so agents inspect how prior dependencies were ported.

Both servers shut down cleanly in a `finally` block when the run finishes or aborts.

---

## Resilience, Budget & Observability

### Checkpointing, Crash Recovery & Locking

- **Native Cadre snapshots:** Execution state is persisted to `state/checkpoint.json` (with `state/checkpoint.backup.json` fallback) after phase, epoch, and task boundaries. Resume with `npx aamf migrate -c migration.config.json --resume`. Selective `--from-phase N` resets are available for legacy runs, not Git-bound runs.
- **Opt-in `ready-dag` intra-epoch scheduler:** Set `pipeline.migration.epochs.scheduler: "ready-dag"` in `sync-epoch` mode to execute tasks via Cadre `concurrentNodes: true` as soon as their in-epoch predecessors integrate (using isolated task workspaces and deterministic single-writer integration) without crossing epoch or compilation-unit gates.
- **Two resume points:** `--resume` / `--resume=integrated` (default) retains proven integrated tasks and, on native runs, matching saved generations. `--resume=epoch` abandons only the open epoch, not the verified branch. Already accepted final transactions finish publication and checkpointing before either choice.
- **Legacy shadow-Git recovery and publication:** The following index and working-tree reconciliation rules apply to shadow-Git runs, not to the native delivery branch. Resume never guesses whether an unjournaled edit came from an agent or an operator. If it reports unexpected files, back up the target and extract the reported tree **to a separate empty directory** (`git --git-dir="<reported shadow-git>" archive <reported-tree> | tar -x -C <empty-directory>`). Reconcile the expected managed files before retrying. Do not delete the journal or reset HEAD.
- A dry run only inspects checkpoints; it never resets them or finishes pending recovery. Checked epoch rewinds require state and target on the same filesystem. Replaced files are retained under `state/target-handoffs/<operation-id>` so even writes through an editor's old file descriptor survive. Inspect and back up displaced files before removing **finished** operation directories while the migration is stopped. Never delete the directory for a pending operation.
- Git publication compares staged entries (including deletion, blob and mode) to the accepted shadow tree before staging more paths. Rewind checks filesystem compatibility before recording intent and removes only previously managed, now-empty directories when restoring a file in their place.
- Publication projects accepted blobs into a private index, pins the resulting tree/commit and parent in the WAL, and advances the recorded ref by compare-and-swap. It reconciles only a matching public index under native `index.lock`, not by committing or resetting the shared staging area. An intervening stage/unstage is preserved and blocks acknowledgement until the operator backs up and reconciles it. A crashed lock is reclaimed only if its inode matches the WAL operation’s own token. Custody preflight follows the real directory behind a relocated state path.
- Acceptance records logical staging (paths, modes, blobs, stages and indexing flags). A cache or encoding refresh alone is safe both before publication intent and before the ref advances; a new stage, unstage, or ref move is not. Legacy WALs without that proof cannot infer equivalence.
- Each acquisition of `index.lock` uses a new private token. Before ref CAS the WAL authorizes that **specific acquisition** to install an exact before/after index pair. The grant is retired before unlock. A post-CAS retry may acknowledge an already-matching index, but cannot overwrite restored operator staging, even if the retry itself crashes while holding a lock. If the original acquisition was lost or cannot be proven, back up the operator’s index and explicitly stage the pinned tree before resuming.
- **Isolated integration:** Promotion checks the durable base again after private verification and changes only journaled paths. A later worker cannot replace a prior task’s verified implementation merely by retrying on a fresh tree. Split conflicting writes or use the staged scheduler. Private trees reject unproven symlink referents; canonical snapshots retain the links themselves. Broad repair records a tree, not task completion, and invalidates prior open-epoch proofs for revalidation.
- **Ready-DAG recovery:** Retries and fallback resolvers use the same private workspace and confinement policy as the original worker. Dependency dispatch requires a durable predecessor receipt; a quarantined root and its blocked descendants are saved before returning to Cadre. Independent integrated workers are not replayed. Post-task retries preserve the epoch’s original publication baseline.
- The final ready-DAG journal records the exact validated task set and candidate tree. An orphaned task with a nonempty delta requires `--resume=epoch`, rather than publishing its bytes under another task’s receipt. Changes during post-task tests or repair trigger private revalidation on the exact seal candidate, including historical completed tasks whose reads are unbounded. A failed final parity check leaves the WAL active and gives the integrated tree ID for safe operator recovery; no commit is published.
- Ready-DAG integration wires one immutable candidate for both validation and promotion. A build or verifier that changes managed files blocks integration; excluded caches are fine. Writes that touch previously verified epochs require parity evidence for those tasks on the new tree before dependents can start. Valid shared-file changes can therefore proceed, but conservatively rechecking historical tasks may cost more.
- A historical `[stubs]` task has unbounded compiler inputs. If its **whole verified tree** changes, ready-DAG requires either a pinned external compiler/consumer witness for the original exported signatures (`oracle.stubContractWitnesses`) or a deterministic, fail-closed proof that the contract is preserved — non-semantic-only deltas (e.g., benign Rust `#[allow(dead_code)]`, `#[cfg(test)]`, unowned dedicated test files, or formatter whitespace) or, for Rust workspaces with a passing `target.buildCommand`, semantic production changes proven strictly disjoint from the stub's transitive compile-input closure (module hierarchy, imported types/macros, workspace crate path dependencies, additive-only ancestor barrels, and associated-type impls). Unchanged owned paths or build success alone do not release a dependent. See [configuration](docs/configuration.md). Staged scheduling is unchanged.
- **Changing a frozen plan:** `migrate --resume=epoch --stop-at-boundary` recovers or rewinds under both locks without dispatching the suffix. `cutover-epochs` compares the proposed suffix read-only; `--apply` changes only that suffix after verifying checkpoint, target and Git identity. [Operator sequence and legacy settings](docs/configuration.md#change-scheduling-for-an-existing-phase-4-run).
- **Run & target locks:** AAMF acquires both a project lock (`state/run.lock.json`) and a canonical target-directory lock to prevent concurrent runs from corrupting the same workspace.
- **Graceful shutdown:** On `SIGINT`/`SIGTERM`, active child processes are terminated, the checkpoint is saved, and MCP servers and locks are released cleanly.

### Retries & Failure Recovery

- **Agent retries:** Task failures retry up to `execution.maxRetriesPerTask` (default: `3`), escalating model tier when configured and invoking `parity-failure-resolver` on exhaustion.
- **Infrastructure & rate-limit retries:** Transport/rate-limit errors (`agent.rateLimitBackoff`, default up to 10 retries with exponential backoff and `Retry-After` handling) and command infrastructure errors (`execution.commandInfraRetries`, default: `3` for file locks, OOM, disk-full, network, timeout, permissions) retry independently without consuming `maxRetriesPerTask`.

### Token Budget & Cost Estimation

When `execution.tokenBudget` is configured, `TokenTracker` records aggregate token usage per phase, agent, and task and enforces thresholds at inter-phase gates:

| Budget Usage | Action |
|--------------|--------|
| `< 80%` | Continue normally |
| `80–100%` | Log a warning |
| `> 100%` | Halt at the next budget gate (resumable after raising budget) |

`CostEstimator` estimates USD cost using Cadre's pricing engine with a built-in table of 26 models across Claude 5.x, GPT 5.6/6.x, Gemini 3.8/4.x, Grok 4.6/4.7, and MAI Code 2 (with a default fallback for unrecognized models and a 50% discount on cached input tokens).

### Observability & Artifact Layout

All migration state is written under `.aamf/migration/{projectName}/` and **never deleted automatically** (including `target.outputPath`). `aamf reset` clears checkpoint execution state only.

```mermaid
flowchart TD
  root[".aamf/migration/{projectName}"] --> state["state/"]
  root --> logs["logs/"]
  root --> artifacts["artifacts/"]
  root --> reports["reports/"]
  root --> metrics["metrics/"]
  root --> kbDir["knowledge-base/"]
  root --> kbdb["kb.db & kb-target.db"]

  state --> checkpoint["checkpoint.json & checkpoint.backup.json"]
  state --> manifest["run-manifest.json & run.lock.json"]

  logs --> runtimeLogs["runtime/ (migration.log, lore.log, lore-target.log)"]
  logs --> agentLogs["agents/{agent}/{taskId}/*.live.log"]
  logs --> commandLogs["commands/{build,test,format,lint,oracle}/"]

  artifacts --> contexts["contexts/ & results/"]
  artifacts --> preflight["preflight-report.json"]
  artifacts --> oracle["oracle/"]
  artifacts --> planning["planning/"]
  artifacts --> parity["parity/"]
  artifacts --> adjudication["adjudication/adjudication-result.md"]

  planning --> planFiles["dependency-summary.json · strategy.md · compilation-units.json<br/>tasks-merged.json · sccs.json · competing-strategies.md<br/>e2e-test-plan.json · final-parity-fixes.json<br/>idiomatic-review.json · idiomatic-tasks.json"]

  reports --> progress["progress.md"]
  reports --> obs["observability/ (index.md Gantt report + metrics.json)"]

  metrics --> invLog["invocations.jsonl & summary.json"]
```

---

## Getting Started

### Prerequisites

- **Node.js 24+** (pinned in `.nvmrc`)
- An authenticated **Copilot CLI** or **Claude Code** installation on `PATH`

### Installation

```bash
nvm use
npm install
npm run build
```

### Quick Start

1. Create a `migration.config.json` (see [docs/configuration.md](docs/configuration.md) for the complete schema and defaults).
2. Run a `$0` pre-flight check to verify source scope, CLI/toolchain availability, Lore indexing, task graph metrics, and cost forecast:

```bash
npx aamf preflight -c migration.config.json
```

3. Run the migration:

```bash
# Full migration
npx aamf migrate -c migration.config.json

# Validate config & toolchain without running agents
npx aamf migrate -c migration.config.json --dry-run

# Resume from the last checkpoint (default: retain proven integrated work)
npx aamf migrate -c migration.config.json --resume
npx aamf migrate -c migration.config.json --resume=integrated

# Resume by abandoning ONLY the open Phase 4 epoch back to the last verified epoch baseline
npx aamf migrate -c migration.config.json --resume=epoch

# Run up to and including a specific phase (0-8)
npx aamf migrate -c migration.config.json --phase 4

# Restart from a specific phase (0-8), preserving earlier phases
npx aamf migrate -c migration.config.json --from-phase 4

# Inspect status or reset checkpoint state
npx aamf status -c migration.config.json
npx aamf reset -c migration.config.json [--phase 4]

# Inspect a KB database directly via Lore MCP
npx lore mcp --db .aamf/migration/<project>/kb.db --http
```

See [docs/configuration.md](docs/configuration.md) for the complete configuration field reference, CLI options, troubleshooting guide, and contributor testing/coverage details.

For large native migration examples, see the [CoreCLR C++ to Rust fixture](tests/fixtures/coreclr-cpp-project/README.md) (Gemini 4 Neon, 5,000-line tasks) and the [SQLite C to Rust fixture](tests/fixtures/sqlite-rust-project/README.md) (`gpt-6.2-astra` planning, `gpt-6.2-sol` difficulty-scaled `high`/`xhigh`/`max` reasoning with 1M context, 3,000-line tasks, and an executable Tcl + `sqllogictest` C-ABI reference oracle).

---

## License

MIT. See [LICENSE](LICENSE) for details.
