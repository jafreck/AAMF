import { expect, it } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { validatePlan } from '../../../src/knowledge/index.ts';
import { mergePlanPatch, remainderRanges, retiredSourceObligationId, seamId, symbolId, validate, type Evidence, type IndexedSymbol } from '../../../src/knowledge/plan.ts';
import { config, plan, source } from '../../shared/knowledge.ts';

it('rejects a planner charter because requirements carry the binding intent', () => {
  expect(proposal.safeParse({ ...plan(), charter: 'Preserve behavior' }).success).toBe(false);
});

it('rejects production or build paths disguised as finalization assignments before freezing a plan', () => {
  const input = plan();
  input.finalization.documentation = ['go.mod'];
  expect(() => validatePlan(config(), source, input)).toThrow(/documentation target/);
  input.finalization.documentation = ['README.md'];
  input.finalization.tests = ['server.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/test file/);
  input.finalization.tests = ['dist/server.test.js'];
  const spec = config();
  spec.target.language = 'javascript';
  expect(() => validatePlan(spec, source, input)).toThrow(/build outputs/);
});

it('validates source coverage and obligation assignments', () => {
  const input = plan();
  const task = input.units[0].tasks[1];
  task.sources = ['not-indexed.ts'];
  expect(() => validatePlan(config(), source, input)).toThrow(/unknown.*source/i);
  task.sources = ['lib/a.ts'];
  expect(() => validatePlan(config(), source, input)).toThrow(/duplicate source/i);
  task.sources = ['b.ts'];
  expect(() => validatePlan(config(), { ...source, files: [...source.files, 'more.ts'] }, input)).toThrow(/uncovered.*more.ts/i);
  task.obligations = [];
  expect(() => validatePlan(config(), source, input)).toThrow(/unassigned.*compute/i);
  task.obligations = ['missing'];
  expect(() => validatePlan(config(), source, input)).toThrow(/unknown obligation/i);
  input.obligations.push({ id: 'compute', description: 'ambiguous' });
  expect(() => validatePlan(config(), source, input)).toThrow(/duplicate obligation/i);
});

it('makes configured requirements runtime obligations instead of planner-authored text', () => {
  const spec = config();
  spec.requirements = [{ id: 'privacy', description: 'Keep data local.' }];
  const omitted = validatePlan(spec, source, plan());
  expect(omitted.obligations).toContainEqual({ id: 'privacy', description: 'Keep data local.' });
  expect(omitted.units.every(unit => unit.tasks.some(task => task.obligations.includes('privacy')))).toBe(true);

  const paraphrased = plan();
  paraphrased.obligations.push({ id: 'privacy', description: 'Do not send data off the host.' });
  const normalized = validatePlan(spec, source, paraphrased);
  expect(normalized.obligations.find(item => item.id === 'privacy')?.description).toBe('Keep data local.');

  const referenced = plan();
  referenced.units[0].tasks[0].obligations.push('privacy');
  expect(validatePlan(spec, source, referenced).obligations).toContainEqual({
    id: 'privacy', description: 'Keep data local.',
  });
});

it('rejects ambiguous IDs, cycles, and missing dependencies at both DAG levels', () => {
  const input = plan();
  const unit = input.units[0];
  const [a, b] = unit.tasks;
  a.id = unit.id;
  expect(() => validatePlan(config(), source, input)).toThrow(/duplicate/i);
  a.id = 'a';
  a.dependsOn = ['unknown'];
  expect(() => validatePlan(config(), source, input)).toThrow(/unknown/);
  a.dependsOn = ['b'];
  b.dependsOn = ['a'];
  expect(() => validatePlan(config(), source, input)).toThrow(/cycle/);
  unit.dependsOn = ['another'];
  expect(() => validatePlan(config(), source, input)).toThrow(/unknown.*another/);
  unit.dependsOn = [unit.id];
  expect(() => validatePlan(config(), source, input)).toThrow(/cycle/);
});

it('keeps unit roots disjoint and task dependency IDs local to the unit', () => {
  const input = plan();
  const unit = input.units[0];
  const task = unit.tasks.pop()!;
  const other = { ...unit, id: 'api', root: 'pkg/api', tasks: [task], dependsOn: [unit.id] };
  input.units.push(other);
  expect(() => validatePlan(config(), source, input)).toThrow(/overlapping unit/i);
  other.root = 'api';
  task.paths = ['api/b.go'];
  task.dependsOn = ['a'];
  expect(() => validatePlan(config(), source, input)).toThrow(/unknown/);
  task.dependsOn = [];
  expect(validatePlan(config(), source, input)).toEqual(input);
});

it('requires scoped writes and dependency-ordered conflicts in task DAGs', () => {
  const input = plan();
  const unit = input.units[0];
  const [a, b] = unit.tasks;
  b.paths = ['pkg-other/b.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/outside/);
  b.paths = ['pkg/a/b.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/conflict/i);
  a.dependsOn = ['b'];
  expect(validatePlan(config(), source, input)).toEqual(input);
  a.dependsOn = [];
  expect(() => validatePlan(config(), source, input)).toThrow(/conflict/i);
  b.paths = ['pkg/b.go'];
  unit.wiring = { 'outside/b.go': 'package pkg' };
  expect(() => validatePlan(config(), source, input)).toThrow(/wiring/i);
  unit.wiring = { '.aamf-wiring/stub.go': 'package pkg' };
  expect(validatePlan(config(), source, input)).toEqual(input);
});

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

it('validates explicit task range partitions and enforces gap/overlap coverage', () => {
  const spec = config();
  const input = plan();
  const [a, b] = input.units[0].tasks;
  b.dependsOn = ['a-left', 'a-right'];
  input.units[0].tasks = [
    { ...a, id: 'a-left', paths: ['pkg/a/left.go'], ranges: [{ path: 'lib/a.ts', start: 1, end: 2 }] },
    { ...a, id: 'a-right', paths: ['pkg/a/right.go'], ranges: [{ path: 'lib/a.ts', start: 3, end: 4 }] },
    b,
  ];
  const facts = evidence(4, 1);
  const frozen = validate(spec, source, input, facts);
  const [unit] = frozen.units;
  expect(unit.tasks.map(task => [task.id, task.paths, task.ranges, task.dependsOn])).toEqual([
    ['a-left', ['pkg/a/left.go'], [{ path: 'lib/a.ts', start: 1, end: 2 }], []],
    ['a-right', ['pkg/a/right.go'], [{ path: 'lib/a.ts', start: 3, end: 4 }], []],
    ['b', ['pkg/b.go'], [{ path: 'b.ts', start: 1, end: 1 }], ['a-left', 'a-right']],
  ]);
  expect(validate(spec, source, frozen, facts)).toEqual(frozen);
  b.dependsOn = [];
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 2, end: 4 }];
  expect(() => validate(spec, source, input, facts)).toThrow(/overlap/);
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 4, end: 4 }];
  expect(() => validate(spec, source, input, facts)).toThrow(/gap/i);
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 3, end: 4 }];
  input.units[0].tasks[1].paths = ['pkg/a/left.go'];
  expect(() => validate(spec, source, input, facts)).toThrow(/Conflicting task paths/);
});

