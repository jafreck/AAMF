import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { materialize } from '../src/agents/roles.ts';
import { proposal, type Revision } from '../src/contracts.ts';
import { schema } from '../src/spec.ts';
import { accept, Conflict, installInvalidation, invalidate, pendingInvalidation, prepareInvalidation,
  rejectInvalidation, type Effects } from '../src/state/accept.ts';
import { accepted, assign, assignmentBinding, begin, fail, frozen, packageEnd, packageStart, proposed, receipt, recordCandidate,
  required, tip, unresolved, verifyEnd, verifyStart, type Attempt } from '../src/state/facts.ts';
import { claim, open, snapshot, write, type Writer } from '../src/state/schema.ts';
import { forkUnit, requests, reserveApi } from '../src/state/unit-work.ts';
import { recoveryInputs } from '../src/state/recovery.ts';
import { exportSource, requestAdoption, requestExport, settleExport } from '../src/state/operator.ts';

function filePath() {
  const root = mkdtempSync('.schema-');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'run.db');
}

function fixture(file = ':memory:', config: unknown = {}) {
  const db = open(file);
  onTestFinished(() => db.close());
  const writer = claim(db, config);
  const base = { commit: 'init', tree: 'original' };
  const job = begin(writer, { name: 'init', stage: 0, stream: 'head', policy: 'init', scope: [], dependencies: [] });
  recordCandidate(writer, job, base, base);
  const init = accept(writer, job, {
    disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null },
  });
  const rev = () => db.prepare('SELECT revision FROM run').get()?.revision;
  function candidate(name: string, wired = false, dependencies: string[] = []) {
    const input = begin(writer, {
      name, policy: 'workspace', stage: 4, stream: 'head', base: required(db), scope: ['.'], dependencies,
    });
    const pure = { commit: name, tree: `${name}-tree` };
    const actual = wired ? { commit: 'wire', tree: 'temporary' } : pure;
    recordCandidate(writer, input, pure, actual);
    return {
      input, check(subject = pure, pass = true) {
        const id = verifyStart(writer, input, 'workspace', subject, actual);
        verifyEnd(writer, id, [{ name: 'test', passed: pass, diagnostics: '', durationMs: 1 }]);
      },
    };
  }
  return { writer, db, rev, init, candidate };
}
const publish: Effects = { disposition: 'publish', boundary: 'oracle' };

it('compares the expected head, emits one revision, and never replays partial or conflicting effects', () => {
  const { writer, db, rev, candidate } = fixture();
  const a = candidate('first'), b = candidate('second');
  a.check();
  b.check();
  const before = Number(rev());
  const decision = accept(writer, a.input, publish);
  expect(accept(writer, a.input, publish)).toEqual(decision);
  expect(() => accept(writer, a.input, { ...publish, boundary: 'different' })).toThrow(Conflict);
  expect(() => accept(writer, b.input, publish)).toThrow(Conflict);
  expect(accepted(db, 'second')).toBeUndefined();
  expect(rev()).toBe(before + 1);
});

it('rejects temporary wiring, an unrelated tree, a failed gate and implicit certification', () => {
  const { writer, db, init, candidate } = fixture();
  const wired = candidate('wired', true);
  wired.check();
  expect(() => accept(writer, wired.input, publish)).toThrow(/wiring/);
  const other = candidate('other');
  other.check(init);
  other.check(undefined, false);
  expect(() => accept(writer, other.input, publish)).toThrow(/evidence/);
  expect(() => accept(writer, other.input, { disposition: 'administrative' })).toThrow(/bypass/);
  expect(required(db)).toEqual(init);
});

it('rolls back the entire acceptance on a late write failure and fences writers across both transitions', () => {
  const { writer, db, rev, init, candidate } = fixture();
  const a = candidate('candidate');
  a.check();
  db.exec("CREATE TEMP TRIGGER interrupt BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT,'late failure'); END");
  const before = rev();
  expect(() => accept(writer, a.input, publish)).toThrow(/late failure/);
  expect(rev()).toBe(before);
  expect(required(db)).toEqual(init);
  db.exec('DROP TRIGGER interrupt');
  accept(writer, a.input, publish);
  const fresh = invalidate(writer, { rewind: 'init' });
  expect(() => accept(writer, a.input, publish)).toThrow(/generation/);
  expect(required(db)).toEqual(init);
  expect(db.prepare('SELECT count(*) n FROM decisions').get()?.n).toBe(2);
  claim(db, {});
  expect(() => write(fresh, () => db.exec('DELETE FROM applicable'))).toThrow(/session/);
});

