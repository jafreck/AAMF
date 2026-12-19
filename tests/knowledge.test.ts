import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { proposal, result, type Dispatch, type Source, type Verify } from '../src/contracts.ts';
import { copyAssets, deliverables } from '../src/knowledge/assets.ts';
import { indexSource, probeSource, releaseSource, sourceManifest, validatePlan } from '../src/knowledge/index.ts';
import { validate, type Evidence } from '../src/knowledge/plan.ts';
import { nativeDatabase, projectInputs } from '../src/knowledge/project.ts';
import { binding, schema } from '../src/spec.ts';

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
    finalization: { tests: ['tests/e2e_test.go'], documentation: ['docs/usage.md'] },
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

it('replays identical indexed content across fresh roots without authorizing a run to switch checkouts', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const spec = config(dir);
  const signal = AbortSignal.timeout(20_000);
  async function index(name: string) {
    const path = join(dir, name);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'index.ts'), 'export const version = 1;\n');
    const input = { ...spec, source: { ...spec.source, path } };
    const indexed = await indexSource(input, signal);
    try {
      return { run: binding(input), fingerprint: indexed.fingerprint };
    } finally {
      await releaseSource(indexed);
    }
  }
  try {
    const first = await index('first');
    const replay = await index('replay');
    expect(replay.fingerprint).toBe(first.fingerprint);
    expect(replay.run).not.toEqual(first.run);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 25_000);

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
    expect(validatePlan(spec, first, input)).toEqual(split);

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
    expect(() => validatePlan(spec, first, input)).toThrow(/released/);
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

it('requires direct cross-unit edges, a witnessed cycle exception and executable public contracts', () => {
  const spec = config();
  const input = plan();
  const unit = input.units[0];
  const task = unit.tasks.pop()!;
  task.paths = ['api/b.go'];
  input.units.push({ ...unit, id: 'api', root: 'api', publicBoundary: true, tasks: [task] });
  const facts = evidence(1, 1);
  expect(() => validate(spec, source, input, facts)).toThrow(/unitBoundaryCheck/);
  spec.target.commands.unitBoundaryCheck = 'verify-api';
  expect(() => validate(spec, source, input, facts)).toThrow(/missing dependency/);
  unit.dependsOn = ['api'];
  facts.edges.push({ kind: 'type', from: 'b.ts', to: 'lib/a.ts', name: 'Model', line: 1 });
  expect(() => validate(spec, source, input, facts)).toThrow(/inverted dependency/);
  input.cycleBreaks = [{ from: 'api', to: 'pkg', obligation: 'missing' }];
  expect(() => validate(spec, source, input, facts)).toThrow(/cycle obligation/);
  input.cycleBreaks[0].obligation = 'compute';
  spec.policy.nonFunctionalRequirements = ['p95 < 5 ms'];
  facts.edges.push({ kind: 'call', from: 'b.ts', to: null, name: 'unknown', line: 1 });
  const frozen = validate(spec, source, input, facts);
  expect(frozen.units[1].tasks[0].obligations).toEqual(['compute', 'contract-api', 'nfr-1', 'seams-api']);
  expect(frozen.units[0].tasks[0].obligations).toEqual(['nfr-1', 'contract-pkg']);
  expect(frozen.cycleBreaks).toEqual(input.cycleBreaks);
});

