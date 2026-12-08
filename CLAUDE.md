# AAMF — Autonomous Agent Migration Framework

AAMF is a pre-release TypeScript runtime that orchestrates AI agents to migrate large legacy codebases between languages and frameworks. It performs no LLM reasoning itself — it is deterministic execution machinery that indexes source code, derives a dependency-ordered task graph, launches purpose-built scenarios with minimal file-path context, validates structured outputs and target changes inside native Git transactions, and advances through a resumable pipeline.

This is a greenfield pre-release project. There are no backwards-compatibility constraints, no legacy shims, and no deprecated code paths to preserve. Break things when it produces a better design.

For user-facing pipeline overview and full configuration/CLI references, see [README.md](README.md) and [docs/configuration.md](docs/configuration.md).

## Ownership Boundaries

- **`@cadre-dev/framework` (Cadre)** owns flow execution, dependency scheduling, loops, gates, dynamic subflows, subprocess lifecycle, streaming/cancellation, fenced-output extraction, pricing math, and executable checkpoint snapshots.
- **`@jafreck/lore` (Lore)** owns SCIP structural indexing, fingerprinting, symbol/call/type graph queries, structural clustering (`clusterSymbols`, `buildCodebaseSummary`), and the in-process HTTP MCP servers (`LoreHttpServer`).
- **AAMF** owns migration policy: configuration, source-to-target task projection and SCC splitting, scenario contracts and prompt compilation, native Git transactions and branch publication, deterministic verification/oracle gates, model routing, progress reporting, and observability.

## Architecture

```
migration.config.json → MigrationRuntime (run locks + preflight)
                            │
                      FlowRunner (Cadre)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  ContextBuilder       AgentLauncher      TaskGraphBuilder
  (typed JSON files)   (prompt catalog +  (Lore clustering +
        │               Copilot/Claude)    SCC split + project)
        ▼                   │                   │
   context.json             ▼                   ▼
                     Agent CLI processes   tasks-merged.json
                     (+ Lore HTTP MCP:     sccs.json
                      aamf-kb &            compilation-units.json
                      aamf-kb-target)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
 TargetChangeSetManager  TargetIndexer     CheckpointManager
 (native Git txns)       (kb-target.db)    (Cadre snapshots)
        │                                       │
        ▼                                       ▼
 Git Publication      TokenTracker / CostEstimator / MetricsCollector / ReportGenerator
```

**Key modules:**

- `src/index.ts` — CLI entry point (`migrate`, `preflight`, `status`, `reset`).
- `src/config/` — Zod configuration schema (`schema.ts`), deep-freezing loader (`loader.ts`), and source scope normalization (`source-scope.ts`).
- `src/flow/` — Declarative Cadre pipeline (`migration-flow.ts`), phase registry (`phase-registry.ts`), checkpoint adapters (`checkpoint-adapter.ts`), and step implementations (`src/flow/steps/`).
- `src/agents/` — Authoritative registry (`registry.ts`) composing 14 self-contained scenario modules (`scenarios/*.ts`), Zod output parsing (`agent-output-schemas.ts`), typed context assembly (`context-builder.ts`), and immutable in-memory prompt compilation with SHA-256 metadata (`prompt-catalog.ts`).
- `src/core/runtime.ts` — Config loading, prompt validation, run/target locking, crash-recovery rollback, Cadre `FlowRunner` execution, and graceful shutdown.
- `src/core/agent-launcher.ts`, `copilot-backend.ts`, `claude-backend.ts`, `output-artifact-tracker.ts` — Backend adapters, capability-to-tool/MCP translation, rate-limit backoff, live `.live.log` streaming, and strict `aamf-json` validation.
- `src/core/task-graph-builder.ts`, `graph-clustering.ts`, `scc-splitter.ts`, `task-projector.ts` — Lore-backed deterministic task graph construction, SCC splitting, and compilation-unit projection.
- `src/core/target-change-set.ts` — Native Git (`NativeGitRun`) transaction engine separating durable acceptance and rollback from local migration-branch publication.
- `src/core/target-indexer.ts` — Incremental Lore indexing of `target.outputPath` into `kb-target.db`.
- `src/core/checkpoint.ts` — Persists native Cadre snapshots (`__flowCheckpoint`, `subflowCheckpoints`) as the sole execution-state authority, alongside accounting metadata.
- `src/core/preflight.ts`, `oracle.ts`, `scaffold.ts`, `run-lock.ts`, `run-provenance.ts`, `replay-backend.ts` — `$0` pre-flight readiness checks, executable golden/differential oracle runner, target repo scaffolder, run/target locks, fresh-run provenance cleanup, and record/replay test backend.
- `src/execution/` — Shared DAG traversal (`task-graph.ts`), `p-limit` concurrency (`parallel-executor.ts`), and retry helper (`retry.ts`).
- `src/budget/`, `src/observability/`, `src/logging/` — Token/cost tracking (wrapping Cadre), JSONL invocation metrics, Markdown/JSON observability reports, and structured logging.
- `agents/templates/` — Bundled Markdown templates for all 14 active scenarios and shared fragments in `_partials/`.

## Pipeline Phases

