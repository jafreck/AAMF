import { readFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Spec } from '../configuration.ts';
import { path as relativePath } from '../contracts.ts';
import { MissingLockfileError, type LanguagePack, type ManifestDeclaration, type ParsedManifest, type ToolJob } from './contract.ts';

export { MissingLockfileError };
export type Manifest = ParsedManifest;

export function manifestPath(pack: LanguagePack, file: string): boolean {
  return Boolean(pack.manifest?.matches(file));
}

export async function manifests(pack: LanguagePack, cwd: string, paths: readonly string[], job?: ToolJob) {
  const result = new Map<string, ParsedManifest>();
  const adapter = pack.manifest;
  if (!adapter) return result;
  for (const file of paths.filter(item => adapter.matches(item))) {
    try {
      const parsed = job && adapter.parseWithTool
        ? await adapter.parseWithTool(job, relativePath.parse(file))
        : adapter.parse(await readFile(join(cwd, relativePath.parse(file)), 'utf8'), file);
      result.set(file, parsed);
    } catch (error) {
      throw new Error(`Invalid manifest ${file}: ${String(error)}`, { cause: error });
    }
  }
  return result;
}

export function localDependency(decl: ManifestDeclaration, manifest: string, all: Map<string, ParsedManifest>) {
  if (!decl.local) return false;
  const target = posix.normalize(posix.join(posix.dirname(manifest), decl.local));
  return !decl.local.startsWith('/') && [...all.keys()].some(file => posix.dirname(file) === target);
}

export async function policy(
  spec: Spec,
  pack: LanguagePack,
  job: ToolJob,
  root?: string,
  graph?: (dependencies: ReadonlySet<string>, check: (dependency: string) => void) => Promise<void>,
) {
  const rules = spec.policy;
  const all = await manifests(pack, job.cwd, job.paths, job);
  const normalizeName = (name: string) => pack.manifest?.normalizeName ? pack.manifest.normalizeName(name) : name.toLowerCase();
  const forbidden = new Set(rules.prohibitedDependencies.map(normalizeName));
  const allowed = new Set(rules.allowedDependencies.map(normalizeName));
  const dependencies = new Set<string>();
  function check(name: string, local = false) {
    if (forbidden.has(normalizeName(name)) || (!local && !rules.allowExternalDependencies && !allowed.has(normalizeName(name)))) {
      throw new Error(`Disallowed dependency: ${name}`);
    }
  }
  for (const [file, manifest] of all) {
    for (const dep of manifest.dependencies) {
      const local = localDependency(dep, file, all);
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
    const resolver = pack.manifest?.resolveLocked;
    if (resolver && all.size) {
      const handled = await resolver(job, check, all).then(() => true).catch((error: unknown) => {
        if (error instanceof MissingLockfileError) return false;
        throw error;
      });
      if (!handled && (dependencies.size || pack.manifest?.requiresLockfileForExternal !== false)) {
        if (!waiver) throw new Error('Resolved dependency evidence unavailable; provide a supported manifest and lockfile');
        applied = waiver.id;
        diagnostics += `; resolved dependencies waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
      }
    } else if (!all.size || dependencies.size || pack.manifest?.requiresLockfileForExternal !== false) {
      if (!waiver) throw new Error('Resolved dependency evidence unavailable; provide a supported manifest and lockfile');
      applied = waiver.id;
      diagnostics += `; resolved dependencies waived by ${waiver.id}: ${waiver.reason} (${waiver.approvedBy})`;
    }
  }
  const packages = [...all].filter(([file, manifest]) => posix.dirname(file) === root && manifest.name);
  if (packages.length > 1) throw new Error(`Ambiguous package selector in ${root}`);
  return { diagnostics, packageName: packages[0]?.[1].name, waiver: applied };
}
