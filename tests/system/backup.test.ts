import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { backup, restore } from '../../src/backup.ts';
import { schema } from '../../src/spec.ts';
import { accept } from '../../src/state/accept.ts';
import { objects, required } from '../../src/state/identity.ts';
import { backupSource } from '../../src/state/operator.ts';
import { claim, finish, open } from '../../src/state/schema.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';
import { lock, openGit } from '../../src/workspace/index.ts';

test('backs up SQLite WAL facts and only their Git holders, restoring a checked run into empty roots', async () => {
  const root = await mkdtemp(resolve('.backup-test-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const target = join(root, 'target');
  const directory = join(root, 'archive');
  const spec = schema.parse({
    projectName: 'backup', source: { path: join(root, 'source'), language: 'c' },
    target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state },
  });
  const manifest = JSON.stringify({ files: ['src.c'] });
  const fingerprint = createHash('sha256').update(manifest).digest('hex');
  const baseline = JSON.stringify([['expected', 'YWJj']]);
  const database = join(state, 'run.db');
  await mkdir(state);
  const db = open(database);
  const writer = claim(db, spec);
  await using git = await openGit(spec, writer.runId);
  const initial = await git.initial();
  const rev = await git.checkout(initial, async cwd => {
    await writeFile(join(cwd, 'file'), 'retained');
    return git.snapshot(cwd, initial, ['file'], 'init');
  });
  await git.pin(initial);
  await git.pin(rev);
  const job = begin(writer, { stage: 0, name: 'init', policy: 'init', stream: 'head', scope: [], dependencies: [] });
  recordCandidate(writer, job, rev, rev);
  accept(writer, job, { boundary: 'init', disposition: 'administrative', source: { fingerprint, manifest, baseline } });
  finish(writer, 'paused');
  const release = await lock(spec);
  try {
    await expect(backup(spec, directory)).rejects.toThrow(/locked/);
  } finally {
    await release();
  }
  try {
    await backup(spec, directory);
  } finally {
    db.close();
  }
  await expect(restore(spec, directory)).rejects.toThrow(/empty/);
  await rm(state, { recursive: true });
  await rm(target, { recursive: true });
  const bundle = join(directory, 'git.bundle');
  const good = await readFile(bundle);
  await appendFile(bundle, 'corrupt');
  await expect(restore(spec, directory)).rejects.toThrow(/digest/);
  expect(await readdir(target)).toEqual([]);
  expect(await readdir(state)).toEqual(['run.lock']);
  await writeFile(bundle, good);
  await restore(spec, directory);
  using restored = open(database);
  const resumed = claim(restored, spec);
  expect(resumed.runId).toEqual(writer.runId);
  expect(required(restored)).toMatchObject(rev);
  expect(backupSource(restored)).toMatchObject({ manifest, fingerprint, baseline });
  await using reopened = await openGit(spec, resumed.runId);
  await reopened.checkAll(objects(restored));
  await expect(reopened.check(initial)).rejects.toThrow(/pin/);
  expect(execFileSync('git', ['-C', target, 'show', `${rev.commit}:file`], { encoding: 'utf8' })).toEqual('retained');
  expect(await readdir(target)).toEqual(['.git']);
});
