import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { proposal, type Source } from '../src/contracts.ts';
import { indexSource, releaseSource, validatePlan } from '../src/knowledge/index.ts';
import { schema } from '../src/spec.ts';

function config(dir = '.') {
  return schema.parse({
    projectName: 'fixture',
    source: { path: dir, language: 'ts', exclude: ['ignored.ts'] },
    target: { outputPath: join(dir, 'output'), language: 'go' },
    pipeline: { stateDir: join(dir, 'state'), maxLinesPerTask: 2 },
  });
}

const source: Source = {
  fingerprint: 'fixture', root: '.', files: ['lib/a.ts', 'b.ts'], overview: '', async context() { return ''; },
};

function plan() {
  return proposal.parse({
    architecture: 'library',
    finalization: { tests: ['tests'], documentation: ['docs'] },
    obligations: [{ id: 'compute', description: 'computes a result' }],
    units: [{
      id: 'pkg', root: 'pkg', contract: 'library API', mode: 'serial',
      tasks: [
        { id: 'a', sources: ['lib/a.ts'], paths: ['pkg/a'], description: 'library' },
        { id: 'b', sources: ['b.ts'], paths: ['pkg/b.go'], description: 'API', obligations: ['compute'] },
      ],
    }],
  });
}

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

it('requires scoped writes and dependency-ordered conflicts, never shared wide leaves', () => {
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
  expect(() => validatePlan(config(), source, input)).toThrow(/independent/);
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

it('indexes real SCIP symbols and calls, pins exact bytes, splits serial work and releases snapshots', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const spec = config(dir);
  spec.source.assets = [{ path: 'data.bin', kind: 'fixture' }];
  spec.pipeline.assignedSourceInlineBytes = 1;
  const signal = new AbortController().signal;
  const text = "import { bar } from '../b';\r\nexport function run() { return bar() }\r\n";
  const indexed: Source[] = [];
  await mkdir(join(dir, 'lib'), { recursive: true });
  try {
    await writeFile(join(dir, 'lib/a.ts'), text);
    await writeFile(join(dir, 'b.ts'), 'export function bar() { return 1 }\n');
    await writeFile(join(dir, 'ignored.ts'), 'export const ignored = 0;\n');
    await writeFile(join(dir, 'data.bin'), Buffer.from([0, 255]));
    const first = await indexSource(spec, signal);
    indexed.push(first);
    expect(first.files).toEqual(['b.ts', 'lib/a.ts']);
    expect(first.overview).toContain('"run"');
    expect(first.overview).not.toContain(dir);
    expect((await stat(first.root)).mode & 0o222).toBe(0);
    expect((await stat(join(first.root, 'lib/a.ts'))).mode & 0o222).toBe(0);
    expect(await readFile(join(first.root, 'data.bin'))).toEqual(Buffer.from([0, 255]));
    await expect(first.context(['ignored.ts'])).rejects.toThrow(/unknown/i);
    const [context] = JSON.parse(await first.context(['lib/a.ts']));
    expect(context.calls).toContainEqual(['run', 'bar', 'b.ts']);
    expect(context.readInChunksOfLines).toBe(spec.pipeline.assignedSourceChunkLines);

    const input = plan();
    const [task] = input.units[0].tasks;
    task.sources.push('b.ts');
    task.obligations.push('compute');
    input.units[0].tasks.pop();
    const split = validatePlan(spec, first, input);
    expect(split.units[0].tasks.map(item => [item.id, item.sources, item.dependsOn])).toEqual([
      ['a.part-1', ['lib/a.ts'], []], ['a', ['b.ts'], ['a.part-1']],
    ]);
    expect(validatePlan(spec, first, split)).toEqual(split);
    expect(input.units[0].tasks).toHaveLength(1);
    input.units[0].mode = 'wide';
    expect(() => validatePlan(spec, first, input)).toThrow(/maxLinesPerTask/);

    await writeFile(join(dir, 'ignored.ts'), 'export const ignored = 1;\n');
    const second = await indexSource(spec, signal);
    indexed.push(second);
    expect(second.fingerprint).toBe(first.fingerprint);
    await writeFile(join(dir, 'lib/a.ts'), text.replaceAll('\r\n', '\n'));
    spec.pipeline.assignedSourceInlineBytes = 1024;
    const third = await indexSource(spec, signal);
    indexed.push(third);
    expect(third.fingerprint).not.toBe(first.fingerprint);
    expect(JSON.parse(await third.context(['lib/a.ts']))[0].text).toBe(text.replaceAll('\r\n', '\n'));
    expect(await readFile(join(first.root, 'lib/a.ts'), 'utf8')).toBe(text);
    await releaseSource(first);
    await expect(stat(first.root)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(first.context(['lib/a.ts'])).rejects.toThrow(/released/);
  } finally {
    for (const snapshot of indexed) await releaseSource(snapshot);
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('does not accept a files-only baseline when SCIP is unavailable', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const spec = config(dir);
  spec.source.language = 'bash';
  await mkdir(dir);
  try {
    await writeFile(join(dir, 'example.sh'), 'echo hello\n');
    await expect(indexSource(spec, new AbortController().signal)).rejects.toThrow(/scip|index|symbols/i);
    expect(await readdir(spec.pipeline.stateDir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