it('rejects incompatible and altered schemas for readers and writers without upgrading them', () => {
  const file = filePath();
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE old(value TEXT); INSERT INTO old VALUES('intact')");
  for (const version of [0, 12, 102]) {
    db.exec(`PRAGMA user_version=${version}`);
    for (const readOnly of [false, true]) expect(() => open(file, readOnly)).toThrow(/Incompatible/);
    expect(db.prepare('SELECT value FROM old').get()?.value).toBe('intact');
  }
  db.close();
});

it('holds a coherent on-disk snapshot through another writer commit and fences the superseded session', () => {
  const file = filePath();
  const { writer, db, init, candidate } = fixture(file);
  using reader = open(file, true);
  const a = candidate('next');
  a.check();
  snapshot(reader, connection => {
    expect(required(connection)).toEqual(init);
    accept(writer, a.input, publish);
    expect(required(connection)).toEqual(init);
  });
  expect(required(reader).name).toBe('next');
  using contender = open(file);
  const pending = candidate('lost');
  claim(contender, {});
  expect(() => pending.check()).toThrow(/Stale session/);
  expect(db.prepare('SELECT outcome,ended FROM sessions WHERE id=?').get(writer.session))
    .toEqual({ outcome: 'interrupted', ended: null });
  expect(db.prepare('SELECT outcome FROM attempts WHERE id=?').get(pending.input.attempt)?.outcome).toBe('interrupted');
});

it('recovers a fenced but not installed rewind without exposing a partial selection', () => {
  const file = filePath();
  const { db, writer, init, candidate } = fixture(file);
  const a = candidate('before');
  a.check();
  const before = accept(writer, a.input, publish);
  const next = prepareInvalidation(writer, { rewind: 'init' });
  expect(required(db)).toEqual(before);
  expect(() => prepareInvalidation(next, { rewind: 'oracle' })).toThrow(/Pending recovery/);
  expect(() => write(writer, () => undefined)).toThrow(/generation/);
  expect(() => begin(next, { ...a.input, name: 'bad', base: before })).toThrow(/Pending recovery/);
  using reopened = open(file);
  const owner = claim(reopened, {});
  expect(pendingInvalidation(reopened)).toMatchObject({ generation: next.generation, boundary: init.id });
  rejectInvalidation(owner, 'missing preparation');
  expect(() => rejectInvalidation(owner, 'overwrite')).toThrow(/Invalid recovery intent/);
  expect(required(reopened)).toEqual(before);
  const resumed = installInvalidation(prepareInvalidation(owner, { rewind: 'init' }));
  expect(required(db)).toEqual(init);
  expect(() => installInvalidation(resumed)).toThrow(/intent/);
  expect(db.prepare('SELECT outcome FROM recovery_intents ORDER BY generation').all())
    .toEqual([{ outcome: 'rejected' }, { outcome: 'installed' }]);
});

it('binds evidence to the profile and rebinds only at a rewind before affected proof', () => {
  const spec = schema.parse({
    projectName: 'test', source: { language: 'ts', path: 'src' }, target: { language: 'js', outputPath: 'target' },
  });
  const { writer, db, init, candidate } = fixture(':memory:', spec);
  const a = candidate('verified-candidate');
  const tree = { tree: 'verified-candidate-tree', commit: 'verified-candidate' };
  verifyEnd(writer, verifyStart(writer, a.input, 'workspace', tree, tree, 'other'),
    [{ name: 'tests', passed: true, diagnostics: '', durationMs: 1 }]);
  expect(() => accept(writer, a.input, publish)).toThrow(/evidence/);
  a.check();
  accept(writer, a.input, publish);
  const changed = structuredClone(spec);
  changed.agents.concurrency++;
  expect(claim(db, changed).profile).toBe(writer.profile);
  changed.target.commands.test = 'another test';
  expect(() => claim(db, changed)).toThrow(/profile/);
  const owner = claim(db, changed, 'init');
  expect(() => prepareInvalidation(owner, { rewind: 'oracle' })).toThrow(/profile/);
  invalidate(owner, { rewind: 'init' });
  expect(required(db)).toEqual(init);
  expect(claim(db, changed).profile).not.toBe(writer.profile);
  changed.source.path = 'different';
  expect(() => claim(db, changed, 'init')).toThrow(/configuration/);
});

