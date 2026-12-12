/**
 * Declarative built-in Language Pack metadata registry.
 *
 * Pure data and lookup helpers with zero imports from `src/core/` or `src/flow/`
 * so every subsystem (`target-change-set`, `target-indexer`, `task-projector`,
 * `scc-splitter`, `final-parity-inventory`, `gitignore-templates`, `prompt-catalog`)
 * can share one authoritative source of language conventions without circular
 * dependencies.
 *
 * @module languages/metadata
 */

import type {
  LanguageBuildMarker,
  LanguageCacheSeed,
  LanguageDefaultCommands,
  LanguagePackMetadata,
  LanguagePackOverride,
  LanguagePackOverrides,
  LanguagePolicyPatterns,
  LanguagePromptHints,
} from './types.js';

/** Shared OS / editor / environment `.gitignore` block appended to every template. */
export const COMMON_GITIGNORE = `
# ── OS-level temp / metadata files ──────────────────────────────────
.DS_Store
._*
Thumbs.db
ehthumbs.db
Desktop.ini
$RECYCLE.BIN/
*.lnk

# Spotlight (macOS)
.Spotlight-V100
.Trashes
.fseventsd

# ── Editor / IDE artifacts ──────────────────────────────────────────
.vscode/
.idea/
*.swp
*.swo
*~
*.bak
*.orig
*.rej
#*#
.#*
*.sublime-workspace
*.sublime-project
*.code-workspace
.settings/
.project
.classpath
*.iml
nbproject/

# ── Environment / secrets ──────────────────────────────────────────
.env
.env.*
!.env.example
`;

/** Language-agnostic VCS/runtime directories always excluded from workspace tree snapshots. */
export const BASE_EXCLUDED_DIRS: readonly string[] = [
  '.git',
  '.aamf',
];

/** Language-agnostic build-system manifests (Bazel, Nix, Make, CMake, Meson) tracked as root manifests. */
export const GENERIC_MANIFEST_NAMES: readonly string[] = [
  'CMakeLists.txt',
  'Makefile',
  'GNUmakefile',
  'meson.build',
  'BUILD.bazel',
  'WORKSPACE',
  'WORKSPACE.bazel',
  'MODULE.bazel',
  'flake.nix',
];