it('splits at indexed declaration boundaries and leaves isolated small roots separate', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 3;
  const input = plan();
  const result = validate(spec, source, input, evidence(6, 1));
  expect(result.units[0].tasks.slice(0, 3).map(t => [t.estimatedLines, t.ranges, t.dependsOn])).toEqual([
    [2, [{ path: 'lib/a.ts', start: 1, end: 2 }], []],
    [2, [{ path: 'lib/a.ts', start: 3, end: 4 }], ['a.part-1']],
    [2, [{ path: 'lib/a.ts', start: 5, end: 6 }], ['a.part-2']],
  ]);
  const unmerged = validate(spec, source, input, evidence(1, 1));
  expect(unmerged.units[0].tasks).toHaveLength(2);
  expect(validate(spec, source, unmerged, evidence(1, 1))).toEqual(unmerged);
  spec.pipeline.coalesceSmallTasks = false;
  expect(validate(spec, source, input, evidence(1, 1)).units[0].tasks).toHaveLength(2);
  input.fileMappings = { 'lib/a.ts': 'pkg/b.go' };
  expect(() => validate(spec, source, input, evidence(1, 1))).toThrow(/outside task/);
});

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
  unit.evolves = ['api'];
  expect(validate(spec, source, input, facts).units[0].dependsOn).toEqual(['api']);
  unit.evolves = undefined;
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

