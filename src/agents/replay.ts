import { lstatSync } from 'node:fs';
import { mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Spec } from '../config.ts';
import { path, type Environment } from '../contracts.ts';
import { containsPath } from '../platform.ts';

const count = z.int().nonnegative().optional();
const fixtureSchema = z.strictObject({
  result: z.unknown(),
  files: z.record(path, z.string().nullable()).default({}),
  usage: z.strictObject({
    input: count,
    output: count,
    cacheRead: count,
    cacheWrite: count,
    cost: z.number().nonnegative().optional(),
  }).prefault({}),
});

export async function loadReplay(dir: string, key: string) {
  return fixtureSchema.parse(JSON.parse(await readFile(join(dir, `${key}.json`), 'utf8')));
}

function assertNoSymlinkSegments(root: string, relPath: string): void {
  let cursor = root;
  for (const segment of relPath.split('/')) {
    cursor = join(cursor, segment);
    const info = lstatSync(cursor, { throwIfNoEntry: false });
    if (!info) return;
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to modify symlink in replay workspace: ${relPath}`);
    }
  }
}

export async function applyReplay(
  env: Environment,
  spec: Spec,
  files: Record<string, string | null>,
): Promise<void> {
  if (!Object.keys(files).length) return;
  if (!lstatSync(env.cwd).isDirectory()) throw new Error('Invalid replay workspace root');
  const [root, source] = await Promise.all([realpath(env.cwd), realpath(env.sourceRoot)]);
  for (const protectedPath of [source, spec.target.path, spec.agents.replayDir!]) {
    const canonicalPath = lstatSync(protectedPath, { throwIfNoEntry: false })
      ? await realpath(protectedPath)
      : resolve(protectedPath);
    if (containsPath(root, canonicalPath) || containsPath(canonicalPath, root)) {
      throw new Error('Replay workspace overlaps protected inputs');
    }
  }
  if (containsPath(root, resolve(spec.stateDir))) throw new Error('Replay workspace contains run state');
  for (const [name, contents] of Object.entries(files)) {
    env.signal.throwIfAborted();
    assertNoSymlinkSegments(root, name);
    const file = join(root, name);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (contents === null) {
      if (entry) await unlink(file);
    } else {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, contents);
    }
  }
}
