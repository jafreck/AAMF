import { definePack, envReference, junitReporter } from './shared.ts';

export const zigPack = definePack({
  id: 'zig',
  extensions: 'zig',
  unitRootBarrels: ['src/root.zig'],
  gitignore: ['zig-out/', '.zig-cache/'],
  environment: { cacheEnv: { ZIG_GLOBAL_CACHE_DIR: 'zig' } },
  commands: { build: 'zig build-lib src/root.zig -fno-emit-bin', test: 'zig test src/root.zig' },
  scaffoldFiles: { 'src/root.zig': '//! Library root.\n' },
});

export const elixirPack = definePack({
  id: 'elixir',
  extensions: 'ex exs',
  aliases: 'ex',
  lockfiles: ['mix.lock'],
  gitignore: ['_build/', 'deps/'],
  testPatterns: ['**/*_test.exs'],
  environment: { cacheEnv: { MIX_HOME: 'mix', HEX_HOME: 'hex' } },
  commands: { build: 'mix compile', test: 'mix test' },
  scaffoldFiles: {
    'mix.exs': `defmodule Migration.MixProject do\n  use Mix.Project\n  def project, do: [app: :{project}, version: "0.1.0"]\nend\n`,
    'test/test_helper.exs': 'ExUnit.start()\n',
  },
});

export const haskellPack = definePack({
  id: 'haskell',
  extensions: 'hs lhs',
  aliases: 'hs',
  lockfiles: ['cabal.project.freeze'],
  gitignore: ['dist-newstyle/'],
  testPatterns: ['**/*Spec.hs'],
  commands: { build: 'cabal build all', test: 'cabal test all' },
  scaffoldFiles: {
    'library.cabal': 'cabal-version: 3.0\nname: library\nversion: 0.1.0\nlibrary\n  exposed-modules: Library\n  hs-source-dirs: src\n  build-depends: base\n  default-language: Haskell2010\n',
    'src/Library.hs': 'module Library where\n',
  },
});

export const dartPack = definePack({
  id: 'dart',
  extensions: 'dart',
  lockfiles: ['pubspec.lock'],
  gitignore: ['.dart_tool/'],
  testPatterns: ['**/*_test.dart'],
  indexing: { scip: 'scip-dart', metadataFiles: ['pubspec.yaml'] },
  environment: { cacheEnv: { PUB_CACHE: 'pub' } },
  commands: { build: 'dart analyze', test: 'dart test' },
  scaffoldFiles: {
    'pubspec.yaml': 'name: {project}\nversion: 0.1.0\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\n',
  },
});

export const swiftPack = definePack({
  id: 'swift',
  extensions: 'swift',
  lockfiles: ['Package.resolved'],
  gitignore: ['.build/', '.swiftpm/'],
  testPatterns: ['**/Tests/**'],
  testReporters: [junitReporter],
  commands: {
    build: 'swift build',
    test: `swift test --xunit-output "${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
    testRunner: 'junit',
  },
  scaffoldFiles: {
    'Package.swift': '// swift-tools-version: 6.0\nimport PackageDescription\nlet package = Package(name: "{project}", targets: [.target(name: "Library")])\n',
    'Sources/Library/Library.swift': '// Public library surface.\n',
  },
});

export const rubyPack = definePack({
  id: 'ruby',
  extensions: 'rb rake',
  aliases: 'rb',
  lockfiles: ['Gemfile.lock'],
  testPatterns: ['**/*_spec.rb', '**/*_test.rb'],
  testReporters: [junitReporter],
  toolchain: { interpreters: ['ruby', 'perl'], scriptExtensions: ['.rb', '.pl'] },
  indexing: { scip: 'scip-ruby', metadataFiles: ['Gemfile', 'Gemfile.lock'] },
  commands: {
    build: 'ruby -c lib/library.rb',
    test: `rspec --format RspecJunitFormatter --out "${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
    testRunner: 'junit',
  },
  scaffoldFiles: {
    Gemfile: 'source "https://rubygems.org"\n',
    'lib/library.rb': '# frozen_string_literal: true\n',
  },
});

export const luaPack = definePack({
  id: 'lua',
  extensions: 'lua',
  moduleEntryNames: ['init.lua'],
  testPatterns: ['**/*_spec.lua'],
  testReporters: [junitReporter],
  toolchain: { interpreters: ['lua'], scriptExtensions: ['.lua'] },
  commands: {
    build: 'luac -p init.lua',
    test: `busted -o junit > "${envReference('AAMF_TEST_REPORT_DIR')}/tests.xml"`,
    testRunner: 'junit',
  },
  scaffoldFiles: { 'init.lua': 'return {}\n' },
});

export const rPack = definePack({
  id: 'r',
  extensions: 'R r',
  aliases: 'rscript',
  lockfiles: ['renv.lock'],
  gitignore: ['.Rproj.user/'],
  testPatterns: ['**/test-*.R'],
  testReporters: [junitReporter],
  toolchain: { interpreters: ['Rscript'], scriptExtensions: ['.r'] },
  commands: {
    build: 'Rscript -e \'invisible(lapply(list.files("R", full.names=TRUE), parse))\'',
    test: 'Rscript -e \'testthat::test_dir("tests/testthat", reporter=testthat::JunitReporter$new(file=file.path(Sys.getenv("AAMF_TEST_REPORT_DIR"),"tests.xml")))\'',
    testRunner: 'junit',
  },
  scaffoldFiles: {
    'R/library.R': '# Package functions.\n',
    NAMESPACE: '# Public exports.\n',
  },
});
