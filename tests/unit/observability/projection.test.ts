import { describe, expect, it } from 'vitest';
import { projectFacts } from '../../../src/observability/projection.ts';
import { ReportGenerator } from '../../../src/reporting/index.ts';
import { readFacts } from '../../../src/state/read-model.ts';
import { claim, finish, open } from '../../../src/state/schema.ts';
import { addGuidance, recordCheckpoint, savePlan, setRunHead, updateUnit } from '../../../src/state/store.ts';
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
    addGuidance(db, { scope: 'unit', targetId: 'beta', body: 'Keep beta non-blocking' });
    finish(writer, 'paused');

    const facts = readFacts(db)!;
    const snapshot = projectFacts(facts, { active: false, status: null });
    expect(snapshot.availability).toBe('ready');
    expect(snapshot.units.find(u => u.id === 'alpha')?.status).toBe('done');
    expect(snapshot.guidance).toHaveLength(1);
    expect(snapshot.checkpoints[0].name).toBe('skeleton');

    const generator = new ReportGenerator();
    const json = generator.generate(facts, 'json');
    expect(json.units.done).toBe(1);
    expect(json.activeGuidance).toHaveLength(1);
    const md = generator.generate(facts, 'markdown');
    expect(md).toContain('# Migration Report: sample');
    expect(md).toContain('Keep beta non-blocking');
  });
});
