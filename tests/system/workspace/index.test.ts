import { checkWorkspace } from '../../shared/git-workspace-conformance.ts';
import { createKeyedFakeWorkspace } from '../../shared/fake-git-workspace.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Revision } from '../../../src/contracts.ts';
import { schema, type Spec } from '../../../src/spec.ts';
import { preservesPosixMode, toPosixPath } from '../../../src/platform.ts';
import { blobId, lock, openGit, type Git } from '../../../src/workspace/index.ts';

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

afterEach(async () => {
  await git[Symbol.asyncDispose]();
  await rm(root, { recursive: true, force: true });
});

test('starts at HEAD or a deterministic empty commit, leaving target worktree and index untouched', async () => {
  await using other = await openGit(spec, 'other');
  expect(await other.initial()).toEqual(empty);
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
    if (preservesPosixMode()) await symlink('binary file', join(cwd, 'link'));
  });
  const locations = await Promise.all([1, 2].map(() => git.checkout(rev, async cwd => {
    const local = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    expect(local('rev-parse', 'HEAD')).toBe(rev.commit);
    expect(local('write-tree')).toBe(rev.tree);
    expect(local('status', '--porcelain', '--ignored')).toBe('');
    expect(toPosixPath(local('rev-parse', '--git-common-dir'))).toContain(toPosixPath(spec.pipeline.stateDir));
    expect(spawnSync('git', ['cat-file', '-t', empty.commit], { cwd }).status).not.toBe(0);
    local('update-ref', 'refs/heads/private', rev.commit);
    expect(spawnSync('git', ['-C', target, 'show-ref', '--verify', 'refs/heads/private']).status).not.toBe(0);
    expect(await readFile(join(cwd, 'binary file'))).toEqual(bytes);
    if (preservesPosixMode()) expect((await lstat(join(cwd, 'binary file'))).mode & 0o100).not.toBe(0);
    if (preservesPosixMode()) expect(await readlink(join(cwd, 'link'))).toBe('binary file');
    expect(await git.snapshot(cwd, rev, [], 'unchanged')).toEqual(rev);
    return cwd;
  })));
  expect(new Set(locations).size).toBe(2);
  await expect(git.checkout(rev, async cwd => {
    locations.push(cwd);
    throw new Error('stopped');
  })).rejects.toThrow('stopped');
  for (const cwd of locations) await expect(access(cwd)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(git.snapshot(locations[0], rev, ['.'], 'expired')).rejects.toThrow(/base revision/);
  await git[Symbol.asyncDispose]();
  expect(await readdir(join(spec.pipeline.stateDir, 'workspaces'))).toEqual([]);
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
    await expect(git.snapshot(cwd, rev, ['src'], 'bad')).rejects.toThrow(
      preservesPosixMode() ? /outside scope: executable, outside, src.ignored/ : /outside scope: outside, src.ignored/,
    );
    const next = await git.snapshot(cwd, rev, ['.'], 'ok');
    expect(await git.changed(rev, next)).toEqual(
      preservesPosixMode() ? ['executable', 'outside', 'src.ignored', 'src/ok'] : ['outside', 'src.ignored', 'src/ok'],
    );
    await symlink('../../target', join(cwd, 'src/link'));
    await expect(git.snapshot(cwd, next, ['.'], 'escape')).rejects.toThrow(/base revision/);
    await expect(git.snapshot(cwd, rev, ['.'], 'escape')).rejects.toThrow(/escapes/);
    await rm(join(cwd, 'src/link'));
    await mkdir(join(cwd, 'src/.git'));
    await expect(git.snapshot(cwd, rev, ['.'], 'metadata')).rejects.toThrow();
  });
});

