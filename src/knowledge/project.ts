import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { discoverCompilationDatabase, resolveEffectiveScipSettings } from '@jafreck/lore';
import { path } from '../contracts.ts';

const metadata = /^(?:\.lore\.config|(?:tsconfig|jsconfig)(?:\..+)?\.json|(?:package|package-lock|composer|global|pyrightconfig)\.json|go\.(?:mod|work|sum)|Cargo\.(?:toml|lock)|pyproject\.toml|setup\.(?:cfg|py)|pom\.xml|(?:build|settings)\.gradle(?:\.kts)?|.+\.(?:sln|csproj|props|targets)|Gemfile(?:\.lock)?|pubspec\.yaml|yarn\.lock|pnpm-(?:lock|workspace)\.yaml)$/;
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

export function nativeDatabase(root: string, languages: string[], files: string[]) {
  const { indexers } = resolveEffectiveScipSettings();
  if (!languages.some(id => indexers[id].args.some(arg => arg.includes('{compdb}')))) return;
  const selectedFiles = files.map(file => join(root, file));
  const { database } = discoverCompilationDatabase(root, undefined, { selectedFiles });
  if (!database?.validation.viableEntries) throw new Error('SCIP requires a usable compile_commands.json');
  const selected = new Set(selectedFiles);
  const entries = database.entries.filter(entry => selected.has(entry.filePath));
  if (!entries.length || database.validation.viableEntries !== database.validation.totalEntries
    || entries.some(entry => entry.responseFiles.status !== 'complete')) {
    throw new Error('Incomplete SCIP compilation database for selected files');
  }
  return { entries, sha256: database.sha256 };
}

function relocate(arg: string, root: string, target: string) {
  // A path may be attached to a flag (-I/path), but a sibling with the same prefix must stay external.
  const start = arg.indexOf(sep);
  if (start === -1) return arg;
  const file = arg.slice(start);
  if (file !== root && !file.startsWith(root + sep)) return arg;
  return arg.slice(0, start) + target + file.slice(root.length);
}

// Indexers may generate configuration (notably --infer-tsconfig). Give them a private
// project, never the operator checkout or the read-only source granted to agents.
export async function projectInputs(
  root: string, files: string[], languages: string[], signal: AbortSignal, mirror?: { root: string; snapshot: string },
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
  const native = nativeDatabase(root, languages, files);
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
  return Object.fromEntries(inputs);
}
