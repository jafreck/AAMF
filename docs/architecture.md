# AAMF Architecture

This document describes AAMF's internals: how the pipeline stages, Git refs, scheduling and verification fit together. For the project overview, see the [README](../README.md); for configuration and CLI details, see [configuration.md](configuration.md).

## Migration at a Glance

AAMF analyzes the source code and helps agents create a migration plan. Agents then port the codebase in coordinated pieces, while AAMF integrates their work and checks the result with builds, tests, audits, and—when available—behavioral comparisons against the original. Operators can inspect progress, pause and resume runs, and review what was verified.

## Ownership Boundaries

- **[Cadre](https://github.com/jafreck/CADRE) (`@cadre-dev/framework`)** runs the flow: Ready-DAG scheduling, loops and gates, subprocess lifecycle, OS confinement, worktree pooling, cancellation and checkpoint contracts.
- **Lore (`@jafreck/lore`)** owns SCIP structural indexing, symbol/call/type graph queries, structural clustering and the in-process MCP servers agents query.
- **AAMF** owns migration policy: the `MigrationSpec`, Language Packs, decomposition and context slicing, role prompts and model routing, the Git ref authority and run ledger, the verification pyramid and obligation ledger, and reports.

AAMF performs no LLM reasoning itself. Stages use `launchStageAgent` to bind the source, worktree, cache, MCP servers and cancellation signal. AAMF selects the model and enforces concurrency and token budgets. Every physical attempt, including retries and replay, goes through Cadre's `AgentLauncher.launchAgent` and shared rate-limit gate. The AAMF backend uses the host sandbox supplied by Cadre, preserving the lease environment and recording one usage receipt per attempt.

## Shared Services

- [Migration policy](../src/policy/index.ts) is a separate, injectable decision layer. It owns workspace/audit repair strategy, unit transitions and resume action, retry invalidation and preimage replay decisions. Stages and runtime execute those decisions; they do not own them. The policy is deterministic and independently testable without Cadre or Git.
- [Pipeline layout](../src/pipeline/index.ts): `runtime/` owns run context, contracts, checkpoints, recovery, and CLI operations; `stages/` owns the six Cadre stages and their stage-specific helpers; `convergence/` owns shared Stage 4/5 policy and remediation; `units/` owns branch state, repair, API evolution, and temporary wiring. The top-level pipeline barrel remains the public entry point and preserves compatibility exports; `types.ts` is only a compatibility facade, never an internal import shortcut. Stage entry points retain the full `PipelineContext`; narrower helpers use capability-owned interfaces such as Git tree and receipt readers and the verification gate recorder.
- [Pipeline context](../src/pipeline/runtime/context.ts) separates run identity, injected services and mutable stage artifacts; neutral [stage contracts](../src/pipeline/runtime/contracts.ts) avoid a context/types import cycle. The [flow](../src/pipeline/flow.ts) explicitly passes source index, proposal, frozen plan and live integration tip to dependent stages; direct runtime retry callers can still hydrate these inputs. [Run recovery](../src/pipeline/runtime/recovery.ts) hydrates persisted planning artifacts, WIP progress and source/baseline state without embedding recovery in stage implementations.
- [Workspace paths](../src/workspace/paths.ts) owns repository-relative normalization, ownership and tree overlays. Concrete file paths reject workspace root `.`; unit and repair prefixes accept it as the workspace-wide root. The most-specific unit owns a file, with a root unit as fallback; overlapping repair prefixes form conflict components without collapsing unrelated files in a unit. Unit and Stage 5 seam file collection use that same ownership rule. [CandidateWorkspace](../src/workspace/candidate.ts) snapshots an immutable authored `pure` tree, reads files from explicit Git trees, and captures temporary `wired` verification overlays separately. Gate `treeOid` remains the candidate subject; when different, `evidence.verificationTreeOid` records the actual wired tree. Wired leaf trees are never promoted.
- [Manifests](../src/workspace/manifests.ts) owns manifest detection and [lockfiles](../src/workspace/lockfiles.ts) owns toolchain-file restoration and manifest-aware snapshots. Incidental lockfiles are discarded; targeted repairs require ownership/explicit targeting, and an edited manifest still permits its coupled lockfile (same directory or nearest ancestor lockfile of that kind). Verification owns manifest policy and gate execution.
- [VerificationService](../src/verification/workspace/gates.ts) is injected into the runtime and owns typed task/unit/workspace command scopes, package resolution and expansion, offline flags, cache/writable roots, timeout/cancellation, naming, lint/dead-code adaptation and waiver attribution. The Stage 2 scaffold, Stage 3 task and unit checks (including baseline and serial probes), Stage 4/5 convergence, and operator adoption share it; the [convergence policy facade](../src/pipeline/convergence/policy.ts) re-exports verification gate execution, while `GateRunner` remains the executor. Public-boundary checks are distinct from ordinary builds: configured checks receive `AAMF_UNIT_ID`, `AAMF_UNIT_PACKAGE` and `AAMF_UNIT_PATH`, and are attributed as boundary witnesses; without a configured check, a public boundary may reuse a passing unit build, but cannot silently omit a witness when neither is available. Manifest policy is shared by task, unit, convergence and adoption gates and stops before builds on rejection. [Diagnostics](../src/verification/workspace/diagnostics.ts) is stage-independent: consumers import verification directly, not Stage 4 waves. Shared verification and workspace modules must not import stages or pipeline facades.
- Stage 5 workspace test gates accept both `stage5` and the historical `stage4` waiver scope (including their `zero-tests:` forms); Stage 4 and neutral workspace gates do not inherit `stage5`.
- [Language wiring](../src/languages/wiring.ts) owns manifest and barrel operations; packs register manifest hooks. `wiringDelta.manifestEntries` currently supports Cargo `features` (feature name to string array) and JavaScript/TypeScript `scripts` and `engines` (name to string). Existing entries are preserved; unsupported keys are warned and skipped. Dependencies still use `manifestDeps` and are checked against the frozen upstream DAG and dependency policy.
- [UnitBranch](../src/pipeline/units/branch.ts) owns completed-task state and generation-fenced WIP checkpoints. [UnitRepairEngine](../src/pipeline/units/repair.ts) owns bounded unit resolver loops, ownership checks, candidate finalization and pure-tree overlay; task, WIP health and unit certification consume it. The [convergence projection](../src/observability/convergence/projection.ts) owns stage attribution and typed ledger reads for observability.

```text
src/pipeline/
  index.ts, flow.ts, types.ts     public entry, Cadre recipe, compatibility facade
  runtime/                        context, contracts, checkpoints, recovery, preflight, CLI operations
  stages/stage0 ... stage5/       stage orchestration and stage-specific helpers
  convergence/                    shared Stage 4/5 verification, policy, and remediation
  units/                          unit branch state, repair, API evolution, temporary wiring
tests/pipeline/
  runtime/                        flow, checkpoint, preflight, and CLI-operation regressions
  stages/                         stage-specific and cross-stage tests
```

Workspace-scoped verification is grouped under `src/verification/workspace/`; Stage 4/5 observability is grouped under `src/observability/convergence/`. Existing public barrels remain the preferred imports for callers outside a capability; internal pipeline code imports the owning capability module directly. [Architecture tests](../tests/meta/import-boundaries.test.ts) enforce these import directions.

## Run State

Writers and read-only tools use one SQLite layout for `run.db`. Its version covers serialized checkpoints as well as tables, so version 2 runs require a fresh `pipeline.stateDir`. Only an empty database is initialized. AAMF will not upgrade an incompatible ledger or invent sessions and spans for missing telemetry. To keep an older run, preserve its state directory and use the AAMF revision that created it. Resuming reuses cold verification only when the tree and verification configuration match.

## Pipeline Stages

| Stage | Name | Roles / Runtime | Safe Point |
|-------|------|-----------------|------------|
| 0 | Index & Baseline | Runtime (Lore + oracle capture) | `init` |
| 1 | Architect & Propose | Boundary review + `architect` + bounded repair | `plan` |
| 2 | Scaffold & Freeze DAG | Deterministic scaffold and task DAG freeze | `skeleton` |
| 3 | Unit-Scoped DAG Build & Certification | `implementer`, `auditor`, `resolver` per unit | `cut-N` |
| 4 | Functional & Oracle Convergence | `resolver` repair waves | `oracle` |
| 5 | Parity Audit & Finalization | `auditor`, `resolver`, `e2e-tester`, `doc-writer` | `verified`, `final` |

## Architectural Pillars

AAMF is organized around five hardened architectural pillars:

1. **Light Top-Down Charter + Bottom-Up Live Contracts (Stages 0–2)**:
   - **Stage 0 — Index & Baseline** *(deterministic)*: Lore SCIP indexing (`aamf-kb`), deterministic module documentation, initial Obligation Ledger seeding, optional oracle baseline capture, and `init` safe point. The frozen manifest binds file hashes to the source root and index fingerprint. A changed source or invalid manifest requires a fresh capture, not reuse on resume.
   - **Stage 1 — Architect & Propose** (`architect`): Computes a `$0` Lore Boundary Review Report (cross-unit call/type edges, inverted edges, header-owned constants, unresolved macro/callback seams) before/during proposal validation and produces a concise Cross-Cutting Contract Charter (`charter.md`, cached in Layer 2) alongside `patterns.md` and `architecture.md`, recording the `plan` safe point.
   - **Stage 2 — Fast Deterministic Scaffold & Freeze DAG** (`$0`): Scaffolds target manifests via Language Packs, materializes only `deliverable` assets (never copying `fixture`/`schema` files), promotes CoW build-cache seeds, freezes the executable task DAG directly from the architecture proposal (tracking intra-unit cycle stubs in `ObligationLedger`), and records the `skeleton` safe point.
2. **Unit-Scoped Git Branches & Two-Tier Concurrency (Stage 3)**:
   - [Scheduling](../src/pipeline/stages/stage3/index.ts) loads and validates WIP once. [Unit orchestration](../src/pipeline/stages/stage3/unit.ts) owns leases and publication; [UnitBranch](../src/pipeline/units/branch.ts) owns persisted unit state. [Task execution](../src/pipeline/stages/stage3/task.ts) owns implementation, retries, and leaf merges. [Certification](../src/pipeline/stages/stage3/certification.ts) runs deterministic gates and sharded audits on the candidate tree.
   - Implementer source context preserves exact assigned paths and ranges. Small assignments are fully inline; larger assignments carry disjoint, inclusive Lore retrieval chunks and explicitly report unavailable source. Optional dependency signatures never evict assignment coverage.
   - Unit audit remediation groups findings by repair footprint, serializes shared barrels/ancestors and unscoped work, and merges isolated candidates in deterministic order with combined verification. The generation-scoped WIP ref records frozen findings, shard assignments and group outcomes; re-audit requires explicit evidenced closure.
   - Task risk uses a real scoped Git diff, recognizes added inline tests, and does not count whole-unit pre-existing tests as independent task evidence. Target mappings outside their unit and ambiguous cross-unit collisions fail proposal validation.
   - Tracks per-unit authoritative versioned refs (`refs/aamf/runs/<runId>/units/<unitId>`, `U@v1`, `U@v2`, ...) alongside `integration`, with explicit `dependencyVersions` vectors and `profileFingerprint` pinned on every `UnitCertificate`.
   - **Default Mode (`stateful-unit-branch`)**: Tasks execute sequentially on the unit's branch with full write ownership of `unit.targetPath/**` and local per-task checkpoint commits + rollback.
   - **Wide-Unit Mode (`wide-unit`)**: Automatically selected only for genuinely wide, large units (`maxParallelWidth >= 3` and `totalEstimatedLines >= 10_000` by default): Step A JIT unit spine -> Step B concurrent parallel leaf sub-branches merged via `UnitLocalMergeQueue` -> Step C cohesive integration pass.
3. **First-Class Versioned Cross-Unit API Evolution (`ApiChangeRequest`)**:
   - `MergeQueue.writerLock` wraps ONLY `<50ms` Git CAS + SQLite ledger projection (never LLM calls, builds, or tests).
   - Cross-unit `apiChangeRequest`s serialize per target upstream unit (`unitLock(U)`), verified via a language-generic Empirical Compatibility Gate (zero-LLM Fast Path upgrading dependent `UnitCertificate` dependency vectors, or single scoped Breaking Co-Evolution Path).
   - Zero-TOCTOU in-flight rebase: units finishing after an upstream unit evolved automatically rebase onto the fresh tip and re-verify before CAS publication.
4. **Executable-First Verification Pyramid & Sharded Bounded Causal Auditing (Stages 3–5)**:
   - Records `evidenceClass` (`differential-oracle` | `unit-oracle` | `unit-tests-only`) and three-state certification (`certified` | `provisional` | `blocked`) on every `UnitCertificate`.
   - Recalibrated task risk gate triggers task-level audits only on genuine hard-risk signals (`unsafe`/FFI, wire/binary formats, explicit external ABI boundaries, `auditMode: "every-task"`, waivers, missing test evidence, or benchmark sampling).
   - Stages 4 and 5 share [round tracking and verification](../src/pipeline/convergence/helpers.ts) and [remediation batches](../src/pipeline/convergence/remediation.ts). Planning, workers, merge reconciliation, and the durable batch coordinator are separate; workers return verified candidates, while the shared coordinator alone promotes them. Each batch stores its findings, source round, and last promoted commit and tree. Resume checks both Git identifiers and can recover this batch's own committed package or final-wave receipt if interrupted before checkpoint persistence; unrelated Git changes still fence the batch. Stable package/wave operation IDs prevent duplicate promotions; Stage 5 receipts also retain their verification evidence for recovery. Merge reconciliation rejects edits that discard earlier work or choose only one side of a conflict. Round numbers continue across sessions; the attempt budget starts fresh. [Finding identity](../src/verification/finding-index.ts) preserves canonical IDs, diagnostic aliases and Stage 5 shard-qualified collisions without rewriting durable finding IDs. Stage 4 retains raw auditor IDs for ownership handoffs and scopes aliases and normalized subjects to their gates; its global-blocker and ownership rules remain separate from Stage 3 barrel barriers and workspace batch balancing.
   - [OracleRunner](../src/verification/oracle.ts) runs behavioral comparisons regardless of who wrote the harness. An optional [mutation check](configuration.md#optional-oracle-mutation-check) runs on an isolated copy of the candidate. Only passing full behavioral checks on the final tree can supply differential evidence. The report and Stage 5 use the same recorded gate results.
   - **Stage 4 — Functional & Oracle Convergence (`safe/oracle`)**: Converges build, strict lint, tests, policy, and configured oracle commands. Disjoint repairs run in isolated worktrees with serialized merge reconciliation. Manifest guards run before building; a verification command that changes deliverables (including a stale lockfile) cannot certify the original tree.
   - **Stage 5 — Parity Audit & Finalization (`safe/verified` → `safe/final`)**: Auditors review assigned files and give individual verdicts on outstanding audit debt. AAMF groups blocking findings by overlapping `repairPaths`, verifies repairs before promotion, confirms each finding against the live diff, and checks affected seams again. Parallel workers and staged merges run deterministic gates per candidate; a single oracle runs on the final merged wave tree before promotion. Sequential repairs verify the oracle in-lease before promotion. Cold certification uses a fresh unseeded checkout. E2E tests, docs, and final checks follow, with rollback to `safe/verified` on failure.
5. **Priority-Inversion-Free Scheduling & Operational Hardening**:
   - Strict bottom-up critical-path-tail unit scheduler (`computeUnitPriorities`) ensures hub units are never starved.
   - Pre-build `externalDepsGuardGate` (`policy.allowExternalDependencies: false`), Rust `--offline` verification support (`verification.offlineVerify`), 3-axis monotonic timeouts (`inactivityTimeoutMs`, `progressTimeoutMs`, `totalBudgetTimeoutMs`) with process-group termination, and granular HTTP 422 classification (safety refusal neutral reframing retry vs. malformed-request fail fast).