it('reports independent validation failures in one message', () => {
  const input = plan();
  input.finalization.documentation = ['go.mod'];
  input.finalization.tests = ['server.go'];
  input.units[0].tasks[1].obligations = ['missing'];
  let message = '';
  try {
    validatePlan(config(), source, input);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toContain('Invalid documentation target: go.mod');
  expect(message).toContain('Expected a go test file outside build outputs: server.go');
  expect(message).toContain('Unknown obligation in b: missing');
  expect(message).toContain('Unassigned obligation: compute');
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
    finalization: { tests: ['e2e_test.go'], documentation: ['README.md'] },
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

it('merges localized plan patches without disturbing unrelated units', () => {
  const spec = config();
  const base = validate(spec, source, plan(), evidence(4, 1));
  const patched = mergePlanPatch(base, {
    units: [{
      ...base.units[0],
      contract: 'updated contract',
    }],
    obligations: [{ id: 'extra', description: 'extra invariant' }],
  });
  expect(patched.units[0].contract).toBe('updated contract');
  expect(patched.obligations.map(o => o.id)).toContain('extra');
  expect(() => mergePlanPatch(base, { units: base.units, removeUnits: ['missing'] })).toThrow(/unknown unit/i);

  const splitBase = proposal.parse({
    ...base,
    obligations: [...base.obligations, { id: 'contract-old', description: 'old contract' }],
    fileMappings: { 'a.c': 'old/a.go', 'b.c': 'b/b.go' },
    seamBreaks: [{ from: 'old', to: 'b', obligation: 'contract-old', seams: ['s1'] }],
    units: [
      { ...base.units[0], id: 'old', root: 'old', tasks: [{ ...base.units[0].tasks[0], id: 't-old', sources: ['a.c'], paths: ['old/a.go'], obligations: ['contract-old'] }] },
      { ...base.units[0], id: 'b', root: 'b', tasks: [{ ...base.units[0].tasks[0], id: 't-b', sources: ['b.c'], paths: ['b/b.go'], obligations: ['compute'] }] },
    ],
  });
  const splitPatched = mergePlanPatch(splitBase, {
    removeUnits: ['old'],
    units: [
      { ...splitBase.units[0], id: 'new-1', root: 'new-1', tasks: [{ ...splitBase.units[0].tasks[0], id: 't-new-1', sources: ['a.c'], paths: ['new-1/a.go'], obligations: ['compute'] }] },
    ],
  });
  expect(splitPatched.seamBreaks).toBeUndefined();
  expect(splitPatched.obligations.map(o => o.id)).not.toContain('contract-old');
  expect(splitPatched.fileMappings).toEqual({ 'b.c': 'b/b.go' });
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
    finalization: { tests: ['e2e_test.go'], documentation: ['README.md'] },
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

it('validates retiredSources, tracks obligations for referenced and unreferenced files, and supports patching', () => {
  const spec = config();
  const unsafe = 'unsafe.java';
  const reflect = 'reflect.java';
  const extendedSource = { ...source, files: [...source.files, unsafe, reflect] };
  const facts: Evidence = {
    lines: new Map([['lib/a.ts', 2], ['b.ts', 2], [unsafe, 5], [reflect, 5]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2)]],
      ['b.ts', [sym('b.ts', 'bar', 1, 2)]],
      [unsafe, [sym(unsafe, 'allocate', 1, 5)]],
      [reflect, [sym(reflect, 'findClass', 1, 5)]],
    ]),
    edges: [
      { kind: 'call', from: 'lib/a.ts', to: unsafe, name: 'allocate', line: 1 },
      { kind: 'call', from: unsafe, to: null, name: 'sun.misc.Unsafe', line: 3 },
      { kind: 'call', from: reflect, to: 'b.ts', name: 'bar', line: 2 },
    ],
  };

  expect(proposal.safeParse({ ...plan(), retiredSources: [{ path: unsafe, reason: '   ' }] }).success).toBe(false);

  const makeRetiredPlan = () => ({
    ...plan(),
    retiredSources: [
      { path: unsafe, reason: 'JVM Unsafe helper; target uses safe native memory.' },
      { path: reflect, reason: 'Java reflection helper not used in target runtime.' },
    ],
  });
  const validated = validate(spec, extendedSource, makeRetiredPlan(), facts);
  const unsafeId = retiredSourceObligationId(unsafe);
  const reflectId = retiredSourceObligationId(reflect);
  expect(validated.retiredSources).toHaveLength(2);
  expect(validated.obligations.find(o => o.id === unsafeId)?.description).toContain(unsafe);
  expect(validated.obligations.find(o => o.id === reflectId)?.description).toContain(reflect);
  expect(validated.units[0].tasks.find(task => task.id === 'a')?.obligations).toContain(unsafeId);
  expect(validated.units[0].tasks.find(task => task.id === 'b')?.obligations).not.toContain(unsafeId);
  expect(validated.units[0].tasks.some(task => task.obligations.includes(reflectId))).toBe(false);
  expect(validated.units[0].tasks.some(task => task.obligations.includes('seams-pkg'))).toBe(false);
  expect(validate(spec, extendedSource, validated, facts)).toEqual(validated);

  const withoutEvidence = validate(spec, extendedSource, makeRetiredPlan());
  expect(withoutEvidence.obligations.find(o => o.id === unsafeId)?.description).toContain(unsafe);
  expect(withoutEvidence.obligations.find(o => o.id === reflectId)?.description).toContain(reflect);
  expect(withoutEvidence.units[0].tasks.some(task => task.obligations.includes(unsafeId))).toBe(false);

  const retiredSeamId = seamId(facts.edges[0]);
  const withRetiredSeamBreak = makeRetiredPlan();
  withRetiredSeamBreak.units.push({
    id: 'other', root: 'other', contract: 'other api', dependsOn: [], wiring: {},
    tasks: [{ id: 'other-t', description: 'other', sources: ['b.ts'], paths: ['other/b.go'], dependsOn: [], obligations: [] }],
  });
  withRetiredSeamBreak.units[0].tasks.pop();
  withRetiredSeamBreak.units[0].tasks[0].obligations = ['compute'];
  withRetiredSeamBreak.seamBreaks = [{ from: 'pkg', to: 'other', obligation: 'compute', seams: [retiredSeamId] }];
  expect(() => validate(spec, extendedSource, withRetiredSeamBreak, facts)).toThrow(`references retired seam ${retiredSeamId}`);

  const multiUnitPlan = makeRetiredPlan();
  const taskB = multiUnitPlan.units[0].tasks.pop()!;
  taskB.paths = ['api/b.go'];
  multiUnitPlan.units.push({
    id: 'api', root: 'api', contract: 'api contract', dependsOn: [], wiring: {},
    tasks: [taskB],
  });
  const multiFacts: Evidence = {
    ...facts,
    edges: [...facts.edges, { kind: 'call', from: 'b.ts', to: unsafe, name: 'allocate', line: 1 }],
  };
  const multiValidated = validate(spec, extendedSource, multiUnitPlan, multiFacts);
  expect(multiValidated.units.find(u => u.id === 'pkg')?.tasks[0].obligations).toContain(unsafeId);
  expect(multiValidated.units.find(u => u.id === 'api')?.tasks[0].obligations).toContain(unsafeId);

  const stillUncovered = makeRetiredPlan();
  stillUncovered.retiredSources.pop();
  expect(() => validate(spec, extendedSource, stillUncovered, facts)).toThrow(`Uncovered source files: ${reflect}`);

  const duplicate = makeRetiredPlan();
  duplicate.retiredSources.push({ path: unsafe, reason: 'duplicate' });
  expect(() => validate(spec, extendedSource, duplicate, facts)).toThrow(`Duplicate retired source: ${unsafe}`);

  const unknown = makeRetiredPlan();
  unknown.retiredSources.push({ path: 'missing.java', reason: 'not in source' });
  expect(() => validate(spec, extendedSource, unknown, facts)).toThrow('Unknown retired source: missing.java');

  const entrySpec = config();
  entrySpec.source.entryPoints = [unsafe];
  expect(() => validate(entrySpec, extendedSource, makeRetiredPlan(), facts)).toThrow(`Entry point cannot be retired: ${unsafe}`);

  const withMapping = makeRetiredPlan();
  withMapping.fileMappings = { [unsafe]: 'pkg/unsafe.go' };
  expect(() => validate(spec, extendedSource, withMapping, facts)).toThrow(`Retired source cannot have a file mapping: ${unsafe}`);

  const withSymbolOwnership = makeRetiredPlan();
  withSymbolOwnership.units[0].symbolOwnership = { [unsafe]: { symbols: [], includeRemainder: true } };
  expect(() => validate(spec, extendedSource, withSymbolOwnership, facts)).toThrow(`Retired source cannot have symbol ownership: ${unsafe}`);

  const assignedToTask = makeRetiredPlan();
  assignedToTask.units[0].tasks[0].sources.push(unsafe);
  expect(() => validate(spec, extendedSource, assignedToTask, facts)).toThrow(`Retired source cannot be assigned to a: ${unsafe}`);

  const conflictingObligation = makeRetiredPlan();
  conflictingObligation.obligations.push({ id: unsafeId, description: 'wrong description' });
  expect(() => validate(spec, extendedSource, conflictingObligation, facts)).toThrow(`Conflicting review obligation: ${unsafeId}`);

  const updatedReason = mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [{ path: unsafe, reason: 'Updated rationale for retiring Unsafe.' }],
  });
  const revalidated = validate(spec, extendedSource, updatedReason, facts);
  expect(revalidated.obligations.find(o => o.id === unsafeId)?.description).toContain('Updated rationale for retiring Unsafe.');

  expect(() => mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [
      { path: unsafe, reason: 'one' },
      { path: unsafe, reason: 'two' },
    ],
  })).toThrow(`Duplicate retired source: ${unsafe}`);

  const unitWithoutB = structuredClone(revalidated.units[0]);
  unitWithoutB.tasks = unitWithoutB.tasks.filter(task => task.id !== 'b');
  unitWithoutB.tasks[0].obligations = [...new Set([...unitWithoutB.tasks[0].obligations, 'compute'])];
  const retireMappedInPlace = mergePlanPatch(revalidated, {
    units: [unitWithoutB],
    retiredSources: [{ path: 'b.ts', reason: 'Replaced by target runtime.' }],
  });
  expect(retireMappedInPlace.fileMappings?.['b.ts']).toBeUndefined();
  expect(() => validate(spec, extendedSource, retireMappedInPlace, facts)).not.toThrow();

  const retireMappedConflict = mergePlanPatch(revalidated, {
    units: [unitWithoutB],
    retiredSources: [{ path: 'b.ts', reason: 'Replaced by target runtime.' }],
    fileMappings: { 'b.ts': 'pkg/b.go' },
  });
  expect(() => validate(spec, extendedSource, retireMappedConflict, facts)).toThrow('Retired source cannot have a file mapping: b.ts');

  const removeUnitPreservesRetired = mergePlanPatch(multiValidated, {
    removeUnits: ['api'],
    units: [multiValidated.units[0]],
  });
  expect(removeUnitPreservesRetired.obligations.some(o => o.id === reflectId)).toBe(true);

  const unretiredUnit = structuredClone(revalidated.units[0]);
  unretiredUnit.tasks[0].sources.push(reflect);
  unretiredUnit.tasks[0].ranges?.push({ path: reflect, start: 1, end: 5 });
  const unretired = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    removeRetiredSources: [{ path: reflect }],
  });
  expect(unretired.retiredSources?.map(item => item.path)).toEqual([unsafe]);
  expect(unretired.obligations.some(o => o.id === reflectId)).toBe(false);
  expect(() => validate(spec, extendedSource, unretired, facts)).not.toThrow();

  const conflictingPatch = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    retiredSources: [{ path: reflect, reason: 'still retired' }],
  });
  expect(() => validate(spec, extendedSource, conflictingPatch, facts)).toThrow(`Retired source cannot be assigned to`);
});

