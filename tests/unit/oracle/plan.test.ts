import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { Plan, Unit } from '../../../src/contracts.ts';
import { smokeSuiteIdOf, validateOraclePlan, validateOracleUnitTasks } from '../../../src/oracle/index.ts';
import { makeSource } from '../../shared/fixtures.ts';

function makeOracleSpec(entryPoints: string[] = ['main.ts']) {
  return parseConfig({
    name: 'oracle-plan-test',
    stateDir: '/tmp/oracle-plan/state',
    source: { path: '/tmp/oracle-plan/src', languages: ['typescript'], entryPoints },
    target: {
      path: '/tmp/oracle-plan/out',
      language: 'rust',
      oracle: { dir: '/tmp/oracle-plan/oracle', auto: true },
    },
  }, '/tmp/oracle-plan');
}

describe('oracle plan validation', () => {
  const source = makeSource('/tmp/oracle-plan', {
    'a.ts': 'export const a = 1;\nexport const a2 = 2;\n',
    'b.ts': 'export const b = 3;\n',
    'main.ts': 'export const main = 4;\n',
  });

  it('allows overlapping source modules across oracle suites while enforcing disjoint oracle roots and entryPoint coverage', () => {
    const spec = makeOracleSpec(['main.ts']);
    const plan: Plan = {
      architecture: 'Node differential harness with smoke and e2e suites',
      skippedSources: [],
      units: [
        {
          id: 'smoke',
          root: 'suites/smoke',
          contract: 'Smoke parity checks',
          dependsOn: [],
          sources: ['a.ts', 'main.ts'],
          tasks: [],
        },
        {
          id: 'e2e',
          root: 'suites/e2e',
          contract: 'End-to-end parity across all modules',
          dependsOn: ['smoke'],
          sources: ['a.ts', 'b.ts', 'main.ts'],
          tasks: [],
        },
      ],
    };

    const validated = validateOraclePlan(spec, source, plan);
    expect(validated.units.map(u => u.id)).toEqual(['smoke', 'e2e']);
    expect(validated.units[0]?.sources).toEqual(['a.ts', 'main.ts']);
    expect(validated.units[1]?.sources).toEqual(['a.ts', 'b.ts', 'main.ts']);
    expect(smokeSuiteIdOf(validated)).toBe('smoke');
  });

  it('rejects overlapping oracle suite roots, cycles, missing entryPoint coverage, and reserved ID collisions', () => {
    const spec = makeOracleSpec(['main.ts']);

    expect(() => validateOraclePlan(spec, source, {
      architecture: 'Bad roots',
      skippedSources: [],
      units: [
        { id: 'smoke', root: 'suites', contract: 'Smoke', dependsOn: [], sources: ['main.ts'], tasks: [] },
        { id: 'extra', root: 'suites/extra', contract: 'Extra', dependsOn: [], sources: ['a.ts'], tasks: [] },
      ],
    })).toThrow(/Overlapping oracle suite root/);

    expect(() => validateOraclePlan(spec, source, {
      architecture: 'Cyclic',
      skippedSources: [],
      units: [
        { id: 's1', root: 'suites/s1', contract: 'S1', dependsOn: ['s2'], sources: ['main.ts'], tasks: [] },
        { id: 's2', root: 'suites/s2', contract: 'S2', dependsOn: ['s1'], sources: ['a.ts'], tasks: [] },
      ],
    })).toThrow();

    expect(() => validateOraclePlan(spec, source, {
      architecture: 'Missing entry point',
      skippedSources: [],
      units: [
        { id: 'smoke', root: 'suites/smoke', contract: 'Smoke', dependsOn: [], sources: ['a.ts'], tasks: [] },
      ],
    })).toThrow(/Entry point main\.ts/);

    expect(() => validateOraclePlan(spec, source, {
      architecture: 'Collision',
      skippedSources: [],
      units: [
        { id: 'alpha', root: 'suites/alpha', contract: 'Alpha', dependsOn: [], sources: ['main.ts'], tasks: [] },
      ],
    }, undefined, { reservedIds: new Set(['alpha']) })).toThrow(/collides/);
  });

  it('validates JIT oracle suite tasks allowing overlapping source refs and enforcing disjoint concurrent target paths', () => {
    const spec = makeOracleSpec(['main.ts']);
    const unit: Unit = {
      id: 'e2e',
      root: 'suites/e2e',
      contract: 'E2E scenarios',
      dependsOn: [],
      sources: ['a.ts', 'b.ts'],
      tasks: [],
    };

    const validated = validateOracleUnitTasks(
      spec,
      source,
      unit,
      {
        tasks: [
          { id: 'e2e-happy', description: 'Happy path', sources: ['a.ts', 'b.ts'], paths: ['suites/e2e/happy.mjs'], dependsOn: [] },
          { id: 'e2e-errors', description: 'Error path', sources: ['a.ts'], paths: ['suites/e2e/errors.mjs'], dependsOn: [] },
        ],
      },
      new Set(['e2e']),
    );
    expect(validated.tasks).toHaveLength(2);
    expect(validated.remainingSources).toEqual(['a.ts', 'b.ts']);

    expect(() => validateOracleUnitTasks(
      spec,
      source,
      unit,
      {
        tasks: [
          { id: 'e2e-1', description: 'T1', sources: ['a.ts'], paths: ['suites/e2e/shared.mjs'], dependsOn: [] },
          { id: 'e2e-2', description: 'T2', sources: ['b.ts'], paths: ['suites/e2e/shared.mjs'], dependsOn: [] },
        ],
      },
      new Set(['e2e']),
    )).toThrow(/overlapping paths/);

    expect(() => validateOracleUnitTasks(
      spec,
      source,
      unit,
      {
        tasks: [
          { id: 'e2e-1', description: 'T1', sources: ['a.ts'], paths: ['suites/e2e/one.mjs'], dependsOn: [] },
        ],
      },
      new Set(['e2e']),
    )).toThrow(/does not cover source b\.ts/);
  });
});
