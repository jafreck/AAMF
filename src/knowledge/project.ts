import { readFileSync, realpathSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { discoverCompilationDatabase, resolveEffectiveScipSettings } from '@jafreck/lore';
import type { Spec } from '../config.ts';
import { path } from '../contracts.ts';
import { isMetadataFile, language, sourceAdapters, type LanguageAdapter } from '../languages/index.ts';
import { normalizeComparablePath, preservesPosixMode, toPosixPath } from '../platform.ts';

function resolveAdapters(spec: Pick<Spec, 'languages'>, languages: readonly string[]): LanguageAdapter[] {
  return [...new Map(languages.map(id => {
    const adapter = language(spec, id);
    return [adapter.id, adapter] as const;
  })).values()];
}

function canonicalFilePath(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return filePath;
    }
    throw error;
  }
}

function outOfTreeWorkingDirs(compdbPath: string, selected: ReadonlySet<string>): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(compdbPath, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return [];
    throw error;
  }
  if (!Array.isArray(raw)) return [];
  const baseDir = dirname(compdbPath);
  const dirs = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || !('directory' in item) || !('file' in item)) continue;
    if (typeof item.directory !== 'string' || typeof item.file !== 'string') continue;
    const workingDir = resolve(baseDir, item.directory);
    const filePath = canonicalFilePath(resolve(workingDir, item.file));
    if (selected.has(normalizeComparablePath(filePath))) {
      dirs.add(workingDir);
    }
  }
  return [...dirs];
}

export function nativeDatabase(
  spec: Pick<Spec, 'source' | 'languages'>,
  root: string,
  languages: string[],
  files: string[],
  indexerArgs: Record<string, readonly string[]> = {},
) {
  const { indexers } = resolveEffectiveScipSettings();
  const adapters = resolveAdapters(spec, languages);
  const compDbAdapter = adapters.find(adapter =>
    adapter.scip?.compilationDbFile
    && adapter.scip.requiresCompilationDb?.(indexerArgs[adapter.id] ?? indexers[adapter.id]?.args ?? []) === true,
  );
  if (!compDbAdapter?.scip?.compilationDbFile) return;
  const selectedFiles = files.map(file => join(root, file));
  const selected = new Set(selectedFiles.map(file => normalizeComparablePath(canonicalFilePath(file))));
  let { database, candidates } = discoverCompilationDatabase(root, undefined, { selectedFiles });
  if (!database?.validation.viableEntries) {
    const approvedExternalRoots = [...new Set(
      candidates
        .filter(candidate => candidate.validation.status === 'relocated')
        .flatMap(candidate => outOfTreeWorkingDirs(candidate.path, selected)),
    )];
    if (approvedExternalRoots.length) {
      ({ database } = discoverCompilationDatabase(root, undefined, { selectedFiles, approvedExternalRoots }));
    }
  }
  if (!database?.validation.viableEntries) {
    throw new Error(`SCIP requires a usable ${compDbAdapter.scip.compilationDbFile}`);
  }
  const entries = database.entries.filter(entry =>
    selected.has(normalizeComparablePath(canonicalFilePath(entry.filePath))),
  );
  if (
    !entries.length
    || database.validation.viableEntries !== database.validation.totalEntries
    || entries.some(entry => entry.responseFiles.status !== 'complete')
  ) {
    throw new Error('Incomplete SCIP compilation database for selected files');
  }
  return { file: compDbAdapter.scip.compilationDbFile, entries };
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

async function projectFiles(root: string, exclude: readonly string[], signal: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  async function walk(dir: string) {
    signal.throwIfAborted();
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const file = dir ? `${dir}/${entry.name}` : entry.name;
      if (exclude.some(pattern => matchesGlob(file, pattern))) continue;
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
  exclude: readonly string[] = [],
  options: { readonly indexerArgs?: Record<string, readonly string[]>; readonly explicitIndexing?: boolean } = {},
): Promise<void> {
  const canonicalRoot = await realpath(root);
  const adapters = resolveAdapters(spec, languages);
  const configuredAdapters = sourceAdapters(spec);
  const metadataAdapters = [...new Map([...configuredAdapters, ...adapters].map(item => [item.id, item])).values()];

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
      if (code.has(file)) continue;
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

  const extraExclude = options.explicitIndexing
    ? []
    : (await Promise.all(
      adapters.map(adapter => Promise.resolve(adapter.scip?.conflictExclusions?.(canonicalRoot) ?? [])),
    )).flat();
  const contextExclude = [...exclude, ...extraExclude];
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

  if (!options.explicitIndexing) {
    for (const adapter of adapters) {
      await adapter.scip?.prepareMirror?.(canonicalRoot, mirror.root, files, signal);
    }
  }
}
