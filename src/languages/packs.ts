import { preservesPosixMode } from '../platform.ts';
import type { Pack } from './model.ts';
import { javascriptSourceChecks } from './javascript.ts';
import { rustSourceChecks } from './rust.ts';

const win32 = !preservesPosixMode();
const envVar = (name: string) => win32 ? `%${name}%` : `$${name}`;
const pythonBin = win32 ? 'python' : 'python3';

function pack(id: string, extensions: string, aliases: string,
  options: Partial<Pack> & Pick<Pack, 'commands' | 'scaffoldFiles'>): Pack {
  const suffixes = extensions.split(' ').map(value => `.${value}`);
  const tests = suffixes.flatMap(ext => [`**/*.{test,spec}${ext}`, `**/{test,tests,__tests__,spec}/**/*${ext}`]);
  return {
    id, aliases: aliases.split(' ').filter(Boolean), extensions: suffixes,
    lockfiles: [], gitignore: [], cacheSeed: [], cacheEnv: { XDG_CACHE_HOME: 'cache' },
    unitRootBarrels: [], moduleEntryNames: [], ...options, testPatterns: [...tests, ...options.testPatterns ?? []],
  };
}

function native(id: string, extensions: string, aliases: string, compiler: string) {
  const source = `src/library.${extensions.split(' ')[0]}`;
  return pack(id, extensions, aliases, {
    scip: compiler === 'OBJC' ? undefined : 'scip-clang',
    commands: {
      build: 'cmake -S . -B build && cmake --build build',
      test: 'ctest --test-dir build --output-on-failure', testRunner: 'junit',
    },
    scaffoldFiles: {
      'CMakeLists.txt': `cmake_minimum_required(VERSION 3.21)
project({project} LANGUAGES ${compiler})
enable_testing()
add_library({project} STATIC ${source})
`, [source]: '/* Library translation unit. */\n',
    },
    gitignore: ['build/'], cacheEnv: { CCACHE_DIR: 'ccache' }, unitRootBarrels: ['CMakeLists.txt'],
  });
}

function jvm(id: string, extensions: string, aliases: string, plugin = '', runtime = '') {
  return pack(id, extensions, aliases, {
    scip: 'scip-java', manifest: 'maven',
    commands: { build: 'mvn -B -DskipTests compile', test: 'mvn -B test', testRunner: 'junit' },
    scaffoldFiles: { 'pom.xml': `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>migration</groupId><artifactId>{project}</artifactId><version>0.1.0</version>
  <properties><maven.compiler.release>17</maven.compiler.release></properties>
  <dependencies>${runtime}</dependencies>
  <build><plugins>
    <plugin><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
    ${plugin}
  </plugins></build>
</project>
` },
    gitignore: ['target/'], cacheEnv: { MAVEN_USER_HOME: 'maven' },
    testPatterns: ['**/src/test/**'], testFilename: /(?:Test|Spec)\.(?:java|kt|scala)$/,
  });
}

const node = {
  scip: 'scip-typescript', manifest: 'npm', gitignore: ['node_modules/', 'coverage/', 'dist/'],
  lockfiles: ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock'],
  cacheEnv: { npm_config_cache: 'npm' }, sourceChecks: javascriptSourceChecks,
} as const;

