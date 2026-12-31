<h1 align="center">Rewrite Almost Anything</h1>

<p align="center"><strong>Rewrite Almost Anything migrates codebases between programming languages by structurally decomposing the reference codebase and deterministically orchestrating swarms of agents that iteratively build an idiomatic rewrite in the target language.</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/RewriteAlmostAnything/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/RewriteAlmostAnything/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/node-26%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 6" src="https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white">
  <a href="vitest.config.ts"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2045%2F35%2F45%2F45-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <a href="https://github.com/jafreck/RewriteAlmostAnything/releases/download/demo-assets/aamf-demo-dark.mp4">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://github.com/jafreck/RewriteAlmostAnything/releases/download/demo-assets/aamf-demo-dark.webp">
      <source media="(prefers-color-scheme: light)" srcset="https://github.com/jafreck/RewriteAlmostAnything/releases/download/demo-assets/aamf-demo-light.webp">
      <img alt="RAA migration pipeline animation" src="https://github.com/jafreck/RewriteAlmostAnything/releases/download/demo-assets/aamf-demo-dark.webp" width="100%">
    </picture>
  </a>
</p>

**Core design**
- **Coordinated parallel execution:** RAA maps dependencies up front, runs independent modules in parallel prioritizing the critical path, prevents agents from editing the same files at once, and merges completed work sequentially.
- **Isolated checkpoints and selective undo:** Your checked-out branch is never modified; you decide what to publish with `raa export`. Every task, repair, and merge is saved as a reviewable Git step, so you can rewind or undo a single task or module without losing unrelated completed work.
- **Durable, steerable runs:** Pause, stop, or recover from a crash and pick up where you left off. Plan state, costs, failures, and history persist across restarts, and you can add targeted guidance, adjust checks, or switch models between resumes without starting over.
- **Focused, codebase-aware agents:** A simple three-role workflow (plan, build, review) keeps migrations predictable. Instead of stuffing your whole repo into prompts, agents query a structural index of your source code to pull in exact symbols and relationships on demand.
- **Verified with your real toolchain:** Start with 21 built-in languages or configure your own. Each module is built, tested, and optionally checked against an oracle inside an isolated sandbox, and real failures feed directly into bounded repair loops.
- **Real-time visibility:** Watch and steer migrations in a local workbench (`raa ui`). Explore module dependencies, Lore index coverage, attempt timelines, errors, config, and token cost live, or pull snapshots and summary reports from the CLI.

## Projects Ported Using RAA

