# AAMF — Autonomous Agent Migration Framework

AAMF is a pre-release TypeScript runtime that orchestrates AI agents to migrate large legacy codebases between languages and frameworks. It performs no LLM reasoning itself — it is deterministic execution machinery that indexes source code with Lore, derives a `$0` Boundary Review & Cross-Cutting Contract Charter, executes unit-scoped Git branches with two-tier concurrency and per-unit versioned API evolution inside OS-confined worktrees (`SandboxService`), promotes verified changes through single-authority Git refs + a `node:sqlite` run ledger, and advances through a 6-stage Cadre pipeline.

This is a greenfield pre-release project. There are no backwards-compatibility constraints, no legacy shims, and no deprecated code paths to preserve. Break things when it produces a better design.

For the project overview, pipeline internals and full configuration/CLI references, see [README.md](README.md), [docs/architecture.md](docs/architecture.md) and [docs/configuration.md](docs/configuration.md).

## Ownership Boundaries

- **`@cadre-dev/framework` (Cadre)** owns flow execution (`FlowRunner`), continuous Ready-DAG scheduling (`concurrentNodes: true`), loops/gates, subprocess lifecycle, OS confinement (`SandboxService`), disposable Git worktree pooling & CoW commit/build-cache seeding (`WorktreePool`, `CowSeedCache`), streaming/cancellation, fenced-output extraction, pricing math, and flow checkpoint contracts.
- **`@jafreck/lore` (Lore)** owns SCIP structural indexing, fingerprinting, symbol/call/type graph queries, structural clustering (`buildCodebaseSummary`), and in-process HTTP MCP servers (`LoreHttpServer`).
- **AAMF** owns migration policy: minimal-to-expressive `MigrationSpec`, declarative Language Packs, source-to-target decomposition & context slicing, role prompt assembly & model routing, single-authority Git refs + `node:sqlite` ledger + optimistic `MergeQueue`, host-owned `SandboxService`, Verification Pyramid + Obligation Ledger, and observability reports.

## Architecture

```
migration.config.json → AamfRuntime (RunLockSet + runPreflight)
                            │
                      FlowRunner (Cadre)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  src/analysis/        src/agents/         src/workspace/
  (SourceIndexService, (PromptAssembler,   (GitWorkspaceRepo,
   TaskDecomposer,      AgentLauncher,      RunLedger SQLite,
   ContextSlicer,       model-router,       WorktreePool,
   DagScheduler,        backends)           MergeQueue,
   TargetIndexService)                      SandboxService)
        │                   │                   │
        └───────────────────┼───────────────────┘
                            ▼
                     src/verification/
                     (GateRunner, Tier 0-3 gates,
                      ObligationLedger, OracleRunner)
                            │
                            ▼
                     src/observability/
                     (ProgressReporter, ReportGenerator)
```

**Key modules:**

- `src/index.ts` — CLI entry point (`preflight`, `run`, `resume`, `retry`, `adopt`, `inspect`) with testable `createCli()`.
- `src/spec/` — Cross-module contracts (`contracts.ts`), source scope normalization (`source-scope.ts`), Zod `MigrationSpecSchema` & policy resolution (`schema.ts`), and Language-Pack-hydrating loader (`loader.ts`).
- `src/workspace/` — Single-authority Git ref manager (`git-repo.ts`, including per-unit versioned refs `refs/aamf/runs/<runId>/units/<unitId>`), `node:sqlite` ledger (`run-ledger.ts`), isolated worktrees & CoW build caches (`worktree-pool.ts`), zero-blocking-lock optimistic `MergeQueue` & `UnitLocalMergeQueue` (`merge-queue.ts`), OS confinement with 3-axis monotonic timeouts (`sandbox.ts`), and run/target locks (`run-lock.ts`).
- `src/analysis/` — SCIP `SourceIndexService`, `$0` Lore Boundary Review (`boundary-review.ts`), incremental `TargetIndexService`, `TaskDecomposer` + deterministic validation, `ContextSlicer`, and migration scheduling policy (`migration-scheduling.ts`).
- `src/verification/` — `GateRunner`, Tier 0 static/policy gates including pre-build `externalDepsGuardGate` (`static-gates.ts`), sharded bounded causal auditing & three-state certification (`unit-audit.ts`), `ObligationLedger`, `OracleRunner` (with progressive `sliceCommands`), calibrated hard-risk gate (`risk-gate.ts`), and `DiagnosticPack` builder (`diagnostic-pack.ts`).
- `src/agents/` — Authoritative role registry (`roles.ts`), Zod output schemas with `charter` & `apiChangeRequest` (`role-schemas.ts`), 3-layer prefix-cache-first `PromptAssembler` (including `charter.md` in Layer 2), single-pass `model-router.ts`, CLI/replay `backends.ts` with granular HTTP 422 classification, and Cadre-backed `AgentLauncher` with neutral reframing retry & 3-axis timeouts.
- `src/languages/` — Declarative Language Pack registry (`metadata.ts`, `registry.ts` with `--offline` verification flag support, `scaffolders.ts`, `rust-module-sync.ts`, `unit-manifest.ts`, `lint-policy.ts`).
- `src/pipeline/` — 6-stage Cadre `flow.ts`; `runtime/` owns context, contracts, checkpoints, recovery, preflight, and `AamfRuntime`; `stages/` contains Stage 0–5 (including Stage 3 task/unit/certification and the Cadre `ready-units.ts` adapter); `convergence/` owns shared Stage 4/5 policy and remediation; `units/` owns branch state, repair, API evolution, and temporary wiring. The public `pipeline/index.ts` and compatibility `types.ts` remain stable entry points.
- `src/policy/` — Injectable deterministic migration decisions: repair strategy and audit burn-down, unit transitions and resume action, and retry invalidation/preimage replay. Cadre stages and runtime execute these decisions.
- `src/observability/`, `src/budget/`, `src/logging/`, `src/util/` — Live progress reporter, ledger-backed JSON/Markdown reports with assurance level, token/cost tracking, structured logger, and filesystem/process utilities.
- `agents/templates/` — Bundled concise Markdown templates for all roles (`architect`, `implementer`, `auditor`, `resolver`, `e2e-tester`, `doc-writer`).

