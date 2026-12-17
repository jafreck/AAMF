import type { LanguagePackMetadata } from '../types.js';
import { preprocessorDirective, rustApiSyntax } from '../api-syntax.js';
import { cargoTestOutput } from '../test-reporters.js';
import { cargoManifest } from '../manifest-formats.js';
import { cFamilyDeclarationSymbol, rustDeclarationSymbol, sourceSymbolTerms } from '../symbol-patterns.js';

const nativeConcurrency = sourceSymbolTerms('mutex', 'rwlock', 'spinlock', 'condvar', 'atomic', 'pthread',
  'thread', 'semaphore', 'futex', 'asm', 'volatile', 'mmap', 'ioctl', 'syscall', 'sigaction', 'lock_guard');
const cFamilySyntax = {
  buildProfileDirective: preprocessorDirective,
  extractDeclarationSymbol: cFamilyDeclarationSymbol,
  policyPatterns: { sourceConcurrencyPatterns: [nativeConcurrency] },
  riskSyntax: {
    externalAbi: /__declspec\s*\(\s*dllexport/i,
    ffiContext: /\b(?:c_void|c_char|c_int|HRESULT|GUID|IUnknown)\b/,
    concurrencyUnsafeOrPlatform: /\b(?:pthread_|syscall\b)/,
  },
} satisfies Partial<LanguagePackMetadata>;

/** Systems-oriented built-in Language Pack metadata (Rust, C++, C, Zig, Objective-C). */
export const SYSTEMS_LANGUAGE_PACKS: readonly LanguagePackMetadata[] = [
  {
    id: 'rust',
    aliases: ['rs'],
    sourceExtension: '.rs',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 5,
    manifestNames: ['Cargo.toml', 'Cargo.lock'],
    manifestFormats: [cargoManifest],
    manifestExtensions: [],
    unitRootBarrels: ['lib.rs', 'main.rs', 'src/lib.rs', 'src/main.rs'],
    moduleEntryNames: ['mod.rs'],
    apiSyntax: rustApiSyntax,
    extractDeclarationSymbol: rustDeclarationSymbol,
    buildProfileDirective: /^\s*#\[\s*cfg\s*\(.*\)\]/,
    riskSyntax: {
      externalAbi: /#\[repr\s*\([^)]*\b(?:C|packed|align)\b|\bpub\s+extern\b|#\[(?:no_mangle|export_name)\b/i,
      abiRepresentation: /#\[repr\s*\(\s*(?:u8|i8|u16|i16|u32|i32|u64|i64|usize|isize|transparent)\b/,
      ffiContext: /#\[(?:no_mangle|export_name)\b|\b(?:unsafe\b|extern\s+"[^"]+"|pub\s+extern\b|c_void\b|c_char\b|c_int\b)/,
      concurrencyUnsafeOrPlatform: /#\[cfg\s*\(\s*(?:target_|unix\b|windows\b|macos\b|linux\b)|\b(?:unsafe\b|extern\s+"[^"]+"|std::sync::(?:Mutex|RwLock|Condvar|Barrier|atomic::|mpsc::)|Atomic(?:Bool|I8|I16|I32|I64|Isize|U8|U16|U32|U64|Usize|Ptr)|std::thread|tokio::spawn|libc::)/,
    },
    testOutputs: [cargoTestOutput],
    toolchainBinDirs: ['.cargo/bin'],
    lintSuppression: /^\s*(?:#!?\[(?:cfg_attr\([^)]*,\s*)?(?:allow|expect)\s*\(|\/\/\s*clippy::)/i,
    pureModuleDeclaration: /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;$/,
    moduleReferencePattern: (stem) => new RegExp(`\\bmod\\s+${stem}\\b|\\buse\\s+(?:crate|self|super)::${stem}(?:::|\\b)`),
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
    policyPatterns: {
      sourceConcurrencyPatterns: [nativeConcurrency, sourceSymbolTerms('Mutex', 'RwLock', 'Condvar', 'AtomicBool',
        'AtomicUsize', 'channel', 'mpsc', 'async', 'await', 'spawn', 'unsafe', 'extern', 'transmute', 'raw_ptr')],
      stubPatterns: [
        '\\btodo!\\s*\\(',
        '\\bunimplemented!\\s*\\(',
        '\\bpanic!\\s*\\(\\s*"[^"]*not\\s+implemented',
      ],
      ffiPatterns: [
        '\\bextern\\s+"C"',
        '\\b#\\[link\\s*\\(',
        '\\blibloading\\b',
        '\\bunsafe\\s+extern\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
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
    riskSyntax: { externalAbi: /@export\b/i },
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
    policyPatterns: {
      sourceConcurrencyPatterns: [nativeConcurrency, sourceSymbolTerms('Mutex', 'Thread', 'async', 'await', 'extern')],
      stubPatterns: [
        '@panic\\s*\\(\\s*"[^"]*(?:unimplemented|not\\s+implemented|todo)',
      ],
      ffiPatterns: [
        '@cImport\\s*\\(',
        '\\bextern\\s+"c"',
      ],
      prohibitedDepsManifestKey: 'dependencies',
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
