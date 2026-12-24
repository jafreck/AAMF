import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Spec } from '../configuration.ts';
import { path, type Plan } from '../contracts.ts';
import { packageIdentifier, templateScaffold, type LanguagePack, type ScaffoldContext } from './contract.ts';
import { language } from './index.ts';
import { manifests } from './dependencies.ts';

export { packageIdentifier, templateScaffold };

function render(spec: Spec, plan: Plan) {
  const pack: LanguagePack = language(spec, spec.target.language);
  const identifier = packageIdentifier(spec.projectName);
  const baseFiles = new Map<string, string>();
  for (const [file, text] of Object.entries(pack.scaffoldFiles)) {
    baseFiles.set(path.parse(file), text.replaceAll('{project}', identifier));
  }
  if (!baseFiles.size) throw new Error(`No scaffold files configured for ${pack.id}`);
  if (pack.gitignore.length && !baseFiles.has('.gitignore')) {
    baseFiles.set('.gitignore', `${pack.gitignore.join('\n')}\n`);
  }
  const customFiles = Object.values(spec.languages).some((entry, index) => {
    const key = Object.keys(spec.languages)[index].toLowerCase();
    return key === pack.id && entry.scaffoldFiles !== undefined;
  });
  const context: ScaffoldContext = {
    projectName: spec.projectName,
    identifier,
    units: plan.units,
    customFiles,
    baseFiles,
  };
  const { files, coupled } = pack.scaffolder ? pack.scaffolder.generate(context) : templateScaffold(context);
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
    if (location === join(cwd, file) ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`Invalid generated path: ${file}`);
    }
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
    if (coupled.has(file) && [...existing].some(item => item.endsWith(coupled.get(file)!) || pack.lockfiles.includes(item))) {
      continue;
    }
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