it('validates symbol-level retiredSources with and without symbolOwnership, seams, and patching', () => {
  const spec = config();
  const mixed = 'mixed.java';
  const entry = 'Main.java';
  const helperA = { id: symbolId(mixed, { kind: 'method', name: 'keepA', signature: null, startLine: 1 }), name: 'keepA', kind: 'method', signature: null, startLine: 1, endLine: 5 };
  const jvmOnly = { id: symbolId(mixed, { kind: 'method', name: 'jmxHook', signature: null, startLine: 6 }), name: 'jmxHook', kind: 'method', signature: null, startLine: 6, endLine: 10 };
  const jvmOnly2 = { id: symbolId(mixed, { kind: 'method', name: 'gcHook', signature: null, startLine: 11 }), name: 'gcHook', kind: 'method', signature: null, startLine: 11, endLine: 14 };
  const helperB = { id: symbolId(mixed, { kind: 'method', name: 'keepB', signature: null, startLine: 15 }), name: 'keepB', kind: 'method', signature: null, startLine: 15, endLine: 20 };
  const mainSym = { id: symbolId(entry, { kind: 'method', name: 'main', signature: null, startLine: 1 }), name: 'main', kind: 'method', signature: null, startLine: 1, endLine: 5 };
  const mainHook = { id: symbolId(entry, { kind: 'method', name: 'jvmShutdown', signature: null, startLine: 6 }), name: 'jvmShutdown', kind: 'method', signature: null, startLine: 6, endLine: 10 };
  const mixedSource = { ...source, files: [mixed, entry, 'b.ts'] };
  const facts: Evidence = {
    lines: new Map([[mixed, 20], [entry, 10], ['b.ts', 5]]),
    declarations: new Map([
      [mixed, [helperA, jvmOnly, jvmOnly2, helperB]],
      [entry, [mainSym, mainHook]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [
      { kind: 'call', from: mixed, to: 'b.ts', name: 'fb', line: 7 },
      { kind: 'call', from: 'b.ts', to: mixed, name: 'jmxHook', line: 2 },
    ],
  };

  expect(proposal.safeParse({
    ...plan(),
    retiredSources: [{ path: mixed, symbolId: '   ', reason: 'blank' }],
  }).success).toBe(false);

  const splitPlan = () => proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [
      { path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook not applicable to target.' },
      { path: mixed, symbolId: jvmOnly2.id, reason: 'JVM GC hook not applicable to target.' },
      { path: entry, symbolId: mainHook.id, reason: 'JVM shutdown hook not used in target.' },
    ],
    units: [
      {
        id: 'u1', root: 'u1', contract: 'u1 api', dependsOn: [], wiring: {},
        symbolOwnership: { [mixed]: { symbols: [helperA.id] } },
        tasks: [{ id: 't1', description: 'keepA', sources: [mixed], paths: ['u1/a.go'], dependsOn: [], obligations: ['compute'] }],
      },
      {
        id: 'u2', root: 'u2', contract: 'u2 api', dependsOn: [], wiring: {},
        symbolOwnership: { [mixed]: { symbols: [helperB.id] } },
        tasks: [{ id: 't2', description: 'keepB', sources: [mixed], paths: ['u2/b.go'], dependsOn: [], obligations: [] }],
      },
      {
        id: 'app', root: 'app', contract: 'app api', dependsOn: [], wiring: {},
        tasks: [
          { id: 't-entry', description: 'entry', sources: [entry], paths: ['app/main.go'], dependsOn: [], obligations: [] },
          { id: 't-b', description: 'b', sources: ['b.ts'], paths: ['app/b.go'], dependsOn: [], obligations: [] },
        ],
      },
    ],
  });

  const entrySpec = config();
  entrySpec.source.entryPoints = [entry];
  entrySpec.pipeline.maxLinesPerTask = 30;
  const specLarge = config();
  specLarge.pipeline.maxLinesPerTask = 30;
  const validated = validate(entrySpec, mixedSource, splitPlan(), facts);
  const jmxId = retiredSourceObligationId(mixed, jvmOnly.id);
  const gcId = retiredSourceObligationId(mixed, jvmOnly2.id);
  const hookId = retiredSourceObligationId(entry, mainHook.id);
  expect(validated.obligations.find(o => o.id === jmxId)?.description).toContain(jvmOnly.id);
  expect(validated.obligations.find(o => o.id === gcId)?.description).toContain(jvmOnly2.id);
  expect(validated.obligations.find(o => o.id === hookId)?.description).toContain(mainHook.id);
  expect(validated.units.find(u => u.id === 'u1')?.tasks.find(t => t.id === 't1')?.obligations).toEqual(expect.arrayContaining([jmxId, gcId]));
  expect(validated.units.find(u => u.id === 'u2')?.tasks.find(t => t.id === 't2')?.obligations).toEqual(expect.arrayContaining([jmxId, gcId]));
  expect(validated.units.find(u => u.id === 'app')?.tasks.find(t => t.id === 't-b')?.obligations).toContain(jmxId);
  expect(validated.units.find(u => u.id === 'app')?.tasks.find(t => t.id === 't-entry')?.obligations).toContain(hookId);
  expect(validated.units.find(u => u.id === 'u1')?.dependsOn).toEqual([]);
  expect(validated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(validated.units.find(u => u.id === 'u1')?.tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 1, end: 5 }]);
  expect(validated.units.find(u => u.id === 'u2')?.tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 15, end: 20 }]);
  expect(validated.units.find(u => u.id === 'app')?.tasks.filter(t => t.id.startsWith('t-entry')).flatMap(t => t.ranges ?? [])).toEqual([{ path: entry, start: 1, end: 5 }]);
  expect(validated.fileMappings?.[entry]).toBe('app/main.go');
  expect(validate(entrySpec, mixedSource, validated, facts)).toEqual(validated);

  const singleUnitNoOwnership = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [], wiring: {},
      tasks: [
        { id: 't1', description: 'mixed', sources: [mixed], paths: ['pkg/mixed.go'], dependsOn: [], obligations: ['compute'] },
        { id: 't2', description: 'rest', sources: [entry, 'b.ts'], paths: ['pkg/rest.go'], dependsOn: [], obligations: [] },
      ],
    }],
  });
  const singleValidated = validate(specLarge, mixedSource, singleUnitNoOwnership, facts);
  expect(singleValidated.fileMappings?.[mixed]).toBe('pkg/mixed.go');
  expect(singleValidated.units[0].tasks.filter(t => t.id.startsWith('t1')).flatMap(t => t.ranges ?? [])).toEqual([
    { path: mixed, start: 1, end: 5 },
    { path: mixed, start: 11, end: 20 },
  ]);
  expect(singleValidated.units[0].tasks.find(t => t.id === 't1')?.obligations).toContain(jmxId);
  expect(validate(specLarge, mixedSource, singleValidated, facts)).toEqual(singleValidated);

  const splitSmall = validate(spec, mixedSource, singleUnitNoOwnership, facts);
  const splitRanges = splitSmall.units[0].tasks.filter(t => t.id.startsWith('t1')).flatMap(t => t.ranges ?? []);
  expect(splitRanges.every(r => r.end < jvmOnly.startLine || r.start > jvmOnly.endLine)).toBe(true);

  const overlappingTaskRange = structuredClone(singleUnitNoOwnership);
  overlappingTaskRange.units[0].tasks[0].ranges = [{ path: mixed, start: 1, end: 20 }];
  expect(() => validate(specLarge, mixedSource, overlappingTaskRange, facts))
    .toThrow(`Retired symbol cannot be assigned to t1: ${mixed}:${jvmOnly.id}`);

  const multiTaskSlice = structuredClone(singleUnitNoOwnership);
  multiTaskSlice.units[0].tasks[0].ranges = [{ path: mixed, start: 1, end: 5 }];
  multiTaskSlice.units[0].tasks.push({
    id: 't3', description: 'tail', sources: [mixed], paths: ['pkg/mixed_tail.go'],
    ranges: [{ path: mixed, start: 11, end: 20 }], dependsOn: [], obligations: [],
  });
  expect(() => validate(specLarge, mixedSource, multiTaskSlice, facts)).not.toThrow();

  const sharedLineA = { id: symbolId(mixed, { kind: 'const', name: 'sharedA', signature: null, startLine: 5 }), name: 'sharedA', kind: 'const', signature: null, startLine: 5, endLine: 5 };
  const sharedLineB = { id: symbolId(mixed, { kind: 'const', name: 'sharedB', signature: null, startLine: 5 }), name: 'sharedB', kind: 'const', signature: null, startLine: 5, endLine: 5 };
  const sharedFacts: Evidence = {
    lines: new Map([[mixed, 5]]),
    declarations: new Map([[mixed, [sharedLineA, sharedLineB]]]),
    edges: [],
  };
  const sharedPlan = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: sharedLineB.id, reason: 'JVM-only constant.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [], wiring: {},
      tasks: [{ id: 't1', description: 'shared', sources: [mixed], paths: ['pkg/mixed.go'], dependsOn: [], obligations: ['compute'] }],
    }],
  });
  const sharedValidated = validate(specLarge, { ...source, files: [mixed] }, sharedPlan, sharedFacts);
  expect(sharedValidated.units[0].tasks.flatMap(t => t.ranges ?? [])).toEqual([{ path: mixed, start: 1, end: 5 }]);

  const allRetired = structuredClone(sharedPlan);
  allRetired.retiredSources = [
    { path: mixed, symbolId: sharedLineA.id, reason: 'Retired.' },
    { path: mixed, symbolId: sharedLineB.id, reason: 'Retired.' },
  ];
  expect(() => validate(spec, { ...source, files: [mixed] }, allRetired, sharedFacts))
    .toThrow(`All symbols in ${mixed} are retired; retire the whole file instead`);

  const allRetiredSplit = structuredClone(allRetired);
  allRetiredSplit.units[0].symbolOwnership = { [mixed]: { symbols: [], includeRemainder: true } };
  expect(() => validate(spec, { ...source, files: [mixed] }, allRetiredSplit, sharedFacts))
    .toThrow(`All symbols in ${mixed} are retired; retire the whole file instead`);

  const coLocatedTask = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'JVM JMX hook.' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'pkg api', dependsOn: [], wiring: {},
      tasks: [{ id: 't1', description: 'both', sources: [mixed, 'b.ts'], paths: ['pkg/mixed.go', 'pkg/b.go'], dependsOn: [], obligations: ['compute'] }],
    }],
  });
  const coLocatedValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, coLocatedTask, facts);
  expect(coLocatedValidated.units[0].tasks[0].sources).toEqual([mixed, 'b.ts']);
  expect(coLocatedValidated.units[0].tasks[0].ranges).toEqual([
    { path: mixed, start: 1, end: 5 },
    { path: mixed, start: 11, end: 20 },
    { path: 'b.ts', start: 1, end: 5 },
  ]);
  expect(validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, coLocatedValidated, facts)).toEqual(coLocatedValidated);

  const missingMixedRange = structuredClone(coLocatedTask);
  missingMixedRange.units[0].tasks[0].ranges = [{ path: 'b.ts', start: 1, end: 5 }];
  expect(() => validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, missingMixedRange, facts))
    .toThrow(`Missing source range for ${mixed}`);

  const overloadA = { id: symbolId(mixed, { kind: 'method', name: 'hook', signature: '()', startLine: 6 }), name: 'hook', kind: 'method', signature: '()', startLine: 6, endLine: 8 };
  const overloadB = { id: symbolId(mixed, { kind: 'method', name: 'hook', signature: '(int)', startLine: 9 }), name: 'hook', kind: 'method', signature: '(int)', startLine: 9, endLine: 11 };
  const overloadFacts: Evidence = {
    lines: new Map([[mixed, 15], ['b.ts', 5]]),
    declarations: new Map([
      [mixed, [helperA, overloadA, overloadB]],
      ['b.ts', [{ id: symbolId('b.ts', { kind: 'function', name: 'fb', signature: null, startLine: 1 }), name: 'fb', kind: 'function', signature: null, startLine: 1, endLine: 5 }]],
    ]),
    edges: [
      { kind: 'call', from: mixed, to: null, name: 'unresolvableFromRetired', line: 7 },
      { kind: 'call', from: 'b.ts', to: mixed, name: 'hook', line: 2 },
    ],
  };
  const overloadPlan = proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    retiredSources: [
      { path: mixed, symbolId: overloadA.id, reason: 'Retired overload 1.' },
      { path: mixed, symbolId: overloadB.id, reason: 'Retired overload 2.' },
    ],
    units: [
      {
        id: 'u1', root: 'u1', contract: 'u1 api', dependsOn: [], wiring: {},
        symbolOwnership: { [mixed]: { symbols: [helperA.id], includeRemainder: true } },
        tasks: [{ id: 't1', description: 'keepA', sources: [mixed], paths: ['u1/a.go'], dependsOn: [], obligations: ['compute'] }],
      },
      {
        id: 'app', root: 'app', contract: 'app api', dependsOn: [], wiring: {},
        tasks: [{ id: 't-b', description: 'b', sources: ['b.ts'], paths: ['app/b.go'], dependsOn: [], obligations: [] }],
      },
    ],
  });
  const overloadValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, overloadPlan, overloadFacts);
  expect(overloadValidated.units.find(u => u.id === 'u1')?.tasks[0].obligations.includes('seams-u1')).toBe(false);
  expect(overloadValidated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(overloadValidated.units.find(u => u.id === 'app')?.tasks[0].obligations).toEqual(expect.arrayContaining([
    retiredSourceObligationId(mixed, overloadA.id),
    retiredSourceObligationId(mixed, overloadB.id),
  ]));

  const mixedOverloadPlan = structuredClone(overloadPlan);
  mixedOverloadPlan.retiredSources = [{ path: mixed, symbolId: overloadA.id, reason: 'Only one overload retired.' }];
  mixedOverloadPlan.units[0].symbolOwnership![mixed].symbols.push(overloadB.id);
  const mixedOverloadValidated = validate(specLarge, { ...source, files: [mixed, 'b.ts'] }, mixedOverloadPlan, overloadFacts);
  expect(mixedOverloadValidated.units.find(u => u.id === 'app')?.dependsOn).toEqual([]);
  expect(mixedOverloadValidated.units.find(u => u.id === 'app')?.tasks[0].obligations).toContain('seams-app');

  const retiredCallSeam = seamId(facts.edges[1]);
  const withRetiredSeamBreak = splitPlan();
  withRetiredSeamBreak.seamBreaks = [{ from: 'app', to: 'u1', obligation: 'compute', seams: [retiredCallSeam] }];
  withRetiredSeamBreak.units[2].tasks[1].obligations = ['compute'];
  withRetiredSeamBreak.units[0].tasks[0].obligations = [];
  expect(() => validate(entrySpec, mixedSource, withRetiredSeamBreak, facts))
    .toThrow(`references retired seam ${retiredCallSeam}`);

  const withoutIndex = splitPlan();
  expect(() => validate(entrySpec, mixedSource, withoutIndex))
    .toThrow(`Retired symbol requires SCIP index for ${mixed}`);

  const unknownSym = splitPlan();
  unknownSym.retiredSources!.push({ path: mixed, symbolId: 'does-not-exist', reason: 'missing' });
  expect(() => validate(entrySpec, mixedSource, unknownSym, facts))
    .toThrow(`Unknown retired symbol does-not-exist in ${mixed}`);

  const dupSym = splitPlan();
  dupSym.retiredSources!.push({ path: mixed, symbolId: jvmOnly.id, reason: 'dup' });
  expect(() => validate(entrySpec, mixedSource, dupSym, facts))
    .toThrow(`Duplicate retired source: ${mixed}:${jvmOnly.id}`);

  const wholeAndSym = splitPlan();
  wholeAndSym.retiredSources!.push({ path: mixed, reason: 'retire whole file too' });
  expect(() => validate(entrySpec, mixedSource, wholeAndSym, facts))
    .toThrow(`Retired source cannot also retire individual symbols: ${mixed}`);

  const ownedRetired = splitPlan();
  ownedRetired.units[0].symbolOwnership![mixed].symbols.push(jvmOnly.id);
  expect(() => validate(entrySpec, mixedSource, ownedRetired, facts))
    .toThrow(`Retired symbol cannot be owned by u1: ${mixed}:${jvmOnly.id}`);

  const rangeMode = splitPlan();
  rangeMode.units[0].symbolOwnership = { [mixed]: { symbols: [], ranges: [{ path: mixed, start: 1, end: 5 }] } };
  rangeMode.units[1].symbolOwnership = { [mixed]: { symbols: [], ranges: [{ path: mixed, start: 15, end: 20 }] } };
  expect(() => validate(entrySpec, mixedSource, rangeMode, facts))
    .toThrow(`Retired symbols cannot be combined with range ownership in u1 for ${mixed}`);

  const updatedOneReason = mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'Updated JMX rationale.' }],
  });
  const revalidated = validate(entrySpec, mixedSource, updatedOneReason, facts);
  expect(revalidated.obligations.find(o => o.id === jmxId)?.description).toContain('Updated JMX rationale.');
  expect(revalidated.obligations.find(o => o.id === gcId)?.description).toContain('JVM GC hook not applicable to target.');
  expect(revalidated.fileMappings?.[entry]).toBe('app/main.go');

  expect(() => mergePlanPatch(validated, {
    units: validated.units,
    retiredSources: [
      { path: mixed, symbolId: jvmOnly.id, reason: 'one' },
      { path: mixed, symbolId: jvmOnly.id, reason: 'two' },
    ],
  })).toThrow(`Duplicate retired source: ${mixed}:${jvmOnly.id}`);

  const unretiredUnit = structuredClone(revalidated.units[0]);
  unretiredUnit.symbolOwnership![mixed].symbols.push(jvmOnly.id);
  unretiredUnit.tasks[0].ranges = [{ path: mixed, start: 1, end: 10 }];
  const unretired = mergePlanPatch(revalidated, {
    units: [unretiredUnit],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  });
  expect(unretired.retiredSources?.some(item => item.path === mixed && item.symbolId === jvmOnly.id)).toBe(false);
  expect(unretired.retiredSources?.some(item => item.path === mixed && item.symbolId === jvmOnly2.id)).toBe(true);
  expect(unretired.obligations.some(o => o.id === jmxId)).toBe(false);
  const unretiredFacts: Evidence = { ...facts, edges: [facts.edges[1]] };
  const unretiredValidated = validate(entrySpec, mixedSource, unretired, unretiredFacts);
  expect(unretiredValidated.units.find(u => u.id === 'app')?.dependsOn).toContain('u1');

  const keptOnSourceOnly = mergePlanPatch(singleValidated, { units: singleValidated.units });
  expect(keptOnSourceOnly.retiredSources).toEqual(singleValidated.retiredSources);
  expect(keptOnSourceOnly.fileMappings?.[mixed]).toBe('pkg/mixed.go');

  const removedSymUnit = structuredClone(singleValidated.units[0]);
  removedSymUnit.tasks[0].ranges = [{ path: mixed, start: 1, end: 20 }];
  const unretiredExplicit = mergePlanPatch(singleValidated, {
    units: [removedSymUnit],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  });
  expect(unretiredExplicit.retiredSources).toBeUndefined();
  expect(unretiredExplicit.obligations.some(o => o.id === jmxId)).toBe(false);
  expect(() => validate(specLarge, mixedSource, unretiredExplicit, facts)).not.toThrow();

  expect(() => mergePlanPatch(singleValidated, {
    units: singleValidated.units,
    removeRetiredSources: [{ path: mixed, symbolId: 'missing' }],
  })).toThrow(`Cannot remove unknown retired source: ${mixed}:missing`);

  expect(() => mergePlanPatch(singleValidated, {
    units: singleValidated.units,
    retiredSources: [{ path: mixed, symbolId: jvmOnly.id, reason: 'keep' }],
    removeRetiredSources: [{ path: mixed, symbolId: jvmOnly.id }],
  })).toThrow(`Conflicting retired source removal: ${mixed}:${jvmOnly.id}`);

  const unitWithoutMixed = structuredClone(singleValidated.units[0]);
  unitWithoutMixed.tasks = unitWithoutMixed.tasks.filter(t => t.id !== 't1');
  unitWithoutMixed.tasks[0].obligations = [...new Set([...unitWithoutMixed.tasks[0].obligations, 'compute'])];
  const escalatedToWholeFile = mergePlanPatch(singleValidated, {
    units: [unitWithoutMixed],
    retiredSources: [{ path: mixed, reason: 'Retire entire file now.' }],
  });
  expect(escalatedToWholeFile.retiredSources).toEqual([{ path: mixed, reason: 'Retire entire file now.' }]);
  expect(escalatedToWholeFile.fileMappings?.[mixed]).toBeUndefined();
  expect(escalatedToWholeFile.obligations.some(o => o.id === jmxId)).toBe(false);
  expect(() => validate(specLarge, mixedSource, escalatedToWholeFile, facts)).not.toThrow();

  const conflictingPatchWholeAndSym = mergePlanPatch(singleValidated, {
    units: [unitWithoutMixed],
    retiredSources: [
      { path: mixed, reason: 'whole' },
      { path: mixed, symbolId: jvmOnly.id, reason: 'sym' },
    ],
  });
  expect(() => validate(specLarge, mixedSource, conflictingPatchWholeAndSym, facts))
    .toThrow(`Retired source cannot also retire individual symbols: ${mixed}`);
});

