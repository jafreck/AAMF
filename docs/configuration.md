# AAMF Configuration & Operations Reference

This document is the authoritative reference for `migration.config.json`, CLI commands, troubleshooting, and local development/coverage gates. For the architecture and 9-phase pipeline overview, see [README.md](../README.md).

## Configuration

Relative paths in `source.path` and `target.outputPath` are resolved relative to the directory containing `migration.config.json`. Configuration is validated with Zod and deeply frozen at load time.

### Example `migration.config.json`

```json
{
  "projectName": "my-migration",
  "guidance": [
    "Write a pure native implementation with no FFI bindings or wrapper packages."
  ],
  "source": {
    "path": "../legacy-app",
    "language": "python",
    "branch": "main",
    "languages": ["python"],
    "includePatterns": ["src/**/*.py"],
    "entryPoints": ["main.py"],
    "excludePatterns": ["__pycache__", ".git", "venv"]
  },
  "target": {
    "language": "typescript",
    "framework": "express",
    "outputPath": "./migrated",
    "buildCommand": "npm run build",
    "testCommand": "npm test",
    "formatCommand": "npm run format",
    "lintCommand": "npm run lint"
  },
  "oracle": {
    "captureCommand": "python3 scripts/capture_golden.py",
    "verifyCommand": "npm run verify:golden",
    "timeout": 300000
  },
  "models": {
    "default": "claude-sonnet-5.5",
    "failureRecovery": "claude-opus-5.5",
    "routing": {
      "enabled": true,
      "heavy": "claude-opus-5.5",
      "critical": "claude-opus-5.5",
      "heavyThreshold": 40,
      "criticalThreshold": 70,
      "escalateOnRetryAttempt": 2
    }
  },
  "options": {
    "maxParallelAgents": 3,
    "maxRetriesPerTask": 3,
    "maxLinesPerTask": 1000,
    "tokenBudget": 2000000,
    "dryRun": false,
    "resume": false,
    "reuseKb": false,
    "executionMode": "sync-epoch",
    "epochControl": {
      "levelsPerSync": 2,
      "testEveryNEpochs": 2,
      "preferCompilationUnitClosure": true,
      "maxConvergenceIterations": 3
    },
    "finalParityMaxIterations": 3,
    "onTaskExhaustion": "halt",
    "qualityPolicy": "strict",
    "maxInfraRetries": 3,
    "commandTimeout": 300000,
    "kbIndex": {
      "lsp": { "enabled": false },
      "execution": {
        "allowSubprocessExecution": true
      },
      "validation": {
        "profile": "migration-grade",
        "thresholds": { "minCallRefs": 1 }
      },
      "embeddings": {
        "enabled": false,
        "model": "Qwen/Qwen3-Embedding-0.6B",
        "pythonBin": "python3"
      }
    },
    "git": {
      "enabled": true,
      "autoInit": true,
      "commitPerTask": true
    },
    "idiomaticRefactor": {
      "enabled": false,
      "maxIterations": 2
    }
  },
  "agentBackend": {
    "runtime": "copilot",
    "cliCommand": "copilot",
    "effort": "max",
    "context": "long_context",
    "timeout": 300000
  }
}
```

---

### Field Reference

#### Root

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `projectName` | `string` (`/^[a-z0-9-]+$/`) | *required* | Unique kebab-case identifier for this migration. Used under `.aamf/migration/{projectName}/`. |
| `guidance` | `string[]` | — | Freeform migration directives injected into every agent's context JSON (e.g. prohibited wrapper libraries, native-port constraints). Takes precedence over default heuristics. |

#### Source (`source`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `source.path` | `string` | *required* | Relative or absolute path to the source codebase. |
| `source.language` | `string` | *required* | Primary source language (e.g. `c`, `python`, `java`, `ruby`). |
| `source.branch` | `string` | `'main'` | Branch identity persisted in the Lore baseline and repeated during validation. |
| `source.languages` | `string[]` | `[source.language]` | Lore language names allowed in the source SCIP scope (independent of `target.language`). |
| `source.includePatterns` | `string[]` | `['**/*']` | Source globs intersected with the Lore walker and SCIP scope. |
| `source.entryPoints` | `string[]` | — | Top-level entry files verified at startup and used to guide analysis. |
| `source.excludePatterns` | `string[]` | `['node_modules', '.git', 'dist', 'build', '__pycache__']` | Patterns excluded from walking and SCIP indexing (normalized once for both Lore and task projection). |
| `source.buildProfiles` | `Array<{ name, defines?, platform?, notes? }>` | — | Explicit preprocessor/feature-flag build profiles (`#ifdef` matrices, SIMD fallback policy, OS-specific I/O) not captured by a single SCIP compilation database. Reported in preflight and injected into agent contexts. |
| `source.nonCodeAssets` | `Array<{ path, kind?, targetPath?, notes? }>` | — | Declared non-code assets (`fixture`, `corpus`, `config`, `build`, `schema`, `asset`, `other`) validated during preflight and injected into agent contexts so test corpora, CLI fixtures, and schemas are not silently dropped. |

