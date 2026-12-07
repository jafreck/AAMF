# SQLite C to Rust fixture

This is a manual, large-codebase migration fixture for migrating upstream
[SQLite](https://github.com/sqlite/sqlite) (modular C source tree) to idiomatic
Rust, verified by an executable oracle that runs SQLite's unmodified upstream
reference test suite and `sqllogictest` against **both** the C reference library
and the migrated Rust target via isolated Rust C-ABI bindings.

## Scope and execution policy

- **Source scope:** The checkout root is `sqlite/sqlite` (`aamf-sqlite-fixture`
  branch), configured out-of-tree with `--disable-amalgamation` so Lore indexes
  the modular C engine (`src/*.c`, `ext/fts3`, `ext/rtree`, `ext/session`,
  `ext/rbu`, `ext/misc/stmt.c`, and generated parser/opcode/FTS5 files under
  `generated/`). Upstream C-internal test files (`src/test*.c`), `src/tclsqlite.c`,
  `test/`, and `tool/` stay outside migration tasks while remaining accessible to
  the oracle.
- **Safe core + isolated C-ABI bindings:** Core engine crates (tokenizer, parser,
  planner, VDBE, B-tree, pager, WAL, VFS, FTS3/FTS5, R-tree, JSON, math,
  session/RBU) must be pure safe Rust with zero `unsafe` blocks, zero raw
  pointers, and zero SQLite/FFI wrapper crates. One strictly isolated boundary
  crate (`crates/sqlite-capi`, `cdylib`/`staticlib`) exports the public
  `sqlite3_*` C API (`generated/sqlite3.h`) so the oracle can link SQLite's
  unmodified upstream Tcl test harness identically against both C and Rust.
- **Executable oracle (`verify-sqlite-rust.mjs`):**
  - `--policy` (`oracle.policyCommand`): deterministically scans the Rust
    workspace to reject prohibited SQLite/FFI wrapper crates (`rusqlite`,
    `libsqlite3-sys`, `sqlite3-sys`, `cc`, `bindgen`, etc.), reject `unsafe` /
    `extern "C"` outside `crates/sqlite-capi`, reject `#[link]` against C
    `sqlite3`, and require the `crates/sqlite-capi` `cdylib`/`staticlib` target.
  - `--capture` (`oracle.captureCommand`): builds two public-`sqlite3.h` runners
    (`tclsqlite.c` + public-API Tcl shim and a `sqllogictest` runner) against the
    C reference `libsqlite3`, executes the upstream public-API `test/*.test`
    suite (hundreds of upstream `.test` files / 35k+ assertions) plus
    `sqllogictest`, and writes `reference-baseline.json` into `AAMF_ORACLE_DIR`.
  - `--differential` (`oracle.differentialCommand`): builds the Rust workspace,
    links the **exact same** Tcl and `sqllogictest` runners against the Rust
    `crates/sqlite-capi` library, and requires 100% pass parity on every
    reference-passing upstream test file and every `sqllogictest` check.
- **Models, reasoning scaling, and 1M context:**
  - Planning steps (`knowledge-builder`, `migration-planner`, `adjudicator`,
    `interface-contract-designer`, `idiomatic-planner`) run on frontier
    **`gpt-6.2-astra`** at **`max`** reasoning effort.
  - Implementation and per-task parity verification run on **`gpt-6.2-sol`**
    at **`high`** (normal, score < 65), **`xhigh`** (heavy, score 65–84),
    or **`max`** (critical, score ≥ 85). Escalated coding retries use their
    routed tier; complex tasks without a routing tier use **`xhigh`**.
  - The `parity-failure-resolver` runs on **`gpt-6.2-sol`** at **`xhigh`**.
    The `final-parity-checker` and `idiomatic-reviewer` retain **`max`**.
  - **Every invocation** uses **`long_context`** (1M context window).
- **Task sizing and coalescing:** `pipeline.maxLinesPerTask` is set to **3,000**
  lines, relying on AAMF's built-in fixed-point same-file packing and
  post-Phase-3.5 target-file/small-task coalescing to reduce small-task
  fragmentation while preserving compilation-unit boundaries, DAG acyclicity,
  `symbolTargetMappings` ownership, and safe parallel width
  (`maxParallelAgents: 12`, sync epochs).

## Prepare the source

Run these commands from the AAMF repository root to fetch upstream `sqlite/sqlite`
onto the local `aamf-sqlite-fixture` branch (keep the resolved commit fixed for
the duration of the migration and any `--resume` runs):

```bash
mkdir -p tests/fixtures/sqlite-rust-project/sqlite-src/sqlite
git -C tests/fixtures/sqlite-rust-project/sqlite-src/sqlite init -b aamf-sqlite-fixture
git -C tests/fixtures/sqlite-rust-project/sqlite-src/sqlite remote add origin https://github.com/sqlite/sqlite.git
git -C tests/fixtures/sqlite-rust-project/sqlite-src/sqlite fetch --depth 1 origin master
git -C tests/fixtures/sqlite-rust-project/sqlite-src/sqlite checkout -B aamf-sqlite-fixture FETCH_HEAD
git -C tests/fixtures/sqlite-rust-project/sqlite-src/sqlite log -1 --format='%H %ci %s'
```

Install prerequisites: Clang, Make, Tcl development headers/libraries (included
in the macOS Xcode SDK or `tcl-dev` on Linux), the Rust stable toolchain with
`rustfmt` and `clippy`, a Lore-compatible `scip-clang`, Node.js 22+, and an
authenticated Copilot CLI with access to `gpt-6.2-astra`, `gpt-6.2-sol`, and
`long_context`.

Build the modular C reference library, generated parser/opcode/FTS5 sources, and
Lore-validated `compile_commands.json`:

```bash
node tests/fixtures/sqlite-rust-project/prepare-sqlite-source.mjs
```

Optionally verify the C reference oracle baseline standalone before launching:

```bash
# Fast smoke check (~2s)
node tests/fixtures/sqlite-rust-project/verify-sqlite-rust.mjs --capture --suite smoke

# Full public-API upstream Tcl test suite + sqllogictest (~1.5m on 8 cores)
node tests/fixtures/sqlite-rust-project/verify-sqlite-rust.mjs --capture --suite full

# Optional: include an external sqllogictest corpus directory
SQLLOGICTEST_DIR=/path/to/sqllogictest/test \
  node tests/fixtures/sqlite-rust-project/verify-sqlite-rust.mjs --capture --suite full
```

## Validate and run

From the AAMF repository root:

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/sqlite-rust-project/migration.config.json --json

# Stage 1: run through Phase 3 (KB, planning, scaffolding, interface contracts,
# and schedule report) and review the workspace plan before Phase 4 execution.
node dist/index.js migrate -c tests/fixtures/sqlite-rust-project/migration.config.json --phase 3

# Stage 2: resume through Phases 4–8 (or continue an interrupted run).
node dist/index.js migrate -c tests/fixtures/sqlite-rust-project/migration.config.json --resume
```

### Pre-Phase-4 review gate

Before launching Stage 2 (`--resume`), inspect the planning artifacts under
`tests/fixtures/sqlite-rust-project/.aamf/migration/sqlite-to-rust/artifacts/planning/`,
starting with `schedule-report.md` (`schedule-report.json`),
`compilation-units.json`, `strategy.md`, and `interface-contracts.md`:

- **Task coalescing & line distribution:** confirm tasks pack cleanly toward the
  3,000-line budget without a long tail of tiny single-file fragments, and that
  `schedule-report.md` shows healthy effective parallel width.
- **Monolithic file splitting:** confirm high-LOC files (`vdbe.c`, `btree.c`,
  `pager.c`, `select.c`, `expr.c`, `where.c`, `build.c`, `pragma.c`, `fts5.c`)
  receive distinct submodule ownership via `symbolTargetMappings` when split
  across same-level tasks.
- **C-ABI crate contract:** confirm `crates/sqlite-capi` is cleanly isolated at
  the top of the Cargo workspace DAG and exposes the `sqlite3_*` symbols needed
  by `src/tclsqlite.c` and the `sqllogictest` runner.

Offline configuration, coalescing, and routing regression checks run with:

```bash
npm test -- tests/config/config-loader.test.ts tests/flow/steps/shared.test.ts tests/core/task-graph-builder.test.ts
```
