import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { RunLockSet } from '../../src/workspace/run-lock.js';
import { projectRunState } from '../../src/observability/run-state-projector.js';

const startSession = { sessionId: 'original', generation: 0, pid: process.pid, hostname: 'test', command: 'run' } as const;
const invocation = {
  id: 'dispatch', generation: 0, sessionId: 'original', stage: 3, role: 'implementer', model: 'test',
  attempt: 1, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0,
  durationMs: 0, transportRetries: 0, status: 'ok',
} as const;

describe('owned telemetry writes', () => {
  let stateDir: string;
  let path: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'aamf-telemetry-fencing-'));
    path = join(stateDir, 'run.db');
  });
  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  it.each(['ownership', 'during-execution', 'before-terminal'])(
    'does not infer liveness after a kill at %s; only a verified handoff interrupts open work',
    async (crashPoint) => {
    const targetPath = join(stateDir, 'target');
    const targetLockDir = join(stateDir, 'locks');
    const locksInput = { runId: 'owned', projectName: 'owned', stateDir, targetPath, targetLockDir };
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      import { RunLedger } from ${JSON.stringify(new URL('../../src/workspace/run-ledger.ts', import.meta.url).href)};
      import { RunLockSet } from ${JSON.stringify(new URL('../../src/workspace/run-lock.ts', import.meta.url).href)};
      import { hostname } from 'node:os';
      await RunLockSet.acquire(${JSON.stringify(locksInput)});
      const ledger = new RunLedger(${JSON.stringify(path)});
      ledger.startSession({ ...${JSON.stringify(startSession)}, pid: process.pid, hostname: hostname() }, 'owned');
      if (${JSON.stringify(crashPoint)} !== 'ownership') {
        ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
        const spanId = ledger.startSpan({ spanId: 'stage', stage: 3, kind: 'stage', generation: 0, sessionId: 'original' });
        ledger.beginInvocation({ ...${JSON.stringify(invocation)}, spanId });
        if (${JSON.stringify(crashPoint)} === 'before-terminal') ledger.recordInvocation({ ...${JSON.stringify(invocation)}, spanId });
      }
      process.stdout.write('committed\\n');
      setInterval(() => {}, 60_000);
    `], { stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      await Promise.race([
        once(child.stdout, 'data'),
        closed.then(() => { throw new Error('Ledger writer exited before committing'); }),
      ]);
      await expect(RunLockSet.acquire(locksInput)).rejects.toThrow(/locked by another active process/);
    } finally {
      child.kill('SIGKILL');
      await closed;
    }

    const before = await projectRunState(stateDir);
    expect(before).toMatchObject({
      runId: 'owned', runStatus: 'unknown',
    });
    if (crashPoint !== 'ownership') expect(before?.sessions).toMatchObject([{ sessionId: 'original', exitStatus: 'running' }]);
    if (crashPoint !== 'ownership') expect(before?.sessions?.[0]).not.toHaveProperty('endedAt');

    const locks = await RunLockSet.acquire(locksInput);
    const ledger = new RunLedger(path);
    try {
      ledger.startSession({ ...startSession, sessionId: 'successor', command: 'resume' });
      expect(ledger.listSessions()[0]).toMatchObject({ exitStatus: 'interrupted', interruptedAt: expect.any(String) });
      expect(ledger.listSessions()[0]).not.toHaveProperty('endedAt');
      expect(ledger.listSessions()[1]).toMatchObject({ previousSessionId: 'original', generation: 0 });
      if (crashPoint !== 'ownership') {
        expect(ledger.listSpans()[0]).toMatchObject({ status: 'interrupted', interruptedAt: expect.any(String) });
        expect(ledger.listSpans()[0]).not.toHaveProperty('durationMs');
        expect(ledger.listInvocations()[0]).toMatchObject({
          status: crashPoint === 'before-terminal' ? 'ok' : 'interrupted', spanId: 'stage',
        });
      }
    } finally {
      ledger.close();
      await locks.release();
    }
  }, 30_000);

  it('rejects stale owners and generations without advertising a revision', () => {
    const old = new RunLedger(path);
    const next = new RunLedger(path);
    try {
      old.startSession(startSession, 'owned');
      old.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      old.startSpan({ spanId: 'old', sessionId: 'original', generation: 0, stage: 3, kind: 'unit' });
      old.beginInvocation({ ...invocation, spanId: 'old' });
      const oldVerification = old.beginVerification(0, { stage: 3, spanId: 'old', scopeKind: 'stage', scopeId: 'verify', treeOid: 'tree' });
      next.startSession({ ...startSession, sessionId: 'next', command: 'resume' });
      next.startSpan({ spanId: 'next-span', sessionId: 'next', generation: 0, stage: 3, kind: 'stage' });
      const nextVerification = next.beginVerification(0, { stage: 3, spanId: 'next-span', scopeKind: 'stage', scopeId: 'verify', treeOid: 'tree' });
      const generation = next.bumpGeneration('commit', 'test');
      const before = next.getRevision();
      expect(() => old.recordInvocation({ ...invocation, spanId: 'old' })).toThrow(/Stale run ledger owner/);
      expect(() => old.endSession('original', { status: 'completed' })).toThrow(/Stale run ledger owner/);
      expect(() => old.endVerification(0, oldVerification, true, [])).toThrow(/Stale run ledger owner/);
      expect(() => next.endVerification(0, nextVerification, true, [])).toThrow(/generation/i);
      expect(() => next.beginInvocation({ ...invocation, id: 'old-generation', sessionId: 'next' })).toThrow(/generation/i);
      expect(next.getRevision()).toEqual(before);
      expect(next.listVerifications()).toMatchObject([
        { id: oldVerification, status: 'interrupted', sessionId: 'original' },
        { id: nextVerification, status: 'interrupted', sessionId: 'next' },
      ]);
      expect(next.listGateResults()).toEqual([]);
      next.endSession('next', { status: 'completed', runStatus: 'completed' });
      expect(next.getRunMeta()).toMatchObject({ status: 'completed', generation });
      expect(next.getRevision()?.revision).toBe((before?.revision ?? -1) + 1);
    } finally {
      next.close();
      old.close();
    }
  });

  it('rolls back a failed terminal write and prevents later success from the same owner', () => {
    const ledger = new RunLedger(path);
    const fault = new DatabaseSync(path);
    try {
      ledger.startSession(startSession, 'owned');
      ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      ledger.startSpan({ spanId: 'active', sessionId: 'original', generation: 0, stage: 3, kind: 'unit' });
      const before = ledger.getRevision();
      fault.exec(`CREATE TRIGGER terminal_fault BEFORE UPDATE OF status ON run_meta
        WHEN NEW.status = 'completed' BEGIN SELECT RAISE(ABORT, 'terminal write fault'); END;`);
      expect(() => ledger.endSession('original', { status: 'completed', runStatus: 'completed' })).toThrow(/terminal write fault/);
      fault.exec('DROP TRIGGER terminal_fault');
      expect(() => ledger.endSession('original', { status: 'completed', runStatus: 'completed' })).toThrow(/terminal write fault/);
      expect(ledger.getRevision()).toEqual(before);
      expect(ledger.listSessions()[0]).toMatchObject({ exitStatus: 'running' });
      expect(ledger.listSpans()[0]).toMatchObject({ status: 'running' });
      expect(ledger.getRunMeta()).toMatchObject({ status: 'running' });
    } finally {
      fault.close();
      ledger.close();
    }
  });

  it('does not commit an invocation start or terminal success after SQLite reports a full database', () => {
    const ledger = new RunLedger(path);
    try {
      ledger.startSession(startSession, 'owned');
      ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      ledger.startSpan({ spanId: 'active', sessionId: 'original', generation: 0, stage: 3, kind: 'unit' });
      const before = ledger.getRevision();
      const pages = Number(ledger.getPragma('page_count'));
      expect(ledger.getPragma(`max_page_count = ${pages}`)).toBe(pages);
      expect(() => ledger.beginInvocation({
        ...invocation, spanId: 'active', transcriptPath: 'x'.repeat(1024 * 1024),
      })).toThrow(/database or disk is full/i);
      expect(ledger.getInvocation(invocation.id)).toBeUndefined();
      expect(ledger.getRevision()).toEqual(before);
      expect(() => ledger.endSession('original', { status: 'completed', runStatus: 'completed' })).toThrow(/database or disk is full/i);
    } finally {
      ledger.close();
    }
  });

  it('projects interleaved verification executions by parent ID, not round ordinal, time, or tree', async () => {
    const ledger = new RunLedger(path);
    try {
      ledger.startSession(startSession, 'owned');
      ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      const span = (spanId: string, kind: string, parentSpanId?: string) => ledger.startSpan({
        spanId, kind, parentSpanId, stage: 4, generation: 0, sessionId: 'original',
        startedAt: '2026-01-01T00:00:00.000Z', meta: { round: 1, scopeLabel: 'oracle' },
      });
      const stage = span('stage', 'stage');
      const first = span('round-one', 'stage4-round', stage);
      const second = span('round-two', 'stage4-round', stage);
      const firstCheck = span('first-check', 'stage4-verify', first);
      const secondCheck = span('second-check', 'stage4-verify', second);
      expect(ledger.listSpans({ generation: 0 }).find((row) => row.spanId === firstCheck)).toMatchObject({ roundSpanId: first });
      const verify = (spanId: string) => ledger.beginVerification(0, {
        stage: 4, scopeKind: 'stage', scopeId: 'oracle', treeOid: 'same-tree', spanId,
      });
      const firstVerify = verify(firstCheck);
      const secondVerify = verify(secondCheck);
      const gate = {
        id: 'check', stage: 4, sessionId: 'original', scopeKind: 'stage', scopeId: 'oracle',
        treeOid: 'same-tree', gateName: 'build', passed: true, findings: [],
        createdAt: '2026-01-01T00:00:01.000Z',
      } as const;
      ledger.endVerification(0, secondVerify, true, [{ ...gate, id: 'second-gate', spanId: secondCheck }]);
      ledger.endVerification(0, firstVerify, false, [{ ...gate, id: 'first-gate', spanId: firstCheck, passed: false }]);
      expect(ledger.getGateResult('first-gate')).toMatchObject({ verificationId: firstVerify, roundSpanId: first, spanId: firstCheck });
      expect(ledger.listVerifications(0)).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: secondVerify, roundSpanId: second }),
      ]));
      expect((await projectRunState(stateDir))?.stage4?.rounds).toMatchObject([
        { id: first, round: 1, verificationIds: [firstVerify], passed: false, gates: [{ id: 'first-gate' }] },
        { id: second, round: 1, verificationIds: [secondVerify], passed: true, gates: [{ id: 'second-gate' }] },
      ]);
      const disposition = {
        ...gate, id: 'waived-build', decisionKind: 'assurance', spanId: firstCheck,
        sourceGateId: 'first-gate',
      } as const;
      ledger.recordGateDisposition(0, disposition);
      expect(ledger.getGateResult('waived-build')).toMatchObject({
        decisionKind: 'assurance', sourceGateId: 'first-gate', roundSpanId: first, verificationId: undefined, passed: true,
      });
      expect(ledger.getGateResult('first-gate')?.passed).toBe(false);

      const badVerify = verify(firstCheck);
      const before = ledger.getRevision();
      expect(() => ledger.endVerification(0, badVerify, false, [
        { ...gate, id: 'would-be-valid', spanId: firstCheck },
        { ...gate, id: 'wrong-parent', spanId: secondCheck },
      ])).toThrow(/mismatched/);
      expect(ledger.getRevision()).toEqual(before);
      expect(ledger.listVerifications(0).at(-1)?.status).toBe('started');
      expect(ledger.getGateResult('would-be-valid')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('rejects a policy disposition whose source execution belongs to another tree', () => {
    const ledger = new RunLedger(path);
    try {
      ledger.startSession(startSession, 'owned');
      ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      const spanId = ledger.startSpan({ stage: 3, kind: 'unit', unitId: 'unit', generation: 0, sessionId: 'original' });
      const scope = { stage: 3, spanId, scopeKind: 'unit', scopeId: 'unit' };
      const verificationId = ledger.beginVerification(0, { ...scope, treeOid: 'original-tree' });
      ledger.endVerification(0, verificationId, false, [{
        ...scope, id: 'check', gateName: 'unit-test',
        treeOid: 'original-tree', sessionId: 'original', passed: false, findings: [],
      }]);

      const before = ledger.getRevision();
      expect(() => ledger.recordGateDisposition(0, {
        ...scope, id: 'decision', decisionKind: 'assurance',
        sourceGateId: 'check', gateName: 'unit-test', treeOid: 'different-tree',
        sessionId: 'original', passed: true, findings: [],
      })).toThrow(/mismatched source gate/);
      expect(ledger.getGateResult('decision')).toBeUndefined();
      expect(ledger.getRevision()).toEqual(before);
    } finally {
      ledger.close();
    }
  });

  it('rejects a unit check attached to an activity owned by a different unit', () => {
    const ledger = new RunLedger(path);
    try {
      ledger.startSession(startSession, 'owned');
      ledger.initRun({ runId: 'owned', activeCommit: 'commit', planHash: 'plan' });
      const spanId = ledger.startSpan({ stage: 3, kind: 'unit', unitId: 'owner', generation: 0, sessionId: 'original' });
      const before = ledger.getRevision();
      expect(() => ledger.beginVerification(0, {
        stage: 3, spanId, scopeKind: 'unit', scopeId: 'other', treeOid: 'tree',
      })).toThrow(/does not match unit scope/);
      expect(ledger.listVerifications(0)).toEqual([]);
      expect(ledger.getRevision()).toEqual(before);
    } finally {
      ledger.close();
    }
  });
});
