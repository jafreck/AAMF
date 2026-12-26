import { createHash } from 'node:crypto';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { path, scope } from '../contracts.ts';
import { isBuildArtifact, type Pack } from '../languages/index.ts';
import { preservesPosixMode, toPosixPath } from '../platform.ts';

export type Run = (args: string[], input?: string | Buffer, index?: string) => Promise<Buffer>;
export type Tree = Map<string, string>; // path -> "<mode> <blob>"
export type Entry = { mode: string; blob: string };
export type Delta = { path: string; before: Entry | null; after: Entry | null };
export const entry = (value: string): Entry => ({ mode: value.slice(0, 6), blob: value.slice(7) });
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const emptyTrees = new Set(['sha1', 'sha256'].map(format => createHash(format).update('tree 0\0').digest('hex')));

export async function entries(run: Run, tree: string): Promise<Tree> {
  const data = await run(['ls-tree', '-rtz', tree]);
  const files: Tree = new Map();
  for (const line of utf8.decode(data).split('\0')) {
    if (!line) continue;
    const [mode, type, oid] = line.slice(0, line.indexOf('\t')).split(' ');
    const name = path.parse(line.slice(line.indexOf('\t') + 1));
    if (type === 'tree' && !emptyTrees.has(oid)) continue;
    if (type !== 'blob' || !['100644', '100755', '120000'].includes(mode) || files.has(name)) {
      throw new Error(`Unsupported Git entry: ${name} (${mode})`);
    }
    if (mode === '120000') link(name, await run(['cat-file', 'blob', oid]));
    files.set(name, `${mode} ${oid}`);
  }
  return files;
}

export function differences(a: Tree, b: Tree): string[] {
  return [...new Set([...a.keys(), ...b.keys()])].filter(name => a.get(name) !== b.get(name)).sort();
}

function assertDeliverable(pack: Pack, name: string) {
  if (isBuildArtifact(pack, name)) throw new Error(`Cannot publish build artifact: ${name}`);
}

export class PreimageConflictError extends Error {
  readonly paths: readonly string[];
  constructor(paths: readonly string[]) {
    super(`Preimage conflict: ${paths.join(', ')}`);
    this.name = 'PreimageConflictError';
    this.paths = paths;
  }
}

export function assertNoDirectoryConflict(merged: Tree) {
  // update-index silently replaces an obstructing file or subtree.
  for (const name of merged.keys()) {
    for (let dir = posix.dirname(name); dir !== '.'; dir = posix.dirname(dir)) {
      if (merged.has(dir)) throw new Error(`File/directory conflict: ${dir}`);
    }
  }
}

export function planMerge(base: Tree, delta: Tree, onto: Tree, pack: Pack): { merged: Tree; conflicts: string[] } {
  const merged = new Map(onto);
  const conflicts: string[] = [];
  for (const name of differences(base, delta)) {
    const value = delta.get(name);
    if (value === onto.get(name)) continue;
    assertDeliverable(pack, name);
    if (base.get(name) !== onto.get(name)) {
      conflicts.push(name);
      continue;
    }
    if (value) merged.set(name, value);
    else merged.delete(name);
  }
  return { merged, conflicts };
}

export interface MergeConflict {
  readonly path: string;
  readonly reason: 'content' | 'add-add' | 'modify-delete' | 'mode' | 'binary' | 'symlink';
  readonly markers?: string;
}

export interface MergeOps {
  readBlob(oid: string): Promise<Buffer>;
  writeBlob(data: Buffer): Promise<string>;
  mergeText(name: string, base: Buffer, ours: Buffer, theirs: Buffer): Promise<{ exitCode: number; stdout: Buffer }>;
}

function decodeStrictUtf8(buf: Buffer): string | undefined {
  if (buf.includes(0)) return undefined;
  try {
    return utf8.decode(buf);
  } catch {
    return undefined;
  }
}