#### Target (`target`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `target.language` | `string` | *required* | Target language for the migrated codebase. |
| `target.framework` | `string` | — | Target framework hint (e.g. `express`, `actix-web`, `spring`). |
| `target.outputPath` | `string` | *required* | Directory where migrated code is written. |
| `target.buildCommand` | `string` | — | Command run in `target.outputPath` to verify compilation. |
| `target.testCommand` | `string` | — | Command run in `target.outputPath` to execute the test suite. |
| `target.unitBuildCommand` | `string` | — | Optional compilation-unit-scoped build command for Phase 4 verification. Supports `{unit}` and `{unitPath}` placeholders; falls back to `target.buildCommand`. |
| `target.unitTestCommand` | `string` | — | Optional compilation-unit-scoped test command for Phase 4 verification. Supports `{unit}` and `{unitPath}` placeholders; falls back to `target.testCommand`. |
| `target.formatCommand` | `string` | — | Optional formatter command run before build/lint checks. |
| `target.lintCommand` | `string` | — | Optional linter command run after build checks. |

#### Executable Oracle (`oracle`)

Optional golden, policy, compilation-unit milestone, and differential verification commands that ground migration parity in real legacy-vs-target execution. Oracle commands receive `AAMF_SOURCE_PATH`, `AAMF_TARGET_PATH`, and `AAMF_ORACLE_DIR` (`.aamf/migration/{projectName}/artifacts/oracle`) in their environment; `unitVerifyCommands` entries also receive `AAMF_UNIT_ID`.

Whole-target oracle verification (`policyCommand`, `verifyCommand`, `differentialCommand`) runs at the end of Phase 5 and again at the end of Phase 7 when `options.idiomaticRefactor.enabled` is `true`. After any oracle recovery fix, mandatory `buildCommand`, `lintCommand`, and `testCommand` verification gates are re-run before the recovery transaction is accepted.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `oracle.captureCommand` | `string` | — | Command executed in `source.path` at the end of Phase 1 to capture golden fixtures/vectors. |
| `oracle.policyCommand` | `string` | — | Deterministic policy check command executed in `target.outputPath` during every oracle verification pass (e.g., forbidding `unsafe` Rust or FFI/wrapper dependencies). |
| `oracle.verifyCommand` | `string` | — | Command executed in `target.outputPath` at the end of Phase 5 (and post-Phase-7) to verify migrated code against golden fixtures. |
| `oracle.differentialCommand` | `string` | — | Command executed in the config directory (`projectRoot`) at the end of Phase 5 (and post-Phase-7) comparing source vs. target directly (exits `0` on match). |
| `oracle.unitVerifyCommands` | `Record<string, string>` | — | Optional map from compilation-unit ID to a verification command executed in `target.outputPath` (with `AAMF_UNIT_ID`) in Phase 4 as soon as all tasks for that unit complete, before transaction acceptance. |
| `oracle.timeout` | `integer (≥1)` | `options.commandTimeout` | Timeout in ms for oracle commands (falls back to `agentBackend.timeout` when `commandTimeout` is `0`). |

