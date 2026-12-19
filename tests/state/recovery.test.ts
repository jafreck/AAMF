import { unitFixture } from '../helpers/unit-ledger.ts';
import { expect, it } from 'vitest';
import { installInvalidation, invalidate, prepareInvalidation } from '../../src/state/accept.ts';
import { accepted, required, tip } from '../../src/state/identity.ts';
import { recoveryInputs } from '../../src/state/recovery.ts';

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