/** Built-in declarative language pack definitions. */
export const BUILT_IN_LANGUAGE_METADATA: readonly LanguagePackMetadata[] = [
  {
    id: 'rust',
    aliases: ['rs'],
    sourceExtension: '.rs',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 5,
    manifestNames: ['Cargo.toml', 'Cargo.lock'],
    manifestExtensions: [],
    unitRootBarrels: ['lib.rs', 'main.rs', 'src/lib.rs', 'src/main.rs'],
    excludedDirs: [],
    buildOutputMarkers: [{ dir: 'target', markerFiles: ['Cargo.toml'] }],
    targetIndexExcludeGlobs: ['target/**'],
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
    id: 'csharp',
    aliases: ['c#', 'cs'],
    sourceExtension: '.cs',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 5,
    manifestNames: [],
    manifestExtensions: ['.csproj', '.fsproj', '.vbproj', '.sln'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['bin/**', 'obj/**'],
    gitignoreSection: `# .NET build output
bin/
obj/
**/bin/
**/obj/
out/

# NuGet
*.nupkg
.nuget/
packages/
project.lock.json

# User / IDE
*.user
*.suo
*.userprefs
*.rsuser
*.DotSettings.user

# Build results / debug
*.dll
*.exe
*.pdb
*.ilk
*.exp
*.lib
*.cache
*.manifest

# Publish
publish/`,
    promptHints: {
      compilationUnitExample: 'src/Core (one .csproj per unit inside a root .sln)',
      testPlacement: 'Create `*Tests.cs` files under a test project directory.',
      idiomsNote: 'Use GC-managed types, nullable reference types, exceptions, `IDisposable`, and BCL collections.',
      moduleLayoutNote: 'Organize types into namespaces matching the project directory structure and avoid conflicting assembly entry points.',
      stubSyntax: '`throw new NotImplementedException()`',
    },
    defaultCommands: {
      build: 'dotnet build',
      test: 'dotnet test',
      unitBuild: 'dotnet build {unit}',
      unitTest: 'dotnet test {unit}',
      format: 'dotnet format',
    },
    cacheSeed: {
      envVar: 'NUGET_PACKAGES',
      seedSubdir: 'nuget-packages',
      lockfiles: ['packages.lock.json', 'Directory.Packages.props'],
    },
    policyPatterns: {
      stubPatterns: [
        '\\bthrow\\s+new\\s+NotImplementedException\\b',
      ],
      ffiPatterns: [
        '\\[\\s*DllImport\\b',
        '\\[\\s*LibraryImport\\b',
        '\\bNativeLibrary\\.Load\\b',
      ],
      prohibitedDepsManifestKey: 'PackageReference',
    },
  },
  {
    id: 'go',
    aliases: ['golang'],
    sourceExtension: '.go',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 3,
    manifestNames: ['go.mod', 'go.sum', 'go.work'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
    gitignoreSection: `# Go build output
/bin/
/dist/
*.exe
*.test
*.out

# Dependency management
vendor/

# Go workspace
go.work
go.work.sum

# Coverage
*.coverprofile
coverage.out
coverage.html`,
    promptHints: {
      compilationUnitExample: 'pkg/core (one Go package directory per unit under root go.mod)',
      testPlacement: 'Create `*_test.go` files alongside the source files.',
      idiomsNote: 'Use explicit `error` return values, interfaces, slices/maps, and package-oriented composition.',
      moduleLayoutNote: 'Keep one Go package name per directory and avoid cyclic package imports.',
      stubSyntax: '`panic("unimplemented")`',
    },
    defaultCommands: {
      build: 'go build ./...',
      test: 'go test ./...',
      unitBuild: 'go build ./{unit}/...',
      unitTest: 'go test ./{unit}/...',
      lint: 'go vet ./...',
      format: 'gofmt -w .',
    },
    cacheSeed: {
      envVar: 'GOCACHE',
      seedSubdir: 'go-build-cache',
      lockfiles: ['go.sum', 'go.mod'],
    },
    policyPatterns: {
      stubPatterns: [
        '\\bpanic\\s*\\(\\s*"[^"]*(?:unimplemented|not\\s+implemented|todo)',
      ],
      ffiPatterns: [
        'import\\s+"C"',
        '\\bC\\.',
      ],
      prohibitedDepsManifestKey: 'require',
    },
  },
  {
    id: 'typescript',
    aliases: ['ts'],
    sourceExtension: '.ts',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 4,
    manifestNames: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'deno.json', 'deno.jsonc'],
    manifestExtensions: [],
    unitRootBarrels: ['index.ts', 'src/index.ts'],
    excludedDirs: ['node_modules', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit', '.angular'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['node_modules/**', 'dist/**', 'build/**'],
    gitignoreSection: `# Node / TypeScript
node_modules/
dist/
build/
out/
*.tsbuildinfo
.npm/

# Package manager lock files (keep whichever your project uses)
# package-lock.json
# yarn.lock
# pnpm-lock.yaml

# Coverage
coverage/
.nyc_output/

# Cache
.cache/
.parcel-cache/
.turbo/`,
    promptHints: {
      compilationUnitExample: 'packages/core (one ESM workspace package per unit)',
      testPlacement: 'Create `*.test.ts` files under `tests/` mirroring the source path.',
      idiomsNote: 'Use strict TypeScript types, ESM imports, standard collections, and typed errors.',
      moduleLayoutNote: 'Expose package public APIs from `src/index.ts` and keep sibling implementation files under `src/` without circular re-exports.',
      stubSyntax: '`throw new Error("unimplemented")`',
    },
    defaultCommands: {
      build: 'npm run build',
      test: 'npm test',
      unitBuild: 'npm run build --workspace={unit}',
      unitTest: 'npm test --workspace={unit}',
      lint: 'npm run lint',
      format: 'npm run format',
    },
    cacheSeed: {
      envVar: 'NPM_CONFIG_CACHE',
      seedSubdir: 'npm-cache',
      lockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'package.json'],
    },
    policyPatterns: {
      stubPatterns: [
        'throw\\s+new\\s+Error\\s*\\(\\s*[\'"`][^\'"`]*(?:unimplemented|not\\s+implemented|todo)',
      ],
      ffiPatterns: [
        '\\bffi-napi\\b',
        '\\bkoffi\\b',
        '\\bnode-gyp\\b',
        '\\bprocess\\.dlopen\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'javascript',
    aliases: ['js'],
    sourceExtension: '.js',
    usesSrcSubdir: true,
    estimatedLinesPerStub: 4,
    manifestNames: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
    manifestExtensions: [],
    unitRootBarrels: ['index.js', 'src/index.js'],
    excludedDirs: ['node_modules', '.next', '.nuxt', '.turbo', '.parcel-cache', '.svelte-kit', '.angular'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['node_modules/**', 'dist/**', 'build/**'],
    gitignoreSection: `# Node / JavaScript
node_modules/
dist/
build/
out/
.npm/

# Coverage
coverage/
.nyc_output/

# Cache
.cache/
.parcel-cache/
.turbo/`,
    promptHints: {
      compilationUnitExample: 'packages/core (one workspace package per unit)',
      testPlacement: 'Create `*.test.js` files under `tests/` mirroring the source path.',
      idiomsNote: 'Use modern ESM modules, async/await, and standard JavaScript data structures.',
      moduleLayoutNote: 'Expose package public APIs from `src/index.js` and keep sibling implementation modules under `src/`.',
      stubSyntax: '`throw new Error("unimplemented")`',
    },
    defaultCommands: {
      build: 'npm run build',
      test: 'npm test',
      unitBuild: 'npm run build --workspace={unit}',
      unitTest: 'npm test --workspace={unit}',
      lint: 'npm run lint',
    },
    cacheSeed: {
      envVar: 'NPM_CONFIG_CACHE',
      seedSubdir: 'npm-cache',
      lockfiles: ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'package.json'],
    },
    policyPatterns: {
      stubPatterns: [
        'throw\\s+new\\s+Error\\s*\\(\\s*[\'"`][^\'"`]*(?:unimplemented|not\\s+implemented|todo)',
      ],
      ffiPatterns: [
        '\\bffi-napi\\b',
        '\\bkoffi\\b',
        '\\bnode-gyp\\b',
        '\\bprocess\\.dlopen\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'python',
    aliases: ['py'],
    sourceExtension: '.py',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pyproject.toml', 'setup.py', 'setup.cfg'],
    manifestExtensions: [],
    unitRootBarrels: ['__init__.py', 'src/__init__.py'],
    excludedDirs: ['__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['__pycache__/**', '.venv/**'],
    gitignoreSection: `# Byte-compiled / bytecode
__pycache__/
*.py[cod]
*$py.class

# Distribution / packaging
dist/
build/
*.egg-info/
*.egg
.eggs/
sdist/
wheels/

# Virtual environments
.venv/
venv/
env/
ENV/

# Coverage / testing
.coverage
.coverage.*
htmlcov/
.pytest_cache/
.tox/
.nox/

# Type stubs / mypy
.mypy_cache/
.pytype/

# Jupyter
.ipynb_checkpoints/`,
    promptHints: {
      compilationUnitExample: 'packages/core or src/<package_name> (Python package per unit)',
      testPlacement: 'Create `test_*.py` files mirroring the source path under `tests/`.',
      idiomsNote: 'Use Pythonic type annotations, dataclasses, exceptions, context managers, and standard library modules.',
      moduleLayoutNote: 'Expose package public symbols via `__init__.py` and avoid shadowing standard library module names.',
      stubSyntax: '`raise NotImplementedError`',
    },
    defaultCommands: {
      build: 'python3 -m compileall -q .',
      test: 'pytest',
      unitBuild: 'python3 -m compileall -q {unit}',
      unitTest: 'pytest {unit}',
      lint: 'ruff check .',
      format: 'ruff format .',
    },
    cacheSeed: {
      envVar: 'PIP_CACHE_DIR',
      seedSubdir: 'pip-cache',
      lockfiles: ['pyproject.toml', 'uv.lock', 'poetry.lock', 'requirements.txt'],
    },
    policyPatterns: {
      stubPatterns: [
        '\\braise\\s+NotImplementedError\\b',
      ],
      ffiPatterns: [
        '\\bimport\\s+ctypes\\b',
        '\\bfrom\\s+ctypes\\b',
        '\\bimport\\s+cffi\\b',
        '\\bfrom\\s+cffi\\b',
        '\\bcdll\\.LoadLibrary\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'java',
    aliases: [],
    sourceExtension: '.java',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: ['.gradle', '.mvn'],
    buildOutputMarkers: [{ dir: 'target', markerFiles: ['pom.xml'] }],
    targetIndexExcludeGlobs: ['target/**', 'build/**'],
    gitignoreSection: `# Compiled class files
*.class

# Package files
*.jar
*.war
*.ear
*.nar

# Build systems
target/
build/
.gradle/
!gradle/wrapper/gradle-wrapper.jar

# Eclipse
.metadata/
.classpath
.project
.settings/
bin/

# IntelliJ
*.iml
.idea/
out/

# Maven
pom.xml.tag
pom.xml.releaseBackup
pom.xml.versionsBackup
pom.xml.next
release.properties

# Annotation processing
.apt_generated/
.factorypath`,
    promptHints: {
      compilationUnitExample: 'modules/core (one Maven/Gradle module per unit)',
      testPlacement: 'Create `*Test.java` files under `src/test/java/` mirroring the package path.',
      idiomsNote: 'Use Java standard library collections, records/interfaces, checked or unchecked exceptions as appropriate, and try-with-resources.',
      moduleLayoutNote: 'Match package declarations to directory paths under `src/main/java/` with one top-level public type per file.',
      stubSyntax: '`throw new UnsupportedOperationException("unimplemented")`',
    },
    defaultCommands: {
      build: 'mvn -B compile',
      test: 'mvn -B test',
      unitBuild: 'mvn -B -pl {unit} compile',
      unitTest: 'mvn -B -pl {unit} test',
    },
    policyPatterns: {
      stubPatterns: [
        '\\bthrow\\s+new\\s+UnsupportedOperationException\\b',
      ],
      ffiPatterns: [
        '\\bSystem\\.loadLibrary\\b',
        '\\bSystem\\.load\\b',
        '\\bcom\\.sun\\.jna\\b',
        '\\bjava\\.lang\\.foreign\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'kotlin',
    aliases: ['kt'],
    sourceExtension: '.kt',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: ['.gradle'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
    gitignoreSection: `# Compiled class files
*.class

# Package files
*.jar
*.war
*.ear

# Gradle
.gradle/
build/
!gradle/wrapper/gradle-wrapper.jar

# IntelliJ
*.iml
.idea/
out/

# Kotlin-specific
.kotlin/`,
    promptHints: {
      compilationUnitExample: 'modules/core (one Gradle subproject per unit)',
      testPlacement: 'Create `*Test.kt` files under `src/test/kotlin/` mirroring the package path.',
      idiomsNote: 'Use Kotlin null-safety, data classes, sealed hierarchies, extension functions, and standard library collections.',
      stubSyntax: '`TODO("unimplemented")`',
    },
    defaultCommands: {
      build: './gradlew compileKotlin',
      test: './gradlew test',
      unitBuild: './gradlew :{unit}:compileKotlin',
      unitTest: './gradlew :{unit}:test',
    },
    policyPatterns: {
      stubPatterns: [
        '\\bTODO\\s*\\(',
      ],
      ffiPatterns: [
        '\\bSystem\\.loadLibrary\\b',
        '\\bcom\\.sun\\.jna\\b',
      ],
      prohibitedDepsManifestKey: 'dependencies',
    },
  },
  {
    id: 'cpp',
    aliases: ['c++'],
    sourceExtension: '.cpp',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 6,
    manifestNames: ['CMakeLists.txt', 'Makefile', 'meson.build'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['build/**'],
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
    id: 'swift',
    aliases: [],
    sourceExtension: '.swift',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['Package.swift'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.build/**'],
    gitignoreSection: `# Xcode / Swift
.build/
DerivedData/
xcuserdata/
*.xccheckout
*.xcscmblueprint
*.playground/

# Swift Package Manager
.swiftpm/
Package.resolved
Packages/

# CocoaPods
Pods/

# Carthage
Carthage/Build/

# Compiled
*.o
*.dSYM/`,
  },
  {
    id: 'ruby',
    aliases: ['rb'],
    sourceExtension: '.rb',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['Gemfile'],
    manifestExtensions: ['.gemspec'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
    gitignoreSection: `# Bundler
vendor/bundle/
.bundle/

# Gem build
*.gem
pkg/

# RVM / rbenv / asdf
.ruby-version
.ruby-gemset

# Coverage
coverage/

# Byebug
.byebug_history

# Temp / cache
tmp/
log/
.cache/`,
  },
  {
    id: 'php',
    aliases: [],
    sourceExtension: '.php',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['composer.json'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
    gitignoreSection: `# Composer
vendor/
composer.phar

# PHPUnit
.phpunit.result.cache
.phpunit.cache/

# Coverage
coverage/

# Cache
.php_cs.cache
.php-cs-fixer.cache

# Laravel / Symfony
storage/*.key
bootstrap/cache/`,
  },
  {
    id: 'scala',
    aliases: [],
    sourceExtension: '.scala',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['build.sbt'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['target/**'],
    gitignoreSection: `# sbt
target/
project/target/
project/project/

# Metals / Bloop
.bloop/
.metals/
.bsp/

# Compiled
*.class
*.jar

# IntelliJ
.idea/
*.iml
out/`,
  },
  {
    id: 'elixir',
    aliases: ['ex'],
    sourceExtension: '.ex',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['mix.exs'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['_build/**', 'deps/**'],
    gitignoreSection: `# Build / deps
_build/
deps/

# Generated on crash
erl_crash.dump

# Mix archives
*.ez

# Cover
cover/

# Dialyzer
.dialyzer/`,
  },
  {
    id: 'haskell',
    aliases: ['hs'],
    sourceExtension: '.hs',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['stack.yaml', 'cabal.project'],
    manifestExtensions: ['.cabal'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.stack-work/**', 'dist-newstyle/**'],
    gitignoreSection: `# Stack / Cabal
.stack-work/
dist/
dist-newstyle/
cabal-dev/

# Compiled
*.hi
*.o
*.dyn_hi
*.dyn_o
*.p_hi
*.p_o`,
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
    policyPatterns: {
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
    id: 'dart',
    aliases: ['flutter'],
    sourceExtension: '.dart',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pubspec.yaml'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['.dart_tool/**', 'build/**'],
    gitignoreSection: `# Dart / Flutter
.dart_tool/
.packages
build/
pubspec.lock

# Flutter-specific
.flutter-plugins
.flutter-plugins-dependencies
*.iml

# Coverage
coverage/`,
  },
  {
    id: 'lua',
    aliases: [],
    sourceExtension: '.lua',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: [],
    manifestExtensions: ['.rockspec'],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['lua_modules/**'],
    gitignoreSection: `# LuaRocks
lua_modules/
luarocks/

# Compiled
*.luac`,
  },
  {
    id: 'r',
    aliases: [],
    sourceExtension: '.R',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['DESCRIPTION'],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
    gitignoreSection: `# R session / history
.Rhistory
.Rdata
.RData
.Ruserdata
.Rproj.user/

# Package build
*.tar.gz
*.Rcheck/`,
  },
  {
    id: 'objective-c',
    aliases: ['objc', 'obj-c'],
    sourceExtension: '.m',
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

const BUILT_IN_BY_KEY = new Map<string, LanguagePackMetadata>();
for (const pack of BUILT_IN_LANGUAGE_METADATA) {
  BUILT_IN_BY_KEY.set(pack.id, pack);
  for (const alias of pack.aliases) {
    BUILT_IN_BY_KEY.set(alias.toLowerCase(), pack);
  }
}

/** Return the list of canonical built-in language IDs. */
export function listBuiltInLanguageIds(): readonly string[] {
  return BUILT_IN_LANGUAGE_METADATA.map(p => p.id);
}

function findCustomOverride(
  language: string,
  builtIn: LanguagePackMetadata | undefined,
  customPacks?: LanguagePackOverrides,
): { key: string; override: LanguagePackOverride } | undefined {
  if (!customPacks) return undefined;
  const rawKey = language.toLowerCase().trim();
  const candidates = new Set<string>([rawKey]);
  if (builtIn) {
    candidates.add(builtIn.id);
    for (const alias of builtIn.aliases) candidates.add(alias.toLowerCase());
  }

  for (const [key, override] of Object.entries(customPacks)) {
    const normalizedKey = key.toLowerCase().trim();
    if (candidates.has(normalizedKey)) {
      return { key: normalizedKey, override };
    }
    if (override.aliases?.some(alias => candidates.has(alias.toLowerCase().trim()))) {
      return { key: normalizedKey, override };
    }
  }
  return undefined;
}

function mergePromptHints(
  base: LanguagePromptHints | undefined,
  override: LanguagePromptHints | undefined,
): LanguagePromptHints | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeDefaultCommands(
  base: LanguageDefaultCommands | undefined,
  override: LanguageDefaultCommands | undefined,
): LanguageDefaultCommands | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergePolicyPatterns(
  base: LanguagePolicyPatterns | undefined,
  override: LanguagePolicyPatterns | undefined,
): LanguagePolicyPatterns | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeCacheSeed(
  base: LanguageCacheSeed | undefined,
  override: LanguageCacheSeed | undefined,
): LanguageCacheSeed | undefined {
  return override ?? base;
}

function normalizeExtension(ext: string): string {
  const trimmed = ext.trim();
  if (!trimmed) return '.txt';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

/**
 * Normalize a language name or alias to its canonical lowercase pack ID.
 */
export function normalizeLanguageId(
  language: string,
  customPacks?: LanguagePackOverrides,
): string {
  const key = language.toLowerCase().trim();
  const builtIn = BUILT_IN_BY_KEY.get(key);
  if (builtIn) return builtIn.id;
  const custom = findCustomOverride(language, undefined, customPacks);
  if (custom) return custom.key;
  return key;
}

/**
 * Resolve declarative metadata for a language, merging any config-provided
 * `languages.<id>` override on top of the built-in pack (or synthesizing a
 * sensible generic pack for brand-new languages).
 */
export function resolveLanguageMetadata(
  language: string,
  customPacks?: LanguagePackOverrides,
): LanguagePackMetadata {
  const trimmed = language.trim();
  const key = trimmed.toLowerCase();
  const builtIn = BUILT_IN_BY_KEY.get(key);
  const customMatch = findCustomOverride(language, builtIn, customPacks);
  const override = customMatch?.override;

  const base: LanguagePackMetadata = builtIn ?? {
    id: customMatch?.key ?? key,
    aliases: [],
    sourceExtension: `.${trimmed}`,
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: [],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
  };

  if (!override) return base;

  const mergeUnique = (a: readonly string[], b?: readonly string[]): readonly string[] => (
    b ? [...new Set([...a, ...b])] : a
  );

  return {
    id: base.id,
    aliases: mergeUnique(base.aliases, override.aliases),
    sourceExtension: override.sourceExtension !== undefined
      ? normalizeExtension(override.sourceExtension)
      : base.sourceExtension,
    usesSrcSubdir: override.usesSrcSubdir ?? base.usesSrcSubdir,
    estimatedLinesPerStub: override.estimatedLinesPerStub ?? base.estimatedLinesPerStub,
    manifestNames: mergeUnique(base.manifestNames, override.manifestNames),
    manifestExtensions: mergeUnique(base.manifestExtensions, override.manifestExtensions),
    unitRootBarrels: mergeUnique(base.unitRootBarrels, override.unitRootBarrels),
    excludedDirs: mergeUnique(base.excludedDirs, override.excludedDirs),
    buildOutputMarkers: override.buildOutputMarkers
      ? [...base.buildOutputMarkers, ...override.buildOutputMarkers]
      : base.buildOutputMarkers,
    targetIndexExcludeGlobs: mergeUnique(base.targetIndexExcludeGlobs, override.targetIndexExcludeGlobs),
    gitignoreSection: override.gitignore ?? base.gitignoreSection,
    scaffoldCommand: override.scaffoldCommand ?? base.scaffoldCommand,
    promptHints: mergePromptHints(base.promptHints, override.promptHints),
    defaultCommands: mergeDefaultCommands(base.defaultCommands, override.defaultCommands),
    cacheSeed: mergeCacheSeed(base.cacheSeed, override.cacheSeed),
    policyPatterns: mergePolicyPatterns(base.policyPatterns, override.policyPatterns),
  };
}

/**
 * Render the `.gitignore` content for a target language, honoring any custom
 * `languages.<id>.gitignore` override and appending the shared OS/editor rules.
 */
export function renderGitignoreForLanguage(
  language: string,
  customPacks?: LanguagePackOverrides,
): string {
  const pack = resolveLanguageMetadata(language, customPacks);
  if (!pack.gitignoreSection) return COMMON_GITIGNORE;
  return `${pack.gitignoreSection}\n${COMMON_GITIGNORE}`;
}

/**
 * Render concise, cache-friendly prompt hints for a target language pack.
 * Returns empty string when the language has no declared prompt hints.
 */
export function formatTargetLanguagePromptHints(
  language: string | undefined,
  customPacks?: LanguagePackOverrides,
): string {
  if (!language?.trim()) return '';
  const pack = resolveLanguageMetadata(language, customPacks);
  const hints = pack.promptHints;
  if (!hints) return '';

  const lines: string[] = [];
  if (hints.compilationUnitExample) {
    lines.push(`- **Compilation unit layout (${pack.id}):** ${hints.compilationUnitExample}`);
  }
  if (hints.testPlacement) {
    lines.push(`- **Test placement (${pack.id}):** ${hints.testPlacement}`);
  }
  if (hints.idiomsNote) {
    lines.push(`- **Target idioms (${pack.id}):** ${hints.idiomsNote}`);
  }
  if (hints.moduleLayoutNote) {
    lines.push(`- **Module layout (${pack.id}):** ${hints.moduleLayoutNote}`);
  }
  return lines.join('\n');
}

function formatCodeList(items: readonly string[], fallback: string): string {
  if (items.length === 0) return fallback;
  return items.map(item => `\`${item}\``).join(', ');
}

/**
 * Derive role-scoped template variables from the resolved target Language Pack
 * so scenario templates remain completely language-agnostic.
 */
export function buildLanguagePromptVars(
  language: string | undefined,
  customPacks?: LanguagePackOverrides,
): Record<string, string> {
  if (!language?.trim()) {
    return {
      targetLanguageName: 'the target language',
      targetManifestsList: 'build manifests',
      targetRootBarrelsList: 'shared unit root/barrel files',
      targetTestPlacement: "Follow the target language's standard test placement conventions, keeping each task's tests isolated to its own file or module.",
      targetCompilationUnitHint: '',
      targetIdiomsNote: '',
      targetModuleLayoutNote: '',
      targetStubSyntax: 'language-standard unimplemented/placeholder stubs',
      targetLanguageHints: '',
    };
  }

  const pack = resolveLanguageMetadata(language, customPacks);
  const manifestItems = [
    ...pack.manifestNames,
    ...pack.manifestExtensions.map(ext => `*${ext}`),
  ];
  const hints = pack.promptHints;

  return {
    targetLanguageName: pack.id,
    targetManifestsList: formatCodeList(manifestItems, 'build manifests'),
    targetRootBarrelsList: formatCodeList(pack.unitRootBarrels, 'shared unit root/barrel files'),
    targetTestPlacement: hints?.testPlacement
      ?? `Follow standard ${pack.id} test placement conventions, keeping each task's tests isolated to its own file or module.`,
    targetCompilationUnitHint: hints?.compilationUnitExample ?? '',
    targetIdiomsNote: hints?.idiomsNote ?? '',
    targetModuleLayoutNote: hints?.moduleLayoutNote ?? '',
    targetStubSyntax: hints?.stubSyntax ?? 'language-standard unimplemented/placeholder stubs',
    targetLanguageHints: formatTargetLanguagePromptHints(language, customPacks),
  };
}

// ─── Aggregate Cross-Pack Lookups ────────────────────────────────────────────

function collectAllPacks(customPacks?: LanguagePackOverrides): LanguagePackMetadata[] {
  const packs: LanguagePackMetadata[] = [...BUILT_IN_LANGUAGE_METADATA];
  if (customPacks) {
    for (const key of Object.keys(customPacks)) {
      packs.push(resolveLanguageMetadata(key, customPacks));
    }
  }
  return packs;
}

/** Exact filenames recognized as protected / root build manifests across all packs. */
export function getProtectedManifestNames(customPacks?: LanguagePackOverrides): Set<string> {
  const names = new Set<string>(GENERIC_MANIFEST_NAMES);
  for (const pack of collectAllPacks(customPacks)) {
    for (const name of pack.manifestNames) names.add(name);
  }
  return names;
}

/** File extensions recognized as protected / root build manifests across all packs. */
export function getProtectedManifestExtensions(customPacks?: LanguagePackOverrides): readonly string[] {
  const exts = new Set<string>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const ext of pack.manifestExtensions) exts.add(ext);
  }
  return [...exts];
}

/** Return true when `filename` matches any protected or root build manifest. */
export function isProtectedManifestFilename(
  filename: string,
  customPacks?: LanguagePackOverrides,
): boolean {
  const names = getProtectedManifestNames(customPacks);
  if (names.has(filename)) return true;
  return getProtectedManifestExtensions(customPacks).some(ext => filename.endsWith(ext));
}

/** Relative unit-root barrel paths across all built-in and custom packs. */
export function getUnitRootBarrelRelPaths(customPacks?: LanguagePackOverrides): Set<string> {
  const barrels = new Set<string>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const rel of pack.unitRootBarrels) barrels.add(rel);
  }
  return barrels;
}

/** Directory names always excluded from workspace tree snapshots across all packs. */
export function getTargetExcludedDirs(customPacks?: LanguagePackOverrides): Set<string> {
  const dirs = new Set<string>(BASE_EXCLUDED_DIRS);
  for (const pack of collectAllPacks(customPacks)) {
    for (const dir of pack.excludedDirs) dirs.add(dir);
  }
  return dirs;
}

/** Conditional build-output directory markers across all packs. */
export function getBuildOutputMarkers(customPacks?: LanguagePackOverrides): readonly LanguageBuildMarker[] {
  const byDir = new Map<string, Set<string>>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const marker of pack.buildOutputMarkers) {
      let set = byDir.get(marker.dir);
      if (!set) {
        set = new Set<string>();
        byDir.set(marker.dir, set);
      }
      for (const file of marker.markerFiles) set.add(file);
    }
  }
  return [...byDir.entries()].map(([dir, files]) => ({ dir, markerFiles: [...files] }));
}

