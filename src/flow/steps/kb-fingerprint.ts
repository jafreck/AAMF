/**
 * KB Fingerprinting, executable/toolchain identity resolution, and cache validity helpers.
 */

import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, createReadStream, realpathSync, statSync } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import fg from 'fast-glob';
import type {
  IndexExecutionOptions,
  IndexValidationPolicy,
  ScipScope,
  WalkerConfig,
} from '@jafreck/lore';
import type { MigrationFlowContext } from '../context.js';
import { fileExists } from '../../util/fs.js';

const loadLore = () => import('@jafreck/lore');
export type LoreModule = Awaited<ReturnType<typeof loadLore>>;
const execFileAsync = promisify(execFile);

export const AAMF_INDEX_FINGERPRINT_KEY = 'aamf_index_fingerprint_v3';

let cachedLoreVersion: string | undefined;

async function getInstalledLoreVersion(): Promise<string> {
  if (cachedLoreVersion) return cachedLoreVersion;
  const loreEntryPath = fileURLToPath(import.meta.resolve('@jafreck/lore'));
  const packageJsonPath = resolve(dirname(loreEntryPath), '..', 'package.json');
  const pkg = JSON.parse(await readFile(packageJsonPath, 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error(`Unable to determine installed @jafreck/lore version from ${packageJsonPath}`);
  }
  cachedLoreVersion = pkg.version;
  return cachedLoreVersion;
}

const COMPILATION_DATABASE_PATHS = [
  'compile_commands.json',
  'build/compile_commands.json',
  'builddir/compile_commands.json',
  '.lore-compdb/compile_commands.json',
] as const;

const SCIP_CONFIGURATION_PATHS = [
  '.lore.config',
  'package.json',
  'tsconfig.json',
  'setup.py',
  'pyproject.toml',
  'requirements.txt',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Cargo.toml',
  'Makefile',
  'CMakeLists.txt',
  'meson.build',
  'configure',
  'configure.ac',
  'Gemfile',
  'go.mod',
  'composer.json',
  'pubspec.yaml',
] as const;

const INDEX_VALIDATION_POLICY = {
  profile: 'migration-grade' as const,
  thresholds: { minCallRefs: 1, maxSymbolLessFiles: 0 },
  requireStructuralIndex: true,
  requireValidSpans: true,
  requireIndexerSuccess: true,
  requireProvenance: true,
} satisfies IndexValidationPolicy;

function stableJson(value: unknown): string {
  const normalize = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(normalize);
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(
      Object.entries(input)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalize(nested)]),
    );
  };
  return JSON.stringify(normalize(value));
}

function isPathWithin(rootDir: string, candidate: string): boolean {
  const pathFromRoot = relative(rootDir, candidate);
  return pathFromRoot === '' || (
    !isAbsolute(pathFromRoot) &&
    pathFromRoot !== '..' &&
    !pathFromRoot.startsWith(`..${sep}`)
  );
}

export interface SourceRevision {
  repositoryRoot: string;
  sourcePath: string;
  headSha: string;
}

