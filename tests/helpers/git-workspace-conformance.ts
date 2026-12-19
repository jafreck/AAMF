import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { Revision } from '../../src/contracts.ts';
import type { Git } from '../../src/workspace/index.ts';

export async function checkWorkspace(git: Git, empty: Revision) {
  const edit = (base: Revision, change: (cwd: string) => Promise<unknown>) =>
    git.checkout(base, async cwd => {
      await change(cwd);
      return git.snapshot(cwd, base, ['.'], 'edit');
    });
  const base = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'one\ntwo\n'));
  const delta = await edit(base, cwd => writeFile(join(cwd, 'a'), 'new\ntwo\n'));
  const onto = await edit(base, cwd => writeFile(join(cwd, 'b'), 'independent'));
  const result = await git.compose(base, delta, onto, 'merge');
  expect(await git.changed(onto, result)).toEqual(['a']);
  const conflict = await edit(base, cwd => writeFile(join(cwd, 'a'), 'one\nnew\n'));
  await expect(git.compose(base, delta, conflict, 'bad')).rejects.toThrow(/Preimage conflict/);
  await expect(git.compose(base, delta, delta, 'already present')).resolves.toEqual(delta);
  const directory = await edit(empty, async cwd => {
    await mkdir(join(cwd, 'a'));
    await writeFile(join(cwd, 'a/file'), 'keep');
  });
  await expect(git.compose(empty, base, directory, 'bad')).rejects.toThrow(/directory conflict/);
  await expect(git.compose(empty, directory, base, 'bad')).rejects.toThrow(/directory conflict/);
  await git.pin(result);
  await git.checkAll([result]);
  await git.checkout(result, async cwd => {
    expect(await readFile(join(cwd, 'a'), 'utf8')).toBe('new\ntwo\n');
    expect(await readFile(join(cwd, 'b'), 'utf8')).toBe('independent');
    await writeFile(join(cwd, 'b'), 'mutated');
    await expect(git.snapshot(cwd, result, ['a'], 'unauthorized')).rejects.toThrow(/outside scope/);
  });
  const entries = await git.entries(result);
  expect((await git.readBlob(entries.get('b')!.blob)).toString()).toBe('independent');
  expect(await git.delta(onto, result)).toMatchObject([{ path: 'a', after: entries.get('a') }]);
  expect(await git.diff(onto, result, ['a'])).toContain('+new');
  expect(await git.diff(onto, result, ['b'])).toBe('');
  return { onto, result };
}
