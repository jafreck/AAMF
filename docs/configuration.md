# AAMF Runtime

The AAMF runtime is the execution harness for the Autonomous Agent Migration Framework. It provides process management, checkpointing, parallelism, budget tracking, observability, and progress reporting — orchestrating AI agents to migrate large codebases between languages and frameworks.

## Prerequisites

- **Node.js 24+** (the repository pins Node 24 in `.nvmrc`)
- An authenticated Copilot CLI or Claude Code installation on `PATH`
- No custom-agent definitions or CLI agent directory are required; AAMF bundles its scenario templates

## Installation

```bash
cd runtime
npm install
npm run build
```

## Configuration

Create a `migration.config.json` file in your project root. Below is a full reference with all available fields.

### Example Config

```json
{
  "projectName": "my-migration",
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
    "testCommand": "npm test"
  },
  "options": {
    "maxParallelAgents": 3,
    "maxRetriesPerTask": 3,
    "maxLinesPerTask": 500,
    "tokenBudget": 2000000,
    "dryRun": false,
    "resume": false,
    "executionMode": "sync-epoch",
    "epochControl": {
      "levelsPerSync": 2,
      "testEveryNEpochs": 2,
      "preferCompilationUnitClosure": true,
      "maxConvergenceIterations": 3
    },
    "qualityPolicy": "strict",
    "maxInfraRetries": 3,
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
  "agentBackend": {
    "runtime": "copilot",
    "cliCommand": "copilot",
    "effort": "max",
    "context": "long_context",
    "timeout": 300000
  }
}
```

### Field Reference

#### Root

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `projectName` | `string` | *required* | Unique identifier for this migration (kebab-case). Used for checkpoint and log directories. |
| `models.default` | `string` | — | Baseline model used for all invocations unless a routing or failure-recovery override applies. |
| `models.failureRecovery` | `string` | — | Model used for transient-retry recovery and `parity-failure-resolver`. |

#### Source

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `source.path` | `string` | *required* | Relative or absolute path to the source codebase. |
| `source.language` | `string` | *required* | Source language (e.g. `python`, `java`, `c`, `ruby`). |
| `source.branch` | `string` | `'main'` | Branch identity persisted in the Lore baseline and repeated during validation. |
| `source.languages` | `string[]` | `[source.language]` | Lore language names allowed in the source SCIP scope. This is independent of `target.language`. |
| `source.includePatterns` | `string[]` | `['**/*']` | Source globs intersected with the walker and SCIP scope. Scope cannot expand this selection. |
| `source.entryPoints` | `string[]` | — | List of top-level entry files to begin analysis from. |
| `source.excludePatterns` | `string[]` | `['node_modules', '.git', 'dist', 'build', '__pycache__']` | Glob patterns to exclude from scanning. |

#### Target

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `target.language` | `string` | *required* | Target language for the migrated codebase. |
| `target.framework` | `string` | — | Target framework (e.g. `express`, `actix-web`, `spring`). |
| `target.outputPath` | `string` | *required* | Directory where migrated code is written. |
| `target.buildCommand` | `string` | — | Command the runtime executes to verify the build succeeds. |
| `target.testCommand` | `string` | — | Command the runtime executes to run tests. |
| `target.unitBuildCommand` | `string` | — | Optional unit-scoped build command for per-task Phase 4 verification. Supports `{unit}` and `{unitPath}` placeholders; falls back to `target.buildCommand`. |
| `target.unitTestCommand` | `string` | — | Optional unit-scoped test command for per-task Phase 4 verification. Supports `{unit}` and `{unitPath}` placeholders; falls back to `target.testCommand`. |

