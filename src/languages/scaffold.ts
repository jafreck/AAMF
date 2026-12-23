import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { relative } from 'node:path/posix';
import { stringify } from 'smol-toml';
import type { Spec } from '../configuration.ts';
import { path, type Plan, type Unit } from '../contracts.ts';
import { isTestPath, language } from './index.ts';
import { manifests } from './manifests.ts';

function identifier(value: string): string {
  const word = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(word) ? word : `pkg_${word || 'migration'}`;
}

const rustKeywords = new Set([
  'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
  'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
  'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
  'use', 'where', 'while', 'abstract', 'become', 'box', 'do', 'final', 'macro', 'override', 'priv',
  'try', 'typeof', 'unsized', 'virtual', 'yield',
]);

function rustModuleName(stem: string): string {
  const snake = stem
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const base = !snake ? 'module' : /^[0-9]/.test(snake) ? `mod_${snake}` : snake;
  return rustKeywords.has(base) ? `r#${base}` : base;
}

function renderRustDeclarations(entries: { name: string; file: string; directory: boolean }[]): string {
  const sorted = [...entries].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const used = new Set<string>();
  return sorted.map(entry => {
    const base = rustModuleName(entry.name);
    let ident = base;
    let index = 2;
    while (used.has(ident)) {
      const raw = base.startsWith('r#') ? base.slice(2) : base;
      ident = `${raw}_${index}`;
      index += 1;
    }
    used.add(ident);
    const needsPath = ident !== entry.name || (entry.directory && base.startsWith('r#'));
    const pathAttr = needsPath ? `#[path = ${JSON.stringify(entry.directory ? `${entry.file}/mod.rs` : entry.file)}]\n` : '';
    return `${pathAttr}pub mod ${ident};\n`;
  }).join('');
}

function populateRustModules(spec: Spec, unit: Unit, files: Map<string, string>) {
  const srcRoot = unit.root === '.' ? 'src' : `${unit.root}/src`;
  const prefix = `${srcRoot}/`;
  const owned = new Set(unit.tasks.flatMap(task => task.paths));
  const children = new Map<string, Map<string, { name: string; file: string; directory: boolean }>>();
  const leafStems = new Set<string>();
  const record = (parent: string, key: string, entry: { name: string; file: string; directory: boolean }) => {
    let entries = children.get(parent);
    if (!entries) {
      entries = new Map();
      children.set(parent, entries);
    }
    entries.set(key, entry);
  };
  for (const target of owned) {
    if (!target.startsWith(prefix) || !target.endsWith('.rs') || isTestPath(spec, target)) continue;
    const rel = target.slice(prefix.length);
    if (rel === 'lib.rs' || rel === 'main.rs' || rel === 'build.rs' || rel.startsWith('bin/')) continue;
    const parts = rel.split('/');
    const file = parts.at(-1)!;
    const isModEntry = file === 'mod.rs';
    const dirParts = parts.slice(0, -1);
    for (let i = 0; i < dirParts.length; i += 1) {
      const parent = dirParts.slice(0, i).join('/');
      const name = dirParts[i];
      record(parent, `d:${name}`, { name, file: name, directory: true });
    }
    if (!isModEntry) {
      const parent = dirParts.join('/');
      const stem = file.slice(0, -3);
      leafStems.add(parent ? `${parent}/${stem}` : stem);
      record(parent, `f:${file}`, { name: stem, file, directory: false });
      if (!files.has(target)) files.set(target, '');
    }
  }
  const visibleEntries = (dir: string) => [...(children.get(dir)?.values() ?? [])]
    .filter(entry => !entry.directory || !leafStems.has(dir ? `${dir}/${entry.name}` : entry.name));
  const libDecls = renderRustDeclarations(visibleEntries(''));
  files.set(join(unit.root, 'src/lib.rs'), libDecls
    ? `#![forbid(unsafe_code)]\n//! Public library API.\n\n${libDecls}`
    : '#![forbid(unsafe_code)]\n//! Public library API.\n');
  for (const dir of children.keys()) {
    if (!dir || leafStems.has(dir)) continue;
    const modPath = `${srcRoot}/${dir}/mod.rs`;
    if (owned.has(modPath) || files.has(modPath)) continue;
    files.set(modPath, renderRustDeclarations(visibleEntries(dir)));
  }
}