function serialPlan(
  tasks: Record<string, unknown>[],
  obligations: { id: string; description: string }[] = [{ id: 'compute', description: 'computes a result' }],
  extra: Record<string, unknown> = {},
) {
  return proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations,
    units: [{ id: 'pkg', root: 'pkg', contract: 'library API', tasks }],
    ...extra,
  });
}

function evidenceFor(
  lines: Record<string, number>,
  declarations: Record<string, number[]> = Object.fromEntries(Object.keys(lines).map(file => [file, [1]])),
): Evidence {
  return {
    lines: new Map(Object.entries(lines)),
    declarations: new Map(Object.entries(declarations).map(([file, starts]) => [
      file,
      starts.map((start, index) => {
        const end = index + 1 < starts.length ? starts[index + 1] - 1 : Math.max(start, lines[file]);
        return sym(file, `fn${index + 1}`, start, end);
      }),
    ])),
    edges: [],
  };
}

it('coalesces linear serial chains in topological order and deduplicates paths and sources', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const multiSource = { ...source, files: ['lib/a.ts', 'lib/b.ts', 'lib/c.ts'] };
  const input = serialPlan([
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/lib.go', 'pkg/c.go'], dependsOn: ['b'], description: 'step c', obligations: ['obs-c'] },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/lib.go', 'pkg/b.go'], dependsOn: ['a'], description: 'step b' },
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/lib.go', 'pkg/a.go'], description: 'step a', obligations: ['obs-a'] },
  ], [
    { id: 'obs-a', description: 'obligation a' },
    { id: 'obs-c', description: 'obligation c' },
  ]);
  const facts = evidenceFor({ 'lib/a.ts': 20, 'lib/b.ts': 30, 'lib/c.ts': 40 });
  const combined = validate(spec, multiSource, input, facts);
  expect(combined.units[0].tasks).toHaveLength(1);
  expect(combined.units[0].tasks[0]).toMatchObject({
    id: 'a',
    description: 'step a\nstep b\nstep c',
    sources: ['lib/a.ts', 'lib/b.ts', 'lib/c.ts'],
    paths: ['pkg/lib.go', 'pkg/a.go', 'pkg/b.go', 'pkg/c.go'],
    dependsOn: [],
    obligations: ['obs-a', 'obs-c'],
    estimatedLines: 90,
  });
  expect(validate(spec, multiSource, combined, facts)).toEqual(combined);

  spec.pipeline.coalesceSmallTasks = false;
  expect(validate(spec, multiSource, input, facts).units[0].tasks).toHaveLength(3);
});

