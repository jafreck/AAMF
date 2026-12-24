import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { matchesGlob } from 'node:path/posix';
import { discoverCompilationDatabase, resolveEffectiveScipSettings } from '@jafreck/lore';
import { SaxesParser } from 'saxes';
import { path } from '../contracts.ts';
import { normalizeComparablePath, preservesPosixMode, toPosixPath } from '../platform.ts';

const metadata = /^(?:\.lore\.config|(?:tsconfig|jsconfig)(?:\..+)?\.json|(?:package|package-lock|composer|global|pyrightconfig)\.json|go\.(?:mod|work|sum)|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.(?:cfg|py)|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|.+\.(?:sln|csproj|props|targets)|Gemfile(?:\.lock)?|pubspec\.yaml|yarn\.lock|pnpm-(?:lock|workspace)\.yaml)$/;
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function nativeDatabase(
  root: string, languages: string[], files: string[],
  indexerArgs: Record<string, readonly string[]> = {},
) {
  const { indexers } = resolveEffectiveScipSettings();
  if (!languages.some(id => (indexerArgs[id] ?? indexers[id]?.args ?? []).some(arg => arg.includes('{compdb}')))) return;
  const selectedFiles = files.map(file => join(root, file));
  const { database } = discoverCompilationDatabase(root, undefined, { selectedFiles });
  if (!database?.validation.viableEntries) throw new Error('SCIP requires a usable compile_commands.json');
  const selected = new Set(selectedFiles.map(file => normalizeComparablePath(file)));
  const entries = database.entries.filter(entry => selected.has(normalizeComparablePath(entry.filePath)));
  if (!entries.length || database.validation.viableEntries !== database.validation.totalEntries
    || entries.some(entry => entry.responseFiles.status !== 'complete')) {
    throw new Error('Incomplete SCIP compilation database for selected files');
  }
  return { entries, sha256: database.sha256 };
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

function mavenProfiles(text: string) {
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  const profiles = new Map<string, string[]>();
  let current: { id: string; modules: string[] } | undefined;
  let module = '';
  parser.on('opentag', tag => {
    stack.push(tag.name);
    if (tag.name === 'profile') current = { id: '', modules: [] };
    else if (current && tag.name === 'id' && stack.at(-2) === 'profile') current.id = '';
    else if (current && tag.name === 'module' && stack.at(-2) === 'modules') module = '';
  });
  parser.on('text', value => {
    if (!current) return;
    if (stack.at(-1) === 'id' && stack.at(-2) === 'profile') current.id += value;
    else if (stack.at(-1) === 'module' && stack.at(-2) === 'modules') module += value;
  });
  parser.on('closetag', tag => {
    if (current && tag.name === 'module' && stack.at(-2) === 'modules') current.modules.push(module.trim());
    else if (current && tag.name === 'id' && stack.at(-2) === 'profile') current.id = current.id.trim();
    stack.pop();
    if (tag.name === 'profile' && current) {
      if (current.id) profiles.set(current.id, current.modules);
      current = undefined;
    }
  });
  parser.write(text).close();
  return profiles;
}

async function selectedMavenProfiles(root: string, files: readonly string[]) {
  let text: string;
  try {
    text = await readFile(join(root, 'pom.xml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const selected = new Set(files);
  return [...mavenProfiles(text)].filter(([, modules]) => modules.some(module => {
    if (!module || module.includes('${') || module.startsWith('/') || module.split('/').includes('..')) return false;
    const target = module.replace(/\/+$/u, '');
    return [...selected].some(file => file === target || file.startsWith(`${target}/`));
  })).map(([id]) => id);
}

async function hasRootPom(root: string) {
  try {
    await readFile(join(root, 'pom.xml'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function applyMavenProfiles(mirror: string, profiles: readonly string[], signal: AbortSignal) {
  if (!profiles.length) return;
  const directory = join(mirror, '.mvn');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'maven.config');
  let prior = '';
  try {
    prior = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const line = `-P${profiles.join(',')}`;
  if (prior.split(/\r?\n/u).some(entry => entry.trim() === line)) return;
  const content = prior.trimEnd();
  await writeFile(file, `${content ? `${content}\n` : ''}${line}\n`, { signal });
}

// Indexers may generate configuration (notably --infer-tsconfig). Give them a private
// project, never the operator checkout or the read-only source granted to agents.
export async function projectInputs(
  root: string, files: string[], languages: string[], signal: AbortSignal, mirror?: { root: string; snapshot: string },
  exclude: readonly string[] = [],
  options: { indexerArgs?: Record<string, readonly string[]>; explicitIndexing?: boolean } = {},
) {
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
      if (!metadata.test(entry.name)) continue;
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
  if (native) {
    inputs.set('compile_commands.json', hash(JSON.stringify(native)));
    if (mirror) {
      const commands = [];
      for (const entry of native.entries) {
        const cwd = relative(root, entry.workingDirectory).split(sep).join('/');
        const directory = cwd ? join(mirror.root, path.parse(cwd)) : mirror.root;
        await mkdir(directory, { recursive: true, mode: 0o700 });
        commands.push({
          file: join(mirror.root, relative(root, entry.filePath)), directory,
          arguments: entry.arguments.map(arg => relocate(arg, root, mirror.root)),
        });
      }
      await writeFile(join(mirror.root, 'compile_commands.json'), JSON.stringify(commands), { flag: 'wx', signal });
    }
  }
  const contextExclude = !options.explicitIndexing && await hasRootPom(root)
    ? [...exclude, '*.sbt', 'project/**', '*.gradle', '*.gradle.kts', 'gradlew', 'gradlew.bat', 'gradle/**',
        'build.sc', '.bsp/**', 'mill/**']
    : exclude;
  for (const file of await projectFiles(root, contextExclude, signal)) {
    if (code.has(file) || inputs.has(file)) continue;
    if (file === 'compile_commands.json' || file.endsWith('/compile_commands.json')) continue;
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
    await applyMavenProfiles(mirror.root, await selectedMavenProfiles(root, files), signal);
  }
  return Object.fromEntries(inputs);
}
