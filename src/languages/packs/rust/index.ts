import { definePack } from '../shared.ts';
import { filterRustDiagnostics } from './diagnostics.ts';
import { cargoManifest } from './manifest.ts';
import { cargoReporter } from './reporter.ts';

export const rustPack = definePack({
  id: 'rust',
  extensions: 'rs',
  aliases: 'rs',
  lockfiles: ['Cargo.lock'],
  gitignore: ['target/'],
  moduleEntryNames: ['mod.rs', 'lib.rs', 'main.rs'],
  manifest: cargoManifest,
  testReporters: [cargoReporter],
  indexing: {
    scip: 'rust-analyzer',
    metadataFiles: ['Cargo.toml', 'Cargo.lock'],
  },
  toolchain: {
    helperTools: { cargo: ['rustc'] },
  },
  environment: {
    cacheEnv: { CARGO_TARGET_DIR: 'target' },
    sharedCacheEnv: { CARGO_HOME: 'cargo' },
    offlineEnv: { CARGO_NET_OFFLINE: 'true' },
    unitEnv: (spec): Record<string, string> => spec.policy.strictDeadCodeLint ? {} : { RUSTFLAGS: '-A dead_code' },
    lockCommand: (value, paths) => paths.includes('Cargo.lock') && !/\s--(?:locked|frozen)\b/.test(value)
      ? value.replace(/^cargo (?:\+\S+ )?(?:build|test|clippy|check)\b/, '$& --locked')
      : value,
    filterDiagnostics: filterRustDiagnostics,
  },
  commands: {
    build: 'cargo build --workspace',
    unitBuild: 'cargo build -p {unit}',
    test: 'cargo +nightly test --workspace -- -Z unstable-options --format json',
    unitTest: 'cargo +nightly test -p {unit} -- -Z unstable-options --format json',
    testRunner: 'cargo',
    lint: 'cargo clippy --workspace --all-targets -- -D warnings',
    format: 'cargo fmt --all --check',
  },
});
