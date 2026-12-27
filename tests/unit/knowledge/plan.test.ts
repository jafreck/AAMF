import { describe, expect, it } from 'vitest';
import { mergePlanPatch, validate } from '../../../src/knowledge/plan.ts';
import { makeMultiUnitPlan, makeSource, makeSpec } from '../../shared/fixtures.ts';

describe('simplified plan validator', () => {
  const spec = makeSpec('/tmp/plan-test');
  const source = makeSource('/tmp/plan-test', {
    'a.ts': 'export const a = 1;\n',
    'b.ts': 'export const b = 2;\n',
    'c.ts': 'export const c = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('accepts a valid multi-unit plan with complete source accounting', () => {
    const plan = makeMultiUnitPlan();
    expect(validate(spec, source, plan)).toEqual(plan);
  });

  it('rejects concurrent tasks with overlapping target paths', () => {
    const plan = makeMultiUnitPlan();
    plan.units[0].tasks[1].paths = ['src/alpha/a.js'];
    expect(() => validate(spec, source, plan)).toThrow(/overlapping paths/i);
  });

  it('allows overlapping target paths when ordered by dependsOn', () => {
    const plan = makeMultiUnitPlan();
    plan.units[0].tasks[1].paths = ['src/alpha/a.js'];
    plan.units[0].tasks[1].dependsOn = ['alpha-a'];
    expect(validate(spec, source, plan).units[0].tasks[1].dependsOn).toEqual(['alpha-a']);
  });

  it('rejects uncovered source files unless listed in skippedSources', () => {
    const plan = makeMultiUnitPlan();
    plan.units = plan.units.filter(u => u.id !== 'beta');
    plan.units[1].dependsOn = ['alpha'];
    expect(() => validate(spec, source, plan)).toThrow(/Uncovered source files: c\.ts/);

    plan.skippedSources = [{ path: 'c.ts', reason: 'Replaced by runtime built-in' }];
    expect(validate(spec, source, plan).skippedSources).toHaveLength(1);
  });

  it('merges planPatch cleanly to update units and skippedSources', () => {
    const current = makeMultiUnitPlan();
    const patched = mergePlanPatch(current, {
      units: [{
        id: 'beta',
        root: 'src/beta',
        contract: 'Updated beta contract',
        dependsOn: [],
        tasks: [{ id: 'beta-v2', description: 'New beta', sources: ['c.ts'], paths: ['src/beta/c2.js'], dependsOn: [] }],
      }],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: [],
    });
    expect(patched.units.find(u => u.id === 'beta')?.tasks[0].id).toBe('beta-v2');
    expect(validate(spec, source, patched).units).toHaveLength(3);
  });

  it('rejects a unit present in both removeUnits and units', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [structuredClone(current.units[1])],
      removeUnits: ['beta'],
      skippedSources: [],
      removeSkippedSources: [],
    })).toThrow(/both removed and updated: beta/);
  });

  it('rejects unknown or conflicting removeSkippedSources paths', () => {
    const current = makeMultiUnitPlan();
    expect(() => mergePlanPatch(current, {
      units: [],
      removeUnits: [],
      skippedSources: [],
      removeSkippedSources: ['missing.ts'],
    })).toThrow(/unknown skipped source: missing\.ts/i);

    const withSkipped = {
      ...current,
      skippedSources: [{ path: 'c.ts', reason: 'Unused' }],
    };
    expect(() => mergePlanPatch(withSkipped, {
      units: [],
      removeUnits: [],
      skippedSources: [{ path: 'c.ts', reason: 'Updated reason' }],
      removeSkippedSources: ['c.ts'],
    })).toThrow(/both removed and updated: c\.ts/);
  });
});
