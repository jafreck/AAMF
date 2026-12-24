import { basename, matchesGlob, relative } from 'node:path/posix';
import type { Spec } from '../configuration.ts';
import { path } from '../contracts.ts';
import { cacheEnvironment, seedCache } from './cache.ts';
import type {
  IndexingAdapter,
  LanguagePack,
  ManifestAdapter,
  ModuleRequest,
  Pack,
  PackCapabilities,
  SourceCheckFinding,
  SourceCheckProfile,
  SourceCheckReport,
  SourceCheckResult,
  SourceChecks,
  SourceRule,
  TestReportCounts,
  TestReporter,
  ToolJob,
} from './contract.ts';
import { localDependency, manifestPath, manifests, MissingLockfileError, policy, type Manifest } from './dependencies.ts';
import { builtins, manifestIds, manifestRegistry, reporterIds, reporterRegistry } from './packs/index.ts';
import { runTestsWithReporter } from './reporters.ts';
import { collectToolchain, type ToolchainPin } from './toolchain.ts';

export {
  builtins,
  cacheEnvironment,
  collectToolchain,
  localDependency,
  manifestIds,
  manifestPath,
  manifestRegistry,
  manifests,
  MissingLockfileError,
  policy,
  reporterIds,
  reporterRegistry,
  runTestsWithReporter,
  seedCache,
};
export type {
  IndexingAdapter,
  LanguagePack,
  Manifest,
  ManifestAdapter,
  ModuleRequest,
  Pack,
  PackCapabilities,
  SourceCheckFinding,
  SourceCheckProfile,
  SourceCheckReport,
  SourceCheckResult,
  SourceChecks,
  SourceRule,
  TestReportCounts,
  TestReporter,
  ToolchainPin,
  ToolJob,
};

function normalizeExtension(value: string) {
  if (!/^\.?[\w+-]+(?:\.[\w+-]+)*$/.test(value)) throw new Error(`Invalid source extension: ${value}`);
  return value.startsWith('.') ? value : `.${value}`;
}

export function resolveReporter(id: string | undefined): TestReporter | undefined {
  return id ? reporterRegistry.get(id) : undefined;
}

export function language(spec: Pick<Spec, 'languages'>, id: string): LanguagePack {
  const byName = new Map<string, LanguagePack>();
  const packs = new Map<string, LanguagePack>(builtins.map(item => [item.id, item]));
  const configured = new Set<string>();
  for (const [name, custom] of Object.entries(spec.languages)) {
    const key = name.toLowerCase();
    if (configured.has(key)) throw new Error(`Duplicate language override: ${name}`);
    configured.add(key);
    const base = packs.get(key);
    if (!base && !custom.sourceExtension) throw new Error(`Missing languages.${name}.sourceExtension`);
    const primary = custom.sourceExtension ? [normalizeExtension(custom.sourceExtension)] : base!.extensions;
    const manifest = custom.manifest ? manifestRegistry.get(custom.manifest) : base?.manifest;
    if (custom.manifest && !manifest) throw new Error(`Unsupported manifest parser: ${custom.manifest}`);
    const cacheEnv = { ...base?.environment.cacheEnv, ...custom.cacheEnv };
    const cacheSeed = custom.cacheSeed ?? base?.environment.cacheSeed ?? [];
    const pack: LanguagePack = {
      id: key,
      aliases: [...(base?.aliases ?? []), ...custom.aliases],
      extensions: [...new Set([...primary, ...custom.sourceExtensions.map(normalizeExtension)])],
      commands: { ...base?.commands, ...custom.defaultCommands },
      manifest,
      scaffoldFiles: { ...base?.scaffoldFiles, ...custom.scaffoldFiles },
      scaffolder: base?.scaffolder,
      gitignore: custom.gitignore ?? base?.gitignore ?? [],
      testPatterns: custom.testPatterns ?? base?.testPatterns ?? [],
      testFilename: custom.testPatterns ? undefined : base?.testFilename,
      unitRootBarrels: custom.unitRootBarrels ?? base?.unitRootBarrels ?? [],
      moduleEntryNames: custom.moduleEntryNames ?? base?.moduleEntryNames ?? [],
      lockfiles: custom.lockfiles ?? base?.lockfiles ?? [],
      environment: {
        cacheEnv,
        cacheSeed,
        offlineEnv: base?.environment.offlineEnv ?? {},
        localBinDirs: base?.environment.localBinDirs ?? [],
        scopeGuardFiles: base?.environment.scopeGuardFiles ?? {},
        unitEnv: base?.environment.unitEnv,
        lockCommand: base?.environment.lockCommand,
        toolReadableRoots: base?.environment.toolReadableRoots,
      },
      toolchain: base?.toolchain,
      indexing: base?.indexing ?? {},
      sourceChecks: base?.sourceChecks,
      testReporters: base?.testReporters,
    };
    for (const file of [
      ...Object.keys(pack.scaffoldFiles),
      ...pack.lockfiles,
      ...pack.environment.cacheSeed,
      ...pack.unitRootBarrels,
      ...pack.moduleEntryNames,
      ...Object.values(pack.environment.cacheEnv),
    ]) path.parse(file);
    for (const variable of Object.keys(pack.environment.cacheEnv)) {
      if (!/^(?:[a-z_][a-z_0-9]*)?(?:CACHE|CACHE_DIR|_HOME|_TARGET_DIR|_PACKAGES)$/i.test(variable)
        || /^(?:HOME|LD_|DYLD_|AAMF_)/i.test(variable)) throw new Error(`Invalid cache variable: ${variable}`);
    }
    packs.set(key, pack);
  }
  for (const item of packs.values()) {
    for (const name of [item.id, ...item.aliases]) {
      const key = name.toLowerCase();
      if (byName.has(key) && byName.get(key) !== item) throw new Error(`Ambiguous language alias: ${name}`);
      byName.set(key, item);
    }
  }
  const selected = byName.get(id.toLowerCase());
  if (!selected) throw new Error(`Unknown language: ${id}; configure languages.${id} and check SCIP support`);
  return selected;
}

