import { expect, it, vi } from 'vitest';
import { Details } from '../../../src/observability/client/details.ts';
import { detailHeaders, type AttemptDetail } from '../../../src/observability/model.ts';
import { RunObservations } from '../../../src/observability/observations.ts';
import { attemptResponse } from '../../../src/observability/server.ts';
import { projectAttemptDetails } from '../../../src/state/query-projections.ts';
import { CursorError, queryRun, type RunReader } from '../../../src/state/read-model.ts';
import { finish, snapshot } from '../../../src/state/schema.ts';
import { fixture } from '../../shared/ledger.ts';

function observationsFixture() {
  const { db, writer, candidate } = fixture();
  const reader: RunReader = {
    snapshot: read => snapshot(db, () => read(queryRun(db))),
    changed: previous => {
      const current = queryRun(db);
      return current.marker.revision === previous.revision && current.marker.runId === ('runId' in previous ? previous.runId : previous.id)
        ? null : current;
    },
    marker: () => queryRun(db).marker,
    maybeMarker: () => queryRun(db).marker,
    availability: () => 'ready',
  };
  const evidence = { read: async () => ({ state: 'not-included' as const }) };
  return { writer, candidate, service: new RunObservations(reader, evidence) };
}

function detail(id: number, feedback: string): AttemptDetail {
  return { id, feedback, assignments: [], gates: [], findings: [] };
}

function response(rows: AttemptDetail[], runId: string, revision: number) {
  return new Response(JSON.stringify(rows), { headers: { [detailHeaders.runId]: runId, [detailHeaders.revision]: String(revision) } });
}

function url(input: Parameters<typeof fetch>[0]) {
  return typeof input === 'string' ? new URL(input, 'http://localhost') : input instanceof URL ? input : new URL(input.url);
}

it('binds inspector detail to the same snapshot as its cursor and exposes its marker', () => {
  const { writer, candidate, service: observations } = observationsFixture();
  const attempt = candidate('detail').input.attempt;
  const marker = observations.marker();
  const cursor = observations.cursor('inspector', String(attempt));
  expect(cursor).toEqual({ ...marker, view: 'inspector', scope: String(attempt), ordering: 'id', offset: 0 });
  expect(observations.inspector([attempt], cursor)).toMatchObject({ state: 'available', marker, value: [{ id: attempt }] });
  expect(observations.inspector([99], observations.cursor('inspector', '99'))).toEqual({ state: 'absent', value: [], marker });
  expect(() => observations.inspector([attempt], { ...cursor, scope: '99' })).toThrow(CursorError);
  finish(writer, 'paused');
  const latest = observations.marker();
  expect(latest.revision).toBeGreaterThan(marker.revision);
  expect(() => observations.inspector([attempt], cursor)).toThrow(expect.objectContaining({ marker: latest }));
  expect(observations.inspector([attempt], observations.cursor('inspector', String(attempt)))).toMatchObject({ state: 'available', marker: latest });
});

it('returns inspector marker headers and rejects stale cursors without opening a network connection', () => {
  const { writer, candidate, service: observations } = observationsFixture();
  const attempt = candidate('detail').input.attempt;
  const marker = observations.marker();
  const cursor = observations.cursor('inspector', String(attempt));
  expect(attemptResponse(observations, [0], null).status).toBe(400);
  const first = attemptResponse(observations, [attempt], JSON.stringify(cursor));
  expect(first.status).toBe(200);
  expect(first.headers).toMatchObject({ [detailHeaders.runId]: marker.runId, [detailHeaders.revision]: String(marker.revision) });
  expect(JSON.parse(first.body)).toMatchObject([{ id: attempt }]);
  expect(attemptResponse(observations, [attempt], '{')).toEqual({ status: 409, headers: {
    [detailHeaders.runId]: marker.runId, [detailHeaders.revision]: String(marker.revision),
  }, body: 'Invalid cursor' });
  finish(writer, 'paused');
  const latest = observations.marker();
  const stale = attemptResponse(observations, [attempt], JSON.stringify(cursor));
  expect(stale.status).toBe(409);
  expect(stale.headers).toMatchObject({ [detailHeaders.runId]: latest.runId, [detailHeaders.revision]: String(latest.revision) });
  expect(stale.body).toBe('Stale cursor: run or revision changed');
});