#### Options

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.maxParallelAgents` | `integer (1–10)` | `3` | Maximum number of agent processes to run concurrently. |
| `options.maxRetriesPerTask` | `integer (1–5)` | `3` | How many times to retry a failed agent task before escalating. |
| `options.maxLinesPerTask` | `integer` | `500` | Maximum lines per migration task chunk. |
| `options.tokenBudget` | `integer` | — | Total token budget across all LLM calls. |
| `options.dryRun` | `boolean` | `false` | Validate config and plan work without executing agents. |
| `options.resume` | `boolean` | `false` | Resume from the last checkpoint instead of starting fresh. |
| `options.invocationDelayMs` | `integer (≥0)` | `0` | Delay in ms between agent invocations. |
| `options.buildConcurrency` | `integer (0–10)` | `1` | Max concurrent build/test commands. 0 = uses `maxParallelAgents`. |
| `options.executionMode` | `'per-task' \| 'sync-epoch'` | `'sync-epoch'` | Phase 4 validation & transaction policy (`sync-epoch` is throughput-oriented with parallel generation inside an epoch transaction; `per-task` runs serial task transactions for fine-grained debugging). |
| `options.epochControl.levelsPerSync` | `integer (1–10)` | `2` | Topological levels merged per sync-epoch (`1` for per-level validation). |
| `options.epochControl.testEveryNEpochs` | `integer (≥1)` | `2` | Run full tests every N epochs (`1` to test every epoch; final epoch always runs tests). |
| `options.epochControl.preferCompilationUnitClosure` | `boolean` | `true` | Expand epoch boundaries to keep compilation units intact when dependency order allows (`false` for strict level barriers). |
| `options.epochControl.maxConvergenceIterations` | `integer (≥0)` | `3` | Max validation/fix iterations per epoch before halting. `0` = unlimited. |
| `options.qualityPolicy` | `'strict' \| 'advisory'` | `'strict'` | Quality gating policy for Phase 4 intermediate checks (`strict` enforces per-task build/lint/test/parity recovery; `advisory` warns and defers intermediate checks). Final verification gates in Phases 5–7 are always mandatory. |
| `options.maxInfraRetries` | `integer (0–10)` | `3` | Max retries for infrastructure errors (OOM, network, etc.). Does not consume `maxRetriesPerTask`. |

#### KB Indexing (Phase 0)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.kbIndex.logLevel` | `'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` | `'debug'` | Lore index/server logging level. KB indexing always runs in Phase 0. |
| `options.kbIndex.lsp.enabled` | `false` | `false` | Documents that migration indexing is structural-only. LSP fallback cannot be enabled. |
| `options.kbIndex.execution.allowSubprocessExecution` | `boolean` | `false` | Host authorization to start built-in SCIP indexers. Required for native indexing. |
| `options.kbIndex.execution.allowBuildExecution` | `boolean` | `false` | Separate host authorization for configure/build tools that generate a compdb. |
| `options.kbIndex.execution.allowCustomIndexerCommands` | `boolean` | `false` | Separate host authorization for custom SCIP commands and arguments. |
| `options.kbIndex.execution.allowCustomLspCommands` | `boolean` | `false` | Separate host authorization for custom LSP commands; LSP remains disabled in Phase 0. |
| `options.kbIndex.execution.allowAutoInstall` | `boolean` | `false` | Separate host authorization for indexer installation. |
| `options.kbIndex.execution.allowedCwdRoots` | `string[]` | `[]` | Additional operator-approved command roots, resolved relative to the migration config. |
| `options.kbIndex.validation` | `object` | migration-grade defaults | Targeted required globs, symbols, calls, language thresholds, and warning policy. `profile` cannot be downgraded. |
| `options.kbIndex.embeddings.enabled` | `boolean` | `false` | Enable embedding-based semantic search (requires Python + sentence-transformers). |
| `options.kbIndex.embeddings.model` | `string` | `'Qwen/Qwen3-Embedding-0.6B'` | Sentence-transformers model for embeddings. |
| `options.kbIndex.embeddings.pythonBin` | `string` | `'python3'` | Path to Python binary. |
| `options.kbIndex.server.maxRequestBytes` | `integer` | `4194304` | Maximum buffered MCP POST body size. |
| `options.kbIndex.server.sessionIdleTimeoutMs` | `integer` | `1800000` | Evict abandoned sessions after this idle period; `0` disables expiry. |
| `options.kbIndex.server.sessionSweepIntervalMs` | `integer` | `60000` | Idle-session scan interval; `0` disables scanning. |
| `options.kbIndex.server.maxSessions` | `integer` | `64` | Maximum retained MCP sessions. |
| `options.kbIndex.server.stopTimeoutMs` | `integer` | `5000` | Bound for session and server shutdown. |