| Phase | Name | Agents / Runtime | Notes |
|-------|------|------------------|-------|
| 0 | KB Indexing | *(runtime — Lore)* | SCIP-only (LSP disabled), v3 fingerprint, starts `aamf-kb` MCP server |
| 1 | Task Graph Construction | *(runtime — Lore)* | Deterministic DAG + dependency summary; optional `oracle.captureCommand` |
| 2 | Knowledge Base Construction | `knowledge-builder` | Deterministic `modules/*.md` + single `knowledge-builder` architecture synthesis pass |
| 3 | Migration Strategy | `migration-planner`, `adjudicator`, `interface-contract-designer` | Strategy + `compilation-units.json`, optional adjudication, task-graph re-projection, target scaffolding, optional compiled per-unit interface contracts |
| 4 | Iterative Migration | `code-migrator`, `parity-verifier`, `test-writer`, `parity-failure-resolver` | Ready-DAG epochs (`sync-epoch`); native Git transactions & worktrees; incremental `aamf-kb-target` |
| 5 | Final Parity Verification | `final-parity-checker`, `code-migrator`, `parity-failure-resolver` | Convergence loop (max 3 iterations) + optional `oracle.verifyCommand` / `oracle.differentialCommand` |
| 6 | E2E Testing & Documentation | `e2e-test-crafter`, `test-writer`, `documentation-writer` | Suite plan → bounded `test-writer` batches → documentation |
| 7 | Idiomatic Refactor *(optional)* | `idiomatic-reviewer`, `idiomatic-planner`, `idiomatic-refactorer` | Enabled via `pipeline.idiomaticRefactor.enabled` |
| 8 | Completion | *(runtime summary)* | Final progress summary & observability report |

Execution order: 0→1→2→3→4→5→6→7→8. All phases are critical — failure in any phase halts the flow.

## Agent Runtimes & Scenario Contracts

AAMF supports two CLI backends (`agent.runtime`):

| Runtime | Stable scenario instructions | Dynamic request | MCP flags |
|---------|------------------------------|-----------------|-----------|
| `copilot` (default) | Combined into `-p` | Appended in `-p` | `--additional-mcp-config` |
| `claude-code` | `--append-system-prompt` | `-p` | `--mcp-config` + `--strict-mcp-config` |

- Scenarios run in fresh out-of-process CLI invocations with no generated custom-agent files.
- Backend-neutral scenario capabilities (`read`, `search`, `write`, `execute`, `source-kb`, `target-kb`) translate into CLI tool/MCP policies and delegation denials at launch time.
- Every scenario response must end with a fenced `aamf-json` block validated against the scenario's Zod schema in `AGENT_REGISTRY`.

## Development

### Prerequisites

- Node.js 24 (pinned in `.nvmrc`, `engines.node: >=24.0.0`)
- Copilot CLI or Claude Code CLI on `PATH` (for live migrations; unit/integration tests run offline)

### Commands

```bash
nvm use                   # or: nvm install && nvm use
npm install
npm run build             # tsc
npm run dev -- migrate -c migration.config.json

npm run typecheck         # typecheck:prod + typecheck:test
npm run lint:static       # oxlint --type-aware src tests
npm run lint              # typecheck + lint:static
npm test                  # vitest run
npm run test:watch        # vitest watch mode
npm run ci:local          # lint + build + CLI help smoke + vitest --coverage
npm run hooks:install     # install .githooks/pre-push (runs npm run ci:prepush)
```

Optional gated test suites (not run in default `npm test`):
- `npm run test:zstd-scip` — Native `scip-clang` indexing test on the zstd C fixture
- `npm run test:cli-compat` — Live Copilot CLI compatibility check (`AAMF_CLI_COMPAT=1`)
- `AAMF_E2E=1` — Gates live/paid end-to-end migration suites under `tests/e2e/`

### CLI

```bash
npx aamf preflight -c migration.config.json [--json] [--skip-index]
npx aamf migrate -c migration.config.json [--resume] [--dry-run] [--phase N] [--from-phase N] [--log-level debug]
npx aamf status -c migration.config.json
npx aamf reset -c migration.config.json [--phase N]
```

## Code Conventions

- TypeScript strict mode, ES2024 target, ESM (`"type": "module"`).
- Named exports only — no default exports.
- Type-aware `oxlint` rules enforced via `.oxlintrc.json`: `no-unused-vars` (`_` prefix ignored), `no-floating-promises`, `no-misused-promises`, and `no-explicit-any` in `src/`.
- Zod for all configuration and agent input/output contracts.
- Vitest for testing (`tests/` mirrors `src/`); global coverage floors are 90% lines / 76% branches / 90% functions / 89% statements plus stricter per-directory/file thresholds in `vitest.config.ts`.
- Scenario templates live in `agents/templates/` with shared fragments in `agents/templates/_partials/`; templates must not include YAML front matter, manual `## Output Schema` sections (injected from `AGENT_REGISTRY`), or instructions to invoke other agents/Git/checkpoints. Static consistency is enforced by `tests/agents/prompt-contract-consistency.test.ts` and `tests/agents/prompt-catalog.test.ts`.
- Never call an LLM directly from runtime code — all reasoning is delegated to registered scenarios.

## Troubleshooting

- Native module failures after switching Node → rerun `npm install` on Node 24.
- `npx aamf` not found → run `npm run build` first.
- Agent invocations fail immediately → run `npx aamf preflight -c migration.config.json --skip-index` to verify CLI/toolchain resolution.