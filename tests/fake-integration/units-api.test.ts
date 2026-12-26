import { fixture, request, unit } from './units-fixture.ts';
import { apiReservationCount, certificateVersion, foreignKeyViolations, unitVersionsFor } from '../shared/ledger-probes.ts';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { result } from '../../src/contracts.ts';
import { accepted } from '../../src/state/identity.ts';
import { latestPlanRevision } from '../../src/state/plan-revisions.ts';
import { readFacts } from '../../src/state/read-facts.ts';

it('repairs a breaking API in an already published sibling and replays the coordinated versions together', async () => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), unit('consumer', ['lib']), unit('later')]);
  await f.execute('run', 'unit:client');
  f.intercept.verify = async ({ scope, unit, cwd }) => {
    const broken = scope === 'unit' && unit?.id === 'client' && existsSync(join(cwd, 'lib/api')) &&
      readFileSync(join(cwd, 'client/module'), 'utf8') !== 'compatible';
    return [{ name: scope, passed: !broken, diagnostics: 'signature changed', durationMs: 1,
      findings: broken ? [{ id: 'call', message: 'stale call', paths: ['client/module'], obligations: [] }] : [] }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.scope[0] === 'consumer/module' && !existsSync(join(cwd, 'lib/api'))) return request('lib');
    if (a.role !== 'resolver') return undefined;
    expect(a.scope).toEqual(['client/module']);
    return 'compatible';
  };
  const head = await f.execute('resume', 'unit:consumer');
  expect(f.show(head.commit, 'client/module')).toBe('compatible');
  {
    using db = f.read();
    expect(unitVersionsFor(db, head.id)).toEqual(['client', 'consumer', 'lib']);
    expect(readFacts(db).confirmations.filter(row => row.acceptance === head.id)).toHaveLength(1);
  }
  const authored = [...f.edits];
  const replay = await f.execute({ retry: 'later' }, 'unit:consumer');
  expect(replay.tree).toBe(head.tree);
  expect(f.edits).toEqual(authored);
});

it('orders retained replay by the publication chain after out-of-order unit checkpoints', async () => {
  const f = await fixture([unit('later', ['a', 'b']), unit('lib'), unit('a', ['lib']), unit('b', ['lib'])], 2);
  const requested = new Set<string>();
  f.intercept.writer = async a => {
    if (a.job === 'task' && (a.scope[0] === 'a/module' || a.scope[0] === 'b/module') && !requested.has(a.scope[0])) {
      requested.add(a.scope[0]);
      return request('lib');
    }
    return a.job === 'integrate' && JSON.parse(a.instructions).requester ? `api:${JSON.parse(a.instructions).requester}` : undefined;
  };
  await f.execute('run', 'unit:b');
  await f.execute('resume', 'unit:a');
  const before = f.calls.length;
  const head = await f.execute({ retry: 'task:make-later' }, 'unit:later');
  expect(f.show(head.commit, 'lib/api')).toBe('api:a');
  expect(f.calls.slice(before).some(a => a.role === 'implementer' && a.scope[0] === 'later/module')).toBe(true);
});

it.each(['compatible', 'rewritten'])('retries a client task after a coordinated API revision with %s content', async content => {
  const f = await fixture([unit('lib'), unit('client', ['lib']), unit('consumer', ['lib', 'client']),
    unit('later')]);
  await f.execute('run', 'unit:client');
  let repaired = 'compatible';
  f.intercept.verify = async ({ scope, unit, cwd }) => {
    const broken = scope === 'unit' && unit?.id === 'client' && existsSync(join(cwd, 'lib/api')) &&
      readFileSync(join(cwd, 'client/module'), 'utf8') !== repaired;
    return [{ name: scope, passed: !broken, diagnostics: 'signature changed', durationMs: 1,
      findings: broken ? [{ id: 'call', message: 'stale call', paths: ['client/module'], obligations: [] }] : [] }];
  };
  f.intercept.writer = async (a, cwd) => {
    if (a.scope[0] === 'consumer/module' && !existsSync(join(cwd, 'lib/api'))) return request('lib');
    if (a.role !== 'resolver') return undefined;
    expect(a.scope).toEqual(['client/module']);
    return repaired;
  };
  const head = await f.execute('resume', 'unit:consumer');
  expect(f.show(head.commit, 'client/module')).toBe('compatible');
  repaired = content;
  const retried = await f.execute({ retry: 'task:make-client' }, 'unit:consumer');
  expect(f.show(retried.commit, 'client/module')).toBe(content);
  using db = f.read();
  expect(unitVersionsFor(db, retried.id)).toEqual(['client', 'consumer', 'lib']);
  expect(certificateVersion(db, retried.id, 'client')).toBe(retried.id);
  expect(foreignKeyViolations(db)).toEqual([]);
});

it('rejects a dynamic API request to a transitive ancestor', async () => {
  const f = await fixture([unit('lib'), unit('mid', ['lib']), unit('consumer', ['mid'])]);
  f.intercept.writer = async a => a.scope[0] === 'consumer/module' ? request('lib') : undefined;
  await expect(f.execute('run', 'unit:consumer'))
    .rejects.toThrow(/Unauthorized API request from consumer to lib.*direct dependency/);
  using db = f.read();
  expect(accepted(db, 'publish:consumer')).toBeUndefined();
  expect(apiReservationCount(db)).toBe(0);
});