export async function resolveSourceRevision(rootDir: string): Promise<SourceRevision | null> {
  try {
    const [{ stdout: repositoryRootOutput }, { stdout: headOutput }] = await Promise.all([
      execFileAsync('git', ['-C', rootDir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }),
      execFileAsync('git', ['-C', rootDir, 'rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }),
    ]);
    const repositoryRoot = await realpath(repositoryRootOutput.trim());
    const canonicalRoot = await realpath(rootDir);
    if (!isPathWithin(repositoryRoot, canonicalRoot)) return null;
    const sourcePath = relative(repositoryRoot, canonicalRoot).replaceAll('\\', '/');
    const headSha = headOutput.trim();
    if (sourcePath) {
      const { stdout: objectType } = await execFileAsync(
        'git', ['-C', repositoryRoot, 'cat-file', '-t', `${headSha}:${sourcePath}`],
        { encoding: 'utf8' },
      );
      if (objectType.trim() !== 'tree') return null;
    }
    return {
      repositoryRoot,
      sourcePath,
      headSha,
    };
  } catch {
    return null;
  }
}

export interface KbFingerprintOptions {
  /** Ignore only generated identities covered by explicit build/install grants. */
  stabilityCheck?: boolean;
}

export interface KbInputFingerprints {
  current: string;
  stable: string;
}

/**
 * Compute both the full (`current`) and build/auto-install-tolerant (`stable`)
 * KB input fingerprints in a single pass over the source tree.
 */
export async function computeKbInputFingerprints(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
): Promise<KbInputFingerprints> {
  const lore = await loadLore();
  const canonicalRoot = await realpath(rootDir);
  const normalizedWalkerConfig = { ...walkerConfig, rootDir: canonicalRoot };
  const execution = fingerprintExecution(indexConfiguration);
  const ignoreGeneratedCompdb = execution.allowBuildExecution === true;
  const ignoreInstalledIndexers = execution.allowAutoInstall === true;
  const approvedExternalRoots = await Promise.all(
    (execution.allowedCwdRoots ?? []).map(async root => {
      const absoluteRoot = resolve(root);
      return await fileExists(absoluteRoot) ? realpath(absoluteRoot) : absoluteRoot;
    }),
  );
  const sourceRevision = await resolveSourceRevision(canonicalRoot);

  const currentHash = createHash('sha256');
  const stableHash = createHash('sha256');
  currentHash.update('aamf-lore-index-v3\0');
  stableHash.update('aamf-lore-index-v3\0');
  currentHash.update(stableJson({
    rootDir: canonicalRoot,
    sourceRevision,
    walkerConfig: normalizedWalkerConfig,
    indexConfiguration,
    stabilityCheck: false,
  }));
  stableHash.update(stableJson({
    rootDir: canonicalRoot,
    sourceRevision,
    walkerConfig: normalizedWalkerConfig,
    indexConfiguration,
    stabilityCheck: true,
  }));

  const sharedInputs = new Map<string, string>();
  const compdbInputs = new Map<string, string>();
  const addInput = async (
    target: Map<string, string>,
    candidate: string,
    opts: { rejectExternalTarget?: boolean; allowApprovedExternalTarget?: boolean } = {},
  ): Promise<void> => {
    if (!(await fileExists(candidate))) return;
    const canonicalPath = await realpath(candidate);
    const insideRoot = isPathWithin(canonicalRoot, canonicalPath);
    const insideApprovedRoot = opts.allowApprovedExternalTarget &&
      approvedExternalRoots.some(root => isPathWithin(root, canonicalPath));
    if (!insideRoot && !insideApprovedRoot) {
      if (opts.rejectExternalTarget) {
        throw new Error(
          `Compilation database must resolve inside the source root: ${candidate} -> ${canonicalPath}`,
        );
      }
      return;
    }
    const inputKey = insideRoot
      ? relative(canonicalRoot, canonicalPath).replaceAll('\\', '/')
      : `@external/${canonicalPath.replaceAll('\\', '/')}`;
    target.set(inputKey, canonicalPath);
  };

  const discoveredFiles = await lore.walkFiles(normalizedWalkerConfig);
  for (const file of discoveredFiles) await addInput(sharedInputs, file.path);

  const compilationDatabase = lore.discoverCompilationDatabase(canonicalRoot, undefined, {
    approvedExternalRoots,
  });
  const toolchains = compilationDatabase.database
    ? await collectToolchainIdentities(compilationDatabase.database.entries)
    : [];
  const indexers = await collectIndexerIdentities(lore, canonicalRoot, indexConfiguration);
  const fullCompilationDatabaseMeta = compilationDatabase.database ? {
    path: isPathWithin(canonicalRoot, compilationDatabase.database.path)
      ? relative(canonicalRoot, compilationDatabase.database.path)
      : compilationDatabase.database.path,
    sha256: compilationDatabase.database.sha256,
    validation: compilationDatabase.database.validation,
    entries: compilationDatabase.database.entries.map(entry => ({
      filePath: entry.filePath,
      workingDirectory: entry.workingDirectory,
      arguments: entry.arguments,
      includePaths: entry.includePaths,
      language: entry.language,
      responseFiles: entry.responseFiles,
    })),
  } : null;

  currentHash.update(stableJson({
    compilationDatabase: fullCompilationDatabaseMeta,
    candidates: compilationDatabase.candidates,
    toolchains,
    indexers,
  }));
  stableHash.update(stableJson({
    compilationDatabase: ignoreGeneratedCompdb ? null : fullCompilationDatabaseMeta,
    candidates: ignoreGeneratedCompdb ? [] : compilationDatabase.candidates,
    toolchains: ignoreGeneratedCompdb ? [] : toolchains,
    indexers: ignoreInstalledIndexers ? [] : indexers,
  }));

  if (compilationDatabase.database) {
    await addInput(compdbInputs, compilationDatabase.database.path, {
      rejectExternalTarget: true,
      allowApprovedExternalTarget: true,
    });
  }
  for (const relativePath of SCIP_CONFIGURATION_PATHS) {
    await addInput(sharedInputs, resolve(canonicalRoot, relativePath), { rejectExternalTarget: true });
  }
  for (const relativePath of COMPILATION_DATABASE_PATHS) {
    await addInput(compdbInputs, resolve(canonicalRoot, relativePath), {
      rejectExternalTarget: true,
      allowApprovedExternalTarget: true,
    });
  }

  const scipSettings = lore.loadScipSettingsFromLoreConfig(canonicalRoot);
  if (scipSettings.indexDir) {
    const requestedIndexDir = resolve(canonicalRoot, scipSettings.indexDir);
    if (await fileExists(requestedIndexDir)) {
      const canonicalIndexDir = await realpath(requestedIndexDir);
      const indexDirAllowed = isPathWithin(canonicalRoot, canonicalIndexDir) ||
        approvedExternalRoots.some(root => isPathWithin(root, canonicalIndexDir));
      if (!indexDirAllowed) {
        throw new Error(
          `Precomputed SCIP directory must resolve inside an approved root: ` +
          `${requestedIndexDir} -> ${canonicalIndexDir}`,
        );
      }
      const precomputedIndexes = await fg('*.scip', {
        cwd: canonicalIndexDir,
        absolute: true,
        onlyFiles: true,
        followSymbolicLinks: true,
      });
      for (const indexPath of precomputedIndexes) {
        await addInput(sharedInputs, indexPath, {
          rejectExternalTarget: true,
          allowApprovedExternalTarget: true,
        });
      }
    }
  }

  const allKeys = new Set<string>([...sharedInputs.keys(), ...compdbInputs.keys()]);
  for (const relativePath of [...allKeys].sort((a, b) => a.localeCompare(b))) {
    const inShared = sharedInputs.has(relativePath);
    const inCompdb = compdbInputs.has(relativePath);
    const absolutePath = sharedInputs.get(relativePath) ?? compdbInputs.get(relativePath)!;
    const contents = await readFile(absolutePath);
    const header = `\0${relativePath.length}:${relativePath}:${contents.byteLength}:`;
    if (inShared || inCompdb) {
      currentHash.update(header);
      currentHash.update(contents);
    }
    if (inShared || (!ignoreGeneratedCompdb && inCompdb)) {
      stableHash.update(header);
      stableHash.update(contents);
    }
  }

  return {
    current: currentHash.digest('hex'),
    stable: stableHash.digest('hex'),
  };
}

export async function computeKbInputFingerprint(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
  options: KbFingerprintOptions = {},
): Promise<string> {
  const fingerprints = await computeKbInputFingerprints(rootDir, walkerConfig, indexConfiguration);
  return options.stabilityCheck === true ? fingerprints.stable : fingerprints.current;
}

interface ToolchainIdentity {
  command: string;
  resolvedPath: string | null;
  size: number | null;
  mtimeMs: number | null;
  sha256: string | null;
}

interface IndexerIdentity extends ToolchainIdentity {
  language: string;
  args: string[];
  cwd: string;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fingerprintScope(indexConfiguration: unknown): ScipScope | undefined {
  if (!isRecord(indexConfiguration) || !isRecord(indexConfiguration.scipScope)) return undefined;
  const scope = indexConfiguration.scipScope;
  if (!Array.isArray(scope.languages) ||
      !scope.languages.every(language => typeof language === 'string')) return undefined;
  const includeGlobs = Array.isArray(scope.includeGlobs) &&
    scope.includeGlobs.every(glob => typeof glob === 'string')
    ? scope.includeGlobs as string[] : undefined;
  const excludeGlobs = Array.isArray(scope.excludeGlobs) &&
    scope.excludeGlobs.every(glob => typeof glob === 'string')
    ? scope.excludeGlobs as string[] : undefined;
  return {
    languages: scope.languages as string[],
    ...(includeGlobs ? { includeGlobs } : {}),
    ...(excludeGlobs ? { excludeGlobs } : {}),
  };
}

function fingerprintExecution(indexConfiguration: unknown): IndexExecutionOptions {
  if (!isRecord(indexConfiguration) || !isRecord(indexConfiguration.execution)) return {};
  const execution = indexConfiguration.execution;
  const boolean = (key: string): boolean | undefined =>
    typeof execution[key] === 'boolean' ? execution[key] : undefined;
  const allowedCwdRoots = Array.isArray(execution.allowedCwdRoots) &&
    execution.allowedCwdRoots.every(root => typeof root === 'string')
    ? execution.allowedCwdRoots as string[] : undefined;
  return {
    allowSubprocessExecution: boolean('allowSubprocessExecution'),
    allowBuildExecution: boolean('allowBuildExecution'),
    allowCustomIndexerCommands: boolean('allowCustomIndexerCommands'),
    allowCustomLspCommands: boolean('allowCustomLspCommands'),
    allowAutoInstall: boolean('allowAutoInstall'),
    ...(allowedCwdRoots ? { allowedCwdRoots } : {}),
  };
}

async function collectIndexerIdentities(
  lore: LoreModule,
  rootDir: string,
  indexConfiguration: unknown,
): Promise<IndexerIdentity[]> {
  const scope = fingerprintScope(indexConfiguration);
  if (!scope) return [];
  const settings = lore.resolveEffectiveScipSettings(
    lore.loadScipSettingsFromLoreConfig(rootDir),
    { enabled: true },
    fingerprintExecution(indexConfiguration),
  );
  const identities: IndexerIdentity[] = [];
  for (const language of [...new Set(scope.languages)].sort()) {
    const indexer = settings.indexers[language];
    if (!indexer) continue;
    const cwd = indexer.cwd ? resolve(rootDir, indexer.cwd) : rootDir;
    const executable = await resolveExecutableIdentity(indexer.command, cwd, true);
    identities.push({
      language,
      args: [...indexer.args],
      cwd,
      ...executable,
    });
  }
  return identities;
}

async function collectToolchainIdentities(
  entries: Array<{ arguments: string[]; workingDirectory: string }>,
): Promise<ToolchainIdentity[]> {
  const commands = new Map<string, string>();
  for (const entry of entries) {
    const command = entry.arguments[0];
    if (command) commands.set(`${command}\0${entry.workingDirectory}`, entry.workingDirectory);
  }

  const identities: ToolchainIdentity[] = [];
  for (const key of [...commands.keys()].sort()) {
    const separator = key.indexOf('\0');
    const command = key.slice(0, separator);
    const workingDirectory = commands.get(key)!;
    identities.push(await resolveExecutableIdentity(command, workingDirectory, false));
  }
  return identities;
}

export interface CollectHoistedBinDirsOptions {
  /** Override starting directories to walk upward from. Defaults to @jafreck/lore, AAMF package root, and process.cwd(). */
  startDirs?: readonly string[];
  /** When true (default), only return `node_modules/.bin` directories that exist on disk. */
  existingOnly?: boolean;
}

function isExistingDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function canonicalDirKey(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function defaultHoistedBinStartDirs(): string[] {
  const dirs: string[] = [];
  try {
    const loreEntryPath = fileURLToPath(import.meta.resolve('@jafreck/lore'));
    dirs.push(resolve(dirname(loreEntryPath), '..'));
  } catch {
    // Fall back to AAMF root and cwd if @jafreck/lore cannot be resolved.
  }
  // Both src/flow/steps/kb-fingerprint.ts and dist/flow/steps/kb-fingerprint.js sit 3 levels below the package root.
  dirs.push(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..'));
  dirs.push(process.cwd());
  return dirs;
}

/**
 * Walk upward from each starting directory and collect every ancestor
 * `<dir>/node_modules/.bin` directory in priority order, deduplicated by
 * canonical path.
 */
export function collectHoistedBinDirs(options: CollectHoistedBinDirsOptions = {}): string[] {
  const startDirs = options.startDirs ?? defaultHoistedBinStartDirs();
  const existingOnly = options.existingOnly ?? true;
  const result: string[] = [];
  const seen = new Set<string>();

  const walkUpward = (start: string): void => {
    let current = resolve(start);
    while (true) {
      if (basename(current) !== 'node_modules') {
        const candidate = resolve(current, 'node_modules', '.bin');
        if (!existingOnly || isExistingDirectory(candidate)) {
          const key = canonicalDirKey(candidate);
          if (!seen.has(key)) {
            seen.add(key);
            result.push(candidate);
          }
        }
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  };

  for (const startDir of startDirs) {
    const resolvedStart = resolve(startDir);
    walkUpward(resolvedStart);
    const canonicalStart = canonicalDirKey(resolvedStart);
    if (canonicalStart !== resolvedStart) {
      walkUpward(canonicalStart);
    }
  }

  return result;
}

interface PathAugmentationEntry {
  dirs: readonly string[];
}

const activePathAugmentations: PathAugmentationEntry[] = [];
let savedBasePath: string | undefined;

function buildAugmentedPath(basePath: string | undefined, extraDirs: readonly string[]): string {
  const extraKeys = new Set<string>();
  const dedupedExtra: string[] = [];
  for (const dir of extraDirs) {
    if (!dir) continue;
    const key = canonicalDirKey(dir);
    if (!extraKeys.has(key)) {
      extraKeys.add(key);
      dedupedExtra.push(dir);
    }
  }
  const existingEntries = (basePath ?? '')
    .split(delimiter)
    .filter(Boolean)
    .filter(entry => !extraKeys.has(canonicalDirKey(entry)));
  return [...dedupedExtra, ...existingEntries].join(delimiter);
}

function applyActivePathAugmentations(): void {
  if (activePathAugmentations.length === 0) {
    if (savedBasePath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = savedBasePath;
    }
    savedBasePath = undefined;
    return;
  }
  const allDirs = activePathAugmentations.flatMap(entry => entry.dirs);
  process.env.PATH = buildAugmentedPath(savedBasePath, allDirs);
}

/**
 * Temporarily prepend hoisted `node_modules/.bin` directories to `process.env.PATH`
 * while `fn` executes, restoring the exact previous `PATH` in `finally`.
 * Safe under overlapping async calls and failures.
 */
export async function withHoistedBinDirsOnPath<T>(
  binDirs: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (binDirs.length === 0) {
    return fn();
  }

  if (activePathAugmentations.length === 0) {
    savedBasePath = process.env.PATH;
  }
  const entry: PathAugmentationEntry = { dirs: binDirs };
  activePathAugmentations.push(entry);
  applyActivePathAugmentations();

  try {
    return await fn();
  } finally {
    const idx = activePathAugmentations.indexOf(entry);
    if (idx >= 0) {
      activePathAugmentations.splice(idx, 1);
    }
    applyActivePathAugmentations();
  }
}

export function executableCandidates(
  command: string,
  workingDirectory: string,
  includeLoreLocations: boolean,
  hoistedBinDirs?: readonly string[],
): string[] {
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return [isAbsolute(command) ? command : resolve(workingDirectory, command)];
  }
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  const directories = [
    ...(includeLoreLocations ? [
      resolve(homedir(), '.lore', 'bin'),
      ...(hoistedBinDirs ?? collectHoistedBinDirs()),
    ] : []),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
  ];
  return [...new Set(directories.flatMap(directory =>
    extensions.map(extension => resolve(
      directory,
      process.platform === 'win32' ? `${command}${extension}` : command,
    ))))];
}

async function resolveExecutableIdentity(
  command: string,
  workingDirectory: string,
  includeLoreLocations: boolean,
): Promise<ToolchainIdentity> {
  const unresolved: ToolchainIdentity = {
    command,
    resolvedPath: null,
    size: null,
    mtimeMs: null,
    sha256: null,
  };
  for (const candidate of executableCandidates(command, workingDirectory, includeLoreLocations)) {
    if (!(await fileExists(candidate))) continue;
    try {
      const canonicalPath = await realpath(candidate);
      await access(
        canonicalPath,
        process.platform === 'win32' ? constants.F_OK : constants.X_OK,
      );
      const metadata = await stat(canonicalPath);
      if (!metadata.isFile()) continue;
      return {
        command,
        resolvedPath: canonicalPath,
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        sha256: await hashFile(canonicalPath),
      };
    } catch {
      // Preserve the command identity when an executable cannot be inspected.
    }
  }
  return unresolved;
}

async function hashFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await new Promise<void>((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', resolveHash);
  });
  return hash.digest('hex');
}

export function hasPersistedEmbeddings(
  lore: LoreModule,
  db: Parameters<LoreModule['getLoreMeta']>[0],
  embeddingModelName: string | undefined,
): boolean {
  if (!embeddingModelName) return true;
  const persistedModel = lore.getLoreMeta(db, 'embedding_model');
  const persistedDims = Number.parseInt(lore.getLoreMeta(db, 'embedding_dims') ?? '', 10);
  return persistedModel === embeddingModelName &&
    Number.isSafeInteger(persistedDims) && persistedDims > 0;
}

export interface KbIndexInputs {
  sourceRoot: string;
  sourceRevision: SourceRevision | null;
  walkerConfig: WalkerConfig;
  scipScope: ScipScope;
  execution: IndexExecutionOptions;
  embeddingModelName: string | undefined;
  validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' };
  fingerprintConfiguration: unknown;
  stableFingerprint: string;
  currentFingerprint: string;
}

export async function resolveKbIndexInputs(ctx: MigrationFlowContext): Promise<KbIndexInputs> {
  const resolvedSourcePath = resolve(ctx.projectRoot, ctx.config.source.path);
  const sourceRoot = await realpath(resolvedSourcePath).catch(() => resolvedSourcePath);
  const sourceRevision = await resolveSourceRevision(sourceRoot);
  const embCfg = ctx.config.options.kbIndex?.embeddings;
  const embeddingModelName = embCfg?.enabled
    ? (embCfg.model ?? 'Qwen/Qwen3-Embedding-0.6B') : undefined;
  const includeGlobs = [...ctx.config.source.includePatterns];
  const excludeGlobs = [...ctx.config.source.excludePatterns];
  const walkerConfig: WalkerConfig = {
    rootDir: sourceRoot,
    branch: ctx.config.source.branch,
    includeGlobs,
    excludeGlobs,
  };
  const scipScope: ScipScope = {
    languages: [...new Set(
      (ctx.config.source.languages ?? [ctx.config.source.language])
        .map(language => language.trim().toLowerCase()),
    )],
    includeGlobs,
    excludeGlobs,
  };
  const configuredExecution = ctx.config.options.kbIndex?.execution;
  const execution: IndexExecutionOptions = {
    allowSubprocessExecution: configuredExecution?.allowSubprocessExecution ?? false,
    allowBuildExecution: configuredExecution?.allowBuildExecution ?? false,
    allowCustomIndexerCommands: configuredExecution?.allowCustomIndexerCommands ?? false,
    allowCustomLspCommands: configuredExecution?.allowCustomLspCommands ?? false,
    allowAutoInstall: configuredExecution?.allowAutoInstall ?? false,
    allowedCwdRoots: (configuredExecution?.allowedCwdRoots ?? [])
      .map(root => resolve(ctx.projectRoot, root)),
  };
  const entryPoints = ctx.config.source.entryPoints ?? [];
  const configuredValidation = ctx.config.options.kbIndex?.validation;
  const requiredGlobs = [...new Set([
    ...entryPoints,
    ...(configuredValidation?.requiredGlobs ?? []),
  ])];
  const validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' } = {
    ...INDEX_VALIDATION_POLICY,
    ...configuredValidation,
    profile: 'migration-grade',
    includeGlobs,
    excludeGlobs,
    thresholds: {
      ...INDEX_VALIDATION_POLICY.thresholds,
      ...configuredValidation?.thresholds,
    },
    ...(requiredGlobs.length > 0 ? { requiredGlobs } : {}),
  };
  const fingerprintConfiguration = {
    loreVersion: await getInstalledLoreVersion(),
    sourceLanguage: ctx.config.source.language,
    sourceLanguages: scipScope.languages,
    scipScope,
    embeddingModel: embeddingModelName,
    scip: true,
    lsp: false,
    execution,
    validation: validationPolicy,
  };
  const { current: currentFingerprint, stable: stableFingerprint } =
    await computeKbInputFingerprints(
      sourceRoot,
      walkerConfig,
      fingerprintConfiguration,
    );
  return {
    sourceRoot,
    sourceRevision,
    walkerConfig,
    scipScope,
    execution,
    embeddingModelName,
    validationPolicy,
    fingerprintConfiguration,
    stableFingerprint,
    currentFingerprint,
  };
}
