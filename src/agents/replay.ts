import { lstatSync } from 'node:fs';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { path, type Environment } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { contains as authorized } from './roles.ts';

const count = z.int().nonnegative().optional();
const fixture = z.strictObject({
  result: z.unknown(),
  files: z.record(path, z.string().nullable()).default({}),
  usage: z.strictObject({
    input: count, output: count, cacheRead: count, cacheWrite: count, cost: z.number().nonnegative().optional(),
  }).refine(u => u.input === undefined || (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) <= u.input).prefault({}),
});

// One work attempt can include multiple concurrent resolver assignments.
export async function loadReplay(dir: string, promptHash: string) {
  return fixture.parse(JSON.parse(await readFile(join(dir, `${promptHash}.json`), 'utf8')));
}

function contains(root: string, candidate: string) {
  const rel = relative(root, candidate);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

// Replay runs in-process on an exclusive checkout, not in the OS sandbox.
export async function applyReplay(env: Environment, spec: Spec, scope: readonly string[], files: Record<string, string | null>) {
  if (!Object.keys(files).length) return;
  if (!lstatSync(env.cwd).isDirectory()) throw new Error('Invalid replay workspace root');
  const [root, source] = await Promise.all([realpath(env.cwd), realpath(env.sourceRoot)]);
  for (const protectedPath of [source, spec.target.outputPath, spec.agents.replayDir!]) {
    const canonical = lstatSync(protectedPath, { throwIfNoEntry: false })
      ? await realpath(protectedPath) : resolve(protectedPath);
    if (contains(root, canonical) || contains(canonical, root)) throw new Error('Replay workspace overlaps protected inputs');
  }
  if (contains(root, resolve(spec.pipeline.stateDir))) throw new Error('Replay workspace contains run state');
  for (const name of Object.keys(files)) {
    env.signal.throwIfAborted();
    if (!authorized(scope, name)) throw new Error(`Replay file outside assignment scope: ${name}`);
    const parts = name.split('/');
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      const entry = lstatSync(parent, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) throw new Error(`Unsafe replay directory: ${parent}`);
      if (Object.hasOwn(files, relative(root, parent).split(sep).join('/'))) throw new Error('Conflicting replay files');
    }
    const file = join(root, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error(`Unsafe replay file: ${file}`);
  }
  for (const [name, contents] of Object.entries(files)) {
    env.signal.throwIfAborted();
    const file = join(root, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (contents === null) {
      if (entry) await unlink(file);
    } else {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, contents, { flag: entry ? 'w' : 'wx' });
    }
  }
}