The migration config is the trusted operator boundary for `source.languages`,
source globs, validation facts, and execution grants. A repository-owned
`.lore.config` cannot expand this scope or grant execution. AAMF passes the same
walker, branch, SCIP scope, and policy to index creation and every reuse/resume
validation.

Build execution, custom commands, and installation are additional permissions;
none authorizes an indexer process by itself. Set `allowSubprocessExecution`
too when that process launch is intended. AAMF rejects an effective Lore policy
that widens process execution from one of the secondary grants. When embeddings
are configured, provider initialization failure is fatal rather than silently
producing a differently configured KB.

Reusable KBs carry an AAMF v3 identity over the installed Lore version, source content and Git
revision, walker and scope selection, validation requirements, embeddings,
execution policy, compilation database, and compiler/indexer executable content
identities. Schema compatibility alone is insufficient. Immutable source,
revision, configuration, and non-generated tool inputs must match before and
after indexing. Explicitly authorized compdb generation and indexer installation
may add their generated identities; AAMF then stabilizes the complete identity
around validation. A matching KB is revalidated before reuse, and replacements
are built in a candidate database so failure leaves the last valid KB intact.
Fresh runs retain that rollback baseline even when `reuseKb` is false; disabling
reuse forces a certified rebuild but does not delete the previous KB first.

Git revision checks apply to source repository roots (including worktrees and
submodules) and source directories that are committed subtrees of a repository.
Extracted, untracked, or ignored source directories do not inherit an enclosing
repository's `HEAD`; their content and indexing inputs are still fingerprinted.
Committed subtrees retain the owning repository's strict revision checks.
Older cache identities, including v2, require a certified Phase 0 rebuild before
reuse or resume. AAMF does not relabel them or bypass validation.

#### Model Policy

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `models.routing.enabled` | `boolean` | `false` | Enable automatic model tier escalation. |
| `models.routing.heavy` | `string` | — | Model for heavy-tier tasks. |
| `models.routing.critical` | `string` | — | Model for critical-tier tasks. |
| `models.routing.heavyThreshold` | `integer (0–100)` | `40` | Complexity score threshold for heavy tier. |
| `models.routing.criticalThreshold` | `integer (0–100)` | `70` | Complexity score threshold for critical tier. |
| `models.routing.criticalAgents` | `string[]` | — | Agent names that always use the critical model. |
| `models.routing.criticalTaskPatterns` | `string[]` | — | Task ID patterns that always use the critical model. |
| `models.routing.maxEscalatedTasks` | `integer (≥0)` | `0` | Max tasks routed above the baseline model. 0 = unlimited. |
| `models.routing.maxEscalationCostUsd` | `number (≥0)` | `0` | Cost cap for escalated invocations. 0 = unlimited. |
| `models.routing.escalateOnRetryAttempt` | `integer (≥1)` | `2` | Retry attempt number that triggers escalation. |

#### Git Automation

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.git.enabled` | `boolean` | `true` | Enable git commit automation. |
| `options.git.autoInit` | `boolean` | `true` | Auto-initialize a git repo in `target.outputPath`. |
| `options.git.commitPerTask` | `boolean` | `true` | Create a commit after each Phase 4 task completes. |
| `options.git.allowEmptyTaskCommits` | `boolean` | `true` | Allow empty commits for tasks that produce no file changes. |
| `options.git.authorName` | `string` | `'AAMF Migration Bot'` | Git author name. |
| `options.git.authorEmail` | `string` | `'aamf@local.invalid'` | Git author email. |

#### Idiomatic Refactor (Phase 7)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `options.idiomaticRefactor.enabled` | `boolean` | `false` | Enable the optional idiomatic refactor phase. |
| `options.idiomaticRefactor.maxIterations` | `integer (≥0)` | `2` | Max review-and-refactor cycles. `0` = unlimited. |

#### Agent Backend

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `agentBackend.runtime` | `'copilot' \| 'claude-code'` | `'copilot'` | Which agent CLI to use for invocations. |
| `agentBackend.cliCommand` | `string` | `'copilot'` or `'claude'` | Path or name of the selected CLI binary. |
| `agentBackend.timeout` | `integer` | `300000` | Per-agent invocation timeout in ms (5 minutes). |
| `agentBackend.phaseTimeouts` | `Record<number, integer>` | — | Per-phase timeout overrides in ms, keyed by phase number. |
| `agentBackend.effort` | `'none' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | — | Copilot reasoning effort level passed through `--effort`. |
| `agentBackend.context` | `string` | — | Copilot context mode passed through `--context`, such as `long_context`. |

