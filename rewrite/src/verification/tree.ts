import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { path } from '../contracts.ts';

export async function files(root: string, exclude?: string, skip?: (name: string) => boolean, subdir = ''): Promise<string[]> {
  const dir = join(root, subdir);
  if (!(await lstat(dir)).isDirectory()) throw new Error(`Not a directory: ${dir}`);
  const names: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const name = join(subdir, entry.name);
    if (exclude && (name === '.git' || resolve(root, name) === exclude)) continue;
    if (skip?.(name)) continue;
    path.parse(name);
    if (entry.isDirectory()) names.push(...await files(root, exclude, skip, name));
    else if (entry.isFile()) names.push(name);
    else throw new Error(`Unsupported link or special file: ${name}`);
  }
  return names.sort();
}

interface Entry { name: string; mode: string; oid: Buffer }

// Reconstruct exactly what Git hashes, without trusting checkout filters or exposing
// the repository and its index to verification commands.
export async function snapshot(cwd: string, names: readonly string[], algorithm: 'sha1' | 'sha256') {
  const hash = (kind: string, bytes: Buffer) => createHash(algorithm)
    .update(`${kind} ${bytes.length}\0`).update(bytes).digest();
  const directories = new Map<string, Entry[]>([['', []]]);
  const fingerprints = new Map<string, string>();
  for (const file of names) {
    const full = join(cwd, file);
    const stat = await lstat(full);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
    const oid = hash('blob', await readFile(full));
    fingerprints.set(file, `${stat.mode}:${oid.toString('hex')}`);
    let dir = '';
    const parts = file.split('/');
    const name = parts.pop()!;
    for (const part of parts) {
      dir += `${part}/`;
      if (!directories.has(dir)) directories.set(dir, []);
    }
    directories.get(dir)!.push({ name, mode: stat.mode & 0o100 ? '100755' : '100644', oid });
  }
  // A directory sorts as "dir/" rather than "dir" (e.g. it follows "dir.js").
  for (const [dir, entries] of [...directories].reverse()) {
    const bytes = entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
      .flatMap(entry => [Buffer.from(`${entry.mode} ${entry.name.replace(/\/$/, '')}\0`), entry.oid]);
    const oid = hash('tree', Buffer.concat(bytes));
    if (dir === '') return { tree: oid.toString('hex'), fingerprints };
    const split = dir.lastIndexOf('/', dir.length - 2) + 1;
    directories.get(dir.slice(0, split))!.push({ name: dir.slice(split), mode: '40000', oid });
  }
  throw new Error('Missing tree root');
}
