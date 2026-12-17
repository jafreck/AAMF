import type { LanguagePackMetadata } from '../types.js';
import { goApiSyntax, jsApiSyntax, pythonApiSyntax } from '../api-syntax.js';
import { goTestOutput, jestOutput, pytestOutput, vitestOutput } from '../test-reporters.js';
import { goManifest, packageJsonManifest, pythonManifest } from '../manifest-formats.js';
import { nodeTestOutput } from '../node-test-reporter.js';
import { goDeclarationSymbol, jsDeclarationSymbol, pythonDeclarationSymbol, sourceSymbolTerms } from '../symbol-patterns.js';

const jsConcurrency = sourceSymbolTerms('async', 'await', 'Atomics', 'SharedArrayBuffer', 'Worker', 'worker_threads');
const jsSyntax = {
  apiSyntax: jsApiSyntax,
  extractDeclarationSymbol: jsDeclarationSymbol,
  testOutputs: [nodeTestOutput, vitestOutput, jestOutput],
  manifestFormats: [packageJsonManifest],
  defaultSourceExcludes: ['node_modules'],
  riskSyntax: { concurrencyUnsafeOrPlatform: /\bprocess\.dlopen\b/ },
  lintSuppression: /^\s*(?:\/\/\s*(?:eslint-disable|@ts-ignore|@ts-expect-error)|\/\*\s*eslint-disable)/i,
  pureModuleDeclaration: /^\s*export\s+\*\s+from\s+['"][^'"]+['"]\s*;?$/,
  moduleReferencePattern: (stem: string) => new RegExp(`\\bimport\\b[^\\n]{0,40}['"\`][^'"\`]*\\b${stem}(?:\\.[A-Za-z]+)?['"\`]`),
} satisfies Partial<LanguagePackMetadata>;

/** Scripting, web, and application built-in Language Pack metadata (Go, TypeScript, JavaScript, Python, Swift, Ruby, PHP, Lua, R). */
export const SCRIPTING_LANGUAGE_PACKS: readonly LanguagePackMetadata[] = [
  {
    id: 'go',
    apiSyntax: goApiSyntax,
    extractDeclarationSymbol: goDeclarationSymbol,
    testOutputs: [goTestOutput],
    testPathPatterns: [/_test\.go$/i],
    lintSuppression: /^\s*\/\/\s*nolint\b/i,
    buildProfileDirective: /^\s*\/\/\s*(?:go:build|\+build)\b/,
    riskSyntax: { concurrencyUnsafeOrPlatform: /\b(?:sync\.(?:Mutex|RWMutex|WaitGroup|atomic)|go\s+func\b)/ },
    aliases: ['golang'],
    sourceExtension: '.go',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 3,
    manifestNames: ['go.mod', 'go.sum', 'go.work'],
    manifestFormats: [goManifest],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
    scipIndexers: ['scip-go'],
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
      sourceConcurrencyPatterns: [sourceSymbolTerms('Mutex', 'RWMutex', 'WaitGroup', 'atomic', 'channel', 'unsafe', 'syscall'),
        String.raw`\bchan\b`],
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
    ...jsSyntax,
    sourceExtensions: ['.tsx', '.js', '.jsx', '.mjs'],
    sharedDefinitionSuffixes: ['.d.ts'],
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
    requiresExplicitBarrelIntegration: true,
    dropLeafWiringModules: true,
    scipIndexers: ['scip-typescript'],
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
      sourceConcurrencyPatterns: [jsConcurrency],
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
    ...jsSyntax,
    sourceExtensions: ['.jsx', '.mjs'],
    moduleEntryNames: ['index.mjs'],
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
    requiresExplicitBarrelIntegration: true,
    dropLeafWiringModules: true,
    scipIndexers: ['scip-typescript'],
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
      sourceConcurrencyPatterns: [jsConcurrency],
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
    apiSyntax: pythonApiSyntax,
    extractDeclarationSymbol: pythonDeclarationSymbol,
    testOutputs: [pytestOutput],
    testPathPatterns: [/(?:^|\/)test_[^/]+\.py$/i],
    lintSuppression: /^\s*#\s*(?:noqa\b|type:\s*ignore\b|pylint:\s*disable\b)/i,
    pureModuleDeclaration: /^\s*from\s+\.[A-Za-z0-9_.]+\s+import\s+[A-Za-z0-9_,\s*]+$/,
    defaultSourceExcludes: ['__pycache__'],
    riskSyntax: { concurrencyUnsafeOrPlatform: /\b(?:ctypes|cffi)\b/ },
    aliases: ['py'],
    sourceExtension: '.py',
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: ['pyproject.toml', 'setup.py', 'setup.cfg'],
    manifestFormats: [pythonManifest],
    manifestExtensions: [],
    unitRootBarrels: ['__init__.py', 'src/__init__.py'],
    excludedDirs: ['__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox'],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: ['__pycache__/**', '.venv/**'],
    scipIndexers: ['scip-python'],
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
      sourceConcurrencyPatterns: [sourceSymbolTerms('async', 'await', 'asyncio', 'threading', 'multiprocessing',
        'semaphore', 'mmap', 'ctypes', 'cffi')],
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
    scipIndexers: ['scip-ruby'],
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
    scipIndexers: ['scip-php'],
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
];
