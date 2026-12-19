import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parse } from 'smol-toml';
import { z } from 'zod';
import type { Pack } from './index.ts';
import { localDependency, manifests } from './manifests.ts';
import type { Spec } from '../spec.ts';
import type { Job } from '../verification/sandbox.ts';

const nonempty = z.string().min(1);

async function cargoResolved(job: Job, check: (dep: string) => void) {
  const records = z.array(z.object({ name: nonempty, version: nonempty, source: nonempty.optional() })).nonempty();
  const locked = records.parse(parse(await readFile(join(job.cwd, 'Cargo.lock'), 'utf8')).package);
  for (const pkg of locked) if (pkg.source) check(pkg.name);
  const { stdout } = await job.run('cargo metadata --locked --offline --format-version 1');
  const metadata = z.array(z.object({
    name: nonempty, version: nonempty, source: nonempty.nullable(), manifest_path: nonempty,
  })).nonempty().parse(JSON.parse(stdout).packages);
  for (const pkg of metadata) {
    if (pkg.source) check(pkg.name);
    else if (!job.paths.some(path => join(job.cwd, path) === pkg.manifest_path)) {
      throw new Error(`Untracked package manifest: ${pkg.manifest_path}`);
    }
    if (!locked.some(item => item.name === pkg.name && item.version === pkg.version && item.source === (pkg.source ?? undefined))) {
      throw new Error(`Cargo.lock does not cover ${pkg.name} ${pkg.version}`);
    }
  }
}

async function npmResolved(job: Job, check: (dep: string) => void, dependencies: Set<string>) {
  const lock = JSON.parse(await readFile(join(job.cwd, 'package-lock.json'), 'utf8'));
  const packages = z.record(z.string(), z.object({
    name: nonempty.optional(), version: nonempty.optional(), link: z.boolean().optional(), resolved: nonempty.optional(),
    dependencies: z.record(nonempty, nonempty).optional(),
  })).parse(lock.packages);
  if (!Object.hasOwn(packages, '')) throw new Error('Missing package-lock.json root');
  for (const pkg of Object.values(packages)) {
    for (const dep of Object.keys(pkg.dependencies ?? {})) dependencies.add(dep);
  }
  for (const [path, pkg] of Object.entries(packages)) {
    if (!path.includes('node_modules/')) continue;
    const name = nonempty.parse(path.split('node_modules/').at(-1));
    if (pkg.link) {
      if (!pkg.resolved || !job.paths.includes(`${pkg.resolved}/package.json`)) throw new Error(`Invalid local link: ${path}`);
    } else {
      nonempty.parse(pkg.version);
      check(name);
      if (pkg.name) check(pkg.name);
    }
    dependencies.delete(name);
    if (pkg.name) dependencies.delete(pkg.name);
  }
  if (dependencies.size) throw new Error(`Missing locked dependencies: ${[...dependencies].join(', ')}`);
}

export async function policy(spec: Spec, pack: Pack, job: Job, root?: string) {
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
      check(dep.name, local);
      if (!local) dependencies.add(dep.name);
    }
  }
  const waiver = rules.waivers.find(item => item.scope === 'resolved-dependencies');
  let diagnostics = `Checked ${all.size} manifests`;
  if (forbidden.size || !rules.allowExternalDependencies) {
    if (pack.manifest === 'cargo' && all.size && job.paths.includes('Cargo.lock')) await cargoResolved(job, check);
    else if (pack.manifest === 'npm' && all.size && job.paths.includes('package-lock.json')) await npmResolved(job, check, dependencies);
    else if (!all.size || dependencies.size || pack.manifest !== 'npm') {
      if (!waiver) throw new Error('Resolved dependency evidence unavailable; provide a supported manifest and lockfile');
      diagnostics += `; resolved dependencies waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
    }
  }
  const unit = [...all].find(([path]) => dirname(path) === root)?.[1];
  return { diagnostics, packageName: unit?.name };
}
