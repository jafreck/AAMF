import { readFile } from 'node:fs/promises';
import { MismatchError } from '../errors.ts';
import { type PgWireClient, canonicalizeOutcome, compareOutcomes } from '../pgwire.ts';
import type { QueryOutcome, Scenario } from '../types.ts';
import { delay, sha256 } from '../util.ts';
import { suitePath, withPairedServers } from './helpers.ts';

type HermitageStep =
  | { id?: string; session: string; sql: string; blocking?: boolean }
  | { awaitStep: string }
  | { awaitDeadlock: [string, string] };

interface HermitageSuite {
  schedules: Array<{
    id: string;
    isolation: string;
    setup: string[];
    steps: HermitageStep[];
  }>;
}

interface PendingQuery {
  session: string;
  promise: Promise<QueryOutcome>;
}

async function resolveDeadlockPair(
  role: 'reference' | 'candidate',
  first: PendingQuery,
  second: PendingQuery,
  sessions: Map<string, PgWireClient>,
  scheduleId: string,
): Promise<string> {
  const winner = await Promise.race([
    first.promise.then(outcome => ({ index: 0 as const, outcome })),
    second.promise.then(outcome => ({ index: 1 as const, outcome })),
  ]);
  const victim = winner.index === 0 ? first : second;
  const survivor = winner.index === 0 ? second : first;
  if (winner.outcome.ok || winner.outcome.error?.sqlstate !== '40P01') {
    throw new MismatchError(
      `Hermitage ${scheduleId} deadlock (${role}) expected 40P01 victim, got ok=${winner.outcome.ok} sqlstate=${winner.outcome.error?.sqlstate}`,
      { caseId: 'isolation-hermitage-mvcc-ssi', phaseId: scheduleId },
    );
  }
  const victimConn = sessions.get(victim.session);
  if (victimConn) await victimConn.query('ROLLBACK');
  const survivorOutcome = await survivor.promise;
  if (!survivorOutcome.ok) {
    throw new MismatchError(
      `Hermitage ${scheduleId} deadlock (${role}) survivor failed after victim rollback: [${survivorOutcome.error?.sqlstate}] ${survivorOutcome.error?.message}`,
      { caseId: 'isolation-hermitage-mvcc-ssi', phaseId: scheduleId },
    );
  }
  return '40P01+ok';
}

async function waitForBlockedLocks(
  role: 'reference' | 'candidate',
  admin: PgWireClient,
  minWaiting: number,
  timeoutMs: number,
  scheduleId: string,
  allowEarlySettle: ReadonlyArray<Promise<unknown>> = [],
): Promise<void> {
  let settled = false;
  for (const promise of allowEarlySettle) {
    void promise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (settled) return;
    const res = await admin.query('SELECT count(*)::int FROM pg_locks WHERE NOT granted');
    const count = Number(res.results[0]?.rows[0]?.[0] ?? '0');
    if (res.ok && count >= minWaiting) return;
    await delay(15);
  }
  if (settled) return;
  throw new MismatchError(
    `Hermitage ${scheduleId} (${role}) timed out waiting for ${minWaiting} blocked lock(s) in pg_locks`,
    { caseId: 'isolation-hermitage-mvcc-ssi', phaseId: scheduleId },
  );
}

