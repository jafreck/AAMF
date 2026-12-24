import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import { planDag } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import { path } from '../contracts.ts';
import type { Pack } from '../languages/index.ts';
import { manifests } from '../languages/manifests.ts';
import { digest } from '../spec.ts';
import type { Job } from './sandbox.ts';

const text = z.string().trim().min(1);
const unique = (item: z.ZodType<string>) => z.array(item).refine(items => new Set(items).size === items.length);
const graph = z.strictObject({
  schemaVersion: z.literal(1), complete: z.literal(true),
  treeOid: text, profileId: text, lockDigest: text, manifests: unique(path), roots: unique(text),
  packages: z.array(z.strictObject({
    id: text, name: text, version: text, dependencies: unique(text),
    source: text.optional(), manifestPath: path.optional(),
  }).refine(pkg => !!pkg.source !== !!pkg.manifestPath)).nonempty(),
});

export function graphProvider(job: Job, pack: Pack, commands: Pack['commands'], profile: string) {
  const command = commands.dependencyGraph;
  if (!command) return;
  return async (dependencies: ReadonlySet<string>, check: (name: string) => void) => {
    const declared = await manifests(pack, job.cwd, job.paths);
    const locks = [];
    for (const name of job.paths.filter(file => pack.lockfiles.includes(basename(file)))) {
      locks.push([name, createHash('sha256').update(await readFile(join(job.cwd, name))).digest('hex')]);
    }
    const lockDigest = digest('lockfiles', locks);
    const { stdout } = await job.run(command, {
      AAMF_DEPENDENCY_TREE_OID: job.tree, AAMF_DEPENDENCY_PROFILE_ID: profile,
      AAMF_DEPENDENCY_LOCK_DIGEST: lockDigest,
      AAMF_DEPENDENCY_COMMANDS: JSON.stringify(Object.entries(commands)
        .filter(([key]) => !/Runner$|^dependencyGraph$/.test(key)).map(([, value]) => value)),
    }, { readOnly: true });
    const report = graph.parse(JSON.parse(stdout));
    if (report.treeOid !== job.tree || report.profileId !== profile || report.lockDigest !== lockDigest) {
      throw new Error('Resolved dependency graph identity mismatch');
    }
    if (!declared.size || report.manifests.length !== declared.size || report.manifests.some(name => !declared.has(name))) {
      throw new Error('Incomplete dependency graph manifest coverage');
    }
    const nodes = new Map(report.packages.map(pkg => [pkg.id, pkg]));
    if (nodes.size !== report.packages.length || !report.roots.length || report.roots.some(id => !nodes.get(id)?.manifestPath)) {
      throw new Error('Invalid dependency graph packages or roots');
    }
    const parents = new Map<string, string[]>();
    const local = new Set<string>();
    const direct = new Set<string>();
    for (const pkg of report.packages) {
      const edges = pkg.dependencies.map(id => {
        const next = nodes.get(id);
        if (!next) throw new Error(`Missing dependency graph package: ${id}`);
        if (!parents.has(id)) parents.set(id, []);
        parents.get(id)!.push(pkg.id);
        return next;
      });
      if (pkg.manifestPath) {
        const file = pkg.manifestPath;
        const manifest = declared.get(file);
        if (!manifest || local.has(file) || (manifest.name && manifest.name !== pkg.name)) {
          throw new Error(`Invalid local dependency graph package: ${file}`);
        }
        local.add(file);
        for (const dep of manifest.dependencies) {
          if (!edges.some(edge => edge.name === dep.name && (dep.local
            ? edge.manifestPath && posix.dirname(edge.manifestPath) === posix.join(posix.dirname(file), dep.local)
            : !dependencies.has(dep.name) || edge.source))) {
            throw new Error(`Missing direct edge: ${file} -> ${dep.name}`);
          }
        }
        for (const edge of edges) if (edge.source) direct.add(edge.name);
      } else {
        if (!locks.length) throw new Error('External dependencies require a tracked lockfile');
        check(pkg.name);
      }
    }
    if (local.size !== declared.size || [...dependencies].some(name => !direct.has(name))) {
      throw new Error('Missing local manifest or direct dependency');
    }
    const plan = planDag({ nodes: report.packages.map(pkg => ({ id: pkg.id, dependsOn: parents.get(pkg.id) })) });
    const reachable = new Set(report.roots.flatMap(id => [id, ...plan.nodes.get(id)!.downstreamIds]));
    if (reachable.size !== nodes.size) throw new Error('Unreachable dependency graph package');
  };
}