#### Environment

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `environment.inheritShellPath` | `boolean` | `true` | Inherit `$PATH` from the user's shell. |
| `environment.shell` | `string` | — | Shell to use for child processes (falls back to `$SHELL` then `/bin/sh`). |
| `environment.extraPath` | `string[]` | `[]` | Additional directories to prepend to `$PATH` in agent processes. |

## Usage

```bash
# Run a full migration
npx aamf migrate -c migration.config.json

# Resume from the last checkpoint
npx aamf migrate -c migration.config.json --resume

# Validate configuration without executing (dry run)
npx aamf migrate -c migration.config.json --dry-run

# Run a specific phase only
npx aamf migrate -c migration.config.json --phase 4

# Set log level (default: info)
npx aamf migrate -c migration.config.json --log-level debug

# Show current migration status
npx aamf status -c migration.config.json

# Reset all migration state
npx aamf reset -c migration.config.json

# Reset from a specific phase onward
npx aamf reset -c migration.config.json --phase 4

# Build the KB index from source
npx aamf index build --root ./legacy-app --db ./kb.db

# Incrementally update KB index for specific files
npx aamf index update --root ./legacy-app --db ./kb.db src/changed-file.py

# Start a standalone KB MCP server (via Lore)
npx lore mcp --db ./kb.db --http
```

## Architecture

### Migration Phases

The runtime executes migration as a sequence of **9 phases** (0–8), each driven by one or more specialized agents:

| Phase | Name | Description |
|-------|------|-------------|
| 0 | **KB Indexing** | Builds a SQLite knowledge-base index from the source codebase using `@jafreck/lore` (SCIP + optional embeddings). Starts an HTTP MCP server (`LoreHttpServer`) for downstream agent access. |
| 1 | **Task Graph Construction** | Builds a deterministic call-graph: SCC contraction → greedy merge → topologically-sorted task list. |
| 2 | **Knowledge Base Construction** | Extracts patterns, idioms, and domain knowledge from the source code into a structured knowledge base that downstream agents reference. |
| 3 | **Migration Planning** | Produces an ordered task list — module groups decomposed into granular tasks with dependency ordering. Optionally invokes adjudication for competing strategies. |
| 4 | **Iterative Migration** | The main execution loop. Supports `sync-epoch` and serial `per-task` transaction policies with migration/validation cycles, infrastructure error classification, failure adjudication, model routing, and shadow-Git transactions with optional Git publication. |
| 5 | **Final Parity Verification** | Compares the migrated codebase against the source to verify functional equivalence, with loopback fix capability. |
| 6 | **E2E Testing & Documentation** | Generates end-to-end tests and migration documentation. |
| 7 | **Idiomatic Refactor** *(optional)* | Reviews migrated code for non-idiomatic patterns and applies targeted refactoring with git commits. |
| 8 | **Completion** | Finalizes artifacts, writes the summary report, generates the observability report, and cleans up. |

Execution order is 0→1→2→3→4→5→6→7→8. Phase 7 requires `idiomaticRefactor.enabled`.

### Runtime ↔ Agent Boundary

The runtime and agents have a strict separation of concerns:

- **Runtime** manages process lifecycle, file I/O, checkpointing, token budget enforcement, parallel execution, retry logic, model routing, git automation, observability, and progress reporting.
- **Scenarios** perform all reasoning — code analysis, planning decisions, code generation, and verification. AAMF compiles active bundled templates and canonical output schemas into an immutable in-memory prompt catalog at startup.
- **Prompt delivery** is backend-specific: Copilot receives stable instructions plus the dynamic invocation request in `-p`; Claude Code receives stable instructions with `--append-system-prompt` and the dynamic request in `-p`.
- **Capabilities** are backend-neutral registry values translated into CLI built-in tool availability, unattended permissions, delegation denials, and AAMF Lore MCP permissions.
- **Communication** is file-based IPC only. The runtime writes context files to disk, launches an agent, and reads the agent's output files when it exits. Agent stdout/stderr is streamed live to `.live.log` files. There are no sockets, no shared memory, and no streaming protocols between runtime and agents.
- **KB Access** uses the Model Context Protocol (MCP). When Phase 0 is enabled, the runtime runs an in-process HTTP MCP server that agents connect to for knowledge-base queries.