export function sourcePacks(spec: Spec): LanguagePack[] {
  const selected = [spec.source.language, ...spec.source.languages].map(id => language(spec, id));
  return [...new Map(selected.map(item => [item.id, item])).values()];
}

export function isTestPath(spec: Spec, file: string): boolean {
  const pack = language(spec, spec.target.language);
  return Boolean(pack.testFilename?.test(basename(file))) || pack.testPatterns.some(pattern => matchesGlob(file, pattern));
}

export function isSharedPath(pack: LanguagePack, root: string, file: string): boolean {
  const local = relative(root, file);
  if (local === '..' || local.startsWith('../')) return false;
  return manifestPath(pack, file) || pack.lockfiles.includes(basename(file)) || pack.lockfiles.includes(local)
    || pack.unitRootBarrels.includes(local) || pack.moduleEntryNames.includes(basename(file));
}

export function isBuildArtifact(pack: LanguagePack, file: string): boolean {
  const parts = file.split('/');
  return pack.gitignore.some(pattern => {
    const directory = pattern.endsWith('/');
    const glob = pattern.replace(/\/$/, '');
    if (!glob.includes('/')) {
      return directory ? parts.some(part => matchesGlob(part, glob)) : matchesGlob(basename(file), glob);
    }
    const rooted = glob.startsWith('/');
    const match = (value: string) => rooted ? matchesGlob(value, glob.slice(1)) : matchesGlob(value, `**/${glob}`);
    return directory ? parts.some((_, i) => match(parts.slice(0, i + 1).join('/'))) : match(file);
  });
}

export function capabilities(pack: LanguagePack): PackCapabilities {
  return {
    id: pack.id,
    scip: pack.indexing.scip ?? null,
    scaffold: Object.keys(pack.scaffoldFiles).length > 0,
    commands: {
      build: Boolean(pack.commands.build?.trim()),
      lint: Boolean(pack.commands.lint?.trim()),
      test: Boolean(pack.commands.test?.trim()),
      format: Boolean(pack.commands.format?.trim()),
    },
    manifest: pack.manifest?.id ?? null,
    lockfiles: pack.lockfiles,
    reporter: pack.commands.testRunner ?? null,
    sourceChecks: pack.sourceChecks?.rules ?? [],
    cache: Object.keys(pack.environment.cacheEnv),
  };
}

export function requiredSourceRules(spec: Pick<Spec, 'policy'>): SourceRule[] {
  const rules: SourceRule[] = [];
  if (spec.policy.ffi !== 'allow') rules.push('ffi');
  if (spec.policy.strictDeadCodeLint) rules.push('lint-suppression');
  return rules;
}