test('rejects pack build products in authorized edits, adoption and composition without stripping tracked files', async () => {
  const commit = () => cli('-c', 'user.name=test', '-c', 'user.email=test@local',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'operator');
  await writeFile(join(target, '.gitignore'), 'target/\n');
  await mkdir(join(target, 'pkg/target'), { recursive: true });
  await writeFile(join(target, 'pkg/target/tracked'), 'preserved');
  cli('add', '-f', '.gitignore', 'pkg/target/tracked');
  commit();
  const base = await git.initial();
  const edited = await git.checkout(base, async cwd => {
    await writeFile(join(cwd, 'pkg/lib.rs'), 'pub fn run() {}');
    const output = join(cwd, 'pkg/target/compiled');
    await writeFile(output, 'build output');
    await expect(git.snapshot(cwd, base, ['pkg'], 'edit')).rejects.toThrow(/build artifact: pkg\/target\/compiled/);
    await rm(output);
    return git.snapshot(cwd, base, ['pkg'], 'edit');
  });
  expect(await git.changed(base, edited)).toEqual(['pkg/lib.rs']);
  expect(cli('show', `${edited.commit}:pkg/target/tracked`)).toBe('preserved');
  await mkdir(join(target, 'pkg/target/.cache'));
  await writeFile(join(target, 'pkg/target/.cache/output'), 'ignored');
  cli('add', '-f', 'pkg/target/.cache/output');
  commit();
  const delta = await git.initial();
  await expect(git.adopt(base, { commit: delta.commit }, ['.'])).rejects.toThrow(/build artifact/);
  await expect(git.compose(base, delta, edited, 'replay')).rejects.toThrow(/build artifact/);
});

test('composes exact preimages, rejecting same-file changes and directory/file collisions', async () => {
  const { result, onto } = await checkWorkspace(git, empty);
  expect(cli('rev-parse', `${result.commit}^`)).toBe(onto.commit);
  expect(cli('show', `${result.commit}:b`)).toBe('independent');
});