export const builtins: readonly Pack[] = [
  native('c', 'c h', '', 'C'),
  native('cpp', 'cpp cc cxx c++ h hpp hh hxx ipp inl', 'c++ cxx', 'CXX'),
  native('objective-c', 'm mm h', 'objc objectivec', 'OBJC'),
  pack('rust', 'rs', 'rs', {
    scip: 'rust-analyzer', manifest: 'cargo', lockfiles: ['Cargo.lock'], gitignore: ['target/'], sourceChecks: rustSourceChecks,
    cacheEnv: { CARGO_TARGET_DIR: 'target' }, moduleEntryNames: ['mod.rs', 'lib.rs', 'main.rs'],
    unitEnv: (spec): Record<string, string> => spec.policy.strictDeadCodeLint ? {} : { RUSTFLAGS: '-A dead_code' },
    lockedCommand: (value, paths) => paths.includes('Cargo.lock') && !/\s--(?:locked|frozen)\b/.test(value)
      ? value.replace(/^cargo (?:\+\S+ )?(?:build|test|clippy|check)\b/, '$& --locked') : value,
    commands: {
      build: 'cargo build --workspace', unitBuild: 'cargo build -p {unit}',
      test: 'cargo +nightly test --workspace -- -Z unstable-options --format json',
      unitTest: 'cargo +nightly test -p {unit} -- -Z unstable-options --format json', testRunner: 'cargo',
      lint: 'cargo clippy --workspace --all-targets -- -D warnings', format: 'cargo fmt --all --check',
    },
    scaffoldFiles: {
      'Cargo.toml': '[package]\nname = "{project}"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': '#![forbid(unsafe_code)]\n//! Public library API.\n',
    },
  }),
  pack('zig', 'zig', '', {
    commands: { build: 'zig build-lib src/root.zig -fno-emit-bin', test: 'zig test src/root.zig' },
    scaffoldFiles: { 'src/root.zig': '//! Library root.\n' }, unitRootBarrels: ['src/root.zig'],
    gitignore: ['zig-out/', '.zig-cache/'], cacheEnv: { ZIG_GLOBAL_CACHE_DIR: 'zig' },
  }),
  pack('csharp', 'cs csx', 'c# cs dotnet .net', {
    scip: 'scip-dotnet', manifest: 'dotnet', lockfiles: ['packages.lock.json'],
    commands: { build: 'dotnet build', test: 'dotnet test', testRunner: 'dotnet' },
    scaffoldFiles: { 'Library.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <Nullable>enable</Nullable>
    <AssemblyName>{project}</AssemblyName>
  </PropertyGroup>
</Project>
` },
    gitignore: ['obj/', 'bin/', 'TestResults/'], cacheEnv: { NUGET_PACKAGES: 'nuget', DOTNET_CLI_HOME: 'dotnet' },
    testFilename: /Tests?\.cs$/,
  }),
  jvm('java', 'java', 'jvm'),
  jvm('kotlin', 'kt kts', 'kt',
    '<plugin><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-maven-plugin</artifactId><version>2.2.0</version><extensions>true</extensions></plugin>',
    '<dependency><groupId>org.jetbrains.kotlin</groupId><artifactId>kotlin-stdlib</artifactId><version>2.2.0</version></dependency>'),
  jvm('scala', 'scala sc', '',
    '<plugin><groupId>net.alchim31.maven</groupId><artifactId>scala-maven-plugin</artifactId><version>4.9.2</version><executions><execution><goals><goal>compile</goal><goal>testCompile</goal></goals></execution></executions></plugin>',
    '<dependency><groupId>org.scala-lang</groupId><artifactId>scala-library</artifactId><version>2.13.16</version></dependency>'),
  pack('elixir', 'ex exs', 'ex', {
    commands: { build: 'mix compile', test: 'mix test' }, lockfiles: ['mix.lock'],
    scaffoldFiles: { 'mix.exs': `defmodule Migration.MixProject do
  use Mix.Project
  def project, do: [app: :{project}, version: "0.1.0"]
end
`, 'test/test_helper.exs': 'ExUnit.start()\n' },
    gitignore: ['_build/', 'deps/'], cacheEnv: { MIX_HOME: 'mix', HEX_HOME: 'hex' }, testPatterns: ['**/*_test.exs'],
  }),
  pack('haskell', 'hs lhs', 'hs', {
    commands: { build: 'cabal build all', test: 'cabal test all' }, lockfiles: ['cabal.project.freeze'],
    scaffoldFiles: {
      'library.cabal': 'cabal-version: 2.4\nname: library\nversion: 0.1.0\nlibrary\n  exposed-modules: Library\n  hs-source-dirs: src\n  build-depends: base\n  default-language: Haskell2010\n',
      'src/Library.hs': 'module Library where\n',
    }, gitignore: ['dist-newstyle/'], testPatterns: ['**/*Spec.hs'],
  }),
  pack('dart', 'dart', '', {
    scip: 'scip-dart', commands: { build: 'dart analyze', test: 'dart test' },
    scaffoldFiles: { 'pubspec.yaml': 'name: {project}\nversion: 0.1.0\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\n' },
    lockfiles: ['pubspec.lock'], cacheEnv: { PUB_CACHE: 'pub' }, gitignore: ['.dart_tool/'], testPatterns: ['**/*_test.dart'],
  }),
  pack('go', 'go', 'golang', {
    scip: 'scip-go', manifest: 'go', lockfiles: ['go.sum', 'go.work.sum'],
    commands: {
      build: 'go build ./...', test: 'go test -json ./...', testRunner: 'go', lint: 'go vet ./...',
      unitBuild: `go build "./${envVar('AAMF_UNIT_PATH')}/..."`, unitTest: `go test -json "./${envVar('AAMF_UNIT_PATH')}/..."`,
    },
    scaffoldFiles: { 'go.mod': 'module example.org/{project}\n\ngo 1.22\n', 'doc.go': 'package {project}\n' },
    cacheEnv: { GOCACHE: 'go-build', GOMODCACHE: 'go-mod' }, testPatterns: ['**/*_test.go'],
  }),
  pack('typescript', 'ts tsx mts cts', 'ts tsx', {
    ...node, moduleEntryNames: ['index.ts', 'index.tsx'],
    commands: { build: 'npm run build', test: 'vitest run', testRunner: 'vitest' },
    scaffoldFiles: {
      'package.json': '{"name":"{project}","private":true,"type":"module","scripts":{"build":"tsc --noEmit"}}\n',
      'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"ES2022","module":"NodeNext"},"include":["src"]}\n',
      'src/index.ts': 'export {};\n',
    },
  }),
  pack('javascript', 'js jsx mjs cjs', 'js jsx node nodejs', {
    ...node, moduleEntryNames: ['index.js', 'index.mjs', 'index.cjs'],
    commands: { build: 'node --check src/index.js', test: 'node --test', testRunner: 'node' },
    scaffoldFiles: { 'package.json': '{"name":"{project}","private":true,"type":"module"}\n', 'src/index.js': 'export {};\n' },
  }),
  pack('python', 'py pyi pyw', 'py python3', {
    scip: 'scip-python', manifest: 'python', moduleEntryNames: ['__init__.py'], lockfiles: ['poetry.lock', 'uv.lock', 'Pipfile.lock'],
    commands: {
      build: `${pythonBin} -m compileall -q .`, test: `${pythonBin} -m pytest`, testRunner: 'pytest',
      unitBuild: `${pythonBin} -m compileall -q "${envVar('AAMF_UNIT_PATH')}"`,
      unitTest: `${pythonBin} -m pytest "${envVar('AAMF_UNIT_PATH')}" --junitxml="${envVar('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
    },
    scaffoldFiles: { 'pyproject.toml': '[project]\nname = "{project}"\nversion = "0.1.0"\n' },
    testPatterns: ['**/test_*.py', '**/*_test.py'], cacheEnv: { PIP_CACHE_DIR: 'pip' }, gitignore: ['__pycache__/', '.pytest_cache/'],
  }),
  pack('swift', 'swift', '', {
    commands: { build: 'swift build', test: `swift test --xunit-output "${envVar('AAMF_TEST_REPORT_DIR')}/tests.xml"`, testRunner: 'junit' },
    scaffoldFiles: {
      'Package.swift': '// swift-tools-version: 5.9\nimport PackageDescription\nlet package = Package(name: "{project}", targets: [.target(name: "Library")])\n',
      'Sources/Library/Library.swift': '// Public library surface.\n',
    },
    lockfiles: ['Package.resolved'], gitignore: ['.build/', '.swiftpm/'], testPatterns: ['**/Tests/**'],
  }),
  pack('ruby', 'rb rake', 'rb', {
    scip: 'scip-ruby', commands: {
      build: 'ruby -c lib/library.rb', test: `rspec --format RspecJunitFormatter --out "${envVar('AAMF_TEST_REPORT_DIR')}/tests.xml"`, testRunner: 'junit',
    },
    scaffoldFiles: { Gemfile: 'source "https://rubygems.org"\n', 'lib/library.rb': '# frozen_string_literal: true\n' },
    lockfiles: ['Gemfile.lock'], testPatterns: ['**/*_spec.rb', '**/*_test.rb'],
  }),
  pack('php', 'php phtml', '', {
    scip: 'scip-php', manifest: 'composer', lockfiles: ['composer.lock'],
    commands: { build: 'php -l src/Library.php', test: `phpunit --log-junit "${envVar('AAMF_TEST_REPORT_DIR')}/tests.xml"`, testRunner: 'junit' },
    scaffoldFiles: { 'composer.json': '{"name":"migration/{project}","autoload":{"psr-4":{"Library\\\\":"src/"}}}\n',
      'src/Library.php': '<?php\ndeclare(strict_types=1);\n' },
    cacheEnv: { COMPOSER_CACHE_DIR: 'composer' }, gitignore: ['vendor/'], testFilename: /Test\.php$/,
  }),
  pack('lua', 'lua', '', {
    commands: { build: 'luac -p init.lua', test: `busted -o junit > "${envVar('AAMF_TEST_REPORT_DIR')}/tests.xml"`, testRunner: 'junit' },
    scaffoldFiles: { 'init.lua': 'return {}\n' }, moduleEntryNames: ['init.lua'], testPatterns: ['**/*_spec.lua'],
  }),
  pack('r', 'R r', 'rscript', {
    commands: {
      build: 'Rscript -e \'invisible(lapply(list.files("R", full.names=TRUE), parse))\'',
      test: 'Rscript -e \'testthat::test_dir("tests/testthat", reporter=testthat::JunitReporter$new(file=file.path(Sys.getenv("AAMF_TEST_REPORT_DIR"),"tests.xml")))\'',
      testRunner: 'junit',
    }, scaffoldFiles: { 'R/library.R': '# Package functions.\n', NAMESPACE: '# Public exports.\n' },
    lockfiles: ['renv.lock'], gitignore: ['.Rproj.user/'], testPatterns: ['**/test-*.R'],
  }),
];