it('binds native project metadata and response files, relocating only selected compilation inputs', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const root = join(dir, 'project');
  const mirror = { root: join(dir, 'mirror'), snapshot: join(dir, 'snapshot') };
  const files = ['lib/a.c', 'lib/b.c'];
  const signal = AbortSignal.timeout(5000);
  await mkdir(join(root, 'build'), { recursive: true });
  try {
    for (const base of [root, mirror.snapshot]) {
      await mkdir(join(base, 'lib'), { recursive: true });
      for (const file of files) await writeFile(join(base, file), base === root ? 'live' : 'pinned');
    }
    const metadata = join(root, 'lib', 'package.json');
    await writeFile(metadata, '{"name":"fixture"}');
    const flags = join(root, 'build', 'flags.rsp');
    await writeFile(flags, '-DVERSION=1');
    const external = `-I${root}-sdk/include`;
    const database = JSON.stringify([
      { directory: join(root, 'build'), file: '../lib/a.c',
        arguments: ['cc', '@flags.rsp', `-I${root}/lib`, external, '-c', '../lib/a.c'] },
      { directory: root, file: 'lib/b.c', arguments: ['cc', '-c', join(root, 'lib/b.c')] },
      { directory: root, file: 'excluded.c', arguments: ['cc', '-c', 'excluded.c'] },
    ]);
    const original = join(root, 'build', 'compile_commands.json');
    await writeFile(original, database);
    const binding = await projectInputs(root, files, ['c'], signal, mirror);
    expect(await projectInputs(root, files, ['c'], signal)).toEqual(binding);
    expect(await readFile(join(mirror.root, files[0]), 'utf8')).toBe('pinned');
    expect(await readFile(join(mirror.root, 'lib/package.json'), 'utf8')).toBe('{"name":"fixture"}');
    expect(await readFile(original, 'utf8')).toBe(database);
    expect(JSON.parse(await readFile(join(mirror.root, 'compile_commands.json'), 'utf8'))).toEqual([
      { directory: join(mirror.root, 'build'), file: join(mirror.root, files[0]),
        arguments: ['cc', '-DVERSION=1', `-I${mirror.root}/lib`, external, '-c', '../lib/a.c'] },
      { directory: mirror.root, file: join(mirror.root, files[1]), arguments: ['cc', '-c', join(mirror.root, files[1])] },
    ]);
    await writeFile(flags, '-DVERSION=2');
    const changed = await projectInputs(root, files, ['c'], signal);
    expect(changed['compile_commands.json']).not.toBe(binding['compile_commands.json']);
    await writeFile(metadata, '{"name":"changed"}');
    expect((await projectInputs(root, files, ['c'], signal))['lib/package.json']).not.toBe(binding['lib/package.json']);
    expect(await readFile(join(mirror.root, 'lib/package.json'), 'utf8')).toBe('{"name":"fixture"}');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it('rejects missing, stale or degraded native inputs and symlinked project metadata', async () => {
  const root = resolve(`.fixture-${randomUUID()}`);
  const files = ['a.c', 'b.c'];
  const db = join(root, 'compile_commands.json');
  const select = () => nativeDatabase(root, ['c'], files);
  await mkdir(root);
  try {
    for (const file of files) await writeFile(join(root, file), 'int f(void);');
    expect(select).toThrow(/usable compile_commands/);
    const first = { directory: root, file: 'a.c', arguments: ['cc', '-c', 'a.c'] };
    await writeFile(db, JSON.stringify([first, {
      directory: root, file: 'b.c', arguments: ['cc', '@missing.rsp', '-c', 'b.c'],
    }]));
    expect(select).toThrow(/incomplete/i);
    await writeFile(db, JSON.stringify([first, {
      directory: join(root, 'missing'), file: '../b.c', arguments: ['cc', '-c', '../b.c'],
    }]));
    expect(select).toThrow(/incomplete/i);
    await symlink(db, join(root, 'package.json'));
    await expect(projectInputs(root, files, ['c'], AbortSignal.timeout(5000))).rejects.toThrow(/invalid index input/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('indexes JavaScript, binds profiles and binary assets, and supplies only inclusive assigned lines', async () => {
  const dir = resolve(`.fixture-${randomUUID()}`);
  const target = join(dir, 'output');
  const spec = schema.parse({
    projectName: 'test',
    source: {
      path: dir, language: 'js', entryPoints: ['api.js'],
      buildProfiles: [{ name: 'base' }, { name: 'feature', defines: ['FEATURE'] }, { name: 'other', platform: 'unavailable' }],
      assets: [
        { path: 'verify.js', kind: 'oracle', role: 'reference' },
        { path: 'bytes.bin', role: 'deliverable', targetPath: 'assets/export.bin' },
      ],
    },
    target: { outputPath: target, language: 'go' },
    pipeline: { stateDir: join(dir, 'state'), assignedSourceChunkLines: 1 },
  });
  const signal = AbortSignal.timeout(25_000);
  const bytes = Buffer.from([0, 254, 255]);
  const active: Source[] = [];
  await mkdir(target, { recursive: true });
  try {
    await writeFile(join(dir, 'api.js'), 'export const a = 1;\r\nexport const b = 2;\r\nexport const c = 3;');
    await writeFile(join(dir, 'verify.js'), 'console.log("verify")');
    await writeFile(join(dir, 'bytes.bin'), bytes, { mode: 0o755 });
    expect(await probeSource(spec)).toEqual({ files: ['api.js'], indexers: ['scip-typescript'] });
    const first = await indexSource(spec, signal);
    active.push(first);
    expect(await readdir(dir)).not.toContain('tsconfig.json');
    expect(JSON.parse(sourceManifest(first)!)).toMatchObject({ profiles: ['base', 'feature'], executable: ['bytes.bin'] });
    const range = { path: 'api.js', start: 2, end: 2 };
    const [context] = JSON.parse(await first.context(first.files, [range]));
    expect(context.text).toBe('export const b = 2;\r\n');
    expect(context.symbols.map((symbol: string[]) => symbol[3])).toEqual(['b']);
    await expect(first.context(first.files, [{ ...range, end: 4 }])).rejects.toThrow(/outside/);
    spec.pipeline.assignedSourceInlineBytes = 1;
    const [chunked] = JSON.parse(await first.context(first.files, [{ ...range, end: 3 }]));
    expect(chunked.chunks).toEqual([range, { ...range, start: 3, end: 3 }]);
    const assets = deliverables(spec, ['go.mod']);
    expect(() => deliverables(spec, ['assets'])).toThrow(/conflicts/);
    expect(assets).toEqual([{ source: 'bytes.bin', target: 'assets/export.bin' }]);
    await writeFile(join(dir, 'bytes.bin'), 'modified');
    await copyAssets(first, assets, target, signal);
    const dest = join(target, assets[0].target);
    expect(await readFile(dest)).toEqual(bytes);
    expect((await stat(dest)).mode & 0o100).toBeTruthy();
    await copyAssets(first, assets, target, signal);
    await writeFile(dest, 'existing');
    await expect(copyAssets(first, assets, target, signal)).rejects.toThrow(/overwrite/);
    await rm(join(target, 'assets'), { recursive: true });
    await symlink(dir, join(target, 'assets'));
    await expect(copyAssets(first, assets, target, signal)).rejects.toThrow(/destination/);
    const second = await indexSource(spec, signal);
    active.push(second);
    expect(second.fingerprint).not.toBe(first.fingerprint);
  } finally {
    for (const indexed of active) await releaseSource(indexed);
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('reopens init and a corrected proposal, then freezes the verified scaffold atomically after interruption', async () => {
  const { database, migrate } = await import('../src/run.ts');
  const { open } = await import('../src/state/schema.ts');
  const { accepted, frozen, proposed } = await import('../src/state/facts.ts');
  const dir = resolve(`.fixture-${randomUUID()}`);
  const spec = schema.parse({
    projectName: 'freeze', source: { path: join(dir, 'source'), language: 'js' },
    target: { language: 'js', outputPath: join(dir, 'target') },
    pipeline: { stateDir: join(dir, 'state') },
  });
  const signal = AbortSignal.timeout(35_000);
  let count = 0;
  const dispatch: Dispatch = async (assignment, _env, ledger) => {
    expect(assignment.role).toBe('architect');
    const receipt = ledger.start('test', 'test', assignment.workId);
    count++;
    if (count > 1) expect(assignment.instructions).toContain('wrong.js');
    ledger.finish(receipt, { input: 1 });
    return result.parse({
      status: 'pass', summary: 'port', plan: {
        architecture: 'library', finalization: { tests: ['value.test.js'], documentation: ['README.md'] },
        obligations: [{ id: 'value', description: 'same result' }],
        units: [{ id: 'math', mode: 'serial', root: '.', contract: 'math', tasks: [{
          id: 'compute', paths: ['src/index.js'], sources: [count === 1 ? 'wrong.js' : 'api.js'],
          description: 'compute', obligations: ['value'],
        }] }],
      },
    });
  };
  const verify: Verify = async subject => {
    expect(subject.scope).toBe('scaffold');
    await stat(join(subject.cwd, 'src/index.js'));
    return [{ name: 'scaffold', passed: true, diagnostics: '', durationMs: 0 }];
  };
  await mkdir(spec.source.path, { recursive: true });
  try {
    const original = join(spec.source.path, 'api.js');
    await writeFile(original, 'export const api = 1;\n');
    await migrate(spec, 'run', 'init', signal, { dispatch, verify });
    expect(count).toBe(0);
    await migrate(spec, 'resume', 'plan', signal, { dispatch, verify });
    expect(count).toBe(2);
    await expect(migrate(spec, 'resume', 'skeleton', signal, {
      dispatch, verify: async () => { throw new Error('simulated verifier interruption'); },
    })).rejects.toThrow(/interruption/);
    {
      using db = open(database(spec), true);
      expect(proposed(db).plan.units[0].tasks[0].ranges).toBeUndefined();
      expect(accepted(db, 'skeleton')).toBeUndefined();
      expect(() => frozen(db)).toThrow(/applicable plan/);
    }
    await migrate(spec, 'resume', 'skeleton', signal, { dispatch, verify });
    {
      using db = open(database(spec), true);
      expect(accepted(db, 'skeleton')).toBeDefined();
      expect(frozen(db).plan.units[0].tasks[0].ranges).toEqual([{ path: 'api.js', start: 1, end: 1 }]);
    }
    await writeFile(original, 'export const api = 2;\n');
    await expect(migrate(spec, 'resume', 'skeleton', signal, { dispatch, verify })).rejects.toThrow(/source identity/i);
    expect(count).toBe(2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 40_000);
