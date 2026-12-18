/**
 * Declarative built-in Language Pack metadata registry.
 *
 * Pure data and lookup helpers with zero imports from `src/core/` or `src/flow/`
 * so every subsystem (`target-change-set`, `target-indexer`, `task-projector`,
 * `scc-splitter`, `final-parity-inventory`, `gitignore-templates`, `prompt-catalog`)
 * can share one authoritative source of language conventions without circular
 * dependencies.
 *
 * @module languages/metadata
 */

import { posix } from 'node:path';
import type {
  LanguageBuildMarker,
  LanguageDefaultCommands,
  LanguageManifestFormat,
  LanguagePack,
  LanguagePackDefinition,
  LanguagePackMetadata,
  LanguagePackOverride,
  LanguagePackOverrides,
  LanguagePromptHints,
} from './types.js';
import { SYSTEMS_LANGUAGE_PACKS } from './packs/systems.js';
import { MANAGED_LANGUAGE_PACKS } from './packs/managed.js';
import { SCRIPTING_LANGUAGE_PACKS } from './packs/scripting.js';
import { scaffoldGeneric } from './scaffolders.js';
import { mergeGenericBarrelWiring, resolveGenericModuleCandidates } from './wiring/generic-barrel.js';

/** Shared OS / editor / environment `.gitignore` block appended to every template. */
export const COMMON_GITIGNORE = `
# ── OS-level temp / metadata files ──────────────────────────────────
.DS_Store
._*
Thumbs.db
ehthumbs.db
Desktop.ini
$RECYCLE.BIN/
*.lnk

# Spotlight (macOS)
.Spotlight-V100
.Trashes
.fseventsd

# ── Editor / IDE artifacts ──────────────────────────────────────────
.vscode/
.idea/
*.swp
*.swo
*~
*.bak
*.orig
*.rej
#*#
.#*
*.sublime-workspace
*.sublime-project
*.code-workspace
.settings/
.project
.classpath
*.iml
nbproject/

# ── Environment / secrets ──────────────────────────────────────────
.env
.env.*
!.env.example
`;

/** Language-agnostic VCS/runtime directories always excluded from workspace tree snapshots. */
export const BASE_EXCLUDED_DIRS: readonly string[] = [
  '.git',
  '.aamf',
];

/** Language-agnostic build-system manifests (Bazel, Nix, Make, CMake, Meson) tracked as root manifests. */
export const GENERIC_MANIFEST_NAMES: readonly string[] = [
  'CMakeLists.txt',
  'Makefile',
  'GNUmakefile',
  'meson.build',
  'BUILD.bazel',
  'WORKSPACE',
  'WORKSPACE.bazel',
  'MODULE.bazel',
  'flake.nix',
];

/** Built-in declarative language pack definitions. */
export const BUILT_IN_LANGUAGE_METADATA: readonly LanguagePackDefinition[] = [
  ...SYSTEMS_LANGUAGE_PACKS,
  ...MANAGED_LANGUAGE_PACKS,
  ...SCRIPTING_LANGUAGE_PACKS,
];

const builtInManifestFormats = [...new Set(BUILT_IN_LANGUAGE_METADATA.flatMap((pack) => pack.manifestFormats ?? []))];

export function resolveManifestFormat(
  path: string, pack?: Pick<LanguagePackMetadata, 'manifestFormats'>,
): LanguageManifestFormat | undefined {
  const base = posix.basename(path.replaceAll('\\', '/')).toLowerCase();
  const matches = (format: LanguageManifestFormat) => format.name.toLowerCase() === base;
  return pack?.manifestFormats?.find(matches) ?? builtInManifestFormats.find(matches);
}

export function generatedLockfileNames(pack?: Pick<LanguagePackMetadata, 'manifestFormats'>): readonly string[] {
  return [...new Set([...builtInManifestFormats, ...(pack?.manifestFormats ?? [])].flatMap((format) => format.generatedLockfiles ?? []))];
}

const BUILT_IN_BY_KEY = new Map<string, LanguagePackDefinition>();
for (const pack of BUILT_IN_LANGUAGE_METADATA) {
  BUILT_IN_BY_KEY.set(pack.id, pack);
  for (const alias of pack.aliases) {
    BUILT_IN_BY_KEY.set(alias.toLowerCase(), pack);
  }
}

