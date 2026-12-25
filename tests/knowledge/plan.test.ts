import { expect, it } from 'vitest';
import { proposal } from '../../src/contracts.ts';
import { validatePlan } from '../../src/knowledge/index.ts';
import { seamId, validate, type Evidence } from '../../src/knowledge/plan.ts';
import { config, plan, source } from '../helpers/knowledge.ts';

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

it('adds scaffolded module entry files to the unit spine', () => {
  const spec = config();
  spec.target.language = 'rust';
  const input = plan();
  input.finalization.tests = ['tests/e2e_test.rs'];
  input.units[0].tasks[0].paths = ['pkg/a.rs'];
  input.units[0].tasks[1].paths = ['pkg/b.rs'];
  expect(validatePlan(spec, source, input).units[0].spine).toEqual(['pkg/src/lib.rs']);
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
  unit.spine = ['pkg/main.go'];
  expect(validatePlan(config(), source, input)).toEqual(input);
  a.dependsOn = [];
  expect(() => validatePlan(config(), source, input)).toThrow(/conflict/i);
  b.paths = ['pkg/main.go'];
  expect(() => validatePlan(config(), source, input)).toThrow(/spine/);
  b.paths = ['pkg/b.go'];
  unit.wiring = { 'pkg/b.go': 'package pkg' };
  expect(() => validatePlan(config(), source, input)).toThrow(/wiring/i);
  unit.wiring = { 'pkg/main.go': 'package pkg' };
  expect(validatePlan(config(), source, input)).toEqual(input);
});

function evidence(a: number, b: number): Evidence {
  return {
    lines: new Map([['lib/a.ts', a], ['b.ts', b]]),
    declarations: new Map([['lib/a.ts', [1, 3, 5]], ['b.ts', [1]]]),
    edges: [{ kind: 'call', from: 'lib/a.ts', to: 'b.ts', name: 'bar', line: 2 }],
  };
}

it('maps exact split ranges, gives distinct leaves disjoint targets and waits for all parts downstream', () => {
  const spec = config();
  spec.pipeline.wideUnit = { minEstimatedLines: 1, minParallelWidth: 2 };
  const input = plan();
  const [a, b] = input.units[0].tasks;
  b.dependsOn = [a.id];
  a.paths = ['pkg/a'];
  input.submoduleSplits = { 'lib/a.ts': [
    { start: 3, end: 4, targetPath: 'pkg/a/right.go' },
    { start: 1, end: 2, targetPath: 'pkg/a/left.go' },
  ] };
  const facts = evidence(4, 1);
  const frozen = validate(spec, source, input, facts);
  const [unit] = frozen.units;
  expect(unit.mode).toBe('serial');
  expect(unit.tasks.map(task => [task.id, task.paths, task.ranges, task.dependsOn])).toEqual([
    ['a.part-1', ['pkg/a/left.go'], [{ path: 'lib/a.ts', start: 1, end: 2 }], []],
    ['a', ['pkg/a/right.go'], [{ path: 'lib/a.ts', start: 3, end: 4 }], []],
    ['b', ['pkg/b.go'], [{ path: 'b.ts', start: 1, end: 1 }], ['a.part-1', 'a']],
  ]);
  expect(validate(spec, source, frozen, facts)).toEqual(frozen);
  b.dependsOn = [];
  expect(validate(spec, source, input, facts).units[0].mode).toBe('wide');
  const [right, left] = input.submoduleSplits['lib/a.ts'];
  right.start = 2;
  expect(() => validate(spec, source, input, facts)).toThrow(/overlap/);
  right.start = 4;
  expect(() => validate(spec, source, input, facts)).toThrow(/gap/i);
  right.start = 3;
  right.targetPath = left.targetPath;
  expect(() => validate(spec, source, input, facts)).toThrow(/split targets/);
  right.targetPath = 'pkg/not-owned';
  expect(() => validate(spec, source, input, facts)).toThrow(/outside task/);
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
    declarations: new Map([['lib/a.ts', [1]], ['b.ts', [1]]]),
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

function serialPlan(
  tasks: Record<string, unknown>[],
  obligations: { id: string; description: string }[] = [{ id: 'compute', description: 'computes a result' }],
  extra: Record<string, unknown> = {},
) {
  return proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
    obligations,
    units: [{ id: 'pkg', root: 'pkg', contract: 'library API', mode: 'serial', tasks }],
    ...extra,
  });
}

