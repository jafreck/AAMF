<h1 align="center">AAMF</h1>

<p align="center"><strong>Autonomous Agent Migration Framework</strong></p>

<p align="center">
  <a href="https://github.com/jafreck/AAMF/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/jafreck/AAMF/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 26+" src="https://img.shields.io/badge/node-26%2B-5FA04E?logo=node.js&logoColor=white">
  <img alt="TypeScript 7" src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white">
  <a href="vitest.config.ts"><img alt="Coverage thresholds" src="https://img.shields.io/badge/coverage-L%2FB%2FF%2FS%2090%2F76%2F90%2F89-0A7F5A"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

**Migrate large codebases to another language with coordinated coding agents and checks you can review.**

AAMF is an agent orchestration framework for large-scale language migrations, such as C to Rust or Python to TypeScript. It gives teams a way to port projects too large for a single agent while keeping control over what gets accepted.

**How a migration runs:** AAMF indexes the selected source, proposes a migration plan, and delegates bounded work to coding agents. It verifies integrated changes with configured builds, tests, audits, and (when supplied) behavioral comparisons. Inputs, decisions, and accepted revisions are recorded so you can inspect progress, guide repairs, and resume interrupted work.

**Delivery is explicit:** AAMF retains accepted revisions in Git but does not check out a result on your branch. Use `export` to publish a selected revision to a branch you choose.