it('sends scoped browser cursors and discards stale responses without releasing a newer pending request', async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  vi.stubGlobal('fetch', fetch);
  try {
    const details = new Details(true);
    details.bind({ runId: 'run', revision: 1 });
    const old = details.load([1], new Set([1]));
    const initial = url(fetch.mock.calls[0][0]);
    expect(initial.pathname).toBe('/api/attempts');
    expect(initial.searchParams.get('ids')).toBe('1');
    expect(JSON.parse(initial.searchParams.get('cursor')!)).toEqual({
      runId: 'run', revision: 1, view: 'inspector', scope: '1', ordering: 'id', offset: 0,
    });
    details.bind({ runId: 'run', revision: 2 });
    const current = details.load([1], new Set());
    expect(fetch).toHaveBeenCalledTimes(2);
    const next = url(fetch.mock.calls[1][0]);
    expect(JSON.parse(next.searchParams.get('cursor')!)).toMatchObject({ runId: 'run', revision: 2 });
    first.resolve(response([detail(1, 'old')], 'run', 1));
    expect(await old).toBe(false);
    expect(details.get(1)).toBeUndefined();
    expect(await details.load([1], new Set())).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    second.resolve(response([detail(1, 'new')], 'run', 2));
    expect(await current).toBe(true);
    expect(details.get(1)?.feedback).toBe('new');
    expect(details.broken).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('rejects mismatched response markers and stale cursor responses and retains settled detail across revisions', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(response([detail(1, 'initial')], 'run', 1))
    .mockResolvedValueOnce(response([detail(1, 'wrong revision')], 'run', 3))
    .mockResolvedValueOnce(new Response('Stale cursor', { status: 409, headers: { [detailHeaders.runId]: 'run', [detailHeaders.revision]: '3' } }))
    .mockResolvedValueOnce(response([detail(1, 'wrong run')], 'other', 2))
    .mockResolvedValueOnce(response([detail(1, 'settled')], 'run', 2))
    .mockResolvedValueOnce(new Response(JSON.stringify([detail(2, 'unmarked')])));
  vi.stubGlobal('fetch', fetch);
  try {
    const details = new Details(true);
    details.bind({ runId: 'run', revision: 1 });
    expect(await details.load([1], new Set([1]))).toBe(true);
    expect(details.provisional(1)).toBe(true);
    details.bind({ runId: 'run', revision: 2 });
    expect(details.get(1)?.feedback).toBe('initial');
    expect(await details.load([1], new Set())).toBe(false);
    expect(details.get(1)?.feedback).toBe('initial');
    expect(await details.load([1], new Set())).toBe(false);
    expect(await details.load([1], new Set())).toBe(false);
    expect(await details.load([1], new Set())).toBe(true);
    expect(details.get(1)?.feedback).toBe('settled');
    expect(details.provisional(1)).toBe(false);
    expect(await details.load([1], new Set())).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(details.broken).toBe(false);
    expect(await details.load([2], new Set())).toBe(false);
    expect(details.get(2)).toBeUndefined();
    expect(details.broken).toBe(true);
    details.bind({ runId: 'run', revision: 3 });
    expect(details.broken).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('preserves gate diagnostic tails and prevents verbose gates from starving invocation errors', () => {
  const noisy = `${'x'.repeat(40_000)}FINAL_COMPILER_ERROR`;
  const [projected] = projectAttemptDetails({
    attempts: [{ id: 1, feedback: 'failed' }],
    assignments: [{ id: 10, attempt: 1, role: 'implementer', input: '{}', result: '{"summary":"ok"}' }],
    invocations: [{ id: 'inv-1', assignment: 10, attempt: 1, model: 'm', started: 1, ended: 2,
      error: 'Agent transport failure', metadata: '{"retry":"initial"}', usage: '{"coverage":"unknown"}',
      rawResponseBytes: null, exitCode: 1, failureKind: 'transport', retryAfterMs: 500, reasoningTokens: null,
      premiumRequests: null }],
    gates: [1, 2, 3, 4, 5].map(verification => ({
      attempt: 1, verification, name: `gate-${verification}`, passed: verification === 5 ? 1 : 0, skipped: verification === 5 ? 1 : 0,
      exitCode: verification === 5 ? null : 1, diagnostics: noisy,
      waiver: null, findings: null, binding: null,
    })),
    findings: [{ id: 20, attempt: 1, code: 'err-1', severity: 'major', category: 'build', message: 'boom', paths: '["a.ts"]',
      evidence: null, test: null }],
  });
  expect(projected.truncated).toBe(true);
  expect(projected.gates[0]).toMatchObject({ passed: false, skipped: false });
  expect(projected.gates[4]).toMatchObject({ passed: true, skipped: true });
  expect(projected.gates[0].diagnostics).toContain('FINAL_COMPILER_ERROR');
  expect(projected.gates[0].diagnostics).toContain('earlier characters');
  expect(projected.assignments[0].invocations[0].error).toBe('Agent transport failure');
  expect(projected.assignments[0].invocations[0].diagnostics).toEqual({
    rawResponseBytes: null, exitCode: 1, failureKind: 'transport', retryAfterMs: 500, reasoningTokens: null,
    premiumRequests: null,
  });
  expect(projected.assignments[0].result).toEqual({ summary: 'ok' });
  expect(projected.findings[0]).toMatchObject({ code: 'err-1', message: 'boom', paths: ['a.ts'] });
});
