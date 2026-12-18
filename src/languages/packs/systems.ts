import type { LanguagePackDefinition } from '../types.js';
import { preprocessorDirective } from '../build-directives.js';
import { cargoTestOutput } from '../test-reporters.js';
import { cargoManifest } from '../manifest-formats.js';
import { cargoDependencyGraph } from './cargo-dependency-graph.js';
import { applyCargoOfflineVerifyFlag, cargoVerificationLockfile, relaxRustDeadCodeLintCommand, scopeRustUnitLintCommand } from '../lint-policy.js';
import { syncRustModuleTree } from '../rust-module-sync.js';
import { scaffoldRust } from '../scaffolders.js';
import { buildRustScopedTestCommand, buildRustSerialTestCommand } from '../test-policy.js';
import { mergeRustBarrelWiring, resolveRustModuleCandidates } from '../wiring/rust-barrel.js';
import { mergeCargoManifestWiring } from '../wiring/manifest-hooks.js';

const cFamilySyntax = {
  buildProfileDirective: preprocessorDirective,
};

/** Systems-oriented built-in Language Pack metadata (Rust, C++, C, Zig, Objective-C). */
export const SYSTEMS_LANGUAGE_PACKS: readonly LanguagePackDefinition[] = [
  {
    id: 'rust',
    scaffold: scaffoldRust,
    syncModuleTree: syncRustModuleTree,
    relaxDeadCodeLintCommand: relaxRustDeadCodeLintCommand,
    scopeUnitLintCommand: scopeRustUnitLintCommand,
    mergeBarrelWiring: mergeRustBarrelWiring,
    mergeManifestWiring: mergeCargoManifestWiring,
    buildSerialTestCommand: buildRustSerialTestCommand,
    buildScopedTestCommand: buildRustScopedTestCommand,
    verificationLockfile: cargoVerificationLockfile,
    resolveModuleCandidates: resolveRustModuleCandidates,
    applyOfflineVerifyFlag: applyCargoOfflineVerifyFlag,
    aliases: ['rs'],
    sourceExtension: '.rs',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 5,
    manifestNames: ['Cargo.toml', 'Cargo.lock'],
    manifestFormats: [cargoManifest],
    manifestExtensions: [],
    unitRootBarrels: ['lib.rs', 'main.rs', 'src/lib.rs', 'src/main.rs'],
    moduleEntryNames: ['mod.rs'],
    buildProfileDirective: /^\s*#\[\s*cfg\s*\(.*\)\]/,
    testOutputs: [cargoTestOutput],
    defaultTestRunner: 'cargo',
    dependencyGraphProvider: cargoDependencyGraph,
    toolchainBinDirs: ['.cargo/bin'],
    excludedDirs: [],
    buildOutputMarkers: [{ dir: 'target', markerFiles: ['Cargo.toml'] }],
    targetIndexExcludeGlobs: ['target/**'],
    scipIndexers: ['rust-analyzer'],
    gitignoreSection: `# Rust build output
target/
**/target/

# Profiling / coverage
*.profraw
*.profdata
*.gcda
*.gcno
*.dSYM/

# Compiled artifacts
*.rlib
*.rmeta
*.d
*.o
*.a
*.so
*.dylib
*.dll
*.exe`,
    promptHints: {
      compilationUnitExample: 'crates/core (one Cargo workspace crate per unit)',
      testPlacement: 'Prefer inline `#[cfg(test)] mod tests { ... }` inside the assigned target file, or a task-dedicated file under `tests/` rather than editing shared catch-all test files.',
      idiomsNote: 'Use ownership/borrowing, `Result`/`Option`, traits, and standard collections (`Vec`, `HashMap`, `BTreeMap`) rather than raw pointer or manual lifetime emulation. On stable safe Rust, fallible allocation applies to collection capacity (`try_reserve`) and checked sizes; single-object constructors (`Box::new`, `Arc::new`, `Rc::new`) have no stable fallible API.',
      moduleLayoutNote: 'Avoid collisions with Cargo/rustc reserved entry or module paths (`src/lib/...`, `src/main/...`, `src/bin/...`, `src/mod/...`). For directory modules, place shared types/exports in `mod.rs` (or `<module>.rs`) with sibling submodule `.rs` files.',
      stubSyntax: '`todo!()` / `unimplemented!()`',
      spineVisibility: 'Use `pub(crate)` for shared spine items. Do not create `<dir>/mod.rs` when a leaf owns `<dir>.rs`.',
      testRaceRepair: 'Inspect `src/lib.rs`, spine tests, and sibling leaves. Guard process-global mutations with a shared test `Mutex`.',
    },
    defaultCommands: {
      build: 'cargo build --workspace',
      test: 'cargo test --workspace',
      unitBuild: 'cargo build -p {unit}',
      unitTest: 'cargo test -p {unit}',
      lint: 'cargo clippy --workspace --all-targets -- -D warnings',
      format: 'cargo fmt --all',
    },
    cacheSeed: {
      envVar: 'CARGO_TARGET_DIR',
      seedSubdir: 'cargo-target-seed',
      lockfiles: ['Cargo.lock', 'Cargo.toml'],
      stripPaths: ['.cargo-lock'],
    },
  },
  {
    id: 'cpp',
    ...cFamilySyntax,
    sharedDefinitionSuffixes: ['.h', '.hpp', '.hh', '.hxx', '.inc'],
    aliases: ['c++'],
    sourceExtension: '.cpp',
    sourceExtensions: ['.cc', '.cxx', '.c++'],
    usesSrcSubdir: false,
    estimatedLinesPerStub: 6,
    manifestNames: ['CMakeLists.txt', 'Makefile', 'meson.build'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
    scipIndexers: ['scip-clang'],
    gitignoreSection: `# Compiled objects / libraries
*.o
*.obj
*.a
*.lib
*.so
*.so.*
*.dll
*.dylib
*.exe
*.out

# Build directories
build/
cmake-build-*/
CMakeFiles/
CMakeCache.txt
cmake_install.cmake
Makefile
compile_commands.json

# Dependency / PCH files
*.d
*.gch
*.pch

# Debug
*.dSYM/
*.dmp
core`,
  },
  {
    id: 'c',
    ...cFamilySyntax,
    sharedDefinitionSuffixes: ['.h', '.inc'],
    aliases: [],
    sourceExtension: '.c',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 3,
    manifestNames: ['CMakeLists.txt', 'Makefile', 'meson.build'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
    scipIndexers: ['scip-clang'],
    gitignoreSection: `# Compiled objects / libraries
*.o
*.obj
*.a
*.lib
*.so
*.so.*
*.dll
*.dylib
*.exe
*.out

# Build directories
build/
cmake-build-*/
CMakeFiles/
CMakeCache.txt
cmake_install.cmake
Makefile
compile_commands.json

# Dependency / PCH files
*.d
*.gch
*.pch

# Debug
*.dSYM/
*.dmp
core`,
  },
  {
    id: 'zig',
    aliases: [],
    sourceExtension: '.zig',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 4,
    manifestNames: ['build.zig', 'build.zig.zon'],
    manifestExtensions: [],
    unitRootBarrels: ['src/root.zig', 'src/main.zig'],
    excludedDirs: ['.zig-cache', 'zig-cache'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.zig-cache/**', 'zig-cache/**', 'zig-out/**'],
    gitignoreSection: `# Zig build
zig-out/
zig-cache/
.zig-cache/

# Compiled
*.o
*.a
*.so
*.dll
*.dylib
*.exe`,
    promptHints: {
      compilationUnitExample: 'packages/core (Zig module directory under root build.zig)',
      testPlacement: 'Prefer inline `test "..." { ... }` blocks inside the assigned `.zig` file or dedicated test files wired into `build.zig`.',
      stubSyntax: '`@panic("unimplemented")`',
    },
    defaultCommands: {
      build: 'zig build',
      test: 'zig build test',
      format: 'zig fmt .',
    },
    cacheSeed: {
      envVar: 'ZIG_GLOBAL_CACHE_DIR',
      seedSubdir: 'zig-global-cache',
      lockfiles: ['build.zig.zon', 'build.zig'],
    },
  },
  {
    id: 'objective-c',
    ...cFamilySyntax,
    aliases: ['objc', 'obj-c'],
    sourceExtension: '.m',
    sourceExtensions: ['.mm'],
    usesSrcSubdir: false,
    estimatedLinesPerStub: 5,
    manifestNames: [],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
    gitignoreSection: `# Xcode
DerivedData/
xcuserdata/
*.xccheckout
*.xcscmblueprint
build/

# CocoaPods
Pods/

# Compiled
*.o
*.a
*.dylib
*.dSYM/`,
  },
];
