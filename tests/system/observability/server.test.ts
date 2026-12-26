import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { serve } from '../../../src/observability/server.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import { addGuidance, finishAttempt, recordCheckpoint, savePlan, setRunHead, startAttempt } from '../../../src/state/store.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('React Flow dashboard HTTP and SSE server', () => {
  it('serves bundled React HTML, JSON snapshot, attempt detail, and SSE invalidation', async () => {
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
        const html = await htmlRes.text();
        expect(html).toContain('id="snapshot"');
        expect(html).toContain('AAMF');

        const snapRes = await fetch(`${baseUrl}/api/snapshot`);
        expect(snapRes.status).toBe(200);
        const snap = await snapRes.json() as { units: unknown[]; guidance: unknown[]; totals: { calls: number } };
        expect(snap.units).toHaveLength(3);
        expect(snap.guidance).toHaveLength(1);
        expect(snap.totals.calls).toBe(1);

        const attRes = await fetch(`${baseUrl}/api/attempt/1`);
        expect(attRes.status).toBe(200);
        const attempt = await attRes.json() as { id: number; summary: string };
        expect(attempt.id).toBe(1);
        expect(attempt.summary).toBe('Implemented alpha-a');

        const missingRes = await fetch(`${baseUrl}/api/attempt/999`);
        expect(missingRes.status).toBe(404);

        const sseRes = await fetch(`${baseUrl}/api/events`, {
          headers: { accept: 'text/event-stream' },
        });
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
        const reader = sseRes.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!buffer.includes('\n\n')) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        expect(buffer).toContain('event: invalidation');
        expect(buffer).toContain('"availability":"ready"');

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
});
