import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Plan } from '../../../src/contracts.ts';
import {
  activatePlan,
  activePlan,
  allObjects,
  boundSource,
  checkpoint,
  getObject,
  hasCheckpoint,
  latestCheckpoint,
  listCheckpoints,
  listPlans,
  proposedPlan,
  recordCheckpoint,
  recordObject,
  recordProposal,
  recordSource,
  sourceBinding,
} from '../../../src/state/checkpoints.ts';
import { claim, open } from '../../../src/state/schema.ts';

function samplePlan(unitId = 'u1'): Plan {
  return {
    architecture: 'modular',
    units: [{
      id: unitId,
      root: `src/${unitId}`,
      contract: `${unitId} contract`,
      dependsOn: [],
      tasks: [{
        id: `${unitId}-t1`,
        description: 'implement',
        sources: ['src/a.c'],
        paths: [`src/${unitId}/a.ts`],
        dependsOn: [],
        obligations: ['ob-1'],
      }],
    }],
    obligations: [{ id: 'ob-1', description: 'parity' }],
    finalization: { tests: ['tests/e2e.test.ts'], documentation: ['README.md'] },
  };
}

describe('checkpoints, sources, objects, and plans', () => {
  it('stores and retrieves git objects and rejects conflicting tree mappings', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'objs' });

    recordObject(writer, { commit: 'c1', tree: 't1' });
    recordObject(writer, { commit: 'c1', tree: 't1' });
    recordObject(writer, { commit: 'c2', tree: 't2' });

    expect(getObject(db, 'c1')).toEqual({ commit: 'c1', tree: 't1' });
    expect(allObjects(db)).toEqual([
      { commit: 'c1', tree: 't1' },
      { commit: 'c2', tree: 't2' },
    ]);
    expect(() => recordObject(writer, { commit: 'c1', tree: 't9' })).toThrow('Conflicting tree for object c1');
  });

  it('binds and validates source manifests and rejects drift', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'src' });

    expect(boundSource(db)).toBeUndefined();
    const manifest = JSON.stringify({ files: ['a.c'] });
    const fp = createHash('sha256').update(manifest).digest('hex');

    const stored = recordSource(writer, { fingerprint: fp, manifest, baseline: '{"ok":true}', overview: '{}' });
    expect(stored.fingerprint).toBe(fp);
    expect(boundSource(db)).toEqual(stored);
    expect(sourceBinding(db, fp)).toEqual(stored);

    expect(recordSource(writer, { fingerprint: fp, manifest, baseline: '{"ok":true}' })).toEqual(stored);
    expect(() => sourceBinding(db, 'other')).toThrow('Source identity changed');
    expect(() => recordSource(writer, { fingerprint: fp, manifest, baseline: '{"ok":false}' })).toThrow('Source baseline changed');
    expect(() => recordSource(writer, { fingerprint: 'bad', manifest })).toThrow('Invalid source manifest');
  });

  it('manages proposed and active plan revisions', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'plans' });

    expect(proposedPlan(db)).toBeUndefined();
    expect(activePlan(db)).toBeUndefined();

    const p1 = recordProposal(writer, {
      plan: samplePlan('u1'),
      requirements: [{ id: 'r1', description: 'req' }],
      guidance: ['keep it simple'],
    });
    expect(p1.status).toBe('proposed');
    expect(proposedPlan(db)?.revision).toBe(p1.revision);
    expect(activePlan(db)).toBeUndefined();

    const activated1 = activatePlan(writer, p1.revision);
    expect(activated1.status).toBe('active');
    expect(activePlan(db)?.revision).toBe(p1.revision);

    const p2 = recordProposal(writer, {
      plan: samplePlan('u2'),
      parentRevision: p1.revision,
      reason: 'split boundary',
      triggerUnit: 'u1',
    });
    expect(p2.parentRevision).toBe(p1.revision);
    expect(p2.reason).toBe('split boundary');
    expect(p2.triggerUnit).toBe('u1');

    activatePlan(writer, p2.revision);
    expect(activePlan(db)?.revision).toBe(p2.revision);
    expect(listPlans(db).map(p => p.revision)).toEqual([p1.revision, p2.revision]);
  });

  it('records and queries ordered checkpoints with unique names per generation', () => {
    using db = open(':memory:');
    const writer = claim(db, { project: 'cps' });

    expect(hasCheckpoint(db, 'init')).toBe(false);
    expect(latestCheckpoint(db)).toBeUndefined();

    const init = recordCheckpoint(writer, { name: 'init', stage: 0, revision: { commit: 'c0', tree: 't0' } });
    const plan = recordCheckpoint(writer, {
      name: 'plan',
      stage: 1,
      revision: { commit: 'c1', tree: 't1' },
      parent: init.id,
    });

    expect(hasCheckpoint(db, 'init')).toBe(true);
    expect(checkpoint(db, 'plan')).toEqual(plan);
    expect(latestCheckpoint(db)).toEqual(plan);
    expect(listCheckpoints(db).map(c => c.name)).toEqual(['init', 'plan']);
    expect(() => recordCheckpoint(writer, {
      name: 'init',
      stage: 0,
      revision: { commit: 'c2', tree: 't2' },
    })).toThrow();
  });
});
