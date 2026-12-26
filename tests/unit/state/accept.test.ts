import { fixture, publish } from '../../shared/ledger.ts';
import { expect, it } from 'vitest';
import { gateObservation } from '../../../src/policy/repair.ts';
import { schema } from '../../../src/spec.ts';
import { accept, Conflict, invalidate, prepareInvalidation } from '../../../src/state/accept.ts';
import { accepted, receipt, required, tip } from '../../../src/state/identity.ts';
import { resolveGateConfirmations, retainReproducer, unresolved } from '../../../src/state/repair.ts';
import { claim, open, write } from '../../../src/state/schema.ts';
import { verifyEnd, verifyStart } from '../../../src/state/verification.ts';
import { begin, fail, recordCandidate } from '../../../src/state/work.ts';

it('records retained tests and their repair obligations atomically', () => {
  const { writer, db, init } = fixture();
  const job = begin(writer, { name: 'final:e2e-tester', policy: 'parity', stage: 5, stream: 'private:final',
    base: init, scope: ['.'], dependencies: [] });
  const finding = { id: 'fraction', paths: ['src/index.js'], message: 'wrong rounding', obligations: [] };
  const edit = { revision: { commit: 'reproducer', tree: 'test' }, protectedPaths: ['example.test.js'] };
  expect(() => retainReproducer(writer, job, edit, [finding, finding])).toThrow(/UNIQUE/);
  expect(db.prepare('SELECT * FROM candidates WHERE attempt=?').get(job.attempt)).toBeUndefined();
  expect(db.prepare('SELECT * FROM protected_paths').get()).toBeUndefined();
  retainReproducer(writer, job, edit, [finding]);
  expect(unresolved(db, job.work)).toHaveLength(1);
  expect(db.prepare('SELECT path,oid FROM protected_paths').get()).toEqual({ path: 'example.test.js', oid: 'reproducer' });
});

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

function* orders(actions: string[]): Generator<string[]> {
  if (!actions.length) yield [];
  for (const action of new Set(actions)) {
    const remaining = actions.slice();
    remaining.splice(remaining.indexOf(action), 1);
    for (const suffix of orders(remaining)) yield [action, ...suffix];
  }
}

it('matches a first-writer model across every ordering of duplicate, competing, rejected and retired work', () => {
  for (const sequence of orders(['left', 'left', 'right', 'reject-left', 'rewind'])) {
    using db = open(':memory:');
    const original = claim(db, {});
    const first = begin(original, {
      name: 'init', stage: 0, stream: 'head', policy: 'init', scope: [], dependencies: [],
    });
    const initial = { tree: 'empty', commit: 'initial' };
    recordCandidate(original, first, initial, initial);
    const base = accept(original, first, {
      disposition: 'administrative', boundary: 'init', source: { fingerprint: 'source', baseline: null },
    });
    const fork = (name: string) => {
      const job = begin(original, { name, base, stage: 4, policy: 'workspace', stream: 'head', scope: ['.'], dependencies: [] });
      const revision = { tree: name, commit: name };
      recordCandidate(original, job, revision, revision);
      const check = verifyStart(original, job, 'workspace', revision, revision);
      verifyEnd(original, check, [{ name: 'behavior', passed: true, diagnostics: '', durationMs: 0 }]);
      return job;
    };
    const left = fork('left'), right = fork('right');
    let winner: string | undefined;
    let retired = false, rejected = false;
    for (const action of sequence) {
      if (action === 'rewind') {
        invalidate(original, { rewind: 'init' });
        retired = true;
      } else if (action === 'reject-left') {
        const reject = () => fail(original, left, 'rejected');
        if (retired || winner === 'left') expect(reject).toThrow();
        else { reject(); rejected = true; }
      } else {
        const publish = () => accept(original, action === 'left' ? left : right, { disposition: 'publish' });
        if (retired || (action === 'left' && rejected) || (winner && winner !== action)) expect(publish).toThrow();
        else { publish(); winner = action; }
      }
      expect(required(db).name, sequence.join(',')).toBe(retired ? 'init' : winner ?? 'init');
      expect(db.prepare('SELECT count(*) n FROM acceptances').get()?.n).toBe(winner ? 2 : 1);
    }
  }
});

