import { chmod, lstat, mkdir, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { path, scope } from '../contracts.ts';

export type Run = (args: string[], input?: string | Buffer, index?: string) => Promise<Buffer>;
export type Tree = Map<string, string>; // path -> "<mode> <blob>"
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function entries(run: Run, tree: string): Promise<Tree> {
  const data = await run(['ls-tree', '-rz', tree]);
  const files: Tree = new Map();
  for (const line of utf8.decode(data).split('\0')) {
    if (!line) continue;
    const [mode, type, oid] = line.slice(0, line.indexOf('\t')).split(' ');
    const name = path.parse(line.slice(line.indexOf('\t') + 1));
    if (type !== 'blob' || !['100644', '100755', '120000'].includes(mode)) {
      throw new Error(`Unsupported Git entry: ${name} (${mode})`);
    }
    files.set(name, `${mode} ${oid}`);
  }
  return files;
}

export function differences(a: Tree, b: Tree): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).sort();
}

export function compose(base: Tree, delta: Tree, onto: Tree): Tree {
  const merged = new Map(onto);
  for (const name of differences(base, delta)) {
    if (base.get(name) !== onto.get(name)) throw new Error(`Preimage conflict: ${name}`);
    const value = delta.get(name);
    if (value) merged.set(name, value);
    else merged.delete(name);
  }
  // update-index silently replaces an obstructing file or subtree.
  for (const name of merged.keys()) {
    for (let dir = posix.dirname(name); dir !== '.'; dir = posix.dirname(dir)) {
      if (merged.has(dir)) throw new Error(`File/directory conflict: ${dir}`);
    }
  }
  return merged;
}

function link(name: string, data: Buffer) {
  const target = utf8.decode(data);
  const resolved = posix.join(posix.dirname(name), target);
  // A ".." after a named component might traverse another link before backing up.
  const ambiguous = target.replace(/^(\.\.?\/)*/, '').split('/').slice(1).includes('..');
  if (!target || ambiguous || posix.isAbsolute(target) || resolved === '..' || resolved.startsWith('../')) {
    throw new Error(`Symlink escapes workspace: ${name}`);
  }
  return target;
}

// Read raw blobs rather than invoking checkout filters, EOL conversion, or hooks.
export async function materialize(run: Run, files: Tree, cwd: string) {
  const links = new Map<string, string>();
  const rows = [...files];
  for (let start = 0; start < rows.length; start += 128) {
    const batch = rows.slice(start, start + 128);
    const input = batch.map(([, entry]) => entry.slice(7) + '\n').join('');
    const data = await run(['cat-file', '--batch'], input);
    let offset = 0;
    for (const [name, entry] of batch) {
      const end = data.indexOf(10, offset);
      const [oid, type, bytes] = data.toString('ascii', offset, end).split(' ');
      if (type !== 'blob' || oid !== entry.slice(7)) throw new Error(`Missing blob: ${name}`);
      const blob = data.subarray(end + 1, end + 1 + Number(bytes));
      offset = end + 2 + Number(bytes);
      const file = join(cwd, name);
      await mkdir(dirname(file), { recursive: true });
      if (entry.startsWith('120000')) links.set(file, link(name, blob));
      else {
        await writeFile(file, blob, { flag: 'wx' });
        if (entry.startsWith('100755')) await chmod(file, 0o755);
      }
    }
  }
  // Never follow a link while populating the directory, even on case-folding filesystems.
  for (const [file, target] of links) await symlink(target, file);
}

// Traverse the directory ourselves: git add would miss ignored files, nested
// repositories and paths hidden by a process-controlled index or attributes.
export async function snapshot(run: Run, cwd: string, base: Tree, allowed: readonly string[]) {
  const prefixes = allowed.map(value => scope.parse(value));
  const files: Tree = new Map();
  const links = new Map<string, Buffer>();
  const regular: string[] = [];
  async function walk(dir: string) {
    for (const item of await readdir(join(cwd, dir), { encoding: 'buffer' })) {
      const name = path.parse(posix.join(dir, utf8.decode(item)));
      const file = join(cwd, name);
      const stat = await lstat(file);
      if (stat.isDirectory()) await walk(name);
      else if (stat.isFile()) {
        regular.push(name);
        files.set(name, stat.mode & 0o100 ? '100755' : '100644');
      } else if (stat.isSymbolicLink()) {
        const data = await readlink(file, { encoding: 'buffer' });
        link(name, data);
        links.set(name, data);
        const oid = await run(['hash-object', '--stdin'], data);
        files.set(name, `120000 ${oid.toString().trim()}`);
      } else throw new Error(`Unsupported workspace file: ${name}`);
    }
  }
  async function hash(names: string[], write: boolean) {
    if (!names.length) return;
    const paths = names.map(name => join(cwd, name) + '\n').join('');
    const hashes = await run(['hash-object', ...(write ? ['-w'] : []), '--no-filters', '--stdin-paths'], paths);
    const ids = hashes.toString().trim().split('\n');
    if (ids.length !== names.length) throw new Error('Unexpected Git hash count');
    names.forEach((name, i) => {
      if (!write) files.set(name, `${files.get(name)} ${ids[i]}`);
      else if (files.get(name)!.slice(7) !== ids[i]) throw new Error(`File changed during snapshot: ${name}`);
    });
  }
  if (!(await lstat(cwd)).isDirectory()) throw new Error('Invalid workspace root');
  await walk('');
  await hash(regular, false);
  const changed = differences(base, files);
  const outside = changed.filter(name =>
    !prefixes.some(prefix => prefix === '.' || name === prefix || name.startsWith(prefix + '/')));
  if (outside.length) throw new Error(`Changes outside scope: ${outside.join(', ')}`);
  if (!changed.length) return base;
  // Keep denied edits (including read-only audit output) out of the object store.
  await hash(changed.filter(name => files.has(name) && !links.has(name)), true);
  for (const name of changed) {
    const data = links.get(name);
    if (data) await run(['hash-object', '-w', '--stdin'], data);
  }
  return files;
}
