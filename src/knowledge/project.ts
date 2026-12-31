import { constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { path } from '../contracts.ts';
import { isMetadataFile, language, sourceAdapters, type LanguageAdapter } from '../languages/index.ts';
import {
  DEFAULT_IO_CONCURRENCY,
  ensureDirectories,
  errorCode,
  normalizeComparablePath,
  preservesPosixMode,
  runBounded,
  toPosixPath,
  traverseBounded,
} from '../platform.ts';
import { defaultIndexers } from './indexers.ts';

export const IGNORED_MIRROR_ENTRIES = new Set(['.git', '.hg', '.svn', '.lore']);

export function matchesExcludedDir(rel: string, excludeGlobs: readonly string[]): boolean {
  return excludeGlobs.some(pattern => matchesGlob(rel, pattern) || matchesGlob(`${rel}/`, pattern));
}

interface CompilationEntry {
  readonly filePath: string;
  readonly workingDirectory: string;
  readonly arguments: readonly string[];
  readonly responseFilesComplete: boolean;
}

const COMPDB_CANDIDATE_DIRS = ['', 'build', 'builddir'] as const;

function resolveAdapters(spec: Pick<Spec, 'languages'>, languages: readonly string[]): LanguageAdapter[] {
  return [...new Map(languages.map(id => {
    const adapter = language(spec, id);
    return [adapter.id, adapter] as const;
  })).values()];
}

function isMissingFsError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function canonicalFilePath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    if (isMissingFsError(error)) return filePath;
    throw error;
  }
}

function isExistingDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

function splitCommandLine(command: string): string[] {
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let tokenStarted = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        current += command[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      tokenStarted = true;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[++i]!;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        args.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    current += ch;
    tokenStarted = true;
  }
  if (tokenStarted) args.push(current);
  return args;
}

function hasCompleteResponseFiles(args: readonly string[], workingDirectory: string): boolean {
  for (const arg of args) {
    if (!arg.startsWith('@') || arg.length === 1) continue;
    if (!isExistingFile(resolve(workingDirectory, arg.slice(1)))) return false;
  }
  return true;
}

