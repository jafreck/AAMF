import { expect, it } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { validatePlan } from '../../../src/knowledge/index.ts';
import { mergePlanPatch, remainderRanges, seamId, symbolId, validate, type Evidence, type IndexedSymbol } from '../../../src/knowledge/plan.ts';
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

it('requires scoped writes and dependency-ordered conflicts in serial and wide DAGs', () => {
  const input = plan();
  const unit = input.units[0];
  const [a, b] = unit.tasks;
  b.paths = ['pkg-other/b.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/outside/);
  b.paths = ['pkg/a/b.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/conflict/i);
  a.dependsOn = ['b'];
  expect(validatePlan(config(), source, input)).toEqual(input);
  unit.mode = 'wide';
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

it('validates explicit task range partitions, enforces gap/overlap coverage, and derives wide mode on independent leaves', () => {
  const spec = config();
  spec.pipeline.wideUnit = { minEstimatedLines: 1, minParallelWidth: 2 };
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
  expect(unit.mode).toBe('serial');
  expect(unit.tasks.map(task => [task.id, task.paths, task.ranges, task.dependsOn])).toEqual([
    ['a-left', ['pkg/a/left.go'], [{ path: 'lib/a.ts', start: 1, end: 2 }], []],
    ['a-right', ['pkg/a/right.go'], [{ path: 'lib/a.ts', start: 3, end: 4 }], []],
    ['b', ['pkg/b.go'], [{ path: 'b.ts', start: 1, end: 1 }], ['a-left', 'a-right']],
  ]);
  expect(validate(spec, source, frozen, facts)).toEqual(frozen);
  b.dependsOn = [];
  expect(validate(spec, source, input, facts).units[0].mode).toBe('wide');
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 2, end: 4 }];
  expect(() => validate(spec, source, input, facts)).toThrow(/overlap/);
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 4, end: 4 }];
  expect(() => validate(spec, source, input, facts)).toThrow(/gap/i);
  input.units[0].tasks[1].ranges = [{ path: 'lib/a.ts', start: 3, end: 4 }];
  input.units[0].tasks[1].paths = ['pkg/a/left.go'];
  expect(() => validate(spec, source, input, facts)).toThrow(/Conflicting task paths/);
});

