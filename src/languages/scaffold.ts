import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { stringify } from 'smol-toml';
import type { Spec } from '../configuration.ts';
import { path, type Plan } from '../contracts.ts';
import { language } from './index.ts';
import { manifests } from './manifests.ts';

function identifier(value: string): string {
  const word = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return /^[a-z]/.test(word) ? word : `pkg_${word || 'migration'}`;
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
    const packages = units.map(unit => ({ name: identifier(unit.id), version: '0.1.0' }));
    if (new Set(packages.map(pkg => pkg.name)).size !== packages.length) throw new Error('Duplicate Cargo package names');
    const workspace = { members, resolver: '2' };
    files.set('Cargo.toml', stringify({ workspace }));
    for (const [i, unit] of units.entries()) {
      const pkg = { ...packages[i], edition: '2021' };
      const root = unit.root;
      files.set(posix.join(root, 'Cargo.toml'), stringify(root === '.' ? { workspace, package: pkg } : { package: pkg }));
      files.set(posix.join(root, 'src/lib.rs'), '#![forbid(unsafe_code)]\n//! Public library API.\n');
    }
    if (pack.lockfiles.includes('Cargo.lock')) {
      files.set('Cargo.lock', stringify({ version: 4, package: packages }));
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
