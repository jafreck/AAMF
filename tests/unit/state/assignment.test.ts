import { assignment, unitFixture } from '../../shared/unit-ledger.ts';
import { fixture, publish } from '../../shared/ledger.ts';
import { expect, it } from 'vitest';
import { materialize } from '../../../src/agents/roles.ts';
import { schema } from '../../../src/spec.ts';
import { accept } from '../../../src/state/accept.ts';
import { assignmentBinding } from '../../../src/state/assignment.ts';
import { assign } from '../../../src/state/dispatch.ts';
import { frozen, required } from '../../../src/state/identity.ts';
import { recordPlanRevision } from '../../../src/state/plan-revisions.ts';
import { packageEnd, packageStart, unresolved } from '../../../src/state/repair.ts';
import { claim } from '../../../src/state/schema.ts';
import { verifyEnd, verifyStart } from '../../../src/state/verification.ts';
import { begin, fail, recordCandidate } from '../../../src/state/work.ts';

it('enforces repair assignment ownership and refuses to consume an unrecorded finding', () => {
  const { writer, db, candidate, init } = fixture();
  const work = candidate('repair');
  work.check();
  const auditor = assignment(writer, work.input, 'auditor', init);
  const resolver = assignment(writer, work.input, 'resolver', init);
  const gap = { id: 'new', message: 'unrecorded', paths: ['file'], obligations: [] };
  expect(() => packageStart(writer, work.input, auditor.id, init, [gap])).toThrow(/Invalid repair assignment/);
  expect(() => packageStart(writer, work.input, resolver.id, init, [gap])).toThrow(/without a recorded finding/);
  expect(() => packageEnd(writer, resolver.id, init)).toThrow(/Invalid repair assignment/);
  expect(() => accept(writer, work.input, publish)).toThrow(/Incomplete repair package/);
  expect(db.prepare('SELECT * FROM repair_packages').all()).toEqual([]);
  fail(writer, work.input, 'not authorized');
  expect(() => resolver.complete({ status: 'pass', summary: 'late result' })).toThrow(/closed/);
});

it('rejects cross-work, duplicate and late answers without double charging the token cap', () => {
  const { writer, candidate, init } = fixture();
  const { input } = candidate('dispatch');
  expect(() => assign(writer, input, {
    role: 'auditor', workId: 'another', attempt: 1, source: 'source', target: init.tree, plan: null,
    scope: [], obligations: [], architecture: '', context: '', instructions: '', contract: 'aamf/1', findings: [],
  })).toThrow(/Assignment binding/);
  const answer = assignment(writer, input, 'auditor', init, 10);
  const id = answer.accounting.start('prefix', 'model', 'prompt');
  answer.accounting.finish(id, { input: 8, output: 2 });
  expect(() => answer.accounting.finish(id, { input: 0, output: 0 })).toThrow(/Invalid invocation/);
  expect(() => answer.accounting.start('new', 'model', 'prompt')).toThrow(/budget exhausted/);
  const gap = { id: 'same', message: 'missing', paths: ['path'] };
  expect(() => answer.complete({ status: 'failed', summary: '', findings: [gap, gap] })).toThrow(/Duplicate finding/);
  const verdict = { status: 'pass', summary: '' };
  answer.complete(verdict);
  expect(() => answer.complete(verdict)).toThrow(/already answered/);
  const execution = verifyStart(writer, input, 'audit', init, init);
  fail(writer, input, 'closed');
  expect(() => verifyEnd(writer, execution, [], answer.id)).toThrow(/not owned/);
});

it('keeps capped admissions open after interrupted metering without inventing a zero charge', () => {
  const { db, writer, candidate, init } = fixture();
  const first = candidate('interrupted');
  const { accounting } = assignment(writer, first.input, 'auditor', init, 500);
  const id = accounting.start('prefix', 'model', 'prompt');
  const next = claim(db, {});
  const newJob = begin(next, { ...first.input, name: 'next' });
  const receipt = assignment(next, newJob, 'auditor', init, 500);
  const resumed = receipt.accounting.start('p', 'm', 'q');
  receipt.accounting.finish(resumed, { input: 400, output: 100 });
  expect(() => receipt.accounting.start('over', 'm', 'q')).toThrow(/budget exhausted/);
  expect(db.prepare('SELECT input,output,ended,error FROM invocations WHERE id=?').get(id))
    .toEqual({ input: null, output: null, ended: null, error: 'interrupted' });
});