it('splits at indexed declaration boundaries and coalesces only independent small serial leaves', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 3;
  const input = plan();
  const result = validate(spec, source, input, evidence(6, 1));
  expect(result.units[0].tasks.slice(0, 3).map(t => [t.estimatedLines, t.ranges, t.dependsOn])).toEqual([
    [2, [{ path: 'lib/a.ts', start: 1, end: 2 }], []],
    [2, [{ path: 'lib/a.ts', start: 3, end: 4 }], ['a.part-1']],
    [2, [{ path: 'lib/a.ts', start: 5, end: 6 }], ['a.part-2']],
  ]);
  const combined = validate(spec, source, input, evidence(1, 1));
  expect(combined.units[0].tasks).toHaveLength(1);
  expect(combined.units[0].tasks[0]).toMatchObject({ sources: [...source.files], obligations: ['compute'], estimatedLines: 2 });
  expect(validate(spec, source, combined, evidence(1, 1))).toEqual(combined);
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
        id: 'helper', root: 'helper', contract: 'helper api', mode: 'serial',
        tasks: [{ id: 't-helper', description: 'helper', sources: [helper], paths: ['helper/util.go'] }],
      },
      {
        id: 'foo-a', root: 'foo-a', contract: 'part a', mode: 'serial',
        symbolOwnership: { [big]: { symbols: [symA.id] } },
        tasks: [{ id: 't-a', description: 'port a', sources: [big], paths: ['foo-a/a.go'], obligations: ['o1'] }],
      },
      {
        id: 'foo-b', root: 'foo-b', contract: 'part b', mode: 'serial',
        symbolOwnership: { [big]: { symbols: [symB.id] } },
        tasks: [{ id: 't-b', description: 'port b', sources: [big], paths: ['foo-b/b.go'] }],
      },
      {
        id: 'foo', root: 'foo', contract: 'glue', mode: 'serial', dependsOn: ['foo-a', 'foo-b'],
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
        id: 'helper', root: 'helper', contract: 'helper api', mode: 'serial',
        tasks: [{ id: 't-helper', description: 'helper', sources: [helper], paths: ['helper/util.go'] }],
      },
      {
        id: 'part-a', root: 'part-a', contract: 'part a', mode: 'serial',
        symbolOwnership: { [big]: { ranges: [{ path: big, start: 1, end: 10 }] } },
        tasks: [{ id: 't-a', description: 'a', sources: [big], paths: ['part-a/a.go'], obligations: ['o1'] }],
      },
      {
        id: 'part-b', root: 'part-b', contract: 'part b', mode: 'serial',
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

it('accounts for explicitly retired source files with rationale and rejects conflicts or invalid entries', () => {
  expect(proposal.safeParse({ ...plan(), retiredSources: [{ path: 'lib/a.ts', reason: '   ' }] }).success).toBe(false);
  expect(proposal.safeParse({ ...plan(), retiredSources: [{ path: '../a.ts', reason: 'jvm only' }] }).success).toBe(false);
  expect(proposal.safeParse({ ...plan(), retiredSources: [{ path: 'lib/a.ts', reason: 'jvm only', extra: true }] }).success).toBe(false);

  const spec = config();
  const retired = 'common/unsafe/Platform.java';
  const withRetiredSource = { ...source, files: [...source.files, retired] };
  const input = plan();
  expect(() => validatePlan(spec, withRetiredSource, input)).toThrow(/Uncovered source files: common\/unsafe\/Platform\.java/);

  input.retiredSources = [{ path: retired, reason: 'JVM-only sun.misc.Unsafe helper not used in Rust-native target' }];
  expect(validatePlan(spec, withRetiredSource, input).retiredSources).toEqual(input.retiredSources);

  const withUnknown = { ...plan(), retiredSources: [{ path: 'missing.java', reason: 'not indexed' }] };
  expect(() => validatePlan(spec, source, withUnknown)).toThrow(/Unknown retired source: missing\.java/);

  const withDuplicate = {
    ...plan(),
    retiredSources: [
      { path: retired, reason: 'reason 1' },
      { path: retired, reason: 'reason 2' },
    ],
  };
  expect(() => validatePlan(spec, withRetiredSource, withDuplicate)).toThrow(/Duplicate retired source: common\/unsafe\/Platform\.java/);

  const assignedConflict = plan();
  assignedConflict.retiredSources = [{ path: 'b.ts', reason: 'should conflict with task b' }];
  expect(() => validatePlan(spec, source, assignedConflict)).toThrow(/Retired source cannot be assigned to b: b\.ts/);

  const mappingConflict = plan();
  mappingConflict.fileMappings = { [retired]: 'pkg/platform.go' };
  mappingConflict.retiredSources = [{ path: retired, reason: 'should conflict with mapping' }];
  expect(() => validatePlan(spec, withRetiredSource, mappingConflict)).toThrow(/Retired source cannot have file mapping/);

  const facts: Evidence = {
    lines: new Map([['lib/a.ts', 2], ['b.ts', 2], [retired, 10]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2)]],
      ['b.ts', [sym('b.ts', 'bar', 1, 2)]],
      [retired, [sym(retired, 'allocate', 1, 10)]],
    ]),
    edges: [
      { kind: 'call', from: retired, to: 'b.ts', name: 'bar', line: 3 },
      { kind: 'call', from: 'lib/a.ts', to: retired, name: 'allocate', line: 1 },
    ],
  };
  const validatedWithEdges = validate(spec, withRetiredSource, input, facts);
  expect(validatedWithEdges.retiredSources).toEqual(input.retiredSources);
  expect(validatedWithEdges.units[0].tasks.some(task => task.obligations.includes('retired-deps-pkg'))).toBe(true);
  expect(validatedWithEdges.obligations.find(item => item.id === 'retired-deps-pkg')?.description).toContain(retired);
  expect(validatedWithEdges.units[0].tasks.some(task => task.obligations.includes('seams-pkg'))).toBe(false);

  const entryPointSpec = config();
  entryPointSpec.source.entryPoints = [retired];
  expect(() => validate(entryPointSpec, withRetiredSource, input, facts))
    .toThrow(/Cannot retire configured entry point: common\/unsafe\/Platform\.java/);

  const symConflict = structuredClone(input);
  symConflict.units[0].symbolOwnership = { [retired]: { symbols: [sym(retired, 'allocate', 1, 10).id] } };
  let symError = '';
  try {
    validate(spec, withRetiredSource, symConflict, facts);
  } catch (error) {
    symError = error instanceof Error ? error.message : String(error);
  }
  expect(symError).toContain('Retired source cannot have symbol ownership');
  expect(symError).not.toContain('Uncovered symbol');
  expect(symError).not.toContain('Missing remainder owner');

  const seamToRetired = seamId(facts.edges[1]);
  const badSeamBreak = structuredClone(input);
  badSeamBreak.seamBreaks = [{ from: 'pkg', to: 'pkg', obligation: 'compute', seams: [seamToRetired] }];
  expect(() => validate(spec, withRetiredSource, badSeamBreak, facts)).toThrow(/Self seam break/);

  const withOtherUnit = plan();
  const taskB = withOtherUnit.units[0].tasks.pop()!;
  taskB.paths = ['api/b.go'];
  withOtherUnit.units[0].tasks[0].obligations.push('compute');
  withOtherUnit.units.push({ ...withOtherUnit.units[0], id: 'api', root: 'api', tasks: [taskB] });
  withOtherUnit.retiredSources = [{ path: retired, reason: 'JVM-only helper' }];
  withOtherUnit.seamBreaks = [{ from: 'pkg', to: 'api', obligation: 'compute', seams: [seamToRetired] }];
  expect(() => validate(spec, withRetiredSource, withOtherUnit, facts)).toThrow(new RegExp(`unknown seam ${seamToRetired}`));
});

