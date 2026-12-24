import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { nativeDatabase, projectInputs } from '../../../src/knowledge/project.ts';

it('binds native project metadata and response files, relocating only selected compilation inputs', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const root = join(dir, 'project');
  const mirror = { root: join(dir, 'mirror'), snapshot: join(dir, 'snapshot') };
  const files = ['lib/a.c', 'lib/b.c'];
  const signal = AbortSignal.timeout(5000);
  await mkdir(join(root, 'build'), { recursive: true });
  try {
    for (const base of [root, mirror.snapshot]) {
      await mkdir(join(base, 'lib'), { recursive: true });
      for (const file of files) await writeFile(join(base, file), base === root ? 'live' : 'pinned');
    }
    const metadata = join(root, 'lib', 'package.json');
    await writeFile(metadata, '{"name":"fixture"}');
    const flags = join(root, 'build', 'flags.rsp');
    await writeFile(flags, '-DVERSION=1');
    const external = `-I${root}-sdk/include`;
    const database = JSON.stringify([
      { directory: join(root, 'build'), file: '../lib/a.c',
        arguments: ['cc', '@flags.rsp', `-I${root}/lib`, external, '-c', '../lib/a.c'] },
      { directory: root, file: 'lib/b.c', arguments: ['cc', '-c', join(root, 'lib/b.c')] },
      { directory: root, file: 'excluded.c', arguments: ['cc', '-c', 'excluded.c'] },
    ]);
    const original = join(root, 'build', 'compile_commands.json');
    await writeFile(original, database);
    const binding = await projectInputs(root, files, ['c'], signal, mirror);
    expect(await projectInputs(root, files, ['c'], signal)).toEqual(binding);
    expect(await readFile(join(mirror.root, files[0]), 'utf8')).toBe('pinned');
    expect(await readFile(join(mirror.root, 'lib/package.json'), 'utf8')).toBe('{"name":"fixture"}');
    expect(await readFile(original, 'utf8')).toBe(database);
    expect(JSON.parse(await readFile(join(mirror.root, 'compile_commands.json'), 'utf8'))).toEqual([
      { directory: join(mirror.root, 'build'), file: join(mirror.root, files[0]),
        arguments: ['cc', '-DVERSION=1', `-I${join(mirror.root, 'lib')}`, external, '-c', '../lib/a.c'] },
      { directory: mirror.root, file: join(mirror.root, files[1]), arguments: ['cc', '-c', join(mirror.root, files[1])] },
    ]);
    await writeFile(flags, '-DVERSION=2');
    const changed = await projectInputs(root, files, ['c'], signal);
    expect(changed['compile_commands.json']).not.toBe(binding['compile_commands.json']);
    await writeFile(metadata, '{"name":"changed"}');
    expect((await projectInputs(root, files, ['c'], signal))['lib/package.json']).not.toBe(binding['lib/package.json']);
    expect(await readFile(join(mirror.root, 'lib/package.json'), 'utf8')).toBe('{"name":"fixture"}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects missing, stale or degraded native inputs and symlinked project metadata', async () => {
  const root = resolve(`.fixture-${randomUUID()}`);
  const files = ['a.c', 'b.c'];
  const db = join(root, 'compile_commands.json');
  const select = () => nativeDatabase(root, ['c'], files);
  await mkdir(root);
  try {
    for (const file of files) await writeFile(join(root, file), 'int f(void);');
    expect(select).toThrow(/usable compile_commands/);
    const first = { directory: root, file: 'a.c', arguments: ['cc', '-c', 'a.c'] };
    await writeFile(db, JSON.stringify([first, {
      directory: root, file: 'b.c', arguments: ['cc', '@missing.rsp', '-c', 'b.c'],
    }]));
    expect(select).toThrow(/incomplete/i);
    await writeFile(db, JSON.stringify([first, {
      directory: join(root, 'missing'), file: '../b.c', arguments: ['cc', '-c', '../b.c'],
    }]));
    expect(select).toThrow(/incomplete/i);
    await symlink(db, join(root, 'package.json'));
    await expect(projectInputs(root, files, ['c'], AbortSignal.timeout(5000))).rejects.toThrow(/invalid index input/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
