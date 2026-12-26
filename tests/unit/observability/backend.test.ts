import { expect, expectTypeOf, it, vi } from 'vitest';
import { createBackend, type CostSummary, type MigrationBackend } from '../../../src/backend.ts';
import { formatInspectResult } from '../../../src/index.ts';
import { RunObservations } from '../../../src/observability/observations.ts';
import { parseInvalidation, refetch, type RevisionSnapshot } from '../../../src/observability/client/revision.ts';
import { event, SseRevisions } from '../../../src/observability/sse.ts';
import { queryRun, type RunReader } from '../../../src/state/read-model.ts';
import { claim, open, snapshot } from '../../../src/state/schema.ts';

function observations() {
  const db = open(':memory:');
  claim(db, {});
  const reader: RunReader = {
    snapshot: read => snapshot(db, () => read(queryRun(db))),
    changed: previous => {
      const marker = queryRun(db).marker;
      return marker.revision === previous.revision && marker.runId === ('runId' in previous ? previous.runId : previous.id) ? null : queryRun(db);
    },
    marker: () => queryRun(db).marker,
    maybeMarker: () => queryRun(db).marker,
    availability: () => 'ready',
  };
  const evidence = { read: vi.fn(async () => ({ state: 'not-included' as const })) };
  return { db, reader, evidence, service: new RunObservations(reader) };
}

it('exposes typed operational views and shares marker, liveness and report facts', () => {
  const { db, service } = observations();
  try {
    expectTypeOf(createBackend()).toEqualTypeOf<MigrationBackend>();
    expectTypeOf(service.inspect('cost')).toEqualTypeOf<CostSummary>();
    const overview = service.inspect();
    expect(overview).toMatchObject({ marker: service.marker(), liveness: 'unknown', counts: { sessions: 1 } });
    expect(service.snapshot()).toMatchObject({ marker: overview.marker, liveness: 'unknown' });
    expect(service.inspect('cost')).toMatchObject({ marker: overview.marker, usage: overview.usage });
    const cost = service.cursor('cost');
    expect(() => service.inspect('cost', { ...cost, revision: cost.revision + 1 })).toThrow(/Stale cursor/);
    expect(() => service.inspect('status', cost)).toThrow(/cursor view/);
    expect(service.report('json')).toMatchObject({ marker: overview.marker, id: overview.runId, liveness: 'unknown' });
    expect(service.report()).toContain('Liveness');
    expect(formatInspectResult({ cost: 1 })).toBe('{\n  "cost": 1\n}');
  } finally {
    db.close();
  }
});

it('exposes bounded inspector availability separately from snapshots', () => {
  const { db, service } = observations();
  try {
    expect(service.inspector([])).toEqual({ state: 'not-included', value: [] });
    expect(service.inspector([99])).toEqual({ state: 'absent', value: [], marker: service.marker() });
  } finally {
    db.close();
  }
});

it('emits only invalidations and refetches a newer snapshot without regressing', async () => {
  const updates = new SseRevisions();
  const first = { availability: 'ready', runId: 'run', revision: 1 };
  const withRows = { ...first, attempts: ['private'] };
  expect(event(withRows)).toBe(event(first));
  expect(updates.next(first)).toBe('id: 1\ndata: {"availability":"ready","runId":"run","revision":1}\n\n');
  expect(updates.next(first)).toBeNull();
  expect(updates.next({ availability: 'absent', runId: null, revision: null })).toBe(event({ availability: 'absent', runId: null, revision: null }));
  expect(() => parseInvalidation({ availability: 'ready', runId: 'run', revision: -1 })).toThrow(/Invalid/);
  const read = vi.fn(async () => ({ id: 'run', revision: 2 }));
  expect(await refetch(read, { id: 'run', revision: 1 }, first)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(await refetch(read, { id: 'run', revision: 1 }, { ...first, revision: 2 })).toEqual({ id: 'run', revision: 2 });
  expect(read).toHaveBeenCalledOnce();
  await expect(refetch(async () => ({ id: 'run', revision: 1 }), { id: 'run', revision: 1 }, { ...first, revision: 2 }))
    .rejects.toThrow(/Stale snapshot/);
  await expect(refetch(async () => ({ id: 'replaced', revision: 8 }), { id: 'run', revision: 1 }, { ...first, revision: 2 }))
    .rejects.toThrow(/Stale snapshot/);
  expect(await refetch(read, { id: 'run', revision: 1 }, { availability: 'absent', runId: null, revision: null })).toBeNull();
  const running = { availability: 'ready', runId: 'run', revision: 1, liveness: 'running' as const, phase: 'indexing' as const, stage: null };
  expect(updates.next(running)).toBe(`id: 1\ndata: ${JSON.stringify(running)}\n\n`);
  expect(updates.next(running)).toBeNull();
  const stageOne = { ...running, phase: 'executing' as const, stage: 1 as const };
  expect(updates.next(stageOne)).toBe(`id: 1\ndata: ${JSON.stringify(stageOne)}\n\n`);
  expect(parseInvalidation(stageOne)).toEqual(stageOne);
  expect(() => parseInvalidation({ ...stageOne, liveness: 'alive' })).toThrow(/Invalid/);
  expect(() => parseInvalidation({ ...stageOne, phase: 'unknown' })).toThrow(/Invalid/);
  const liveRead = vi.fn(async (): Promise<RevisionSnapshot> => ({
    id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 },
  }));
  expect(await refetch(liveRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'indexing', stage: null } }, stageOne))
    .toEqual({ id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } });
  expect(await refetch(liveRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } }, stageOne)).toBeNull();
  const clearedRead = vi.fn(async (): Promise<RevisionSnapshot> => ({ id: 'run', revision: 1, liveness: 'unknown', live: null }));
  expect(await refetch(clearedRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } }, first))
    .toEqual({ id: 'run', revision: 1, liveness: 'unknown', live: null });
});

it('projects active live status only when the lock probe reports running for the owning session', () => {
  const { db, reader } = observations();
  try {
    const overview = new RunObservations(reader).snapshot();
    let current = { active: true as boolean | undefined, status: {
      runId: overview.id, session: overview.owner!, phase: 'indexing' as const, stage: null, started: 1, updated: 2, pid: 42,
    } };
    const service = new RunObservations(reader, () => null, () => current);
    expect(service.snapshot()).toMatchObject({ liveness: 'running', live: current.status });
    current = { ...current, status: { ...current.status, session: 'other' } };
    expect(service.snapshot()).toMatchObject({ liveness: 'running', live: null });
    current = { ...current, active: false, status: { ...current.status, session: overview.owner! } };
    expect(service.snapshot()).toMatchObject({ liveness: 'stopped', live: null });
  } finally {
    db.close();
  }
});
