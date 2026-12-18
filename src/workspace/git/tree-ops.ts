/**
 * Isolated temporary-index Git tree, diff, blob, and in-memory 3-way merge operations.
 *
 * @module workspace/git/tree-ops
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readlink, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { bestEffortCleanup } from '../../util/error-policy.js';
import { ensureDir } from '../../util/fs.js';
import {
  ZERO_OID_SHA1,
  type ExcludeMatcher,
  type MergeTreesResult,
  type TreeDiffEntry,
  type TreeEntry,
} from './receipts.js';

export const MAX_TREE_CACHE = 2048;
export const MAX_BLOB_CACHE = 1024;
export const MAX_CACHED_BLOB_BYTES = 262_144;

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.size >= maxSize && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function toPosixPath(p: string): string {
  return p.split(sep).join('/');
}

function compareGitTreeEntry(
  a: { readonly name: string; readonly isDir: boolean },
  b: { readonly name: string; readonly isDir: boolean },
): number {
  const ba = Buffer.from(a.name, 'utf-8');
  const bb = Buffer.from(b.name, 'utf-8');
  const len = Math.min(ba.length, bb.length);
  for (let i = 0; i < len; i++) {
    if (ba[i]! !== bb[i]!) return ba[i]! - bb[i]!;
  }
  const ca = ba.length > len ? ba[len]! : (a.isDir ? 0x2f : 0);
  const cb = bb.length > len ? bb[len]! : (b.isDir ? 0x2f : 0);
  return ca - cb;
}

export function compareGitTreePaths(a: string, b: string): number {
  const pa = a.split('/');
  const pb = b.split('/');
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const aIsDir = i < pa.length - 1;
    const bIsDir = i < pb.length - 1;
    if (pa[i] === pb[i] && aIsDir === bIsDir) continue;
    return compareGitTreeEntry({ name: pa[i]!, isDir: aIsDir }, { name: pb[i]!, isDir: bIsDir });
  }
  return pa.length - pb.length;
}

function modeCategory(mode: string): 'symlink' | 'gitlink' | 'file' {
  if (mode === '120000') return 'symlink';
  if (mode === '160000') return 'gitlink';
  return 'file';
}

export function diffTreeEntriesInMemory(
  base: ReadonlyMap<string, TreeEntry>,
  target: ReadonlyMap<string, TreeEntry>,
  zeroOid = ZERO_OID_SHA1,
): TreeDiffEntry[] {
  const results: TreeDiffEntry[] = [];
  for (const [path, baseEntry] of base) {
    const targetEntry = target.get(path);
    if (!targetEntry) {
      results.push({
        path,
        status: 'D',
        oldMode: baseEntry.mode,
        newMode: '000000',
        oldOid: baseEntry.oid,
        newOid: zeroOid,
      });
    } else if (baseEntry.mode !== targetEntry.mode || baseEntry.oid !== targetEntry.oid) {
      const status = modeCategory(baseEntry.mode) !== modeCategory(targetEntry.mode) ? 'T' : 'M';
      results.push({
        path,
        status,
        oldMode: baseEntry.mode,
        newMode: targetEntry.mode,
        oldOid: baseEntry.oid,
        newOid: targetEntry.oid,
      });
    }
  }
  for (const [path, targetEntry] of target) {
    if (!base.has(path)) {
      results.push({
        path,
        status: 'A',
        oldMode: '000000',
        newMode: targetEntry.mode,
        oldOid: zeroOid,
        newOid: targetEntry.oid,
      });
    }
  }
  results.sort((a, b) => compareGitTreePaths(a.path, b.path));
  return results;
}

export function entriesFingerprint(entries: ReadonlyMap<string, TreeEntry>): string {
  const sortedPaths = [...entries.keys()].sort();
  const lines: string[] = [];
  for (const path of sortedPaths) {
    const entry = entries.get(path)!;
    lines.push(`${entry.mode} ${entry.oid}\t${path}\0`);
  }
  return lines.join('');
}

export interface GitTreeHost {
  readonly stateDir: string;
  readonly treeEntriesCache: Map<string, ReadonlyMap<string, TreeEntry>>;
  readonly entriesToTreeCache: Map<string, string>;
  readonly blobCache: Map<string, Buffer>;
  ensureRepository(): Promise<string>;
  getEmptyTreeOid(): Promise<string>;
  runGit(
    args: readonly string[],
    options?: { readonly stdin?: string; readonly env?: Record<string, string>; readonly rejectStderr?: boolean },
  ): Promise<string>;
  runGitBuffer(args: readonly string[]): Promise<Buffer>;
}

export async function writeTreeFromDirOp(
  host: GitTreeHost,
  dir: string,
  excludeMatcher?: ExcludeMatcher,
): Promise<string> {
  await host.ensureRepository();
  const absDir = resolve(dir);
  const collected: Array<{ relPosix: string; absPath: string; mode: string; isSymlink: boolean }> = [];

  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current);
    entries.sort();
    for (const name of entries) {
      if (name === '.git') continue;
      const absPath = join(current, name);
      const relPosix = toPosixPath(relative(absDir, absPath));
      const st = await lstat(absPath);
      if (st.isDirectory()) {
        if (excludeMatcher?.(relPosix, true)) continue;
        await walk(absPath);
      } else if (st.isSymbolicLink()) {
        if (excludeMatcher?.(relPosix, false)) continue;
        collected.push({ relPosix, absPath, mode: '120000', isSymlink: true });
      } else if (st.isFile()) {
        if (excludeMatcher?.(relPosix, false)) continue;
        const mode = (st.mode & 0o111) !== 0 ? '100755' : '100644';
        collected.push({ relPosix, absPath, mode, isSymlink: false });
      }
    }
  };

  await walk(absDir);
  if (collected.length === 0) {
    return host.getEmptyTreeOid();
  }

  const entries = new Map<string, TreeEntry>();
  const regularFiles = collected.filter((c) => !c.isSymlink);
  const symlinks = collected.filter((c) => c.isSymlink);

  // Batch-hash regular files when paths contain no newlines.
  const canBatch = regularFiles.length > 0 && regularFiles.every((f) => !f.absPath.includes('\n'));
  if (canBatch) {
    const stdin = regularFiles.map((f) => f.absPath).join('\n') + '\n';
    const hashes = (await host.runGit(['hash-object', '-w', '--stdin-paths'], { stdin }))
      .trimEnd()
      .split('\n');
    for (let i = 0; i < regularFiles.length; i++) {
      const file = regularFiles[i]!;
      const oid = hashes[i]!.trim();
      entries.set(file.relPosix, { mode: file.mode, oid });
    }
  } else {
    for (const file of regularFiles) {
      const oid = (await host.runGit(['hash-object', '-w', '--', file.absPath])).trim();
      entries.set(file.relPosix, { mode: file.mode, oid });
    }
  }

  for (const sym of symlinks) {
    const target = await readlink(sym.absPath);
    const oid = (await host.runGit(['hash-object', '-w', '--stdin'], { stdin: target })).trim();
    entries.set(sym.relPosix, { mode: '120000', oid });
  }

  return buildTreeFromEntriesOp(host, entries);
}

export async function readTreeEntriesOp(
  host: GitTreeHost,
  treeOid: string,
): Promise<Map<string, TreeEntry>> {
  await host.ensureRepository();
  const cached = host.treeEntriesCache.get(treeOid);
  if (cached !== undefined) {
    return new Map(cached);
  }
  const out = await host.runGit(['ls-tree', '-r', '-z', treeOid]);
  const map = new Map<string, TreeEntry>();
  if (out.length === 0) {
    setBounded(host.treeEntriesCache, treeOid, new Map(), MAX_TREE_CACHE);
    return map;
  }
  for (const record of out.split('\0')) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(' ');
    const mode = meta[0]!;
    const oid = meta[2]!;
    const path = record.slice(tabIdx + 1);
    map.set(path, { mode, oid });
  }
  setBounded(host.treeEntriesCache, treeOid, new Map(map), MAX_TREE_CACHE);
  return map;
}

export async function buildTreeFromEntriesOp(
  host: GitTreeHost,
  entries: ReadonlyMap<string, TreeEntry>,
): Promise<string> {
  await host.ensureRepository();
  if (entries.size === 0) {
    return host.getEmptyTreeOid();
  }

  const fp = entriesFingerprint(entries);
  const cachedTree = host.entriesToTreeCache.get(fp);
  if (cachedTree !== undefined) {
    return cachedTree;
  }

  const tmpIndex = join(host.stateDir, 'git-tmp', `index-${randomUUID()}`);
  await ensureDir(dirname(tmpIndex));
  try {
    await host.runGit(['update-index', '-z', '--index-info'], {
      stdin: fp,
      env: { GIT_INDEX_FILE: tmpIndex },
    });
    const treeOid = (await host.runGit(['write-tree'], { env: { GIT_INDEX_FILE: tmpIndex } })).trim();
    setBounded(host.entriesToTreeCache, fp, treeOid, MAX_TREE_CACHE);
    setBounded(host.treeEntriesCache, treeOid, new Map(entries), MAX_TREE_CACHE);
    return treeOid;
  } finally {
    await bestEffortCleanup(`remove temporary git index ${tmpIndex}`, () => rm(tmpIndex, { force: true }));
  }
}

export async function materializeTreeToDirOp(
  host: GitTreeHost,
  treeOid: string,
  dir: string,
  previousTreeOid?: string,
): Promise<void> {
  await host.ensureRepository();
  const absDir = resolve(dir);
  await mkdir(absDir, { recursive: true });
  if (!(await lstat(absDir)).isDirectory()) throw new Error(`Not a private checkout directory: ${absDir}`);

  const tmpIndex = join(host.stateDir, 'git-tmp', `index-${randomUUID()}`);
  await ensureDir(dirname(tmpIndex));
  try {
    const env = { GIT_INDEX_FILE: tmpIndex };
    if (previousTreeOid !== undefined) {
      if (await tryIncrementalMaterialization(host, absDir, previousTreeOid, treeOid, env)) return;
      await rm(tmpIndex, { force: true });
    }

    for (const entry of await readdir(absDir)) {
      if (entry === '.git') continue;
      await rm(join(absDir, entry), { recursive: true, force: true });
    }

    if (treeOid === await host.getEmptyTreeOid()) return;
    await host.runGit(['read-tree', treeOid], { env });
    await host.runGit(['checkout-index', '-a', '-f', `--prefix=${absDir}${sep}`], { env });
  } finally {
    await bestEffortCleanup(`remove temporary git index ${tmpIndex}`, () => rm(tmpIndex, { force: true }));
    await bestEffortCleanup(`remove temporary git index lock ${tmpIndex}`, () => rm(`${tmpIndex}.lock`, { force: true }));
  }
}

async function tryIncrementalMaterialization(
  host: GitTreeHost,
  dir: string,
  previous: string,
  target: string,
  env: Record<string, string>,
): Promise<boolean> {
  const oldEntries = await readTreeEntriesOp(host, previous);
  const nextEntries = previous === target ? oldEntries : await readTreeEntriesOp(host, target);
  const paths = new Set([...oldEntries.keys(), ...nextEntries.keys()]);
  // Do not preserve files with checkout conversions or submodule directories. Git's
  // stat refresh compares normalized files and clean does not enter tracked gitlinks.
  // Its line-oriented refresh status also cannot encode names containing a newline.
  for (const entries of [oldEntries, nextEntries]) {
    for (const [path, entry] of entries) {
      if ((entry.mode !== '100644' && entry.mode !== '100755')
        || path.split('/').at(-1)?.toLowerCase() === '.gitattributes'
        || path.includes('\n')) return false;
    }
  }
  const casePaths = new Map<string, string>();
  for (const path of paths) {
    let prefix = '';
    for (const segment of path.split('/')) {
      prefix += `/${segment}`;
      const key = prefix.normalize('NFC').toLowerCase();
      const existing = casePaths.get(key);
      if (existing !== undefined && existing !== prefix) return false;
      casePaths.set(key, prefix);
    }
  }
  const config = ['-c', 'core.bare=false', '-c', 'core.sparseCheckout=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.fileMode=true', '-c', 'core.ignoreStat=false', '-c', 'core.splitIndex=false',
    '-c', 'core.untrackedCache=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default',
    '-c', 'submodule.recurse=false'];
  const run = (args: readonly string[], stdin?: string) =>
    host.runGit(['-C', dir, `--work-tree=${dir}`, ...config, ...args], {
      env, rejectStderr: true, ...(stdin === undefined ? {} : { stdin }),
    });
  const autocrlf = (await run(['config', '--type=bool-or-str', '--default=false', '--get', 'core.autocrlf'])).trim().toLowerCase();
  if (autocrlf === 'true' || autocrlf === 'input') return false;
  if (autocrlf !== 'false') throw new Error(`Invalid Git core.autocrlf setting: ${JSON.stringify(autocrlf)}`);
  // Seed a new index instead of trusting HEAD, the lease's index/stat flags, or an absent index.
  await run(['read-tree', previous]);
  if (paths.size && await run(['check-attr', '--cached', '--all', '-z', '--stdin'], `${[...paths].join('\0')}\0`)) {
    return false;
  }
  await run(['clean', '-ffdx']);
  try {
    await run(['update-index', '--refresh']);
  } catch (error) {
    if (await isDirtyRefresh(error, dir, oldEntries, run)) return false;
    throw error;
  }
  if (previous !== target) await run(['read-tree', '-m', '-u', previous, target]);
  return true;
}

async function isDirtyRefresh(
  error: unknown,
  dir: string,
  entries: ReadonlyMap<string, TreeEntry>,
  run: (args: readonly string[]) => Promise<string>,
): Promise<boolean> {
  if (!error || typeof error !== 'object') return false;
  const result = error as { code?: number; stdout?: string; stderr?: string };
  if (result.code !== 1 || result.stderr !== '' || !result.stdout?.endsWith('\n')) return false;
  const suffix = ': needs update';
  const paths = result.stdout.slice(0, -1).split('\n').map(line => line.endsWith(suffix) ? line.slice(0, -suffix.length) : '');
  if (paths.some(path => !entries.has(path))) return false;

  // Git can report stat/read failures as "modified" with the same status as a dirty file.
  // Corroborate every reported path, and do not follow a replacement symlink.
  const regular = new Map<string, string>();
  for (const path of paths) {
    const segments = path.split('/');
    let statPath = dir;
    for (const [index, segment] of segments.entries()) {
      statPath = join(statPath, segment);
      let info;
      try {
        info = await lstat(statPath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') break;
        throw err;
      }
      if (index < segments.length - 1) {
        if (!info.isDirectory()) break;
      } else if (info.isFile()) {
        regular.set(path, info.mode & 0o100 ? '100755' : '100644');
      }
    }
  }
  const files = [...regular];
  for (let offset = 0; offset < files.length; offset += 32) {
    const batch = files.slice(offset, offset + 32);
    const hashes = (await run(['hash-object', '--no-filters', '--', ...batch.map(([path]) => path)])).trim().split('\n');
    if (hashes.length !== batch.length || !batch.every(([path, mode], index) => {
      const entry = entries.get(path)!;
      const oid = hashes[index]!;
      return oid.length === entry.oid.length && /^[0-9a-f]+$/.test(oid) && (entry.oid !== oid || entry.mode !== mode);
    })) return false;
  }
  return true;
}

export async function diffTreesOp(
  host: GitTreeHost,
  baseTree: string,
  targetTree: string,
): Promise<TreeDiffEntry[]> {
  await host.ensureRepository();
  if (baseTree === targetTree) return [];
  const baseEntries = host.treeEntriesCache.get(baseTree);
  const targetEntries = host.treeEntriesCache.get(targetTree);
  if (baseEntries !== undefined && targetEntries !== undefined) {
    return diffTreeEntriesInMemory(baseEntries, targetEntries, '0'.repeat(baseTree.length));
  }
  const out = await host.runGit(['diff-tree', '-r', '-z', '--no-renames', baseTree, targetTree]);
  if (out.length === 0) return [];

  const parts = out.split('\0');
  const results: TreeDiffEntry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const header = parts[i]!;
    const path = parts[i + 1]!;
    if (!header.startsWith(':')) continue;
    const fields = header.slice(1).split(' ');
    const oldMode = fields[0]!;
    const newMode = fields[1]!;
    const oldOid = fields[2]!;
    const newOid = fields[3]!;
    const status = fields[4]![0] as TreeDiffEntry['status'];
    results.push({ path, status, oldMode, newMode, oldOid, newOid });
  }
  return results;
}

export async function diffTreesPatchOp(
  host: GitTreeHost,
  baseTree: string,
  targetTree: string,
  paths?: readonly string[],
  maxChars = 16_000,
): Promise<string> {
  await host.ensureRepository();
  if (baseTree === targetTree) return '';
  const args = ['diff-tree', '-p', '--no-renames', '-U3', baseTree, targetTree];
  if (paths && paths.length > 0) {
    args.push('--', ...paths);
  }
  const out = await host.runGit(args);
  if (out.length <= maxChars) return out;
  return `${out.slice(0, maxChars)}\n... [truncated ${out.length - maxChars} chars]`;
}

export async function loadBlobBytesOp(host: GitTreeHost, blobOid: string): Promise<Buffer> {
  const gitDir = await host.ensureRepository();
  const cached = host.blobCache.get(blobOid);
  if (cached !== undefined) return cached;
  const bytes = await host.runGitBuffer([`--git-dir=${gitDir}`, 'cat-file', 'blob', blobOid]);
  if (bytes.length <= MAX_CACHED_BLOB_BYTES) {
    setBounded(host.blobCache, blobOid, bytes, MAX_BLOB_CACHE);
  }
  return bytes;
}

export async function mergeTreesOp(
  host: GitTreeHost,
  baseTreeOid: string,
  oursTreeOid: string,
  theirsTreeOid: string,
): Promise<MergeTreesResult> {
  await host.ensureRepository();
  if (oursTreeOid === baseTreeOid) {
    return { clean: true, treeOid: theirsTreeOid, conflictedPaths: [] };
  }
  if (theirsTreeOid === baseTreeOid || oursTreeOid === theirsTreeOid) {
    return { clean: true, treeOid: oursTreeOid, conflictedPaths: [] };
  }

  try {
    const stdout = await host.runGit([
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      `--merge-base=${baseTreeOid}`,
      oursTreeOid,
      theirsTreeOid,
    ]);
    const treeOid = stdout.split('\0')[0]?.trim();
    if (!treeOid) {
      throw new Error('git merge-tree returned an empty tree OID');
    }
    return { clean: true, treeOid, conflictedPaths: [] };
  } catch (err) {
    const execErr = err as { code?: number | string; stdout?: string };
    if (execErr.code === 1 && typeof execErr.stdout === 'string') {
      const parts = execErr.stdout.split('\0').filter((s) => s.length > 0);
      const conflictedPaths = [...new Set(parts.slice(1))].sort();
      return { clean: false, conflictedPaths };
    }
    throw err;
  }
}
