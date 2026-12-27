# AAMF — Autonomous Agent Migration Framework

AAMF migrates codebases between programming languages with deterministic orchestration, Git-native state management, and autonomous coding agents.

<p align="center">
  <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-dark.mp4">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-dark.gif">
      <source media="(prefers-color-scheme: light)" srcset="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-light.gif">
      <img alt="AAMF migration pipeline animation: source indexing, target architecture projection, unit DAG construction, parallel agent rewrite, and oracle verification with repair loop" src="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-dark.gif" width="100%">
    </picture>
  </a>
  <br>
  <sub>
    Index source code → project target architecture → construct unit DAG → iteratively rewrite with parallel agents → verify &amp; repair with the oracle.
    Full 1080p MP4: <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-dark.mp4">Dark</a> · <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-demo-light.mp4">Light</a>.
  </sub>
</p>

**Core design**
- **Deterministic orchestration:** [Cadre](https://github.com/jafreck/cadre) weighted DAG scheduling, `FileLockManager` exclusive write locks, and `CommitQueue` serialized merges coordinate concurrent work.
- **Git-native state & surgical undo:** Every task, repair, conflict resolution, and unit merge is a native Git commit with structured trailers (`AAMF-*`) under `refs/aamf/<runId>/`. Undoing a task or unit replays unrelated sibling commits via `git merge-tree --write-tree`.
- **Relational SQLite ledger:** A 9-table `STRICT` SQLite database (`run.db`) stores the migration plan, DAG edges, persistent scoped guidance, attempt telemetry, checkpoints, and recovery events.
- **3-role agents:** Only `planner`, `worker`, and `reviewer` roles exist, driven by one prompt builder (`buildPrompt`) and backed by [Lore](https://github.com/jafreck/lore) SCIP source indexing and MCP symbol retrieval.
- **Opt-in language adapters & invariant checks:** 21 built-in `LanguageAdapter` packs (plus custom config packs) run standard toolchains inside an OS-confined sandbox and verify exit codes directly—no brittle test-output parsers.
- **Live React Flow dashboard:** Local HTTP + SSE dashboard (`aamf visualize`) powered by React 19, `@xyflow/react`, ELK, and an HTML/CSS attempt timeline.

## End-to-End Architecture

```mermaid
flowchart LR
  Source["Source Repo"] --> Lore["Lore SCIP Indexer\n(lore.db + MCP)"]
  Config["migration.config.json"] --> Runner["AAMF Runner\n(Cadre DAG + Pool)"]
  Lore --> Runner

  subgraph Pipeline["4-Phase Pipeline"]
    direction LR
    P0["init\nCapture base tree"] --> P1["plan\nplanner -> SQLite DAG"]
    P1 --> P2["scaffold\nworker -> compiling skeleton"]
    P2 --> P3["units\nConcurrent tasks, checks, review & merge"]
    P3 --> P4["finalize\nWorkspace checks, oracle & review"]
  end

  Runner --> Pipeline
  Pipeline --> Agents["Agent Runtimes\ncopilot | claude-code | deepseek | antigravity | replay"]
  Pipeline --> Sandbox["Confined Sandbox\nbuild / test / lint / format / oracle / deps"]
  Pipeline <--> Git["Target Git Repo\nrefs/aamf/{runId}/*"]
  Pipeline <--> DB["SQLite Ledger\nrun.db (9 STRICT tables)"]

  DB --> UI["Observability\nReact Flow UI · CLI inspect · report"]
  Lore --> UI
  Git --> Export["aamf export\nCAS update to refs/heads/* or refs/tags/*"]
```

## Requirements

- **Node.js** `>= 26`
- **Git** `>= 2.38` (required for `git merge-tree --write-tree`)
- **OS sandbox confinement** (verified during `preflight` and agent/check execution via Cadre `SandboxService`)
- **Source SCIP indexer** installed for each language in `source.languages` (e.g., `scip-typescript`, `scip-python`, `scip-java`, `scip-go`, `rust-analyzer`, `scip-clang`, `scip-dotnet`, `scip-php`, `scip-ruby`, `scip-dart`)
- **Target toolchain** matching `target.language` or `target.commands`
- **Agent runtime CLI** (`copilot`, `claude`, `dsh`, or `agy`), or `"runtime": "replay"` for deterministic offline replay

## Quick Start

Install and build:

```bash
npm install
npm run build
```

Create a `migration.config.json` (see [examples/weekday/migration.config.json](examples/weekday/migration.config.json) for a minimal TypeScript-to-JavaScript example and [examples/celeborn-worker/migration.config.json](examples/celeborn-worker/migration.config.json) for a multi-language Scala/Java-to-Rust example):

```json
{
  "name": "weekday",
  "stateDir": "./state",
  "source": {
    "path": "./source",
    "languages": ["typescript"],
    "entryPoints": ["weekday.ts"]
  },
  "target": {
    "path": "./target",
    "language": "javascript",
    "commands": {
      "build": "node --check src/index.js",
      "test": "node --test"
    },
    "oracle": {
      "command": "node \"$AAMF_SOURCE_PATH/oracle.mjs\" verify"
    }
  },
  "guidance": [
    "Export weekday as a named ESM function using node:test and no external packages."
  ],
  "policy": {
    "allowExternalDependencies": false
  },
  "checks": {
    "offline": true
  },
  "agents": {
    "runtime": "copilot",
    "concurrency": 2
  }
}
```

Run the migration workflow:

```bash
# 1. Verify paths, Git >= 2.38, OS confinement, SCIP indexers, toolchain, and agent runtime
aamf preflight -c migration.config.json

# 2. Preview without invoking agents
aamf run -c migration.config.json --dry-run

# 3. Execute the migration (or stop early with --until plan | skeleton | unit:<id>)
aamf run -c migration.config.json

# 4. Monitor live in a browser
aamf visualize -c migration.config.json --open

# 5. Export the verified result to a target branch or tag
aamf export head --ref refs/heads/migrated -c migration.config.json
```

## CLI Reference

All commands accept `-c, --config <path>` (default `migration.config.json`) and `--json`.

| Command | Purpose | Key Options |
|---|---|---|
| `aamf preflight` | Validate source, Git, sandbox confinement, indexers, toolchain, and runtime | `--skip-index` |
| `aamf run` | Start a fresh migration (runs preflight unless `--dry-run`) | `--until <boundary>`, `--dry-run` |
| `aamf resume` | Continue a paused, failed, or interrupted migration | `--until <boundary>`, `--dry-run` |
| `aamf undo <target>` | Selectively undo a task or unit and its dependents while preserving siblings | `<unit\|task\|unit:id\|task:id>` |
| `aamf rewind <checkpoint>` | Reset migration head to `init`, `plan`, `skeleton`, or `unit:<id>` | — |
| `aamf retry <target>` | Undo target if committed, persist optional guidance, and re-run | `--until`, `--model`, `--guidance` (repeatable), `--dry-run` |
| `aamf replan <unitId>` | Ask `planner` to patch an unfinished unit in SQLite | `--reason`, `--guidance` (repeatable) |
| `aamf guidance add <text>` | Add persistent active guidance to `run.db` | `--unit <id>` or `--task <id>` (omit for global) |
| `aamf guidance list` | List stored guidance entries | `--active` |
| `aamf guidance enable\|disable <id>` | Toggle a guidance entry without deleting it | — |
| `aamf export [source]` | Compare-and-swap export `head`, `safe:<name>`, or `<checkpoint>` to a Git ref | `--ref <refs/heads/...\|refs/tags/...>`, `--expect <oid>` |
| `aamf inspect [view] [id]` (`status`) | Print dashboard snapshot, named view, or single `attempt <id>` | `--view overview\|units\|tasks\|guidance\|checkpoints\|cost\|failures\|events\|attempts` |
| `aamf report` | Render run summary as Markdown or JSON | `--json` |
| `aamf visualize` | Serve the live React Flow dashboard on `127.0.0.1` | `--port <port>`, `--open` |

`--until <boundary>` accepts `init`, `plan`, `skeleton`, `unit:<id>`, or `final` (default).

## Configuration Overview

Only `name`, `source.path`, `target.path`, and `stateDir` are bound to run identity—**guidance, commands, checks, budgets, and agent models can be freely edited between resumes** without rewinding to `init`.

| Section | Key Fields & Defaults |
|---|---|
| Top-level | `name` (required ID), `stateDir` (`".aamf"`), `guidance` (`string \| string[]`) |
| `source` | `path`, `languages` (`string \| string[]`), `branch` (`"main"`), `include` (`["**/*"]`), `exclude` (`[".git"]`), `entryPoints`, `assets` (`role: "deliverable" \| "reference"`), `indexers` (per-language SCIP overrides) |
| `target` | `path`, `language`, `commands` (`build`, `test`, `lint`, `format` — string, `{ workspace, unit? }`, or `false` to disable), `oracle` (`command`, `timeoutMs`, `assetsPath`, `network: "none" \| "unix-socket"`, `loopbackListeners`), `git` (`authorName`, `authorEmail`, `autoInit: true`) |
| `policy` | `allowExternalDependencies` (`true`), `allowedDependencies`, `prohibitedDependencies` |
| `checks` | `lint` (`"advisory"` \| `"hard"` \| `"off"`), `autoFormat` (`true`), `review` (`"unit"` \| `"task"` \| `"none"`), `offline` (`false`), `timeoutMs` (`300000`) |
| `budgets` | `maxRepairAttempts` (`3`), `maxReviewRounds` (`2`), `maxReplans` (`5`), `onExhausted` (`"pause"` \| `"continue"`), `tokenBudget` (optional) |
| `agents` | `runtime` (`"copilot"` \| `"claude-code"` \| `"deepseek"` \| `"antigravity"` \| `"replay"`), `cliCommand`, `replayDir`, `extraArgs`, `env`, `concurrency` (`4`), `timeoutMs` (`600000`), `inactivityTimeoutMs`, `progressTimeoutMs`, `transportRetries` (`1`), `schemaRetries` (`2`), `models` (`default`, `planner`, `worker`, `reviewer`, `escalate: { onAttempt, ... }`), `costOverrides` |
| `languages` | Custom or overridden `LanguageAdapter` definitions (`aliases`, `extensions`, `ignorePatterns`, `build`, `test`, `lint`, `format`, `scipCommand`, `lockfiles`, `cacheEnv`) |

## Programmatic API

`@jafreck/aamf` exports the runtime backend and read-model types from [src/backend.ts](src/backend.ts):

```ts
import { createBackend, database } from '@jafreck/aamf';

const backend = createBackend();
await backend.preflight(spec);
const run = backend.open(spec);
const checkpoint = await run.run({ until: 'final' });
const report = backend.inspect(database(spec)).report('json');
```

## Architecture & Flow Documentation

- [Pipeline, DAG Execution & Agents](docs/pipeline-and-execution.md) — End-to-end 4-phase pipeline, Lore SCIP indexing & plan validation, Cadre critical-path scheduling, concurrency locking, dynamic replanning, and the 3-role agent contract.
- [Git-Native State, SQLite Ledger & Recovery](docs/git-state-and-recovery.md) — Git refs and commit trailers, the 9-table SQLite schema, persistent scoped guidance, selective sibling-preserving `undo` replay, `rewind`, `retry`, and compare-and-swap `export`.
- [Language Adapters, Sandboxing & Verification](docs/languages-and-verification.md) — Opt-in `LanguageAdapter` contract, all 21 built-in adapters, confined CoW sandboxes, oracle networking, and cohesive check/repair/review loops.
- [Observability, React Flow Dashboard & Reporting](docs/observability.md) — Read-model architecture, HTTP/SSE endpoints, React Flow / Lore / Timeline / Ledger views, CLI inspection views, and per-session reports.

## Development & Testing

```bash
npm run build            # Generate SQL exports, bundle React Flow client, compile TypeScript
npm run lint             # Typecheck (app, tests, client) + oxlint + AST change-lint
npm test                 # Unit + fake-integration tests (fast, in-memory, no network)
npm run test:system      # Real Git undo replay, OS sandbox, HTTP/SSE server, CLI tests
npm run test:live        # Opt-in live-agent tests (requires live runtime credentials)
npm run visualize:demo   # Launch the React Flow dashboard against sample run data
```