#### Model Policy (`models`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `models.default` | `string` | — | Baseline model used for all invocations unless routing or failure-recovery overrides apply. |
| `models.failureRecovery` | `string` | — | Model used for transient-retry recovery and `parity-failure-resolver`. |
| `models.routing.enabled` | `boolean` | `false` | Enable automatic difficulty-based model tier escalation. |
| `models.routing.heavy` | `string` | — | Model for heavy-tier tasks (`score >= heavyThreshold`). |
| `models.routing.critical` | `string` | — | Model for critical-tier tasks (`score >= criticalThreshold`, `criticalAgents`, `criticalTaskPatterns`, or retry escalation). |
| `models.routing.heavyThreshold` | `integer (0–100)` | `40` | Complexity score threshold for heavy tier. |
| `models.routing.criticalThreshold` | `integer (0–100)` | `70` | Complexity score threshold for critical tier. |
| `models.routing.criticalAgents` | `string[]` | — | Scenario names that always route to the critical model. |
| `models.routing.criticalTaskPatterns` | `string[]` | — | Task ID glob patterns (`*`, `?`) that always route to the critical model. |
| `models.routing.maxEscalatedTasks` | `integer (≥0)` | `0` | Max unique tasks escalated above `models.default` per run (`0` = unlimited). |
| `models.routing.maxEscalationCostUsd` | `number (≥0)` | `0` | Cumulative incremental USD cost cap for escalated invocations (`0` = unlimited). |
| `models.routing.escalateOnRetryAttempt` | `integer (≥1)` | `2` | Retry attempt number that triggers tier escalation. |

#### Execution Options (`options`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.maxParallelAgents` | `integer (≥1)` | `3` | Maximum concurrent agent subprocesses. |
| `options.maxRetriesPerTask` | `integer (1–10)` | `3` | Agent-level retry attempts before escalating to `parity-failure-resolver`. |
| `options.maxLinesPerTask` | `integer` | `1000` | Maximum source lines per clustered migration task. |
| `options.tokenBudget` | `integer` | — | Total token budget across all invocations; enforced at inter-phase budget gates. |
| `options.dryRun` | `boolean` | `false` | Validate config and run lightweight toolchain pre-flight without launching agents. |
| `options.resume` | `boolean` | `false` | Resume from the saved checkpoint instead of starting fresh. |
| `options.reuseKb` | `boolean` | `false` | On a fresh run (`resume: false`), reuse certified Phase 0–2 KB artifacts when the v3 fingerprint matches. |
| `options.invocationDelayMs` | `integer (≥0)` | `0` | Delay in ms between agent invocations. |
| `options.buildConcurrency` | `integer (0–10)` | `1` | Max concurrent build/test/format/lint commands per output path (`0` = `maxParallelAgents`). |
| `options.maxE2eSuiteConcurrency` | `integer (1–10)` | `maxParallelAgents` | Max concurrent `test-writer` suites during Phase 6 E2E fan-out. |
| `options.executionMode` | `'sync-epoch' \| 'per-task'` | `'sync-epoch'` | Phase 4 scheduler policy (`sync-epoch` for parallel generation + quiescent barriers; `per-task` for serial per-task transactions). |
| `options.epochControl.levelsPerSync` | `integer (1–10)` | `2` | Topological levels merged per sync-epoch (`1` for per-level barriers). |
| `options.epochControl.testEveryNEpochs` | `integer (≥1)` | `2` | Run full test command every N epochs (`1` to test every epoch; final epoch always runs tests). |
| `options.epochControl.preferCompilationUnitClosure` | `boolean` | `true` | Expand epoch boundaries to keep compilation units intact when dependency order allows. |
| `options.epochControl.maxConvergenceIterations` | `integer (≥0)` | `3` | Max validation/fix cycles per epoch before halting (`0` = unlimited). |
| `options.finalParityMaxIterations` | `integer (≥0)` | `3` | Max Phase 5 final parity check-and-fix iterations before failing convergence (`0` = unlimited). |
| `options.onTaskExhaustion` | `'halt' \| 'quarantine'` | `'halt'` | Phase 4 task exhaustion policy: `'halt'` fails fast on terminal exhaustion; `'quarantine'` rolls back the failing task/epoch transaction, quarantines the failing task(s) and their transitive dependents, continues unaffected tasks, and finishes with `status: 'partial'` (`success: false`) plus a **Quarantined Tasks / Human Handoff** section in the observability report. |
| `options.qualityPolicy` | `'strict' \| 'advisory'` | `'strict'` | Phase 4 intermediate quality gate policy (`strict` enforces recovery/blocking; `advisory` logs warnings and defers). Final verification gates in Phases 5–7 are always mandatory. |
| `options.rateLimitBackoff.initialDelayMs` | `integer (≥0)` | `60000` | Initial delay in ms when an agent hits a rate limit. |
| `options.rateLimitBackoff.maxDelayMs` | `integer (≥0)` | `7200000` | Maximum backoff delay in ms (also clamps `Retry-After` headers). |
| `options.rateLimitBackoff.backoffMultiplier` | `number (≥1)` | `2` | Exponential backoff multiplier for consecutive rate-limit hits. |
| `options.rateLimitBackoff.maxInfraRetries` | `integer (≥0)` | `10` | Max transient rate-limit/transport retries per invocation (independent of `maxRetriesPerTask`). |
| `options.maxInfraRetries` | `integer (0–10)` | `3` | Max retries for command infrastructure failures (file locks, OOM, disk-full, network, timeout, permissions). |
| `options.commandTimeout` | `integer (≥0)` | `300000` | Timeout in ms for build, test, format, and lint commands (`0` = fall back to `agentBackend.timeout`). |

