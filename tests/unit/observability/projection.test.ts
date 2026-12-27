import { describe, expect, it } from 'vitest';
import { invalidationKey } from '../../../src/observability/model.ts';
import { renderDashboardPage } from '../../../src/observability/page.ts';
import { classifyAttemptScopes, projectFacts } from '../../../src/observability/projection.ts';
import { ReportGenerator } from '../../../src/reporting/index.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import {
  addGuidance,
  finishAttempt,
  recordCheckpoint,
  savePlan,
  setRunHead,
  startAttempt,
  updateAttemptChecks,
  updateTask,
  updateUnit,
} from '../../../src/state/store.ts';
import { makeMultiUnitPlan, makeSpec } from '../../shared/fixtures.ts';

describe('observability projection and reporting', () => {
  it('projects normalized DB facts into dashboard snapshot and reports', () => {
    const spec = makeSpec('/tmp/obs-unit');
    using db = open(':memory:');
    const writer = claim(db, spec);
    savePlan(writer, makeMultiUnitPlan());
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });
    updateUnit(writer, 'alpha', { status: 'done', mergedCommit: rev.commit });
    updateUnit(writer, 'beta', { status: 'verifying' });
    updateTask(writer, 'alpha-a', { status: 'done', commitSha: rev.commit });
    updateTask(writer, 'beta-c', { status: 'running' });
    addGuidance(db, { scope: 'unit', targetId: 'beta', body: 'Keep beta non-blocking' });

    const activeFacts = readFacts(db)!;
    const generator = new ReportGenerator();
    const activeJson = generator.generate(activeFacts, 'json');
    expect(activeJson.units).toEqual({
      total: 3,
      done: 1,
      inProgress: 1,
      paused: 0,
      failed: 0,
      pending: 1,
    });
    expect(activeJson.tasks).toEqual({
      total: 4,
      done: 1,
      inProgress: 1,
      paused: 0,
      failed: 0,
      pending: 2,
    });
    expect(activeJson.error).toBeNull();

    const liveSnapshot = projectFacts(activeFacts, {
      active: true,
      status: {
        runId: activeFacts.run.id,
        session: writer.session,
        phase: 'executing',
        detail: 'verifying beta',
        started: 1,
        updated: 2,
        pid: 123,
      },
    });
    expect(liveSnapshot.live).toEqual({
      active: true,
      phase: 'executing',
      detail: 'verifying beta',
    });
    expect(invalidationKey({
      availability: 'ready',
      runId: activeFacts.run.id,
      revision: activeFacts.marker.revision,
      liveActive: true,
      livePhase: 'executing',
      liveDetail: 'verifying beta',
    })).not.toBe(
      invalidationKey({
        availability: 'ready',
        runId: activeFacts.run.id,
        revision: activeFacts.marker.revision,
        liveActive: true,
        livePhase: 'executing',
        liveDetail: 'verifying gamma',
      }),
    );

    finish(writer, 'failed', 'Verification failed on beta\n```ts\nexpect(1).toBe(2)\n```');
    const failedFacts = readFacts(db)!;
    const snapshot = projectFacts(failedFacts, { active: false, status: null });
    expect(snapshot.availability).toBe('ready');
    expect(snapshot.units.find(u => u.id === 'alpha')?.status).toBe('done');
    expect(snapshot.guidance).toHaveLength(1);
    expect(snapshot.checkpoints[0].name).toBe('skeleton');

    const json = generator.generate(failedFacts, 'json');
    expect(json.units.done).toBe(1);
    expect(json.units.failed).toBe(1);
    expect(json.units.inProgress).toBe(0);
    expect(json.error).toContain('Verification failed on beta');
    expect(json.activeGuidance).toHaveLength(1);

    const md = generator.generate(failedFacts, 'markdown');
    expect(md).toContain('# Migration Report: sample');
    expect(md).toContain('0 in progress');
    expect(md).toContain('## Error\n\n````\nVerification failed on beta\n```ts\nexpect(1).toBe(2)\n```\n````');
    expect(md).toContain('## Checkpoints');
    expect(md).toContain('Keep beta non-blocking');
    expect(md).toContain('## Recent Events');
  });

  it('omits empty checkpoints section from markdown report', () => {
    const spec = makeSpec('/tmp/obs-unit-empty-cp');
    using db = open(':memory:');
    const writer = claim(db, spec);
    finish(writer, 'paused');

    const facts = readFacts(db)!;
    const md = new ReportGenerator().generate(facts, 'markdown');
    expect(md).not.toContain('## Checkpoints');
    expect(md).not.toContain('## Error');
  });

  it('HTML-escapes run name in dashboard title and bundles dashboard CSS', () => {
    const spec = makeSpec('/tmp/obs-xss');
    using db = open(':memory:');
    const writer = claim(db, spec);
    finish(writer, 'paused');

    const base = projectFacts(readFacts(db)!, { active: false, status: null });
    const snapshot = {
      ...base,
      run: {
        ...base.run!,
        name: 'demo <script>alert("xss")</script> & co',
      },
    };
    const html = renderDashboardPage(snapshot, null, true);
    expect(html).toContain('<title>AAMF · demo &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; co</title>');
    expect(html).not.toContain('<title>AAMF · demo <script>');
    expect(html).toContain('.pill-verifying');
  });

  it('projects setup, growing oracle/repair/review finalization chain, and live oracle status', () => {
    const spec = makeSpec('/tmp/obs-finalization');
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    const planId = startAttempt(writer, { kind: 'plan', role: 'planner', baseCommit: rev.commit });
    finishAttempt(writer, planId, { status: 'passed', summary: 'Planned' });
    savePlan(writer, makeMultiUnitPlan());
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });

    const scafId = startAttempt(writer, { kind: 'scaffold', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, scafId, { status: 'passed', resultCommit: rev.commit });
    const scafCheckId = startAttempt(writer, { kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, scafCheckId, {
      status: 'passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 300, output: 'ok' }],
    });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });

    const pendingSnap = projectFacts(
      readFacts(db)!,
      { active: false, status: null },
      { hasOracle: true, reviewMode: 'unit' },
    );
    expect(pendingSnap.setup.status).toBe('done');
    expect(pendingSnap.setup.attemptIds).toEqual([planId, scafId, scafCheckId]);
    expect(pendingSnap.finalization.status).toBe('pending');
    expect(pendingSnap.finalization.oracleConfigured).toBe(true);
    expect(pendingSnap.finalization.oracleStatus).toBe('pending');
    expect(pendingSnap.finalization.steps.map(s => s.kind)).toEqual(['check', 'oracle', 'review']);

    const unitTaskId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, unitTaskId, { status: 'passed', resultCommit: rev.commit });

    const liveCheckId = startAttempt(writer, { kind: 'check', baseCommit: rev.commit });
    updateAttemptChecks(writer, liveCheckId, [
      { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' },
      { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 600, output: 'ok' },
    ]);
    const liveSnap = projectFacts(
      readFacts(db)!,
      {
        active: true,
        status: {
          runId: writer.runId,
          session: writer.session,
          phase: 'finalizing',
          detail: 'Running workspace oracle',
          started: 1,
          updated: 2,
          pid: 99,
        },
      },
      { hasOracle: true, reviewMode: 'unit' },
    );
    expect(liveSnap.finalization.status).toBe('verifying');
    expect(liveSnap.finalization.oracleStatus).toBe('running');
    expect(liveSnap.finalization.steps.map(s => [s.label, s.status])).toEqual([
      ['Checks #1', 'done'],
      ['Oracle #1', 'running'],
      ['Workspace Review', 'pending'],
    ]);

    finishAttempt(writer, liveCheckId, {
      status: 'failed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 600, output: 'ok' },
        { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 2400, output: 'scenario 4 failed' },
      ],
    });
    const repair1 = startAttempt(writer, { kind: 'repair', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, repair1, { status: 'failed', summary: 'Repair attempt 1 failed', usage: { cost: 0.05 } });
    const repair2 = startAttempt(writer, { kind: 'repair', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, repair2, { status: 'passed', resultCommit: '3'.repeat(40), summary: 'Fixed oracle mismatch', usage: { cost: 0.08 } });
    const check2 = startAttempt(writer, { kind: 'check', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, check2, {
      status: 'passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 400, output: 'ok' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2100, output: 'all scenarios passed' },
      ],
    });
    const review1 = startAttempt(writer, { kind: 'review', role: 'reviewer', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, review1, {
      status: 'passed',
      findings: [
        { id: 'f-1', severity: 'major', paths: ['src/a.rs'], message: 'Missing fsync' },
        { id: 'f-2', severity: 'minor', paths: ['src/b.rs'], message: 'Style nit' },
      ],
    });
    const fix1 = startAttempt(writer, { kind: 'repair', role: 'worker', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, fix1, { status: 'passed', resultCommit: '4'.repeat(40), summary: 'Added fsync' });
    const check3 = startAttempt(writer, { kind: 'check', baseCommit: '4'.repeat(40) });
    finishAttempt(writer, check3, {
      status: 'passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 400, output: 'ok' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2000, output: 'all scenarios passed' },
      ],
    });
    const review2 = startAttempt(writer, { kind: 'review', role: 'reviewer', baseCommit: '4'.repeat(40) });
    finishAttempt(writer, review2, { status: 'passed', summary: 'Looks good' });
    recordCheckpoint(writer, { name: 'final', stage: 4, revision: { commit: '4'.repeat(40), tree: '2'.repeat(40) } });

    const finalFacts = readFacts(db)!;
    const scopes = classifyAttemptScopes(finalFacts.attempts, finalFacts.checkpoints);
    expect(scopes[scafCheckId]).toBe('setup');
    expect(scopes[unitTaskId]).toBe('unit');
    expect(scopes[liveCheckId]).toBe('finalization');
    expect(scopes[repair1]).toBe('finalization');
    expect(scopes[review2]).toBe('finalization');

    const finalSnap = projectFacts(finalFacts, { active: false, status: null });
    expect(finalSnap.finalization.status).toBe('done');
    expect(finalSnap.finalization.oracleStatus).toBe('done');
    expect(finalSnap.finalization.repairCount).toBe(3);
    expect(finalSnap.finalization.reviewCount).toBe(2);
    expect(finalSnap.finalization.steps.map(s => [s.label, s.status, s.trigger])).toEqual([
      ['Checks #1', 'done', null],
      ['Oracle #1', 'failed', null],
      ['Repair #1', 'failed', 'oracle'],
      ['Repair #2', 'done', null],
      ['Checks #2', 'done', null],
      ['Oracle #2', 'done', null],
      ['Review #1', 'failed', null],
      ['Fix #3', 'done', '1 finding'],
      ['Checks #3', 'done', null],
      ['Oracle #3', 'done', null],
      ['Review #2', 'done', null],
    ]);
  });
});
