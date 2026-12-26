import { parse } from 'smol-toml';
import { z } from 'zod';
import type { DependencyEntry } from '../contract.ts';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

function parseCargoToml(text: string) {
  const toml = parse(text);
  const pkg = attributes.optional().parse(toml.package);
  const workspace = attributes.optional().parse(toml.workspace);
  if (!pkg && !workspace) throw new Error('Cargo manifest missing package or workspace');
  const targets = z.record(nonEmpty, attributes).parse(toml.target ?? {});
  const dependencies: DependencyEntry[] = [];
  for (const section of [toml, workspace, ...Object.values(targets)]) {
    if (!section) continue;
    for (const key of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
      for (const [dep, value] of Object.entries(attributes.parse(section[key] ?? {}))) {
        const table = typeof value === 'string' ? {} : attributes.parse(value);
        const source = nonEmpty.parse(table.package ?? dep);
        dependencies.push({
          name: source,
          alias: source === dep ? undefined : dep,
          local: nonEmpty.optional().parse(table.path),
          workspace: table.workspace === true ? true : undefined,
        });
      }
    }
  }
  return { name: pkg && nonEmpty.parse(pkg.name), dependencies };
}

export const rustAdapter = defineAdapter({
  id: 'rust',
  extensions: 'rs',
  aliases: 'rs',
  ignorePatterns: ['target/'],
  build: {
    workspace: 'cargo build --workspace',
    unit: 'cargo build -p {unit}',
  },
  test: {
    workspace: 'cargo test --workspace',
    unit: 'cargo test -p {unit}',
  },
  lint: {
    workspace: 'cargo clippy --workspace --all-targets -- -D warnings',
    unit: 'cargo clippy -p {unit} --all-targets -- -D warnings',
  },
  format: {
    fix: 'cargo fmt --all',
    check: 'cargo fmt --all --check',
  },
  scip: {
    command: 'rust-analyzer',
    metadataFiles: ['Cargo.toml', 'Cargo.lock'],
  },
  lockfile: {
    files: ['Cargo.lock'],
    async reconcile(_cwd, files, run, offline) {
      if (!files.includes('Cargo.lock')) return [];
      const flag = offline ? ' --offline' : '';
      const result = await run(`cargo metadata --format-version 1${flag}`);
      if (result.exitCode !== 0) {
        throw new Error(`Failed to reconcile Cargo.lock (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
      }
      return ['Cargo.lock'];
    },
  },
  dependencies: {
    matches: file => /(^|\/)Cargo\.toml$/.test(file),
    normalizeName: name => name.toLowerCase().replaceAll('_', '-'),
    parse: parseCargoToml,
  },
  env: {
    cache: { CARGO_TARGET_DIR: 'target' },
    sharedCache: { CARGO_HOME: 'cargo' },
    offline: { CARGO_NET_OFFLINE: 'true' },
  },
});
