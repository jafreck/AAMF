import { defineAdapter } from './shared.ts';

export const zigAdapter = defineAdapter({
  id: 'zig',
  extensions: 'zig',
  ignorePatterns: ['zig-out/', '.zig-cache/'],
  build: { workspace: 'zig build' },
  test: { workspace: 'zig build test' },
  format: { fix: 'zig fmt .', check: 'zig fmt --check .' },
  env: { cache: { ZIG_GLOBAL_CACHE_DIR: 'zig' } },
});

export const elixirAdapter = defineAdapter({
  id: 'elixir',
  extensions: 'ex exs',
  aliases: 'ex',
  ignorePatterns: ['_build/', 'deps/'],
  build: { workspace: 'mix compile' },
  test: { workspace: 'mix test' },
  format: { fix: 'mix format', check: 'mix format --check-formatted' },
  lockfile: { files: ['mix.lock'] },
  env: { cache: { MIX_HOME: 'mix', HEX_HOME: 'hex' } },
});

export const haskellAdapter = defineAdapter({
  id: 'haskell',
  extensions: 'hs lhs',
  aliases: 'hs',
  ignorePatterns: ['dist-newstyle/'],
  build: { workspace: 'cabal build all' },
  test: { workspace: 'cabal test all' },
  lockfile: { files: ['cabal.project.freeze'] },
});

export const dartAdapter = defineAdapter({
  id: 'dart',
  extensions: 'dart',
  ignorePatterns: ['.dart_tool/'],
  build: { workspace: 'dart analyze' },
  test: { workspace: 'dart test' },
  format: { fix: 'dart format .', check: 'dart format --output=none --set-exit-if-changed .' },
  lockfile: { files: ['pubspec.lock'] },
  scip: { command: 'scip-dart', metadataFiles: ['pubspec.yaml'] },
  env: { cache: { PUB_CACHE: 'pub' } },
});

export const swiftAdapter = defineAdapter({
  id: 'swift',
  extensions: 'swift',
  ignorePatterns: ['.build/', '.swiftpm/'],
  build: { workspace: 'swift build' },
  test: { workspace: 'swift test' },
  lockfile: { files: ['Package.resolved'] },
});

export const rubyAdapter = defineAdapter({
  id: 'ruby',
  extensions: 'rb rake',
  aliases: 'rb',
  build: { workspace: 'ruby -c lib/library.rb' },
  test: { workspace: 'rspec' },
  lockfile: { files: ['Gemfile.lock'] },
  scip: { command: 'scip-ruby', metadataFiles: ['Gemfile', 'Gemfile.lock'] },
});

export const luaAdapter = defineAdapter({
  id: 'lua',
  extensions: 'lua',
  build: { workspace: 'luac -p init.lua' },
  test: { workspace: 'busted' },
});

export const rAdapter = defineAdapter({
  id: 'r',
  extensions: 'R r',
  aliases: 'rscript',
  ignorePatterns: ['.Rproj.user/'],
  build: { workspace: 'Rscript -e \'invisible(lapply(list.files("R", full.names=TRUE), parse))\'' },
  test: { workspace: 'Rscript -e \'testthat::test_dir("tests/testthat")\'' },
  lockfile: { files: ['renv.lock'] },
});