#### KB Indexing (`options.kbIndex`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.kbIndex.logLevel` | `'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` | `'debug'` | Structured NDJSON log level for `LoreHttpServer` (`logs/runtime/lore.log`). |
| `options.kbIndex.lsp.enabled` | `false` | `false` | Marker confirming Phase 0 is structural SCIP-only; LSP cannot be enabled. |
| `options.kbIndex.execution.allowSubprocessExecution` | `boolean` | `false` | Host authorization to launch built-in SCIP indexers. Required for native indexing. |
| `options.kbIndex.execution.allowBuildExecution` | `boolean` | `false` | Separate authorization for configure/build tools that generate a compilation database. |
| `options.kbIndex.execution.allowCustomIndexerCommands` | `boolean` | `false` | Separate authorization for custom SCIP commands and arguments. |
| `options.kbIndex.execution.allowCustomLspCommands` | `boolean` | `false` | Separate authorization for custom LSP commands (LSP remains disabled in Phase 0). |
| `options.kbIndex.execution.allowAutoInstall` | `boolean` | `false` | Separate authorization for automatic indexer installation. |
| `options.kbIndex.execution.allowedCwdRoots` | `string[]` | `[]` | Additional operator-approved command roots, resolved relative to the config file. |
| `options.kbIndex.validation` | `object` | migration-grade defaults | Host-owned certification requirements (`profile: 'migration-grade'`, `requiredGlobs`, `requiredSymbols`, `requiredCalls`, `thresholds`, `languages`, `failOnWarnings`, `maxBaselineAgeSeconds`, `maxDirtyFiles`). |
| `options.kbIndex.embeddings.enabled` | `boolean` | `false` | Enable vector embeddings for semantic search (requires Python + `sentence-transformers`; initialization failure is fatal). |
| `options.kbIndex.embeddings.model` | `string` | `'Qwen/Qwen3-Embedding-0.6B'` | HuggingFace model name compatible with `sentence-transformers`. |
| `options.kbIndex.embeddings.pythonBin` | `string` | `'python3'` | Path to the Python binary with `sentence-transformers` installed. |
| `options.kbIndex.server.maxRequestBytes` | `integer (≥1)` | `4194304` | Maximum buffered MCP POST body size (4 MiB). |
| `options.kbIndex.server.sessionIdleTimeoutMs` | `integer (≥0)` | `600000` | Evict idle MCP sessions after this duration (`0` disables expiry). |
| `options.kbIndex.server.sessionSweepIntervalMs` | `integer (≥0)` | `30000` | Idle-session scan interval (`0` disables scanning). |
| `options.kbIndex.server.maxSessions` | `integer (≥1)` | `max(256, maxParallelAgents × 32)` | Maximum retained MCP sessions (`256` schema default when `server` is specified). |
| `options.kbIndex.server.stopTimeoutMs` | `integer (≥1)` | `5000` | Shutdown timeout for sessions and the HTTP server. |

**Trust boundary & KB certification:**

- `migration.config.json` is the trusted operator boundary for `source.languages`, source globs, validation rules, and execution grants; a repository-owned `.lore.config` cannot widen scope or authorize execution.
- Secondary execution grants (`allowBuildExecution`, `allowCustomIndexerCommands`, `allowAutoInstall`) do not authorize spawning an indexer process on their own — `allowSubprocessExecution` must also be `true`.
- Certified KBs carry an AAMF **v3 fingerprint** (`aamf_index_fingerprint_v3`) over the Lore version, source content and Git revision, walker/scope selection, validation requirements, embeddings, execution policy, compilation database, and compiler/indexer executable identities.
- Matching KBs are revalidated with the exact same walker, branch, scope, and policy before reuse. Rebuilds run in a candidate database and are atomically promoted only after certification passes, preserving the previous valid KB on failure (even when `reuseKb` is `false`).
- Git revision checks apply to repository roots (including worktrees and submodules) and committed subtrees; extracted, untracked, or ignored source directories are still content-fingerprinted without inheriting an enclosing repo's `HEAD`.

