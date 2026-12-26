import { dirname } from 'node:path/posix';
import type { ToolJob } from '../../contract.ts';
import { definePack, quoteShellArg } from '../shared.ts';
import { cargoManifest } from './manifest.ts';
import { cargoReporter } from './reporter.ts';

function owningManifests(manifests: ReadonlySet<string>, targets: readonly string[]): string[] {
  const selected = new Set<string>();
  for (const file of targets) {
    if (!file.endsWith('.rs')) continue;
    let dir = dirname(file);
    while (true) {
      const candidate = dir === '.' ? 'Cargo.toml' : `${dir}/Cargo.toml`;
      if (manifests.has(candidate)) {
        selected.add(candidate);
        break;
      }
      if (dir === '.') break;
      dir = dirname(dir);
    }
  }
  return [...selected].sort();
}

async function formatRust(job: ToolJob, targets: readonly string[]): Promise<void> {
  const manifests = new Set(job.paths.filter(file => cargoManifest.matches(file)));
  if (!manifests.size) return;
  for (const manifest of owningManifests(manifests, targets)) {
    await job.run(`cargo fmt --manifest-path ${quoteShellArg(manifest)}`);
  }
}

async function reconcileRust(
  job: ToolJob,
  changedPaths: readonly string[],
  options: { readonly offline: boolean },
): Promise<readonly string[]> {
  if (!changedPaths.some(file => cargoManifest.matches(file))) return [];
  if (!job.paths.includes('Cargo.lock')) return [];
  const flag = options.offline ? ' --offline' : '';
  const result = await job.run(`cargo metadata --format-version 1${flag}`);
  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to reconcile Cargo.lock (exit ${result.exitCode}): ${[result.stderr, result.stdout].filter(Boolean).join('\n').trim()}`,
    );
  }
  return ['Cargo.lock'];
}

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
    format: formatRust,
    reconcile: reconcileRust,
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