function inspectCompilationDatabase(compdbPath: string): {
  readonly totalEntries: number;
  readonly viableEntries: number;
  readonly entries: readonly CompilationEntry[];
} | null {
  if (!isExistingFile(compdbPath)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(compdbPath, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (!Array.isArray(raw)) return null;
  const baseDir = dirname(compdbPath);
  const entries: CompilationEntry[] = [];
  let viableEntries = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const directory = 'directory' in item && typeof item.directory === 'string' ? item.directory : undefined;
    const file = 'file' in item && typeof item.file === 'string' ? item.file : undefined;
    let args: string[] | undefined;
    if ('arguments' in item && Array.isArray(item.arguments) && item.arguments.every((a: unknown): a is string => typeof a === 'string')) {
      args = item.arguments;
    } else if ('command' in item && typeof item.command === 'string') {
      args = splitCommandLine(item.command);
    }
    if (!directory || !file || !args?.length) continue;
    const workingDirectory = resolve(baseDir, directory);
    if (!isExistingDir(workingDirectory)) continue;
    const resolvedFile = canonicalFilePath(resolve(workingDirectory, file));
    if (!isExistingFile(resolvedFile)) continue;
    viableEntries++;
    entries.push({
      filePath: resolvedFile,
      workingDirectory,
      arguments: args,
      responseFilesComplete: hasCompleteResponseFiles(args, workingDirectory),
    });
  }
  return { totalEntries: raw.length, viableEntries, entries };
}

export function nativeDatabase(
  spec: Pick<Spec, 'source' | 'languages'>,
  root: string,
  languages: string[],
  files: string[],
  indexerArgs: Record<string, readonly string[]> = {},
) {
  const indexers = defaultIndexers();
  const adapters = resolveAdapters(spec, languages);
  const compDbAdapter = adapters.find(adapter =>
    adapter.scip?.compilationDbFile
    && adapter.scip.requiresCompilationDb?.(indexerArgs[adapter.id] ?? indexers[adapter.id]?.args ?? []) === true,
  );
  if (!compDbAdapter?.scip?.compilationDbFile) return;
  const compDbFile = compDbAdapter.scip.compilationDbFile;
  const selected = new Set(files.map(file => normalizeComparablePath(canonicalFilePath(join(root, file)))));

  let selectedCandidate: ReturnType<typeof inspectCompilationDatabase> = null;
  for (const dir of COMPDB_CANDIDATE_DIRS) {
    const candidatePath = dir ? join(root, dir, compDbFile) : join(root, compDbFile);
    const inspected = inspectCompilationDatabase(candidatePath);
    if (!inspected || inspected.viableEntries === 0) continue;
    const matching = inspected.entries.filter(entry =>
      selected.has(normalizeComparablePath(entry.filePath)),
    );
    if (
      matching.length > 0
      && inspected.viableEntries === inspected.totalEntries
      && matching.every(entry => entry.responseFilesComplete)
    ) {
      return { file: compDbFile, entries: matching };
    }
    selectedCandidate ??= inspected;
  }

  if (!selectedCandidate) {
    throw new Error(`SCIP requires a usable ${compDbFile}`);
  }
  throw new Error('Incomplete SCIP compilation database for selected files');
}

function relocate(arg: string, root: string, target: string): string {
  const start = arg.search(/(?:[A-Za-z]:)?[/\\]/);
  if (start === -1) return arg;
  const file = toPosixPath(arg.slice(start));
  const posixRoot = toPosixPath(root);
  const comparableFile = preservesPosixMode() ? file : file.toLowerCase();
  const comparableRoot = preservesPosixMode() ? posixRoot : posixRoot.toLowerCase();
  if (comparableFile !== comparableRoot && !comparableFile.startsWith(`${comparableRoot}/`)) return arg;
  const suffix = file.slice(posixRoot.length);
  return arg.slice(0, start) + target + (sep === '/' ? suffix : suffix.replaceAll('/', sep));
}

async function resolveCommandDirectory(root: string, workingDirectory: string, mirrorRoot: string): Promise<string> {
  const relCwd = toPosixPath(relative(root, workingDirectory));
  if (!relCwd || relCwd === '.') return mirrorRoot;
  if (!path.safeParse(relCwd).success) return mirrorRoot;
  const directory = join(mirrorRoot, relCwd);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

async function stageFile(src: string, dest: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await copyFile(src, dest, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
}

async function projectFiles(
  root: string,
  mirrorExclude: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const files: string[] = [];
  await traverseBounded([''], DEFAULT_IO_CONCURRENCY, async (dir, enqueue, laneSignal) => {
    laneSignal.throwIfAborted();
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (IGNORED_MIRROR_ENTRIES.has(entry.name)) continue;
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (matchesExcludedDir(file, mirrorExclude)) continue;
        enqueue(file);
      } else if (entry.isFile()) {
        if (mirrorExclude.some(pattern => matchesGlob(file, pattern))) continue;
        files.push(file);
      }
    }
  }, signal);
  return files.sort();
}

export async function projectInputs(
  spec: Pick<Spec, 'source' | 'languages'>,
  root: string,
  files: string[],
  languages: string[],
  signal: AbortSignal,
  mirror: { readonly root: string; readonly snapshot: string },
  mirrorExclude: readonly string[] = [],
  options: {
    readonly indexerArgs?: Record<string, readonly string[]>;
    readonly explicitIndexing?: boolean;
  } = {},
): Promise<void> {
  const canonicalRoot = await realpath(root);
  const adapters = resolveAdapters(spec, languages);
  const configuredAdapters = sourceAdapters(spec);
  const metadataAdapters = [...new Map([...configuredAdapters, ...adapters].map(item => [item.id, item])).values()];
  const explicitIndexing = options.explicitIndexing ?? Object.keys(spec.source.indexing.indexers).length > 0;
  const extraExclude = explicitIndexing
    ? []
    : (await Promise.all(
      adapters.map(adapter => Promise.resolve(adapter.scip?.conflictExclusions?.(canonicalRoot) ?? [])),
    )).flat();
  const contextExclude = [...new Set([...spec.source.indexing.exclude, ...mirrorExclude, ...extraExclude])];

  const ensuredDirs = new Set<string>();
  const ensurePendingDirs = async (targetFiles: readonly string[]) => {
    const pending: string[] = [];
    for (const file of targetFiles) {
      const parent = dirname(join(mirror.root, file));
      if (!ensuredDirs.has(parent)) {
        ensuredDirs.add(parent);
        pending.push(parent);
      }
    }
    if (pending.length) await ensureDirectories(pending, 0o700, signal);
  };

  const dirs = new Set(['.']);
  for (const file of files) {
    for (let dir = dirname(file); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
  }
  await ensurePendingDirs(files);
  await runBounded(files, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    await stageFile(join(mirror.snapshot, file), join(mirror.root, file), laneSignal);
  }, signal);

  const mirrored = new Set<string>();
  const code = new Set(files);
  const metadataFiles: string[] = [];
  await runBounded([...dirs], DEFAULT_IO_CONCURRENCY, async (dir, laneSignal) => {
    laneSignal.throwIfAborted();
    const entries = await readdir(join(canonicalRoot, dir), { withFileTypes: true });
    for (const entry of entries) {
      if (!isMetadataFile(metadataAdapters, entry.name)) continue;
      const file = path.parse(toPosixPath(join(dir, entry.name)));
      if (code.has(file) || contextExclude.some(pattern => matchesGlob(file, pattern))) continue;
      const original = join(canonicalRoot, file);
      if (!entry.isFile() || await realpath(original) !== original) {
        throw new Error(`Invalid index input: ${file}`);
      }
      if (!mirrored.has(file)) {
        mirrored.add(file);
        metadataFiles.push(file);
      }
    }
  }, signal);
  await ensurePendingDirs(metadataFiles);
  await runBounded(metadataFiles, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    await stageFile(join(canonicalRoot, file), join(mirror.root, file), laneSignal);
  }, signal);

  const native = nativeDatabase(spec, canonicalRoot, languages, files, options.indexerArgs);
  const compDbFiles = new Set(
    metadataAdapters.flatMap(adapter => (adapter.scip?.compilationDbFile ? [adapter.scip.compilationDbFile] : [])),
  );
  if (native) {
    mirrored.add(native.file);
    const commands = [];
    for (const entry of native.entries) {
      const directory = await resolveCommandDirectory(canonicalRoot, entry.workingDirectory, mirror.root);
      const relFile = path.parse(toPosixPath(relative(canonicalRoot, canonicalFilePath(entry.filePath))));
      commands.push({
        file: join(mirror.root, relFile),
        directory,
        arguments: entry.arguments.map(arg => relocate(arg, canonicalRoot, mirror.root)),
      });
    }
    await writeFile(join(mirror.root, native.file), JSON.stringify(commands), { flag: 'wx', signal });
  }

  const compDbList = [...compDbFiles];
  const contextFiles = (await projectFiles(canonicalRoot, contextExclude, signal)).filter(file =>
    !code.has(file)
    && !mirrored.has(file)
    && !compDbList.some(name => file === name || file.endsWith(`/${name}`)),
  );
  for (const file of contextFiles) mirrored.add(file);
  await ensurePendingDirs(contextFiles);
  await runBounded(contextFiles, DEFAULT_IO_CONCURRENCY, async (file, laneSignal) => {
    await stageFile(join(canonicalRoot, file), join(mirror.root, file), laneSignal);
  }, signal);

  if (!explicitIndexing) {
    for (const adapter of adapters) {
      await adapter.scip?.prepareMirror?.(canonicalRoot, mirror.root, files, signal);
    }
  }
}
