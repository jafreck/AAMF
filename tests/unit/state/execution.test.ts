import { describe, expect, it } from 'vitest';
import {
  completeInvocation,
  completeStep,
  createAccounting,
  failStep,
  getStep,
  getTaskState,
  getUnitState,
  initTaskState,
  initUnitState,
  lastStepFailure,
  latestPassingGates,
  listFindings,
  listGateRuns,
  listInvocations,
  listOpenFindings,
  listDeferredFindings,
  listOutOfScopeEdits,
  listSteps,
  listTaskStates,
  listUnitStates,
  markUnitNeedsReverify,
  pauseStep,
  recordFindings,
  recordGateRuns,
  recordInvocation,
  recordOutOfScopeEdits,
  reopenFindings,
  resetUnitForReplan,
  reviewOutOfScopeEdits,
  startStep,
  stepCount,
  totalTokensUsed,
  updateFindingsStatus,
  updateTaskState,
  updateUnitState,
} from '../../../src/state/execution.ts';
import { claim, open } from '../../../src/state/schema.ts';

describe('execution state', () => {
  it('manages unit states, task states, needs_reverify, and replan reset', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'exec' });

    const u = initUnitState(writer, 'u1', { commit: 'c0', tree: 't0' });
    expect(u.phase).toBe('pending');
    expect(u.baseOid).toBe('c0');
    expect(u.needsReverify).toBe(false);

    const t1 = initTaskState(writer, 'u1', 't1', { commit: 'c0', tree: 't0' });
    expect(t1.status).toBe('pending');

    const t1Done = updateTaskState(writer, 'u1', 't1', {
      status: 'done',
      result: { commit: 'c1', tree: 't1' },
      auditFailures: 1,
    });
    expect(t1Done.status).toBe('done');
    expect(t1Done.resultOid).toBe('c1');
    expect(t1Done.auditFailures).toBe(1);
    expect(getTaskState(db, 'u1', 't1')).toEqual(t1Done);

    const uDone = updateUnitState(writer, 'u1', {
      phase: 'done',
      current: { commit: 'c1', tree: 't1' },
      merged: { commit: 'c2', tree: 't2' },
      verifyRepairs: 1,
      parityRounds: 2,
    });
    expect(uDone.phase).toBe('done');
    expect(uDone.mergedOid).toBe('c2');
    expect(uDone.verifyRepairs).toBe(1);
    expect(uDone.parityRounds).toBe(2);

    const dirty = markUnitNeedsReverify(writer, 'u1', true);
    expect(dirty.needsReverify).toBe(true);
    expect(getUnitState(db, 'u1')?.needsReverify).toBe(true);
    expect(listUnitStates(db)).toHaveLength(1);
    expect(listTaskStates(db, 'u1')).toHaveLength(1);

    resetUnitForReplan(writer, 'u1', { commit: 'c0', tree: 't0' });
    expect(getUnitState(db, 'u1')).toMatchObject({
      phase: 'pending',
      baseOid: 'c0',
      currentOid: 'c0',
      mergedOid: null,
      needsReverify: false,
      verifyRepairs: 0,
      parityRounds: 0,
    });
    expect(listTaskStates(db, 'u1')).toEqual([]);
  });

  it('tracks step lifecycles, attempt numbers, failures, and pauses', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'steps' });

    const s1 = startStep(writer, { stage: 3, kind: 'implement', name: 'task:t1', unitId: 'u1', taskId: 't1' });
    expect(s1.attemptNo).toBe(1);
    const failed = failStep(writer, s1.id, 'syntax error');
    expect(failed.outcome).toBe('failed');
    expect(failed.error).toBe('syntax error');

    const s2 = startStep(writer, { stage: 3, kind: 'implement', name: 'task:t1', unitId: 'u1', taskId: 't1' });
    expect(s2.attemptNo).toBe(2);
    const completed = completeStep(writer, s2.id, { result: { commit: 'c1', tree: 't1' }, summary: 'done' });
    expect(completed.outcome).toBe('completed');
    expect(completed.resultOid).toBe('c1');

    const s3 = startStep(writer, { stage: 3, kind: 'task-audit', name: 'audit:t1', unitId: 'u1', taskId: 't1' });
    const paused = pauseStep(writer, s3.id, { summary: 'budget exhausted' });
    expect(paused.outcome).toBe('paused');

    expect(getStep(db, s2.id)).toEqual(completed);
    expect(listSteps(db, { unitId: 'u1' })).toHaveLength(3);
    expect(lastStepFailure(db, { unitId: 'u1', taskId: 't1' })?.id).toBe(s1.id);
    expect(stepCount(db, { unitId: 'u1', kind: 'implement' })).toBe(2);
  });

  it('tracks invocations, accounting, and token budgets', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'inv' });
    const step = startStep(writer, { stage: 3, kind: 'implement', name: 'task:t1', unitId: 'u1', taskId: 't1' });

    const accounting = createAccounting(writer, step.id, { role: 'implementer', job: 'task', target: 't0' }, 100);
    const invId = accounting.start('pref-1', 'model-a', 'prompt-1', {
      backend: 'fake',
      job: 'task',
      jobId: 'implementer.task',
      toolsHash: 'th',
      environmentHash: 'eh',
      retry: 'initial',
    });
    expect(accounting.lastInvocationId()).toBe(invId);

    accounting.finish(invId, { input: 60, output: 40, cacheRead: 10, cost: 0.25, coverage: 'complete' }, undefined, {
      rawResponseBytes: 512,
      reasoningTokens: 20,
    });
    completeInvocation(writer, invId, { status: 'pass', summary: 'implemented', findings: [] });

    expect(totalTokensUsed(db)).toBe(100);
    expect(() => accounting.start('pref-2', 'model-a', 'prompt-2')).toThrow('Token budget exhausted');

    const direct = recordInvocation(writer, {
      stepId: step.id,
      role: 'auditor',
      job: 'task',
      model: 'model-b',
      prefixHash: 'pref-3',
      promptHash: 'prompt-3',
      usage: { input: 10, output: 5, cost: 0.05 },
    });
    expect(direct.inputTokens).toBe(10);
    expect(totalTokensUsed(db)).toBe(115);

    const listed = listInvocations(db, { stepId: step.id });
    expect(listed).toHaveLength(2);
    expect(listed[0]?.output?.summary).toBe('implemented');
    expect(listed[0]?.diagnostics?.reasoningTokens).toBe(20);
    expect(listed[0]?.metadata?.jobId).toBe('implementer.task');
  });

  it('records and reviews out-of-scope edits', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'oos' });
    const step = startStep(writer, { stage: 3, kind: 'implement', name: 'task:t1', unitId: 'u1', taskId: 't1' });

    const edits = recordOutOfScopeEdits(writer, step.id, { unitId: 'u1', taskId: 't1' }, [
      { path: 'src/index.ts', justification: 'export new module' },
      { path: 'src/shared.ts', justification: null },
    ]);
    expect(edits).toHaveLength(2);
    expect(listOutOfScopeEdits(db, { status: 'pending' })).toHaveLength(2);

    reviewOutOfScopeEdits(writer, [
      { path: 'src/index.ts', unitId: 'u1', taskId: 't1', status: 'confirmed', note: 'valid export' },
      { path: 'src/shared.ts', unitId: 'u1', taskId: 't1', status: 'rejected', note: 'unnecessary edit' },
    ]);

    expect(listOutOfScopeEdits(db, { status: 'confirmed' })).toMatchObject([
      { path: 'src/index.ts', auditStatus: 'confirmed', auditNote: 'valid export' },
    ]);
    expect(listOutOfScopeEdits(db, { status: 'rejected' })).toMatchObject([
      { path: 'src/shared.ts', auditStatus: 'rejected', auditNote: 'unnecessary edit' },
    ]);
  });

  it('records hard vs advisory gate runs and queries latest passing gates', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'gates' });
    const s1 = startStep(writer, { stage: 3, kind: 'verify', name: 'verify:u1', unitId: 'u1' });
    recordGateRuns(writer, s1.id, 'unit', [
      { name: 'build', passed: true, severity: 'hard', diagnostics: '', durationMs: 50, exitCode: 0 },
      { name: 'lint', passed: false, severity: 'advisory', diagnostics: 'unused pub fn', durationMs: 20, exitCode: 1 },
      { name: 'test', passed: false, severity: 'hard', diagnostics: 'assertion failed', durationMs: 80, exitCode: 1 },
    ], 'u1');

    expect(latestPassingGates(db, { scope: 'unit', unitId: 'u1' })).toEqual(['build']);

    const s2 = startStep(writer, { stage: 3, kind: 'verify', name: 'verify:u1', unitId: 'u1' });
    recordGateRuns(writer, s2.id, 'unit', [
      { name: 'build', passed: true, severity: 'hard', diagnostics: '', durationMs: 40, exitCode: 0 },
      { name: 'test', passed: true, severity: 'hard', diagnostics: '', durationMs: 60, exitCode: 0 },
    ], 'u1');

    expect(latestPassingGates(db, { scope: 'unit', unitId: 'u1' })).toEqual(['build', 'test']);
    const runs = listGateRuns(db, { stepId: s1.id });
    expect(runs.find(g => g.gateName === 'lint')?.severity).toBe('advisory');
    expect(runs.find(g => g.gateName === 'build')?.severity).toBe('hard');
  });

  it('tracks finding lifecycle from open to repaired, confirmed, deferred, and reopened', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'findings' });
    const audit = startStep(writer, { stage: 3, kind: 'parity-audit', name: 'parity:u1', unitId: 'u1' });
    const repair = startStep(writer, { stage: 3, kind: 'parity-repair', name: 'repair:u1', unitId: 'u1' });

    const created = recordFindings(writer, audit.id, { unitId: 'u1' }, [
      {
        code: 'f1',
        severity: 'major',
        repairGroup: 'framing',
        message: 'missing framing check',
        paths: ['src/u1/frame.ts'],
        obligations: ['ob-1'],
      },
      {
        code: 'f2',
        severity: 'minor',
        message: 'dead code warning',
        paths: ['src/u1/util.ts'],
        status: 'deferred',
        deferredToStage: 4,
      },
    ]);

    expect(listOpenFindings(db, { unitId: 'u1' }).map(f => f.code)).toEqual(['f1']);
    expect(listDeferredFindings(db, 4).map(f => f.code)).toEqual(['f2']);

    updateFindingsStatus(writer, [created[0]!.id], 'repaired', { resolvedStepId: repair.id });
    expect(listFindings(db, { status: 'repaired' })[0]?.resolvedStepId).toBe(repair.id);

    updateFindingsStatus(writer, [created[0]!.id], 'confirmed');
    expect(listOpenFindings(db, { unitId: 'u1' })).toEqual([]);

    reopenFindings(writer, [created[0]!.id]);
    const reopened = listOpenFindings(db, { unitId: 'u1' });
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.resolvedStepId).toBeNull();
  });
});
