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
    "lintCommand": "npm run lint",
    "git": {
      "autoInit": true
    }
  },
  "oracle": {
    "captureCommand": "python3 scripts/capture_golden.py",
    "verifyCommand": "npm run verify:golden"
  },
  "agent": {
    "runtime": "copilot",
    "cliCommand": "copilot",
    "model": "claude-sonnet-5.5",
    "effort": "high",
    "context": "long_context",
    "timeout": 300000,
    "byAgent": {
      "migration-planner": { "context": "long_context" },
      "test-writer": { "effort": "medium", "context": null },
      "documentation-writer": { "effort": "low", "context": null },
      "parity-failure-resolver": { "model": "claude-opus-5.5", "effort": "max" }
    },
    "retryEscalation": {
      "model": "claude-opus-5.5",
      "effort": "xhigh",
      "onAttempt": 2
    }
  },
  "kb": {
    "reuse": false,
    "indexTimeout": 300000,
    "execution": {
      "allowSubprocessExecution": true
    }
  },
  "execution": {
    "maxParallelAgents": 3,
    "maxRetriesPerTask": 3,
    "commandInfraRetries": 3,
    "commandTimeout": 300000,
    "tokenBudget": 2000000
  },
  "pipeline": {
    "maxLinesPerTask": 1000,
    "interfaceContracts": {
      "enabled": false
    },
    "migration": {
      "epochs": {
        "levelsPerSync": 2,
        "testEveryNEpochs": 2,
        "maxConvergenceIterations": 3
      }
    },
    "finalParity": {
      "maxIterations": 3
    },
    "idiomaticRefactor": {
      "enabled": false,
      "maxIterations": 2
    }
  }
}
```

All configuration objects use strict validation — unknown or misspelled keys fail fast at load time. Run-mode flags (`--dry-run`, `--resume`) are CLI/runtime options rather than fields in `migration.config.json`.

---

### Field Reference

#### Root

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `projectName` | `string` (`/^[a-z0-9-]+$/`) | *required* | Unique kebab-case identifier for this migration. Used under `.aamf/migration/{projectName}/`. |
| `guidance` | `string[]` | — | Freeform migration directives injected into every agent's context JSON (e.g. prohibited wrapper libraries, native-port constraints). Takes precedence over default heuristics. |
| `policy` | `object` | — | Structured migration policy steering migration posture, FFI rules, API compatibility, waiver enforcement, dependency constraints, and non-functional requirements. |
| `languages` | `Record<string, LanguagePackOverride>` | — | Optional declarative language packs that extend or override built-in target language conventions, or add brand-new languages (extensions, layouts, manifests, barrels, excludes, `.gitignore`, `scaffoldCommand`, and prompt hints) without modifying AAMF source. |

#### Migration Policy (`policy`)

Optional structured contract compiled into scenario prompts, injected into agent contexts, and enforced at runtime. When omitted, defaults preserve AAMF's native-rewrite idiomatic behavior (`style: 'native-rewrite'`, `ffi: 'forbid'`, `apiCompatibility: 'idiomatic'`, `waivers: 'allow-constraint-impossible'`).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `policy.style` | `'native-rewrite' \| 'idiomatic-redesign' \| 'safe-bindings' \| 'incremental-strangler' \| 'framework-upgrade'` | `'native-rewrite'` | High-level migration posture governing generation and parity expectations. |
| `policy.ffi` | `'forbid' \| 'allow-internal' \| 'allow'` | derived from `style` | FFI/wrapper policy. Defaults to `'allow-internal'` for `safe-bindings`, `'allow'` for `incremental-strangler`, and `'forbid'` otherwise. |
| `policy.apiCompatibility` | `'idiomatic' \| 'strict' \| 'contract-defined'` | `'idiomatic'` | Target API surface posture (`idiomatic` adapts signatures naturally, `strict` preserves source API shapes closely, `contract-defined` enforces Phase 3.5 `interface-contracts.md`). |
| `policy.waivers` | `'allow-constraint-impossible' \| 'record-and-report' \| 'disallow'` | `'allow-constraint-impossible'` | Controls whether `parity-failure-resolver` may self-adjudicate constraint-impossible gaps via `scopeReduced: true`. Setting `'disallow'` causes the runtime to reject `scopeReduced: true` waivers in Phases 4 and 5; `'record-and-report'` logs `[WAIVER]` warnings prominently. |
| `policy.prohibitedDependencies` | `string[]` | `[]` | Packages, crates, or libraries explicitly prohibited in the target codebase. |
| `policy.allowedDependencies` | `string[]` | — | Optional allowlist of permitted external dependencies in the target codebase. |
| `policy.nonFunctionalRequirements` | `string[]` | `[]` | Explicit non-functional requirements (latency, memory, zero-`unsafe`, binary format compatibility, etc.) surfaced to migrators and verifiers. |

#### Language Packs (`languages`)

AAMF ships with a unified Language Pack registry (`src/languages/`) covering built-in languages (`rust`, `csharp`, `go`, `typescript`, `javascript`, `python`, `java`, `kotlin`, `swift`, `cpp`, `c`, `ruby`, `php`, `scala`, `elixir`, `haskell`, `zig`, `dart`, `lua`, `r`, `objective-c`) and common aliases (`rs`, `c#`, `cs`, `golang`, `ts`, `js`, `py`, `c++`, `kt`, `rb`, `ex`, `hs`, `flutter`, `objc`, `obj-c`). Add or override any language declaratively under `languages.<id>`:

| Field | Type | Description |
|-------|------|-------------|
| `languages.<id>.aliases` | `string[]` | Alternate names/abbreviations mapped to `<id>`. |
| `languages.<id>.sourceExtension` | `string` | Primary source file extension (e.g. `.zig`, `.nim`). |
| `languages.<id>.usesSrcSubdir` | `boolean` | Whether compilation units project source files under a `src/` subdirectory. |
| `languages.<id>.estimatedLinesPerStub` | `integer (≥1)` | Estimated lines per generated stub signature during SCC splitting. |
| `languages.<id>.manifestNames` | `string[]` | Exact build-manifest filenames protected from task remapping and tracked as root manifests. |
| `languages.<id>.manifestExtensions` | `string[]` | Build-manifest filename extensions (e.g. `.csproj`, `.nimble`). |
| `languages.<id>.unitRootBarrels` | `string[]` | Shared unit-root barrel paths protected from parallel symbol-target contention. |
| `languages.<id>.excludedDirs` | `string[]` | Heavy build/cache directory names skipped by Git tree snapshots. |
| `languages.<id>.buildOutputMarkers` | `Array<{ dir, markerFiles }>` | Conditional build output directories skipped when sibling marker files exist (e.g. `target/` next to `Cargo.toml`). |
| `languages.<id>.targetIndexExcludeGlobs` | `string[]` | Glob patterns excluded from incremental target KB indexing. |
| `languages.<id>.gitignore` | `string` | Language-specific `.gitignore` rules (combined with AAMF's shared OS/editor footer). |
| `languages.<id>.scaffoldCommand` | `string` | Optional external command executed in `target.outputPath` during Phase 3 scaffolding (receives `AAMF_TARGET_PATH`, `AAMF_PROJECT_NAME`, `AAMF_TARGET_LANGUAGE`, and `AAMF_COMPILATION_UNITS_FILE`). Checked on `PATH` during `preflight`. |
| `languages.<id>.promptHints` | `{ compilationUnitExample?, testPlacement?, idiomsNote?, moduleLayoutNote?, stubSyntax? }` | Concise target-language conventions compiled into `migration-planner`, `interface-contract-designer`, `code-migrator`, `test-writer`, `final-parity-checker`, and `idiomatic-reviewer` prompts. |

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
| `target.unitBuildCommand` | `string` | — | Optional compilation-unit-scoped build command for Phase 3.5 contract verification and Phase 4 verification. Supports `{unit}` (resolved via the target Language Pack from the unit's manifest when present, e.g. `[package].name` in `Cargo.toml`, `name` in `package.json`, or `[project].name` in `pyproject.toml`, falling back to the compilation unit ID) and `{unitPath}` placeholders; falls back to `target.buildCommand`. |
| `target.unitTestCommand` | `string` | — | Optional compilation-unit-scoped test command for Phase 4 verification. Supports `{unit}` (resolved via the target Language Pack from the unit's manifest when present, e.g. `[package].name` in `Cargo.toml`, `name` in `package.json`, or `[project].name` in `pyproject.toml`, falling back to the compilation unit ID) and `{unitPath}` placeholders; falls back to `target.testCommand`. |
| `target.unitLintCommand` | `string` | — | Optional compilation-unit-scoped strict linter command run in Phase 4 when a compilation unit completes while other units remain incomplete. Supports `{unit}` and `{unitPath}` placeholders; when omitted, the target Language Pack derives a unit-scoped strict lint command from `target.lintCommand` when supported (e.g. replacing `--workspace` with `-p <crate>` for `cargo clippy`). |
| `target.formatCommand` | `string` | — | Optional formatter command run before build/lint checks. |
| `target.lintCommand` | `string` | — | Optional linter command run after build checks. During intermediate Phase 4 epochs where compilation units remain incomplete, the target Language Pack may relax expected bottom-up dead-code diagnostics (e.g. appending `-A dead_code` to `cargo clippy`) while strictly linting newly completed units and running unmodified strict linting once all units complete and in Phases 5–7. |
| `target.git.autoInit` | `boolean` | `true` | Initialize a Git repository in `target.outputPath` if one does not exist. |
| `target.git.authorName` | `string` | `'AAMF Migration Bot'` | Fallback Git author name when repository identity is unset. |
| `target.git.authorEmail` | `string` | `'aamf@local.invalid'` | Fallback Git author email when repository identity is unset. |

#### Executable Oracle (`oracle`)

Optional golden, policy, compilation-unit milestone, and differential verification commands that ground migration parity in real legacy-vs-target execution. Oracle commands receive `AAMF_SOURCE_PATH`, `AAMF_TARGET_PATH`, and `AAMF_ORACLE_DIR` (`.aamf/migration/{projectName}/artifacts/oracle`) in their environment; `unitVerifyCommands` entries also receive `AAMF_UNIT_ID`.

Whole-target oracle verification (`policyCommand`, `verifyCommand`, `differentialCommand`) runs at the end of Phase 5 and again at the end of Phase 7 when `pipeline.idiomaticRefactor.enabled` is `true`. After any oracle recovery fix, mandatory `buildCommand`, `lintCommand`, and `testCommand` verification gates are re-run before the recovery transaction is accepted.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `oracle.captureCommand` | `string` | — | Command executed in `source.path` at the end of Phase 1 to capture golden fixtures/vectors. |
| `oracle.policyCommand` | `string` | — | Deterministic policy check command executed in `target.outputPath` during every oracle verification pass (e.g., forbidding `unsafe` Rust or FFI/wrapper dependencies). |
| `oracle.verifyCommand` | `string` | — | Command executed in `target.outputPath` at the end of Phase 5 (and post-Phase-7) to verify migrated code against golden fixtures. |
| `oracle.differentialCommand` | `string` | — | Command executed in the config directory (`projectRoot`) at the end of Phase 5 (and post-Phase-7) comparing source vs. target directly (exits `0` on match). |
| `oracle.unitVerifyCommands` | `Record<string, string>` | — | Optional map from compilation-unit ID to a verification command executed in `target.outputPath` (with `AAMF_UNIT_ID`) in Phase 4 as soon as all tasks for that unit complete, before transaction acceptance. |
| `oracle.stubContractWitnesses` | `Record<taskId, { program, sha256 }>` | — | Optional compiler/consumer witnesses for `[stubs]` tasks. `program` is a trusted standalone Node ES module (path relative to the config directory or absolute), outside the managed target and AAMF state. `sha256` pins the exact program bytes. |

Oracle commands use `execution.commandTimeout` (falling back to `agent.timeout` when `commandTimeout` is `0`).

**Stub signature evidence.** Register the witness **before Phase 4 freezes its plan**, not just before the first task runs. The verifier runs privately on the exact target image with `AAMF_STUB_TASK_ID`, `AAMF_TARGET_PATH` and `AAMF_STUB_MODULES` (JSON array of target-relative owned/facade modules). Use an operator-maintained compiler or frozen consumer that checks the required public exports, overloads, re-exports and their resolved transitive types; never derive the answer from a candidate-supplied script or a prose report. Exit nonzero on compilation or contract failure. Emit one JSON object on stdout, for example:

```json
{"version":1,"taskId":"task-017","modules":{"src/api.ts":{"value:a":"(value: string) => number"}}}
```

Report every declared module and a stable compiler-backed signature for each required export. AAMF pins the original report and verifies all original names/signatures on later images; additional compatible exports are allowed. It also runs a configured build privately and rejects managed source changes by either check. A plain green build, unchanged owned file, or missing/changed witness is **not** evidence on a changed tree. Without a trustworthy witness, keep using the identical verified image. The program and the toolchain it calls are trusted operator inputs.

#### Agent (`agent`)

Unified configuration for the agent CLI runtime, baseline inference settings (`model`, `effort`, `context`), per-scenario overrides (`byAgent`), simple retry escalation (`retryEscalation`), timeout, and rate-limit backoff.

Every profile override uses the same `AgentProfile` shape: `{ model?: string, effort?: EffortLevel, context?: string | null }` (`context: null` explicitly clears an inherited global `agent.context`).

**Single-pass profile resolution precedence (most specific first):**
1. `agent.retryEscalation` when `retryAttempt >= agent.retryEscalation.onAttempt`
2. `agent.byAgent[scenario]` (explicit per-scenario override, e.g. `parity-failure-resolver`, `test-writer`)
3. Global defaults (`agent.model`, `agent.effort`, `agent.context`)

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `agent.runtime` | `'copilot' \| 'claude-code'` | `'copilot'` | Agent CLI backend to invoke. |
| `agent.cliCommand` | `string` | `'copilot'` or `'claude'` | Path or binary name for the selected CLI. |
| `agent.model` | `string` | — | Baseline model used for all invocations unless a profile override applies. |
| `agent.effort` | `'none' \| 'minimal' \| 'low' \| 'medium' \| 'high' \| 'xhigh' \| 'max'` | — | Baseline Copilot CLI reasoning effort (`--effort`). Only applies when `runtime` is `'copilot'`. |
| `agent.context` | `string` | — | Baseline Copilot CLI context mode (`--context`), such as `long_context`. |
| `agent.timeout` | `integer (≥1)` | `300000` | Per-agent invocation timeout in ms (5 minutes). (Phase 0 KB indexing uses `kb.indexTimeout`.) |
| `agent.rateLimitBackoff.initialDelayMs` | `integer (≥0)` | `60000` | Initial backoff delay in ms when an agent hits a rate limit. |
| `agent.rateLimitBackoff.maxDelayMs` | `integer (≥0)` | `7200000` | Maximum backoff delay in ms (also clamps `Retry-After` headers). |
| `agent.rateLimitBackoff.backoffMultiplier` | `number (≥1)` | `2` | Exponential backoff multiplier for consecutive rate-limit hits. |
| `agent.rateLimitBackoff.maxRetries` | `integer (≥0)` | `10` | Max transient rate-limit/transport retries per invocation (independent of `execution.maxRetriesPerTask`). |
| `agent.byAgent` | `Record<string, AgentProfile>` | — | Per-scenario profile overrides keyed by agent name (e.g. `parity-verifier`, `test-writer`, `parity-failure-resolver`). |
| `agent.retryEscalation` | `AgentProfile & { onAttempt?: integer (≥1) }` | — | Optional profile applied when `retryAttempt >= onAttempt` (`onAttempt` defaults to `2`). |

#### Knowledge Base (`kb`)

Phase 0 (Lore SCIP structural indexing — LSP is always disabled; migration-grade certification is always enforced) and Phase 2 (deterministic `modules/*.md` generation plus a single `knowledge-builder` architecture synthesis invocation).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `kb.reuse` | `boolean` | `false` | On a fresh run, reuse certified Phase 0–2 KB artifacts when the v3 fingerprint matches. |
| `kb.indexTimeout` | `integer (≥1)` | `300000` | Timeout in ms for Phase 0 Lore SCIP indexing. |
| `kb.execution.allowSubprocessExecution` | `boolean` | `false` | Host authorization to launch built-in SCIP indexers. Required for native indexing. |
| `kb.execution.allowBuildExecution` | `boolean` | `false` | Separate authorization for configure/build tools that generate a compilation database. |
| `kb.execution.allowCustomIndexerCommands` | `boolean` | `false` | Separate authorization for custom SCIP commands and arguments. |
| `kb.execution.allowAutoInstall` | `boolean` | `false` | Separate authorization for automatic indexer installation. |
| `kb.execution.allowedCwdRoots` | `string[]` | `[]` | Additional operator-approved command roots, resolved relative to the config file. |

**Trust boundary & KB certification:**

- `migration.config.json` is the trusted operator boundary for `source.languages`, source globs, and execution grants; a repository-owned `.lore.config` cannot widen scope or authorize execution.
- Secondary execution grants (`allowBuildExecution`, `allowCustomIndexerCommands`, `allowAutoInstall`) do not authorize spawning an indexer process on their own — `allowSubprocessExecution` must also be `true`.
- Certified KBs carry an AAMF **v3 fingerprint** (`aamf_index_fingerprint_v3`) over the Lore version, source content and Git revision, walker/scope selection, migration-grade validation policy, execution policy, compilation database, and compiler/indexer executable identities.
- Matching KBs are revalidated with the exact same walker, branch, scope, and migration-grade policy before reuse. Rebuilds run in a candidate database and are atomically promoted only after certification passes, preserving the previous valid KB on failure (even when `kb.reuse` is `false`).
- Git revision checks apply to repository roots (including worktrees and submodules) and committed subtrees; extracted, untracked, or ignored source directories are still content-fingerprinted without inheriting an enclosing repo's `HEAD`.

#### Execution (`execution`)

Runtime concurrency, retry budgets, command timeouts, and token budgets.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `execution.maxParallelAgents` | `integer (≥1)` | `3` | Maximum concurrent agent subprocesses (including Phase 6 E2E suite fan-out). Build/test commands serialize per output path (`pLimit(1)`). |
| `execution.maxRetriesPerTask` | `integer (1–10)` | `3` | Agent-level retry attempts before escalating to `parity-failure-resolver`. |
| `execution.commandInfraRetries` | `integer (0–10)` | `3` | Max retries for command infrastructure failures (file locks, OOM, disk-full, network, timeout, permissions) without consuming `maxRetriesPerTask`. |
| `execution.commandTimeout` | `integer (≥0)` | `300000` | Timeout in ms for build, test, format, lint, and oracle commands (`0` = fall back to `agent.timeout`). |
| `execution.tokenBudget` | `integer` | — | Total token budget across all invocations; enforced at inter-phase budget gates. |

#### Pipeline (`pipeline`)

Phase-specific policies and optional phase toggles across Phases 1–7. Phase 4 always enforces strict parity gates, halts on task/epoch exhaustion, keeps `parity-verifier` non-executing, writes unit tests per task, and schedules epochs bottom-up by compilation-unit DAG layer with compilation-unit closure enabled.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `pipeline.maxLinesPerTask` | `integer` | `1000` | Maximum source lines per clustered migration task (Phases 1 & 3). |
| `pipeline.interfaceContracts.enabled` | `boolean` | `false` | Enable optional Phase 3.5 compiled per-unit target interface contracts (`interface-contract-designer`) after target scaffolding. |
| `pipeline.migration.epochs.levelsPerSync` | `integer (1–10)` | `2` | Topological levels merged per ready-DAG epoch (`1` for per-level barriers). |
| `pipeline.migration.epochs.testEveryNEpochs` | `integer (≥1)` | `2` | Run full test command every N epochs (`1` to test every epoch; final epoch always runs tests). |
| `pipeline.migration.epochs.maxConvergenceIterations` | `integer (≥0)` | `3` | Max validation/fix cycles per epoch before halting (`0` = unlimited). |
| `pipeline.finalParity.maxIterations` | `integer (≥0)` | `3` | Max Phase 5 final parity check-and-fix iterations before failing convergence (`0` = unlimited). |
| `pipeline.idiomaticRefactor.enabled` | `boolean` | `false` | Enable optional Phase 7 idiomatic review, planning, and refactoring. |
| `pipeline.idiomaticRefactor.maxIterations` | `integer (≥0)` | `2` | Maximum review-plan-refactor cycles (`0` = unlimited). |

#### Environment (`environment`)

AAMF resolves login shell `$PATH` via `$SHELL` (falling back to `/bin/sh`) automatically.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `environment.extraPath` | `string[]` | `[]` | Directories prepended to `$PATH` for agent and build/test subprocesses (supports `~` expansion; takes priority over login shell `$PATH`). |

---

## CLI Reference

```bash
# Deterministic $0 pre-flight readiness check (source, CLI, toolchain, Phase 0/1 indexing & cost forecast)
npx aamf preflight -c migration.config.json [--json] [--skip-index] [--log-level warn]

# Run a migration
npx aamf migrate -c migration.config.json \
  [--resume[=integrated|epoch]] \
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

### Git-native ready-DAG runs

Every AAMF migration runs natively on Git with the ready-DAG epoch scheduler. The starting image is the target's **committed** `HEAD`, not staged or uncommitted changes. With `target.git.autoInit: true` (the default) an empty target can be initialized automatically. Keep the target repository, source, and runtime output in separate locations; do not put the migration config in the operator checkout if that would place `.aamf` there. Use a repository with a non-bare primary checkout, the files ref backend and `update-ref --stdin` symbolic-ref verification.

| What finished? | Durable location | What may run next? |
|---|---|---|
| A migrator generated its declared files | Private candidate ref bound to run, task, epoch generation, base commit and generation inputs | Parity runs on an exact candidate. Nothing is released yet. |
| Its checked change was integrated | Private `refs/aamf/runs/<run-id>/integrated` commit with a task receipt | In-epoch dependents can start. An overlapping sibling must recompose and revalidate or retry, never overwrite. |
| The epoch passed its configured gates | One commit on `refs/heads/migration/<project>-<run-id>`, parented to the preceding verified commit | The next epoch can start. Unverified worker history is not merged into the delivery branch. |

`aamf status -c migration.config.json` prints the actual branch. Inspect it with `git log <branch>`, `git show <branch>:<path>` or `git worktree add --detach <review-directory> <verified-commit>`. **Do not check out, move or delete the reserved branch during the run.** Your existing branch, index and working files stay yours. When the run finishes you can merge or push the verified branch yourself.

`--resume=integrated` (the default) replays Git receipts that landed before the Cadre checkpoint. Saved generations with matching inputs can skip generation, but never skip required checks. A retry can save different output without replacing the first attempt. Only the managed Git tree—not ignored worker scratch—is passed to parity. `--resume=epoch` abandons the current open epoch generation without moving the verified branch and replays the epoch cleanly from the last verified boundary. A stale worker cannot publish into the replacement generation. `reset` and `--from-phase` are refused for a bound native run; use a new project for a fresh plan.

For backup, stop the runtime and preserve **both** the target Git repository (objects, private `refs/aamf/runs/…`, delivery branch and worktree metadata) **and** the matching `.aamf/migration/<project>` directory (Cadre checkpoints, journals, plan and locator). Pushing the delivery branch or making a normal clone preserves deliverables, **not** task-level resume. Native state is bound to the original target/repository identity; a relocated clone is not a supported resume target.

Native Copilot and Claude Code subprocesses and commands that run target code need OS-enforced confinement. macOS uses `/usr/bin/sandbox-exec`; Linux needs usable Bubblewrap and, for provider access, `setpriv`/Landlock network rules. Unsupported environments fail closed; an ordinary worktree is not a sandbox. Use `COPILOT_GITHUB_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` rather than expecting the private process to use your login directories. Build/test commands must use their supplied working directory and have locally available toolchains/dependencies. Until Lore target subprocesses can be confined, native runs use its non-executing target index; source SCIP and the configured build, parity, test and oracle gates are unchanged.

Native target commands do not execute a login shell to discover tools. Set `environment.extraPath` to the required tool directories (`~` is supported). If Git reports a persistent ref lock, AAMF stops without removing it; check for another Git process before investigating a stale lock.

### Ready-DAG validation and recovery

In enforced Phase 4 parity checks, a migrator can return `needs-review` with an `ownershipBlocker` when a contracted entry point requires a change to its read-only facade. Independent verification checks the claim. Only a scoped resolver may edit the declared facade and named, previously integrated same-unit implementation files; migrators and inline retries never receive that grant. Ready-DAG repair runs privately on a pinned base, after matching the verifier's blocker to the migrator's handoff and checking the migrator's own diff. It requires a configured unit or target test, an unchanged tested tree, and full independent parity. Its actual repair paths may be promoted only on that same base with affected prior contracts revalidated. An unauthorized edit, self-waiver, failed test, or unresolved blocker does not pass.

Ordinary resume checks the frozen execution settings, including parallelism, retry and convergence limits, test cadence, validation commands, migration policy, language pack overrides, and the task-ID → verifier SHA-256 registration. Changing the registration order or moving the same pinned verifier bytes is safe; removing or replacing a binding is not.

Ready-DAG workers compose changes, wire modules, and validate immutable private worktrees concurrently. Only the final promotion and receipt/checkpoint operations have one writer per target, advancing private Git refs while leaving operator files untouched. If a sibling wins promotion, the losing candidate is recomposed and rechecked against the new head without rerunning its migrator just for losing the race. A receipt, not a finished worker, releases the task's dependents. Broad shared repairs remain exclusive.

A sealed epoch stays accepted. Changing a historical implementation, facade, or known validation input triggers checks of the affected contract and its transitive consumers in the task and compilation-unit graphs; a build manifest or a worker with unknown write ownership can affect every contract. If a verifier had a complete input footprint, unchanged path contents, modes and absence can carry its proof forward. Declared write ownership alone is **not** such a footprint. Otherwise the new tree's historical proof is deferred. Before releasing a dependent, AAMF checks known impacts individually. For other uncertain prerequisites it runs `target.testCommand` once per pinned worker base, shared by waiting consumers, or checks their parity individually if no workspace suite is configured. A failed or source-mutating private gate does not release the dependent. Private commands must operate on their working directory (`AAMF_TARGET_PATH`), not a hardcoded checkout. Pending checks survive crash/replay and never mark old tasks incomplete.

At closure the runtime still runs its configured build, lint, test and applicable oracle gates. A scheduled test barrier can additionally run the configured workspace test after required unit tests. A passing workspace test can cover deferred history **without a known contract impact** only on the exact managed tree it tested. Without that evidence those contracts are checked at the barrier, not after every promotion. Known affected contracts, active-epoch changes and pinned stub witnesses are not waived by a workspace test. Greater worker overlap can still cost extra verification when concurrent inputs change.

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| **Config validation errors** | Verify field names and types against the schema reference above, or run `npx aamf migrate -c migration.config.json --dry-run`. |
| **Missing CLI or target toolchain** | Run `npx aamf preflight -c migration.config.json --skip-index` and add missing binary directories to `environment.extraPath`. |
| **Agent timeout** | Increase `agent.timeout` (or `kb.indexTimeout` for Phase 0 indexing). |
| **Build/test command hung** | Adjust `execution.commandTimeout` (separate from `agent.timeout`). |
| **Budget exceeded** | Raise `execution.tokenBudget` and continue with `--resume`. |
| **Active run lock error** | Confirm no other AAMF process is running against the same project or `target.outputPath`; stale locks from dead PIDs are cleaned up automatically on the same host. |
| **Checkpoint corruption** | The runtime automatically falls back to `state/checkpoint.backup.json`. If both are corrupted, run `npx aamf reset -c migration.config.json` and restart. |
| **Rate limits or infrastructure errors** | Rate limits/transport errors retry via `agent.rateLimitBackoff`; command infra errors (file-lock, OOM, network, permissions) retry via `execution.commandInfraRetries` without consuming `execution.maxRetriesPerTask`. |
| **KB index rebuilds or validation fails** | Check `kb.execution.allowSubprocessExecution` and `logs/runtime/lore.log`. AAMF automatically rebuilds Phase 0 whenever the v3 fingerprint changes and preserves the prior valid KB if a rebuild fails. |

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
