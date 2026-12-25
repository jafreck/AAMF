import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { samePath } from '../../../platform.ts';
import { MissingLockfileError, type ManifestAdapter, type ManifestDeclaration, type ParsedManifest, type ToolJob } from '../../contract.ts';
import { attributes, nonEmpty } from '../shared.ts';

async function resolveCargoLocked(job: ToolJob, check: (dep: string) => void, all: Map<string, ParsedManifest>) {
  if (!job.paths.includes('Cargo.lock')) throw new MissingLockfileError();
  const records = z.array(z.object({ name: nonEmpty, version: nonEmpty, source: nonEmpty.optional() })).nonempty();
  const locked = records.parse(parse(await readFile(join(job.cwd, 'Cargo.lock'), 'utf8')).package);
  const { stdout } = await job.run('cargo metadata --locked --offline --format-version 1');
  const metadata = z.array(z.object({
    name: nonEmpty, version: nonEmpty, source: nonEmpty.nullable(), manifest_path: nonEmpty,
  })).nonempty().parse(JSON.parse(stdout).packages);
  for (const [file, manifest] of all) {
    if (manifest.name && !metadata.some(pkg => !pkg.source && pkg.name === manifest.name && samePath(pkg.manifest_path, join(job.cwd, file)))) {
      throw new Error(`Unresolved Cargo package manifest: ${file}`);
    }
  }
  const localPackages = new Set<string>();
  for (const pkg of metadata) {
    if (!pkg.source) {
      localPackages.add(`${pkg.name}@${pkg.version}`);
      if (!job.paths.some(file => samePath(join(job.cwd, file), pkg.manifest_path))) {
        throw new Error(`Untracked package manifest: ${pkg.manifest_path}`);
      }
    }
    if (!locked.some(item => item.name === pkg.name && item.version === pkg.version && item.source === (pkg.source ?? undefined))) {
      throw new Error(`Cargo.lock does not cover ${pkg.name} ${pkg.version}`);
    }
  }
  const { stdout: tree } = await job.run('cargo tree --workspace --all-features --locked --offline -e normal,build,dev --prefix none -f "{p}"');
  const active = new Set<string>();
  for (const line of tree.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([A-Za-z0-9_-]+)\s+v(\S+)/u.exec(trimmed);
    if (!match) continue;
    const [, name, version] = match;
    if (localPackages.has(`${name}@${version}`) || active.has(name)) continue;
    active.add(name);
    check(name);
  }
}

export const cargoManifest: ManifestAdapter = {
  id: 'cargo',
  supportsWorkspaceDependencies: true,
  matches: file => /(^|\/)Cargo\.toml$/.test(file),
  normalizeName: name => name.toLowerCase().replaceAll('_', '-'),
  parse(text) {
    const toml = parse(text);
    const pkg = attributes.optional().parse(toml.package);
    const workspace = attributes.optional().parse(toml.workspace);
    if (!pkg && !workspace) throw new Error('Cargo manifest missing package or workspace');
    const targets = z.record(nonEmpty, attributes).parse(toml.target ?? {});
    const dependencies: ManifestDeclaration[] = [];
    for (const section of [toml, workspace, ...Object.values(targets)]) {
      if (!section) continue;
      for (const key of ['dependencies', 'dev-dependencies', 'build-dependencies']) {
        for (const [dep, value] of Object.entries(attributes.parse(section[key] ?? {}))) {
          const table = typeof value === 'string' ? {} : attributes.parse(value);
          const source = nonEmpty.parse(table.package ?? dep);
          dependencies.push({ name: source, alias: source === dep ? undefined : dep, local: nonEmpty.optional().parse(table.path) });
        }
      }
    }
    return { name: pkg && nonEmpty.parse(pkg.name), dependencies };
  },
  resolveLocked: resolveCargoLocked,
};