it('omits the 5 flattened parent-immutable tables from sqlite_schema', () => {
  using db = open(':memory:');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(r => String(r.name));
  for (const dropped of ['receipts', 'plan_inputs', 'assessments', 'audit_proofs', 'audit_rounds']) {
    expect(tables).not.toContain(dropped);
  }
});

it('requires deterministic gate confirmations on a single verification row and excludes behavioral gates outside task scope', () => {
  const checks = [
    { id: 10, gates: new Set(['manifest-policy', 'unit-build']) },
    { id: 20, gates: new Set(['unit-lint']) },
  ];
  expect(resolveGateConfirmations('unit', [{ key: 1, gateNames: ['manifest-policy', 'unit-build'] }], checks))
    .toEqual([{ key: 1, verification: 10 }]);
  expect(resolveGateConfirmations('unit', [{ key: 1, gateNames: ['unit-build', 'unit-lint'] }], checks))
    .toBeUndefined();
  expect(resolveGateConfirmations('unit', [{ key: 1, gateNames: ['unit-test'] }], [{ id: 10, gates: new Set(['unit-test']) }]))
    .toBeUndefined();
  expect(resolveGateConfirmations('unit', [{ key: 1, gateNames: ['oracle-verify'] }], [{ id: 10, gates: new Set(['oracle-verify']) }]))
    .toBeUndefined();
  expect(resolveGateConfirmations('task', [{ key: 1, gateNames: ['manifest-policy'] }], checks))
    .toEqual([{ key: 1, verification: 10 }]);
});

it('rejects failed skipped gates in SQL and excludes skipped gates from finding confirmations', () => {
  const { writer, db, init } = fixture();
  const job = begin(writer, { name: 'task:skipped-check', stage: 3, policy: 'task', stream: 'private:unit:u',
    base: init, scope: ['src/a.ts'], dependencies: [] });
  const rev = { commit: 'c1', tree: 't1' };
  recordCandidate(writer, job, rev, rev);
  const bad = verifyStart(writer, job, 'task', rev, rev);
  expect(() => verifyEnd(writer, bad, [{ name: 'manifest-policy', passed: false, skipped: true, diagnostics: 'bad', durationMs: 0 }]))
    .toThrow(/CHECK constraint/);

  const seeded = begin(writer, { name: 'task:confirm-check', stage: 3, policy: 'task', stream: 'private:unit:u',
    base: init, scope: ['src/b.ts'], dependencies: [] });
  recordCandidate(writer, seeded, rev, rev);
  fail(writer, seeded, 'manifest failed', [{
    id: 'gate-1', paths: ['src/b.ts'], message: 'manifest-policy failed', obligations: [],
    evidence: gateObservation({ name: 'manifest-policy', passed: false, diagnostics: 'bad', durationMs: 1 }, 't0'),
  }]);
  const retry = begin(writer, { name: 'task:confirm-check', stage: 3, policy: 'task', stream: 'private:unit:u',
    base: init, scope: ['src/b.ts'], dependencies: [] });
  const rev2 = { commit: 'c2', tree: 't2' };
  recordCandidate(writer, retry, rev2, rev2);
  const skipped = verifyStart(writer, retry, 'task', rev2, rev2);
  verifyEnd(writer, skipped, [{ name: 'manifest-policy', passed: true, skipped: true, diagnostics: 'Skipped: none', durationMs: 0 }]);
  expect(() => accept(writer, retry, { disposition: 'retain' })).toThrow(/Missing independent audit/);
  expect(db.prepare('SELECT passed,skipped FROM gates WHERE verification=?').get(skipped)).toEqual({ passed: 1, skipped: 1 });

  const realPass = verifyStart(writer, retry, 'task', rev2, rev2);
  verifyEnd(writer, realPass, [{ name: 'manifest-policy', passed: true, diagnostics: 'ok', durationMs: 1 }]);
  expect(accept(writer, retry, { disposition: 'retain' }).name).toBe('task:confirm-check');
});