export async function mergeTrees(
  base: Tree,
  delta: Tree,
  onto: Tree,
  pack: Pack,
  ops: MergeOps,
): Promise<{ tree: Tree; conflicts: MergeConflict[] }> {
  const { merged, conflicts: conflictPaths } = planMerge(base, delta, onto, pack);
  const conflicts: MergeConflict[] = [];
  for (const name of conflictPaths) {
    const bVal = base.get(name);
    const dVal = delta.get(name);
    const oVal = onto.get(name);
    if (!bVal && dVal && oVal) {
      conflicts.push({ path: name, reason: 'add-add' });
      continue;
    }
    if (!bVal || !dVal || !oVal) {
      conflicts.push({ path: name, reason: 'modify-delete' });
      continue;
    }
    const bEntry = entry(bVal);
    const dEntry = entry(dVal);
    const oEntry = entry(oVal);
    if (bEntry.mode === '120000' || dEntry.mode === '120000' || oEntry.mode === '120000') {
      conflicts.push({ path: name, reason: 'symlink' });
      continue;
    }
    if (dEntry.mode !== oEntry.mode) {
      conflicts.push({ path: name, reason: 'mode' });
      continue;
    }
    const [bBuf, dBuf, oBuf] = await Promise.all([
      ops.readBlob(bEntry.blob), ops.readBlob(dEntry.blob), ops.readBlob(oEntry.blob),
    ]);
    if (decodeStrictUtf8(bBuf) === undefined || decodeStrictUtf8(dBuf) === undefined || decodeStrictUtf8(oBuf) === undefined) {
      conflicts.push({ path: name, reason: 'binary' });
      continue;
    }
    const result = await ops.mergeText(name, bBuf, oBuf, dBuf);
    if (result.exitCode === 0) {
      const oid = await ops.writeBlob(result.stdout);
      merged.set(name, `${oEntry.mode} ${oid}`);
    } else {
      const markers = decodeStrictUtf8(result.stdout);
      conflicts.push(markers !== undefined ? { path: name, reason: 'content', markers } : { path: name, reason: 'binary' });
    }
  }
  assertNoDirectoryConflict(merged);
  return { tree: merged, conflicts };
}

export function compose(base: Tree, delta: Tree, onto: Tree, pack: Pack): Tree {
  const { merged, conflicts } = planMerge(base, delta, onto, pack);
  if (conflicts.length) throw new PreimageConflictError(conflicts);
  assertNoDirectoryConflict(merged);
  return merged;
}

function link(name: string, data: Buffer) {
  const raw = utf8.decode(data);
  const target = preservesPosixMode() ? raw : toPosixPath(raw);
  const resolved = posix.join(posix.dirname(name), target);
  // A ".." after a named component might traverse another link before backing up.
  const ambiguous = target.replace(/^(\.\.?\/)*/, '').split('/').slice(1).includes('..');
  if (!target || ambiguous || posix.isAbsolute(target) || resolved === '..' || resolved.startsWith('../') ||
    resolved.toLowerCase().split('/').includes('.git')) {
    throw new Error(`Symlink escapes workspace: ${name}`);
  }
  return target;
}

// Traverse the directory ourselves: git add would miss ignored files, nested
// repositories and paths hidden by a process-controlled index or attributes.
export async function snapshot(run: Run, cwd: string, base: Tree, edit?: { scope: readonly string[]; pack: Pack }) {
  const prefixes = (edit?.scope ?? []).map(value => scope.parse(value));
  const files: Tree = new Map();
  const links = new Map<string, Buffer>();
  const regular: string[] = [];
  async function walk(dir: string) {
    for (const item of await readdir(join(cwd, dir), { encoding: 'buffer' })) {
      if (!dir && item.equals(Buffer.from('.git'))) continue;
      const name = path.parse(posix.join(dir, utf8.decode(item)));
      const file = join(cwd, name);
      const stat = await lstat(file);
      if (stat.isDirectory()) await walk(name);
      else if (stat.isFile()) {
        if (stat.nlink > 1) throw new Error(`Unsupported workspace hard link: ${name}`);
        regular.push(name);
        const priorMode = base.get(name)?.slice(0, 6);
        const mode = preservesPosixMode()
          ? (stat.mode & 0o100 ? '100755' : '100644')
          : (priorMode === '100755' ? '100755' : '100644');
        files.set(name, mode);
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
    const ids = hashes.toString().trim().split(/\r?\n/);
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
  if (edit) for (const name of changed) assertDeliverable(edit.pack, name);
  // Keep denied edits (including read-only audit output) out of the object store.
  await hash(changed.filter(name => files.has(name) && !links.has(name)), true);
  for (const name of changed) {
    const data = links.get(name);
    if (data) await run(['hash-object', '-w', '--stdin'], data);
  }
  return files;
}
