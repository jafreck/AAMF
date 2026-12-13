# JTS Topology Suite Java to Rust fixture

This is a manual, large-codebase showcase fixture for migrating upstream
[JTS Topology Suite](https://github.com/locationtech/jts) (`modules/core`,
~150–200k LOC Java, electing the permissive **EDL-1.0 / BSD-3-Clause** license)
to pure, safe, `wasm32`-ready Rust with `geo-types` interoperability, verified
by an executable policy and XML conformance differential oracle against Java
JTS.

## Scope and execution policy

- **Source scope:** The checkout root is `locationtech/jts`
  (`aamf-jts-fixture` branch), indexed with `scip-java` over
  `modules/core/src/main/java/**/*.java` (excluding `java.awt` GUI adapters,
  Swing TestBuilder `modules/app`, examples, lab code, and external DB plugins
  in `modules/io`). Official XML conformance suites under
  `modules/tests/src/test/resources/testxml/` stay outside migration tasks and
  drive the differential oracle.
- **Permissive BSD-3 + `geo-types` wedge:** Porting from JTS under `EDL-1.0`
  (BSD-3-Clause) rather than C++ GEOS (LGPL-2.1) avoids copyleft taint while
  eliminating C++ `geos-sys` build pain and JVM dependencies. All workspace
  crates must compile with `#![forbid(unsafe_code)]` and expose idiomatic
  `geo-types` conversions so `georust/geo` and `apache/sedona-db` consumers can
  adopt JTS's full robust suite (`OverlayNG` precision-model snap-rounding,
  `RelateNG`, `BufferOp`/`OffsetCurve`, `Polygonizer`, `LineMerger`,
  `CoverageValidator`/`CoverageUnion`/`CoverageSimplifier`, `GeometryFixer`).
- **Safe arena graphs:** Cyclic Java object graphs (`QuadEdge`, `PlanarGraph`,
  `DirectedEdge`, `OverlayEdge`, `EdgeGraph`) are rewritten as safe arena/index
  structures rather than `Rc<RefCell<...>>` cycles.
- **Executable oracle (`verify-jts-rust.mjs`):**
  - `--policy` (`oracle.policyCommand`): scans the Rust workspace to reject
    prohibited FFI/JVM crates (`geos`, `geos-sys`, `gdal`, `jni`, `j4rs`),
    reject any `unsafe`, raw pointers, `extern "C"`, or `#[link(...)]`, and
    require the `jts-xml-runner` binary and retained BSD-3 `LICENSE`.
  - `--capture` (`oracle.captureCommand`): executes Java JTS's official XML test
    runner over `modules/tests/src/test/resources/testxml/{general,validate,robust}`
    and writes `reference-baseline.json` into `AAMF_ORACLE_DIR`.
  - `--differential` (`oracle.differentialCommand`): builds the Rust
    `jts-xml-runner` binary, runs every reference-passing XML conformance file,
    and requires 100% pass parity.
- **Execution profile:** Frontier planning (`gpt-6.2-astra` at `max`),
  difficulty-scaled execution (`gpt-6.2-sol` across `high`/`xhigh`/`max`) with
  `long_context`, 3,000-line tasks, Phase 3.5 interface contracts, and Phase 4
  `sync-epoch` with the `ready-dag` scheduler (`levelsPerSync: 6`).

## Prepare the source

Run these commands from the AAMF repository root to fetch upstream
`locationtech/jts` onto the local `aamf-jts-fixture` branch (keep the resolved
commit fixed across `--resume` runs):

```bash
mkdir -p tests/fixtures/jts-rust-project/jts-src/jts
git -C tests/fixtures/jts-rust-project/jts-src/jts init -b aamf-jts-fixture
git -C tests/fixtures/jts-rust-project/jts-src/jts remote add origin https://github.com/locationtech/jts.git
git -C tests/fixtures/jts-rust-project/jts-src/jts fetch --depth 1 origin master
git -C tests/fixtures/jts-rust-project/jts-src/jts checkout -B aamf-jts-fixture FETCH_HEAD
git -C tests/fixtures/jts-rust-project/jts-src/jts log -1 --format='%H %ci %s'
```

Install prerequisites: JDK 17+, Maven 3.9+, `scip-java`, the Rust stable
toolchain (`rustfmt` + `clippy`), Node.js 24+, and an authenticated Copilot CLI.

Compile JTS `modules/core` + `modules/tests` and generate the oracle reference
classpath:

```bash
node tests/fixtures/jts-rust-project/prepare-jts-source.mjs
```

Optionally verify the Java JTS reference baseline standalone:

```bash
node tests/fixtures/jts-rust-project/verify-jts-rust.mjs --capture
```

## Validate and run

From the AAMF repository root:

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/jts-rust-project/migration.config.json --json

# Stage 1: run through Phase 3 and review planning/schedule artifacts.
node dist/index.js migrate -c tests/fixtures/jts-rust-project/migration.config.json --phase 3

# Stage 2: resume through Phases 4–8.
node dist/index.js migrate -c tests/fixtures/jts-rust-project/migration.config.json --resume
```

### Pre-Phase-4 review gate

Inspect `tests/fixtures/jts-rust-project/.aamf/migration/jts-to-rust/artifacts/planning/`
(`schedule-report.md`, `compilation-units.json`, `strategy.md`,
`interface-contracts.md`) before resuming:

- **Parallel peer operation crates:** confirm `jts-overlay`, `jts-relate`,
  `jts-buffer`, `jts-valid`, `jts-polygonize`, `jts-coverage`, `jts-triangulate`,
  and `jts-simplify` sit as parallel peers over `jts-math`/`jts-geom`/`jts-noding`.
- **Arena graph contracts:** confirm `QuadEdge`, `PlanarGraph`, and
  `OverlayGraph` use index-based arenas rather than `Rc<RefCell<...>>` cycles.
- **XML runner & `geo-types` boundary:** confirm `jts-xml-runner` and the
  `geo-types` adapter crate sit cleanly at the top of the workspace DAG.