/** Return the list of canonical built-in language IDs. */
export function listBuiltInLanguageIds(): readonly string[] {
  return BUILT_IN_LANGUAGE_METADATA.map(p => p.id);
}

function findCustomOverride(
  language: string,
  builtIn: LanguagePackMetadata | undefined,
  customPacks?: LanguagePackOverrides,
): { key: string; override: LanguagePackOverride } | undefined {
  if (!customPacks) return undefined;
  const rawKey = language.toLowerCase().trim();
  const candidates = new Set<string>([rawKey]);
  if (builtIn) {
    candidates.add(builtIn.id);
    for (const alias of builtIn.aliases) candidates.add(alias.toLowerCase());
  }

  for (const [key, override] of Object.entries(customPacks)) {
    const normalizedKey = key.toLowerCase().trim();
    if (candidates.has(normalizedKey)) {
      return { key: normalizedKey, override };
    }
    if (override.aliases?.some(alias => candidates.has(alias.toLowerCase().trim()))) {
      return { key: normalizedKey, override };
    }
  }
  return undefined;
}

function mergePromptHints(
  base: LanguagePromptHints | undefined,
  override: LanguagePromptHints | undefined,
): LanguagePromptHints | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}

function mergeDefaultCommands(
  base: LanguageDefaultCommands | undefined,
  override: LanguageDefaultCommands | undefined,
): LanguageDefaultCommands | undefined {
  if (!base && !override) return undefined;
  return {
    ...(base ?? {}),
    ...(override ?? {}),
  };
}


