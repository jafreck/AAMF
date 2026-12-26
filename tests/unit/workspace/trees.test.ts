import '../../shared/memory-workspace-fs.ts';
import { createHash } from 'node:crypto';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { language } from '../../../src/languages/index.ts';
import { schema } from '../../../src/spec.ts';
import { captureSnapshot, snapshot, type Run, type Tree } from '../../../src/workspace/trees.ts';
import { createKeyedFakeWorkspace } from '../../shared/fake-git-workspace.ts';

function sha1Blob(data: Buffer): string {
  return createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');
}

function createFakeGitRun() {
  const writtenBlobs = new Map<string, Buffer>();
  const run: Run = async (args, input) => {
    if (args[0] !== 'hash-object') throw new Error(`Unexpected git command: ${args.join(' ')}`);
    const write = args.includes('-w');
    if (args.includes('--stdin-paths')) {
      const files = String(input ?? '').split('\n').filter(Boolean);
      const ids: string[] = [];
      for (const file of files) {
        const data = await readFile(file);
        const oid = sha1Blob(data);
        if (write) writtenBlobs.set(oid, data);
        ids.push(oid);
      }
      return Buffer.from(ids.join('\n') + '\n');
    }
    if (args.includes('--stdin')) {
      const data = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''));
      const oid = sha1Blob(data);
      if (write) writtenBlobs.set(oid, data);
      return Buffer.from(oid + '\n');
    }
    throw new Error(`Unsupported hash-object args: ${args.join(' ')}`);
  };
  return { run, writtenBlobs };
}

function makePack() {
  const spec = schema.parse({
    projectName: 'trees-test',
    source: { language: 'ts', path: resolve('source') },
    target: { language: 'ts', outputPath: resolve('target') },
    pipeline: { stateDir: resolve('state') },
  });
  return { spec, pack: language(spec, 'ts') };
}

describe('captureSnapshot', () => {
  it('captures both scoped and out-of-scope edits without throwing when enforceScope is false', async () => {
    const { pack } = makePack();
    const { run, writtenBlobs } = createFakeGitRun();
    const cwd = resolve('workspace-non-blocking');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await mkdir(join(cwd, '.git'), { recursive: true });
    await writeFile(join(cwd, '.git/HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(cwd, 'src/owned.ts'), 'export const a = 1;\n');
    await writeFile(join(cwd, 'src/shared.ts'), 'export const b = 2;\n');

    const base: Tree = new Map();
    const captured = await captureSnapshot(run, cwd, base, { scope: ['src/owned.ts'], pack });

    expect(captured.changed).toEqual(['src/owned.ts', 'src/shared.ts']);
    expect(captured.extra).toEqual(['src/shared.ts']);
    expect(captured.files.has('src/owned.ts')).toBe(true);
    expect(captured.files.has('src/shared.ts')).toBe(true);
    expect(captured.files.has('.git/HEAD')).toBe(false);
    expect(writtenBlobs.size).toBe(2);
  });

  it('returns base without writing blobs when nothing changed', async () => {
    const { pack } = makePack();
    const { run, writtenBlobs } = createFakeGitRun();
    const cwd = resolve('workspace-unchanged');
    await mkdir(join(cwd, 'src'), { recursive: true });
    const content = Buffer.from('export const same = true;\n');
    await writeFile(join(cwd, 'src/a.ts'), content);
    const base: Tree = new Map([['src/a.ts', `100644 ${sha1Blob(content)}`]]);

    const captured = await captureSnapshot(run, cwd, base, { scope: ['src/a.ts'], pack });
    expect(captured.files).toBe(base);
    expect(captured.changed).toEqual([]);
    expect(captured.extra).toEqual([]);
    expect(writtenBlobs.size).toBe(0);
  });

  it('rejects build artifacts even for out-of-scope edits without writing blobs', async () => {
    const { pack } = makePack();
    const { run, writtenBlobs } = createFakeGitRun();
    const cwd = resolve('workspace-artifact');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await mkdir(join(cwd, 'dist'), { recursive: true });
    await writeFile(join(cwd, 'src/owned.ts'), 'export const ok = 1;\n');
    await writeFile(join(cwd, 'dist/bundle.js'), 'console.log(1);\n');

    await expect(captureSnapshot(run, cwd, new Map(), { scope: ['src/owned.ts'], pack }))
      .rejects.toThrow(/Cannot publish build artifact: dist\/bundle\.js/);
    expect(writtenBlobs.size).toBe(0);
  });

  it('throws without writing blobs when enforceScope is true and extra changes exist', async () => {
    const { pack } = makePack();
    const { run, writtenBlobs } = createFakeGitRun();
    const cwd = resolve('workspace-enforce-scope');
    await mkdir(join(cwd, 'src'), { recursive: true });
    await writeFile(join(cwd, 'src/owned.ts'), 'export const a = 1;\n');
    await writeFile(join(cwd, 'src/extra.ts'), 'export const b = 2;\n');

    await expect(captureSnapshot(run, cwd, new Map(), { scope: ['src/owned.ts'], pack, enforceScope: true }))
      .rejects.toThrow(/Changes outside scope: src\/extra\.ts/);
    expect(writtenBlobs.size).toBe(0);

    await expect(snapshot(run, cwd, new Map()))
      .rejects.toThrow(/Changes outside scope/);
    expect(writtenBlobs.size).toBe(0);
  });

  it('rejects symlinks escaping the workspace', async () => {
    const { pack } = makePack();
    const { run, writtenBlobs } = createFakeGitRun();
    const cwd = resolve('workspace-symlink');
    await mkdir(cwd, { recursive: true });
    await symlink('../outside.txt', join(cwd, 'escape.ts'));

    await expect(captureSnapshot(run, cwd, new Map(), { scope: ['.'], pack }))
      .rejects.toThrow(/Symlink escapes workspace: escape\.ts/);
    expect(writtenBlobs.size).toBe(0);
  });

  it('supports captureEdits on the fake Git workspace alongside strict snapshot', async () => {
    const { spec } = makePack();
    const { git, show } = createKeyedFakeWorkspace(spec);
    const initial = await git.initial();

    const captured = await git.checkout(initial, async cwd => {
      await mkdir(join(cwd, 'src'), { recursive: true });
      await writeFile(join(cwd, 'src/task.ts'), 'export const task = 1;\n');
      await writeFile(join(cwd, 'src/barrel.ts'), 'export * from "./task.ts";\n');
      await expect(git.snapshot(cwd, initial, ['src/task.ts'], 'strict')).rejects.toThrow(/Changes outside scope/);
      return git.captureEdits(cwd, initial, ['src/task.ts'], 'non-blocking');
    });

    expect(captured.changed).toEqual(['src/barrel.ts', 'src/task.ts']);
    expect(captured.extra).toEqual(['src/barrel.ts']);
    expect(show(captured.revision.commit, 'src/barrel.ts')).toContain('./task.ts');
  });
});
