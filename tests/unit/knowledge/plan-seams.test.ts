import { expect, it } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { remainderRanges, seamId, symbolId, validate, type Evidence, type IndexedSymbol } from '../../../src/knowledge/plan.ts';
import { config, plan, source } from '../../shared/knowledge.ts';

function sym(file: string, name: string, startLine: number, endLine: number): IndexedSymbol {
  return { id: symbolId(file, { kind: 'function', name, signature: null, startLine }), name, kind: 'function', signature: null, startLine, endLine };
}

function evidence(a: number, b: number): Evidence {
  return {
    lines: new Map([['lib/a.ts', a], ['b.ts', b]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2), sym('lib/a.ts', 'f2', 3, 4), sym('lib/a.ts', 'f3', 5, Math.max(5, a))]],
      ['b.ts', [sym('b.ts', 'bar', 1, Math.max(1, b))]],
    ]),
    edges: [{ kind: 'call', from: 'lib/a.ts', to: 'b.ts', name: 'bar', line: 2 }],
  };
}

it('derives cross-unit dependencies, retains seam breaks and requires executable public contracts', () => {
  const spec = config();
  const input = plan();
  const unit = input.units[0];
  const task = unit.tasks.pop()!;
  task.paths = ['api/b.go'];
  input.units.push({ ...unit, id: 'api', root: 'api', publicBoundary: true, tasks: [task] });
  const facts = evidence(1, 1);
  expect(() => validate(spec, source, input, facts)).toThrow(/unitBoundaryCheck/);
  spec.target.commands.unitBoundaryCheck = 'verify-api';
  expect(validate(spec, source, input, facts).units.find(unit => unit.id === 'pkg')?.dependsOn).toEqual(['api']);
  const previousCompatibility = spec.policy.apiCompatibility;
  spec.policy.apiCompatibility = 'contract-defined';
  expect(validate(spec, source, input, facts).obligations.find(o => o.id === 'contract-api')?.description).toBe(unit.contract);
  input.units[1].publicBoundary = false;
  expect(() => validate(spec, source, input, facts)).toThrow(/publicBoundary/);
  input.units[1].publicBoundary = true;
  spec.policy.apiCompatibility = previousCompatibility;
  unit.dependsOn = ['api'];
  facts.edges.push({ kind: 'type', from: 'b.ts', to: 'lib/a.ts', name: 'Model', line: 1 });
  expect(() => validate(spec, source, input, facts)).toThrow(/inverted dependency/);
  const typeSeam = seamId(facts.edges.at(-1)!);
  input.seamBreaks = [{ from: 'api', to: 'pkg', obligation: 'missing', seams: [typeSeam] }];
  expect(() => validate(spec, source, input, facts)).toThrow(/seam obligation/);
  input.seamBreaks[0].obligation = 'compute';
  expect(() => validate(spec, source, input)).toThrow(/Seam breaks require SCIP evidence/);
  spec.requirements = [{ id: 'latency', description: 'p95 < 5 ms' }];
  facts.edges.push({ kind: 'call', from: 'b.ts', to: null, name: 'unknown', line: 1 });
  facts.edges.push({ kind: 'call', from: 'b.ts', to: 'ghost.ts', name: 'ghost', line: 2 });
  const frozen = validate(spec, source, input, facts);
  expect(frozen.units[1].tasks[0].obligations).toEqual(['compute', 'contract-api', 'latency', 'seams-api']);
  expect(frozen.units[0].tasks[0].obligations).toEqual(['latency', 'contract-pkg']);
  expect(frozen.seamBreaks).toEqual(input.seamBreaks);
});

