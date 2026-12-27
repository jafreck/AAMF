import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { basename, dirname } from 'node:path/posix';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { DependencyEntry } from '../contract.ts';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;
const SAFE_MANIFEST_PATH = /^[a-zA-Z0-9_./-]+$/;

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

function parseCargoLock(text: string): DependencyEntry[] {
  const toml = parse(text);
  const packages = z.array(attributes).parse(toml.package ?? []);
  const dependencies: DependencyEntry[] = [];
  for (const pkg of packages) {
    const name = nonEmpty.parse(pkg.name);
    const hasSource = typeof pkg.source === 'string' && pkg.source.trim().length > 0;
    dependencies.push({
      name,
      workspace: hasSource ? undefined : true,
    });
  }
  return dependencies;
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
    async reconcile(cwd, files, run, offline) {
      const existingLockfiles = files.filter(file => basename(file) === 'Cargo.lock');
      const lockfiles = existingLockfiles.length
        ? existingLockfiles
        : files.includes('Cargo.toml')
          ? ['Cargo.lock']
          : [];
      if (!lockfiles.length) return [];
      const flag = offline ? ' --offline' : '';
      const updated: string[] = [];
      for (const lockfile of lockfiles) {
        const dir = dirname(lockfile);
        const manifestPath = dir === '.' ? 'Cargo.toml' : `${dir}/Cargo.toml`;
        if (!files.includes(manifestPath)) continue;
        if (
          !SAFE_MANIFEST_PATH.test(manifestPath)
          || manifestPath.startsWith('/')
          || manifestPath.split('/').some(part => part === '' || part === '.' || part === '..')
        ) {
          throw new Error(`Unsafe Cargo manifest path: ${manifestPath}`);
        }
        const lockAbs = join(cwd, lockfile);
        if (existingLockfiles.includes(lockfile)) {
          const content = await readFile(lockAbs, 'utf8');
          if (CONFLICT_MARKER.test(content)) {
            await rm(lockAbs, { force: true });
          }
        }
        const manifestFlag = dir === '.' ? '' : ` --manifest-path "${manifestPath}"`;
        const result = await run(`cargo metadata --format-version 1${manifestFlag}${flag}`);
        if (result.exitCode !== 0) {
          throw new Error(`Failed to reconcile ${lockfile} (exit ${result.exitCode}): ${result.stderr || result.stdout}`);
        }
        updated.push(lockfile);
      }
      return updated;
    },
  },
  dependencies: {
    matches: file => /(^|\/)Cargo\.toml$/.test(file),
    normalizeName: name => name.toLowerCase().replaceAll('_', '-'),
    parse: parseCargoToml,
    matchesLockfile: file => /(^|\/)Cargo\.lock$/.test(file),
    parseLockfile: parseCargoLock,
  },
  env: {
    cache: { CARGO_TARGET_DIR: 'target' },
    sharedCache: { CARGO_HOME: 'cargo' },
    offline: { CARGO_NET_OFFLINE: 'true' },
  },
});
