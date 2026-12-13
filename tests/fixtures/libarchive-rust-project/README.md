# libarchive C to Rust fixture

This is a manual, large-codebase showcase fixture for migrating upstream
[libarchive](https://github.com/libarchive/libarchive) (~153k LOC C, BSD-2-Clause)
and its `bsdtar` frontend to idiomatic Rust, verified by an executable policy and
C ↔ Rust differential oracle.

## Scope and execution policy

- **Source scope:** The checkout root is `libarchive/libarchive`
  (`aamf-libarchive-fixture` branch), configured out-of-tree via CMake so Lore
  indexes the POSIX core library (`libarchive/`), frontend helpers
  (`libarchive_fe/`), and `bsdtar` CLI (`tar/`). Upstream test trees
  (`libarchive/test/`, `tar/test/`), Windows-specific shims, FreeBSD/SunOS ACL
  adapters, and external shell-out filter drivers (`lrzip`, `lzop`, `grzip`,
  `program`) are excluded from migration tasks while remaining available to the
  oracle.
- **Safe core + isolated C-ABI bindings:** All core crates (archive state
  machines, entry metadata/ACL/xattr/sparse, streaming filter pipeline, format
  readers/writers, POSIX disk I/O, and `bsdtar`) must compile with
  `#![forbid(unsafe_code)]`, zero raw pointers, and zero C-wrapper crates. One
  strictly isolated boundary crate (`crates/libarchive-capi`,
  `cdylib`/`staticlib`/`rlib`) exports the public `archive_*` and
  `archive_entry_*` C ABI (`libarchive/archive.h`, `libarchive/archive_entry.h`)
  following the drop-in C-ABI adoption model.
- **Pure-Rust compression filters:** Built-in compression filters delegate to
  pure-Rust codec crates (`flate2` with `zlib-rs`, `libbz2-rs-sys`,
  `lzma-rust2`, `lz4_flex`, `ruzstd`) rather than linking C compression
  libraries.
- **Executable oracle (`verify-libarchive-rust.mjs`):**
  - `--policy` (`oracle.policyCommand`): scans the Rust workspace to reject
    prohibited FFI crates, reject `unsafe`/`extern "C"` outside
    `crates/libarchive-capi`, reject `#[link]` against C `libarchive`, and
    require `crates/libarchive-capi`, `bsdtar`, and `COPYING`.
  - `--capture` (`oracle.captureCommand`): runs upstream C `bsdtar` across a
    deterministic multi-format/filter matrix (`pax`, `ustar`, `gnutar+gzip`,
    `pax+bzip2`, `pax+xz`, `cpio/newc`, `zip`, `7zip`, `mtree`) and writes
    `reference-baseline.json` into `AAMF_ORACLE_DIR`.
  - `--differential` (`oracle.differentialCommand`): builds the Rust workspace
    and verifies 100% bidirectional C ↔ Rust interoperability across every
    reference-supported format (Rust extracting C archives and C extracting Rust
    archives with byte-identical payload SHA-256 digests).
- **Execution profile:** Frontier planning (`gpt-6.2-astra` at `max`),
  difficulty-scaled execution (`gpt-6.2-sol` across `high`/`xhigh`/`max`) with
  `long_context`, 3,000-line tasks, Phase 3.5 interface contracts, and Phase 4
  `sync-epoch` with the `ready-dag` scheduler (`levelsPerSync: 6`).

## Prepare the source

Run these commands from the AAMF repository root to fetch upstream
`libarchive/libarchive` onto the local `aamf-libarchive-fixture` branch (keep
the resolved commit fixed across `--resume` runs):

```bash
mkdir -p tests/fixtures/libarchive-rust-project/libarchive-src/libarchive
git -C tests/fixtures/libarchive-rust-project/libarchive-src/libarchive init -b aamf-libarchive-fixture
git -C tests/fixtures/libarchive-rust-project/libarchive-src/libarchive remote add origin https://github.com/libarchive/libarchive.git
git -C tests/fixtures/libarchive-rust-project/libarchive-src/libarchive fetch --depth 1 origin master
git -C tests/fixtures/libarchive-rust-project/libarchive-src/libarchive checkout -B aamf-libarchive-fixture FETCH_HEAD
git -C tests/fixtures/libarchive-rust-project/libarchive-src/libarchive log -1 --format='%H %ci %s'
```

Install prerequisites: Clang, CMake, the Rust stable toolchain (`rustfmt` +
`clippy`), a Lore-compatible `scip-clang`, Node.js 24+, and an authenticated
Copilot CLI.

Build the C reference library, `bsdtar`, `libarchive_test`, and Lore-validated
`compile_commands.json`:

```bash
node tests/fixtures/libarchive-rust-project/prepare-libarchive-source.mjs
```

Optionally verify the C reference baseline standalone:

```bash
node tests/fixtures/libarchive-rust-project/verify-libarchive-rust.mjs --capture
```

## Validate and run

From the AAMF repository root:

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/libarchive-rust-project/migration.config.json --json

# Stage 1: run through Phase 3 and review planning/schedule artifacts.
node dist/index.js migrate -c tests/fixtures/libarchive-rust-project/migration.config.json --phase 3

# Stage 2: resume through Phases 4–8.
node dist/index.js migrate -c tests/fixtures/libarchive-rust-project/migration.config.json --resume
```

### Pre-Phase-4 review gate

Inspect `tests/fixtures/libarchive-rust-project/.aamf/migration/libarchive-to-rust/artifacts/planning/`
(`schedule-report.md`, `compilation-units.json`, `strategy.md`,
`interface-contracts.md`) before resuming:

- **Parallel peer formats:** confirm independent format readers/writers sit as
  parallel peer crates above `archive-core`/`archive-entry`/`archive-filters`.
- **Monolithic file splitting:** confirm high-LOC format files (`tar`, `zip`,
  `7zip`, `iso9660`, `rar`/`rar5`, `pax`, `write_disk_posix`) receive distinct
  submodule ownership via `symbolTargetMappings`.
- **C-ABI isolation:** confirm `crates/libarchive-capi` sits at the top of the
  workspace DAG exporting `archive_*` / `archive_entry_*` without leaking
  `unsafe` into core crates.
