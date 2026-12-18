<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/node-26%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="docs/configuration.md#coverage"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2090%2F76%2F90%2F89-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

**Migrate large codebases to another language with coordinated coding agents and checks you can review.**

AAMF is an agent orchestration framework for large-scale language migrations, such as C to Rust or Python to TypeScript. It gives teams a way to port projects too large for a single agent while keeping control over what gets accepted.

**How a migration runs:** AAMF analyzes the source and plans the port in pieces that agents can work on in parallel. It checks the integrated result with builds, tests, and audits. If you supply a behavioral comparison, AAMF can also check the port against the original. You can review progress, steer repairs, and resume interrupted runs.

See the [architecture guide](docs/architecture.md) for the pipeline and implementation details.

## Demo

<p align="center">
  <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">
    <img src="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.webp" alt="AAMF migration dashboard showing planning, parallel agent work, and verification" width="100%">
  </a>
  <br>
  <sub>
    Watch AAMF plan a migration, coordinate parallel agent work, and verify the integrated result.
    <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">Download full-resolution MP4 (1536×864)</a>.
  </sub>
</p>

## Projects Ported Using AAMF

| Project | Source | Target | Repository |
|---------|--------|--------|------------|
| [SQLite](https://www.sqlite.org/) 3.55.0 | C | Rust | [jafreck/sqlite-rs](https://github.com/jafreck/sqlite-rs) |
| [zstd](https://github.com/facebook/zstd) 1.5.7 | C | Rust (100% safe) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| [lz4](https://github.com/lz4/lz4) | C | Rust | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

<details>
<summary>Migration stats &amp; highlights</summary>

**SQLite**

- **Scale:** 13 crates, 259 Rust files (~348k lines), and zero external dependencies.
- **Safety:** 12 crates forbid `unsafe`; the `capi` crate isolates it.
- **Compatibility:** 343 exported `sqlite3_*` symbols; bidirectional on-disk compatibility (B-tree, WAL, `WITHOUT ROWID`, `VACUUM`); FTS3/4/5, R-tree, JSON/JSONB, and session support.
- **Verification:** 2,070 tests. [SQLite port architecture](https://github.com/jafreck/sqlite-rs/blob/main/docs/architecture.md)

**zstd**

- **Scale:** 114 C files ported to 5 crates and 91 Rust files (75.5k lines), with no `unsafe` code.
- **Verification:** 734 tests and bit-for-bit output parity for levels `-1` through `-19`, multithreading (`-T4`), long-distance matching (`--long`), and dictionaries (`--train`/`-D`). [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md)

**lz4**

- **Verification:** Bit-for-bit compressed-output parity across block, high-compression (HC), and frame modes.

</details>

---

## Quick Start

### Prerequisites

- **Node.js 26+** (pinned in `.nvmrc`)
- **Git** and a **SCIP indexer** for your source language (e.g., `scip-typescript`, `scip-python`, `scip-clang`, `scip-go`, `rust-analyzer`, `scip-dotnet`)
- **Copilot CLI** (`copilot`, with `--usage-output-file` support) or **Claude Code CLI** (`claude`) on `PATH` (or `agents.runtime: "replay"` for deterministic offline replay)

### Minimal Planning Configuration

```json
{
  "projectName": "my-migration",
  "source": {
    "path": "../legacy-app",
    "language": "python"
  },
  "target": {
    "outputPath": "./migrated",
    "language": "typescript"
  }
}
```

AAMF supplies default build and test commands for the target language. Before certification, configure a [source-policy analyzer and any required dependency graph provider](docs/configuration.md#structured-verification-evidence). An analyzer or a scoped waiver is required when the pack cannot establish the requested evidence.

### CLI Commands

```bash
npm install && npm run build

# 1. Check prerequisites
npx aamf preflight -c migration.config.json [--json] [--skip-index]

# 2. Run a migration (optionally preview it)
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|oracle|verified|final] [--dry-run] [--log-level info]

# 3. Resume an interrupted run or rewind to a checkpoint
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>]

# 4. Retry a task or unit, optionally with new guidance or a different model
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]

# 5. Verify and adopt your own fix (a commit or patch)
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]

# 6. Inspect progress, failures, or cost
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]

# 7. Export the run head, a safe point, or a unit version to a branch you choose
npx aamf export [head|safe:<name>|unit:<id>[@vN]] -c migration.config.json --ref refs/heads/<branch> [--expect <oid>]

# 8. In a separate terminal, watch live or historical progress, or export the dashboard
npx aamf visualize -c migration.config.json [--plan .aamf/plan/frozen-plan.json] [--port 4173] [--host 127.0.0.1] [--open] [--output dashboard.html]
```

Start `visualize` before or during `run`/`resume` to follow live progress; it also works after the migration exits. Use `--plan <path>` without `-c` to preview a plan before running.

Use `--output dashboard.html` to save a self-contained snapshot (up to 50 MiB). Raw migration logs and agent transcripts are not included. The current ledger schema requires a fresh state directory when starting a migration with an older `run.db`.

For full configuration options, policy controls, language pack overrides, and coverage thresholds, see [docs/configuration.md](docs/configuration.md).
