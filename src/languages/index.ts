import { basename, matchesGlob, relative } from 'node:path/posix';
import type { Spec } from '../configuration.ts';
import { path } from '../contracts.ts';
import { builtins } from './packs.ts';
import { reporters, type Pack, type SourceRule } from './model.ts';
import { manifestPath } from './manifests.ts';

export { builtins };
export type { Pack };
export { cacheEnvironment, seedCache } from './cache.ts';

function extension(value: string) {
  if (!/^\.?[\w+-]+(?:\.[\w+-]+)*$/.test(value)) throw new Error(`Invalid source extension: ${value}`);
  return value.startsWith('.') ? value : `.${value}`;
}

export function language(spec: Pick<Spec, 'languages'>, id: string): Pack {
  const byName = new Map<string, Pack>();
  const packs = new Map(builtins.map(item => [item.id, item]));
  const configured = new Set<string>();
  for (const [name, custom] of Object.entries(spec.languages)) {
    const key = name.toLowerCase();
    if (configured.has(key)) throw new Error(`Duplicate language override: ${name}`);
    configured.add(key);
    const base = packs.get(key);
    if (!base && !custom.sourceExtension) throw new Error(`Missing languages.${name}.sourceExtension`);
    const primary = custom.sourceExtension ? [extension(custom.sourceExtension)] : base!.extensions;
    const pack: Pack = {
      ...base, id: key, aliases: [...(base?.aliases ?? []), ...custom.aliases],
      extensions: [...new Set([...primary, ...custom.sourceExtensions.map(extension)])],
      commands: { ...base?.commands, ...custom.defaultCommands },
      manifest: custom.manifest ?? base?.manifest,
      scaffoldFiles: { ...base?.scaffoldFiles, ...custom.scaffoldFiles },
      cacheEnv: { ...base?.cacheEnv, ...custom.cacheEnv },
      gitignore: custom.gitignore ?? base?.gitignore ?? [],
      testPatterns: custom.testPatterns ?? base?.testPatterns ?? [],
      testFilename: custom.testPatterns ? undefined : base?.testFilename,
      unitRootBarrels: custom.unitRootBarrels ?? base?.unitRootBarrels ?? [],
      moduleEntryNames: custom.moduleEntryNames ?? base?.moduleEntryNames ?? [],
      lockfiles: custom.lockfiles ?? base?.lockfiles ?? [],
      cacheSeed: custom.cacheSeed ?? base?.cacheSeed ?? [],
    };
    for (const file of [...Object.keys(pack.scaffoldFiles), ...pack.lockfiles, ...pack.cacheSeed,
      ...pack.unitRootBarrels, ...pack.moduleEntryNames, ...Object.values(pack.cacheEnv)]) path.parse(file);
    for (const variable of Object.keys(pack.cacheEnv)) {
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

export function sourcePacks(spec: Spec): Pack[] {
  const selected = [spec.source.language, ...spec.source.languages].map(id => language(spec, id));
  return [...new Map(selected.map(item => [item.id, item])).values()];
}

export function isTestPath(spec: Spec, file: string): boolean {
  const pack = language(spec, spec.target.language);
  return Boolean(pack.testFilename?.test(basename(file))) || pack.testPatterns.some(pattern => matchesGlob(file, pattern));
}

export function isSharedPath(pack: Pack, root: string, file: string): boolean {
  const local = relative(root, file);
  if (local === '..' || local.startsWith('../')) return false;
  return manifestPath(pack, file) || pack.lockfiles.includes(basename(file)) || pack.lockfiles.includes(local)
    || pack.unitRootBarrels.includes(local) || pack.moduleEntryNames.includes(basename(file));
}

export function isBuildArtifact(pack: Pack, file: string): boolean {
  const parts = file.split('/');
  return pack.gitignore.some(pattern => {
    const directory = pattern.endsWith('/');
    const glob = pattern.replace(/\/$/, '');
    // A globstar skips dot-directories, but an excluded directory anywhere in the path owns every descendant.
    if (!glob.includes('/')) return directory
      ? parts.some(part => matchesGlob(part, glob))
      : matchesGlob(basename(file), glob);
    const rooted = glob.startsWith('/');
    const match = (value: string) => rooted
      ? matchesGlob(value, glob.slice(1))
      : matchesGlob(value, `**/${glob}`);
    return directory ? parts.some((_, i) => match(parts.slice(0, i + 1).join('/'))) : match(file);
  });
}

export function capabilities(pack: Pack) {
  return {
    id: pack.id, scip: pack.scip ?? null, scaffold: Object.keys(pack.scaffoldFiles).length > 0,
    commands: Boolean(pack.commands.build && pack.commands.test), manifest: pack.manifest ?? null,
    wiring: true, lockfiles: pack.lockfiles, reporter: pack.commands.testRunner ?? null,
    sourceChecks: pack.sourceChecks?.rules ?? [], cache: Object.keys(pack.cacheEnv),
  };
}

export function requiredSourceRules(spec: Pick<Spec, 'policy'>): SourceRule[] {
  const rules: SourceRule[] = ['stub'];
  if (spec.policy.ffi !== 'allow') rules.push('ffi');
  if (spec.policy.strictDeadCodeLint) rules.push('lint-suppression');
  return rules;
}

export function checkCapabilities(spec: Spec): void {
  const sources = sourcePacks(spec);
  for (const pack of sources) {
    if (!pack.scip) throw new Error(`Missing SCIP source support for ${pack.id}`);
  }
  for (const language of Object.keys(spec.source.indexers)) {
    if (!sources.some(pack => pack.id === language)) throw new Error(`Unknown SCIP indexer language: ${language}`);
  }
  const pack = language(spec, spec.target.language);
  const commands = { ...pack.commands, ...spec.target.commands };
  const support = capabilities(pack);
  if (!support.scaffold) throw new Error(`Missing target scaffold for ${pack.id}: configure scaffoldFiles`);
  for (const command of ['build', 'test', 'testRunner'] as const) {
    if (!commands[command]?.trim()) throw new Error(`Missing ${pack.id} target.commands.${command}`);
  }
  for (const runner of [commands.testRunner, commands.unitTestRunner]) {
    if (runner && !reporters.includes(runner)) throw new Error(`Unsupported test runner: ${runner}`);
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
    && support.manifest !== 'cargo' && support.manifest !== 'npm') {
    throw new Error(`Missing ${pack.id} target.commands.dependencyGraph for resolved dependencies`);
  }
}