it('merges contiguous and out-of-order source ranges while keeping gaps separate', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const singleSource = { ...source, files: ['lib/a.ts'] };
  const contiguous = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'first', ranges: [{ path: 'lib/a.ts', start: 1, end: 10 }] },
    { id: 'b', sources: ['lib/a.ts'], paths: ['pkg/a.go'], dependsOn: ['a'], description: 'third', ranges: [{ path: 'lib/a.ts', start: 21, end: 30 }] },
    { id: 'c', sources: ['lib/a.ts'], paths: ['pkg/a.go'], dependsOn: ['b'], description: 'second', ranges: [{ path: 'lib/a.ts', start: 11, end: 20 }], obligations: ['compute'] },
  ]);
  const facts = evidenceFor({ 'lib/a.ts': 30 }, { 'lib/a.ts': [1, 11, 21] });
  const combined = validate(spec, singleSource, contiguous, facts);
  expect(combined.units[0].tasks).toHaveLength(1);
  expect(combined.units[0].tasks[0]).toMatchObject({
    id: 'a',
    sources: ['lib/a.ts'],
    paths: ['pkg/a.go'],
    ranges: [{ path: 'lib/a.ts', start: 1, end: 30 }],
    estimatedLines: 30,
    obligations: ['compute'],
  });
  expect(validate(spec, singleSource, combined, facts)).toEqual(combined);

  spec.pipeline.maxLinesPerTask = 20;
  const withGap = validate(spec, singleSource, contiguous, facts);
  expect(withGap.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, ranges: task.ranges }))).toEqual([
    { id: 'a', dependsOn: [], ranges: [{ path: 'lib/a.ts', start: 1, end: 10 }, { path: 'lib/a.ts', start: 21, end: 30 }] },
    { id: 'c', dependsOn: ['a'], ranges: [{ path: 'lib/a.ts', start: 11, end: 20 }] },
  ]);
  expect(validate(spec, singleSource, withGap, facts)).toEqual(withGap);
});

