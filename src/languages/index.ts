import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { basename, dirname, join as posixJoin, matchesGlob, normalize } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { path } from '../contracts.ts';
import { cacheEnvironment, publishBuildCache, seedBuildCache, sharedCacheEnvironment } from './cache.ts';
import type {
  DependencyEntry,
  FormatCapability,
  LanguageAdapter,
  ParsedPackageManifest,
  ResolvedCommands,
  ScopedCommand,
} from './contract.ts';
import { builtins } from './packs/index.ts';
import { defaultEnv } from './packs/shared.ts';

export { builtins, cacheEnvironment, publishBuildCache, seedBuildCache, sharedCacheEnvironment };
export type {
  CommandOutput,
  DependencyCapability,
  DependencyEntry,
  FormatCapability,
  LanguageAdapter,
  LanguageEnv,
  LockfileCapability,
  ParsedPackageManifest,
  ResolvedCommands,
  SandboxCommandRunner,
  ScipCapability,
  ScopedCommand,
} from './contract.ts';

function normalizeExtension(value: string): string {
  if (!/^\.?[\w+-]+(?:\.[\w+-]+)*$/.test(value)) throw new Error(`Invalid extension: ${value}`);
  return value.startsWith('.') ? value : `.${value}`;
}

function mergeScoped(
  base: ScopedCommand | undefined,
  override: ScopedCommand | false | undefined,
): ScopedCommand | undefined {
  if (override === false) return undefined;
  if (override === undefined) return base;
  return { workspace: override.workspace, unit: override.unit };
}

function mergeFormat(
  base: FormatCapability | undefined,
  override: FormatCapability | false | undefined,
): FormatCapability | undefined {
  if (override === false) return undefined;
  if (override === undefined) return base;
  return { fix: override.fix, check: override.check };
}

const builtinByName = new Map<string, LanguageAdapter>();
const builtinAliasToId = new Map<string, string>();
for (const item of builtins) {
  for (const alias of [item.id, ...item.aliases]) {
    const key = alias.toLowerCase();
    builtinByName.set(key, item);
    builtinAliasToId.set(key, item.id);
  }
}