| Project | Source | Target | Repository |
|---------|--------|--------|------------|
| [Apache Celeborn Worker](https://celeborn.apache.org/) 0.7.0 | Java / Scala | Rust (100% safe) | [jafreck/celeborn-worker-rs](https://github.com/jafreck/celeborn-worker-rs) |
| [GEOS](https://libgeos.org/) 3.15.1 | C++ | Rust (100% safe) | [jafreck/geos-rs](https://github.com/jafreck/geos-rs) |
| [SQLite](https://www.sqlite.org/) 3.55.0 | C | Rust | [jafreck/sqlite-rs](https://github.com/jafreck/sqlite-rs) |
| [zstd](https://github.com/facebook/zstd) 1.5.7 | C | Rust (100% safe) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| [lz4](https://github.com/lz4/lz4) 1.10.0 | C | Rust | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

<details>
<summary>Apache Celeborn Worker (celeborn-worker-rs) migration details</summary>

- **Model:** `gemini-4-neon-high` (effort `high`, Antigravity runtime, concurrency 8)
- **Tokens spent:** 558.4M total (552.0M input [519.7M cached, 32.4M uncached] / 6.4M output across 114 agent calls)
- **Migration time:** 14h 22m 46s active (9 units, 48 tasks, 3 passing finalization repairs)
- **Scale &amp; safety:** 362 Java/Scala files (61.4k lines) ported to 9 crates and 64 Rust files (~170.1k lines) of 100% safe Rust (`unsafe_code = "forbid"`).
- **Verification:** 334 Rust unit tests and 53/53 live interoperability oracle scenarios against Apache Celeborn 0.7.0 JVM Master/Worker/ShuffleClient, Hadoop HDFS, and Garage S3 (including TLS, SASL, Ratis HA, bidirectional JVM↔Rust replication, and `SIGKILL` `redb` crash recovery). [Example config &amp; oracle](https://github.com/jafreck/RewriteAlmostAnything-examples/tree/main/celeborn-worker)

</details>

<details>
<summary>GEOS (geos-rs) migration details</summary>

- **Model:** `gemini-4-neon-high` (effort `high`, Antigravity runtime, concurrency 12)
- **Tokens spent:** 500.4M total (494.0M input [464.6M cached, 29.4M uncached] / 6.4M output across 108 agent calls)
- **Migration time:** 8h 37m 54s (18 units, 70 tasks, 1 finalization repair)
- **Scale &amp; safety:** 974 C++ files (173.2k lines) ported to ~190k lines of 100% safe Rust (`#![forbid(unsafe_code)]`), zero external dependencies, `wasm32`-compatible.
- **Verification:** 991 Rust unit tests and 19/19 differential oracle suites (12,305/12,305 checks against C++ GEOS 3.15.1). [Example config &amp; oracle](https://github.com/jafreck/RewriteAlmostAnything-examples/tree/main/geos)

</details>

<details>
<summary>SQLite (sqlite-rs) migration details</summary>

- **Model:** -
- **Tokens spent:** -
- **Migration time:** -
- **Scale &amp; safety:** 13 crates, 259 Rust files (~348k lines), zero external dependencies; 12 crates forbid `unsafe`, `capi` isolates it.
- **Compatibility &amp; verification:** 343 exported `sqlite3_*` symbols; bidirectional on-disk compatibility (B-tree, WAL, `WITHOUT ROWID`, `VACUUM`); FTS3/4/5, R-tree, JSON/JSONB, and session support; 2,070 tests. [SQLite port architecture](https://github.com/jafreck/sqlite-rs/blob/main/docs/architecture.md)

</details>

<details>
<summary>zstd (zstdr) migration details</summary>

- **Model:** -
- **Tokens spent:** -
- **Migration time:** -
- **Scale &amp; safety:** 114 C files ported to 5 crates and 91 Rust files (75.5k lines), 100% safe Rust (`0` `unsafe`), 140/140 migration tasks.
- **Verification:** 734 tests and bit-for-bit output parity for levels `-1` through `-19`, multithreading (`-T4`), long-distance matching (`--long`), and dictionaries (`--train`/`-D`). [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md)

</details>

<details>
<summary>lz4 (lz4r) migration details</summary>

- **Model:** -
- **Tokens spent:** -
- **Migration time:** -
- **Verification:** Bit-for-bit compressed-output parity across block, high-compression (HC), and frame modes.

</details>

## Requirements

- **Node.js** `>= 26`
- **Git** `>= 2.38` (required for `git merge-tree --write-tree`)
- **OS sandbox confinement** (verified during `preflight` and agent/check execution via Cadre `SandboxService`)
- **Source SCIP indexer** installed for each language in `source.languages` (e.g., `scip-typescript`, `scip-python`, `scip-java`, `scip-go`, `rust-analyzer`, `scip-clang`, `scip-dotnet`, `scip-php`, `scip-ruby`, `scip-dart`)
- **Target toolchain** matching `target.language` or `target.commands`
- **Agent runtime CLI** (`copilot`, `claude`, `dsh`, or `agy`)

## Quick Start

Install and build:

```bash
npm install
npm run build
npm link   # optional: installs the `raa` binary on PATH (or run via `node dist/index.js`)
```

Create a `migration.config.json` (simplified from [weekday/migration.config.json](https://github.com/jafreck/RewriteAlmostAnything-examples/blob/main/weekday/migration.config.json) in the [companion examples repository](https://github.com/jafreck/RewriteAlmostAnything-examples), a full TypeScript-to-Rust example). Add `"$schema": "./node_modules/@rewrite-almost-anything/raa/config.schema.json"` (or point to the published `@rewrite-almost-anything/raa/config.schema.json` export) for editor validation and autocompletion:

```json
{
  "$schema": "./node_modules/@rewrite-almost-anything/raa/config.schema.json",
  "name": "weekday",
  "stateDir": "./state",
  "source": {
    "path": "./source",
    "languages": ["typescript"],
    "entryPoints": ["weekday.ts"],
    "assets": [
      { "path": "oracle.mjs", "role": "reference" }
    ]
  },
  "target": {
    "path": "./target",
    "language": "rust",
    "oracle": {
      "command": "node \"$RAA_SOURCE_PATH/oracle.mjs\" verify"
    }
  },
  "guidance": [
    "Structure the target as a 3-crate Cargo workspace with zero external crates.",
    "Preserve exact CLI subcommands, flags, camelCase JSON output, validation, and exit codes."
  ],
  "dependencies": "none",
  "checks": {
    "lint": "hard",
    "offline": true
  },
  "agents": {
    "runtime": "antigravity",
    "concurrency": 3,
    "models": {
      "default": {
        "model": "gemini-helium-medium",
        "effort": "medium"
      },
      "reviewer": "gemini-helium-medium"
    }
  }
}
```

Run the migration workflow:

```bash
# 1. Verify paths, Git >= 2.38, OS confinement, SCIP indexers, toolchain, and agent runtime
raa preflight -c migration.config.json

# 2. Preview without invoking agents
raa run -c migration.config.json --dry-run

# 3. Execute the migration (add --ui --open for the live workbench, or stop early with --until plan | skeleton | unit:<id>)
raa run -c migration.config.json

# 4. Monitor or steer live in a browser
raa ui -c migration.config.json --open

# 5. Export the verified result to a target branch or tag
raa export head --ref migrated -c migration.config.json
```

More full-scale examples with verification oracles live in [RewriteAlmostAnything-examples](https://github.com/jafreck/RewriteAlmostAnything-examples) (`weekday`, `geos`, `libarchive`, and `celeborn-worker`).

## CLI Reference

All commands accept `-c, --config <path>` (default `migration.config.json`) and `--json`.

| Command | Purpose | Key Options |
|---|---|---|
| `raa preflight` | Validate source, Git, sandbox confinement, indexers, toolchain, and runtime | `--skip-index` |
| `raa run` | Start a fresh migration (runs preflight unless `--dry-run`) | `--until <boundary>`, `--dry-run`, `--ui`, `--ui-port <port>`, `--open` |
| `raa resume` | Continue a paused, failed, or interrupted migration | `--until <boundary>`, `--dry-run`, `--ui`, `--ui-port <port>`, `--open` |
| `raa undo <target>` | Selectively undo a task or unit and its dependents while preserving siblings (or preview blast radius with `--dry-run`) | `<unit\|task\|unit:id\|task:id>`, `--dry-run` |
| `raa rewind <checkpoint>` | Reset migration head to `init`, `plan`, `skeleton`, or `unit:<id>` | - |
| `raa retry <target>` | Undo target if committed, persist optional guidance, and re-run (`--dry-run` includes the undo blast-radius preview) | `--until`, `--model`, `--guidance` (repeatable), `--dry-run`, `--ui`, `--ui-port`, `--open` |
| `raa replan <unitId>` | Ask `planner` to patch an unfinished unit in SQLite | `--reason`, `--guidance` (repeatable) |
| `raa guidance add <text>` | Add persistent active guidance to `run.db` | `--unit <id>` or `--task <id>` (omit for global) |
| `raa guidance list` | List stored guidance entries | `--active` |
| `raa guidance enable\|disable <id>` | Toggle a guidance entry without deleting it | - |
| `raa export [source]` | Compare-and-swap export `head` or a recorded checkpoint (`init`, `plan`, `skeleton`, `unit:<id>`, `final`) to a Git ref | `--ref <branch\|refs/...>` or `--tag <name>`, `--expect <oid>` |
| `raa inspect [view] [id]` | Print dashboard snapshot, named view (`units\|tasks\|guidance\|checkpoints\|cost\|failures\|events\|attempts`), or single `attempt <id>` | - |
| `raa report` | Render run summary as Markdown (or JSON with `--json`) | - |
| `raa ui` | Serve the live React Flow workbench and control plane on `127.0.0.1` | `--port <port>`, `--open`, `--read-only` |

`--until <boundary>` accepts `init`, `plan`, `skeleton`, `unit:<id>`, or `final` (default).

## Configuration Overview

Only `name`, `source.path`, `target.path`, and `stateDir` are bound to run identity; **guidance, commands, checks, budgets, and agent models can be freely edited between resumes** without rewinding to `init`.

| Section | Key Fields & Defaults |
|---|---|
| Top-level | `$schema` (optional JSON Schema URI, e.g. `@rewrite-almost-anything/raa/config.schema.json`, stripped on parse), `name` (required ID), `stateDir` (`".raa"`), `guidance` (`string \| string[]`) |
| `source` | `path`, `languages` (`string \| string[]`), `include` (`["**/*"]`), `exclude` (`[".git"]`), `entryPoints`, `assets` (paths or globs, `role: "deliverable" \| "reference"`, `targetPath`), `indexing` (`exclude`, `indexers` per-language SCIP overrides) |
| `target` | `path`, `language`, `commands` (`build`, `test`, `lint`, `format`: string, `{ workspace, unit? }`, or `false` to disable), `oracle` (`command`, `timeoutMs`, `readablePaths`, `network: "none" \| "loopback" \| "unix-socket"`, `confinement: "confined" \| "none"`, `services`), `git` (`autoInit: true`) |
| `dependencies` | `"allow-all"` (default), `"none"`, `{ allow: string[] }`, or `{ deny: string[] }` |
| `checks` | `lint` (`"advisory"` \| `"hard"` \| `"off"`; `"hard"` cannot combine with `target.commands.lint: false`), `autoFormat` (`true`), `review` (`"unit"` \| `"task"` \| `"none"`), `offline` (`false`), `timeoutMs` (`300000`) |
| `planning` | `maxUnitFiles` (`100`), `maxUnitLines` (`25000`) |
| `budgets` | `maxRepairAttempts` (`3`), `maxReviewRounds` (`2`), `maxReplans` (`5`), `onExhausted` (`"pause"` \| `"continue"`), `tokenBudget` (optional) |
| `agents` | `runtime` (`"copilot"` \| `"claude-code"` \| `"deepseek"` \| `"antigravity"`), `cliCommand`, `extraArgs`, `env`, `concurrency` (`4`), `timeoutMs` (`600000`), `inactivityTimeoutMs`, `progressTimeoutMs`, `transportRetries` (`1`), `schemaRetries` (`2`), `models` (`default`, `planner`, `worker`, `reviewer` accept a model string or `{ model?, effort?, context?: "long_context" \| null }`; `escalate: { onAttempt, ... }`) |
| `languages` | Custom or overridden `LanguageAdapter` definitions (`aliases`, `extensions`, `ignorePatterns`, `build`, `test`, `lint`, `format`, `lockfiles`, `cacheEnv`); configure custom source SCIP indexers under `source.indexing.indexers` |

## Programmatic API

`@rewrite-almost-anything/raa` exports the runtime backend and read-model types from [src/backend.ts](src/backend.ts):

```ts
import { createBackend, database } from '@rewrite-almost-anything/raa';

const backend = createBackend();
await backend.preflight(spec);
const run = backend.open(spec);
const checkpoint = await run.run({ until: 'final' });
const report = backend.inspect(database(spec)).report('json');
```

## Architecture & Flow Documentation

```mermaid
flowchart LR
  Source["Source Repo"] --> Lore["Lore SCIP Indexer\n(lore.db + MCP)"]
  Config["migration.config.json"] --> Runner["RAA Runner\n(Cadre DAG + Pool)"]
  Lore --> Runner

  subgraph Pipeline["4-Phase Pipeline"]
    direction LR
    P0["init\nCapture base tree"] --> P1["plan\nplanner -> SQLite DAG"]
    P1 --> P2["scaffold\nworker -> compiling skeleton"]
    P2 --> P3["units\nConcurrent tasks, checks, review & merge"]
    P3 --> P4["finalize\nWorkspace checks, oracle & review"]
  end

  Runner --> Pipeline
  Pipeline --> Agents["Agent Runtimes\ncopilot | claude-code | deepseek | antigravity"]
  Pipeline --> Sandbox["Confined Sandbox\nbuild / test / lint / format / oracle / deps"]
  Pipeline <--> Git["Target Git Repo\nrefs/raa/{runId}/*"]
  Pipeline <--> DB["SQLite Ledger\nrun.db (9 STRICT tables)"]

  DB --> UI["Observability\nReact Flow UI · CLI inspect · report"]
  Lore --> UI
  Git --> Export["raa export\nCAS update to refs/heads/* or refs/tags/*"]
```

- [Pipeline, DAG Execution & Agents](docs/pipeline-and-execution.md): End-to-end 4-phase pipeline, Lore SCIP indexing & plan validation, Cadre critical-path scheduling, concurrency locking, dynamic replanning, and the 3-role agent contract.
- [Git-Native State, SQLite Ledger & Recovery](docs/git-state-and-recovery.md): Git refs and commit trailers, the 9-table SQLite schema, persistent scoped guidance, selective sibling-preserving `undo` replay, `rewind`, `retry`, and compare-and-swap `export`.
- [Language Adapters, Sandboxing & Verification](docs/languages-and-verification.md): Opt-in `LanguageAdapter` contract, all 21 built-in adapters, confined CoW sandboxes, oracle networking, and cohesive check/repair/review loops.
- [Observability, React Flow Workbench & Reporting](docs/observability.md): Read-model architecture, HTTP/SSE and control-plane endpoints, React Flow / Index Explorer / Timeline / Ledger views, CLI inspection views, and per-session reports.

## Development & Testing

```bash
npm run build            # Generate SQL exports, bundle React Flow client, compile TypeScript
npm run lint             # Typecheck (app, tests, client) + oxlint + AST change-lint
npm test                 # Unit + fake-integration tests (fast, in-memory, no network)
npm run test:system      # Real Git undo replay, OS sandbox, HTTP/SSE server, CLI tests
npm run test:live        # Opt-in live-agent tests (requires live runtime credentials)
npm run visualize:demo   # Launch the React Flow dashboard against sample run data
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [SECURITY.md](SECURITY.md) for vulnerability reporting.
