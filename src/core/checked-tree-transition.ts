import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

export interface FileImage {
  mode: '100644' | '100755' | '120000';
  sha: string;
}

const same = (a?: FileImage, b?: FileImage) => a?.mode === b?.mode && a?.sha === b?.sha;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

async function imageOf(path: string): Promise<FileImage | undefined> {
  const stat = await fs.lstat(path).catch(error => { if (!missing(error)) throw error; });
  if (!stat || stat.isDirectory()) return undefined;
  if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error(`Unsupported entry in checked transition: ${path}`);
  const mode = stat.isSymbolicLink() ? '120000' : (stat.mode & 0o111) ? '100755' : '100644';
  const bytes = stat.isSymbolicLink() ? await fs.readlink(path, { encoding: 'buffer' }) : await fs.readFile(path);
  return { mode, sha: createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') };
}

async function ensureDirs(root: string, directory: string): Promise<void> {
  let path = root;
  for (const part of relative(root, directory).split(/[\\/]/).filter(Boolean)) {
    path = join(path, part);
    await fs.mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
    if (!(await fs.lstat(path)).isDirectory()) throw new Error(`Unsafe transition directory: ${path}`);
  }

}

async function installWithoutReplacement(source: string, dest: string): Promise<void> {
  // macOS link(2) follows source symlinks; symlink(2) installs the bytes without replacement.
  if ((await fs.lstat(source)).isSymbolicLink()) await fs.symlink(await fs.readlink(source, { encoding: 'buffer' }), dest);
  else await fs.link(source, dest);
}

/**
 * The caller owns a durable, unique operation ID and holds the target lock.
 * Moving the destination to a private slot takes custody of what was ACTUALLY
 * there (including an editor's racing save). Installing with link(), not rename(),
 * never displaces a newly arrived file. Both directions use the same slots.
 */
export async function transitionFiles(options: {
  root: string;
  storage: string;
  operationId: string;
  before: ReadonlyMap<string, FileImage>;
  after: ReadonlyMap<string, FileImage>;
  live: ReadonlyMap<string, FileImage>;
  readBlob: (sha: string) => Promise<Buffer>;
  verify: () => Promise<boolean>;
}): Promise<void> {
  const { root, storage, operationId, before, after, live } = options;
  if (!/^[a-f0-9-]{36,64}$/.test(operationId)) throw new Error('Invalid journaled filesystem transition ID');
  const dir = join(storage, 'target-handoffs', operationId);
  await ensureDirs(storage, dir);
  if ((await fs.stat(dir)).dev !== (await fs.stat(root)).dev) {
    throw new Error('Checked target transitions require state and target on the same filesystem. Restore a co-located backup before resuming; no target files were changed.');
  }
  const slot = (path: string, image: FileImage) => join(dir, `${createHash('sha256').update(path).digest('hex')}-${image.mode}-${image.sha}`);
  const changed: string[] = [];
  const fail = (path: string): never => { throw new Error(
    `Unexpected user edits to ${path}. Files were preserved; inspect the target and displaced images in ${dir}. ` +
    'Back up both copies. Move any conflicting displaced file out of that directory, restore the journaled preimage in the target, then retry --resume.',
  ); };
  for (const path of new Set([...before.keys(), ...after.keys(), ...live.keys()])) {
    const a = before.get(path), b = after.get(path), actual = live.get(path);
    if (same(a, b)) { if (!same(a, actual)) fail(path); continue; }
    let inCustody = false;
    for (const endpoint of [a, b]) {
      if (!endpoint) continue;
      const held = await imageOf(slot(path, endpoint));
      if (!held) continue;
      if (!same(held, endpoint)) fail(path);
      inCustody = true;
    }
    if (!same(actual, a) && !same(actual, b) && !(inCustody && !actual)) fail(path);
    changed.push(path);
  }
  // Remove leaves before creating parents/children of a different shape.
  changed.sort((a, b) => Number(after.has(a)) - Number(after.has(b)));
  for (const path of changed) {
    const a = before.get(path), b = after.get(path), dest = join(root, path);
    if (same(live.get(path), b)) continue;
    await ensureDirs(root, dirname(dest));
    const prepared = join(dir, 'prepared');
    if (b) {
      await fs.rm(prepared, { force: true });
      const bytes = await options.readBlob(b.sha);
      if (b.mode === '120000') await fs.symlink(bytes, prepared);
      else {
        await fs.writeFile(prepared, bytes, { flag: 'wx' });
        await fs.chmod(prepared, b.mode === '100755' ? 0o755 : 0o644);
      }
    }
    if (a && live.has(path)) {
      const held = slot(path, a);
      if (await imageOf(held)) fail(path); // never overwrite a displaced inode
      await fs.rename(dest, held);
      if (!same(await imageOf(held), a)) {
        // Put the operator's file back only if nobody filled the name meanwhile.
        await installWithoutReplacement(held, dest).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'EEXIST') throw error; });
        fail(path);
      }
    }
    if (b) {
      const st = await fs.lstat(dest).catch(error => { if (!missing(error)) throw error; });
      if (st?.isDirectory()) await fs.rmdir(dest); // never recursively delete operator files
      await installWithoutReplacement(prepared, dest).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') fail(path);
        throw error;
      });
    }
  }
  if (!await options.verify()) fail(root);
  // A writer may still hold an open descriptor to a displaced inode. Retain it
  // in the operation directory; no final check + unlink can close that race.
  for (const path of changed) {
    for (const endpoint of [before.get(path), after.get(path)]) {
      if (!endpoint) continue;
      const held = await imageOf(slot(path, endpoint));
      if (held && !same(held, endpoint)) fail(path);
    }
  }
  await fs.rm(join(dir, 'prepared'), { force: true });
  await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOTEMPTY') throw error; });
}