See the [flow guide](docs/flow.md) for the migration stages and the [verification guide](verification.md) for evidence requirements.
For development, see [test commands and coverage](docs/configuration.md#tests-and-coverage).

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

---

## Quick Start

### Prerequisites

- **Node.js 26+** and npm.
- **Git 2.36+** and a local filesystem that supports SQLite WAL, file locking, and Git worktrees.
- Working OS confinement: `/usr/bin/sandbox-exec` on macOS, `/usr/bin/bwrap` (bubblewrap with usable namespaces) on Linux, or Windows AppContainer + Job Object via `.NET Framework csc.exe` on Windows (native `cmd.exe` shell). AAMF requires confinement; do not disable it to bypass a failed probe.
- A **SCIP indexer** for the source language and the target's compiler, build tools, and test runner. Lore bundles the TypeScript/JavaScript and Python indexers.
- One provider CLI: **Copilot CLI** (`copilot`, the default) or **Claude Code CLI** (`claude`, configured with `agents.runtime: "claude-code"`). For deterministic offline runs, use `agents.runtime: "replay"` with fixtures instead.
- Keep the source, target, and state in separate directories on one host. Use a new state directory for each run. When reusing a target, use a non-shallow Git repository with its starting content committed; AAMF starts from `HEAD`, not local edits.

### Installation

Install the CLI globally from npm:

```bash
npm install --global @jafreck/aamf
```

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

Language packs provide available target defaults and source checks, but they do not guarantee that a particular project builds or has all required verification evidence. Before certification, configure any required dependency graph provider or add explicit scoped waivers where permitted. See the [source-checks verification contract](verification.md#source-checks).

### CLI Commands

```bash
aamf --help

# 1. Check the configuration and required local tools
aamf preflight -c migration.config.json

# 2. Preview the work plan without dispatching model work
aamf run -c migration.config.json --dry-run

# 3. Start a migration and resume it at later boundaries
aamf run -c migration.config.json --until plan
aamf resume -c migration.config.json --until skeleton
aamf resume -c migration.config.json --until verified
aamf resume -c migration.config.json

# 4. Retry a task with new guidance
aamf retry task:parse -c migration.config.json --guidance "Preserve invalid-input errors"

# 5. Verify and adopt your own fix
aamf adopt ./fix.patch -c migration.config.json --message "Preserve invalid-input errors"

# 6. Inspect progress, failures, or cost
aamf inspect -c migration.config.json

# 7. Export an accepted revision to a branch you choose
aamf export safe:final -c migration.config.json --ref refs/heads/my-migration

# 8. Watch live or historical progress
aamf visualize -c migration.config.json --port 4173
```

Migration and resume commands use the configured provider unless `agents.runtime` is `replay`. A dry run is a projection, not evidence. `export` publishes a local ref; it does not push to a remote or check out the result on your branch. Start `visualize` before or during a run to follow live progress, or use it after the migration exits. For configuration fields, see the [configuration schema](src/configuration.ts); for verification and migration stages, see [verification.md](verification.md) and the [flow guide](docs/flow.md).

## Operate and recover

Use the same `-c migration.config.json` for every command, and use a fresh state directory for each new run. Lifecycle commands write JSON to stdout and diagnostics to stderr; exit 0 includes a requested pause, while failures are nonzero. `aamf <command> --help` shows the installed syntax.

| Situation | Action |
| --- | --- |
| New run | `aamf preflight -c migration.config.json`, then `aamf run -c migration.config.json --until plan`. Do not reuse an existing state directory. |
| Paused, cancelled or interrupted | After the previous writer is gone, `aamf resume -c migration.config.json` or `aamf resume -c migration.config.json --until unit:library`. Committed work remains; an unfinished attempt is not successful evidence. Send SIGINT (130) or SIGTERM (143) to cancel and let children drain. |
| Return to a boundary | `aamf rewind skeleton -c migration.config.json --until skeleton`, or `aamf resume -c migration.config.json --from-safe-point skeleton --until skeleton`. To rewind to a unit publication, use `cut:<unit-id>` or the one-based `cut-N` in the active history, not `unit:<id>`. |
| Redo a task or unit | Preview with `aamf retry task:parse -c migration.config.json --dry-run`, then `aamf retry task:parse -c migration.config.json` or `aamf retry unit:library -c migration.config.json`. Retry includes affected dependents; a conflict may need an earlier rewind. |
| Change retry instructions | `aamf retry task:parse -c migration.config.json --guidance "Preserve invalid-input errors"` (repeatable) and/or `--model <name>`. Previously spent attempts and usage are not refunded. |
| Adopt an operator fix | After all units publish, `aamf adopt ./fix.patch -c migration.config.json --message "Preserve invalid-input errors"` or supply a commit. Only permitted task paths and shared unit entry files are eligible, excluding finalization paths, assets and build artifacts. Workspace and cold checks precede `adopted`; run `aamf resume` to regain final assurance. Local unstaged edits are not imported. |
| Export an accepted revision | `aamf export safe:final -c migration.config.json --ref refs/heads/my-migration`. Sources are `head`, `safe:<name>` and `unit:<id>[@vN]`; use a fully qualified branch or tag, not a checked-out branch. By default the expected destination is the value observed when the request is created; `--expect <old-oid>` requires a reviewed old value. Export does not push or check out, and `resume` does not replay an interrupted export: inspect the destination, resolve any competing change, then retry `export` explicitly with the expected value. |
| Inspect | `aamf inspect -c migration.config.json`, `aamf inspect failures -c migration.config.json`, or `--view` with `overview`, `units`, `tasks`, `obligations`, `safe-points`, `cost` or `failures`. |

`run`, `resume`, `rewind` and `retry` accept `--until <boundary>` (`init`, `plan`, `skeleton`, `unit:<id>`, `oracle`, `verified` or `final`; default `final`) and `--dry-run` or `--plan` previews. A requested boundary that is already behind the current head is an error; rewind first to request it. If a transition or adoption was interrupted, use plain `resume` before requesting another transition.

Rewind and retry change which work is current, not your Git branches, and start a new generation. Plan proposals (`plan`), decision attempts (`skeleton`, Stage 3 `inputs`, `task`, `integrate`, `api`, `replan`, `sync` and `publish` decisions, `final:e2e-tester` and `final:doc-writer`), and convergence loops (`oracle`, `parity`, `verified`, `final`) get fresh attempt budgets (including `maxAuditRounds` and blocker-stall counters) in each session. Resume, rewind and retry preserve prior attempts and do not refund spend.

Configuration is bound to the run: planning requirements or guidance changes need a rewind to `init`; verification-profile changes need a rewind to `init` or `plan`; source selection, assets and the state directory are immutable; structural plan settings are fixed once a proposal exists. Provider, routing and resource changes apply to future assignments, not existing evidence. Use the [findings protocol](verification.md#findings-and-repair-authority) for repair authority: explicit `repairPaths` cannot expand the frozen scope, and a gate failure that reports no repair paths authorizes only a local retry inside that scope for task, defer-audit and unit decisions and Stage 4 workspace convergence. Logs, stack traces and diagnostic locations never grant paths.

Pause the writer, then run `aamf backup ./run-backup` to a new directory outside the source, target and state roots. Keep `run.db`, `git.bundle` and `manifest.json` together and private. The backup covers the ledger, baseline and pinned Git objects; preserve the target repository separately, since a branch clone alone omits AAMF's pins and copying only a live `run.db` can omit WAL data. To restore, use matching config, source, executable and toolchain with empty or absent target and state directories: `aamf restore ./run-backup`, then `aamf preflight` and `resume`.
