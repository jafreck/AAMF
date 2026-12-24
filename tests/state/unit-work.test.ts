import { unitFixture } from '../helpers/unit-ledger.ts';
import { expect, it } from 'vitest';
import { accept, Conflict, type Effects } from '../../src/state/accept.ts';
import { frozen, required, tip } from '../../src/state/identity.ts';
import { exportSource } from '../../src/state/operator.ts';
import { begin, recordCandidate } from '../../src/state/work.ts';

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
  expect(db.prepare(`SELECT value FROM decisions, json_each(lineage_json,'$.certificates')
    WHERE json_extract(value,'$.unit')='b'`).all()).toEqual([]);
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
  expect(db.prepare(`SELECT json_extract(c.value,'$.version') version FROM decisions dec, json_each(dec.lineage_json,'$.certificates') c
    WHERE dec.id=? AND json_extract(c.value,'$.unit')='b'`).get(c.id)?.version).toBe(b.id);
  expect(db.prepare(`SELECT json_extract(d.value,'$.certificate') certificate
    FROM decisions dec, json_each(dec.lineage_json,'$.certificates') c, json_each(c.value,'$.deps') d
    WHERE dec.id=? AND json_extract(c.value,'$.unit')='b'`).get(c.id)?.certificate).toBe(c.id);
  expect(() => db.exec('DELETE FROM decisions')).toThrow(/Immutable/);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});