export const ISOLATION_SCENARIOS: readonly Scenario[] = Object.freeze<Scenario[]>([
  {
    id: 'isolation-hermitage-mvcc-ssi',
    category: 'mvcc-and-isolation',
    unit: 'isolation',
    description: 'Live C-vs-Rust Hermitage MVCC, SSI, blocking lock-wait, and deadlock (40P01) schedules',
    async run(ctx) {
      const suite = JSON.parse(await readFile(suitePath(ctx, 'hermitage-isolation.json'), 'utf8')) as HermitageSuite;
      return withPairedServers(
        ctx,
        'hermitage',
        async (refServer, candServer) => {
          const trace: string[] = [];
          let stepsExecuted = 0;
          for (const schedule of suite.schedules) {
            const refSessions = new Map<string, PgWireClient>();
            const candSessions = new Map<string, PgWireClient>();
            const refPending = new Map<string, PendingQuery>();
            const candPending = new Map<string, PendingQuery>();
            const getPair = async (name: string): Promise<[PgWireClient, PgWireClient]> => {
              if (!refSessions.has(name)) {
                refSessions.set(name, await refServer.openClient());
                candSessions.set(name, await candServer.openClient());
              }
              return [refSessions.get(name)!, candSessions.get(name)!];
            };
            try {
              const [refAdmin, candAdmin] = await getPair('admin');
              for (const sql of schedule.setup) {
                const r = await refAdmin.query(sql);
                const c = await candAdmin.query(sql);
                const diff = compareOutcomes(r, c, { checkTags: false });
                if (diff) {
                  throw new MismatchError(`Hermitage ${schedule.id} setup mismatch: ${diff}`, {
                    caseId: 'isolation-hermitage-mvcc-ssi',
                    phaseId: schedule.id,
                  });
                }
              }
              for (let index = 0; index < schedule.steps.length; index += 1) {
                const step = schedule.steps[index];
                stepsExecuted += 1;
                if ('awaitStep' in step) {
                  const rPending = refPending.get(step.awaitStep);
                  const cPending = candPending.get(step.awaitStep);
                  if (!rPending || !cPending) {
                    throw new MismatchError(`Missing pending blocking step ${step.awaitStep} in ${schedule.id}`, {
                      caseId: 'isolation-hermitage-mvcc-ssi',
                      phaseId: schedule.id,
                    });
                  }
                  refPending.delete(step.awaitStep);
                  candPending.delete(step.awaitStep);
                  const [r, c] = await Promise.all([rPending.promise, cPending.promise]);
                  const diff = compareOutcomes(r, c, { ordered: true });
                  if (diff) {
                    throw new MismatchError(`Hermitage ${schedule.id} await ${step.awaitStep}: ${diff}`, {
                      caseId: 'isolation-hermitage-mvcc-ssi',
                      phaseId: schedule.id,
                    });
                  }
                  trace.push(`${schedule.id}:${step.awaitStep}:${sha256(JSON.stringify(canonicalizeOutcome(c, { ordered: true })))}`);
                } else if ('awaitDeadlock' in step) {
                  const [id1, id2] = step.awaitDeadlock;
                  const r1 = refPending.get(id1);
                  const r2 = refPending.get(id2);
                  const c1 = candPending.get(id1);
                  const c2 = candPending.get(id2);
                  if (!r1 || !r2 || !c1 || !c2) {
                    throw new MismatchError(`Missing deadlock pair [${id1}, ${id2}] in ${schedule.id}`, {
                      caseId: 'isolation-hermitage-mvcc-ssi',
                      phaseId: schedule.id,
                    });
                  }
                  refPending.delete(id1);
                  refPending.delete(id2);
                  candPending.delete(id1);
                  candPending.delete(id2);
                  const [refSig, candSig] = await Promise.all([
                    resolveDeadlockPair('reference', r1, r2, refSessions, schedule.id),
                    resolveDeadlockPair('candidate', c1, c2, candSessions, schedule.id),
                  ]);
                  trace.push(`${schedule.id}:deadlock:${refSig}:${candSig}`);
                } else if (step.blocking) {
                  const stepId = step.id ?? `step-${index}`;
                  const [refConn, candConn] = await getPair(step.session);
                  refPending.set(stepId, { session: step.session, promise: refConn.query(step.sql) });
                  candPending.set(stepId, { session: step.session, promise: candConn.query(step.sql) });
                  const expectedWaiting = refPending.size;
                  const refPromises = [...refPending.values()].map(item => item.promise);
                  const candPromises = [...candPending.values()].map(item => item.promise);
                  await Promise.all([
                    waitForBlockedLocks('reference', refAdmin, expectedWaiting, 5000, schedule.id, refPromises),
                    waitForBlockedLocks('candidate', candAdmin, expectedWaiting, 5000, schedule.id, candPromises),
                  ]);
                } else {
                  const [refConn, candConn] = await getPair(step.session);
                  const r = await refConn.query(step.sql);
                  const c = await candConn.query(step.sql);
                  const diff = compareOutcomes(r, c, { ordered: true });
                  if (diff) {
                    throw new MismatchError(
                      `Hermitage ${schedule.id} step ${index} (${step.session}: ${step.sql}): ${diff}`,
                      { caseId: 'isolation-hermitage-mvcc-ssi', phaseId: schedule.id },
                    );
                  }
                  trace.push(`${schedule.id}[${index}]:${sha256(JSON.stringify(canonicalizeOutcome(c, { ordered: true })))}`);
                }
              }
            } finally {
              for (const conn of refSessions.values()) conn.close();
              for (const conn of candSessions.values()) conn.close();
            }
          }
          return {
            detail: `${suite.schedules.length} Hermitage schedules (${stepsExecuted} steps including lock-waits and 40P01 deadlock) matched`,
            digest: sha256(trace.join('\n')),
          };
        },
        { extraArgs: ['-c', 'deadlock_timeout=50ms'] },
      );
    },
  },
]);