it('separates request IDs from active slots and rejects mutated attempt inputs', () => {
  const { writer, candidate, rev, db } = fixture();
  const a = candidate('work');
  a.check();
  const request = { ...publish, commandId: 'request' };
  expect(() => accept(writer, { ...a.input, scope: ['other'] }, request)).toThrow(/acceptance inputs/);
  const decision = accept(writer, a.input, request);
  const before = rev();
  expect(accept(writer, a.input, { commandId: 'request', ...publish })).toEqual(decision);
  expect(() => accept(writer, a.input, { ...publish, commandId: 'other' })).toThrow(Conflict);
  expect(rev()).toBe(before);
  const b = candidate('new');
  b.check();
  expect(() => accept(writer, b.input, request)).toThrow(Conflict);
  claim(db, {});
  expect(receipt(db, 'request')).toEqual(decision);
});

function assignment(writer: Writer, job: Attempt, role: 'architect' | 'auditor' | 'resolver', subject: Revision, budget?: number) {
  return assign(writer, job, {
    role, ...assignmentBinding(writer.db, job, subject.tree), source: 'source', target: subject.tree, attempt: job.number, scope: [],
    obligations: [], architecture: '', context: '', instructions: '', contract: 'aamf/1', findings: [],
  }, budget);
}

it('does not let an unbound or mismatched source create a public baseline', () => {
  using db = open(':memory:');
  const writer = claim(db, {});
  const job = begin(writer, { name: 'init', stage: 0, policy: 'init', stream: 'head', scope: [], dependencies: [] });
  const base = { commit: 'empty', tree: 'empty' };
  recordCandidate(writer, job, base, base);
  const effects = { disposition: 'administrative', boundary: 'init' } as const;
  expect(() => accept(writer, job, { ...effects, boundary: 'plan' })).toThrow(/administrative predecessor/);
  expect(() => accept(writer, job, { ...effects, disposition: 'publish' })).toThrow(/Unverified administration/);
  expect(() => accept(writer, job, effects)).toThrow(/source initialization/);
  expect(() => accept(writer, job, { ...effects, source: {
    fingerprint: 'different', baseline: null, manifest: '[]',
  } })).toThrow(/source manifest/);
  expect(tip(db)).toBeUndefined();
  expect(db.prepare('SELECT * FROM sources').all()).toEqual([]);
});

it('prevents verified workspace edits from claiming other effect kinds or reserved slots', () => {
  const { candidate, writer, init, db } = fixture();
  const a = candidate('workspace-edit');
  a.check();
  expect(() => accept(writer, a.input, { disposition: 'retain' })).toThrow(Conflict);
  expect(() => accept(writer, a.input, { disposition: 'certify' })).toThrow(/cannot edit/);
  expect(() => accept(writer, a.input, { ...publish, units: ['other'] })).toThrow(/unit publication/);
  expect(() => accept(writer, a.input, { ...publish, source: { fingerprint: 'new', baseline: null } }))
    .toThrow(/definition effect/);
  expect(() => accept(writer, candidate('publish:other').input, publish)).toThrow(/effect slot/);
  expect(() => accept(writer, candidate('verified').input, publish)).toThrow(/verification policy/);
  const progress = begin(writer, { ...a.input, name: 'progress', policy: 'progress' });
  recordCandidate(writer, progress, init, init);
  expect(() => accept(writer, progress, { disposition: 'administrative' })).toThrow(/workspace admission/);
  expect(required(db)).toEqual(init);
});