it('merges retiredSources in plan patches while supporting in-place retirement, un-retirement, and conflict detection', () => {
  const spec = config();
  const retired = 'common/unsafe/Platform.java';
  const withRetiredSource = { ...source, files: [...source.files, retired] };
  const base = validate(spec, withRetiredSource, {
    ...plan(),
    retiredSources: [{ path: retired, reason: 'initial reason' }],
  }, {
    lines: new Map([['lib/a.ts', 2], ['b.ts', 2], [retired, 10]]),
    declarations: new Map([
      ['lib/a.ts', [sym('lib/a.ts', 'f1', 1, 2)]],
      ['b.ts', [sym('b.ts', 'bar', 1, 2)]],
      [retired, [sym(retired, 'allocate', 1, 10)]],
    ]),
    edges: [],
  });

  const preserved = mergePlanPatch(base, {
    units: [{ ...base.units[0], contract: 'updated contract' }],
  });
  expect(preserved.retiredSources).toEqual([{ path: retired, reason: 'initial reason' }]);

  const updatedReason = mergePlanPatch(base, {
    units: base.units,
    retiredSources: [{ path: retired, reason: 'refined reason' }],
  });
  expect(updatedReason.retiredSources).toEqual([{ path: retired, reason: 'refined reason' }]);

  const retireMapped = mergePlanPatch(base, {
    units: [{ ...base.units[0], tasks: [base.units[0].tasks[0]] }],
    retiredSources: [{ path: 'b.ts', reason: 'runtime-only helper' }],
  });
  expect(retireMapped.fileMappings?.['b.ts']).toBeUndefined();
  expect(retireMapped.retiredSources).toEqual([
    { path: retired, reason: 'initial reason' },
    { path: 'b.ts', reason: 'runtime-only helper' },
  ]);

  const unretired = mergePlanPatch(base, {
    units: [{
      ...base.units[0],
      tasks: [...base.units[0].tasks, {
        id: 'platform', description: 'port platform', sources: [retired], paths: ['pkg/platform.go'], dependsOn: [], obligations: [],
      }],
    }],
  });
  expect(unretired.retiredSources).toBeUndefined();

  const conflicting = mergePlanPatch(base, {
    units: [{
      ...base.units[0],
      tasks: [...base.units[0].tasks, {
        id: 'platform', description: 'port platform', sources: [retired], paths: ['pkg/platform.go'], dependsOn: [], obligations: [],
      }],
    }],
    retiredSources: [{ path: retired, reason: 'still retired' }],
  });
  expect(() => validate(spec, withRetiredSource, conflicting)).toThrow(/Retired source cannot be assigned to platform/);

  expect(() => mergePlanPatch(base, {
    units: base.units,
    retiredSources: [
      { path: retired, reason: 'first reason' },
      { path: retired, reason: 'second reason' },
    ],
  })).toThrow(/Duplicate retired source: common\/unsafe\/Platform\.java/);
});