export function activeSourceRules(spec: Pick<Spec, 'policy'>, pack: LanguagePack): SourceRule[] {
  const required = requiredSourceRules(spec);
  if (pack.sourceChecks?.rules.includes('stub') && !required.includes('stub')) {
    return ['stub', ...required];
  }
  return required;
}

export function packDigestInputs(pack: LanguagePack, spec: Spec) {
  return {
    id: pack.id,
    extensions: [...pack.extensions],
    manifest: pack.manifest?.id,
    scaffoldFiles: pack.scaffoldFiles,
    testPatterns: pack.testPatterns,
    unitRootBarrels: pack.unitRootBarrels,
    moduleEntryNames: pack.moduleEntryNames,
    gitignore: pack.gitignore,
    lockfiles: pack.lockfiles,
    cacheEnv: pack.environment.cacheEnv,
    cacheSeed: pack.environment.cacheSeed,
    offlineEnv: pack.environment.offlineEnv,
    localBinDirs: pack.environment.localBinDirs,
    scopeGuardFiles: pack.environment.scopeGuardFiles,
    environment: pack.environment.unitEnv?.(spec),
  };
}

export function checkCapabilities(spec: Spec): void {
  const sources = sourcePacks(spec);
  for (const pack of sources) {
    if (!pack.indexing.scip) throw new Error(`Missing SCIP source support for ${pack.id}`);
  }
  for (const name of Object.keys(spec.source.indexers)) {
    if (!sources.some(pack => pack.id === name)) throw new Error(`Unknown SCIP indexer language: ${name}`);
  }
  const pack = language(spec, spec.target.language);
  const commands = { ...pack.commands, ...spec.target.commands };
  const support = capabilities(pack);
  if (!support.scaffold) throw new Error(`Missing target scaffold for ${pack.id}: configure scaffoldFiles`);
  for (const command of ['build', 'test', 'testRunner'] as const) {
    if (!commands[command]?.trim()) throw new Error(`Missing ${pack.id} target.commands.${command}`);
  }
  for (const runner of [commands.testRunner, commands.unitTestRunner]) {
    if (runner && !reporterRegistry.has(runner)) throw new Error(`Unsupported test runner: ${runner}`);
  }
  if (spec.policy.apiCompatibility === 'contract-defined' && !commands.unitBoundaryCheck?.trim()) {
    throw new Error('Contract-defined compatibility requires target.commands.unitBoundaryCheck');
  }
  const supported = new Set(pack.sourceChecks?.rules ?? []);
  const missing = requiredSourceRules(spec).filter(rule => !supported.has(rule) &&
    !spec.policy.waivers.some(waiver => waiver.scope === `source-checks-unavailable:${rule}`));
  if (missing.length) throw new Error(`Missing ${pack.id} source-checks support for ${missing.join(', ')}`);
  if (commands.dependencyGraph && !support.manifest) throw new Error(`Missing manifest parser for ${pack.id} dependency graph`);
  if ((!spec.policy.allowExternalDependencies || spec.policy.prohibitedDependencies.length)
    && !commands.dependencyGraph && !spec.policy.waivers.some(w => w.scope === 'resolved-dependencies')
    && !pack.manifest?.resolveLocked) {
    throw new Error(`Missing ${pack.id} target.commands.dependencyGraph for resolved dependencies`);
  }
}

export function isMetadataFile(packs: readonly LanguagePack[], fileName: string): boolean {
  if (fileName === '.lore.config') return true;
  return packs.some(pack =>
    pack.indexing.metadataFiles?.includes(fileName) || pack.indexing.matchesMetadata?.(fileName) === true,
  );
}

export async function fingerprintModules(
  pins: readonly { packId: string; request: ModuleRequest }[],
  signal?: AbortSignal,
): Promise<string[]> {
  const results: string[] = [];
  const byPack = new Map(builtins.map(pack => [pack.id, pack]));
  for (const { packId, request } of pins) {
    const adapter = byPack.get(packId)?.toolchain?.fingerprintModules;
    if (!adapter) throw new Error(`Missing module fingerprinting support for ${packId}`);
    results.push(...await adapter([request], signal));
  }
  return results;
}