it('collapses diamonds to fixed point and deduplicates rewritten dependsOn', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const files = ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts', 'lib/e.ts', 'lib/f.ts'];
  const multiSource = { ...source, files };
  const input = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'a' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'b' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['b'], description: 'c' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b'], description: 'd' },
    { id: 'e', sources: ['lib/e.ts'], paths: ['pkg/e.go'], dependsOn: ['c', 'd'], description: 'e' },
    { id: 'f', sources: ['lib/f.ts'], paths: ['pkg/f.go'], dependsOn: ['e'], description: 'f', obligations: ['compute'] },
  ]);
  const facts = evidenceFor(Object.fromEntries(files.map(file => [file, 10])));
  const combined = validate(spec, multiSource, input, facts);
  expect(combined.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', dependsOn: [], lines: 60 },
  ]);
  expect(validate(spec, multiSource, combined, facts)).toEqual(combined);

  spec.pipeline.maxLinesPerTask = 30;
  const diamondFiles = ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts'];
  const diamond = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'a' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'b' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['a'], description: 'c' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b', 'c'], description: 'd', obligations: ['compute'] },
  ]);
  const partialDiamond = validate(spec, { ...source, files: diamondFiles }, diamond, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 10, 'lib/d.ts': 10 },
  ));
  expect(partialDiamond.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', dependsOn: [], lines: 30 },
    { id: 'd', dependsOn: ['a'], lines: 10 },
  ]);

  spec.pipeline.maxLinesPerTask = 40;
  const fullDiamond = validate(spec, { ...source, files: diamondFiles }, diamond, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 10, 'lib/d.ts': 10 },
  ));
  expect(fullDiamond.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', dependsOn: [], lines: 40 },
  ]);

  spec.pipeline.maxLinesPerTask = 15;
  const bounded = validate(spec, multiSource, serialPlan([
    { id: 'x', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'x' },
    { id: 'a', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['x'], description: 'a' },
    { id: 'b', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['a'], description: 'b' },
    { id: 'c', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b'], description: 'c' },
    { id: 'd', sources: ['lib/e.ts'], paths: ['pkg/e.go'], dependsOn: ['c'], description: 'd' },
    { id: 'e', sources: ['lib/f.ts'], paths: ['pkg/f.go'], dependsOn: ['d'], description: 'e', obligations: ['compute'] },
  ]), evidenceFor({ 'lib/a.ts': 12, 'lib/b.ts': 5, 'lib/c.ts': 5, 'lib/d.ts': 5, 'lib/e.ts': 6, 'lib/f.ts': 5 }));
  expect(bounded.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'x', dependsOn: [], lines: 12 },
    { id: 'a', dependsOn: ['x'], lines: 15 },
    { id: 'd', dependsOn: ['a'], lines: 11 },
  ]);
});

