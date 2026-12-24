import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { discoverCompilationDatabase, resolveEffectiveScipSettings } from '@jafreck/lore';
import { path } from '../contracts.ts';
import { builtins, isMetadataFile, type LanguagePack } from '../languages/index.ts';
import { normalizeComparablePath, preservesPosixMode, toPosixPath } from '../platform.ts';

const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

function selectPacks(languages: readonly string[]): LanguagePack[] {
  const wanted = new Set(languages.map(item => item.toLowerCase()));
  return builtins.filter(pack => wanted.has(pack.id) || pack.aliases.some(alias => wanted.has(alias.toLowerCase())));
}

export function nativeDatabase(
  root: string,
  languages: string[],
  files: string[],
  indexerArgs: Record<string, readonly string[]> = {},
) {
  const { indexers } = resolveEffectiveScipSettings();
  const packs = selectPacks(languages);
  const compDbPack = packs.find(pack =>
    pack.indexing.compilationDbFile
    && pack.indexing.requiresCompilationDb?.(indexerArgs[pack.id] ?? indexers[pack.id]?.args ?? []) === true,
  );
  if (!compDbPack?.indexing.compilationDbFile) return;
  const selectedFiles = files.map(file => join(root, file));
  const { database } = discoverCompilationDatabase(root, undefined, { selectedFiles });
  if (!database?.validation.viableEntries) throw new Error(`SCIP requires a usable ${compDbPack.indexing.compilationDbFile}`);
  const selected = new Set(selectedFiles.map(file => normalizeComparablePath(file)));
  const entries = database.entries.filter(entry => selected.has(normalizeComparablePath(entry.filePath)));
  if (!entries.length || database.validation.viableEntries !== database.validation.totalEntries
    || entries.some(entry => entry.responseFiles.status !== 'complete')) {
    throw new Error('Incomplete SCIP compilation database for selected files');
  }
  return { file: compDbPack.indexing.compilationDbFile, entries, sha256: database.sha256 };
}

function relocate(arg: string, root: string, target: string) {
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

async function projectFiles(root: string, exclude: readonly string[], signal: AbortSignal) {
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
  root: string,
  files: string[],
  languages: string[],
  signal: AbortSignal,
  mirror?: { root: string; snapshot: string },
  exclude: readonly string[] = [],
  options: { indexerArgs?: Record<string, readonly string[]>; explicitIndexing?: boolean } = {},
) {
  const packs = selectPacks(languages);
  const dirs = new Set(['.']);
  for (const file of files) {
    signal.throwIfAborted();
    for (let dir = dirname(file); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir);
    if (mirror) {
      const dest = join(mirror.root, file);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await copyFile(join(mirror.snapshot, file), dest);
    }
  }
  const inputs = new Map<string, string>();
  const code = new Set(files);
  for (const dir of dirs) {
    const entries = await readdir(join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      if (!isMetadataFile(builtins, entry.name)) continue;
      const file = path.parse(join(dir, entry.name).split(sep).join('/'));
      if (code.has(file)) continue;
      const original = join(root, file);
      if (!entry.isFile() || await realpath(original) !== original) throw new Error(`Invalid index input: ${file}`);
      const bytes = await readFile(original, { signal });
      inputs.set(file, hash(bytes));
      if (mirror) await writeFile(join(mirror.root, file), bytes, { flag: 'wx', signal, mode: 0o400 });
    }
  }
  const native = nativeDatabase(root, languages, files, options.indexerArgs);
  const compDbFiles = new Set(builtins.flatMap(pack => pack.indexing.compilationDbFile ? [pack.indexing.compilationDbFile] : []));
  if (native) {
    inputs.set(native.file, hash(JSON.stringify({ entries: native.entries, sha256: native.sha256 })));
    if (mirror) {
      const commands = [];
      for (const entry of native.entries) {
        const cwd = relative(root, entry.workingDirectory).split(sep).join('/');
        const directory = cwd ? join(mirror.root, path.parse(cwd)) : mirror.root;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        commands.push({
          file: join(mirror.root, relative(root, entry.filePath)),
          directory,
          arguments: entry.arguments.map(arg => relocate(arg, root, mirror.root)),
        });
      }
      await writeFile(join(mirror.root, native.file), JSON.stringify(commands), { flag: 'wx', signal });
    }
  }
  const extraExclude = options.explicitIndexing
    ? []
    : (await Promise.all(packs.map(pack => Promise.resolve(pack.indexing.conflictExclusions?.(root) ?? [])))).flat();
  const contextExclude = [...exclude, ...extraExclude];
  for (const file of await projectFiles(root, contextExclude, signal)) {
    if (code.has(file) || inputs.has(file)) continue;
    if ([...compDbFiles].some(name => file === name || file.endsWith(`/${name}`))) continue;
    const original = join(root, file);
    const fileInfo = await stat(original);
    const bytes = await readFile(original, { signal });
    inputs.set(file, hash(bytes));
    if (!mirror) continue;
    const dest = join(mirror.root, file);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    const executable = preservesPosixMode() && Boolean(fileInfo.mode & 0o100);
    await writeFile(dest, bytes, { flag: 'wx', signal, mode: executable ? 0o500 : 0o400 });
  }
  if (mirror && !options.explicitIndexing) {
    for (const pack of packs) {
      await pack.indexing.prepareMirror?.(root, mirror.root, files, signal);
    }
  }
  return Object.fromEntries(inputs);
}