function render(spec: Spec, plan: Plan) {
  const pack = language(spec, spec.target.language);
  const project = identifier(spec.projectName);
  const files = new Map<string, string>();
  const coupled = new Map<string, string>();
  for (const [file, text] of Object.entries(pack.scaffoldFiles)) {
    files.set(path.parse(file), text.replaceAll('{project}', project));
  }
  if (!files.size) throw new Error(`No scaffold files configured for ${pack.id}`);
  if (pack.gitignore.length && !files.has('.gitignore')) files.set('.gitignore', `${pack.gitignore.join('\n')}\n`);
  if (pack.manifest === 'npm' && files.has('package.json') && pack.lockfiles.includes('package-lock.json')
    && !pack.lockfiles.some(lock => files.has(lock))) {
    const pkg = JSON.parse(files.get('package.json')!);
    if (!['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'workspaces'].some(key => key in pkg)) {
      const root = { name: pkg.name, version: pkg.version };
      files.set('package-lock.json', `${JSON.stringify({ ...root, lockfileVersion: 3, requires: true, packages: { '': root } }, null, 2)}\n`);
      coupled.set('package-lock.json', 'package.json');
    }
  }
  if (pack.id === 'rust' && !spec.languages.rust?.scaffoldFiles) {
    const units = [...plan.units].sort((a, b) => a.root < b.root ? -1 : a.root > b.root ? 1 : 0);
    const members = units.filter(unit => unit.root !== '.').map(unit => path.parse(unit.root));
    if (!units.some(unit => unit.root === '.')) files.delete('src/lib.rs');
    const packages = units.map(unit => ({ name: unit.packageName ?? identifier(unit.id), version: '0.1.0' }));
    if (new Set(packages.map(pkg => pkg.name)).size !== packages.length) throw new Error('Duplicate Cargo package names');
    const packageByUnit = new Map(units.map((unit, i) => [unit.id, { unit, name: packages[i].name }]));
    const workspace = { members, resolver: '2' };
    files.set('Cargo.toml', stringify({ workspace }));
    const lockPackages = packages.map((pkg, i) => {
      const deps = [...new Set(units[i].dependsOn)]
        .filter(id => id !== units[i].id)
        .map(id => packageByUnit.get(id)?.name)
        .filter((name): name is string => name !== undefined)
        .sort();
      return deps.length ? { ...pkg, dependencies: deps } : pkg;
    }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const [i, unit] of units.entries()) {
      const pkg = { ...packages[i], edition: '2021' };
      const root = unit.root;
      const deps = Object.fromEntries(
        [...new Set(unit.dependsOn)]
          .filter(id => id !== unit.id)
          .map(id => packageByUnit.get(id))
          .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
          .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
          .map(entry => [entry.name, { path: relative(root, entry.unit.root) || '.' }]),
      );
      const manifest = {
        ...(root === '.' ? { workspace } : {}),
        package: pkg,
        ...(Object.keys(deps).length ? { dependencies: deps } : {}),
      };
      files.set(join(root, 'Cargo.toml'), stringify(manifest));
      populateRustModules(spec, unit, files);
    }
    if (pack.lockfiles.includes('Cargo.lock')) {
      files.set('Cargo.lock', stringify({ version: 4, package: lockPackages }));
      coupled.set('Cargo.lock', 'Cargo.toml');
    }
  }
  return { files, pack, coupled };
}

export function scaffoldPaths(spec: Spec, plan: Plan): string[] {
  return [...render(spec, plan).files.keys()].sort();
}

async function inspect(cwd: string, file: string) {
  let location = cwd;
  for (const part of path.parse(file).split('/')) {
    location = join(location, part);
    const stat = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!stat) return false;
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in generated path: ${file}`);
    if (location === join(cwd, file) ? !stat.isFile() : !stat.isDirectory()) throw new Error(`Invalid generated path: ${file}`);
  }
  return true;
}

export async function scaffold(spec: Spec, plan: Plan, cwd: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { files, pack, coupled } = render(spec, plan);
  const existing = new Set<string>();
  for (const file of new Set([...files.keys(), ...pack.lockfiles])) {
    if (await inspect(cwd, file)) existing.add(file);
  }
  for (const [file, content] of files) {
    signal.throwIfAborted();
    if (existing.has(file)) continue;
    // Never synthesize a fresh lock over an existing package, workspace member or different package manager.
    if (coupled.has(file) && [...existing].some(item => item.endsWith(coupled.get(file)!) || pack.lockfiles.includes(item))) continue;
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, { flag: 'wx', signal });
  }
  await manifests(pack, cwd, [...files.keys()]);
}

// Wiring is applied only to an isolated verification checkout, never to the pure revision.
export async function applyWiring(cwd: string, wiring: Record<string, string>): Promise<void> {
  const entries = Object.entries(wiring);
  for (const [file] of entries) await inspect(cwd, file);
  for (const [file, content] of entries) {
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
}
