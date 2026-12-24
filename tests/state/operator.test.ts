import { assignment, unitFixture } from '../helpers/unit-ledger.ts';
import { fixture, publish } from '../helpers/ledger.ts';
import { expect, it } from 'vitest';
import { accept } from '../../src/state/accept.ts';
import { accepted, frozen, required } from '../../src/state/identity.ts';
import { write } from '../../src/state/schema.ts';
import { exportSource, requestAdoption, requestExport, settleExport } from '../../src/state/operator.ts';
import { verifyEnd, verifyStart } from '../../src/state/verification.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';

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
  expect(db.prepare("SELECT json_extract(payload_json,'$.error') error FROM operator_log WHERE kind='export'").all()).toEqual([{ error: 'lost race' }]);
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
  expect(db.prepare("SELECT json_extract(payload_json,'$.acceptance') acceptance FROM operator_log WHERE kind='adoption'").get()?.acceptance).toBe(adopted.id);
  expect(() => write(writer, () => undefined)).toThrow(/generation/);
});
