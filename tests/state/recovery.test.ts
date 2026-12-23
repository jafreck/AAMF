import { unitFixture } from '../helpers/unit-ledger.ts';
import { expect, it } from 'vitest';
import { planProfile, schema, verificationProfile } from '../../src/spec.ts';
import { installInvalidation, invalidate, prepareInvalidation, previewInvalidation, rejectInvalidation } from '../../src/state/accept.ts';
import { accepted, required, tip } from '../../src/state/identity.ts';
import { runIdentity } from '../../src/state/operator.ts';
import { recoveryInputs } from '../../src/state/recovery.ts';
import { claim } from '../../src/state/schema.ts';
import { configDigest } from '../../src/state/session.ts';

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

it('rolls a rejected intent back to the applied generation and allocates past it', () => {
  const { db, writer, publishUnit, skeleton } = unitFixture();
  const a = publishUnit('a');
  const b = publishUnit('b', ['unit:a']);
  const intent = prepareInvalidation(writer, { retry: 'task:c' });
  expect(intent.generation).toBe(2);
  expect(runIdentity(db)?.generation).toBe(2);
  const rejected = rejectInvalidation(intent, 'Cannot replay retained work');
  expect(rejected.generation).toBe(1);
  expect(runIdentity(db)?.generation).toBe(1);
  expect(db.prepare('SELECT generation FROM invalidations').all()).toEqual([]);
  expect(db.prepare('SELECT generation,outcome FROM recovery_intents ORDER BY generation').all())
    .toEqual([{ generation: 2, outcome: 'rejected' }]);
  expect(previewInvalidation(db, { retry: 'task:c' }).generation).toBe(3);
  const next = installInvalidation(prepareInvalidation(rejected, { retry: 'task:c' }));
  expect(next.generation).toBe(3);
  expect(runIdentity(db)?.generation).toBe(3);
  expect(db.prepare('SELECT generation FROM invalidations ORDER BY generation').all())
    .toEqual([{ generation: 3 }]);
  expect(recoveryInputs(db, next.generation)).toEqual([
    { unit: 'a', task: '', acceptance: a.id }, { unit: 'b', task: '', acceptance: b.id },
  ]);
  expect(required(db)).toEqual(skeleton);
});

it('allows planning digest changes only on rewind to plan or init and updates stored planning on install', () => {
  const { db } = unitFixture();
  const baseSpec = schema.parse({
    projectName: 'plan-change', source: { path: 'src', language: 'ts' }, target: { outputPath: 'out', language: 'rust' },
    pipeline: { stateDir: 'state', maxLinesPerTask: 1500 },
  });
  const changedSpec = schema.parse({
    projectName: 'plan-change', source: { path: 'src', language: 'ts' }, target: { outputPath: 'out', language: 'rust' },
    pipeline: { stateDir: 'state', maxLinesPerTask: 5000 },
  });
  db.prepare('UPDATE run SET config=?,planning=?,profile=?').run(
    configDigest(baseSpec), planProfile(baseSpec), verificationProfile(baseSpec),
  );
  const original = planProfile(baseSpec);
  expect(() => claim(db, changedSpec)).toThrow(/rewind to init or plan/);
  const rewinding = claim(db, changedSpec, 'plan');
  expect(db.prepare('SELECT planning FROM run').get()!.planning).toBe(original);
  const installed = invalidate(rewinding, { rewind: 'plan' });
  expect(installed.generation).toBe(2);
  expect(db.prepare('SELECT planning FROM run').get()!.planning).toBe(planProfile(changedSpec));
});
