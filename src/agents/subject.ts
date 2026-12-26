import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { allowsSoftScope, inScope, path, UnauthorizedEdit, type Environment } from '../contracts.ts';
import { sha256, type Request } from './roles.ts';

// An agent may fail between edits and the first Git snapshot. Include untracked files,
// link targets and modes in the retry guard without writing unaccepted blobs to Git.
export async function capture({ cwd, signal }: Environment) {
  const files = new Map<string, string>();
  async function visit(dir: string) {
    for (const item of (await readdir(join(cwd, dir))).sort()) {
      signal.throwIfAborted();
      const name = posix.join(dir, item);
      const file = join(cwd, name);
      const stat = await lstat(file);
      if (name !== '.git') path.parse(name);
      if (stat.isDirectory() && name !== '.git') {
        await visit(name);
        continue;
      }
      const hash = createHash('sha256').update(String(stat.mode)).update('\0');
      if (stat.isSymbolicLink()) hash.update(await readlink(file, { encoding: 'buffer' }));
      else if (stat.isFile() && stat.nlink === 1) {
        for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
      } else throw new Error(`Unsafe agent workspace entry: ${name}`);
      files.set(name, hash.digest('hex'));
    }
  }
  if (!(await lstat(cwd)).isDirectory()) throw new Error('Invalid agent workspace');
  await visit('');
  // The lease pointer must not change in place, but is different in every fresh checkout.
  return { files, digest: sha256(JSON.stringify([...files].filter(([name]) => name !== '.git'))) };
}

export type Subject = Awaited<ReturnType<typeof capture>>;

export function checkChanges(request: Request, before: Subject, after: Subject) {
  const names = new Set([...before.files.keys(), ...after.files.keys()]);
  const changed = [...names].filter(name => before.files.get(name) !== after.files.get(name));
  const softScope = allowsSoftScope(request.work.role, request.readOnly);
  const unauthorized = changed.filter(name =>
    name === '.git' || request.readOnly || (!softScope && !inScope(request.work.scope, name))).sort();
  if (unauthorized.length) {
    throw new UnauthorizedEdit(`Agent changed files outside assignment scope: ${unauthorized.join(', ')}`);
  }
  return changed;
}
