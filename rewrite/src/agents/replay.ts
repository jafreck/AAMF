import { lstatSync } from 'node:fs';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { path, type Environment } from '../contracts.ts';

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
export async function applyReplay(env: Environment, readOnly: boolean, files: Record<string, string | null>) {
  if (!Object.keys(files).length) return;
  if (readOnly) throw new Error('Read-only role cannot write replay files');
  const [root, source] = await Promise.all([realpath(env.cwd), realpath(env.sourceRoot)]);
  if (contains(root, source) || contains(source, root)) {
    throw new Error('Replay workspace overlaps source');
  }
  for (const [name, contents] of Object.entries(files)) {
    env.signal.throwIfAborted();
    const parts = name.split('/');
    let parent = root;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      const entry = lstatSync(parent, { throwIfNoEntry: false });
      if (entry && !entry.isDirectory()) throw new Error(`Unsafe replay directory: ${parent}`);
      if (!entry && contents !== null) await mkdir(parent);
    }
    const file = join(root, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error(`Unsafe replay file: ${file}`);
    if (contents === null) {
      if (entry) await unlink(file);
    } else {
      await writeFile(file, contents, { flag: entry ? 'w' : 'wx' });
    }
  }
}