test('three-way merges non-overlapping text hunks and reports conflicts without committing markers', async () => {
  const base = await edit(empty, async cwd => {
    await writeFile(join(cwd, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5\n');
    await writeFile(join(cwd, 'bin.dat'), Buffer.from([0, 1, 2]));
    await writeFile(join(cwd, 'bad.txt'), 'valid\n');
  });
  const delta = await edit(base, cwd =>
    writeFile(join(cwd, 'shared.txt'), 'line1-delta\nline2\nline3\nline4\nline5\n'));
  const onto = await edit(base, cwd =>
    writeFile(join(cwd, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5-onto\n'));

  const clean = await git.merge(base, delta, onto, 'clean 3-way');
  expect(clean.conflicts).toEqual([]);
  expect(cli('show', `${clean.revision.commit}:shared.txt`))
    .toBe('line1-delta\nline2\nline3\nline4\nline5-onto');

  const conflicting = await edit(base, cwd =>
    writeFile(join(cwd, 'shared.txt'), 'line1-onto\nline2\nline3\nline4\nline5\n'));
  const conflicted = await git.merge(base, delta, conflicting, 'conflicting 3-way');
  expect(conflicted.conflicts).toHaveLength(1);
  expect(conflicted.conflicts[0]).toMatchObject({ path: 'shared.txt', reason: 'content' });
  expect(conflicted.conflicts[0].markers).toContain('<<<<<<< current');
  expect(conflicted.conflicts[0].markers).toContain('||||||| base');
  expect(conflicted.conflicts[0].markers).toContain('>>>>>>> incoming');
  expect(cli('show', `${conflicted.revision.commit}:shared.txt`))
    .toBe('line1-onto\nline2\nline3\nline4\nline5');

  const delDelta = await edit(base, cwd => rm(join(cwd, 'shared.txt')));
  const modDel = await git.merge(base, delDelta, onto, 'modify-delete');
  expect(modDel.conflicts).toEqual([{ path: 'shared.txt', reason: 'modify-delete' }]);

  const binDelta = await edit(base, cwd => writeFile(join(cwd, 'bin.dat'), Buffer.from([0, 9, 2])));
  const binOnto = await edit(base, cwd => writeFile(join(cwd, 'bin.dat'), Buffer.from([0, 8, 2])));
  const binMerge = await git.merge(base, binDelta, binOnto, 'binary');
  expect(binMerge.conflicts).toEqual([{ path: 'bin.dat', reason: 'binary' }]);

  const addDelta = await edit(base, cwd => writeFile(join(cwd, 'both.txt'), 'from-delta\n'));
  const addOnto = await edit(base, cwd => writeFile(join(cwd, 'both.txt'), 'from-onto\n'));
  const addAdd = await git.merge(base, addDelta, addOnto, 'add-add');
  expect(addAdd.conflicts).toEqual([{ path: 'both.txt', reason: 'add-add' }]);

  const utfDelta = await edit(base, cwd => writeFile(join(cwd, 'bad.txt'), Buffer.from([0xff, 0xfe, 0x0a])));
  const utfOnto = await edit(base, cwd => writeFile(join(cwd, 'bad.txt'), Buffer.from([0xc0, 0xaf, 0x0a])));
  const utfMerge = await git.merge(base, utfDelta, utfOnto, 'invalid-utf8');
  expect(utfMerge.conflicts).toEqual([{ path: 'bad.txt', reason: 'binary' }]);

  if (preservesPosixMode()) {
    const modeDelta = await edit(base, async cwd => {
      await chmod(join(cwd, 'shared.txt'), 0o755);
      await writeFile(join(cwd, 'shared.txt'), 'line1-delta\nline2\nline3\nline4\nline5\n');
    });
    const modeOnto = await edit(base, async cwd => {
      await chmod(join(cwd, 'shared.txt'), 0o755);
      await writeFile(join(cwd, 'shared.txt'), 'line1\nline2\nline3\nline4\nline5-onto\n');
    });
    const modeMerge = await git.merge(base, modeDelta, modeOnto, 'same-mode');
    expect(modeMerge.conflicts).toEqual([]);
  }
});

test('insert at boundary of deletion conflicts identically in native Git and fake workspace', async () => {
  const seed = 'a\nb\nc\nd\n';
  const withInsert = 'a\ninserted\nb\nc\nd\n';
  const withDelete = 'a\nd\n';
  const base = await edit(empty, cwd => writeFile(join(cwd, 'file.txt'), seed));
  const delta = await edit(base, cwd => writeFile(join(cwd, 'file.txt'), withInsert));
  const onto = await edit(base, cwd => writeFile(join(cwd, 'file.txt'), withDelete));
  const nativeResult = await git.merge(base, delta, onto, 'insert-delete');
  expect(nativeResult.conflicts).toHaveLength(1);
  expect(nativeResult.conflicts[0]).toMatchObject({ path: 'file.txt', reason: 'content' });

  const fake = createKeyedFakeWorkspace(spec);
  const fEmpty = await fake.git.initial();
  const fEdit = (rev: Revision, text: string) => fake.git.checkout(rev, async cwd => {
    await writeFile(join(cwd, 'file.txt'), text);
    return fake.git.snapshot(cwd, rev, ['file.txt'], 'edit');
  });
  const fBase = await fEdit(fEmpty, seed);
  const fDelta = await fEdit(fBase, withInsert);
  const fOnto = await fEdit(fBase, withDelete);
  const fakeResult = await fake.git.merge(fBase, fDelta, fOnto, 'insert-delete');
  expect(fakeResult.conflicts).toHaveLength(1);
  expect(fakeResult.conflicts[0]).toMatchObject({ path: 'file.txt', reason: 'content' });
});

test('validates named pins and trees, refusing moved refs and sweeping only this run', async () => {
  const rev = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'x'));
  await using other = await openGit(spec, 'other');
  await git.pin(empty);
  await git.pin(rev);
  await git.pin(rev);
  await other.pin(rev);
  await expect(git.pin({ commit: rev.tree, tree: rev.tree })).rejects.toThrow();
  await expect(git.check({ ...rev, tree: empty.tree })).rejects.toThrow(/tree/);
  const ref = `refs/aamf/runs/run/pins/${rev.commit}`;
  cli('update-ref', ref, empty.commit);
  await expect(git.check(rev)).rejects.toThrow(/pin/);
  await expect(git.pin(rev)).rejects.toThrow();
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  await git.sweep([empty.commit]);
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  await expect(git.check(rev)).rejects.toThrow(/pin/);
  await git.check(empty);
  await other.check(rev);
  const blob = cli('rev-parse', `${rev.commit}:a`);
  await rm(join(target, '.git/objects', blob.slice(0, 2), blob.slice(2)));
  await expect(other.check(rev)).rejects.toThrow();
  cli('update-ref', '-d', `refs/aamf/runs/run/pins/${empty.commit}`);
  await expect(git.check(empty)).rejects.toThrow(/pin/);
});

test('exports pinned revisions using compare-and-swap without touching active branches or internal refs', async () => {
  const rev = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'x'));
  const ref = 'refs/heads/result';
  await git.pin(empty);
  const missing = await git.observeRef(ref);
  await git.exportRef(empty, ref);
  expect(await git.observeRef(ref)).toBe(empty.commit);
  await expect(git.exportRef(rev, ref, empty.commit)).rejects.toThrow(/pin/);
  await git.pin(rev);
  await expect(git.exportRef(rev, ref, missing)).rejects.toThrow(/compare-and-swap/);
  await expect(git.exportRef(rev, ref, rev.commit)).rejects.toThrow();
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  await git.exportRef(rev, ref, empty.commit);
  expect(cli('rev-parse', ref)).toBe(rev.commit);
  await git.exportRef(empty, ref);
  expect(cli('rev-parse', ref)).toBe(empty.commit);
  cli('symbolic-ref', 'refs/heads/alias', `refs/aamf/runs/run/pins/${empty.commit}`);
  await expect(git.exportRef(rev, 'refs/heads/alias', empty.commit)).rejects.toThrow(/symbolic/);
  await git.check(empty);
  await expect(git.exportRef(rev, 'refs/heads/main')).rejects.toThrow(/checked-out/);
  await expect(git.exportRef(rev, 'refs/aamf/run/fake')).rejects.toThrow(/Invalid export/);
});

test('isolates patch and commit adoption and describes binary changes, literal pathspecs and absence', async () => {
  const base = await edit(empty, cwd => writeFile(join(cwd, 'gone'), 'old'));
  const candidate = await edit(base, async cwd => {
    await rm(join(cwd, 'gone'));
    await writeFile(join(cwd, '[b]'), Buffer.from([0, 1, 2]), { mode: 0o755 });
    await writeFile(join(cwd, 'b'), 'text\n');
  });
  const entries = await git.entries(candidate);
  expect(entries.get('[b]')).toEqual({
    mode: preservesPosixMode() ? '100755' : '100644',
    blob: cli('rev-parse', `${candidate.commit}:[b]`),
  });
  expect(await git.readBlob(entries.get('[b]')!.blob)).toEqual(Buffer.from([0, 1, 2]));
  await expect(git.readBlob(candidate.tree)).rejects.toThrow(/Not a Git blob/);
  expect(await git.delta(base, candidate)).toEqual([
    { path: '[b]', before: null, after: entries.get('[b]') },
    { path: 'b', before: null, after: entries.get('b') },
    { path: 'gone', before: (await git.entries(base)).get('gone'), after: null },
  ]);
  const binary = await git.diff(base, candidate, ['[b]']);
  expect(binary).toContain('GIT binary patch');
  expect(binary).not.toContain('+text');
  const patch = join(root, 'change.patch');
  await writeFile(patch, await git.diff(base, candidate));
  await expect(git.adopt(base, { patch }, ['b'])).rejects.toThrow(/outside scope/);
  await expect(git.adopt(base, { patch }, ['.'])).resolves.toMatchObject({ tree: candidate.tree });
  cli('update-ref', 'refs/heads/operator', candidate.commit);
  await expect(git.adopt(base, { commit: 'operator' }, ['.'])).resolves.toMatchObject({ tree: candidate.tree });
  const partial = await git.adopt(base, { diff: binary }, ['[b]']);
  expect(await git.changed(base, partial)).toEqual(['[b]']);
  expect(cli('status', '--porcelain')).toBe('');
});

test('uses the repository hash format for raw text, blobs and retention even with checkout attributes', async () => {
  await git[Symbol.asyncDispose]();
  await rm(target, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--object-format=sha256', '--template=', target]);
  git = await openGit(spec, 'sha256');
  const start = await git.initial();
  const text = 'π\nraw\n';
  const rev = await edit(start, async cwd => {
    await writeFile(join(cwd, '.gitattributes'), '* text eol=crlf ident\n');
    await writeFile(join(cwd, 'file'), text);
  });
  expect(git.format).toBe('sha256');
  expect(blobId(git.format, text)).toEqual(cli('rev-parse', `${rev.commit}:file`));
  await git.pin(rev);
  await git.checkAll([rev]);
  await git.checkout(rev, async cwd => expect(await readFile(join(cwd, 'file'), 'utf8')).toBe(text));
});

test('rejects mismatched trees, hard links to operator files and replaced lease metadata', async () => {
  const rev = await edit(empty, cwd => writeFile(join(cwd, 'a'), '1'));
  await expect(git.checkout({ ...empty, tree: rev.tree }, async () => {})).rejects.toThrow(/tree/);
  const operator = join(target, 'operator');
  await writeFile(operator, 'outside');
  await expect(git.checkout(empty, async cwd => {
    await link(operator, join(cwd, 'hard'));
    await expect(git.snapshot(cwd, empty, ['.'], 'link')).rejects.toThrow(/hard link/);
    if (!preservesPosixMode()) throw new Error('lease metadata skipped on win32');
    await writeFile(join(cwd, '.git'), 'gitdir: missing\n');
  })).rejects.toThrow(/lease metadata/);
});

test('keeps packed evidence and its ancestry through GC and validates all holders before sweeping', async () => {
  const parent = await edit(empty, cwd => writeFile(join(cwd, 'a'), 'x'));
  const evidence = await edit(parent, cwd => rm(join(cwd, 'a')));
  const stale = await edit(empty, cwd => writeFile(join(cwd, 'b'), 'stale'));
  await git.pin(evidence);
  await git.pin(stale);
  cli('gc', '--quiet', '--prune=now');
  await git.checkAll([evidence]);
  expect(cli('show', `${parent.commit}:a`)).toEqual('x');
  const ref = `refs/aamf/runs/run/pins/${evidence.commit}`;
  cli('update-ref', '-d', ref);
  await expect(git.sweep([evidence.commit])).rejects.toThrow(/pin/);
  await git.check(stale);
  await git.pin(evidence);
  await git.sweep([evidence.commit]);
  await expect(git.check(stale)).rejects.toThrow(/pin/);
  await git.check(evidence);
});

test('rejects a valid loose object under the wrong hash anywhere in retained history and refuses borrowed stores', async () => {
  const base = await edit(empty, cwd => writeFile(join(cwd, 'value'), 'before'));
  const head = await edit(base, cwd => writeFile(join(cwd, 'value'), 'edited'));
  await git.pin(head);
  const loose = (rev: Revision) => {
    const hash = cli('rev-parse', `${rev.commit}:value`);
    return join(target, '.git/objects', hash.slice(0, 2), hash.slice(2));
  };
  await rm(loose(base));
  await copyFile(loose(head), loose(base));
  await expect(git.checkAll([head])).rejects.toThrow(/corrupt/);
  await writeFile(join(target, '.git/objects/info/alternates'), root);
  await expect(openGit(spec, 'other')).rejects.toThrow(/self-contained/);
});

test('locks the repository common directory across linked worktrees and protects all active branches', async () => {
  const other = structuredClone(spec);
  other.pipeline.stateDir = join(root, 'other');
  other.target.outputPath = join(root, 'linked');
  cli('worktree', 'add', '--quiet', '-b', 'busy', other.target.outputPath, empty.commit);
  const release = await lock(spec);
  try {
    await expect(lock(other)).rejects.toThrow(/locked/);
    await expect(git.observeRef('refs/heads/busy')).rejects.toThrow(/checked-out/);
    await using linked = await openGit(other, 'other');
    expect(await linked.initial()).toEqual(empty);
    await linked.checkout(empty, async cwd => expect(toPosixPath(await readFile(join(cwd, '.git'), 'utf8')))
      .toContain(toPosixPath(other.pipeline.stateDir)));
  } finally {
    await release();
  }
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
      import { lock } from '${new URL('../../../src/workspace/index.ts', import.meta.url).href}';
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
  await git[Symbol.asyncDispose]();
  await writeFile(join(target, 'file'), 'seeded');
  cli('add', 'file');
  cli('-c', 'user.name=test', '-c', 'user.email=test@local', '-c', 'commit.gpgsign=false', 'commit', '-m', 'before crash');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { lock, openGit } from '${new URL('../../../src/workspace/index.ts', import.meta.url).href}';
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
  if (preservesPosixMode()) expect(child.signal, child.stderr).toBe('SIGKILL');
  else expect(child.status, child.stderr).not.toBe(0);
  await access(child.stdout);
  const release = await lock(spec);
  try {
    expect(await readdir(join(spec.pipeline.stateDir, 'workspaces'))).toEqual(['run']);
    git = await openGit(spec, 'run');
    await expect(access(child.stdout)).rejects.toMatchObject({ code: 'ENOENT' });
    const retained = await git.initial();
    await git.check(retained);
    await git.checkout(retained, async cwd => expect(await readFile(join(cwd, 'file'), 'utf8')).toBe('seeded'));
  } finally {
    await release();
  }
});
