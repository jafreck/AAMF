import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCodebase } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { acquireAdvisoryLock } from '../../../src/advisory-lock.ts';
import { createBackend, type ControlPlane, type ControlStatus } from '../../../src/backend.ts';
import { parseConfig } from '../../../src/config.ts';
import { DomainError } from '../../../src/contracts.ts';
import { createTaskCodeReader, sanitizeSpecForDisplay } from '../../../src/observability/control.ts';
import type { DashboardLoreCommunityDetail, DashboardLoreGraph } from '../../../src/observability/model.ts';
import { serve } from '../../../src/observability/server.ts';
import { openLiveSession } from '../../../src/state/live.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  addGuidance,
  finishAttempt,
  recordCheckpoint,
  savePlan,
  setRunHead,
  startAttempt,
  updateTask,
  updateUnit,
} from '../../../src/state/store.ts';
import { openGit } from '../../../src/workspace/index.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

async function readNextSseFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  decoder: TextDecoder,
  state: { buffer: string },
): Promise<string> {
  while (!state.buffer.includes('\n\n')) {
    const chunk = await reader.read();
    if (chunk.done) break;
    state.buffer += decoder.decode(chunk.value, { stream: true });
  }
  const idx = state.buffer.indexOf('\n\n');
  if (idx === -1) {
    const rest = state.buffer;
    state.buffer = '';
    return rest;
  }
  const frame = state.buffer.slice(0, idx);
  state.buffer = state.buffer.slice(idx + 2);
  return frame;
}