const DEFAULT_EXCLUDED_DIRS = getTargetExcludedDirs();
const DEFAULT_BUILD_OUTPUT_MARKERS = getBuildOutputMarkers();

/**
 * Return true when `entryName` is an excluded VCS, dependency, cache, or
 * conditional build-output directory based on built-in and custom Language Packs.
 */
export function isExcludedManagedDir(
  entryName: string,
  siblingNames: ReadonlySet<string>,
  customPacks?: LanguagePackOverrides,
): boolean {
  const excludedDirs = customPacks ? getTargetExcludedDirs(customPacks) : DEFAULT_EXCLUDED_DIRS;
  if (excludedDirs.has(entryName)) return true;
  const markers = customPacks ? getBuildOutputMarkers(customPacks) : DEFAULT_BUILD_OUTPUT_MARKERS;
  for (const marker of markers) {
    if (entryName === marker.dir && marker.markerFiles.some(file => siblingNames.has(file))) {
      return true;
    }
  }
  return false;
}

/** Default globs excluded from incremental target KB indexing. */
export function getTargetIndexExcludeGlobs(
  targetLanguage?: string,
  customPacks?: LanguagePackOverrides,
): readonly string[] {
  const globs = new Set<string>([
    'node_modules/**',
    'target/**',
    'dist/**',
    'build/**',
    '.git/**',
    '__pycache__/**',
    '.venv/**',
    'bin/**',
    'obj/**',
  ]);
  if (targetLanguage) {
    const pack = resolveLanguageMetadata(targetLanguage, customPacks);
    for (const glob of pack.targetIndexExcludeGlobs) globs.add(glob);
  } else if (customPacks) {
    for (const key of Object.keys(customPacks)) {
      const pack = resolveLanguageMetadata(key, customPacks);
      for (const glob of pack.targetIndexExcludeGlobs) globs.add(glob);
    }
  }
  return [...globs];
}
