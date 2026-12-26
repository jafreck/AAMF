import { expect, it } from 'vitest';
import { proposal } from '../../../src/contracts.ts';
import { validatePlan } from '../../../src/knowledge/index.ts';
import { symbolId, validate, type Evidence, type IndexedSymbol } from '../../../src/knowledge/plan.ts';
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

it('keeps workspace-scoped requirements in plan obligations without attaching them to units', () => {
  const spec = config();
  spec.requirements = [
    { id: 'unit-rule', description: 'Applies to every unit.', scope: 'unit' },
    { id: 'workspace-perf', description: 'Meets end-to-end latency targets.', scope: 'workspace' },
  ];
  const validated = validatePlan(spec, source, plan());
  expect(validated.obligations).toContainEqual({ id: 'unit-rule', description: 'Applies to every unit.' });
  expect(validated.obligations).toContainEqual({ id: 'workspace-perf', description: 'Meets end-to-end latency targets.' });
  expect(validated.units.every(unit => unit.tasks.some(task => task.obligations.includes('unit-rule')))).toBe(true);
  expect(validated.units.every(unit => unit.tasks.every(task => !task.obligations.includes('workspace-perf')))).toBe(true);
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