function evidenceFor(
  lines: Record<string, number>,
  declarations: Record<string, number[]> = Object.fromEntries(Object.keys(lines).map(file => [file, [1]])),
): Evidence {
  return {
    lines: new Map(Object.entries(lines)),
    declarations: new Map(Object.entries(declarations)),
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

it('carries upstream dependencies and rewires dependents without crossing branches or merge points', () => {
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
    { id: 'a', dependsOn: [], lines: 20 },
    { id: 'c', dependsOn: ['a'], lines: 10 },
    { id: 'd', dependsOn: ['a'], lines: 10 },
    { id: 'e', dependsOn: ['c', 'd'], lines: 20 },
  ]);
  expect(validate(spec, multiSource, combined, facts)).toEqual(combined);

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

it('coalesces interleaved chains and merges collapsed isolated chains with isolated roots', () => {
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
  expect(interleaved.units[0].tasks).toHaveLength(1);
  expect(interleaved.units[0].tasks[0]).toMatchObject({
    id: 'a',
    sources: ['lib/a.ts', 'lib/c.ts', 'lib/b.ts', 'lib/d.ts'],
    estimatedLines: 40,
    obligations: ['compute'],
  });
  expect(validate(spec, multiSource, interleaved, facts)).toEqual(interleaved);

  spec.pipeline.maxLinesPerTask = 25;
  const separate = validate(spec, multiSource, input, facts);
  expect(separate.units[0].tasks.map(task => ({ id: task.id, sources: task.sources, estimatedLines: task.estimatedLines }))).toEqual([
    { id: 'a', sources: ['lib/a.ts', 'lib/c.ts'], estimatedLines: 20 },
    { id: 'b', sources: ['lib/b.ts', 'lib/d.ts'], estimatedLines: 20 },
  ]);

  spec.pipeline.maxLinesPerTask = 30;
  const nonAdjacent = serialPlan([
    { id: 'root', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'root' },
    { id: 'chain', sources: ['lib/b.ts'], paths: ['pkg/b.go'], description: 'chain' },
    { id: 'tail', sources: ['lib/c.ts'], paths: ['pkg/c.go'], dependsOn: ['chain'], description: 'tail' },
    { id: 'other', sources: ['lib/d.ts'], paths: ['pkg/d.go'], description: 'other', obligations: ['compute'] },
  ]);
  const mergedNonAdjacent = validate(spec, multiSource, nonAdjacent, evidenceFor({
    'lib/a.ts': 10, 'lib/b.ts': 20, 'lib/c.ts': 15, 'lib/d.ts': 10,
  }));
  expect(mergedNonAdjacent.units[0].tasks.map(task => ({ id: task.id, sources: task.sources, dependsOn: task.dependsOn }))).toEqual([
    { id: 'root', sources: ['lib/a.ts', 'lib/d.ts'], dependsOn: [] },
    { id: 'chain', sources: ['lib/b.ts'], dependsOn: [] },
    { id: 'tail', sources: ['lib/c.ts'], dependsOn: ['chain'] },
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

it('does not coalesce submoduleSplits tasks or wide units even within maxLinesPerTask', () => {
  const spec = config();
  spec.pipeline.maxLinesPerTask = 100;
  const splitInput = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a'], description: 'split source' },
    { id: 'b', sources: ['b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'downstream', obligations: ['compute'] },
  ], undefined, {
    submoduleSplits: {
      'lib/a.ts': [
        { start: 1, end: 2, targetPath: 'pkg/a/left.go' },
        { start: 3, end: 4, targetPath: 'pkg/a/right.go' },
      ],
    },
  });
  const splitFacts = evidenceFor({ 'lib/a.ts': 4, 'b.ts': 2 }, { 'lib/a.ts': [1, 3], 'b.ts': [1] });
  const kept = validate(spec, source, splitInput, splitFacts);
  expect(kept.units[0].tasks.map(task => task.id)).toEqual(['a.part-1', 'a', 'b']);

  const isolatedSplit = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a'], description: 'split source' },
    { id: 'b', sources: ['b.ts'], paths: ['pkg/b.go'], description: 'isolated leaf', obligations: ['compute'] },
  ], undefined, {
    submoduleSplits: {
      'lib/a.ts': [
        { start: 1, end: 2, targetPath: 'pkg/a/left.go' },
        { start: 3, end: 4, targetPath: 'pkg/a/right.go' },
      ],
    },
  });
  expect(validate(spec, source, isolatedSplit, splitFacts).units[0].tasks.map(task => task.id)).toEqual(['a.part-1', 'a', 'b']);

  spec.pipeline.wideUnit = { minParallelWidth: 2, minEstimatedLines: 1 };
  const wideFiles = ['lib/a.ts', 'lib/b.ts', 'lib/c.ts', 'lib/d.ts'];
  const wideInput = serialPlan([
    { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a.go'], description: 'a' },
    { id: 'b', sources: ['lib/b.ts'], paths: ['pkg/b.go'], dependsOn: ['a'], description: 'b' },
    { id: 'c', sources: ['lib/c.ts'], paths: ['pkg/c.go'], description: 'c' },
    { id: 'd', sources: ['lib/d.ts'], paths: ['pkg/d.go'], dependsOn: ['c'], description: 'd', obligations: ['compute'] },
  ]);
  const wide = validate(spec, { ...source, files: wideFiles }, wideInput, evidenceFor(
    { 'lib/a.ts': 10, 'lib/b.ts': 10, 'lib/c.ts': 10, 'lib/d.ts': 10 },
  ));
  expect(wide.units[0].mode).toBe('wide');
  expect(wide.units[0].tasks).toHaveLength(4);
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
