import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import { path as relativePath } from '../contracts.ts';
import { samePath } from '../platform.ts';
import type { Pack, ToolJob as Job } from './model.ts';
import { localDependency, manifests, type Manifest } from './manifests.ts';
import type { Spec } from '../configuration.ts';

const nonempty = z.string().min(1);

async function cargoResolved(job: Job, check: (dep: string) => void, all: Map<string, Manifest>) {
  const records = z.array(z.object({ name: nonempty, version: nonempty, source: nonempty.optional() })).nonempty();
  const locked = records.parse(parse(await readFile(join(job.cwd, 'Cargo.lock'), 'utf8')).package);
  for (const pkg of locked) if (pkg.source) check(pkg.name);
  const { stdout } = await job.run('cargo metadata --locked --offline --format-version 1');
  const metadata = z.array(z.object({
    name: nonempty, version: nonempty, source: nonempty.nullable(), manifest_path: nonempty,
  })).nonempty().parse(JSON.parse(stdout).packages);
  for (const [file, manifest] of all) {
    if (manifest.name && !metadata.some(pkg => !pkg.source && pkg.name === manifest.name && samePath(pkg.manifest_path, join(job.cwd, file)))) {
      throw new Error(`Unresolved Cargo package manifest: ${file}`);
    }
  }
  for (const pkg of metadata) {
    if (pkg.source) check(pkg.name);
    else if (!job.paths.some(path => samePath(join(job.cwd, path), pkg.manifest_path))) {
      throw new Error(`Untracked package manifest: ${pkg.manifest_path}`);
    }
    if (!locked.some(item => item.name === pkg.name && item.version === pkg.version && item.source === (pkg.source ?? undefined))) {
      throw new Error(`Cargo.lock does not cover ${pkg.name} ${pkg.version}`);
    }
  }
}

const packageName = z.string().regex(/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
const declarations = z.record(packageName, nonempty).optional();
const sections = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

async function npmResolved(job: Job, check: (dep: string) => void, all: Map<string, Manifest>) {
  const lock = JSON.parse(await readFile(join(job.cwd, 'package-lock.json'), 'utf8'));
  const packages = z.record(z.union([z.literal(''), relativePath]), z.object({
    name: nonempty.optional(), version: nonempty.optional(), link: z.boolean().optional(), resolved: nonempty.optional(),
    dependencies: declarations, devDependencies: declarations, peerDependencies: declarations, optionalDependencies: declarations,
    peerDependenciesMeta: z.record(nonempty, z.object({ optional: z.boolean().optional() })).optional(),
  })).parse(lock.packages);
  if (!Object.hasOwn(packages, '')) throw new Error('Missing package-lock.json root');
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path.includes('node_modules/')) continue;
    const name = packageName.parse(path.split('node_modules/').at(-1));
    if (pkg.link) {
      if (!pkg.resolved || !all.has(`${pkg.resolved}/package.json`)) throw new Error(`Invalid local link: ${path}`);
    } else {
      nonempty.parse(pkg.version);
      check(name);
      if (pkg.name) check(pkg.name);
    }
  }
  for (const [file, manifest] of all) {
    const key = file === 'package.json' ? '' : posix.dirname(file);
    const pkg = packages[key];
    if (!pkg || (pkg.name && pkg.name !== manifest.name)) throw new Error(`Missing locked manifest: ${file}`);
    const json = JSON.parse(await readFile(join(job.cwd, file), 'utf8'));
    for (const section of sections) {
      const actual = pkg[section] ?? {};
      const requested = declarations.parse(json[section]) ?? {};
      if (Object.keys(actual).length !== Object.keys(requested).length
        || Object.keys(requested).some(name => actual[name] !== requested[name])) {
        throw new Error(`Stale package-lock.json: ${file} ${section}`);
      }
    }
  }
  // Resolve each edge from its declaring package, not from a global set of names.
  for (const [path, pkg] of Object.entries(packages)) {
    for (const section of sections) {
      for (const [name, version] of Object.entries(pkg[section] ?? {})) {
        let base = path;
        let target = packages[posix.join(base, 'node_modules', name)];
        while (!target && base) {
          const parent = posix.dirname(base);
          base = parent === '.' ? '' : parent;
          target = packages[posix.join(base, 'node_modules', name)];
        }
        if (!target) {
          if (section === 'peerDependencies' && pkg.peerDependenciesMeta?.[name]?.optional) continue;
          throw new Error(`Missing locked dependency: ${path || '.'} -> ${name}`);
        }
        const alias = /^npm:((?:@[^/]+\/)?[^@]+)/.exec(version)?.[1];
        if ((alias && target.name !== alias) || (version.startsWith('file:') &&
          (!target.link || target.resolved !== posix.join(path, version.slice(5))))) {
          throw new Error(`Locked dependency does not match ${name}`);
        }
      }
    }
  }
}

export async function policy(spec: Spec, pack: Pack, job: Job, root?: string,
  graph?: (dependencies: ReadonlySet<string>, check: (dependency: string) => void) => Promise<void>) {
  const rules = spec.policy;
  const all = await manifests(pack, job.cwd, job.paths);
  const normalize = (name: string) => pack.manifest === 'python' ? name.toLowerCase().replace(/[-_.]+/g, '-') : name.toLowerCase();
  const forbidden = new Set(rules.prohibitedDependencies.map(normalize));
  const allowed = new Set(rules.allowedDependencies.map(normalize));
  const dependencies = new Set<string>();
  function check(name: string, local = false) {
    if (forbidden.has(normalize(name)) || (!local && !rules.allowExternalDependencies && !allowed.has(normalize(name)))) {
      throw new Error(`Disallowed dependency: ${name}`);
    }
  }
  for (const [path, manifest] of all) {
    for (const dep of manifest.dependencies) {
      const local = localDependency(dep, path, all);
      if (dep.alias) check(dep.alias, true);
      check(dep.name, local);
      if (!local) dependencies.add(dep.name);
    }
  }
  const waiver = rules.waivers.find(item => item.scope === 'resolved-dependencies');
  let diagnostics = `Checked ${all.size} manifests`;
  let applied: string | undefined;
  if (graph) {
    await graph(dependencies, check);
    diagnostics += '; checked external dependency graph';
  } else if (forbidden.size || !rules.allowExternalDependencies) {
    if (pack.manifest === 'cargo' && all.size && job.paths.includes('Cargo.lock')) await cargoResolved(job, check, all);
    else if (pack.manifest === 'npm' && all.size && job.paths.includes('package-lock.json')) await npmResolved(job, check, all);
    else if (!all.size || dependencies.size || pack.manifest !== 'npm') {
      if (!waiver) throw new Error('Resolved dependency evidence unavailable; provide a supported manifest and lockfile');
      applied = waiver.id;
      diagnostics += `; resolved dependencies waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
    }
  }
  const packages = [...all].filter(([path, manifest]) => posix.dirname(path) === root && manifest.name);
  if (packages.length > 1) throw new Error(`Ambiguous package selector in ${root}`);
  return { diagnostics, packageName: packages[0]?.[1].name, waiver: applied };
}