it('preserves replay prompt identity across different plan rows and leaf arrival orders, not changed input trees', () => {
  const spec = schema.parse({
    projectName: 'replay', source: { language: 'ts', path: 'src' }, target: { language: 'js', outputPath: 'target' },
  });
  function run(reverse: boolean, leftTree = 'left', architecture = 'modules') {
    const { db, writer, skeleton, check } = unitFixture(architecture, reverse);
    const plan = frozen(db).id;
    const common = { stage: 3, plan, base: skeleton, dependencies: [], scope: ['a'] };
    for (const key of reverse ? ['right', 'left'] : ['left', 'right']) {
      const leaf = begin(writer, { ...common, name: `task:${key}`, stream: `leaf:${key}`, policy: 'defer-audit' });
      const revision = { commit: `${key}-commit`, tree: key === 'left' ? leftTree : key };
      recordCandidate(writer, leaf, revision, revision);
      check(leaf, 'task', revision);
      accept(writer, leaf, { disposition: 'retain' });
    }
    const dependencies = ['leaf:left', 'leaf:right'];
    const deltas = dependencies.map(stream => ({ from: skeleton, to: required(db, stream) }));
    const job = begin(writer, { ...common, name: 'integrate:a', stream: 'private:unit:a', policy: 'unit', dependencies, deltas });
    const binding = assignmentBinding(db, job, skeleton.tree);
    const request = materialize(spec, {
      ...binding, role: 'implementer', job: 'integrate', attempt: job.number, target: skeleton.tree, scope: job.scope, source: 'source',
      obligations: [], architecture: '', context: '', instructions: '', contract: 'aamf/1', findings: [],
    });
    expect(() => assign(writer, job, { ...request.work, workId: job.work, plan })).toThrow(/binding mismatch/);
    assign(writer, job, request.work);
    return { binding, promptHash: request.promptHash, internal: job.work, plan, left: deltas[0].to.id };
  }
  const original = run(false);
  const reordered = run(true);
  expect(reordered.plan).not.toBe(original.plan);
  expect(reordered.left).not.toBe(original.left);
  expect(reordered.internal).not.toBe(original.internal);
  expect(reordered.binding).toEqual(original.binding);
  expect(reordered.promptHash).toBe(original.promptHash);
  expect(run(false, 'edited').binding.workId).not.toBe(original.binding.workId);
  expect(run(false, 'left', 'other plan').binding.plan).not.toBe(original.binding.plan);
});

it('scopes prompt finding aliases to their work while retaining distinct database links', () => {
  const { writer, candidate, db, init } = fixture();
  const finding = { id: 'gap', message: 'unimplemented', paths: ['file'], obligations: [] };
  const first = candidate('first').input;
  const second = candidate('second').input;
  fail(writer, second, 'missing', [finding]);
  fail(writer, first, 'missing', [finding]);
  const [left] = unresolved(db, first.work);
  const [right] = unresolved(db, second.work);
  expect(left.key).not.toBe(right.key);
  expect(left.finding).toEqual(right.finding);
  const retry = begin(writer, first);
  const resolver = assignment(writer, retry, 'resolver', init);
  packageStart(writer, retry, resolver.id, init, [left.finding]);
  expect(db.prepare('SELECT finding FROM package_findings WHERE assignment=?').get(resolver.id)?.finding).toBe(left.key);
});

it('binds Stage 3 assignments to the latest revised plan revision', () => {
  const { db, writer, skeleton } = unitFixture();
  const initial = frozen(db);
  const job = begin(writer, {
    stage: 3, name: 'integrate:a', stream: 'private:unit:a', plan: initial.id, base: skeleton,
    policy: 'unit', dependencies: [], scope: ['a'],
  });
  const before = assignmentBinding(db, job, skeleton.tree);
  const revised = structuredClone(initial.plan);
  revised.units[0].contract = 'revised contract';
  recordPlanRevision(writer, { plan: revised, reason: 'refine unit contract', planId: initial.id });
  const after = assignmentBinding(db, job, skeleton.tree);
  expect(after.plan).not.toBe(before.plan);
  expect(after.workId).not.toBe(before.workId);
});

it('persists immutable invocation diagnostics, gate attribution and source overview', () => {
  const { db, writer, candidate, init } = fixture();
  const job = candidate('diag-schema');
  const answer = assignment(writer, job.input, 'auditor', init);
  const id = answer.accounting.start('prefix', 'model', 'prompt');
  answer.accounting.finish(id, { input: 5, output: 3 }, 'Invalid agent response JSON', {
    rawResponseBytes: 7, exitCode: 0, reasoningTokens: 4, premiumRequests: 1, logRef: `.aamf-agent-logs/${id}.log`,
  });
  expect(db.prepare('SELECT rawResponseBytes,exitCode,reasoningTokens,premiumRequests,logRef FROM invocation_diagnostics WHERE invocation=?').get(id))
    .toEqual({ rawResponseBytes: 7, exitCode: 0, reasoningTokens: 4, premiumRequests: 1, logRef: `.aamf-agent-logs/${id}.log` });
  expect(() => db.prepare('UPDATE invocation_diagnostics SET rawResponseBytes=99 WHERE invocation=?').run(id))
    .toThrow(/Immutable invocation_diagnostics/);

  const execution = verifyStart(writer, job.input, 'task', init, init);
  const attribution = { kind: 'attributed' as const, tests: [{ path: 'a.test.ts', name: 'works' }] };
  verifyEnd(writer, execution, [{
    name: 'task-test', passed: false, diagnostics: 'fail', durationMs: 12, attribution,
  }]);
  expect(JSON.parse(String(db.prepare('SELECT attribution FROM gates WHERE verification=? AND name=?').get(execution, 'task-test')?.attribution)))
    .toEqual(attribution);
});