describe('React Flow dashboard HTTP and SSE server', () => {
  it('serves bundled React HTML, JSON snapshot, attempt detail, strict validation, and SSE invalidation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-obs-'));
    const dbPath = join(root, 'run.db');
    const spec = makeSpec(root);
    try {
      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        savePlan(writer, makeMultiUnitPlan());
        const rev = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
        setRunHead(writer, rev, 'running');
        recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });
        addGuidance(db, { scope: 'unit', targetId: 'alpha', body: 'Keep alpha pure' });
        const attemptId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', model: 'sonnet' });
        finishAttempt(writer, attemptId, { status: 'passed', summary: 'Implemented alpha-a', usage: { input: 200, output: 50, cost: 0.005 } });
        finish(writer, 'paused');
      }

      const server = await serve(dbPath, 0);
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const htmlRes = await fetch(`${baseUrl}/`);
        expect(htmlRes.status).toBe(200);
        expect(htmlRes.headers.get('cache-control')).toBe('no-store');
        const html = await htmlRes.text();
        expect(html).toContain('id="snapshot"');
        expect(html).toContain('<title>RewriteAlmostAnything · sample</title>');
        expect(html).toContain('[data-status="verifying"]');

        const jsRes = await fetch(`${baseUrl}/app.js`);
        expect(jsRes.status).toBe(200);
        expect(jsRes.headers.get('cache-control')).toBe('no-cache');
        const etag = jsRes.headers.get('etag');
        expect(etag).toBeTruthy();
        expect((await jsRes.text()).length).toBeGreaterThan(0);

        const js304Res = await fetch(`${baseUrl}/app.js`, { headers: { 'if-none-match': etag! } });
        expect(js304Res.status).toBe(304);
        expect(js304Res.headers.get('cache-control')).toBe('no-cache');
        expect(js304Res.headers.get('etag')).toBe(etag);
        expect(await js304Res.text()).toBe('');

        const summaryRes = await fetch(`${baseUrl}/api/summary`);
        expect(summaryRes.status).toBe(200);
        expect(summaryRes.headers.get('cache-control')).toBe('no-store');
        const summary = await summaryRes.json() as {
          availability: string;
          summary: { units: { total: number }; totals: { calls: number }; activeGuidance: unknown[] } | null;
        };
        expect(summary.availability).toBe('ready');
        expect(summary.summary?.units.total).toBe(3);
        expect(summary.summary?.totals.calls).toBe(1);
        expect(summary.summary?.activeGuidance).toHaveLength(1);

        const unitsPage1Res = await fetch(`${baseUrl}/api/units?limit=2&offset=0`);
        expect(unitsPage1Res.status).toBe(200);
        const unitsPage1 = await unitsPage1Res.json() as { items: { id: string }[]; total: number; hasMore: boolean };
        expect(unitsPage1.total).toBe(3);
        expect(unitsPage1.hasMore).toBe(true);
        expect(unitsPage1.items.map(u => u.id)).toEqual(['alpha', 'beta']);

        const unitsPage2Res = await fetch(`${baseUrl}/api/units?limit=2&offset=2&status=`);
        expect(unitsPage2Res.status).toBe(200);
        const unitsPage2 = await unitsPage2Res.json() as {
          items: { id: string; dependsOn: string[] }[];
          total: number;
          hasMore: boolean;
        };
        expect(unitsPage2.total).toBe(3);
        expect(unitsPage2.hasMore).toBe(false);
        expect(unitsPage2.items.map(u => u.id)).toEqual(['app']);
        expect(unitsPage2.items[0]!.dependsOn).toEqual(['alpha', 'beta']);

        const attemptsPageRes = await fetch(`${baseUrl}/api/attempts?unit=alpha&task=&status=passed&limit=10&offset=0`);
        expect(attemptsPageRes.status).toBe(200);
        const attemptsPage = await attemptsPageRes.json() as {
          items: { id: number; unitId: string }[];
          total: number;
          hasMore: boolean;
        };
        expect(attemptsPage.total).toBe(1);
        expect(attemptsPage.hasMore).toBe(false);
        expect(attemptsPage.items.map(a => a.id)).toEqual([1]);

        for (const badQuery of ['?offset=', '?limit=', '?limit=0', '?limit=1e2', '?offset=-1', '?offset=01']) {
          expect((await fetch(`${baseUrl}/api/units${badQuery}`)).status).toBe(400);
          expect((await fetch(`${baseUrl}/api/attempts${badQuery}`)).status).toBe(400);
        }

        const snapRes = await fetch(`${baseUrl}/api/snapshot`);
        expect(snapRes.status).toBe(200);
        expect(snapRes.headers.get('cache-control')).toBe('no-store');
        const snap = await snapRes.json() as { units: unknown[]; guidance: unknown[]; totals: { calls: number } };
        expect(snap.units).toHaveLength(3);
        expect(snap.guidance).toHaveLength(1);
        expect(snap.totals.calls).toBe(1);

        const loreRes = await fetch(`${baseUrl}/api/lore`);
        expect(loreRes.status).toBe(200);
        expect(loreRes.headers.get('cache-control')).toBe('no-store');
        expect(await loreRes.json()).toBeNull();

        const readOnlyConfigRes = await fetch(`${baseUrl}/api/config`);
        expect(readOnlyConfigRes.status).toBe(404);

        const bareControlRes = await fetch(`${baseUrl}/api/control`);
        expect(bareControlRes.status).toBe(200);
        const bareControl = await bareControlRes.json() as { canReadCode: boolean; status: { writable: boolean } };
        expect(bareControl.status.writable).toBe(false);
        expect(bareControl.canReadCode).toBe(false);

        const bareCodeRes = await fetch(`${baseUrl}/api/task/alpha-a/code`);
        expect(bareCodeRes.status).toBe(501);
        const bareFileRes = await fetch(`${baseUrl}/api/task/alpha-a/file?side=source&path=a.ts`);
        expect(bareFileRes.status).toBe(501);

        const attRes = await fetch(`${baseUrl}/api/attempt/1`);
        expect(attRes.status).toBe(200);
        expect(attRes.headers.get('cache-control')).toBe('no-store');
        const attempt = await attRes.json() as { id: number; summary: string };
        expect(attempt.id).toBe(1);
        expect(attempt.summary).toBe('Implemented alpha-a');

        for (const badId of ['', '0', '-1', '1e2', '01', '%201', '1.5', 'abc']) {
          const badRes = await fetch(`${baseUrl}/api/attempt/${badId}`);
          expect(badRes.status).toBe(400);
          expect(badRes.headers.get('cache-control')).toBe('no-store');
        }

        const missingRes = await fetch(`${baseUrl}/api/attempt/999`);
        expect(missingRes.status).toBe(404);
        expect(missingRes.headers.get('cache-control')).toBe('no-store');

        const sseRes = await fetch(`${baseUrl}/api/events`, {
          headers: { accept: 'text/event-stream' },
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
        const reader = sseRes.body!.getReader();
        const frame = await readNextSseFrame(reader, new TextDecoder(), { buffer: '' });
        expect(frame).toContain('event: invalidation');
        expect(frame).toContain('"availability":"ready"');
        expect(frame).toContain('"liveDetail":null');

        await new Promise<void>(resolve => server.close(() => resolve()));
        await reader.cancel().catch(() => undefined);
      } finally {
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }

      const readOnlyWithConfigServer = await serve(dbPath, 0, {
        configSummary: {
          name: spec.name,
          sourcePath: spec.source.path,
          sourceLanguages: spec.source.languages,
          targetPath: spec.target.path,
          targetLanguage: spec.target.language,
          stateDir: spec.stateDir,
          runtime: spec.agents.runtime,
          concurrency: spec.agents.concurrency,
          reviewMode: spec.checks.review,
          lintMode: spec.checks.lint,
          hasOracle: false,
          maxRepairAttempts: spec.budgets.maxRepairAttempts,
          maxReviewRounds: spec.budgets.maxReviewRounds,
          onExhausted: spec.budgets.onExhausted,
        },
        configDocument: {
          path: join(root, 'migration.config.json'),
          config: sanitizeSpecForDisplay(spec),
        },
      });
      try {
        const addr = readOnlyWithConfigServer.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const roBaseUrl = `http://127.0.0.1:${addr.port}`;
        const roControlRes = await fetch(`${roBaseUrl}/api/control`);
        expect(roControlRes.status).toBe(200);
        const roControl = await roControlRes.json() as {
          config: { name: string } | null;
          status: { writable: boolean };
        };
        expect(roControl.status.writable).toBe(false);
        expect(roControl.config?.name).toBe('sample');

        const roConfigRes = await fetch(`${roBaseUrl}/api/config`);
        expect(roConfigRes.status).toBe(200);
        const roConfig = await roConfigRes.json() as { path: string; config: { name: string } };
        expect(roConfig.path).toBe(join(root, 'migration.config.json'));
        expect(roConfig.config.name).toBe('sample');
      } finally {
        await new Promise<void>(resolve => readOnlyWithConfigServer.close(() => resolve()));
      }

      const emptyServer = await serve(join(root, 'missing.db'), 0);
      try {
        const addr = emptyServer.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const res = await fetch(`http://127.0.0.1:${addr.port}/api/attempt/1`);
        expect(res.status).toBe(404);
      } finally {
        await new Promise<void>(resolve => emptyServer.close(() => resolve()));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('broadcasts live.detail changes across multiple SSE clients via shared poller', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-obs-live-'));
    const dbPath = join(root, 'run.db');
    const spec = makeSpec(root);
    let releaseLock: (() => void) | null = null;
    let liveSession: ReturnType<typeof openLiveSession> | null = null;
    try {
      using db = open(dbPath);
      const writer = claim(db, spec);
      releaseLock = acquireAdvisoryLock(join(root, 'session.lock'), 'Session');
      liveSession = openLiveSession(dbPath, { runId: writer.runId, session: writer.session });
      liveSession.report({ phase: 'executing', detail: 'unit alpha' });

      const server = await serve(dbPath, 0);
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const [sse1, sse2] = await Promise.all([
          fetch(`${baseUrl}/api/events`, { headers: { accept: 'text/event-stream' } }),
          fetch(`${baseUrl}/api/events`, { headers: { accept: 'text/event-stream' } }),
        ]);
        const reader1 = sse1.body!.getReader();
        const reader2 = sse2.body!.getReader();
        const decoder1 = new TextDecoder();
        const decoder2 = new TextDecoder();
        const state1 = { buffer: '' };
        const state2 = { buffer: '' };

        const [first1, first2] = await Promise.all([
          readNextSseFrame(reader1, decoder1, state1),
          readNextSseFrame(reader2, decoder2, state2),
        ]);
        expect(first1).toContain('"liveActive":true');
        expect(first1).toContain('"liveDetail":"unit alpha"');
        expect(first2).toContain('"liveDetail":"unit alpha"');

        liveSession.report({ phase: 'executing', detail: 'unit beta' });

        const [next1, next2] = await Promise.all([
          readNextSseFrame(reader1, decoder1, state1),
          readNextSseFrame(reader2, decoder2, state2),
        ]);
        expect(next1).toContain('"liveDetail":"unit beta"');
        expect(next2).toContain('"liveDetail":"unit beta"');

        await new Promise<void>(resolve => server.close(() => resolve()));
        await Promise.all([
          reader1.cancel().catch(() => undefined),
          reader2.cancel().catch(() => undefined),
        ]);
      } finally {
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }
      finish(writer, 'paused');
    } finally {
      liveSession?.close();
      releaseLock?.();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves authenticated control-plane endpoints, retry preview, task code diff, and SSE control updates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-obs-ctrl-'));
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const dbPath = join(stateDir, 'run.db');
    try {
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(sourceDir, 'a.ts'), 'export const answer = 42;\n', 'utf8');

      const spec = parseConfig({
        name: 'ctrl-test',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      let runId: string;
      let baseCommit: string;
      let taskCommit: string;
      let secondTaskCommit: string;
      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        runId = writer.runId;
        savePlan(writer, makeMultiUnitPlan());
        await using git = await openGit(spec, runId);
        const initRev = await git.initial();
        baseCommit = initRev.commit;
        const committed = await git.checkout(initRev, async cwd => {
          await mkdir(join(cwd, 'src/alpha'), { recursive: true });
          await writeFile(join(cwd, 'src/alpha/a.js'), 'export const answer = 42;\n', 'utf8');
          return git.commitWorktree(cwd, initRev, 'Implement alpha-a', { unitId: 'alpha', taskId: 'alpha-a', kind: 'task' });
        });
        taskCommit = committed.revision.commit;
        const committedB = await git.checkout(committed.revision, async cwd => {
          await writeFile(join(cwd, 'src/alpha/b.js'), 'export const second = 2;\n', 'utf8');
          return git.commitWorktree(cwd, committed.revision, 'Implement alpha-b', { unitId: 'alpha', taskId: 'alpha-b', kind: 'task' });
        });
        secondTaskCommit = committedB.revision.commit;
        setRunHead(writer, committedB.revision, 'paused');
        recordCheckpoint(writer, { name: 'final', stage: 4, revision: committedB.revision });
        updateUnit(writer, 'alpha', { status: 'done', baseCommit, mergedCommit: secondTaskCommit });
        updateUnit(writer, 'beta', { status: 'done' });
        updateUnit(writer, 'app', { status: 'done' });
        updateTask(writer, 'alpha-a', { status: 'done', baseCommit, commitSha: taskCommit });
        updateTask(writer, 'alpha-b', { status: 'done', baseCommit, commitSha: secondTaskCommit });
        updateTask(writer, 'beta-c', { status: 'pending' });
        updateTask(writer, 'app-main', { status: 'done' });
        finish(writer, 'paused');
      }

      const backend = createBackend();
      const listeners = new Set<() => void>();
      let status: ControlStatus = { writable: true, managedActive: false, activeAction: null, lastError: null };
      const control: ControlPlane = {
        configSummary: () => ({
          name: spec.name,
          sourcePath: spec.source.path,
          sourceLanguages: spec.source.languages,
          targetPath: spec.target.path,
          targetLanguage: spec.target.language,
          stateDir: spec.stateDir,
          runtime: spec.agents.runtime,
          concurrency: spec.agents.concurrency,
          reviewMode: spec.checks.review,
          lintMode: spec.checks.lint,
          hasOracle: false,
          maxRepairAttempts: spec.budgets.maxRepairAttempts,
          maxReviewRounds: spec.budgets.maxReviewRounds,
          onExhausted: spec.budgets.onExhausted,
        }),
        configDocument: () => ({
          path: join(root, 'migration.config.json'),
          config: sanitizeSpecForDisplay(spec),
        }),
        status: () => status,
        preflight: async () => ({ ok: true, node: process.version, files: 1, indexers: ['ts'], commands: [] }),
        start: async () => {
          status = { writable: true, managedActive: true, activeAction: 'run', lastError: null };
          for (const listener of listeners) listener();
          return status;
        },
        resume: async () => {
          status = { writable: true, managedActive: true, activeAction: 'resume', lastError: null };
          for (const listener of listeners) listener();
          return status;
        },
        cancel: async () => {
          status = { writable: true, managedActive: false, activeAction: null, lastError: null };
          for (const listener of listeners) listener();
          return status;
        },
        previewRetry: target => backend.open(spec).previewUndo(target),
        retry: async target => {
          if (target === 'unit:alpha') {
            throw new DomainError('conflict', 'Another migration session is currently active');
          }
          if (target === 'unit:beta') {
            throw new Error('Unexpected interactive stream failure');
          }
          status = { writable: true, managedActive: true, activeAction: `retry ${target}`, lastError: null };
          for (const listener of listeners) listener();
          return status;
        },
        replan: async unitId => {
          status = { writable: true, managedActive: true, activeAction: `replan ${unitId}`, lastError: null };
          for (const listener of listeners) listener();
          return status;
        },
        addGuidance: input => backend.open(spec).addGuidance(input),
        setGuidanceActive: (id, active) => backend.open(spec).setGuidanceActive(id, active),
        exportRef: (source, options) => backend.open(spec).export(source, options),
        taskCode: taskId => backend.open(spec).readTaskCode(taskId),
        taskCodeFile: (taskId, side, filePath) => backend.open(spec).readTaskCodeFile(taskId, side, filePath),
        subscribe: listener => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      };

      const server = await serve(dbPath, 0, { control });
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const html = await (await fetch(`${baseUrl}/`)).text();
        const match = /<script type="application\/json" id="control">([\s\S]*?)<\/script>/.exec(html);
        expect(match).not.toBeNull();
        const bootstrap = JSON.parse(match![1]!) as { token: string; config: { name: string }; status: ControlStatus };
        expect(bootstrap.config.name).toBe('ctrl-test');
        expect(bootstrap.status.writable).toBe(true);
        const token = bootstrap.token;

        const configRes = await fetch(`${baseUrl}/api/config`);
        expect(configRes.status).toBe(200);
        const configDoc = await configRes.json() as { path: string; config: { name: string } };
        expect(configDoc.path).toBe(join(root, 'migration.config.json'));
        expect(configDoc.config.name).toBe('ctrl-test');

        const unauth = await fetch(`${baseUrl}/api/preflight`, { method: 'POST', body: '{}' });
        expect(unauth.status).toBe(403);

        const badOrigin = await fetch(`${baseUrl}/api/preflight`, {
          method: 'POST',
          headers: { 'x-raa-token': token, origin: 'http://evil.example' },
          body: '{}',
        });
        expect(badOrigin.status).toBe(403);

        const preflightRes = await fetch(`${baseUrl}/api/preflight`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: '{}',
        });
        expect(preflightRes.status).toBe(200);
        expect((await preflightRes.json() as { ok: boolean }).ok).toBe(true);

        const previewRes = await fetch(`${baseUrl}/api/retry/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ target: 'unit:alpha' }),
        });
        expect(previewRes.status).toBe(200);
        const preview = await previewRes.json() as { invalidatedUnits: string[]; preservedUnits: string[] };
        expect(preview.invalidatedUnits).toEqual(['alpha', 'app']);
        expect(preview.preservedUnits).toEqual(['beta']);

        const missingPreviewRes = await fetch(`${baseUrl}/api/retry/preview`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ target: 'unit:missing' }),
        });
        expect(missingPreviewRes.status).toBe(404);

        const conflictRetryRes = await fetch(`${baseUrl}/api/retry`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ target: 'unit:alpha' }),
        });
        expect(conflictRetryRes.status).toBe(409);

        const unexpectedRetryRes = await fetch(`${baseUrl}/api/retry`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ target: 'unit:beta' }),
        });
        expect(unexpectedRetryRes.status).toBe(500);

        const codeRes = await fetch(`${baseUrl}/api/task/alpha-a/code`);
        expect(codeRes.status).toBe(200);
        const code = await codeRes.json() as {
          sources: string[];
          targets: { path: string; change: string }[];
        };
        expect(code.sources).toEqual(['a.ts']);
        expect(code.targets).toEqual([{ path: 'src/alpha/a.js', change: 'added' }]);

        const srcFileRes = await fetch(`${baseUrl}/api/task/alpha-a/file?side=source&path=a.ts`);
        expect(srcFileRes.status).toBe(200);
        const srcFile = await srcFileRes.json() as { file: { content: string }; diff: string | null };
        expect(srcFile.file.content).toContain('answer = 42');
        expect(srcFile.diff).toBeNull();

        const tgtFileRes = await fetch(`${baseUrl}/api/task/alpha-a/file?side=target&path=${encodeURIComponent('src/alpha/a.js')}`);
        expect(tgtFileRes.status).toBe(200);
        const tgtFile = await tgtFileRes.json() as { file: { content: string }; diff: string };
        expect(tgtFile.file.content).toContain('answer = 42');
        expect(tgtFile.diff).toContain('+export const answer = 42;');

        const missingFile = await fetch(`${baseUrl}/api/task/alpha-a/file?side=source&path=other.ts`);
        expect(missingFile.status).toBe(404);

        const missingCode = await fetch(`${baseUrl}/api/task/does-not-exist/code`);
        expect(missingCode.status).toBe(404);

        const malformedTaskCode = await fetch(`${baseUrl}/api/task/%E0%A4%A/code`);
        expect(malformedTaskCode.status).toBe(400);

        const taskBCodeRes = await fetch(`${baseUrl}/api/task/alpha-b/code`);
        expect(taskBCodeRes.status).toBe(200);
        const taskBCode = await taskBCodeRes.json() as { targets: { path: string; change: string }[] };
        expect(taskBCode.targets).toEqual([{ path: 'src/alpha/b.js', change: 'added' }]);

        const pendingCodeRes = await fetch(`${baseUrl}/api/task/beta-c/code`);
        expect(pendingCodeRes.status).toBe(200);
        const pendingCode = await pendingCodeRes.json() as { commitSha: string | null; targets: { path: string; change: string }[] };
        expect(pendingCode.commitSha).toBeNull();
        expect(pendingCode.targets).toEqual([{ path: 'src/beta/c.js', change: 'planned' }]);

        const outsideFile = join(root, 'secret.txt');
        await writeFile(outsideFile, 'top-secret\n', 'utf8');
        await symlink(outsideFile, join(sourceDir, 'b.ts'));
        const symlinkRes = await fetch(`${baseUrl}/api/task/alpha-b/file?side=source&path=b.ts`);
        expect(symlinkRes.status).toBe(200);
        const symlinkPayload = await symlinkRes.json() as { file: { missing: boolean; content: string | null } };
        expect(symlinkPayload.file.missing).toBe(true);
        expect(symlinkPayload.file.content).toBeNull();

        const rebindStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
          const req = httpRequest(
            { hostname: '127.0.0.1', port: addr.port, path: '/api/snapshot', headers: { host: 'evil.example' } },
            res => {
              res.resume();
              resolveStatus(res.statusCode ?? 0);
            },
          );
          req.once('error', rejectStatus);
          req.end();
        });
        expect(rebindStatus).toBe(403);

        const badFlagRetry = await fetch(`${baseUrl}/api/retry`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ target: '--dry-run' }),
        });
        expect(badFlagRetry.status).toBe(400);

        const missingTargetGuidance = await fetch(`${baseUrl}/api/guidance`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ scope: 'unit', body: 'Missing targetId' }),
        });
        expect(missingTargetGuidance.status).toBe(400);

        const unknownGuidanceToggle = await fetch(`${baseUrl}/api/guidance/9999/toggle`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ active: false }),
        });
        expect(unknownGuidanceToggle.status).toBe(404);

        const holdRunLock = acquireAdvisoryLock(join(stateDir, 'run.lock'), 'Run');
        try {
          const liveGuidanceRes = await fetch(`${baseUrl}/api/guidance`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-raa-token': token },
            body: JSON.stringify({ scope: 'unit', targetId: 'alpha', body: 'Use strict types' }),
          });
          expect(liveGuidanceRes.status).toBe(201);
          const created = await liveGuidanceRes.json() as { id: number; active: boolean };
          expect(created.active).toBe(true);

          const toggleRes = await fetch(`${baseUrl}/api/guidance/${created.id}/toggle`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-raa-token': token },
            body: JSON.stringify({ active: false }),
          });
          expect(toggleRes.status).toBe(200);
          expect((await toggleRes.json() as { active: boolean }).active).toBe(false);
        } finally {
          holdRunLock();
        }

        const exportRes = await fetch(`${baseUrl}/api/export`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ source: 'final', ref: 'refs/heads/exported-ui' }),
        });
        expect(exportRes.status).toBe(200);

        const runRes = await fetch(`${baseUrl}/api/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: JSON.stringify({ until: 'plan' }),
        });
        expect(runRes.status).toBe(202);
        expect((await runRes.json() as { status: ControlStatus }).status.managedActive).toBe(true);

        const cancelRes = await fetch(`${baseUrl}/api/cancel`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': token },
          body: '{}',
        });
        expect(cancelRes.status).toBe(200);
        expect((await cancelRes.json() as { status: ControlStatus }).status.managedActive).toBe(false);
      } finally {
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }

      const readOnlyCodeServer = await serve(dbPath, 0, {
        codeReader: createTaskCodeReader(spec, backend),
      });
      try {
        const roAddr = readOnlyCodeServer.address();
        if (!roAddr || typeof roAddr !== 'object') throw new Error('Expected TCP address');
        const roBaseUrl = `http://127.0.0.1:${roAddr.port}`;

        const roHtml = await (await fetch(`${roBaseUrl}/`)).text();
        const roMatch = /<script type="application\/json" id="control">([\s\S]*?)<\/script>/.exec(roHtml);
        expect(roMatch).not.toBeNull();
        const roBootstrap = JSON.parse(roMatch![1]!) as {
          token: string;
          status: ControlStatus;
          canReadCode: boolean;
        };
        expect(roBootstrap.status.writable).toBe(false);
        expect(roBootstrap.canReadCode).toBe(true);

        const roControlRes = await fetch(`${roBaseUrl}/api/control`);
        expect(roControlRes.status).toBe(200);
        const roControl = await roControlRes.json() as { status: ControlStatus; canReadCode: boolean };
        expect(roControl.status.writable).toBe(false);
        expect(roControl.canReadCode).toBe(true);

        const roCodeRes = await fetch(`${roBaseUrl}/api/task/alpha-a/code`);
        expect(roCodeRes.status).toBe(200);
        const roCode = await roCodeRes.json() as {
          sources: string[];
          targets: { path: string; change: string }[];
        };
        expect(roCode.sources).toEqual(['a.ts']);
        expect(roCode.targets).toEqual([{ path: 'src/alpha/a.js', change: 'added' }]);

        const roFileRes = await fetch(`${roBaseUrl}/api/task/alpha-a/file?side=target&path=${encodeURIComponent('src/alpha/a.js')}`);
        expect(roFileRes.status).toBe(200);
        const roFile = await roFileRes.json() as { file: { content: string }; diff: string };
        expect(roFile.file.content).toContain('answer = 42');
        expect(roFile.diff).toContain('+export const answer = 42;');

        const roMutateRes = await fetch(`${roBaseUrl}/api/run`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-raa-token': roBootstrap.token },
          body: '{}',
        });
        expect(roMutateRes.status).toBe(501);
      } finally {
        if (readOnlyCodeServer.listening) {
          await new Promise<void>(resolve => readOnlyCodeServer.close(() => resolve()));
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('serves cached multi-level Lore community drill-down (depth >= 2), validates parent IDs, and joins whole and split unit ownership', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-obs-lore-'));
    const sourceDir = join(root, 'source');
    const stateDir = join(root, 'state');
    const dbPath = join(stateDir, 'run.db');
    const lorePath = join(stateDir, 'lore.db');
    try {
      await mkdir(stateDir, { recursive: true });
      const createdFiles: string[] = [];
      for (let d = 0; d < 4; d++) {
        for (let s = 0; s < 7; s++) {
          for (let f = 0; f < 2; f++) {
            const rel = `d${d}/s${s}/f${f}.ts`;
            const abs = join(sourceDir, rel);
            await mkdir(join(sourceDir, `d${d}`, `s${s}`), { recursive: true });
            await writeFile(abs, `export const v_${d}_${s}_${f} = ${f};\nexport const w_${d}_${s}_${f} = ${f + 1};\n`, 'utf8');
            createdFiles.push(rel);
          }
        }
      }

      await indexCodebase({
        rootDir: await realpath(sourceDir),
        dbPath: lorePath,
        respectGitignore: false,
        runIndexers: false,
      });

      const spec = parseConfig({
        name: 'lore-drilldown',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'], entryPoints: ['d0/s0/f0.ts'] },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        savePlan(writer, {
          architecture: 'Multi-unit architecture with whole-file and split-file ownership',
          skippedSources: [],
          units: [
            {
              id: 'unit-alpha',
              root: 'out/alpha',
              contract: 'Owns d0/s0/f0.ts top half and d0/s0/f1.ts',
              dependsOn: [],
              tasks: [
                {
                  id: 'task-alpha-1',
                  description: 'Migrate f0 top and f1',
                  sources: ['d0/s0/f0.ts', 'd0/s0/f1.ts'],
                  paths: ['out/alpha/a.js'],
                  dependsOn: [],
                  ranges: [{ path: 'd0/s0/f0.ts', start: 1, end: 1 }],
                },
              ],
            },
            {
              id: 'unit-beta',
              root: 'out/beta',
              contract: 'Owns d0/s0/f0.ts bottom half and remaining files',
              dependsOn: [],
              tasks: [
                {
                  id: 'task-beta-1',
                  description: 'Migrate f0 bottom and rest',
                  sources: ['d0/s0/f0.ts', ...createdFiles.filter(f => f !== 'd0/s0/f0.ts' && f !== 'd0/s0/f1.ts')],
                  paths: ['out/beta/b.js'],
                  dependsOn: [],
                  ranges: [{ path: 'd0/s0/f0.ts', start: 2, end: 2 }],
                },
              ],
            },
          ],
        });
        finish(writer, 'paused');
      }

      const server = await serve(dbPath, 0, { entryPoints: ['d0/s0/f0.ts'] });
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const html = await (await fetch(`${baseUrl}/`)).text();
        const loreTagMatch = /<script type="application\/json" id="lore">([\s\S]*?)<\/script>/.exec(html);
        expect(loreTagMatch).not.toBeNull();
        const embeddedLore = JSON.parse(loreTagMatch![1]!) as DashboardLoreGraph;
        expect(embeddedLore.totals.files).toBe(56);
        expect(embeddedLore.level).toBeGreaterThanOrEqual(2);

        const rootRes = await fetch(`${baseUrl}/api/lore`);
        expect(rootRes.status).toBe(200);
        const rootGraph = await rootRes.json() as DashboardLoreGraph;
        expect(rootGraph).toEqual(embeddedLore);
        expect(rootGraph.nodes.some(node => node.hasEntryPoint)).toBe(true);
        const entryRoot = rootGraph.nodes.find(node => node.hasEntryPoint)!;
        expect(entryRoot.canDrillDown).toBe(true);
        expect(entryRoot.hasSplitFile).toBe(true);
        expect(entryRoot.skipped).toBe(false);
        expect(entryRoot.unitIds).toContain('unit-alpha');
        expect(entryRoot.unitIds).toContain('unit-beta');

        const detailRes = await fetch(`${baseUrl}/api/lore/community?id=${encodeURIComponent(entryRoot.id)}`);
        expect(detailRes.status).toBe(200);
        const detail = await detailRes.json() as DashboardLoreCommunityDetail;
        expect(detail.id).toBe(entryRoot.id);
        expect(detail.totalWholeFiles).toBe(detail.wholeFiles.length);
        expect(detail.totalPartialFiles).toBe(detail.partialFiles.length);
        expect(detail.hasEntryPoint).toBe(true);
        expect(detail.hasSplitFile).toBe(true);
        expect(detail.unitIds).toEqual(['unit-alpha', 'unit-beta']);
        const alphaOwner = detail.unitOwnership.find(o => o.unitId === 'unit-alpha');
        const betaOwner = detail.unitOwnership.find(o => o.unitId === 'unit-beta');
        expect(alphaOwner?.wholeFiles).toContain('d0/s0/f1.ts');
        expect(alphaOwner?.totalWholeFiles).toBe(alphaOwner?.wholeFiles.length);
        expect(alphaOwner?.totalPartialFiles).toBe(1);
        expect(alphaOwner?.partialFiles).toEqual([{ filePath: 'd0/s0/f0.ts', ranges: [{ start: 1, end: 1 }] }]);
        expect(betaOwner?.partialFiles).toEqual([{ filePath: 'd0/s0/f0.ts', ranges: [{ start: 2, end: 2 }] }]);

        const badDetailRes = await fetch(`${baseUrl}/api/lore/community?id=../evil`);
        expect(badDetailRes.status).toBe(400);
        const missingDetailRes = await fetch(`${baseUrl}/api/lore/community?id=c-000000000000`);
        expect(missingDetailRes.status).toBe(404);

        const depth1Res = await fetch(`${baseUrl}/api/lore?parent=${encodeURIComponent(entryRoot.id)}`);
        expect(depth1Res.status).toBe(200);
        const depth1 = await depth1Res.json() as DashboardLoreGraph;
        expect(depth1.parentId).toBe(entryRoot.id);
        expect(depth1.scope).toEqual([{ id: entryRoot.id, label: entryRoot.label }]);
        const midNode = depth1.nodes.find(node => node.canDrillDown)!;
        expect(midNode).toBeDefined();

        const depth2Res = await fetch(`${baseUrl}/api/lore?parent=${encodeURIComponent(midNode.id)}`);
        expect(depth2Res.status).toBe(200);
        const depth2 = await depth2Res.json() as DashboardLoreGraph;
        expect(depth2.parentId).toBe(midNode.id);
        expect(depth2.scope).toEqual([
          { id: entryRoot.id, label: entryRoot.label },
          { id: midNode.id, label: midNode.label },
        ]);
        expect(depth2.nodes.length).toBeGreaterThanOrEqual(2);

        for (const invalidParent of ['', '../evil', 'bad/id', 'bad id', '-leading-dash']) {
          const badRes = await fetch(`${baseUrl}/api/lore?parent=${encodeURIComponent(invalidParent)}`);
          expect(badRes.status).toBe(400);
        }

        const missingRes = await fetch(`${baseUrl}/api/lore?parent=c-000000000000`);
        expect(missingRes.status).toBe(404);
      } finally {
        if (server.listening) {
          await new Promise<void>(resolve => server.close(() => resolve()));
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('classifies modified, deleted, added, and planned target files in readTaskCode', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-task-code-'));
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const dbPath = join(stateDir, 'run.db');
    try {
      await mkdir(sourceDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(sourceDir, 'a.ts'), 'export const a = 1;\n', 'utf8');

      const spec = parseConfig({
        name: 'task-code-changes',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'] },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        savePlan(writer, {
          architecture: 'Single-unit change-status test',
          skippedSources: [],
          units: [
            {
              id: 'core',
              root: 'src',
              contract: 'Core module',
              dependsOn: [],
              tasks: [
                {
                  id: 'core-1',
                  description: 'Modify, delete, add, and leave planned',
                  sources: ['a.ts'],
                  paths: ['src/mod.js', 'src/untouched.js', 'src/uncreated.js'],
                  dependsOn: [],
                },
                {
                  id: 'core-2',
                  description: 'Pending task with only planned paths',
                  sources: ['a.ts'],
                  paths: ['src/future.js'],
                  dependsOn: ['core-1'],
                },
              ],
            },
          ],
        });

        await using git = await openGit(spec, writer.runId);
        const initRev = await git.initial();
        const seeded = await git.checkout(initRev, async cwd => {
          await mkdir(join(cwd, 'src'), { recursive: true });
          await writeFile(join(cwd, 'src/mod.js'), 'export const mod = 1;\n', 'utf8');
          await writeFile(join(cwd, 'src/del.js'), 'export const del = 1;\n', 'utf8');
          await writeFile(join(cwd, 'src/untouched.js'), 'export const untouched = 1;\n', 'utf8');
          return (await git.commitWorktree(cwd, initRev, 'seed base', { unitId: 'core', kind: 'scaffold' })).revision;
        });
        const taskCommit = await git.checkout(seeded, async cwd => {
          await writeFile(join(cwd, 'src/mod.js'), 'export const mod = 2;\n', 'utf8');
          await rm(join(cwd, 'src/del.js'));
          await writeFile(join(cwd, 'src/added.js'), 'export const added = 3;\n', 'utf8');
          return (await git.commitWorktree(cwd, seeded, 'task changes', { unitId: 'core', taskId: 'core-1', kind: 'task' })).revision;
        });

        setRunHead(writer, taskCommit, 'paused');
        updateTask(writer, 'core-1', { status: 'done', baseCommit: seeded.commit, commitSha: taskCommit.commit });
        updateTask(writer, 'core-2', { status: 'pending' });
        finish(writer, 'paused');
      }

      const backend = createBackend();
      const doneCode = await backend.open(spec).readTaskCode('core-1');
      expect(doneCode.targets).toEqual([
        { path: 'src/added.js', change: 'added' },
        { path: 'src/del.js', change: 'deleted' },
        { path: 'src/mod.js', change: 'modified' },
        { path: 'src/uncreated.js', change: 'planned' },
        { path: 'src/untouched.js', change: 'modified' },
      ]);

      const pendingCode = await backend.open(spec).readTaskCode('core-2');
      expect(pendingCode.commitSha).toBeNull();
      expect(pendingCode.targets).toEqual([{ path: 'src/future.js', change: 'planned' }]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