it('breaks individual seams and derives dependencies for every remaining seam', () => {
  const spec = config();
  const input = plan();
  const unit = input.units[0];
  const task = unit.tasks.pop()!;
  task.paths = ['api/b.go'];
  input.units.push({ ...unit, id: 'api', root: 'api', tasks: [task] });
  const facts: Evidence = {
    lines: new Map([['lib/a.ts', 1], ['b.ts', 1]]),
    declarations: new Map([['lib/a.ts', [sym('lib/a.ts', 'a', 1, 1)]], ['b.ts', [sym('b.ts', 'bar', 1, 1)]]]),
    edges: [
      { kind: 'call', from: 'lib/a.ts', to: 'b.ts', name: 'bar', line: 1 },
      { kind: 'type', from: 'lib/a.ts', to: 'b.ts', name: 'Model', line: 1 },
    ],
  };
  const [callEdge, typeEdge] = facts.edges;
  const callSeam = seamId(callEdge);
  const typeSeam = seamId(typeEdge);
  input.obligations.push({ id: 'replace-seam', description: 'replaces the source seam' });
  unit.tasks[0].obligations.push('replace-seam');
  unit.dependsOn = ['api'];
  input.seamBreaks = [{ from: unit.id, to: 'api', obligation: 'replace-seam', seams: [callSeam] }];
  expect(validate(spec, source, input, facts).seamBreaks).toEqual(input.seamBreaks);
  unit.dependsOn = [];
  expect(validate(spec, source, input, facts).units[0].dependsOn).toEqual(['api']);
  input.seamBreaks[0].seams = [callSeam, typeSeam];
  expect(validate(spec, source, input, facts).units[0].dependsOn).toEqual([]);
  input.seamBreaks[0].seams = [callSeam, typeSeam, 'ffffffffffff', 'eeeeeeeeeeee'];
  const invalid = (() => {
    try {
      validate(spec, source, input, facts);
      return '';
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  })();
  expect(invalid).toContain('references unknown seam ffffffffffff');
  expect(invalid).toContain('references unknown seam eeeeeeeeeeee');
  input.seamBreaks[0].seams = [callSeam, callSeam];
  expect(() => validate(spec, source, input, facts)).toThrow(/Duplicate seam break/);
});

it('validates cross-unit hybrid symbol and remainder splits with symbol-level seam attribution', () => {
  const spec = config();
  const big = 'big.c';
  const helper = 'helper.c';
  const symA = sym(big, 'fn_a', 5, 20);
  const symB = sym(big, 'fn_b', 25, 40);
  const symH = sym(helper, 'util', 1, 10);
  expect(remainderRanges(50, [symA, symB])).toEqual([
    { start: 1, end: 4 }, { start: 21, end: 24 }, { start: 41, end: 50 },
  ]);
  const facts: Evidence = {
    lines: new Map([[big, 50], [helper, 10]]),
    declarations: new Map([[big, [symA, symB]], [helper, [symH]]]),
    edges: [
      { kind: 'call', from: big, to: helper, name: 'util', line: 10 },
      { kind: 'call', from: big, to: big, name: 'fn_a', line: 30 },
    ],
  };
  const splitSource = { ...source, files: [big, helper] };
  const makePlan = () => proposal.parse({
    architecture: 'modular split',
    obligations: [{ id: 'o1', description: 'preserve behavior' }],
    finalization: { tests: ['e2e_test.go'] },
    units: [
      {
        id: 'helper', root: 'helper', contract: 'helper api',
        tasks: [{ id: 't-helper', description: 'helper', sources: [helper], paths: ['helper/util.go'] }],
      },
      {
        id: 'foo-a', root: 'foo-a', contract: 'part a',
        symbolOwnership: { [big]: { symbols: [symA.id] } },
        tasks: [{ id: 't-a', description: 'port a', sources: [big], paths: ['foo-a/a.go'], obligations: ['o1'] }],
      },
      {
        id: 'foo-b', root: 'foo-b', contract: 'part b',
        symbolOwnership: { [big]: { symbols: [symB.id] } },
        tasks: [{ id: 't-b', description: 'port b', sources: [big], paths: ['foo-b/b.go'] }],
      },
      {
        id: 'foo', root: 'foo', contract: 'glue', dependsOn: ['foo-a', 'foo-b'],
        symbolOwnership: { [big]: { symbols: [], includeRemainder: true } },
        tasks: [{ id: 't-glue', description: 'port glue', sources: [big], paths: ['foo/glue.go'] }],
      },
    ],
  });
  const validated = validate(spec, splitSource, makePlan(), facts);
  expect(validated.units.find(u => u.id === 'foo-a')?.dependsOn).toEqual(['helper']);
  expect(validated.units.find(u => u.id === 'foo-b')?.dependsOn).toEqual(['foo-a']);
  expect(validated.units.find(u => u.id === 'foo')?.dependsOn).toEqual(['foo-a', 'foo-b']);

  const missingSym = makePlan();
  missingSym.units[1].symbolOwnership = { [big]: { symbols: [], includeRemainder: true } };
  missingSym.units[3].symbolOwnership = undefined;
  missingSym.units[3].tasks[0].sources = [helper];
  expect(() => validate(spec, splitSource, missingSym, facts)).toThrow(/Uncovered symbol/);

  const dupSym = makePlan();
  dupSym.units[2].symbolOwnership![big].symbols.push(symA.id);
  expect(() => validate(spec, splitSource, dupSym, facts)).toThrow(/Duplicate symbol owner/);

  const missingRem = makePlan();
  missingRem.units.pop();
  expect(() => validate(spec, splitSource, missingRem, facts)).toThrow(/Missing remainder owner/);

  const dupRem = makePlan();
  dupRem.units[1].symbolOwnership![big].includeRemainder = true;
  expect(() => validate(spec, splitSource, dupRem, facts)).toThrow(/Duplicate remainder owner/);

  const sharedRoot = makePlan();
  sharedRoot.units[2].root = 'foo-a';
  sharedRoot.units[2].tasks[0].paths = ['foo-a/b.go'];
  expect(() => validate(spec, splitSource, sharedRoot, facts)).toThrow(/Overlapping unit roots/);
});

it('validates symbolOwnership ranges, rejects mixed modes, dropped files, and unpartitioned multi-task splits', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 20;
  spec.pipeline.coalesceSmallTasks = false;
  const big = 'big.c';
  const helper = 'helper.c';
  const symA = sym(big, 'fn_a', 1, 10);
  const symB = sym(big, 'fn_b', 11, 20);
  const symH = sym(helper, 'util', 1, 5);
  const facts: Evidence = {
    lines: new Map([[big, 20], [helper, 5]]),
    declarations: new Map([[big, [symA, symB]], [helper, [symH]]]),
    edges: [
      { kind: 'call', from: big, to: helper, name: 'util', line: 5 },
      { kind: 'call', from: big, to: big, name: 'fn_a', line: 15 },
    ],
  };
  const splitSource = { ...source, files: [big, helper] };

  const rangedPlan = proposal.parse({
    architecture: 'range split',
    obligations: [{ id: 'o1', description: 'preserve behavior' }],
    finalization: { tests: ['e2e_test.go'] },
    units: [
      {
        id: 'helper', root: 'helper', contract: 'helper api',
        tasks: [{ id: 't-helper', description: 'helper', sources: [helper], paths: ['helper/util.go'] }],
      },
      {
        id: 'part-a', root: 'part-a', contract: 'part a',
        symbolOwnership: { [big]: { ranges: [{ path: big, start: 1, end: 10 }] } },
        tasks: [{ id: 't-a', description: 'a', sources: [big], paths: ['part-a/a.go'], obligations: ['o1'] }],
      },
      {
        id: 'part-b', root: 'part-b', contract: 'part b',
        symbolOwnership: { [big]: { ranges: [{ path: big, start: 11, end: 20 }] } },
        tasks: [{ id: 't-b', description: 'b', sources: [big], paths: ['part-b/b.go'] }],
      },
    ],
  });
  const validatedRanges = validate(spec, splitSource, rangedPlan, facts);
  expect(validatedRanges.units.find(u => u.id === 'part-a')?.dependsOn).toEqual(['helper']);
  expect(validatedRanges.units.find(u => u.id === 'part-b')?.dependsOn).toEqual(['part-a']);

  const droppedFile = structuredClone(rangedPlan);
  droppedFile.units[1].tasks[0].sources = [helper];
  droppedFile.units[2].tasks[0].sources = [helper];
  expect(() => validate(spec, splitSource, droppedFile, facts)).toThrow(/Uncovered symbol ownership/);

  const mixedAcrossUnits = structuredClone(rangedPlan);
  mixedAcrossUnits.units[1].symbolOwnership = { [big]: { symbols: [symA.id] } };
  expect(() => validate(spec, splitSource, mixedAcrossUnits, facts)).toThrow(/Mixed symbol and range ownership across units/);

  const mixedInUnit = structuredClone(rangedPlan);
  mixedInUnit.units[1].symbolOwnership = { [big]: { symbols: [symA.id], ranges: [{ path: big, start: 1, end: 10 }] } };
  expect(() => validate(spec, splitSource, mixedInUnit, facts)).toThrow(/Mixed symbol and range ownership in part-a/);

  const ambiguousMapping = structuredClone(rangedPlan);
  ambiguousMapping.fileMappings = { [big]: 'part-a/a.go' };
  expect(() => validate(spec, splitSource, ambiguousMapping, facts)).toThrow(/Ambiguous file and symbol ownership/);

  const multiTaskMissingRanges = structuredClone(rangedPlan);
  multiTaskMissingRanges.units[1].tasks = [
    { id: 't-a1', description: 'a1', sources: [big], paths: ['part-a/a1.go'], obligations: ['o1'], dependsOn: [] },
    { id: 't-a2', description: 'a2', sources: [big], paths: ['part-a/a2.go'], obligations: [], dependsOn: [] },
  ];
  expect(() => validate(spec, splitSource, multiTaskMissingRanges, facts)).toThrow(/Missing source range in t-a1/);

  const multiTaskOverlap = structuredClone(multiTaskMissingRanges);
  multiTaskOverlap.units[1].tasks[0].ranges = [{ path: big, start: 1, end: 6 }];
  multiTaskOverlap.units[1].tasks[1].ranges = [{ path: big, start: 6, end: 10 }];
  expect(() => validate(spec, splitSource, multiTaskOverlap, facts)).toThrow(/Overlapping source ranges in part-a/);

  const multiTaskPartitioned = structuredClone(multiTaskMissingRanges);
  multiTaskPartitioned.units[1].tasks[0].ranges = [{ path: big, start: 1, end: 5 }];
  multiTaskPartitioned.units[1].tasks[1].ranges = [{ path: big, start: 6, end: 10 }];
  expect(validate(spec, splitSource, multiTaskPartitioned, facts).units[1].tasks).toHaveLength(2);
});
