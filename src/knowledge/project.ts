import { readFileSync, realpathSync, statSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import type { Spec } from '../config.ts';
import { path } from '../contracts.ts';
import { isMetadataFile, language, sourceAdapters, type LanguageAdapter } from '../languages/index.ts';
import { normalizeComparablePath, preservesPosixMode, toPosixPath } from '../platform.ts';
import { defaultIndexers } from './indexers.ts';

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
  const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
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

const IGNORED_MIRROR_ENTRIES = new Set(['.git', '.hg', '.svn', '.lore']);

async function projectFiles(
  root: string,
  mirrorExclude: readonly string[],
  signal: AbortSignal,
): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (IGNORED_MIRROR_ENTRIES.has(entry.name)) continue;
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (mirrorExclude.some(pattern => matchesGlob(file, pattern))) continue;
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) files.push(file);
    }
  }
  await walk('');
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

  const dirs = new Set(['.']);
  for (const file of files) {
    signal.throwIfAborted();
    for (let dir = dirname(file); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
    const dest = join(mirror.root, file);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await copyFile(join(mirror.snapshot, file), dest);
  }

  const mirrored = new Set<string>();
  const code = new Set(files);
  for (const dir of dirs) {
    const entries = await readdir(join(canonicalRoot, dir), { withFileTypes: true });
    for (const entry of entries) {
      if (!isMetadataFile(metadataAdapters, entry.name)) continue;
      const file = path.parse(toPosixPath(join(dir, entry.name)));
      if (code.has(file) || contextExclude.some(pattern => matchesGlob(file, pattern))) continue;
      const original = join(canonicalRoot, file);
      if (!entry.isFile() || await realpath(original) !== original) {
        throw new Error(`Invalid index input: ${file}`);
      }
      const bytes = await readFile(original, { signal });
      mirrored.add(file);
      const dest = join(mirror.root, file);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, bytes, { flag: 'wx', signal, mode: 0o400 });
    }
  }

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

  for (const file of await projectFiles(canonicalRoot, contextExclude, signal)) {
    if (code.has(file) || mirrored.has(file)) continue;
    if ([...compDbFiles].some(name => file === name || file.endsWith(`/${name}`))) continue;
    const original = join(canonicalRoot, file);
    const fileInfo = await stat(original);
    const bytes = await readFile(original, { signal });
    mirrored.add(file);
    const dest = join(mirror.root, file);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const executable = preservesPosixMode() && Boolean(fileInfo.mode & 0o111);
    await writeFile(dest, bytes, { flag: 'wx', signal, mode: executable ? 0o500 : 0o400 });
  }

  if (!explicitIndexing) {
    for (const adapter of adapters) {
      await adapter.scip?.prepareMirror?.(canonicalRoot, mirror.root, files, signal);
    }
  }
}
