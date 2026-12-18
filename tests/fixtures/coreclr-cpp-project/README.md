# CoreCLR C++ to Rust fixture

This is a manual, large-codebase migration fixture for the native implementation
of [.NET CoreCLR 10.0.16](https://github.com/dotnet/runtime/tree/v10.0.16/src/coreclr).
It does not vendor upstream code, download it during unit tests, or launch paid
agent runs automatically.

## Scope and execution policy

- The checkout root is `dotnet/runtime`, but only C/C++ sources and headers under
  `src/coreclr` become migration tasks. This includes the VM, GC, JIT, metadata,
  PAL, native hosting, debugging/profiling, and native tools. Managed
  `System.Private.CoreLib`, Mono, and the rest of the managed libraries are not
  rewritten. Assembly and generated definitions need explicit treatment in the
  migration plan.
- All scenarios, including recovery, use **`gemini-4-neon`**. Planning, interface
  design, parity review, and boundary recovery use **max** reasoning. Routine
  implementation and test writing use **medium** effort; documentation uses
  **low**. Difficulty routing is disabled so large tasks cannot select a different
  model or override this effort policy.
- Phase 4 uses **sync epochs**: two dependency levels per epoch, compilation-unit
  ordering, build/test validation every epoch, up to five convergence attempts,
  and consolidated test writing per epoch/unit. Interface contracts are enabled.
- The task-size setting is **5,000 source lines**, with 12 parallel agents and
  serialized Cargo verification. This is a splitting/packing limit, not a strict
  ceiling: the splitter may preserve oversized individual functions, while
  dependency/SCC boundaries can produce smaller tasks. Scale throughput through
  parallel tasks and epochs rather than oversized individual assignments.
- Long context, two-hour agent invocations, a four-hour Phase 0 timeout, and
  30-minute verification commands accommodate the source size. The token budget
  is **2 billion tokens**, a deliberately large ceiling, not a cost estimate.
  Review the preflight forecast and lower the budget/concurrency before launching
  if needed.
- Native Rust is required, not a wrapper around the original CLR. Unlike a
  compression-library port, a runtime may need carefully isolated unsafe Rust
  and OS FFI for GC, JIT memory, ABI, and platform boundaries.

## Prepare the source

Run these commands from the AAMF repository root to fetch upstream
`dotnet/runtime` **v10.0.16**, the latest stable release verified on 2026-12-12,
onto the local `aamf-coreclr-fixture` branch. Do not fetch the moving `main`
branch; keep this release fixed for the duration of the migration and any
`--resume` runs:

```bash
mkdir -p tests/fixtures/coreclr-cpp-project/runtime-src/runtime
git -C tests/fixtures/coreclr-cpp-project/runtime-src/runtime init -b aamf-coreclr-fixture
git -C tests/fixtures/coreclr-cpp-project/runtime-src/runtime remote add origin https://github.com/dotnet/runtime.git
git -C tests/fixtures/coreclr-cpp-project/runtime-src/runtime fetch --depth 1 origin tag v10.0.16
git -C tests/fixtures/coreclr-cpp-project/runtime-src/runtime checkout -B aamf-coreclr-fixture FETCH_HEAD
git -C tests/fixtures/coreclr-cpp-project/runtime-src/runtime log -1 --format='%H %ci %s'
```

These are first-time setup commands; once Phase 0 starts, reuse the same commit
on subsequent `--resume` runs so Lore indexing and checkpoints remain consistent.
To refresh before starting a fresh migration, verify the newest stable release
on the [upstream releases page](https://github.com/dotnet/runtime/releases/latest),
update the tag above and the [fixture version table](../README.md), then re-run
the `fetch` and `checkout -B` commands and rebuild `compile_commands.json`.
Never refresh a checkout used by an ongoing migration. The checkout and
generated migration output are ignored by Git.

Install the upstream platform prerequisites from the
[runtime workflow guide](https://github.com/dotnet/runtime/blob/main/docs/workflow/README.md)
and [CoreCLR build guide](https://github.com/dotnet/runtime/blob/main/docs/workflow/building/coreclr/README.md),
including Clang, CMake, Ninja, and Python. Also install the Rust stable toolchain
with rustfmt and Clippy, a Lore-compatible `scip-clang`, Node.js 26+, and an
authenticated Copilot CLI with access to `gemini-4-neon` and long context.

Generate a real native build and compilation database; do not fabricate compile
commands or rely on text-only indexing:

```bash
(
  cd tests/fixtures/coreclr-cpp-project/runtime-src/runtime
  ./src/coreclr/build-runtime.sh -debug -cmakeargs "-DCMAKE_EXPORT_COMPILE_COMMANDS=ON"

  # Linux x64 example; use the triplet emitted by your build.
  # For Apple Silicon macOS this is normally osx.arm64.Debug.
  cp artifacts/obj/coreclr/linux.x64.Debug/compile_commands.json compile_commands.json
)
```

Keep the build directories and generated headers in place. The database is
published at the checkout root so Lore can discover it while retaining valid
working directories within that root. One local build only indexes its active
platform/architecture/features; inspect the coverage report and supply additional
build variants as needed before treating this as a full cross-platform rewrite.
Preflight must certify migration-grade indexing, including VM/GC/JIT coverage and
`EEStartup`; it must not be bypassed if the local build is insufficient.

## Validate and run

From the AAMF repository root:

```bash
npm run build
node dist/index.js preflight -c tests/fixtures/coreclr-cpp-project/migration.config.json --json

# Stage 1: run through Phase 3 (planning, scaffolding, interface contracts, and schedule report)
# and review the resulting plan before committing Phase 4 tokens.
node dist/index.js migrate -c tests/fixtures/coreclr-cpp-project/migration.config.json --phase 3

# Stage 2: once the plan is approved, resume into Phases 4–8 (or continue an interrupted run)
# without discarding the checkpoint.
node dist/index.js migrate -c tests/fixtures/coreclr-cpp-project/migration.config.json --resume
```

### Pre-Phase-4 review gate

Before launching Stage 2 (`--resume`), inspect the planning artifacts under
`tests/fixtures/coreclr-cpp-project/.aamf/migration/coreclr-to-rust/artifacts/planning/`,
starting with `schedule-report.md` (and machine-readable `schedule-report.json`),
`compilation-units.json`, `strategy.md`, and `interface-contracts.md`:

- **Compilation-unit DAG depth and sibling-unit width:** verify peer subsystems
  sit in parallel layers where real source dependencies allow rather than in an
  unnecessary linear crate chain, while keeping genuine cycles together.
- **Effective generation-stage widths:** inspect stage widths *after*
  target-file conflict batching (not just raw task-DAG width or
  `maxParallelAgents`), and check the share of stages and tasks forced into
  singletons.
- **Target-file contention hotspots:** inspect target files claimed by many
  tasks or causing intra-level conflicts. During Phase 3.5, `interface-contract-designer`
  receives multi-task source files and `sameLevelPeers` via `unitTasks` and can
  emit `symbolTargetMappings` (a shared read-only facade module plus dedicated
  submodules per task) to give independent tasks from monolithic C++ files
  exclusive target-file ownership.
- **Compiled interface contracts:** confirm foundational types and cross-crate
  interfaces have clear ownership and compile cleanly.

If the plan has avoidable serialization, refine `guidance` and re-run Phase 3
only (`--from-phase 3 --phase 3`). If serialization reflects real dependencies,
explicitly accept it before resuming. Keep `respectCompilationUnitOrder`,
`interfaceContracts`, and epoch validation enabled; only adjust `epochControl`
after the unit graph and file ownership look sound.

The target Cargo workspace is written to `tmp/coreclr-rust-output` relative to
this fixture, and run state lives in its `.aamf` directory. No full CLR migration
is included in the offline test suite. Offline configuration/routing regression
checks run with:

```bash
npm test -- tests/config/config-loader.test.ts tests/flow/steps/shared.test.ts
```

Cargo checks and agent parity reviews are intermediate gates, not proof of
ECMA-335 or .NET compatibility. The upstream `src/tests` tree is declared as a
reference asset. Before claiming CLR parity, establish an executable upstream
versus Rust managed-program test harness and configure the corresponding oracle
commands; this fixture does not invent an oracle for a runtime that has not yet
been implemented.
