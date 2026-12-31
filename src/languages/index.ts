import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { basename, dirname, join as posixJoin, matchesGlob, normalize } from 'node:path/posix';
import { isManagedOracle, type Spec } from '../config.ts';
import { path } from '../contracts.ts';
import { cacheEnvironment, sharedCacheEnvironment } from './cache.ts';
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

export { builtins, cacheEnvironment, sharedCacheEnvironment };
export type {
  CommandOutput,
  DependencyEntry,
  FormatCapability,
  LanguageAdapter,
  ParsedPackageManifest,
  ResolvedCommands,
  SandboxCommandRunner,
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

const registryCache = new WeakMap<Spec['languages'], Map<string, LanguageAdapter>>();

function buildRegistry(customLanguages: Spec['languages']): Map<string, LanguageAdapter> {
  const cached = registryCache.get(customLanguages);
  if (cached) return cached;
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
        || /^(?:HOME|LD_|DYLD_|RAA_)/i.test(variable)
      ) {
        throw new Error(`Invalid cache variable: ${variable}`);
      }
    }
    const aliases = [...new Set([
      ...(base?.aliases ?? []),
      ...custom.aliases.map(alias => alias.toLowerCase()),
    ])].filter(alias => alias !== key);
    const customCacheKeys = new Set(Object.keys(custom.cacheEnv ?? {}));
    const sharedCache = base?.env.sharedCache
      ? Object.fromEntries(
          Object.entries(base.env.sharedCache).filter(([variable]) => !customCacheKeys.has(variable)),
        )
      : undefined;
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
      scip: base?.scip,
      lockfile: custom.lockfiles
        ? { ...base?.lockfile, files: custom.lockfiles }
        : base?.lockfile,
      dependencies: base?.dependencies,
      env: defaultEnv({
        ...base?.env,
        cache,
        ...(sharedCache ? { sharedCache } : {}),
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
  registryCache.set(customLanguages, byName);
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
    if (!adapter.scip?.command && !spec.source.indexing.indexers[adapter.id]?.command) {
      throw new Error(`Missing SCIP source support for ${adapter.id}`);
    }
  }
  for (const name of Object.keys(spec.source.indexing.indexers)) {
    if (!sources.some(adapter => adapter.id === name)) {
      throw new Error(`Unknown SCIP indexer language: ${name}`);
    }
  }
  language(spec, spec.target.language);
  if (isManagedOracle(spec.target.oracle)) {
    language(spec, spec.target.oracle.language);
  }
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

function normalizeLocalDir(manifestFile: string, localPath: string): string | undefined {
  if (localPath.startsWith('/')) return undefined;
  const joined = normalize(posixJoin(dirname(manifestFile), localPath));
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

function matchesWorkspaceMember(relDir: string, patterns: readonly string[]): boolean {
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    const body = (negated ? raw.slice(1) : raw).replace(/^\.\//, '').replace(/\/+$/, '');
    if (!body) continue;
    if (matchesGlob(relDir, body)) {
      matched = !negated;
    }
  }
  return matched;
}

interface WorkspaceMemberScope {
  readonly names: Set<string>;
  readonly memberDirs: Set<string>;
}

function findEnclosingWorkspaceLocalDeps(
  manifestFile: string,
  workspaceLocalDepsByDir: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlySet<string> | undefined {
  let dir = dirname(manifestFile);
  for (;;) {
    const found = workspaceLocalDepsByDir.get(dir);
    if (found) return found;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function findEnclosingWorkspaceMembers(
  manifestFile: string,
  workspaceMembersByDir: ReadonlyMap<string, WorkspaceMemberScope>,
): ReadonlySet<string> | undefined {
  const manifestDir = dirname(manifestFile);
  let dir = manifestDir;
  for (;;) {
    const found = workspaceMembersByDir.get(dir);
    if (found && (manifestDir === dir || found.memberDirs.has(manifestDir))) {
      return found.names;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export async function checkDependencyPolicy(
  spec: Spec,
  adapter: LanguageAdapter,
  cwd: string,
  files: readonly string[],
  preparsed?: Map<string, ParsedPackageManifest>,
): Promise<{ ok: boolean; output: string }> {
  const policy = spec.dependencies;
  if (policy === 'allow-all') {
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
  const denied = typeof policy === 'object' && 'deny' in policy
    ? new Set(policy.deny.map(normalizeDep))
    : undefined;
  const allowed = typeof policy === 'object' && 'allow' in policy
    ? new Set(policy.allow.map(normalizeDep))
    : undefined;
  const packageNamesByDir = new Map<string, Set<string>>();
  for (const [file, manifest] of parsed) {
    if (!manifest.name) continue;
    const dir = dirname(file);
    let names = packageNamesByDir.get(dir);
    if (!names) {
      names = new Set<string>();
      packageNamesByDir.set(dir, names);
    }
    names.add(normalizeDep(manifest.name));
  }
  const isVerifiedLocalPath = (manifestFile: string, dep: DependencyEntry): boolean => {
    if (!dep.local) return false;
    const targetDir = normalizeLocalDir(manifestFile, dep.local);
    if (!targetDir) return false;
    return packageNamesByDir.get(targetDir)?.has(normalizeDep(dep.name)) ?? false;
  };
  const workspaceLocalDepsByDir = new Map<string, Set<string>>();
  const workspaceMembersByDir = new Map<string, WorkspaceMemberScope>();
  for (const [manifestFile, manifest] of parsed) {
    const wsDir = dirname(manifestFile);
    if (manifest.workspaceDependencies) {
      const verified = new Set<string>();
      for (const dep of manifest.workspaceDependencies) {
        if (isVerifiedLocalPath(manifestFile, dep)) {
          verified.add(normalizeDep(dep.alias ?? dep.name));
        }
      }
      workspaceLocalDepsByDir.set(wsDir, verified);
    }
    if (manifest.workspaceMembers?.length) {
      const names = new Set<string>();
      const memberDirs = new Set<string>();
      for (const [memberDir, memberNames] of packageNamesByDir) {
        const relDir = wsDir === '.'
          ? memberDir
          : memberDir === wsDir
            ? '.'
            : memberDir.startsWith(`${wsDir}/`)
              ? memberDir.slice(wsDir.length + 1)
              : undefined;
        if (!relDir || !matchesWorkspaceMember(relDir, manifest.workspaceMembers)) continue;
        memberDirs.add(memberDir);
        for (const name of memberNames) names.add(name);
      }
      workspaceMembersByDir.set(wsDir, { names, memberDirs });
    }
  }
  const violations: string[] = [];
  const checkEntry = (manifestFile: string, dep: DependencyEntry, allowWorkspaceInheritance: boolean): void => {
    const key = normalizeDep(dep.name);
    const workspaceLocalDeps = allowWorkspaceInheritance && dep.workspace
      ? findEnclosingWorkspaceLocalDeps(manifestFile, workspaceLocalDepsByDir)
      : undefined;
    const workspaceMemberNames = allowWorkspaceInheritance && dep.workspace
      ? findEnclosingWorkspaceMembers(manifestFile, workspaceMembersByDir)
      : undefined;
    const isLocal = isVerifiedLocalPath(manifestFile, dep)
      || Boolean(workspaceLocalDeps?.has(normalizeDep(dep.alias ?? dep.name)))
      || Boolean(workspaceMemberNames?.has(key));
    if (isLocal) return;
    if (denied) {
      if (denied.has(key)) {
        violations.push(`${manifestFile}: prohibited dependency ${dep.name}`);
      }
    } else if (policy === 'none' || (allowed && !allowed.has(key))) {
      violations.push(`${manifestFile}: external dependency not allowed: ${dep.name}`);
    }
  };
  for (const [manifestFile, manifest] of parsed) {
    for (const dep of manifest.workspaceDependencies ?? []) {
      checkEntry(manifestFile, dep, false);
    }
    for (const dep of manifest.dependencies) {
      checkEntry(manifestFile, dep, true);
    }
  }
  if (violations.length) {
    return { ok: false, output: violations.join('\n') };
  }
  return { ok: true, output: `Checked ${parsed.size} manifests` };
}