#### Git Automation (`options.git`)

AAMF publishes commits only after a transaction is durably accepted in its shadow-Git journal, staging only the accepted change set.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.git.enabled` | `boolean` | `true` | Enable automatic Git init and commit publication in `target.outputPath`. |
| `options.git.autoInit` | `boolean` | `true` | Initialize a Git repository in `target.outputPath` if one does not exist. |
| `options.git.commitPerTask` | `boolean` | `true` | Commit after each accepted Phase 4 task (`per-task` mode) or epoch (`sync-epoch` mode). |
| `options.git.allowEmptyTaskCommits` | `boolean` | `true` | Allow empty commits when an accepted task produces no file diffs. |
| `options.git.authorName` | `string` | `'AAMF Migration Bot'` | Fallback Git author name when repository identity is unset. |
| `options.git.authorEmail` | `string` | `'aamf@local.invalid'` | Fallback Git author email when repository identity is unset. |

#### Interface Contracts (`options.interfaceContracts`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.interfaceContracts.enabled` | `boolean` | `false` | Enable optional Phase 3.5 compiled per-unit target interface contracts (`interface-contract-designer`) after target scaffolding. Compiles public types, error enums, traits/interfaces, and module paths per compilation unit in topological order, persists `artifacts/planning/interface-contracts.{json,md}`, and threads `interface-contracts.md` into Phase 4 contexts. |

#### Idiomatic Refactor (`options.idiomaticRefactor`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.idiomaticRefactor.enabled` | `boolean` | `false` | Enable optional Phase 7 idiomatic review, planning, and refactoring. |
| `options.idiomaticRefactor.maxIterations` | `integer (≥0)` | `2` | Maximum review-plan-refactor cycles (`0` = unlimited). |

#### Agent Backend (`agentBackend`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `agentBackend.runtime` | `'copilot' \| 'claude-code'` | `'copilot'` | Agent CLI backend to invoke. |
| `agentBackend.cliCommand` | `string` | `'copilot'` or `'claude'` | Path or binary name for the selected CLI. |
| `agentBackend.timeout` | `integer` | `300000` | Default per-agent invocation timeout in ms (5 minutes). |
| `agentBackend.phaseTimeouts` | `Record<number, integer>` | — | Per-phase timeout overrides in ms, keyed by phase number (`0`–`8`). |
| `agentBackend.effort` | `'none' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | — | Copilot CLI reasoning effort level (`--effort`). Only applies when `runtime` is `'copilot'`. |
| `agentBackend.context` | `string` | — | Copilot CLI context mode (`--context`), such as `long_context`. Only applies when `runtime` is `'copilot'`. |

#### Environment (`environment`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `environment.inheritShellPath` | `boolean` | `true` | Resolve `$PATH` from a login shell at startup. |
| `environment.shell` | `string` | `$SHELL` or `/bin/sh` | Shell binary used for login-`$PATH` resolution. |
| `environment.extraPath` | `string[]` | `[]` | Directories prepended to `$PATH` for agent and build/test subprocesses (supports `~` expansion; takes priority over login shell `$PATH`). |

---

## CLI Reference

```bash
# Deterministic $0 pre-flight readiness check (source, CLI, toolchain, Phase 0/1 indexing & cost forecast)
npx aamf preflight -c migration.config.json [--json] [--skip-index] [--log-level warn]

# Run a migration
npx aamf migrate -c migration.config.json \
  [--resume] \
  [--dry-run] \
  [--phase <0-8>] \
  [--from-phase <0-8>] \
  [--log-level debug|info|warn|error]

# Show current migration status
npx aamf status -c migration.config.json

