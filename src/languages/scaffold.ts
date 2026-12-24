import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Spec } from '../configuration.ts';
import { path } from '../contracts.ts';
import { packageIdentifier, type LanguagePack } from './contract.ts';
import { language } from './index.ts';
import { manifests } from './dependencies.ts';

export { packageIdentifier };

function render(spec: Spec) {
  const pack: LanguagePack = language(spec, spec.target.language);
  const identifier = packageIdentifier(spec.projectName);
  const files = new Map<string, string>();
  for (const [file, text] of Object.entries(pack.scaffoldFiles)) {
    files.set(path.parse(file), text.replaceAll('{project}', identifier));
  }
  if (files.size && pack.gitignore.length && !files.has('.gitignore')) {
    files.set('.gitignore', `${pack.gitignore.join('\n')}\n`);
  }
  return { files, pack };
}

export function scaffoldPaths(spec: Spec): string[] {
  return [...render(spec).files.keys()].sort();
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
    if (location === join(cwd, file) ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Invalid generated path: ${file}`);
    }
  }
  return true;
}

export async function scaffold(spec: Spec, cwd: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { files, pack } = render(spec);
  if (!files.size) return;
  const existing = new Set<string>();
  for (const file of new Set([...files.keys(), ...pack.lockfiles])) {
    if (await inspect(cwd, file)) existing.add(file);
  }
  for (const [file, content] of files) {
    signal.throwIfAborted();
    if (existing.has(file)) continue;
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content, { flag: 'wx', signal });
  }
  await manifests(pack, cwd, [...files.keys()]);
}

export async function applyWiring(cwd: string, wiring: Record<string, string>): Promise<void> {
  const entries = Object.entries(wiring);
  for (const [file] of entries) await inspect(cwd, file);
  for (const [file, content] of entries) {
    const dest = join(cwd, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
  }
}
