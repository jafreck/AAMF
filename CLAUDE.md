# AAMF — Autonomous Agent Migration Framework (v2)

AAMF is a pre-release TypeScript runtime that orchestrates AI agents to migrate large legacy codebases between languages and frameworks. It performs no LLM reasoning itself — it is deterministic execution machinery that indexes source code with Lore, derives a frozen dependency-ordered task DAG, runs purpose-built agent roles inside OS-confined worktrees (`SandboxService`), promotes verified changes through single-authority Git refs + a `node:sqlite` run ledger, and advances through a 5-stage Cadre pipeline.

This is a greenfield pre-release project. There are no backwards-compatibility constraints, no legacy shims, and no deprecated code paths to preserve. Break things when it produces a better design.

For user-facing pipeline overview and full configuration/CLI references, see [README.md](README.md) and [docs/configuration.md](docs/configuration.md).

## Ownership Boundaries

- **`@cadre-dev/framework` (Cadre)** owns flow execution (`FlowRunner`), continuous Ready-DAG scheduling (`concurrentNodes: true`), loops/gates, subprocess lifecycle, streaming/cancellation, fenced-output extraction, pricing math, and flow checkpoint contracts.
- **`@jafreck/lore` (Lore)** owns SCIP structural indexing, fingerprinting, symbol/call/type graph queries, structural clustering (`buildCodebaseSummary`), and in-process HTTP MCP servers (`LoreHttpServer`).
- **AAMF** owns migration policy: minimal-to-expressive `MigrationSpec`, declarative Language Packs, source-to-target decomposition & context slicing, 8-role prompt assembly & model routing, single-authority Git refs + `node:sqlite` ledger + optimistic `MergeQueue`, host-owned `SandboxService`, Verification Pyramid + Obligation Ledger, and observability reports.

## Architecture

```
migration.config.json → AamfV2Runtime (RunLockSet + runV2Preflight)
                            │
                      FlowRunner (Cadre)
                            │
        ┌───────────────────┼───────────────────┐
        ▼                   ▼                   ▼
  src/analysis/        src/agents/         src/workspace/
  (SourceIndexService, (V2PromptAssembler, (GitWorkspaceRepo,
   TaskDecomposer,      V2AgentLauncher,    RunLedger SQLite,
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
                     (V2ProgressReporter, V2ReportGenerator)
```

**Key modules:**

- `src/index.ts` — CLI entry point (`preflight`, `run`, `resume`, `retry`, `adopt`, `inspect`) with testable `createCli()`.
- `src/spec/` — Cross-module contracts (`contracts.ts`), source scope normalization (`source-scope.ts`), Zod `MigrationSpecSchema` & policy resolution (`schema.ts`), and Language-Pack-hydrating loader (`loader.ts`).
- `src/workspace/` — Single-authority Git ref manager (`git-repo.ts`), `node:sqlite` ledger (`run-ledger.ts`), isolated worktrees & CoW build caches (`worktree-pool.ts`), optimistic single-writer `MergeQueue` (`merge-queue.ts`), OS confinement (`sandbox.ts`), and run/target locks (`run-lock.ts`).
- `src/analysis/` — SCIP `SourceIndexService`, incremental `TargetIndexService`, `TaskDecomposer` + deterministic validation, `ContextSlicer`, and Cadre Ready-DAG scheduler (`dag-scheduler.ts`).
- `src/verification/` — `GateRunner`, Tier 0 static/policy gates (`static-gates.ts`), `ObligationLedger`, `OracleRunner`, risk-gated audit selector (`risk-gate.ts`), and `DiagnosticPack` builder (`diagnostic-pack.ts`).
- `src/agents/` — Authoritative 8-role registry (`roles.ts`), Zod output schemas (`role-schemas.ts`), 3-layer prefix-cache-first `V2PromptAssembler`, single-pass `model-router.ts`, CLI/replay `backends.ts`, and `V2AgentLauncher`.
- `src/languages/` — Declarative Language Pack registry (`metadata.ts`, `registry.ts`, `scaffolders.ts`, `rust-module-sync.ts`, `unit-manifest.ts`, `lint-policy.ts`).
- `src/pipeline/` — 5-stage Cadre flow (`flow.ts`, `stage0.ts`–`stage4.ts`), `LedgerCheckpointAdapter`, `$0` `runV2Preflight`, and `AamfV2Runtime` (`run`, `resume`, `retry`, `adopt`, `inspect`).
- `src/observability/`, `src/budget/`, `src/logging/`, `src/util/` — Live progress reporter, ledger-backed JSON/Markdown reports with assurance level, token/cost tracking, structured logger, and filesystem/process utilities.
- `agents/templates/` — Bundled concise Markdown templates for all 8 roles (`architect`, `contract-designer`, `implementer`, `auditor`, `resolver`, `e2e-tester`, `doc-writer`, `refactorer`).

## Pipeline Stages

| Stage | Name | Roles / Runtime | Safe Point |
|-------|------|-----------------|------------|
| 0 | Index & Baseline | *(runtime — Lore + Oracle)* | `init` |
| 1 | Architect & Propose | `architect` + deterministic validation & bounded repair | `plan` |
| 2 | Scaffold, Boundaries & Freeze DAG | Language Pack scaffold + `contract-designer` (auto-skipped for trivial single-unit acyclic plans) | `skeleton` |
| 3 | Continuous Ready-DAG Build & Certification | `implementer`, `auditor` (risk-gated), `resolver` via `MergeQueue` | `cut-N` |
| 4 | Final Verification, Polish & Reporting | `auditor`, `resolver`, `e2e-tester`, `doc-writer`, optional `refactorer` (`pipeline.polish.enabled`) | `verified`, `final` |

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
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|verified|final] [--dry-run] [--log-level debug]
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
- Vitest for testing (`tests/` mirrors `src/`); global coverage floors are 87% lines / 70% branches / 88% functions / 85% statements plus per-module thresholds in `vitest.config.ts`.
- Role templates live in `agents/templates/`; templates must be concise (25–90 lines) and must not include YAML front matter, manual `## Output Schema` sections (injected from `ROLE_OUTPUT_SCHEMAS`), or instructions to invoke Git, checkpoints, or other agents. Enforced by `tests/agents/roles-and-templates.test.ts`.
- Never call an LLM directly from runtime code — all reasoning is delegated to registered roles via `V2AgentLauncher`.

## Troubleshooting

- Native module failures after switching Node → rerun `npm install` on Node 24.
- `npx aamf` not found → run `npm run build` first.
- Agent invocations or confinement fail immediately → run `npx aamf preflight -c migration.config.json --skip-index` to verify confinement, Git, CLI, and toolchain readiness.