function buildRegistry(customLanguages: Spec['languages']): Map<string, LanguageAdapter> {
  const entries = Object.entries(customLanguages);
  if (!entries.length) return builtinByName;

  const byName = new Map<string, LanguageAdapter>();
  const adapters = new Map<string, LanguageAdapter>(builtins.map(item => [item.id, item]));
  const seenKeys = new Set<string>();

  for (const [rawName, custom] of entries) {
    const rawKey = rawName.toLowerCase();
    const key = builtinAliasToId.get(rawKey) ?? rawKey;
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate language configuration for ${key}: ${rawName}`);
    }
    seenKeys.add(key);
    const base = adapters.get(key);
    if (!base && !custom.extensions?.length) {
      throw new Error(`Custom language ${rawName} requires extensions`);
    }
    const cache = { ...(base?.env.cache ?? { XDG_CACHE_HOME: 'cache' }), ...custom.cacheEnv };
    for (const file of [...(custom.lockfiles ?? []), ...Object.values(cache)]) path.parse(file);
    for (const variable of Object.keys(cache)) {
      if (
        !/^(?:[a-z_][a-z_0-9]*)?(?:CACHE|CACHE_DIR|_HOME|_TARGET_DIR|_PACKAGES)$/i.test(variable)
        || /^(?:HOME|LD_|DYLD_|AAMF_)/i.test(variable)
      ) {
        throw new Error(`Invalid cache variable: ${variable}`);
      }
    }
    const aliases = [...new Set([
      ...(base?.aliases ?? []),
      ...custom.aliases.map(alias => alias.toLowerCase()),
    ])].filter(alias => alias !== key);
    const merged: LanguageAdapter = {
      id: key,
      aliases,
      extensions: custom.extensions
        ? [...new Set(custom.extensions.map(normalizeExtension))]
        : base!.extensions,
      ignorePatterns: custom.ignorePatterns ?? base?.ignorePatterns ?? [],
      build: mergeScoped(base?.build, custom.build),
      test: mergeScoped(base?.test, custom.test),
      lint: mergeScoped(base?.lint, custom.lint),
      format: mergeFormat(base?.format, custom.format),
      scip: custom.scipCommand
        ? { ...base?.scip, command: custom.scipCommand }
        : base?.scip,
      lockfile: custom.lockfiles
        ? { ...base?.lockfile, files: custom.lockfiles }
        : base?.lockfile,
      dependencies: base?.dependencies,
      env: defaultEnv({
        ...base?.env,
        cache,
      }),
    };
    adapters.set(key, merged);
  }
  for (const item of adapters.values()) {
    for (const alias of [item.id, ...item.aliases]) {
      const key = alias.toLowerCase();
      if (byName.has(key) && byName.get(key) !== item) {
        throw new Error(`Ambiguous language alias: ${alias}`);
      }
      byName.set(key, item);
    }
  }
  return byName;
}

export function language(spec: Pick<Spec, 'languages'>, id: string): LanguageAdapter {
  const selected = buildRegistry(spec.languages).get(id.toLowerCase());
  if (!selected) throw new Error(`Unknown language: ${id}; define it under languages.${id}`);
  return selected;
}

export function sourceAdapters(spec: Pick<Spec, 'source' | 'languages'>): LanguageAdapter[] {
  const list = spec.source.languages.map(id => language(spec, id));
  return [...new Map(list.map(item => [item.id, item])).values()];
}

export function resolveCommands(spec: Pick<Spec, 'target' | 'languages'>): ResolvedCommands {
  const adapter = language(spec, spec.target.language);
  const overrides = spec.target.commands;
  return {
    build: mergeScoped(adapter.build, overrides.build),
    test: mergeScoped(adapter.test, overrides.test),
    lint: mergeScoped(adapter.lint, overrides.lint),
    format: mergeFormat(adapter.format, overrides.format),
  };
}

export function isIgnoredPath(adapter: LanguageAdapter, file: string, isDirectory = false): boolean {
  const dirEntry = isDirectory || file.endsWith('/');
  const trimmed = file.replace(/\/+$/, '');
  if (!trimmed) return false;
  const parts = trimmed.split('/');
  const dirParts = dirEntry ? parts : parts.slice(0, -1);
  return adapter.ignorePatterns.some(pattern => {
    const directory = pattern.endsWith('/');
    const glob = pattern.replace(/\/$/, '');
    if (!glob.includes('/')) {
      return directory
        ? dirParts.some(part => matchesGlob(part, glob))
        : matchesGlob(basename(trimmed), glob);
    }
    const rooted = glob.startsWith('/');
    const body = rooted ? glob.slice(1) : glob;
    const match = (value: string) => (
      rooted ? matchesGlob(value, body) : matchesGlob(value, body) || matchesGlob(value, `**/${body}`)
    );
    return directory
      ? dirParts.some((_, i) => match(dirParts.slice(0, i + 1).join('/')))
      : match(trimmed);
  });
}

export function isLockfile(adapter: LanguageAdapter, file: string): boolean {
  const files = adapter.lockfile?.files ?? [];
  return files.includes(basename(file)) || files.includes(file);
}

export function isMetadataFile(adapters: readonly LanguageAdapter[], fileName: string): boolean {
  return adapters.some(
    adapter => adapter.scip?.metadataFiles?.includes(fileName) || adapter.scip?.matchesMetadata?.(fileName) === true,
  );
}

export function checkCapabilities(spec: Spec): void {
  const sources = sourceAdapters(spec);
  for (const adapter of sources) {
    if (!adapter.scip?.command) throw new Error(`Missing SCIP source support for ${adapter.id}`);
  }
  for (const name of Object.keys(spec.source.indexers)) {
    if (!sources.some(adapter => adapter.id === name)) {
      throw new Error(`Unknown SCIP indexer language: ${name}`);
    }
  }
  language(spec, spec.target.language);
}

export async function readManifests(
  adapter: LanguageAdapter,
  cwd: string,
  files: readonly string[],
): Promise<Map<string, ParsedPackageManifest>> {
  const result = new Map<string, ParsedPackageManifest>();
  const deps = adapter.dependencies;
  if (!deps) return result;
  for (const file of files.filter(item => deps.matches(item))) {
    const text = await readFile(join(cwd, path.parse(file)), 'utf8');
    try {
      result.set(file, deps.parse(text, file));
    } catch (error) {
      throw new Error(
        `Invalid manifest ${file}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  return result;
}

export async function checkDependencyPolicy(
  spec: Spec,
  adapter: LanguageAdapter,
  cwd: string,
  files: readonly string[],
  preparsed?: Map<string, ParsedPackageManifest>,
): Promise<{ ok: boolean; output: string }> {
  const { allowExternalDependencies, allowedDependencies, prohibitedDependencies } = spec.policy;
  if (allowExternalDependencies && !prohibitedDependencies.length) {
    return { ok: true, output: 'No dependency restrictions configured' };
  }
  if (!adapter.dependencies) {
    return {
      ok: false,
      output: `Cannot enforce dependency policy: adapter ${adapter.id} does not declare a dependency parser`,
    };
  }
  let parsed: Map<string, ParsedPackageManifest>;
  if (preparsed) {
    parsed = preparsed;
  } else {
    try {
      parsed = await readManifests(adapter, cwd, files);
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
  }
  const normalizeDep = (name: string) => (adapter.dependencies?.normalizeName ? adapter.dependencies.normalizeName(name) : name.toLowerCase());
  const forbidden = new Set(prohibitedDependencies.map(normalizeDep));
  const allowed = new Set(allowedDependencies.map(normalizeDep));
  const workspacePackages = new Set(
    [...parsed.values()].flatMap(manifest => (manifest.name ? [normalizeDep(manifest.name)] : [])),
  );
  const violations: string[] = [];
  for (const [manifestFile, manifest] of parsed) {
    for (const dep of manifest.dependencies) {
      const localTarget = dep.local && !dep.local.startsWith('/')
        ? normalize(posixJoin(dirname(manifestFile), dep.local))
        : undefined;
      const key = normalizeDep(dep.name);
      const isLocal = Boolean(
        (localTarget && [...parsed.keys()].some(file => dirname(file) === localTarget))
        || (dep.workspace && workspacePackages.has(key)),
      );
      if (forbidden.has(key)) {
        violations.push(`${manifestFile}: prohibited dependency ${dep.name}`);
      } else if (!isLocal && !allowExternalDependencies && !allowed.has(key)) {
        violations.push(`${manifestFile}: external dependency not allowed: ${dep.name}`);
      }
    }
  }
  const { matchesLockfile, parseLockfile } = adapter.dependencies;
  let checkedLockfiles = 0;
  if (matchesLockfile && parseLockfile) {
    for (const lockfile of files.filter(item => matchesLockfile(item))) {
      checkedLockfiles += 1;
      let lockedDeps: readonly DependencyEntry[];
      try {
        const text = await readFile(join(cwd, path.parse(lockfile)), 'utf8');
        lockedDeps = parseLockfile(text, lockfile);
      } catch (error) {
        return {
          ok: false,
          output: `Invalid lockfile ${lockfile}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      for (const dep of lockedDeps) {
        const key = normalizeDep(dep.name);
        const isLocal = Boolean(dep.workspace && workspacePackages.has(key));
        if (forbidden.has(key)) {
          violations.push(`${lockfile}: prohibited transitive dependency ${dep.name}`);
        } else if (!isLocal && !allowExternalDependencies && !allowed.has(key)) {
          violations.push(`${lockfile}: external transitive dependency not allowed: ${dep.name}`);
        }
      }
    }
  }
  if (violations.length) {
    return { ok: false, output: violations.join('\n') };
  }
  const lockSuffix = checkedLockfiles ? ` and ${checkedLockfiles} lockfile(s)` : '';
  return { ok: true, output: `Checked ${parsed.size} manifests${lockSuffix}` };
}
