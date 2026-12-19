import { execFileSync, spawnSync } from 'node:child_process';
import { access, chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Revision } from '../src/contracts.ts';
import { schema, type Spec } from '../src/spec.ts';
import { lock, openGit, type Git } from '../src/workspace/index.ts';

let root: string, target: string, spec: Spec, git: Git, empty: Revision;
const cli = (...args: string[]) => execFileSync('git', ['-C', target, ...args], { encoding: 'utf8' }).trim();
const edit = (base: Revision, change: (cwd: string) => Promise<unknown>) =>
  git.checkout(base, async cwd => {
    await change(cwd);
    return git.snapshot(cwd, base, ['.'], 'edit');
  });

beforeEach(async () => {
  root = await mkdtemp(resolve('.git-test-'));
  target = join(root, 'target');
  spec = schema.parse({
    projectName: 'workspace', source: { path: root, language: 'c' }, target: { outputPath: target, language: 'rust' },
    pipeline: { stateDir: join(root, 'state') },
  });
  git = await openGit(spec, 'run');
  empty = await git.initial();
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

test('starts at HEAD or a deterministic empty commit, leaving target worktree and index untouched', async () => {
  expect(await (await openGit(spec, 'other')).initial()).toEqual(empty);
  await writeFile(join(target, 'file'), 'original');
  cli('add', 'file');
  cli('-c', 'user.name=test', '-c', 'user.email=test@local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial');
  await writeFile(join(target, 'file'), 'staged');
  cli('add', 'file');
  await writeFile(join(target, 'file'), 'dirty');
  const head = await git.initial();
  expect(head.commit).toBe(cli('rev-parse', 'HEAD'));
  await edit(head, async cwd => {
    expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('original');
    await writeFile(join(cwd, 'file'), 'new');
  });
  expect(cli('show', ':file')).toBe('staged');
  expect(await readFile(join(target, 'file'), 'utf8')).toBe('dirty');
  expect(await git.initial()).toEqual(head);
  spec.target.outputPath = join(root, 'not-repo');
  spec.target.git.autoInit = false;
  await expect(openGit(spec, 'other')).rejects.toThrow(/autoInit/);
});

test('concurrent materializations preserve raw bytes, executable modes and links, and clean up after failures', async () => {
  const bytes = Buffer.from([0, 255, 13, 10]);
  const rev = await edit(empty, async cwd => {
    await writeFile(join(cwd, '.gitattributes'), '* text eol=lf');
    await writeFile(join(cwd, 'binary file'), bytes, { mode: 0o755 });
    await symlink('binary file', join(cwd, 'link'));
  });
  const locations = await Promise.all([1, 2].map(() => git.checkout(rev, async cwd => {
    await expect(access(join(cwd, '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(spawnSync('git', ['rev-parse', '--git-dir'], { cwd }).status).not.toBe(0);
    expect(await readFile(join(cwd, 'binary file'))).toEqual(bytes);
    expect((await lstat(join(cwd, 'binary file'))).mode & 0o100).not.toBe(0);
    expect(await readlink(join(cwd, 'link'))).toBe('binary file');
    expect(await git.snapshot(cwd, rev, [], 'unchanged')).toEqual(rev);
    return cwd;
  })));
  expect(new Set(locations).size).toBe(2);
  await expect(git.checkout(rev, async cwd => {
    locations.push(cwd);
    throw new Error('stopped');
  })).rejects.toThrow('stopped');
  for (const cwd of locations) await expect(access(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('checks every path including deletions, mode changes, ignored files and component boundaries', async () => {
  const rev = await edit(empty, async cwd => {
    await writeFile(join(cwd, '.gitignore'), '*.ignored');
    await writeFile(join(cwd, 'outside'), 'x');
    await writeFile(join(cwd, 'executable'), 'x');
  });
  await git.checkout(rev, async cwd => {
    await mkdir(join(cwd, 'src'));
    await writeFile(join(cwd, 'src/ok'), 'x');
    await writeFile(join(cwd, 'src.ignored'), 'x');
    await rm(join(cwd, 'outside'));
    await chmod(join(cwd, 'executable'), 0o755);
    await expect(git.snapshot(cwd, rev, ['src'], 'bad')).rejects.toThrow(/outside scope: executable, outside, src.ignored/);
    const next = await git.snapshot(cwd, rev, ['.'], 'ok');
    expect(await git.changed(rev, next)).toEqual(['executable', 'outside', 'src.ignored', 'src/ok']);
    await symlink('../../target', join(cwd, 'src/link'));
    await expect(git.snapshot(cwd, next, ['.'], 'escape')).rejects.toThrow(/escapes/);
    await rm(join(cwd, 'src/link'));
    await mkdir(join(cwd, 'src/.git'));
    await expect(git.snapshot(cwd, next, ['.'], 'metadata')).rejects.toThrow();
  });
});

test('composes exact preimages, rejecting same-file changes and directory/file collisions', async () => {
  const base = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'one\ntwo\n'));
  const delta = await edit(base, cwd => writeFile(join(cwd, 'a'), 'new\ntwo\n'));
  const onto = await edit(base, cwd => writeFile(join(cwd, 'b'), 'independent'));
  const result = await git.compose(base, delta, onto, 'merge');
  expect(cli('rev-parse', `${result.commit}^`)).toBe(onto.commit);
  expect(cli('show', `${result.commit}:b`)).toBe('independent');
  expect(await git.changed(onto, result)).toEqual(['a']);
  const conflict = await edit(base, cwd => writeFile(join(cwd, 'a'), 'one\nnew\n'));
  await expect(git.compose(base, delta, conflict, 'bad')).rejects.toThrow(/Preimage conflict/);
  await expect(git.compose(base, delta, delta, 'bad')).rejects.toThrow(/Preimage conflict/);
  const directory = await edit(empty, async cwd => {
    await mkdir(join(cwd, 'a'));
    await writeFile(join(cwd, 'a/file'), 'keep');
  });
  await expect(git.compose(empty, base, directory, 'bad')).rejects.toThrow(/directory conflict/);
  await expect(git.compose(empty, directory, base, 'bad')).rejects.toThrow(/directory conflict/);
});

test('validates named pins and trees, refusing moved refs and sweeping only this run', async () => {
  const rev = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'x'));
  const other = await openGit(spec, 'other');
  await git.pin(empty);
  await git.pin(rev);
  await git.pin(rev);
  await other.pin(rev);
  await expect(git.pin({ commit: rev.tree, tree: rev.tree })).rejects.toThrow();
  await expect(git.check({ ...rev, tree: empty.tree })).rejects.toThrow(/tree/);
  const ref = `refs/aamf/run/${rev.commit}`;
  cli('update-ref', ref, empty.commit);
  await expect(git.check(rev)).rejects.toThrow(/pin/);
  await expect(git.pin(rev)).rejects.toThrow();
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  await git.sweep([empty.commit]);
  await expect(git.check(rev)).rejects.toThrow(/pin/);
  await git.check(empty);
  await other.check(rev);
  const blob = cli('rev-parse', `${rev.commit}:a`);
  await rm(join(target, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  await expect(other.check(rev)).rejects.toThrow();
  cli('update-ref', '-d', `refs/aamf/run/${empty.commit}`);
  await expect(git.check(empty)).rejects.toThrow(/pin/);
});

test('exports pinned revisions using compare-and-swap without touching active branches or internal refs', async () => {
  const rev = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'x'));
  const ref = 'refs/heads/result';
  await git.pin(empty);
  await git.exportRef(empty, ref);
  await expect(git.exportRef(rev, ref, empty.commit)).rejects.toThrow(/pin/);
  await git.pin(rev);
  await expect(git.exportRef(rev, ref)).rejects.toThrow();
  await expect(git.exportRef(rev, ref, rev.commit)).rejects.toThrow();
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  await git.exportRef(rev, ref, empty.commit);
  expect(cli('rev-parse', ref)).toBe(rev.commit);
  await expect(git.exportRef(rev, 'refs/heads/main')).rejects.toThrow(/checked-out/);
  await expect(git.exportRef(rev, 'refs/aamf/run/fake')).rejects.toThrow(/Invalid export/);
});

test('excludes both run and canonical target aliases, releasing partial acquisitions', async () => {
  const alias = join(root, 'alias');
  await symlink(target, alias);
  const other = structuredClone(spec);
  other.pipeline.stateDir = join(root, 'other');
  other.target.outputPath = alias;
  const release = await lock(spec);
  try {
    await expect(lock(other)).rejects.toThrow(/locked/);
    await expect(lock({ ...spec, target: { ...spec.target, outputPath: join(root, 'different') } })).rejects.toThrow(/locked/);
    const contender = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { lock } from '${new URL('../src/workspace/index.ts', import.meta.url).href}';
      try { await lock(JSON.parse(process.argv[1])); }
      catch (error) { if (/locked/.test(error.message)) process.exitCode = 2; else throw error; }
    `, JSON.stringify(other)], { encoding: 'utf8', timeout: 5000 });
    expect(contender.status, contender.stderr).toBe(2);
  } finally {
    await release();
  }
  await (await lock(other))();
});

test('a hard process exit releases locks and the next owner removes interrupted checkouts', async () => {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { lock, openGit } from '${new URL('../src/workspace/index.ts', import.meta.url).href}';
    import { writeSync } from 'node:fs';
    const spec = JSON.parse(process.argv[1]);
    const release = await lock(spec);
    const git = await openGit(spec, 'run');
    const rev = await git.initial();
    await git.pin(rev);
    await git.checkout(rev, async cwd => {
      writeSync(1, cwd);
      process.kill(process.pid, 'SIGKILL');
    });
  `, JSON.stringify(spec)], { encoding: 'utf8', timeout: 5000 });
  expect(child.signal, child.stderr).toBe('SIGKILL');
  await access(child.stdout);
  const release = await lock(spec);
  try {
    await expect(access(child.stdout)).rejects.toMatchObject({ code: 'ENOENT' });
    await git.check(empty);
  } finally {
    await release();
  }
});
