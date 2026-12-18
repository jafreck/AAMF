import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openDb, openReadOnly } from '@jafreck/lore';
import {
  TargetIndexService,
  type TargetIndexBuilderFactory,
  type TargetIndexBuilderFactoryOptions,
  type TargetIndexServerFactory,
} from '../../src/analysis/index.js';

const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', ['-C', cwd, ...args]).then((result) => result.stdout.trim());
const mockGit = {
  async getCommitTree(commit: string) { return commit; },
  async diffTrees() { return []; },
  async isAncestor() { return false; },
  async materializeTreeToDir(_tree: string, dir: string) { await mkdir(dir, { recursive: true }); },
};

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('analysis/target-index', () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = join(import.meta.dirname, `.tmp-target-index-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it('enforces advisoryOnly=true and non-executing Lore options', async () => {
    const dbPath = join(workDir, 'kb-target.db');
    let capturedOpts: TargetIndexBuilderFactoryOptions | undefined;
    let serverStarts = 0;

    const builderFactory: TargetIndexBuilderFactory = async (stagingPath, _root, opts) => {
      capturedOpts = opts;
      return {
        async build() {
          await writeFile(stagingPath, 'db-gen-1', 'utf-8');
        },
        async update() {
          await writeFile(stagingPath, 'db-gen-1-updated', 'utf-8');
        },
      };
    };
    const serverFactory: TargetIndexServerFactory = () => ({
      url: 'http://127.0.0.1:9999/mcp',
      async start() { serverStarts += 1; },
      async stop() {},
    });

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: mockGit,
      targetLanguage: 'rust',
      getCurrentGeneration: () => 1,
      builderFactory,
      serverFactory,
    });

    expect(svc.advisoryOnly).toBe(true);

    const res = await svc.scheduleUpdate({
      generation: 1,
      commitOid: 'commit-1',
      changedFiles: ['crates/core/src/lib.rs'],
    });

    expect(res.status).toBe('applied');
    expect(res.advisoryOnly).toBe(true);
    expect(capturedOpts?.execution.allowSubprocessExecution).toBe(false);
    expect(capturedOpts?.execution.allowBuildExecution).toBe(false);
    expect(capturedOpts?.execution.allowCustomIndexerCommands).toBe(false);
    expect(capturedOpts?.execution.allowCustomLspCommands).toBe(false);
    expect(capturedOpts?.execution.allowAutoInstall).toBe(false);
    expect(capturedOpts?.excludeGlobs).toContain('target/**');
    expect(serverStarts).toBe(1);
    expect(svc.mcpUrl).toBe('http://127.0.0.1:9999/mcp');
    expect(svc.getStatus()).toMatchObject({
      advisoryOnly: true,
      lastIndexedGeneration: 1,
      lastCommitOid: 'commit-1',
      appliedUpdateCount: 1,
      discardedStaleCount: 0,
    });

    await svc.close();
    expect(svc.mcpUrl).toBeNull();
  });

  it('reuses the previously bound MCP port across DB swaps and falls back on EADDRINUSE', async () => {
    const dbPath = join(workDir, 'kb-target.db');
    const requestedPorts: Array<number | undefined> = [];
    let failNextBind = false;

    const builderFactory: TargetIndexBuilderFactory = async (stagingPath) => ({
      async build() { await writeFile(stagingPath, 'v1', 'utf-8'); },
      async update() { await writeFile(stagingPath, 'v2', 'utf-8'); },
    });
    const serverFactory: TargetIndexServerFactory = (_db, port) => {
      requestedPorts.push(port);
      const effectivePort = port && port > 0 ? port : 45123;
      return {
        url: `http://127.0.0.1:${effectivePort}/mcp`,
        async start() {
          if (failNextBind && port === 45123) {
            failNextBind = false;
            const err = Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
            throw err;
          }
        },
        async stop() {},
      };
    };

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: mockGit,
      getCurrentGeneration: () => 1,
      builderFactory,
      serverFactory,
    });

    await svc.scheduleUpdate({ generation: 1, commitOid: 'c1', changedFiles: ['a.rs'] });
    expect(svc.mcpUrl).toBe('http://127.0.0.1:45123/mcp');

    await svc.scheduleUpdate({ generation: 1, commitOid: 'c2', changedFiles: ['b.rs'] });
    expect(requestedPorts).toEqual([0, 45123]);

    failNextBind = true;
    await svc.scheduleUpdate({ generation: 1, commitOid: 'c3', changedFiles: ['c.rs'] });
    expect(requestedPorts).toEqual([0, 45123, 45123, 0]);
    await svc.close();
  });

  it('silently discards stale jobs when generation bumps mid-flight without touching live DB or MCP state', async () => {
    const dbPath = join(workDir, 'kb-target.db');
    let currentGeneration = 1;
    const gate = deferred();
    const buildStarted = deferred();
    let serverStarts = 0;

    const builderFactory: TargetIndexBuilderFactory = async (stagingPath) => ({
      async build() {
        await writeFile(stagingPath, 'stale-gen-1-data', 'utf-8');
        buildStarted.resolve();
        await gate.promise;
      },
      async update() {},
    });
    const serverFactory: TargetIndexServerFactory = () => ({
      url: 'http://127.0.0.1:8888/mcp',
      async start() { serverStarts += 1; },
      async stop() {},
    });

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: mockGit,
      getCurrentGeneration: () => currentGeneration,
      builderFactory,
      serverFactory,
    });

    // Immediate discard for already-stale generation.
    const alreadyStale = await svc.scheduleUpdate({
      generation: 0,
      commitOid: 'c0',
      changedFiles: ['a.rs'],
    });
    expect(alreadyStale.status).toBe('discarded-stale');

    // Kick off gen 1, then bump generation to 2 mid-flight before swap.
    const inFlight = svc.scheduleUpdate({
      generation: 1,
      commitOid: 'c1',
      changedFiles: ['a.rs'],
    });
    await buildStarted.promise;
    currentGeneration = 2;
    gate.resolve();

    const midFlightRes = await inFlight;
    expect(midFlightRes.status).toBe('discarded-stale');
    expect(midFlightRes.advisoryOnly).toBe(true);

    // Live DB must not exist and MCP server must never have started.
    const liveExists = await access(dbPath).then(() => true, () => false);
    expect(liveExists).toBe(false);
    expect(serverStarts).toBe(0);
    expect(svc.mcpUrl).toBeNull();
    expect(svc.getStatus().lastIndexedGeneration).toBeNull();
    expect(svc.getStatus().discardedStaleCount).toBe(2);

    await svc.close();
  });

  it('coalesces rapid dirty paths within the active generation into a single serialized update', async () => {
    const dbPath = join(workDir, 'kb-target.db');
    const firstGate = deferred();
    const firstStarted = deferred();
    const calls: Array<{ op: 'build' | 'update'; files: string[] }> = [];

    const builderFactory: TargetIndexBuilderFactory = async (stagingPath) => ({
      async build() {
        calls.push({ op: 'build', files: [] });
        await writeFile(stagingPath, 'v1', 'utf-8');
        firstStarted.resolve();
        await firstGate.promise;
      },
      async update(files) {
        calls.push({ op: 'update', files: [...files] });
        await writeFile(stagingPath, `v2:${files.join(',')}`, 'utf-8');
      },
    });

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: { ...mockGit, diffTrees: async () => [{
        path: 'a.rs', status: 'M', oldMode: '100644', newMode: '100644', oldOid: 'before', newOid: 'after',
      }] },
      getCurrentGeneration: () => 5,
      startMcpServer: false,
      builderFactory,
    });

    const p1 = svc.scheduleUpdate({ generation: 5, commitOid: 'c1', changedFiles: ['a.rs'] });
    await firstStarted.promise;

    // Queue three rapid promotions while build #1 is still running.
    const p2 = svc.scheduleUpdate({ generation: 5, commitOid: 'c2', changedFiles: ['b.rs', 'c.rs'] });
    const p3 = svc.scheduleUpdate({ generation: 5, commitOid: 'c3', changedFiles: ['a.rs', 'd.rs'] });
    const p4 = svc.scheduleUpdate({ generation: 5, commitOid: 'c4', changedFiles: ['b.rs'] });

    firstGate.resolve();
    const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);

    expect(r1.status).toBe('applied');
    expect([r2.status, r3.status, r4.status]).toEqual(['applied', 'applied', 'applied']);
    // Only 2 total builder invocations: initial build + 1 coalesced update.
    expect(calls).toEqual([
      { op: 'build', files: [] },
      { op: 'update', files: ['a.rs', 'b.rs', 'c.rs', 'd.rs'].map((file) => join(`${dbPath}.snapshot`, file)) },
    ]);
    expect(r4.commitOid).toBe('c4');
    expect(await readFile(dbPath, 'utf-8')).toBe(`v2:${['a.rs', 'b.rs', 'c.rs', 'd.rs'].map((file) => join(`${dbPath}.snapshot`, file)).join(',')}`);
    expect(svc.getStatus().appliedUpdateCount).toBe(2);

    await svc.close();
  });

  it('keeps a newer descendant when older publications arrive during a base build and after indexing', async () => {
    const target = join(workDir, 'repo');
    await mkdir(target, { recursive: true });
    await git(target, 'init', '--quiet');
    await git(target, 'config', 'user.name', 'Index Test');
    await git(target, 'config', 'user.email', 'index@example.invalid');
    const commit = async (value: string): Promise<string> => {
      await writeFile(join(target, 'state.ts'), `export const state = '${value}';\n`);
      await git(target, 'add', '.');
      await git(target, 'commit', '--quiet', '-m', value);
      return git(target, 'rev-parse', 'HEAD');
    };
    const base = await commit('base');
    const older = await commit('older');
    const newer = await commit('newer');
    const dbPath = join(workDir, 'target.db');
    const started = deferred();
    const release = deferred();
    const indexed: string[] = [];
    const svc = new TargetIndexService({
      dbPath, targetRoot: target, getCurrentGeneration: () => 1, startMcpServer: false,
      builderFactory: async (stagingPath, root) => ({
        async build() {
          const content = await readFile(join(root, 'state.ts'), 'utf-8');
          indexed.push(content);
          await writeFile(stagingPath, content);
          started.resolve();
          await release.promise;
        },
        async update() {
          const content = await readFile(join(root, 'state.ts'), 'utf-8');
          indexed.push(content);
          await writeFile(stagingPath, content);
        },
      }),
    });
    const baseResult = svc.scheduleUpdate({ generation: 1, commitOid: base, changedFiles: [], forceRebuild: true });
    await started.promise;
    const newerResult = svc.scheduleUpdate({ generation: 1, commitOid: newer, changedFiles: ['state.ts'] });
    const olderResult = svc.scheduleUpdate({ generation: 1, commitOid: older, changedFiles: ['state.ts'] });
    release.resolve();
    expect((await baseResult).commitOid).toBe(base);
    expect((await newerResult).commitOid).toBe(newer);
    expect(await olderResult).toMatchObject({ status: 'discarded-stale', commitOid: older });
    expect(indexed).toEqual(["export const state = 'base';\n", "export const state = 'newer';\n"]);
    expect(await readFile(dbPath, 'utf-8')).toContain('newer');
    expect(svc.getStatus()).toMatchObject({ lastCommitOid: newer, discardedStaleCount: 1 });
    expect(await svc.scheduleUpdate({ generation: 1, commitOid: older, changedFiles: ['state.ts'] }))
      .toMatchObject({ status: 'discarded-stale', commitOid: older });
    expect(await svc.scheduleUpdate({ generation: 1, commitOid: base, changedFiles: [] }))
      .toMatchObject({ status: 'discarded-stale', commitOid: base });
    expect(svc.getStatus()).toMatchObject({ lastCommitOid: newer, appliedUpdateCount: 2, discardedStaleCount: 3 });
    await svc.close();
  });

  it('handles skipped-empty, generation switch in pending queue, and builder error cleanup', async () => {
    const dbPath = join(workDir, 'kb-target.db');
    let gen = 1;
    const gate = deferred();
    const started = deferred();
    let failNext = false;

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: mockGit,
      getCurrentGeneration: () => gen,
      startMcpServer: false,
      builderFactory: async (stagingPath) => ({
        async build() {
          if (failNext) throw new Error('boom');
          await writeFile(stagingPath, `gen-${gen}`, 'utf-8');
          started.resolve();
          await gate.promise;
        },
        async update() {
          if (failNext) throw new Error('boom');
          await writeFile(stagingPath, `upd-${gen}`, 'utf-8');
        },
      }),
    });

    const empty = await svc.scheduleUpdate({ generation: 1, commitOid: 'c0', changedFiles: [] });
    expect(empty.status).toBe('skipped-empty');

    const p1 = svc.scheduleUpdate({ generation: 1, commitOid: 'c1', changedFiles: ['a.rs'] });
    await started.promise;

    // Enqueue pending gen 1, then bump to gen 2 and enqueue gen 2 -> pending gen 1 is discarded
    const p1Queued = svc.scheduleUpdate({ generation: 1, commitOid: 'c2', changedFiles: ['b.rs'] });
    gen = 2;
    const p2Queued = svc.scheduleUpdate({ generation: 2, commitOid: 'c3', changedFiles: ['c.rs'] });
    gate.resolve();

    const [r1, r1q, r2q] = await Promise.all([p1, p1Queued, p2Queued]);
    expect(r1.status).toBe('discarded-stale');
    expect(r1q.status).toBe('discarded-stale');
    expect(r2q.status).toBe('applied');
    expect(svc.getStatus().lastIndexedGeneration).toBe(2);

    // Builder failure propagates to caller and cleans up staging file
    failNext = true;
    await expect(
      svc.scheduleUpdate({ generation: 2, commitOid: 'c4', changedFiles: ['d.rs'] }),
    ).rejects.toThrow('boom');

    await svc.invalidate();
    expect(svc.getStatus().lastIndexedGeneration).toBeNull();
    await svc.close();
  });

  it('start() initializes the DB, starts the MCP server, fires onServerStarted, and is idempotent', async () => {
    const dbPath = join(workDir, 'kb-target-start.db');
    let serverStarts = 0;
    const startedUrls: string[] = [];

    const svc = new TargetIndexService({
      dbPath,
      targetRoot: workDir,
      gitRepo: mockGit,
      getCurrentGeneration: () => 1,
      builderFactory: async (stagingPath) => ({
        async build() {
          await writeFile(stagingPath, 'initial-db', 'utf-8');
        },
        async update() {},
      }),
      serverFactory: () => ({
        url: 'http://127.0.0.1:45123/mcp',
        async start() {
          serverStarts += 1;
        },
        async stop() {},
      }),
      onServerStarted: (url) => {
        startedUrls.push(url);
      },
    });

    const url1 = await svc.start({ generation: 1, commitOid: 'c-init' });
    expect(url1).toBe('http://127.0.0.1:45123/mcp');
    expect(serverStarts).toBe(1);
    expect(startedUrls).toEqual(['http://127.0.0.1:45123/mcp']);

    // Idempotent second call does not restart server
    const url2 = await svc.start({ generation: 1, commitOid: 'c-init' });
    expect(url2).toBe('http://127.0.0.1:45123/mcp');
    expect(serverStarts).toBe(1);

    await svc.close();
    expect(await svc.start()).toBeNull();
  });

  it('indexes real Lore snapshots pinned to Git trees, resolves absolute paths, and removes deleted files incrementally', async () => {
    const target = join(workDir, 'repo');
    await mkdir(target, { recursive: true });
    await git(target, 'init', '--quiet');
    await git(target, 'config', 'user.name', 'Index Test');
    await git(target, 'config', 'user.email', 'index@example.invalid');
    await writeFile(join(target, 'kept.ts'), 'export const kept = 1;\n');
    await writeFile(join(target, 'removed.ts'), 'export const removed = 2;\n');
    await git(target, 'add', '.');
    await git(target, 'commit', '--quiet', '-m', 'first');
    const first = await git(target, 'rev-parse', 'HEAD');
    await writeFile(join(target, 'kept.ts'), 'export const changed = 3;\n');
    await git(target, 'add', '.');
    await git(target, 'commit', '--quiet', '-m', 'second');
    const second = await git(target, 'rev-parse', 'HEAD');
    await rm(join(target, 'removed.ts'));
    await git(target, 'add', '-A');
    await git(target, 'commit', '--quiet', '-m', 'third');
    const third = await git(target, 'rev-parse', 'HEAD');
    await writeFile(join(target, 'kept.ts'), 'export const checkoutOnly = 4;\n');
    await writeFile(join(target, 'checkout-only.ts'), 'export const checkoutOnly = 5;\n');

    const dbPath = join(workDir, 'target.db');
    const roots: string[] = [];
    const calls: string[][] = [];
    const svc = new TargetIndexService({
      dbPath, targetRoot: target, getCurrentGeneration: () => 1, startMcpServer: false,
      builderFactory: async (db, root, opts) => {
        roots.push(root);
        const { IndexBuilder } = await import('@jafreck/lore');
        const builder = new IndexBuilder(db, { rootDir: root, branch: 'main', excludeGlobs: [...opts.excludeGlobs] }, undefined, {
          scip: false, lsp: false, embeddings: false, execution: opts.execution,
        });
        return {
          build: () => builder.build(),
          update: (files) => { calls.push(files); return builder.update(files); },
        };
      },
    });
    const list = (): string[] => {
      const db = openReadOnly(dbPath);
      try { return db.prepare('SELECT path FROM effective_files ORDER BY path').all().map((row: unknown) => (row as { path: string }).path); }
      finally { db.close(); }
    };
    try {
      await svc.scheduleUpdate({ generation: 1, commitOid: first, changedFiles: [], forceRebuild: true });
      expect(list()).toEqual([join(roots[0]!, 'kept.ts'), join(roots[0]!, 'removed.ts')]);
      await svc.scheduleUpdate({ generation: 1, commitOid: second, changedFiles: ['kept.ts'] });
      await svc.scheduleUpdate({ generation: 1, commitOid: third, changedFiles: [], forceRebuild: false }).then((result) => expect(result.status).toBe('applied'));
      expect(roots[0]).not.toBe(target);
      expect(new Set(roots).size).toBe(1);
      expect(calls).toEqual([[join(roots[0]!, 'kept.ts')], [join(roots[0]!, 'removed.ts')]]);
      expect(list()).toEqual([join(roots[0]!, 'kept.ts')]);
      const db = openReadOnly(dbPath);
      try {
        expect((db.prepare('SELECT source FROM effective_files WHERE path = ?').get(join(roots[0]!, 'kept.ts')) as { source: string }).source).toContain('changed');
      } finally { db.close(); }
    } finally { await svc.close(); }
  });
  it('only serves real indexed signatures for the matching tree and current generation', async () => {
    let generation = 1;
    let writeIndex = true;
    const svc = new TargetIndexService({
      dbPath: join(workDir, 'prompt-context.db'), targetRoot: workDir, gitRepo: mockGit,
      getCurrentGeneration: () => generation, startMcpServer: false,
      builderFactory: async (path, root) => {
        const build = async () => {
          if (!writeIndex) return;
          const db = openDb(path);
          try {
            db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 0)").run();
            const file = db.prepare("INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'go', 10, 'baseline', 0)")
              .run(join(root, 'api.go')).lastInsertRowid;
            db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation) VALUES (?, 'Run', 'function', 2, 4, 'func Run()', 1, 'baseline', 0)")
              .run(file);
          } finally {
            db.close();
          }
        };
        return { build, update: build };
      },
    });
    try {
      await svc.scheduleUpdate({ generation, commitOid: 'tree-1', changedFiles: [], forceRebuild: true });
      expect((await svc.readIndexedSignatures('tree-1', ['api.go'], false)).get('api.go')).toEqual([
        { path: 'api.go', firstLine: 3, kind: 'indexed signature', lines: ['func Run()'] },
      ]);
      expect((await svc.readIndexedSignatures('tree-2', ['api.go'], false)).size).toBe(0);
      writeIndex = false;
      await svc.scheduleUpdate({ generation, commitOid: 'tree-2', changedFiles: [] });
      expect((await svc.readIndexedSignatures('tree-2', ['api.go'], false)).size).toBe(0);
      generation++;
      expect((await svc.readIndexedSignatures('tree-1', ['api.go'], false)).size).toBe(0);
    } finally {
      await svc.close();
    }
  });
});