it('canaries high-fan-out dependents before releasing the remaining wave and persists plan revisions', async () => {
  const f = await fixture([
    unit('core'),
    unit('d1', ['core']), unit('d2', ['core']), unit('d3', ['core']), unit('d4', ['core']),
    unit('top', ['d1', 'd2', 'd3', 'd4']),
  ], 1, 4);
  f.spec.verification.canaryFanOutThreshold = 4;
  f.spec.verification.canaryCount = 1;
  const startedOrder: string[] = [];
  f.intercept.writer = async a => {
    const name = a.scope[0].split('/')[0];
    if (name.startsWith('d')) {
      using db = f.read();
      startedOrder.push(`${name}:${accepted(db, 'publish:d1') ? 'after' : 'before'}`);
    }
    return undefined;
  };
  await f.execute('run', 'unit:top');
  expect(startedOrder[0]).toBe('d1:before');
  expect(startedOrder.slice(1).every(entry => entry.endsWith(':after'))).toBe(true);
  using db = f.read();
  expect(latestPlanRevision(db)?.revision).toBeGreaterThanOrEqual(1);
});

it('coalesces parallel apiChangeRequests from sibling dependents into a single upstream evolution', async () => {
  const f = await fixture([
    unit('lib'),
    unit('a', ['lib']),
    unit('b', ['lib']),
    unit('top', ['a', 'b']),
  ], 1, 2);
  const bothStarted = Promise.withResolvers<void>();
  let waiting = 0;
  const apiReasons: string[] = [];
  f.intercept.writer = async (a, cwd) => {
    const [file] = a.scope;
    if ((file === 'a/module' || file === 'b/module') && !existsSync(join(cwd, 'lib/api'))) {
      if (++waiting === 2) bothStarted.resolve();
      await bothStarted.promise;
      return result.parse({
        status: 'failed', summary: `need api for ${file}`,
        apiChangeRequest: { unit: 'lib', reason: `Add export for ${file}` },
      });
    }
    if (a.job === 'integrate' && JSON.parse(a.instructions).requester) {
      apiReasons.push(JSON.parse(a.instructions).reason);
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:top');
  expect(f.show(head.commit, 'lib/api')).toBe('lib/api');
  expect(apiReasons).toHaveLength(1);
  expect(apiReasons[0]).toContain('Add export for a/module');
  expect(apiReasons[0]).toContain('Add export for b/module');
  using db = f.read();
  expect(apiReservationCount(db)).toBe(1);
});

it('does not skip later-wave apiChangeRequests on an upstream previously coalesced in an earlier wave', async () => {
  const f = await fixture([
    unit('lib'),
    unit('a', ['lib']),
    unit('b', ['lib']),
    unit('c', ['lib', 'a', 'b']),
  ], 2, 2);
  const bothStarted = Promise.withResolvers<void>();
  let waiting = 0;
  const apiReasons: string[] = [];
  let apiCount = 0;
  f.intercept.writer = async (a, cwd) => {
    if (a.job === 'scaffold') return undefined;
    const [file] = a.scope;
    if ((file === 'a/module' || file === 'b/module') && !existsSync(join(cwd, 'lib/api'))) {
      if (++waiting === 2) bothStarted.resolve();
      await bothStarted.promise;
      return result.parse({
        status: 'failed', summary: `need wave1 api for ${file}`,
        apiChangeRequest: { unit: 'lib', reason: `Wave 1 export for ${file}` },
      });
    }
    if (file === 'c/module' && apiCount < 2) {
      return result.parse({
        status: 'failed', summary: 'need wave2 api for c',
        apiChangeRequest: { unit: 'lib', reason: 'Wave 2 export for c' },
      });
    }
    if (a.job === 'integrate' && JSON.parse(a.instructions).requester) {
      apiCount++;
      apiReasons.push(JSON.parse(a.instructions).reason);
      await mkdir(dirname(join(cwd, 'lib/api')), { recursive: true });
      await writeFile(join(cwd, 'lib/api'), `v${apiCount}`);
      return result.parse({ status: 'pass', summary: `api v${apiCount}`, outputFiles: ['lib/api'] });
    }
    return undefined;
  };
  const head = await f.execute('run', 'unit:c');
  expect(apiReasons).toHaveLength(2);
  expect(apiReasons[0]).toContain('Wave 1 export for a/module');
  expect(apiReasons[0]).toContain('Wave 1 export for b/module');
  expect(apiReasons[1]).toContain('Wave 2 export for c');
  expect(f.show(head.commit, 'lib/api')).toBe('v2');
});

it('schedules a targeted non-first dependent under high-fan-out canarying without deadlocking', async () => {
  const f = await fixture([
    unit('core'),
    unit('d1', ['core']), unit('d2', ['core']), unit('d3', ['core']), unit('d4', ['core']),
  ], 1, 2);
  f.spec.verification.canaryFanOutThreshold = 4;
  f.spec.verification.canaryCount = 1;
  const head = await f.execute('run', 'unit:d2');
  expect(head.name).toBe('publish:d2');
  using db = f.read();
  expect(accepted(db, 'publish:d2')).toBeDefined();
  expect(accepted(db, 'publish:d1')).toBeUndefined();
});