it('rejects obsolete forks, forged Git identities and retired deltas even when their objects survive', () => {
  const { writer, init, candidate, db } = fixture();
  const a = candidate('edit');
  a.check();
  const head = accept(writer, a.input, publish);
  const input = { ...a.input, name: 'next', base: head };
  expect(() => begin(writer, a.input)).toThrow(/Already accepted/);
  expect(() => begin(writer, { ...input, base: init })).toThrow(/Stale input/);
  expect(() => begin(writer, { ...input, dependencies: ['unit:missing'] })).toThrow(/Missing revision/);
  const forged = { ...head, tree: 'forged' };
  expect(() => begin(writer, { ...input, base: forged })).toThrow(/fork revision/);
  expect(() => begin(writer, { ...input, deltas: [{ from: init, to: forged }] })).toThrow(/Composition revision/);
  const pending = begin(writer, input);
  expect(() => recordCandidate(writer, pending, forged, head)).toThrow(/tree mismatch/);
  expect(() => recordCandidate(writer, pending, head, head, [], a.input.attempt)).toThrow(/retained candidate/);
  const next = invalidate(writer, { rewind: 'init' });
  expect(() => begin(next, { ...input, base: init, deltas: [{ from: init, to: head }] })).toThrow(/Inapplicable/);
  expect(db.prepare('SELECT * FROM composition_inputs').all()).toEqual([]);
});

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

it('cannot export a stale selection or overwrite the outcome of a settled delivery', () => {
  const { writer, candidate, init, db } = fixture();
  const edit = candidate('delivery');
  edit.check();
  const latest = accept(writer, edit.input, publish);
  expect(() => requestAdoption(writer, init, latest, 'stale')).toThrow(/Stale adoption/);
  expect(() => exportSource(db, 'unit:item@v0')).toThrow(/Invalid unit selector/);
  expect(() => exportSource(db, 'unit:item@v1')).toThrow(/Unknown unit version/);
  expect(() => exportSource(db, 'private:unit:item')).toThrow(/Export source/);
  const ref = 'refs/heads/result';
  expect(() => requestExport(db, 'head', init, ref, 'old')).toThrow(/Export source changed/);
  const id = requestExport(db, 'head', latest, ref, 'old');
  settleExport(db, id, 'lost race');
  expect(() => settleExport(db, id)).toThrow(/Missing open export/);
  expect(db.prepare('SELECT error FROM exports').all()).toEqual([{ error: 'lost race' }]);
});

it('fails a capped admission closed after interrupted metering without inventing a zero charge', () => {
  const { db, writer, candidate, init } = fixture();
  const first = candidate('interrupted');
  const { accounting } = assignment(writer, first.input, 'auditor', init, 500);
  const id = accounting.start('prefix', 'model', 'prompt');
  const next = claim(db, {});
  const newJob = begin(next, { ...first.input, name: 'next' });
  const receipt = assignment(next, newJob, 'auditor', init, 500);
  expect(() => receipt.accounting.start('p', 'm', 'q')).toThrow(/incomplete usage/);
  expect(db.prepare('SELECT input,output,ended,error FROM invocations WHERE id=?').get(id))
    .toEqual({ input: null, output: null, ended: null, error: 'interrupted' });
});