it('coalesces partial fan-outs smallest-first with deterministic id tie-breaking', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 30;
  const files = ['lib/a.ts', 'lib/c.ts', 'lib/b.ts', 'lib/z.ts'];
  const input = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'root' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['a'], description: 'big' },
    { id: 'z', sources: ['lib/z.ts'], paths: ['pkg/z.go'], dependsOn: ['a'], description: 'tie-second' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'tie-first', obligations: ['compute'] },
  ]);
  const collapsed = validate(spec, { ...source, files }, input, evidenceFor({
    'lib/a.ts': 10, 'lib/c.ts': 15, 'lib/b.ts': 10, 'lib/z.ts': 10,
  }));
  expect(collapsed.units[0].tasks.map(task => ({ id: task.id, sources: task.sources, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', sources: ['lib/a.ts', 'lib/b.ts', 'lib/z.ts'], dependsOn: [], lines: 30 },
    { id: 'c', sources: ['lib/c.ts'], dependsOn: ['a'], lines: 15 },
  ]);
  expect(validate(spec, { ...source, files }, collapsed, evidenceFor({
    'lib/a.ts': 10, 'lib/c.ts': 15, 'lib/b.ts': 10, 'lib/z.ts': 10,
  }))).toEqual(collapsed);
});

it('coalesces chains independently without merging isolated roots', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const multiSource = { ...source, files: ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts'] };
  const facts = evidenceFor({ 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 10, 'lib/d.ts': 10 });
  const input = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'a' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], description: 'b' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['a'], description: 'c' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b'], description: 'd', obligations: ['compute'] },
  ]);
  const interleaved = validate(spec, multiSource, input, facts);
  expect(interleaved.units[0].tasks.map(task => ({ id: task.id, sources: task.sources, estimatedLines: task.estimatedLines }))).toEqual([
    { id: 'a', sources: ['lib/a.ts', 'lib/c.ts'], estimatedLines: 20 },
    { id: 'b', sources: ['lib/b.ts', 'lib/d.ts'], estimatedLines: 20 },
  ]);
  expect(validate(spec, multiSource, interleaved, facts)).toEqual(interleaved);

  spec.pipeline.maxLinesPerTask = 30;
  const nonAdjacent = serialPlan([
    { id: 'root', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'root' },
    { id: 'chain', sources: ['lib/b.ts'], paths: ['pkg/b.go'], description: 'chain' },
    { id: 'tail', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['chain'], description: 'tail' },
    { id: 'other', sources: ['lib/d.ts'], paths: ['pkg/d.go'], description: 'other', obligations: ['compute'] },
  ]);
  const unmergedRoots = validate(spec, multiSource, nonAdjacent, evidenceFor({
    'lib/a.ts': 10, 'lib/b.ts': 20, 'lib/c.ts': 15, 'lib/d.ts': 10,
  }));
  expect(unmergedRoots.units[0].tasks.map(task => ({ id: task.id, sources: task.sources, dependsOn: task.dependsOn }))).toEqual([
    { id: 'root', sources: ['lib/a.ts'], dependsOn: [] },
    { id: 'chain', sources: ['lib/b.ts'], dependsOn: [] },
    { id: 'tail', sources: ['lib/c.ts'], dependsOn: ['chain'] },
    { id: 'other', sources: ['lib/d.ts'], dependsOn: [] },
  ]);
});

it('coalesces a declaration split tail with its small single-dependency downstream task', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const multiSource = { ...source, files: ['lib/a.ts', 'b.ts'] };
  const input = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'large file' },
    { id: 'b', sources: ['b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'small follow-up', obligations: ['compute'] },
  ]);
  const facts = evidenceFor({ 'lib/a.ts': 102, 'b.ts': 10 }, { 'lib/a.ts': [1, 101], 'b.ts': [1] });
  const combined = validate(spec, multiSource, input, facts);
  expect(combined.units[0].tasks.map(task => ({
    id: task.id, sources: task.sources, dependsOn: task.dependsOn, lines: task.estimatedLines,
  }))).toEqual([
    { id: 'a.part-1', sources: ['lib/a.ts'], dependsOn: [], lines: 100 },
    { id: 'a', sources: ['lib/a.ts', 'b.ts'], dependsOn: ['a.part-1'], lines: 12 },
  ]);
  expect(validate(spec, multiSource, combined, facts)).toEqual(combined);
});

it('skips coalescing only when pipeline.coalesceSmallTasks is false', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  spec.pipeline.coalesceSmallTasks = false;
  const files = ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts'];
  const input = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'a' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'b' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], description: 'c' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['c'], description: 'd', obligations: ['compute'] },
  ]);
  const uncoalesced = validate(spec, { ...source, files }, input, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 10, 'lib/d.ts': 10 },
  ));
  expect(uncoalesced.units[0].tasks).toHaveLength(4);
});

it('handles partial diamonds, transitive shortcuts, and shared-path units during coalescing', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 25;
  const diamondFiles = ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts'];
  const partialDiamond = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'root' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'fits' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['a'], description: 'too big' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b', 'c'], description: 'join', obligations: ['compute'] },
  ]);
  const oneBranch = validate(spec, { ...source, files: diamondFiles }, partialDiamond, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 25, 'lib/d.ts': 10 },
  ));
  expect(oneBranch.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', dependsOn: [], lines: 20 },
    { id: 'c', dependsOn: ['a'], lines: 25 },
    { id: 'd', dependsOn: ['a', 'c'], lines: 10 },
  ]);

  const shortcutFiles = ['lib/a.ts', 'lib/b.ts', 'lib/d.ts'];
  const shortcut = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'root' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'middle' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['b', 'a'], description: 'sink', obligations: ['compute'] },
  ]);
  const deduped = validate(spec, { ...source, files: shortcutFiles }, shortcut, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/d.ts': 10 },
  ));
  expect(deduped.units[0].tasks.map(task => ({ id: task.id, dependsOn: task.dependsOn, lines: task.estimatedLines }))).toEqual([
    { id: 'a', dependsOn: [], lines: 20 },
    { id: 'd', dependsOn: ['a'], lines: 10 },
  ]);

  spec.pipeline.maxLinesPerTask = 100;
  const shared = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/go.mod', 'pkg/a.go'], description: 'shared root' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'child', obligations: ['compute'] },
  ]);
  const coalescedShared = validate(spec, { ...source, files: ['lib/a.ts', 'lib/b.ts'] }, shared, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10 },
  ));
  expect(coalescedShared.units[0].tasks).toHaveLength(1);
  expect(coalescedShared.units[0].tasks[0].sources).toEqual(['lib/a.ts', 'lib/b.ts']);
});
