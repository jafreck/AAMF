# Slang C++ to Rust fixture

This is a manual, large-codebase showcase fixture for migrating upstream
[Slang](https://github.com/MikePopoloski/slang) (~140–150k LOC C++, MIT) — the
dominant IEEE 1800-2023 SystemVerilog preprocessor, parser, type-checker, and
elaborator — to pure, safe, `wasm32`-ready Rust, verified by an executable
policy and JSON AST differential oracle against C++ `slang`.

## Scope and execution policy

- **Source scope:** The checkout root is `MikePopoloski/slang`
  (`aamf-slang-fixture` branch), configured out-of-tree via CMake so Lore
  indexes `source/`, `include/slang/`, `tools/driver/`, and CMake-generated
  syntax/diagnostic/token definitions mirrored into `generated/`. Python
  bindings (`pyslang/`), vendored third-party headers (`external/`), auxiliary
  tools (`hier`, `reflect`, `rewriter`, `tidy`), and `tests/` are excluded from
  migration tasks while remaining available as reference assets and oracle
  inputs.
- **100% safe, `wasm32`-ready Rust:** Every crate in the target Cargo workspace
  must compile with `#![forbid(unsafe_code)]`, zero raw pointers, zero
  `extern "C"`, and zero C++ FFI or Wasmtime wrapper crates (`slang-rs`,
  `sv-lang`, `sv-lang-wasm`). C++ `BumpAllocator` pointer graphs and Boost
  concurrent containers map to typed arena indices (`u32` IDs into `Vec` arenas)
  and optional `rayon`/`dashmap` concurrency so core compiler crates compile
  cleanly to `wasm32-unknown-unknown`.
- **Executable oracle (`verify-slang-rust.mjs`):**
  - `--policy` (`oracle.policyCommand`): scans the Rust workspace to reject
    prohibited FFI/Wasmtime crates, reject any `unsafe`, raw pointers,
    `extern "C"`, or `#[link(...)]`, and require the `slang` CLI target and
    retained MIT `LICENSE`.
  - `--capture` (`oracle.captureCommand`): runs C++ `slang --ast-json -` over
    built-in IEEE 1800-2023 elaboration/diagnostic cases plus
    `tests/regression/all.sv` and `tests/regression/ast/**/*.{sv,v}`, strips
    volatile C++ pointer `addr` fields, hashes canonical JSON ASTs, and writes
    `reference-baseline.json` into `AAMF_ORACLE_DIR`.
  - `--differential` (`oracle.differentialCommand`): builds the Rust `slang`
    binary, runs the identical SystemVerilog corpus, and requires 100%
    exit-code and canonical JSON AST parity against the C++ reference baseline.
- **Execution profile:** Frontier planning (`gpt-6.2-astra` at `max`),
  difficulty-scaled execution (`gpt-6.2-sol` across `high`/`xhigh`/`max`) with
  `long_context`, 3,000-line tasks, Phase 3.5 interface contracts, and Phase 4
  `sync-epoch` with the `ready-dag` scheduler (`levelsPerSync: 6`).

## Prepare the source

Run these commands from the AAMF repository root to fetch upstream
`MikePopoloski/slang` onto the local `aamf-slang-fixture` branch (keep the
resolved commit fixed across `--resume` runs):

```bash
mkdir -p tests/fixtures/slang-rust-project/slang-src/slang
git -C tests/fixtures/slang-rust-project/slang-src/slang init -b aamf-slang-fixture
git -C tests/fixtures/slang-rust-project/slang-src/slang remote add origin https://github.com/MikePopoloski/slang.git
git -C tests/fixtures/slang-rust-project/slang-src/slang fetch --depth 1 origin master
git -C tests/fixtures/slang-rust-project/slang-src/slang checkout -B aamf-slang-fixture FETCH_HEAD
git -C tests/fixtures/slang-rust-project/slang-src/slang log -1 --format='%H %ci %s'
```

Install prerequisites: Clang (C++20), CMake ≥3.28, Python 3 (for Slang's
syntax/diagnostic generators), the Rust stable toolchain (`rustfmt` + `clippy`),
a Lore-compatible `scip-clang`, Node.js 24+, and an authenticated Copilot CLI.

Build the C++ reference `slang` library and CLI, mirror generated headers into
`generated/`, and validate `compile_commands.json` with Lore:

```bash
node tests/fixtures/slang-rust-project/prepare-slang-source.mjs
```

Optionally verify the C++ reference baseline standalone:

```bash
node tests/fixtures/slang-rust-project/verify-slang-rust.mjs --capture
```

## Validate and run

From the AAMF repository root:

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/slang-rust-project/migration.config.json --json

# Stage 1: run through Phase 3 and review planning/schedule artifacts.
node dist/index.js migrate -c tests/fixtures/slang-rust-project/migration.config.json --phase 3

# Stage 2: resume through Phases 4–8.
node dist/index.js migrate -c tests/fixtures/slang-rust-project/migration.config.json --resume
```

### Pre-Phase-4 review gate

Inspect `tests/fixtures/slang-rust-project/.aamf/migration/slang-to-rust/artifacts/planning/`
(`schedule-report.md`, `compilation-units.json`, `strategy.md`,
`interface-contracts.md`) before resuming:

- **Arena ownership & `wasm32` layering:** confirm foundational crates
  (`slang-numeric`, `slang-text`, `slang-diagnostics`, `slang-syntax`,
  `slang-parsing`) sit cleanly beneath `slang-ast`/`slang-analysis`/`slang-driver`
  using safe arena IDs rather than raw pointers.
- **Monolithic file splitting:** confirm high-LOC C++ files (`Compilation.cpp`,
  `Parser_expressions.cpp`, `Parser_members.cpp`, `Expression.cpp`,
  `Statement.cpp`, `Symbol.cpp`, `Scope.cpp`, `EvalContext.cpp`, `Lookup.cpp`,
  `ASTSerializer.cpp`) get distinct submodule ownership via
  `symbolTargetMappings`.
- **Schema fidelity:** confirm `scripts/syntax.txt`, `scripts/diagnostics.txt`,
  `scripts/tokenkinds.txt`, and `scripts/systemnames.txt` drive Rust enums and
  diagnostic tables consistently.