### Phase 4 Execution Modes

Phase 4 supports two scheduler strategies:

- **`sync-epoch` (default):** throughput-oriented policy. Runs parallel non-overlapping generation batches inside an epoch transaction, followed by an exclusive quiescent barrier for minor repasses, formatting, build/lint/test validation, durable acceptance, and optional Git publication. Set `levelsPerSync: 1`, `testEveryNEpochs: 1`, and `preferCompilationUnitClosure: false` for per-level barrier validation.
- **`per-task`:** fine-grained execution/debugging policy. Runs one serial transaction and validation boundary per task against the shared target working tree.

In `sync-epoch` mode, each epoch lifecycle is:

1. **Snapshot** — capture the managed baseline tree into AAMF's private shadow-Git store.
2. **Parallel generation** — run non-overlapping task batches inside the epoch transaction.
3. **Exclusive barrier & validation** — after generation quiesces, run speculative minor repasses, formatting, build/lint, and tests (every `testEveryNEpochs` epochs and on the final epoch).
4. **Convergence (if needed)** — recover failed validation and re-validate until convergence or `epochControl.maxConvergenceIterations` is reached (`0` = unlimited).
5. **Durable acceptance & optional publication** — durably accept the validated tree, optionally publish a commit containing only the accepted change set, checkpoint completion, and release the journal.

When migration/parity retries are exhausted, Phase 4 invokes `parity-failure-resolver` and applies the recovery outcome:

- `fixed`: rerun targeted verifier checks after applying the adjudicated fix path.
- `false_positive`: persist waiver/fingerprint evidence and unblock without repeating the identical parity failure loop.
- `real_gap`: force remediation work before a task can complete.
- `inconclusive`: preserve strict retry/block behavior.

Infrastructure errors (file-lock, OOM, disk-full, network, timeout, permission) are classified and retried separately via `maxInfraRetries` without consuming agent-level retry attempts.

## Progress Tracking

The runtime writes several artifacts to track migration progress:

- **`reports/progress.md`** — Human-readable progress report with phase table, task status, token usage, wave lifecycle data, and timestamped event log.
- **`state/checkpoint.json`** — Machine-readable snapshot of migration state, enabling `--resume` (with `state/checkpoint.backup.json` backup).
- **Per-agent logs** — Each agent invocation writes stdout/stderr to `logs/agents/{agent}/{taskId}/...` with live-streamed `.live.log` files.
- **Command logs** — Build/test command output is written to `logs/commands/{build|test}/...`.
- **`logs/runtime/migration.log`** — Unified log of all runtime events (phase transitions, task completions, errors, timing).
- **`metrics/invocations.jsonl`** — Append-only per-invocation metrics log.
- **`metrics/summary.json`** — Aggregate metrics snapshot.
- **`reports/observability/index.md`** — Post-run observability report with Mermaid Gantt timeline, cost breakdown, retry analysis, and wave efficiency metrics.

## Artifact Retention

AAMF always retains migration state and output. It never automatically removes
`.aamf/migration/{projectName}/` or `target.outputPath`. Retaining the runtime
directory is required for `--resume`; retaining the target directory preserves
the migration deliverable. Cleanup is the user's responsibility. The
`aamf reset` command resets checkpoint execution state and does not delete the
target codebase.

| Directories affected | Description |
|----------------------|-------------|
| `.aamf/migration/{projectName}/` | State, progress, logs, knowledge base, metrics, and planning artifacts |
| `target.outputPath` | Migrated output code |

## Troubleshooting

