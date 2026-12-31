import { describe, expect, it } from 'vitest';
import { invalidationKey, isUnitJitPending } from '../../../src/observability/model.ts';
import { renderDashboardPage } from '../../../src/observability/page.ts';
import { projectFacts } from '../../../src/observability/projection.ts';
import { generateReport } from '../../../src/reporting/index.ts';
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
    const activeJson = generateReport(activeFacts, 'json');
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
      check: null,
    });
    expect(invalidationKey({
      availability: 'ready',
      runId: activeFacts.run.id,
      revision: activeFacts.marker.revision,
      liveActive: true,
      livePhase: 'executing',
      liveDetail: 'verifying beta',
      liveCheck: null,
    })).not.toBe(
      invalidationKey({
        availability: 'ready',
        runId: activeFacts.run.id,
        revision: activeFacts.marker.revision,
        liveActive: true,
        livePhase: 'executing',
        liveDetail: 'verifying gamma',
        liveCheck: null,
      }),
    );
    expect(invalidationKey({
      availability: 'ready',
      runId: activeFacts.run.id,
      revision: activeFacts.marker.revision,
      liveActive: true,
      livePhase: 'finalizing',
      liveDetail: 'Running workspace check',
      liveCheck: 'test',
    })).not.toBe(
      invalidationKey({
        availability: 'ready',
        runId: activeFacts.run.id,
        revision: activeFacts.marker.revision,
        liveActive: true,
        livePhase: 'finalizing',
        liveDetail: 'Running workspace check',
        liveCheck: 'oracle',
      }),
    );

    finish(writer, 'failed', 'Verification failed on beta\n```ts\nexpect(1).toBe(2)\n```');
    const failedFacts = readFacts(db)!;
    const snapshot = projectFacts(failedFacts, { active: false, status: null });
    expect(snapshot.availability).toBe('ready');
    expect(snapshot.units.find(u => u.id === 'alpha')?.status).toBe('done');
    expect(snapshot.guidance).toHaveLength(1);
    expect(snapshot.checkpoints[0].name).toBe('skeleton');

    const json = generateReport(failedFacts, 'json');
    expect(json.units.done).toBe(1);
    expect(json.units.failed).toBe(1);
    expect(json.units.inProgress).toBe(0);
    expect(json.error).toContain('Verification failed on beta');
    expect(json.activeGuidance).toHaveLength(1);

    const md = generateReport(failedFacts, 'markdown');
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
    const md = generateReport(facts, 'markdown');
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
    const html = renderDashboardPage(snapshot, null);
    expect(html).toContain('<title>RewriteAlmostAnything · demo &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; co</title>');
    expect(html).not.toContain('<title>RewriteAlmostAnything · demo <script>');
    expect(html).toContain('[data-status="verifying"]');
  });

  it('projects setup, growing oracle/repair/review finalization chain, and live oracle status', () => {
    const spec = makeSpec('/tmp/obs-finalization', {
      target: {
        path: '/tmp/obs-finalization/target',
        language: 'rust',
        oracle: { command: 'echo oracle' },
      },
      checks: { review: 'unit' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    const planId = startAttempt(writer, { scope: 'setup', kind: 'plan', role: 'planner', baseCommit: rev.commit });
    finishAttempt(writer, planId, { status: 'passed', summary: 'Planned' });
    savePlan(writer, makeMultiUnitPlan());
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });

    const scafId = startAttempt(writer, { scope: 'setup', kind: 'scaffold', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, scafId, { status: 'passed', resultCommit: rev.commit });
    const scafCheckId = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, scafCheckId, {
      status: 'passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 300, output: 'ok' }],
    });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });

    const pendingSnap = projectFacts(readFacts(db)!, { active: false, status: null });
    expect(pendingSnap.setup.status).toBe('done');
    expect(pendingSnap.setup.attemptIds).toEqual([planId, scafId, scafCheckId]);
    expect(pendingSnap.finalization.status).toBe('pending');
    expect(pendingSnap.finalization.oracleConfigured).toBe(true);
    expect(pendingSnap.finalization.reviewConfigured).toBe(true);
    expect(pendingSnap.finalization.oracleStatus).toBe('pending');
    expect(pendingSnap.finalization.steps.map(s => [s.id, s.kind])).toEqual([
      ['fin:check:1', 'check'],
      ['fin:oracle:1', 'oracle'],
      ['fin:review:1', 'review'],
    ]);

    const unitTaskId = startAttempt(writer, { unitId: 'alpha', taskId: 'alpha-a', kind: 'task', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, unitTaskId, { status: 'passed', resultCommit: rev.commit });

    const liveCheckId = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: rev.commit });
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
          check: 'oracle',
          started: 1,
          updated: 2,
          pid: 99,
        },
      },
    );
    expect(liveSnap.finalization.status).toBe('verifying');
    expect(liveSnap.finalization.oracleStatus).toBe('running');
    expect(liveSnap.finalization.steps.map(s => [s.id, s.label, s.status])).toEqual([
      ['fin:check:1', 'Checks #1', 'done'],
      ['fin:oracle:1', 'Oracle #1', 'running'],
      ['fin:review:1', 'Workspace Review', 'pending'],
    ]);

    const staleDetailSnap = projectFacts(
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
    );
    expect(staleDetailSnap.finalization.oracleStatus).toBe('pending');
    expect(staleDetailSnap.finalization.steps.map(s => [s.id, s.status])).toEqual([
      ['fin:check:1', 'verifying'],
      ['fin:oracle:1', 'pending'],
      ['fin:review:1', 'pending'],
    ]);

    finishAttempt(writer, liveCheckId, {
      status: 'failed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' },
        { name: 'test', passed: false, severity: 'hard', exitCode: 1, durationMs: 600, output: 'unit fail' },
        { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 2400, output: 'scenario 4 failed' },
      ],
    });
    const repair1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', baseCommit: rev.commit });
    const midRepairSnap = projectFacts(readFacts(db)!, { active: true, status: null });
    expect(midRepairSnap.finalization.steps.some(s => s.kind === 'review')).toBe(false);

    finishAttempt(writer, repair1, { status: 'failed', summary: 'Repair attempt 1 failed', usage: { cost: 0.05 } });
    const repair2 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, repair2, { status: 'passed', resultCommit: '3'.repeat(40), summary: 'Fixed oracle mismatch', usage: { cost: 0.08 } });
    const check2 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, check2, {
      status: 'passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 400, output: 'ok' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2100, output: 'all scenarios passed' },
      ],
    });
    const review1 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, review1, {
      status: 'passed',
      findings: [
        { id: 'f-1', severity: 'major', paths: ['src/a.rs'], message: 'Missing fsync' },
        { id: 'f-2', severity: 'minor', paths: ['src/b.rs'], message: 'Style nit' },
      ],
    });
    const fix1 = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, fix1, { status: 'passed', resultCommit: '4'.repeat(40), summary: 'Added fsync' });
    const check3 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '4'.repeat(40) });
    finishAttempt(writer, check3, {
      status: 'passed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 400, output: 'ok' },
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 2000, output: 'all scenarios passed' },
      ],
    });
    const review2 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', baseCommit: '4'.repeat(40) });
    finishAttempt(writer, review2, { status: 'passed', summary: 'Looks good' });
    recordCheckpoint(writer, { name: 'final', stage: 4, revision: { commit: '4'.repeat(40), tree: '2'.repeat(40) } });

    const finalFacts = readFacts(db)!;
    const scopeById = Object.fromEntries(finalFacts.attempts.map(a => [a.id, a.scope]));
    expect(scopeById[scafCheckId]).toBe('setup');
    expect(scopeById[unitTaskId]).toBe('unit');
    expect(scopeById[liveCheckId]).toBe('finalization');
    expect(scopeById[repair1]).toBe('finalization');
    expect(scopeById[review2]).toBe('finalization');

    const finalSnap = projectFacts(finalFacts, { active: false, status: null });
    expect(finalSnap.finalization.status).toBe('done');
    expect(finalSnap.finalization.oracleStatus).toBe('done');
    expect(finalSnap.finalization.repairCount).toBe(3);
    expect(finalSnap.finalization.reviewCount).toBe(2);
    expect(finalSnap.finalization.steps.map(s => [s.id, s.label, s.status, s.trigger])).toEqual([
      ['fin:check:1', 'Checks #1', 'failed', null],
      ['fin:oracle:1', 'Oracle #1', 'failed', null],
      ['fin:repair:1', 'Repair #1', 'failed', 'test, oracle'],
      ['fin:repair:2', 'Repair #2', 'done', 'test, oracle'],
      ['fin:check:2', 'Checks #2', 'done', null],
      ['fin:oracle:2', 'Oracle #2', 'done', null],
      ['fin:review:1', 'Review #1', 'failed', null],
      ['fin:fix:1', 'Fix #1', 'done', '1 finding'],
      ['fin:check:3', 'Checks #3', 'done', null],
      ['fin:oracle:3', 'Oracle #3', 'done', null],
      ['fin:review:2', 'Review #2', 'done', null],
    ]);
  });

  it('keeps Setup running during active scaffold repair and handles oracle-only finalization and workspace conflicts', () => {
    const spec = makeSpec('/tmp/obs-setup-repair', {
      target: {
        path: '/tmp/obs-setup-repair/target',
        language: 'rust',
        oracle: { command: 'echo oracle' },
      },
      checks: { review: 'none' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    const planId = startAttempt(writer, { scope: 'setup', kind: 'plan', role: 'planner', baseCommit: rev.commit });
    finishAttempt(writer, planId, { status: 'passed' });
    savePlan(writer, makeMultiUnitPlan());
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });

    const scafId = startAttempt(writer, { scope: 'setup', kind: 'scaffold', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, scafId, { status: 'passed', resultCommit: rev.commit });

    const preCheckSnap = projectFacts(readFacts(db)!, {
      active: true,
      status: {
        runId: writer.runId,
        session: writer.session,
        phase: 'scaffolding',
        detail: 'Preparing skeleton build check',
        started: 1,
        updated: 2,
        pid: 42,
      },
    });
    expect(preCheckSnap.setup.steps.find(s => s.id === 'setup:scaffold')?.status).toBe('done');
    expect(preCheckSnap.setup.steps.at(-1)?.id).toBe('setup:check:1');

    const failCheck = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, failCheck, {
      status: 'failed',
      checks: [{ name: 'build', passed: false, severity: 'hard', exitCode: 1, durationMs: 200, output: 'err' }],
    });
    const repairId = startAttempt(writer, { scope: 'setup', kind: 'repair', role: 'worker', baseCommit: rev.commit });

    const repairingSnap = projectFacts(readFacts(db)!, { active: true, status: null });
    expect(repairingSnap.setup.status).toBe('running');
    expect(repairingSnap.setup.steps.map(s => [s.id, s.status])).toEqual([
      ['setup:init', 'done'],
      ['setup:plan', 'done'],
      ['setup:scaffold', 'done'],
      ['setup:check:1', 'failed'],
      ['setup:repair:1', 'running'],
    ]);

    finishAttempt(writer, repairId, { status: 'passed', resultCommit: '2'.repeat(40) });
    const passCheck = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: '2'.repeat(40) });
    finishAttempt(writer, passCheck, {
      status: 'passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 150, output: 'ok' }],
    });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: { commit: '2'.repeat(40), tree: '2'.repeat(40) } });

    const conflictId = startAttempt(writer, { kind: 'conflict', role: 'worker', baseCommit: '2'.repeat(40) });
    finishAttempt(writer, conflictId, { status: 'passed', resultCommit: '3'.repeat(40) });
    const oracleOnlyCheck = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, oracleOnlyCheck, {
      status: 'passed',
      checks: [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 900, output: 'pass' }],
    });
    const failedReview = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, failedReview, { status: 'failed', summary: 'Reviewer errored' });
    const reviewFix = startAttempt(writer, { scope: 'finalization', kind: 'repair', role: 'worker', baseCommit: '3'.repeat(40) });
    finishAttempt(writer, reviewFix, { status: 'passed', resultCommit: '4'.repeat(40) });

    const facts = readFacts(db)!;
    expect(facts.attempts.find(a => a.id === conflictId)?.scope).toBe('finalization');

    const snap = projectFacts(facts, { active: false, status: null });
    expect(snap.finalization.steps.map(s => [s.id, s.kind, s.label, s.trigger])).toEqual([
      ['fin:repair:1', 'repair', 'Repair #1', null],
      ['fin:oracle:1', 'oracle', 'Oracle #1', null],
      ['fin:review:1', 'review', 'Review #1', null],
      ['fin:fix:1', 'repair', 'Fix #1', 'review'],
    ]);
  });

  it('does not leak oracle failure diagnostics onto a passed workspace Checks step', () => {
    const spec = makeSpec('/tmp/obs-oracle-only-fail', {
      target: { path: '/tmp/obs-oracle-only-fail/target', language: 'rust', oracle: { command: 'echo oracle' } },
      checks: { review: 'none' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    const checkId = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, checkId, {
      status: 'failed',
      diagnostics: '[oracle (hard, exit 1)]\nscenario 4 failed',
      checks: [
        { name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 200, output: 'ok' },
        { name: 'test', passed: true, severity: 'hard', exitCode: 0, durationMs: 300, output: 'ok' },
        { name: 'oracle', passed: false, severity: 'hard', exitCode: 1, durationMs: 1200, output: 'scenario 4 failed' },
      ],
    });

    const snap = projectFacts(readFacts(db)!, { active: false, status: null });
    const checksStep = snap.finalization.steps.find(s => s.id === 'fin:check:1');
    const oracleStep = snap.finalization.steps.find(s => s.id === 'fin:oracle:1');
    expect(checksStep?.status).toBe('done');
    expect(checksStep?.diagnostics).toBeNull();
    expect(oracleStep?.status).toBe('failed');
    expect(oracleStep?.checks[0]?.output).toBe('scenario 4 failed');
  });

  it('handles stale finalization after retry, observed oracle override, setup resume/failure, and advisory diagnostics', () => {
    const spec = makeSpec('/tmp/obs-edge-cases', {
      target: { path: '/tmp/obs-edge-cases/target', language: 'rust', oracle: { command: 'echo ok' } },
      checks: { review: 'none' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'failed');

    const failedInitSnap = projectFacts(readFacts(db)!, { active: false, status: null });
    expect(failedInitSnap.setup.status).toBe('failed');

    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    const planId = startAttempt(writer, { scope: 'setup', kind: 'plan', role: 'planner', baseCommit: rev.commit });
    finishAttempt(writer, planId, { status: 'passed' });
    savePlan(writer, makeMultiUnitPlan());
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });

    const failedScaf = startAttempt(writer, { scope: 'setup', kind: 'scaffold', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, failedScaf, { status: 'failed', diagnostics: 'scaffold failed' });
    const resumedScafSnap = projectFacts(readFacts(db)!, {
      active: true,
      status: {
        runId: writer.runId,
        session: writer.session,
        phase: 'scaffolding',
        detail: 'Retrying scaffold',
        started: 1,
        updated: 2,
        pid: 10,
      },
    });
    expect(resumedScafSnap.setup.steps.find(s => s.id === 'setup:scaffold')?.status).toBe('running');

    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: rev });
    const finCheck1 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, finCheck1, {
      status: 'failed',
      diagnostics: 'runner crashed after advisory lint',
      checks: [
        { name: 'lint', passed: false, severity: 'advisory', exitCode: 1, durationMs: 50, output: 'warn' },
      ],
    });
    const finCheck2 = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, finCheck2, {
      status: 'passed',
      checks: [
        { name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 100, output: 'pass' },
      ],
    });
    updateUnit(writer, 'alpha', { status: 'running' });
    updateUnit(writer, 'beta', { status: 'done' });
    updateUnit(writer, 'app', { status: 'done' });

    const retrySnap = projectFacts(
      readFacts(db)!,
      { active: false, status: null },
      { hasOracle: false, reviewMode: 'none' },
    );
    expect(retrySnap.finalization.oracleConfigured).toBe(true);
    expect(retrySnap.finalization.status).toBe('pending');
    expect(retrySnap.finalization.oracleStatus).toBe('pending');
    expect(retrySnap.finalization.steps.find(s => s.id === 'fin:check:1')?.diagnostics).toBe('runner crashed after advisory lint');
  });

  it('surfaces derived JIT pending state for units with deferred Stage 3 task planning', () => {
    using db = open(':memory:');
    const spec = makeSpec('/tmp/jit-proj');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'planned');
    savePlan(writer, {
      architecture: 'JIT architecture',
      skippedSources: [],
      units: [
        {
          id: 'core',
          root: 'out/core',
          contract: 'Core module',
          dependsOn: [],
          sources: ['src/a.ts', 'src/b.ts'],
          sourceLines: 120,
          tasks: [],
        },
      ],
    });
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });

    const snap = projectFacts(readFacts(db)!);
    expect(snap.units[0]?.jitPending).toBe(true);
    expect(snap.units[0]?.sources).toEqual(['src/a.ts', 'src/b.ts']);
    expect(snap.units[0]?.sourceLines).toBe(120);
    expect(snap.setup.steps.find(s => s.id === 'setup:plan')?.meta).toContain('1 JIT pending');

    expect(isUnitJitPending(false, 'pending')).toBe(true);
    expect(isUnitJitPending(false, 'running')).toBe(false);
    expect(isUnitJitPending(false, 'paused')).toBe(false);
    expect(isUnitJitPending(false, 'failed')).toBe(false);
    expect(isUnitJitPending(false, 'done')).toBe(false);
    expect(isUnitJitPending(true, 'pending')).toBe(false);
  });

  it('numbers multi-check setup chains, persists repair triggers across retries, and tracks costs and live oracle-only checks', () => {
    const spec = makeSpec('/tmp/obs-chain-edges', {
      target: {
        path: '/tmp/obs-chain-edges/target',
        language: 'rust',
        oracle: { command: 'echo oracle' },
      },
      checks: { review: 'unit' },
    });
    using db = open(':memory:');
    const writer = claim(db, spec);
    const rev = { commit: '1'.repeat(40), tree: '2'.repeat(40) };
    setRunHead(writer, rev, 'running');
    recordCheckpoint(writer, { name: 'init', stage: 0, revision: rev });
    recordCheckpoint(writer, { name: 'plan', stage: 1, revision: rev });
    savePlan(writer, makeMultiUnitPlan());
    updateUnit(writer, 'alpha', { status: 'done', mergedCommit: rev.commit });
    updateUnit(writer, 'beta', { status: 'done', mergedCommit: rev.commit });
    updateUnit(writer, 'app', { status: 'done', mergedCommit: rev.commit });

    const c1 = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: rev.commit });
    finishAttempt(writer, c1, { status: 'failed', diagnostics: 'compile error' });
    const r1 = startAttempt(writer, { scope: 'setup', kind: 'repair', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, r1, { status: 'failed', usage: { cost: 0.02 } });
    const r2 = startAttempt(writer, { scope: 'setup', kind: 'repair', role: 'worker', baseCommit: rev.commit });
    finishAttempt(writer, r2, { status: 'passed', resultCommit: '2'.repeat(40), usage: { cost: 0.03 } });
    const c2 = startAttempt(writer, { scope: 'setup', kind: 'check', baseCommit: '2'.repeat(40) });
    finishAttempt(writer, c2, {
      status: 'passed',
      checks: [{ name: 'build', passed: true, severity: 'hard', exitCode: 0, durationMs: 120, output: 'ok' }],
    });
    recordCheckpoint(writer, { name: 'skeleton', stage: 2, revision: { commit: '2'.repeat(40), tree: '2'.repeat(40) } });

    const liveOracleAttempt = startAttempt(writer, { scope: 'finalization', kind: 'check', baseCommit: '2'.repeat(40) });
    const liveOracleSnap = projectFacts(readFacts(db)!, {
      active: true,
      status: {
        runId: writer.runId,
        session: writer.session,
        phase: 'finalizing',
        detail: 'Running oracle',
        check: 'oracle',
        started: 1,
        updated: 2,
        pid: 77,
      },
    });

    expect(liveOracleSnap.setup.repairCount).toBe(2);
    expect(liveOracleSnap.setup.cost).toBeCloseTo(0.05);
    expect(liveOracleSnap.setup.steps.slice(3).map(s => [s.id, s.label, s.status, s.trigger])).toEqual([
      ['setup:check:1', 'Build Check #1', 'failed', null],
      ['setup:repair:1', 'Repair #1', 'failed', 'build'],
      ['setup:repair:2', 'Repair #2', 'done', 'build'],
      ['setup:check:2', 'Build Check #2', 'done', null],
    ]);
    expect(liveOracleSnap.finalization.steps.map(s => [s.id, s.kind, s.status])).toEqual([
      ['fin:oracle:1', 'oracle', 'running'],
      ['fin:review:1', 'review', 'pending'],
    ]);

    finishAttempt(writer, liveOracleAttempt, {
      status: 'passed',
      checks: [{ name: 'oracle', passed: true, severity: 'hard', exitCode: 0, durationMs: 500, output: 'ok' }],
      usage: { cost: 0 },
    });
    const rev1 = startAttempt(writer, { scope: 'finalization', kind: 'review', role: 'reviewer', baseCommit: '2'.repeat(40) });
    finishAttempt(writer, rev1, {
      status: 'passed',
      findings: [{ id: 'm-1', severity: 'minor', paths: ['src/a.rs'], message: 'Nit' }],
    });
    const doneSnap = projectFacts(readFacts(db)!, { active: false, status: null });
    expect(doneSnap.finalization.cost).toBe(0);
    expect(doneSnap.finalization.steps.find(s => s.id === 'fin:review:1')?.meta).toBe('0 blocking · 1 minor');
  });
});