## Pipeline Stages

| Stage | Name | Roles / Runtime | Safe Point |
|-------|------|-----------------|------------|
| 0 | Index & Baseline | *(runtime — Lore + Oracle)* | `init` |
| 1 | Architect & Propose | `$0` Lore Boundary Review + `architect` (`charter.md` + `patterns.md`) + bounded repair | `plan` |
| 2 | Scaffold & Freeze DAG | *(deterministic `$0`)* Language Pack scaffold, deliverable asset materialization, CoW build-cache seed, and executable task DAG freeze | `skeleton` |
| 3 | Unit-Scoped DAG Build & Certification | Priority-inversion-free unit scheduler, stateful unit branches (or wide-unit JIT spine + parallel leaves), `ApiEvolutionCoordinator`, sharded causal unit audits, three-state certification (`certified`/`provisional`/`blocked`), progressive oracle slices | `cut-N` |
| 4 | Functional & Oracle Convergence | Checkpointed Cadre flow: full-workspace build/lint/test/policy/oracle convergence, disjoint parallel waves, `$0` connected-component remediation batches, and merge-resolution reconciliation | `oracle` |
| 5 | Parity Audit & Finalization | Sharded cross-unit parity audit, verify-before-promote remediation with lightweight resolver bailout feedback, cold-cache assurance gate, `e2e-tester`, `doc-writer`, reports | `verified`, `final` |

## Agent Runtimes & Role Contracts

AAMF supports three agent runtimes (`agents.runtime`):

| Runtime | Stable instructions | Dynamic request | MCP flags |
|---------|---------------------|-----------------|-----------|
| `copilot` (default) | Combined into `-p` | Appended in `-p` | `--additional-mcp-config` |
| `claude-code` | `--append-system-prompt` | `-p` | `--mcp-config` + `--strict-mcp-config` |
| `replay` | Deterministic fixture replay from `agents.replayDir` | — | — |

- Roles run in fresh out-of-process CLI invocations inside `SandboxService` (`online-agent` profile); read-only roles (`architect`, `auditor`) mount zero writable workspace paths and disallow write/execute tools.
- Every role response must end with a fenced `aamf-json` block validated against `ROLE_OUTPUT_SCHEMAS`.

## Development

### Prerequisites

- Node.js 24 (pinned in `.nvmrc`, `engines.node: >=24.0.0`)
- Copilot CLI or Claude Code CLI on `PATH` (for live migrations; unit/integration tests run offline)

### Commands

```bash
nvm use                   # or: nvm install && nvm use
npm install
npm run build             # tsc
npm run dev -- run -c migration.config.json

npm run typecheck         # typecheck:prod + typecheck:test
npm run lint:static       # oxlint --type-aware src tests
npm run lint              # typecheck + lint:static
npm test                  # vitest run
npm run test:watch        # vitest watch mode
npm run ci:local          # lint + build + CLI help smoke + vitest --coverage
npm run hooks:install     # install .githooks/pre-push (runs npm run ci:prepush)
```

### CLI

```bash
npx aamf preflight -c migration.config.json [--json] [--skip-index]
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|oracle|verified|final] [--dry-run] [--log-level debug]
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>]
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]
```

## Code Conventions

- TypeScript strict mode, ES2024 target, ESM (`"type": "module"`).
- Named exports only — no default exports.
- Type-aware `oxlint` rules enforced via `.oxlintrc.json`: `no-unused-vars` (`_` prefix ignored), `no-floating-promises`, `no-misused-promises`, and `no-explicit-any` in `src/`.
- Zod for all configuration and agent input/output contracts.
- Vitest for testing (`tests/` mirrors `src/`); global coverage floors are 90% lines / 76% branches / 90% functions / 89% statements plus per-module thresholds in `vitest.config.ts`.
- Role templates live in `agents/templates/`; templates must be concise (25–90 lines) and must not include YAML front matter, manual `## Output Schema` sections (injected from `ROLE_OUTPUT_SCHEMAS`), or instructions to invoke Git, checkpoints, or other agents. Enforced by `tests/agents/roles-and-templates.test.ts`.
- Never call an LLM directly from runtime code — all reasoning is delegated to registered roles via `AgentLauncher`.

## Troubleshooting

- Native module failures after switching Node → rerun `npm install` on Node 24.
- `npx aamf` not found → run `npm run build` first.
- Agent invocations or confinement fail immediately → run `npx aamf preflight -c migration.config.json --skip-index` to verify confinement, Git, CLI, and toolchain readiness.