import { fixture } from './ledger.ts';
import { expect } from 'vitest';
import { proposal, type Revision } from '../../src/contracts.ts';
import { accept, type Effects } from '../../src/state/accept.ts';
import { assignmentBinding } from '../../src/state/assignment.ts';
import { assign } from '../../src/state/dispatch.ts';
import { frozen, proposed, required } from '../../src/state/identity.ts';
import { write, type Writer } from '../../src/state/schema.ts';
import { storeApiRequest } from '../../src/state/unit-schema.ts';
import { forkUnit, requests, reserveApi } from '../../src/state/unit-work.ts';
import { verifyEnd, verifyStart } from '../../src/state/verification.ts';
import { begin, fail, recordCandidate, type Attempt } from '../../src/state/work.ts';

export function assignment(writer: Writer, job: Attempt, role: 'planner' | 'auditor' | 'resolver', subject: Revision, budget?: number) {
  return assign(writer, job, {
    role, ...assignmentBinding(writer.db, job, subject.tree), source: 'source', target: subject.tree, attempt: job.number, scope: [],
    obligations: [], architecture: '', context: '', instructions: '', contract: 'aamf/1', findings: [],
  }, budget);
}

export function unitFixture(architecture = 'modules', interrupted = false) {
  const { writer, db, init } = fixture();
  const plan = proposal.parse({
    architecture, obligations: [{ id: 'same', description: 'same behavior' }],
    finalization: { tests: ['tests'], documentation: ['docs'] },
    units: ['a', 'b', 'c'].map(id => ({
      id, root: id, contract: id, dependsOn: id === 'a' ? [] : ['a'],
      tasks: [{ id, description: id, sources: [id], paths: [id] }],
    })),
  });
  if (interrupted) {
    const first = begin(writer, { stage: 1, name: 'plan', stream: 'head', policy: 'plan', base: init, scope: [], dependencies: [] });
    fail(writer, first, 'invalid first proposal');
  }
  const planJob = begin(writer, { stage: 1, name: 'plan', stream: 'head', policy: 'plan', base: init, scope: [], dependencies: [] });
  assignment(writer, planJob, 'planner', init).complete({ status: 'pass', summary: '', plan });
  recordCandidate(writer, planJob, init, init);
  const proposalTip = accept(writer, planJob, { disposition: 'administrative', boundary: 'plan', proposal: plan,
    requirements: [], guidance: [] });
  expect(() => frozen(db)).toThrow(/No applicable plan/);
  const scaffold = begin(writer, {
    stage: 2, name: 'skeleton', stream: 'head', policy: 'scaffold', base: proposalTip,
    scope: ['.'], dependencies: [], plan: proposed(db).id,
  });
  function check(job: Attempt, kind: string, subject: Revision, unit?: string) {
    const execution = verifyStart(writer, job, kind, subject, subject, writer.profile, unit);
    const audit = kind === 'audit' ? assignment(writer, job, 'auditor', subject) : undefined;
    audit?.complete({ status: 'pass', summary: '' });
    verifyEnd(writer, execution, [{ name: kind, passed: true, durationMs: 1, diagnostics: '' }], audit?.id);
  }
  recordCandidate(writer, scaffold, init, init);
  check(scaffold, 'scaffold', init);
  const skeleton = accept(writer, scaffold, { disposition: 'certify', boundary: 'skeleton', plan });
  const common = { stage: 3, scope: ['.'], plan: frozen(db).id };
  function retain(id: string, dependencies: string[]) {
    const base = required(db);
    const job = begin(writer, { ...common, name: `integrate:${id}`, policy: 'task', base, dependencies,
      stream: `private:unit:${id}` });
    recordCandidate(writer, job, base, base);
    check(job, 'task', base);
    return accept(writer, job, { disposition: 'retain' });
  }
  function publishUnit(id: string, upstream: string[] = [], rechecked: string[] = [], changedUnits = [id]) {
    const base = required(db);
    forkUnit(writer, plan.units.find(u => u.id === id)!, common.plan);
    for (const dep of changedUnits.filter(u => u !== id)) {
      const apiJob = begin(writer, { ...common, name: `task:${id}`, policy: 'task', base, dependencies: upstream,
        stream: `leaf:${id}` });
      write(writer, statementDb => storeApiRequest(statementDb, apiJob, { unit: dep, reason: 'api change' }));
      fail(writer, apiJob, 'api change requested');
    }
    for (const request of requests(writer, id)) reserveApi(writer, request, 1);
    const to = retain(id, upstream);
    const job = begin(writer, {
      ...common, name: `publish:${id}`, policy: 'unit', base, stream: 'head', deltas: [{ from: base, to }],
      dependencies: [...upstream, to.stream],
    });
    recordCandidate(writer, job, base, base);
    check(job, 'unit', base, id);
    check(job, 'audit', base);
    const effects: Effects = { disposition: 'publish', boundary: `cut:${id}`, units: [id, ...rechecked], changedUnits };
    if (rechecked.length) expect(() => accept(writer, job, effects)).toThrow(/Missing certificate/);
    for (const unit of rechecked) check(job, `unit:${unit}`, base, unit);
    return accept(writer, job, effects);
  }
  return { db, writer, skeleton, retain, publishUnit, check };
}
