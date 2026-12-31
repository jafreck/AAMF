import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { basename, dirname } from 'node:path/posix';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { unlinkIfPresent } from '../../fs.ts';
import type { DependencyEntry } from '../contract.ts';
import { attributes, defineAdapter, nonEmpty } from './shared.ts';

const CONFLICT_MARKER = /^(?:<{7}|={7}|>{7})(?:\s|$)/m;
const SAFE_MANIFEST_PATH = /^[a-zA-Z0-9_./-]+$/;

const CARGO_DEP_SECTIONS = ['dependencies', 'dev-dependencies', 'build-dependencies'] as const;

function parseCargoDependencyTable(section: Record<string, unknown>): DependencyEntry[] {
  const dependencies: DependencyEntry[] = [];
  for (const key of CARGO_DEP_SECTIONS) {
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
  return dependencies;
}

function parseCargoToml(text: string) {
  const toml = parse(text);
  const pkg = attributes.optional().parse(toml.package);
  const workspace = attributes.optional().parse(toml.workspace);
  if (!pkg && !workspace) throw new Error('Cargo manifest missing package or workspace');
  const targets = z.record(nonEmpty, attributes).parse(toml.target ?? {});
  const dependencies = [toml, ...Object.values(targets)].flatMap(parseCargoDependencyTable);
  const workspaceDependencies = workspace ? parseCargoDependencyTable(workspace) : undefined;
  return {
    name: pkg && nonEmpty.parse(pkg.name),
    dependencies,
    ...(workspaceDependencies ? { workspaceDependencies } : {}),
  };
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
    async reconcile(cwd, files, run) {
      const lockfiles = files.filter(file => basename(file) === 'Cargo.lock');
      if (!lockfiles.length) return [];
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
        const content = await readFile(lockAbs, 'utf8');
        if (CONFLICT_MARKER.test(content)) {
          await unlinkIfPresent(lockAbs);
        }
        const manifestFlag = dir === '.' ? '' : ` --manifest-path "${manifestPath}"`;
        const result = await run(`cargo update --workspace${manifestFlag} --offline`);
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
  },
  env: {
    cache: { CARGO_TARGET_DIR: 'target' },
    sharedCache: { CARGO_HOME: 'cargo' },
    offline: { CARGO_NET_OFFLINE: 'true' },
  },
});
