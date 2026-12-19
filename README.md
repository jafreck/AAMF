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

- **Node.js 26+** and npm.
- **Git 2.36+** and a local filesystem that supports SQLite WAL, file locking, and Git worktrees.
- Working OS confinement: `/usr/bin/sandbox-exec` on macOS or `/usr/bin/bwrap` (bubblewrap with usable namespaces) on Linux. AAMF requires confinement; do not disable it to bypass a failed probe.
- A **SCIP indexer** for the source language and the target's compiler, build tools, and test runner. Lore bundles the TypeScript/JavaScript and Python indexers.
- One provider CLI: **Copilot CLI** (`copilot`, the default) or **Claude Code CLI** (`claude`, configured with `agents.runtime: "claude-code"`). For deterministic offline runs, use `agents.runtime: "replay"` with fixtures instead.
- Keep the source, target, and state in separate directories on one host. Use a new state directory for each run. When reusing a target, use a non-shallow Git repository with its starting content committed; AAMF starts from `HEAD`, not local edits.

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

Language packs provide available target defaults, but they do not guarantee that a particular project builds or has all required verification evidence. Before certification, configure a source-policy analyzer and any required dependency graph provider, or add explicit scoped waivers where permitted. See the [source-policy verification contract](verification.md#source-policy).

### CLI Commands

Build the CLI from the repository root. The examples below use `node dist/index.js`; when AAMF is installed, use `aamf` with the same arguments.

```bash
npm ci
npm run build
node dist/index.js --help

# 1. Check the configuration and required local tools
node dist/index.js preflight -c migration.config.json

# 2. Preview the work plan without dispatching model work
node dist/index.js run -c migration.config.json --dry-run

# 3. Start a migration and resume it at later boundaries
node dist/index.js run -c migration.config.json --until plan
node dist/index.js resume -c migration.config.json --until skeleton
node dist/index.js resume -c migration.config.json --until verified
node dist/index.js resume -c migration.config.json

# 4. Retry a task with new guidance
node dist/index.js retry task:parse -c migration.config.json --guidance "Preserve invalid-input errors"

# 5. Verify and adopt your own fix
node dist/index.js adopt ./fix.patch -c migration.config.json --message "Preserve invalid-input errors"

# 6. Inspect progress, failures, or cost
node dist/index.js inspect overview -c migration.config.json

# 7. Export an accepted revision to a branch you choose
node dist/index.js export safe:final -c migration.config.json --ref refs/heads/my-migration

# 8. Watch live or historical progress
node dist/index.js visualize -c migration.config.json --port 4173
```

Migration and resume commands use the configured provider unless `agents.runtime` is `replay`. A dry run is a projection, not evidence. `export` publishes a local ref; it does not push to a remote or check out the result on your branch. Start `visualize` before or during a run to follow live progress, or use it after the migration exits. For configuration fields, see the [configuration schema](src/configuration.ts); for verification and migration stages, see [verification.md](verification.md) and the [flow guide](docs/flow.md).

### Watch a run

`visualize` serves a read-only view of the ledger on `127.0.0.1` and refreshes every second, including while a writer is running. It checks the ledger's layout and integrity once at startup; each refresh then checks only the schema version and reads the ledger only when its revision changed. `report --html > run.html` writes a static snapshot and `report` writes Markdown.

* **Graph.** Every stage is drawn from the ledger: a **Setup** group chains source, proposal and scaffold (stages 0 to 2) into the units, then the units, functional checks and parity follow. **Units** shows one card per unit and stage group; double-click a card to switch to **Tasks** with that group open, and double-click a group there to open or close it. A flow of more than 600 tasks starts with every group closed except those running, failed or interrupted; **Expand all** and **Collapse all** override this. The graph is laid out by ELK's layered algorithm in a Web Worker, so a large graph never blocks the page: groups and stages read left to right, and steps inside a group top to bottom. An edge that a longer path already implies is not drawn. When steps or groups share the same prerequisites and dependents and would form a row wider than a fixed width, they are packed into a dashed **N siblings** block, joined by one edge to each prerequisite and each dependent. Below half scale, nodes show only their titles, enlarged in powers of two so they stay legible as you zoom out.
* **Fan-out and retries.** Stage 4 repairs are drawn as check → resolve → admit chains. A node with `↻n` was retried and `⑂n` counts its repair packages. The ledger does not record how many repair packages ran in parallel, so the graph does not show it.
* **Inspector.** Click any node, group, stage or session. Clicking a node or group also highlights its whole dependency chain, transitively in both directions: the steps of its own group it waits for and those waiting for it, and every unit or stage on the chain as a whole. Everything else fades. **Overview** shows state and totals, **Attempts** each try with its outcome and feedback, **Agents** each call's brief, result, usage and error, and **Checks** each gate's build, lint and test output and exit code. The **Timeline** view lays every attempt on one wall-clock axis, below a **Sessions** lane that shows each session, how it ended, and the generation a rewind, retry or adoption started.
* **Cost and timing.** The header's elapsed time, cost, tokens, agent calls and attempts cover every generation of the run, and are labelled so once there is more than one; the graph shows the current generation. Totals sum only calls that reported usage, and the page says how many did. A missing value shows `—`, never zero.

The ledger stores each agent's brief, structured result, errors and usage, but **not** raw model transcripts. That private text and gate output are sent only by the live `visualize` server on demand; the snapshot, report and static HTML never contain them.

`npm run sql` compiles the `.sql` files under `src/state/sql/` and `tests/sql/` into separate, gitignored modules. Only the runtime queries ship with the CLI. `npm run client` bundles the browser client into `client.generated.ts`. Build, typecheck, dev and Vitest run both generators automatically. To try the views without a provider, run `npm run sql` before `node tests/qualification/demo.ts <directory>` on a fresh checkout. The demo writes a synthetic ledger with retries and repair fan-out into a new or empty directory.