function unitFixture(architecture = 'modules', interrupted = false) {
  const { writer, db, init } = fixture();
  const plan = proposal.parse({
    architecture, obligations: [{ id: 'same', description: 'same behavior' }],
    finalization: { tests: ['tests'], documentation: ['docs'] },
    units: ['a', 'b', 'c'].map(id => ({
      id, root: id, mode: 'serial', contract: id, dependsOn: id === 'a' ? [] : ['a'], evolves: id === 'c' ? ['a'] : [],
      tasks: [{ id, description: id, sources: [id], paths: [id] }],
    })),
  });
  if (interrupted) {
    const first = begin(writer, { stage: 1, name: 'plan', stream: 'head', policy: 'plan', base: init, scope: [], dependencies: [] });
    fail(writer, first, 'invalid first proposal');
  }
  const planJob = begin(writer, { stage: 1, name: 'plan', stream: 'head', policy: 'plan', base: init, scope: [], dependencies: [] });
  assignment(writer, planJob, 'architect', init).complete({ status: 'pass', summary: '', plan });
  recordCandidate(writer, planJob, init, init);
  const proposalTip = accept(writer, planJob, { disposition: 'administrative', boundary: 'plan', proposal: plan });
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
    const job = begin(writer, { ...common, name: `integrate:${id}`, policy: 'defer-audit', base, dependencies,
      stream: `private:unit:${id}` });
    recordCandidate(writer, job, base, base);
    check(job, 'task', base);
    return accept(writer, job, { disposition: 'retain' });
  }
  function publishUnit(id: string, upstream: string[] = [], rechecked: string[] = [], changedUnits = [id]) {
    const base = required(db);
    forkUnit(writer, plan.units.find(u => u.id === id)!, common.plan);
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
    const request = materialize(spec, [], {
      ...binding, role: 'integrator', attempt: job.number, target: skeleton.tree, scope: job.scope, source: 'source',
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

it('rejects public authority without a live plan, private contribution and complete dependency vector', () => {
  const { writer, db, publishUnit, check } = unitFixture();
  const base = publishUnit('a');
  expect(exportSource(db, 'unit:a')).toEqual(base);
  const common = { stage: 3, plan: frozen(db).id, stream: 'head', scope: ['b'], dependencies: [], base };
  const privateJob = begin(writer, { ...common, name: 'task:b', stream: 'private:unit:b', policy: 'task' });
  recordCandidate(writer, privateJob, base, base);
  expect(() => accept(writer, privateJob, { disposition: 'publish' })).toThrow(/Private revision/);
  const stale = begin(writer, { ...common, name: 'old-plan', plan: 'superseded', policy: 'workspace' });
  recordCandidate(writer, stale, base, base);
  expect(() => accept(writer, stale, { disposition: 'publish' })).toThrow(/Plan changed/);
  const oracle = begin(writer, { ...common, stage: 4, name: 'oracle', policy: 'oracle', dependencies: ['unit:a'] });
  recordCandidate(writer, oracle, base, base);
  expect(() => accept(writer, oracle, { disposition: 'certify', boundary: 'oracle' })).toThrow(/certificate vector/);
  const effects: Effects = { disposition: 'publish', units: ['b'], boundary: 'cut:b' };
  for (const [dependencies, expected] of [[[], /certificate dependency/], [['unit:a'], /private tip/]] as const) {
    const job = begin(writer, { ...common, name: 'publish:b', policy: 'unit', dependencies });
    recordCandidate(writer, job, base, base);
    check(job, 'unit', base, 'b');
    check(job, 'audit', base);
    expect(() => accept(writer, job, { ...effects, boundary: 'cut:a' })).toThrow(/unit publication/);
    expect(() => accept(writer, job, effects)).toThrow(expected);
  }
  expect(required(db)).toEqual(base);
  expect(tip(db, 'unit:b')).toBeUndefined();
  expect(db.prepare("SELECT * FROM certificates WHERE unit='b'").all()).toEqual([]);
});

it('issues independent immutable code versions and assessments, rejecting a stale certificate vector', () => {
  const { db, writer, publishUnit } = unitFixture();
  publishUnit('a');
  const b = publishUnit('b', ['unit:a']);
  const inFlight = begin(writer, { name: 'pending', policy: 'defer-audit', stage: 3, base: b,
    stream: 'private:in-flight', scope: [], dependencies: ['unit:b'] });
  recordCandidate(writer, inFlight, b, b);
  const c = publishUnit('c', ['unit:a', 'unit:b'], ['a', 'b'], ['a', 'c']);
  expect(() => accept(writer, inFlight, { disposition: 'retain' })).toThrow(Conflict);
  expect(required(db, 'unit:b')).toEqual(c);
  expect(db.prepare(`SELECT version FROM certificates WHERE unit='b' AND acceptance=?`).get(c.id)?.version).toBe(b.id);
  expect(db.prepare(`SELECT certificate FROM certificate_dependencies WHERE unit='b' AND acceptance=?`).get(c.id)?.certificate).toBe(c.id);
  expect(() => db.exec('DELETE FROM certificates')).toThrow(/Immutable/);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('restores cut membership without reviving consumed tips or keeping unrelated concurrent work', () => {
  const { db, writer, publishUnit, retain } = unitFixture();
  const unrelated = retain('concurrent', []);
  const a = publishUnit('a');
  expect(required(db, unrelated.stream)).toEqual(unrelated);
  expect(tip(db, 'private:unit:a')).toBeUndefined();
  publishUnit('b', ['unit:a']);
  invalidate(writer, { rewind: 'cut-1' });
  expect(required(db)).toEqual(a);
  expect(required(db, 'unit:a')).toEqual(a);
  expect(accepted(db, 'integrate:a')).toBeDefined();
  expect(tip(db, 'private:unit:a')).toBeUndefined();
  expect(accepted(db, unrelated.name)).toBeUndefined();
  expect(tip(db, 'unit:b')).toBeUndefined();
});

it('freezes the ordered retained replay at intent creation and activates it only upon completion', () => {
  const { db, writer, publishUnit, skeleton } = unitFixture();
  const a = publishUnit('a');
  const b = publishUnit('b', ['unit:a']);
  const next = prepareInvalidation(writer, { retry: 'task:c' });
  expect(recoveryInputs(db, next.generation)).toEqual([
    { unit: 'a', task: '', acceptance: a.id }, { unit: 'b', task: '', acceptance: b.id },
  ]);
  expect(required(db)).toEqual(b);
  expect(db.prepare('SELECT * FROM retained').all()).toEqual([]);
  installInvalidation(next);
  expect(required(db)).toEqual(skeleton);
  expect(db.prepare('SELECT unit,acceptance FROM retained ORDER BY unit').all()).toEqual([
    { unit: 'a', acceptance: a.id }, { unit: 'b', acceptance: b.id },
  ]);
});

it('does not substitute broad proof for missing shard verdicts and drops superseded boundaries on adoption', () => {
  const { writer, db, publishUnit, check } = unitFixture();
  publishUnit('a');
  publishUnit('b', ['unit:a']);
  const c = publishUnit('c', ['unit:a', 'unit:b'], ['a', 'b'], ['a', 'c']);
  const common = { stage: 4, plan: frozen(db).id, stream: 'head', scope: ['.'], dependencies: ['unit:a', 'unit:b', 'unit:c'] };
  const oracle = begin(writer, { ...common, name: 'oracle', base: c, policy: 'oracle' });
  recordCandidate(writer, oracle, c, c);
  check(oracle, 'cold', c);
  expect(() => accept(writer, oracle, { disposition: 'certify', boundary: 'oracle' })).toThrow(/workspace evidence/);
  check(oracle, 'workspace', c);
  const base = accept(writer, oracle, { disposition: 'certify', boundary: 'oracle' });
  const verified = begin(writer, { ...common, stage: 5, name: 'verified', base, policy: 'verified' });
  recordCandidate(writer, verified, base, base);
  check(verified, 'cold', base);
  const certify = () => accept(writer, verified, { disposition: 'certify', boundary: 'verified' });
  expect(() => certify()).toThrow(/independent audit/);
  for (const [status, expected] of [['failed', /Unresolved audit/], ['pass', /Outstanding obligations/]] as const) {
    const incomplete = assignment(writer, verified, 'auditor', base);
    incomplete.complete({ status, summary: '', witnessed: [] });
    verifyEnd(writer, verifyStart(writer, verified, 'audit', base, base),
      [{ name: 'audit', passed: true, durationMs: 1, diagnostics: '' }], incomplete.id);
    expect(() => certify()).toThrow(expected);
  }
  const auditor = assignment(writer, verified, 'auditor', base);
  auditor.complete({ status: 'pass', summary: '', witnessed: ['same'] });
  verifyEnd(writer, verifyStart(writer, verified, 'audit', base, base),
    [{ name: 'audit', passed: true, durationMs: 1, diagnostics: '' }], auditor.id);
  expect(() => accept(writer, verified, { disposition: 'certify', boundary: 'verified' })).toThrow(/settlement/);
  const candidate = requestAdoption(writer, base, { commit: 'changed', tree: 'updated' }, 'operator change');
  const adoption = begin(writer, { ...common, name: candidate.name, base, policy: 'workspace' });
  recordCandidate(writer, adoption, candidate, candidate);
  check(adoption, 'workspace', candidate);
  const effects = { disposition: 'publish', boundary: 'adopted' } as const;
  expect(() => accept(writer, adoption, effects)).toThrow(/cold/);
  expect(required(db)).toEqual(base);
  check(adoption, 'cold', candidate);
  const adopted = accept(writer, adoption, effects);
  expect(required(db)).toEqual(adopted);
  expect(accepted(db, 'oracle')).toBeUndefined();
  expect(accepted(db, 'publish:c')).toEqual(c);
  expect(db.prepare('SELECT acceptance FROM adoptions').get()?.acceptance).toBe(adopted.id);
  expect(() => write(writer, () => undefined)).toThrow(/generation/);
});
