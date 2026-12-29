import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCodebase } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { acquireAdvisoryLock } from '../../../src/advisory-lock.ts';
import type { ClusterGraph } from '../../../src/contracts.ts';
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
} from '../../../src/state/store.ts';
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
        expect(html).toContain('<title>RAA · sample</title>');
        expect(html).toContain('.pill-verifying');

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

  it('serves rolled-up ClusterGraph from /api/lore and supports /api/lore?prefix=... drill-down with validation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-obs-lore-'));
    const sourceDir = join(root, 'source');
    const stateDir = join(root, 'state');
    const dbPath = join(stateDir, 'run.db');
    const loreDbPath = join(stateDir, 'lore.db');
    const spec = makeSpec(root);
    try {
      await mkdir(join(sourceDir, 'src', 'parser'), { recursive: true });
      await mkdir(join(sourceDir, 'src', 'core'), { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await writeFile(join(sourceDir, 'src', 'parser', 'ast.ts'), 'export interface Node { kind: string; }\n', 'utf8');
      await writeFile(join(sourceDir, 'src', 'parser', 'lexer.ts'), 'export function lex(s: string) { return s.split(" "); }\n', 'utf8');
      await writeFile(join(sourceDir, 'src', 'core', 'main.ts'), 'export function run() { return 1; }\n', 'utf8');
      await indexCodebase({ rootDir: sourceDir, dbPath: loreDbPath, runIndexers: false, respectGitignore: false });

      {
        using db = open(dbPath);
        const writer = claim(db, spec);
        finish(writer, 'paused');
      }

      const server = await serve(dbPath, 0, { entryPoints: ['src/core/main.ts'] });
      try {
        const addr = server.address();
        if (!addr || typeof addr !== 'object') throw new Error('Expected TCP address');
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const rootRes = await fetch(`${baseUrl}/api/lore`);
        expect(rootRes.status).toBe(200);
        const rootGraph = await rootRes.json() as ClusterGraph;
        expect(rootGraph.prefix).toBe('');
        expect(rootGraph.totalFiles).toBe(3);
        expect(rootGraph.entryPoints).toEqual(['src/core/main.ts']);

        const drilledRes = await fetch(`${baseUrl}/api/lore?prefix=src/parser`);
        expect(drilledRes.status).toBe(200);
        const drilled = await drilledRes.json() as ClusterGraph;
        expect(drilled.prefix).toBe('src/parser');
        expect(drilled.totalFiles).toBe(2);
        expect(drilled.clusters.map(c => c.id)).toEqual(['src/parser/ast.ts', 'src/parser/lexer.ts']);

        const badRes = await fetch(`${baseUrl}/api/lore?prefix=../etc`);
        expect(badRes.status).toBe(400);

        const trailingSlashRes = await fetch(`${baseUrl}/api/lore?prefix=src/parser/`);
        expect(trailingSlashRes.status).toBe(200);
        const trailingDrilled = await trailingSlashRes.json() as ClusterGraph;
        expect(trailingDrilled.prefix).toBe('src/parser');
        expect(trailingDrilled.totalFiles).toBe(2);

        const emptyPrefixRes = await fetch(`${baseUrl}/api/lore?prefix=`);
        expect(emptyPrefixRes.status).toBe(200);
        expect((await emptyPrefixRes.json() as ClusterGraph).totalFiles).toBe(3);

        const missingPrefixRes = await fetch(`${baseUrl}/api/lore?prefix=does/not/exist`);
        expect(missingPrefixRes.status).toBe(200);
        const missingGraph = await missingPrefixRes.json() as ClusterGraph;
        expect(missingGraph.prefix).toBe('does/not/exist');
        expect(missingGraph.totalFiles).toBe(0);

        for (const badPrefix of ['/', '/etc', '%20', 'src//parser', '.git']) {
          const invalidRes = await fetch(`${baseUrl}/api/lore?prefix=${badPrefix}`);
          expect(invalidRes.status).toBe(400);
        }
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