# Reset checkpoint execution state (never deletes source, target, or artifact files)
npx aamf reset -c migration.config.json [--phase <0-8>]
```

- `--phase N` runs up to and including phase `N` (`0`–`8`).
- `--from-phase N` loads the existing checkpoint, invalidates phases `N..8`, and restarts from phase `N` while preserving earlier phases. Must be `<= --phase` when both are specified.
- `preflight` exits `0` when ready and `1` otherwise, and writes `artifacts/preflight-report.json`. Pass `--skip-index` to check source/CLI/toolchain readiness without running Lore indexing.

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| **Config validation errors** | Verify field names and types against the schema reference above, or run `npx aamf migrate -c migration.config.json --dry-run`. |
| **Missing CLI or target toolchain** | Run `npx aamf preflight -c migration.config.json --skip-index` and add missing binary directories to `environment.extraPath`. |
| **Agent timeout** | Increase `agentBackend.timeout` or set per-phase overrides in `agentBackend.phaseTimeouts`. |
| **Build/test command hung** | Adjust `options.commandTimeout` (separate from `agentBackend.timeout`). |
| **Budget exceeded** | Raise `options.tokenBudget` and continue with `--resume`. |
| **Active run lock error** | Confirm no other AAMF process is running against the same project or `target.outputPath`; stale locks from dead PIDs are cleaned up automatically on the same host. |
| **Checkpoint corruption** | The runtime automatically falls back to `state/checkpoint.backup.json`. If both are corrupted, run `npx aamf reset -c migration.config.json` and restart. |
| **Rate limits or infrastructure errors** | Rate limits/transport errors retry via `options.rateLimitBackoff`; command infra errors (file-lock, OOM, network, permissions) retry via `options.maxInfraRetries` without consuming `maxRetriesPerTask`. |
| **KB index rebuilds or validation fails** | Check `options.kbIndex.execution.allowSubprocessExecution` and `logs/runtime/lore.log`. AAMF automatically rebuilds Phase 0 whenever the v3 fingerprint changes and preserves the prior valid KB if a rebuild fails. |

---

## Development

Run all commands from the repository root on Node.js 24:

```bash
npm run dev -- migrate -c path/to/config.json   # Run via tsx without building
npm run build                                   # Compile TypeScript to dist/
npm run typecheck                               # Check production & test tsconfigs
npm run lint:static                             # Type-aware oxlint across src/ and tests/
npm run lint                                    # typecheck + lint:static
npm test                                        # Run unit & integration test suite
npm run test:watch                              # Run Vitest in watch mode
npm run ci:local                                # Full local CI gate (lint + build + CLI smoke + coverage)
npm run hooks:install                           # Enable .githooks/pre-push (runs npm run ci:prepush)
```

Optional gated test suites:

- `npm run test:zstd-scip` — Native `scip-clang` indexing test against the zstd C fixture
- `npm run test:cli-compat` — Live Copilot CLI compatibility verification (`AAMF_CLI_COMPAT=1`)
- `AAMF_E2E=1 npx vitest run ...` — Live/paid end-to-end migration suites under `tests/e2e/`

Deterministic compiled simulations and crash/resume scenarios run concurrently in
the default suite, including within a single worker. Each scenario owns its
workspaces, runtime instances, cleanup, and network-request observations.
Crash injection uses the runtime's `createTargetChanges` factory rather than
prototype spies. Each migration run owns a subprocess scope: cancellation and
cleanup terminate only that run's commands and agent invocations.

Test fixtures disable retry backoff while retry-specific tests cover delay
behavior. Generated target tests run in a single dedicated Node test-runner
process, without an extra process per generated file. Use
`--maxConcurrency=1` to compare serial scheduling and
`--sequence.shuffle --sequence.seed=<number>` to check order independence.

## Coverage

Run coverage locally from the repository root:

```bash
npx vitest run --coverage
```

Vitest (`v8` provider, `text` + `lcov` reporters) enforces the following minimum thresholds in CI:

| Scope | Lines | Branches | Functions | Statements |
|-------|-------|----------|-----------|------------|
| Global | 90% | 76% | 90% | 89% |
| `src/core/**/*.ts` | 90% | 76% | 88% | 89% |
| `src/flow/**/*.ts` | 88% | 72% | 90% | 86% |
| `src/core/agent-launcher.ts` | 92% | 78% | 90% | 90% |
| `src/core/checkpoint.ts` | 90% | 78% | 86% | 88% |
| `src/flow/steps/kb-{indexing,fingerprint}.ts` | 88% | 71% | 82% | 86% |
| `src/flow/steps/migration.ts` | 82% | 65% | 90% | 80% |

## License

MIT