| Problem | Solution |
|---------|----------|
| **Config validation errors** | Check field names and types against the schema reference above. Run with `--dry-run` to validate without executing. |
| **Agent timeout** | Increase `agentBackend.timeout` in your config. Use `agentBackend.phaseTimeouts` for per-phase overrides. Large files may need 600000 ms or more. |
| **Budget exceeded** | Raise `options.tokenBudget` or resume from the last checkpoint with `--resume` after increasing the budget. |
| **Checkpoint corruption** | The runtime automatically falls back to the most recent backup checkpoint. If both are corrupted, use `npx aamf reset` and restart. |
| **CLI argument failure** | Verify the selected CLI supports AAMF's documented prompt, JSON output, tool-policy, and MCP flags. |
| **Infrastructure errors** | File-lock, OOM, network, and permission errors are classified as infrastructure failures and retried separately (up to `maxInfraRetries`). |
| **KB index stale** | The runtime computes a source fingerprint and automatically rebuilds Phase 0 when sources change. Or run `npx aamf index build` manually. |

## Structured Scenario Output

Every scenario response must end with a fenced `aamf-json` block. The launcher extracts the last block from reconstructed assistant text, parses its JSON, and validates it with the scenario's canonical Zod schema. A malformed or schema-invalid block makes the invocation fail; raw Copilot JSONL or Claude JSON output remains in the invocation log for auditing.

The base contract requires `status` (`completed`, `failed`, or `needs-review`) and supports task, output-file, notes, and token fields. Scenario-specific fields such as parity issues, final fixes, or idiomatic tasks are appended by `AGENT_REGISTRY` and included verbatim in the compiled instructions.

### Scenario Template Authors

Templates under `agents/templates/` must end responses with a fenced `aamf-json` block. The prompt catalog appends the registry's canonical output JSON Schema, and the launcher validates the extracted value with the scenario's Zod schema. Templates must not contain provider front matter or instructions to launch another AAMF scenario.

## Project Structure

```
runtime/src/
├── index.ts                          # CLI entry point (commander)
├── agents/
│   ├── context-builder.ts            # Assembles file-based context for agent invocations
│   ├── result-parser.ts              # Parses structured output from agent responses
│   └── types.ts                      # Scenario and migration type definitions (13 live scenarios)
├── budget/
│   ├── cost-estimator.ts             # USD cost estimation (48 models across Claude, Gemini, OpenAI)
│   └── token-tracker.ts              # Tracks cumulative token usage against budget
├── config/
│   ├── loader.ts                     # Reads and validates migration.config.json
│   └── schema.ts                     # Zod schemas for configuration validation
├── core/
│   ├── agent-launcher.ts             # Spawns agent subprocesses with live stdout/stderr streaming
│   ├── checkpoint.ts                 # Saves and restores migration state with deterministic resume
│   ├── kb-server-process.ts          # Manages in-process HTTP MCP server for KB access
│   ├── orchestrator.ts               # Top-level phase sequencing and coordination (~3500 lines)
│   ├── phase-registry.ts             # Maps phase numbers to handler implementations (9 phases)
│   ├── progress.ts                   # Writes progress.md and status updates
│   ├── runtime-paths.ts              # Canonical artifact directory builder (32 named paths)
│   └── runtime.ts                    # Core runtime initialization and shutdown
├── execution/
│   ├── parallel-executor.ts          # Runs tasks concurrently up to maxParallelAgents
│   ├── retry.ts                      # Retry with backoff and recovery escalation
│   ├── serial-executor.ts            # Runs tasks sequentially for ordered dependencies
│   └── task-queue.ts                 # Dependency-aware priority queue with topological sort
├── logging/
│   ├── events.ts                     # Structured event definitions
│   └── logger.ts                     # Runtime logger (console + file output)
├── observability/
│   ├── metrics-collector.ts          # Records invocation metrics as JSONL + aggregates
│   └── report-generator.ts           # Generates Markdown observability reports with Gantt charts
└── util/
    ├── fs.ts                         # Atomic writes, ensureDir, JSON helpers
    └── process.ts                    # Child process spawn with timeout + tree kill
```

## Development

```bash
# Run in development mode (tsx, no build step)
npm run dev -- migrate -c path/to/config.json

# Run tests
npm test

# Run tests in watch mode
npm run test:watch

# Lint / typecheck
npm run lint
```

## Coverage

Run coverage locally from the `runtime/` directory:

```bash
npx vitest run --coverage
```

Coverage thresholds are enforced at **90%** for lines, branches, functions, and statements. These thresholds apply globally (not per-file). The CI workflow runs tests with coverage enabled and will fail if any threshold is not met.

## License

MIT
