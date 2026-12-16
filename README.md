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

## How a Migration Runs

1. **Understand the source.** AAMF indexes the original codebase, records its build and test baseline, and maps how its modules depend on each other.
2. **Plan the target.** An architect agent proposes the target project layout and shared conventions, then AAMF breaks the work into dependency-ordered units.
3. **Port in parallel.** Many agents work at once, each in its own sandboxed workspace with only the context its unit needs. A unit is accepted only after it builds, passes its tests and clears an independent audit.
4. **Converge on the whole program.** AAMF builds and tests the full project, compares it against the original's behavior, and sends any failures back to agents for repair.
5. **Finish and report.** A final parity audit, end-to-end tests and documentation complete the port, along with a report of what was verified and what it cost.

You can stop at any stage, review the result and resume later. Want the internals? See the [architecture guide](docs/architecture.md).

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

| Project | Source | Target | Repository |
|---------|--------|--------|------------|
| [zstd 1.5.7](https://github.com/facebook/zstd) | C | Rust (100% safe) | [jafreck/zstdr](https://github.com/jafreck/zstdr) |
| lz4 | C | Rust | [jafreck/lz4r](https://github.com/jafreck/lz4r) |

### Migration Stats & Highlights

**zstd · Compression library and CLI**

- **Scale:** 114 C source files ported to 5 Rust crates with 91 Rust files and 75.5k lines of code.
- **Verification:** 734 tests and bit-for-bit compressed-output parity for levels `-1` through `-19`, multithreaded compression (`-T4`), long-distance matching (`--long`), and dictionary training and use (`--train` and `-D`).
- **Performance:** [Benchmark results](https://github.com/jafreck/zstdr/blob/main/docs/benchmarks.md).

**lz4 · Compression library**

- **Verification:** Bit-for-bit compressed-output parity across block, high-compression (HC), and frame modes.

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

AAMF fills in sensible build, test and lint commands for the target language; override them in `target.commands` if needed.

### CLI Commands

```bash
npm install && npm run build

# 1. Check that the sandbox, Git, agent CLI and toolchains are ready
npx aamf preflight -c migration.config.json [--json] [--skip-index]

# 2. Run a migration (optionally stop at a stage, preview with --dry-run, or watch live with --visualize)
npx aamf run -c migration.config.json [--until plan|skeleton|unit:<id>|oracle|verified|final] [--dry-run] [--visualize] [--visualize-port 4173] [--log-level info]

# 3. Resume an interrupted run, or rewind to an earlier checkpoint
npx aamf resume -c migration.config.json [--from-safe-point <name>] [--until <boundary>] [--visualize] [--visualize-port 4173]

# 4. Retry one task or unit, optionally with new guidance or a different model
npx aamf retry <target-id> -c migration.config.json [--guidance "<text>"] [--model <model>]

# 5. Verify and adopt your own fix (a commit or patch) into the run
npx aamf adopt <ref-or-patch> -c migration.config.json [--message "<msg>"]

# 6. Inspect progress, failures and cost
npx aamf inspect [overview|safe-points|units|tasks|obligations|cost|failures] -c migration.config.json [--json]

# 7. Open the live migration dashboard
npx aamf visualize -c migration.config.json [--plan .aamf/plan/frozen-plan.json] [--port 4173] [--host 127.0.0.1] [--open] [--output dashboard.html]
```

Set `agents.tokenBudget` to cap token spend; `inspect cost` shows usage and estimated cost so far.

For all configuration options, see [docs/configuration.md](docs/configuration.md). For internals, see [docs/architecture.md](docs/architecture.md).
