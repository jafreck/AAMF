import { lstat, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { applyPatch, parsePatch } from 'diff';

function patchPath(value: string | null | undefined, prefix: string): string | undefined {
  if (value === '/dev/null') return;
  const path = value?.startsWith(prefix) ? value.slice(prefix.length) : undefined;
  if (!path || path.includes('\\') || path.split('/').some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase()))) {
    throw new Error(`Unsupported fake patch path: ${value}`);
  }
  return path;
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    return undefined;
  }
}

export async function applyFakeWorkspacePatch(root: string, text: string): Promise<void> {
  const changes = parsePatch(text);
  if (changes.length === 0) throw new Error('Empty fake patch');
  const edits = new Map<string, string | undefined>();
  for (const change of changes) {
    const oldPath = patchPath(change.oldFileName, 'a/');
    const newPath = patchPath(change.newFileName, 'b/');
    const path = oldPath ?? newPath;
    if (!path || (oldPath && newPath && oldPath !== newPath) || change.hunks.length === 0) {
      throw new Error('Fake workspace only supports unified text additions, edits, and deletions');
    }
    let target = root;
    for (const part of path.split('/')) {
      target = join(target, part);
      if ((await statIfPresent(target))?.isSymbolicLink()) throw new Error(`Fake patch crosses a symlink: ${path}`);
    }
    if (edits.has(target)) throw new Error(`Duplicate fake patch path: ${path}`);
    const stat = await statIfPresent(target);
    if (oldPath ? !stat?.isFile() : stat !== undefined) throw new Error(`Fake patch preimage differs: ${path}`);
    const before = oldPath ? await readFile(target, 'utf8') : '';
    const after = applyPatch(before, change, { fuzzFactor: 0 });
    if (after === false || (!newPath && after !== '')) throw new Error(`Fake patch does not apply: ${path}`);
    edits.set(target, newPath ? after : undefined);
  }
  for (const [path, content] of edits) {
    if (content === undefined) await unlink(path);
    else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    }
  }
}