function normalizeExtension(ext: string): string {
  const trimmed = ext.trim();
  if (!trimmed) return '.txt';
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

/**
 * Normalize a language name or alias to its canonical lowercase pack ID.
 */
export function normalizeLanguageId(
  language: string,
  customPacks?: LanguagePackOverrides,
): string {
  const key = language.toLowerCase().trim();
  const builtIn = BUILT_IN_BY_KEY.get(key);
  if (builtIn) return builtIn.id;
  const custom = findCustomOverride(language, undefined, customPacks);
  if (custom) return custom.key;
  return key;
}

/**
 * Resolve declarative metadata for a language, merging any config-provided
 * `languages.<id>` override on top of the built-in pack (or synthesizing a
 * sensible generic pack for brand-new languages).
 */
export function resolveLanguagePack(
  language: string,
  customPacks?: LanguagePackOverrides,
): LanguagePack {
  const trimmed = language.trim();
  const key = trimmed.toLowerCase();
  const builtIn = BUILT_IN_BY_KEY.get(key);
  const customMatch = findCustomOverride(language, builtIn, customPacks);
  const override = customMatch?.override;

  const base: LanguagePackDefinition = builtIn ?? {
    id: customMatch?.key ?? key,
    aliases: [],
    sourceExtension: `.${trimmed}`,
    usesSrcSubdir: false,
    estimatedLinesPerStub: 4,
    manifestNames: [],
    manifestExtensions: [],
    unitRootBarrels: [],
    excludedDirs: [],
    buildOutputMarkers: [],
    targetIndexExcludeGlobs: [],
  };

  const pack = override ? mergePackMetadata(base, override) : base;
  const { sourceExtension } = pack;
  return {
    ...pack,
    scaffold: pack.scaffold ?? scaffoldGeneric,
    mergeBarrelWiring: pack.mergeBarrelWiring ?? mergeGenericBarrelWiring,
    resolveModuleCandidates: pack.resolveModuleCandidates
      ?? ((module, prefixes) => resolveGenericModuleCandidates(sourceExtension, module, prefixes)),
    applyOfflineVerifyFlag: pack.applyOfflineVerifyFlag ?? ((command) => command),
  };
}

function mergePackMetadata(base: LanguagePackDefinition, override: LanguagePackOverride): LanguagePackDefinition {
  const mergeUnique = (a: readonly string[], b?: readonly string[]): readonly string[] => (
    b ? [...new Set([...a, ...b])] : a
  );

  return {
    ...base,
    id: base.id,
    aliases: mergeUnique(base.aliases, override.aliases),
    sourceExtension: override.sourceExtension !== undefined
      ? normalizeExtension(override.sourceExtension)
      : base.sourceExtension,
    sourceExtensions: mergeUnique(base.sourceExtensions ?? [], override.sourceExtensions?.map(normalizeExtension)),
    usesSrcSubdir: override.usesSrcSubdir ?? base.usesSrcSubdir,
    estimatedLinesPerStub: override.estimatedLinesPerStub ?? base.estimatedLinesPerStub,
    manifestNames: mergeUnique(base.manifestNames, override.manifestNames),
    manifestExtensions: mergeUnique(base.manifestExtensions, override.manifestExtensions),
    unitRootBarrels: mergeUnique(base.unitRootBarrels, override.unitRootBarrels),
    moduleEntryNames: mergeUnique(base.moduleEntryNames ?? [], override.moduleEntryNames),
    excludedDirs: mergeUnique(base.excludedDirs, override.excludedDirs),
    buildOutputMarkers: override.buildOutputMarkers
      ? [...base.buildOutputMarkers, ...override.buildOutputMarkers]
      : base.buildOutputMarkers,
    targetIndexExcludeGlobs: mergeUnique(base.targetIndexExcludeGlobs, override.targetIndexExcludeGlobs),
    requiresExplicitBarrelIntegration:
      override.requiresExplicitBarrelIntegration ?? base.requiresExplicitBarrelIntegration,
    dropLeafWiringModules:
      override.dropLeafWiringModules ?? base.dropLeafWiringModules,
    scipIndexers: override.scipIndexers ?? base.scipIndexers,
    gitignoreSection: override.gitignore ?? base.gitignoreSection,
    scaffoldCommand: override.scaffoldCommand ?? base.scaffoldCommand,
    promptHints: mergePromptHints(base.promptHints, override.promptHints),
    defaultCommands: mergeDefaultCommands(base.defaultCommands, override.defaultCommands),
    cacheSeed: override.cacheSeed ?? base.cacheSeed,
  };
}

/**
 * Render the `.gitignore` content for a target language, honoring any custom
 * `languages.<id>.gitignore` override and appending the shared OS/editor rules.
 */
export function renderGitignoreForLanguage(
  language: string,
  customPacks?: LanguagePackOverrides,
): string {
  const pack = resolveLanguagePack(language, customPacks);
  if (!pack.gitignoreSection) return COMMON_GITIGNORE;
  return `${pack.gitignoreSection}\n${COMMON_GITIGNORE}`;
}

// ─── Aggregate Cross-Pack Lookups ────────────────────────────────────────────

function collectAllPacks(customPacks?: LanguagePackOverrides): LanguagePackMetadata[] {
  const packs: LanguagePackMetadata[] = [...BUILT_IN_LANGUAGE_METADATA];
  if (customPacks) {
    for (const key of Object.keys(customPacks)) {
      packs.push(resolveLanguagePack(key, customPacks));
    }
  }
  return packs;
}

export type SourceFilePack = Partial<Pick<LanguagePackMetadata, 'sourceExtension' | 'sourceExtensions'>>;

export function isPackSourceFile(pack: SourceFilePack, path: string): boolean {
  const lower = path.toLowerCase();
  return [pack.sourceExtension, ...(pack.sourceExtensions ?? [])].some((ext) => ext && lower.endsWith(ext.toLowerCase()));
}

export function getSourceFilePacks(path: string): readonly LanguagePackMetadata[] {
  const lower = path.toLowerCase();
  return BUILT_IN_LANGUAGE_METADATA.filter((pack) => isPackSourceFile(pack, lower)
    || pack.sharedDefinitionSuffixes?.some((suffix) => lower.endsWith(suffix)));
}

export function isModuleEntryFile(path: string, pack?: Pick<LanguagePackMetadata, 'unitRootBarrels' | 'moduleEntryNames'>): boolean {
  const base = posix.basename(path);
  return (pack ? [pack] : BUILT_IN_LANGUAGE_METADATA).some((candidate) =>
    candidate.moduleEntryNames?.includes(base) || candidate.unitRootBarrels.some((entry) => posix.basename(entry) === base),
  );
}

export function isSharedDefinitionFile(path: string): boolean {
  const lower = path.toLowerCase();
  return BUILT_IN_LANGUAGE_METADATA.some((pack) =>
    pack.sharedDefinitionSuffixes?.some((suffix) => lower.endsWith(suffix)),
  );
}

export function getDefaultSourceExcludes(): string[] {
  return [...new Set(['.git', 'dist', 'build', ...BUILT_IN_LANGUAGE_METADATA.flatMap((pack) => pack.defaultSourceExcludes ?? [])])];
}

/** Exact filenames recognized as protected / root build manifests across all packs. */
export function getProtectedManifestNames(customPacks?: LanguagePackOverrides): Set<string> {
  const names = new Set<string>(GENERIC_MANIFEST_NAMES);
  for (const pack of collectAllPacks(customPacks)) {
    for (const name of pack.manifestNames) names.add(name);
  }
  return names;
}

/** File extensions recognized as protected / root build manifests across all packs. */
export function getProtectedManifestExtensions(customPacks?: LanguagePackOverrides): readonly string[] {
  const exts = new Set<string>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const ext of pack.manifestExtensions) exts.add(ext);
  }
  return [...exts];
}

