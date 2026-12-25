import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { Source } from '../../../src/contracts.ts';
import { copyAssets, deliverables } from '../../../src/knowledge/assets.ts';
import { indexSource, probeSource, releaseSource, reuseSource, sourceManifest, sourceRetrieval, validatePlan } from '../../../src/knowledge/index.ts';
import { preservesPosixMode } from '../../../src/platform.ts';
import { binding, schema } from '../../../src/spec.ts';
import { config, plan } from '../../shared/knowledge.ts';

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
    expect(JSON.parse(first.overview).seams).toEqual([
      expect.objectContaining({ id: expect.any(String), from: 'lib/a.ts', to: 'b.ts', lines: [2] }),
    ]);
    expect(first.overview).not.toContain(dir);
    expect((await stat(first.root)).mode & 0o222).toBe(0);
    expect((await stat(join(first.root, 'lib/a.ts'))).mode & 0o222).toBe(0);
    expect(await readFile(join(first.root, 'data.bin'))).toEqual(Buffer.from([0, 255]));
    await expect(first.context(['ignored.ts'])).rejects.toThrow(/unknown/i);
    const [context] = JSON.parse(await first.context(['lib/a.ts']));
    expect(context).toEqual({ file: 'lib/a.ts', lines: 2, ranges: [{ path: 'lib/a.ts', start: 1, end: 2 }], text });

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
    const savedManifest = sourceManifest(second)!;
    const savedRetrieval = sourceRetrieval(second);
    const savedOverview = second.overview;
    const savedFiles = second.files;
    const savedContext = await second.context(['lib/a.ts']);
    await releaseSource(second);
    const reused = await reuseSource(spec, { fingerprint: second.fingerprint, manifest: savedManifest }, signal);
    expect(reused).not.toBeNull();
    indexed.push(reused!);
    expect(reused!.fingerprint).toBe(second.fingerprint);
    expect(reused!.files).toEqual(savedFiles);
    expect(reused!.overview).toBe(savedOverview);
    expect(sourceManifest(reused!)).toBe(savedManifest);
    expect(sourceRetrieval(reused!)).toEqual(savedRetrieval);
    expect(await reused!.context(['lib/a.ts'])).toBe(savedContext);
    expect(validatePlan(spec, reused!, input)).toEqual(split);
    await releaseSource(reused!);
    await expect(stat(reused!.root)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(spec.pipeline.stateDir)).toContain('lore.db');
    await writeFile(join(dir, 'lib/a.ts'), text.replaceAll('\r\n', '\n'));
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
});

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
    pipeline: { stateDir: join(dir, 'state') },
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
    expect(JSON.parse(sourceManifest(first)!)).toMatchObject({
      profiles: ['base', 'feature'],
      executable: preservesPosixMode() ? ['bytes.bin'] : [],
    });
    const range = { path: 'api.js', start: 2, end: 2 };
    const [context] = JSON.parse(await first.context(first.files, [range]));
    expect(context.text).toBe('export const b = 2;\r\n');
    expect(context.ranges).toEqual([range]);
    await expect(first.context(first.files, [{ ...range, end: 4 }])).rejects.toThrow(/outside/);
    const [remaining] = JSON.parse(await first.context(first.files, [{ ...range, end: 3 }]));
    expect(remaining.text).toBe('export const b = 2;\r\nexport const c = 3;');
    const assets = deliverables(spec);
    expect(() => deliverables({
      ...spec,
      source: {
        ...spec.source,
        assets: [
          ...spec.source.assets,
          { path: 'other.bin', targetPath: 'assets', kind: 'asset', role: 'deliverable' },
        ],
      },
    })).toThrow(/conflicts/);
    expect(assets).toEqual([{ source: 'bytes.bin', target: 'assets/export.bin' }]);
    await writeFile(join(dir, 'bytes.bin'), 'modified');
    await copyAssets(first, assets, target, signal);
    const dest = join(target, assets[0].target);
    expect(await readFile(dest)).toEqual(bytes);
    if (preservesPosixMode()) expect((await stat(dest)).mode & 0o100).toBeTruthy();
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
});
