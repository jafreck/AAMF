import { expect, expectTypeOf, it, vi } from 'vitest';
import { AamfRuntime, createBackend, type CostSummary, type MigrationBackend } from '../../../src/backend.ts';
import { formatInspectResult, main } from '../../../src/index.ts';
import { offline } from '../../../src/observability/export.ts';
import { RunObservations } from '../../../src/observability/observations.ts';
import { offlineSnapshot, parseInvalidation, refetch, type RevisionSnapshot } from '../../../src/observability/client/revision.ts';
import { event, SseRevisions } from '../../../src/observability/sse.ts';
import { restoreExportRecords } from '../../../src/policy/observations.ts';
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
  return { db, reader, evidence, service: new RunObservations(reader, evidence) };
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
    expect(service.report()).toContain('liveness');
    expect(formatInspectResult({ cost: 1 })).toBe('{\n  "cost": 1\n}');
  } finally {
    db.close();
  }
});

it('exposes bounded evidence availability separately from snapshots and offline export', async () => {
  const { db, service, evidence } = observations();
  try {
    expect(service.inspector([])).toEqual({ state: 'not-included', value: [] });
    expect(service.inspector([99])).toEqual({ state: 'absent', value: [], marker: service.marker() });
    await expect(service.evidence({ kind: 'transcript', path: 'private.log' }, { offline: true }))
      .resolves.toEqual({ state: 'not-included' });
    expect(evidence.read).toHaveBeenCalledOnce();
    const output = service.exportOffline();
    expect(output.marker).toEqual(service.marker());
    expect(output.html).not.toContain('private.log');
    expect(output.html).toContain('data-export-page="0"');
    expect(output.pages.every(page => page.marker.revision === output.marker.revision)).toBe(true);
    const manifest = JSON.parse(output.html.match(/id="snapshot">([^<]+)<\/script>/)![1]);
    const pages = [...output.html.matchAll(/data-export-page="\d+">([^<]+)<\/script>/g)].map(match => JSON.parse(match[1]));
    expect(offlineSnapshot(manifest, pages)).toEqual(JSON.parse(JSON.stringify(service.snapshot())));
  } finally {
    db.close();
  }
});

it('checks start, every offline page and completion without merging revisions', () => {
  const marker = { runId: 'run', revision: 1 };
  const items = Array.from({ length: 26 }, (_, index) => index);
  const check = vi.fn(() => marker);
  const output = offline({ start: () => ({ marker, value: { items } }), marker: check }, value => JSON.stringify(value));
  expect(output.pages.map(page => page.records.length)).toEqual([25, 1]);
  expect(restoreExportRecords(output.pages.flatMap(page => page.records), output.shape)).toEqual({ items });
  expect(check).toHaveBeenCalledTimes(3);
  let revision = 1;
  expect(() => offline({
    start: () => ({ marker, value: { items } }),
    marker: () => ({ runId: 'run', revision }),
  }, value => {
    revision = 2;
    return JSON.stringify(value);
  })).toThrow(/Mixed export revisions/);
  expect(() => offline({
    start: () => ({ marker, value: { items } }),
    marker: () => ({ runId: 'other', revision: 1 }),
  }, value => JSON.stringify(value))).toThrow(/Mixed export revisions/);
  let checks = 0;
  expect(() => offline({
    start: () => ({ marker, value: { items } }),
    marker: () => ({ runId: 'run', revision: ++checks === 2 ? 2 : 1 }),
  }, value => JSON.stringify(value))).toThrow(/Mixed export revisions/);
  const mutable = { runId: 'run', revision: 1 };
  expect(() => offline({
    start: () => ({ marker: mutable, value: { items } }),
    marker: () => { mutable.revision = 2; return mutable; },
  }, value => JSON.stringify(value))).toThrow(/Mixed export revisions/);
});

it('preserves empty and nested array records across offline pages', () => {
  const marker = { runId: 'run', revision: 1 };
  const value = { items: [[1, 2]], empty: [], flow: { groups: [], nodes: Array.from({ length: 26 }, (_, index) => index), label: 'flow' } };
  const output = offline({ start: () => ({ marker, value }), marker: () => marker }, (_marker, pages, shape) =>
    JSON.stringify({ pages, shape }));
  expect(output.pages.map(page => page.records.length)).toEqual([25, 3]);
  expect(restoreExportRecords(output.pages.flatMap(page => page.records), output.shape)).toEqual(value);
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
  const stageOne = { ...running, phase: 'executing' as const, stage: 1 };
  expect(updates.next(stageOne)).toBe(`id: 1\ndata: ${JSON.stringify(stageOne)}\n\n`);
  expect(parseInvalidation(stageOne)).toEqual(stageOne);
  expect(() => parseInvalidation({ ...stageOne, liveness: 'alive' })).toThrow(/Invalid/);
  expect(() => parseInvalidation({ ...stageOne, phase: 'unknown' })).toThrow(/Invalid/);
  const liveRead = vi.fn(async () => ({ id: 'run', revision: 1, liveness: 'running' as const,
    live: { phase: 'executing' as 'executing' | 'indexing', stage: 1 as number | null } }));
  expect(await refetch(liveRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'indexing', stage: null } }, stageOne))
    .toEqual({ id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } });
  expect(await refetch(liveRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } }, stageOne)).toBeNull();
  const clearedRead = vi.fn(async (): Promise<RevisionSnapshot> => ({ id: 'run', revision: 1, liveness: 'unknown', live: null }));
  expect(await refetch(clearedRead, { id: 'run', revision: 1, liveness: 'running', live: { phase: 'executing', stage: 1 } }, first))
    .toEqual({ id: 'run', revision: 1, liveness: 'unknown', live: null });
});

it('projects active live status only when the lock probe reports running for the owning session', () => {
  const { db, reader, evidence } = observations();
  try {
    const overview = new RunObservations(reader, evidence).snapshot();
    let current = { active: true as boolean | undefined, status: {
      runId: overview.id, session: overview.owner!, phase: 'indexing' as const, stage: null, started: 1, updated: 2, pid: 42,
    } };
    const service = new RunObservations(reader, evidence, () => null, () => current);
    expect(service.snapshot()).toMatchObject({ liveness: 'running', live: current.status });
    current = { ...current, status: { ...current.status, session: 'other' } };
    expect(service.snapshot()).toMatchObject({ liveness: 'running', live: null });
    current = { ...current, active: false, status: { ...current.status, session: overview.owner! } };
    expect(service.snapshot()).toMatchObject({ liveness: 'stopped', live: null });
    expect(service.exportOffline().html).not.toContain('"phase":"indexing"');
  } finally {
    db.close();
  }
});

it('keeps explicit CLI plan preview separate from lifecycle execution', async () => {
  const preview = vi.spyOn(AamfRuntime.prototype, 'previewPlan').mockResolvedValue({
    version: 1, mode: 'Plan', executed: false, path: 'plan.json',
    plan: { architecture: 'preview', units: [{ id: 'unit', root: '.', contract: 'contract', mode: 'serial', dependsOn: [], wiring: {},
      tasks: [{ id: 'task', description: 'task', sources: ['source'], paths: ['target'], dependsOn: [], obligations: [] }] }],
      obligations: [{ id: 'rule', description: 'rule' }], finalization: { tests: ['test'], documentation: ['doc'] } },
  });
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    expect(await main(['visualize', '--plan', 'plan.json', '--json'])).toBe(0);
    expect(preview).toHaveBeenCalledWith('plan.json');
    expect(output).toHaveBeenCalledWith(expect.stringContaining('"executed": false'));
  } finally {
    preview.mockRestore();
    output.mockRestore();
  }
});