/** Return true when `filename` matches any protected or root build manifest. */
export function isProtectedManifestFilename(
  filename: string,
  customPacks?: LanguagePackOverrides,
): boolean {
  const names = getProtectedManifestNames(customPacks);
  if (names.has(filename)) return true;
  return getProtectedManifestExtensions(customPacks).some(ext => filename.endsWith(ext));
}

/** Relative unit-root barrel paths across all built-in and custom packs. */
export function getUnitRootBarrelRelPaths(customPacks?: LanguagePackOverrides): Set<string> {
  const barrels = new Set<string>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const rel of pack.unitRootBarrels) barrels.add(rel);
  }
  return barrels;
}

/** Directory names always excluded from workspace tree snapshots across all packs. */
export function getTargetExcludedDirs(customPacks?: LanguagePackOverrides): Set<string> {
  const dirs = new Set<string>(BASE_EXCLUDED_DIRS);
  for (const pack of collectAllPacks(customPacks)) {
    for (const dir of pack.excludedDirs) dirs.add(dir);
  }
  return dirs;
}

/** Conditional build-output directory markers across all packs. */
export function getBuildOutputMarkers(customPacks?: LanguagePackOverrides): readonly LanguageBuildMarker[] {
  const byDir = new Map<string, Set<string>>();
  for (const pack of collectAllPacks(customPacks)) {
    for (const marker of pack.buildOutputMarkers) {
      let set = byDir.get(marker.dir);
      if (!set) {
        set = new Set<string>();
        byDir.set(marker.dir, set);
      }
      for (const file of marker.markerFiles) set.add(file);
    }
  }
  return [...byDir.entries()].map(([dir, files]) => ({ dir, markerFiles: [...files] }));
}

const DEFAULT_EXCLUDED_DIRS = getTargetExcludedDirs();
const DEFAULT_BUILD_OUTPUT_MARKERS = getBuildOutputMarkers();

/**
 * Return true when `entryName` is an excluded VCS, dependency, cache, or
 * conditional build-output directory based on built-in and custom Language Packs.
 */
export function isExcludedManagedDir(
  entryName: string,
  siblingNames: ReadonlySet<string>,
  customPacks?: LanguagePackOverrides,
): boolean {
  const excludedDirs = customPacks ? getTargetExcludedDirs(customPacks) : DEFAULT_EXCLUDED_DIRS;
  if (excludedDirs.has(entryName)) return true;
  const markers = customPacks ? getBuildOutputMarkers(customPacks) : DEFAULT_BUILD_OUTPUT_MARKERS;
  for (const marker of markers) {
    if (entryName === marker.dir && marker.markerFiles.some(file => siblingNames.has(file))) {
      return true;
    }
  }
  return false;
}

/** Default globs excluded from incremental target KB indexing. */
export function getTargetIndexExcludeGlobs(
  targetLanguage?: string,
  customPacks?: LanguagePackOverrides,
): readonly string[] {
  const globs = new Set<string>([
    'node_modules/**',
    'target/**',
    'dist/**',
    'build/**',
    '.git/**',
    '__pycache__/**',
    '.venv/**',
    'bin/**',
    'obj/**',
  ]);
  if (targetLanguage) {
    const pack = resolveLanguagePack(targetLanguage, customPacks);
    for (const glob of pack.targetIndexExcludeGlobs) globs.add(glob);
  } else if (customPacks) {
    for (const key of Object.keys(customPacks)) {
      const pack = resolveLanguagePack(key, customPacks);
      for (const glob of pack.targetIndexExcludeGlobs) globs.add(glob);
    }
  }
  return [...globs];
}
