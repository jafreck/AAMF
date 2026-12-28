import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { acquireAdvisoryLock } from '../../../src/advisory-lock.ts';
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
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-obs-'));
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
        expect(html).toContain('<title>AAMF · sample</title>');
        expect(html).toContain('[data-status="verifying"]');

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
    const root = await mkdtemp(join(tmpdir(), 'aamf-sys-obs-live-'));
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
});
