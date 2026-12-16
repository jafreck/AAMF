<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/node-24%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="docs/configuration.md#coverage"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2090%2F76%2F90%2F89-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

**Point AAMF at a large codebase and get it back in another language — building, tested, and checked against the original's behavior.**

AAMF is an agent orchestration framework for large-scale language migrations: C to Rust, C++ to Rust, Python to TypeScript, and more. It splits a codebase of hundreds of thousands of lines into units, runs many coding agents in parallel to port them, and doesn't accept any work it can't verify. You get a migrated project with a Git history you can audit, not a pile of unreviewed AI output.

- **Built for scale.** Agents work on small, dependency-ordered pieces with just the context they need, so migrations far larger than any context window stay coherent.
- **Verified, not trusted.** Every change must build, pass tests and survive an independent audit. When you provide one, a differential oracle checks the port against the original program's real behavior.
- **Safe to leave running.** Agents run in OS-level sandboxes. Every accepted change is a Git commit, and runs resume from named checkpoints after a crash or a pause.
- **Steerable.** A short config picks the languages; optional policy and guidance control style, dependencies and unsafe code. You can retry a single unit with new instructions or adopt your own fix mid-run.
- **Bring your own agent.** Works with GitHub Copilot CLI or Claude Code, with per-role model selection and token budgets.

For an overview of the migration process and its architecture, see [docs/architecture.md](docs/architecture.md).

## Demo

<p align="center">
  <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">
    <img src="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.webp" alt="AAMF visualizes a large code migration from source analysis and planning through parallel implementation and verification" width="100%">
  </a>
  <br>
  <sub>
    Watch AAMF analyze a codebase, plan its migration, coordinate parallel agent work, and verify the integrated result.
    <a href="https://github.com/jafreck/AAMF/releases/download/demo-assets/aamf-migration-demo.mp4">Download full-resolution MP4 (1536×864)</a>.
  </sub>
</p>

## Projects Ported Using AAMF

| Project | Source | Target | Highlights | Repository |
|---------|--------|--------|------------|------------|
| [zstd](https://github.com/facebook/zstd) 1.5.7 compression library & CLI | C (114 files) | Pure safe Rust (5 crates, 91 `.rs` files, 75.5k LOC) | Zero `unsafe` code, bit-for-bit identical compressed output (`-1`..`-19`, `-T4`, `--long`, `--train`/`-D`), 734 tests · [Benchmarks](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| lz4 compression library | C | Rust | Bit-for-bit identical compressed output across block, HC, and frame modes | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

**Next migration:** [Apache Celeborn Worker to Rust](docs/migrations/celeborn-worker-rust.md), with production release gates for recovery, remote storage, mixed-cluster interoperability, and performance.

---

## Quick Start

### Prerequisites

- **Node.js 24+** (pinned in `.nvmrc`)
- **Git** and a **SCIP indexer** for your source language (e.g., `scip-typescript`, `scip-python`, `scip-clang`, `scip-go`, `rust-analyzer`, `scip-dotnet`)
- **Copilot CLI** (`copilot`, with `--usage-output-file` support) or **Claude Code CLI** (`claude`) on `PATH` (or `agents.runtime: "replay"` for deterministic offline replay)

### Minimal 10-Line Configuration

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

Target build, test, unit-build, unit-test, lint, and format commands are automatically hydrated from the target Language Pack unless overridden in `target.commands`.

### CLI Commands

```bash
npm install && npm run build

# 1. Check that the sandbox, Git, agent CLI and toolchains are ready
npx aamf preflight -c migration.config.json [--json] [--skip-index]

# 2. Run a migration (optionally stopping at a clean boundary, previewing with --dry-run, or serving the live task graph with --visualize)
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|oracle|verified|final] [--dry-run] [--visualize] [--visualize-port 4173] [--log-level info]

# 3. Resume an interrupted run or rewind cleanly to a named safe point
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>] [--visualize] [--visualize-port 4173]

# 4. Surgically retry a specific task or compilation unit with transitive invalidation
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]

# 5. Verify and adopt an explicit operator commit ref or unified patch into integration
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]

# 6. Read-only inspection of the ledger and Git state
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]

# 7. Live left-to-right migration task graph visualizer (including pre-start plan preview & static HTML export)
npx aamf visualize -c migration.config.json [--plan .aamf/plan/frozen-plan.json] [--port 4173] [--host 127.0.0.1] [--open] [--output dashboard.html]
```

Every progress snapshot also writes `<stateDir>/progress.html` atomically alongside `progress.json` and `progress.md` so an offline, color-coded left-to-right task graph is always in sync on disk.

`inspect cost` shows recorded input and output tokens, cache usage, metering coverage, and estimated USD at the configured model rates. Set `agents.tokenBudget` to stop admitting new attempts when the run reaches its token limit. Retries and rewound work still count; estimates are not provider invoices.

For full configuration options, policy controls, language pack overrides, and coverage thresholds, see [docs/configuration.md](docs/configuration.md). For how the pipeline works internally, see [docs/architecture.md](docs/architecture.md).
