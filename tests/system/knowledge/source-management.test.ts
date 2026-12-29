import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCodebase } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { canonical } from '../../../src/contracts.ts';
import {
  cleanupOrphans,
  readBoundFile,
  releaseSource,
  reuseSource,
  sourceManifest,
  sourceRetrieval,
} from '../../../src/knowledge/index.ts';
import { projectInputs } from '../../../src/knowledge/project.ts';
import { makeWritableRecursive, preservesPosixMode } from '../../../src/platform.ts';

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

async function seedReusableSource(root: string) {
  const sourceDir = join(root, 'source');
  const stateDir = join(root, 'state');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });

  const codeBytes = Buffer.from('export const answer = 42;\n', 'utf8');
  const refAssetBytes = Buffer.from('{"fixture":true}\n', 'utf8');
  const delivAssetBytes = Buffer.from('CREATE TABLE t (id INT);\n', 'utf8');

  await writeFile(join(sourceDir, 'index.ts'), codeBytes);
  await writeFile(join(sourceDir, 'data.json'), refAssetBytes);
  await writeFile(join(sourceDir, 'schema.sql'), delivAssetBytes);

  const spec = parseConfig({
    name: 'reuse-source-test',
    stateDir,
    source: {
      path: sourceDir,
      languages: ['typescript'],
      entryPoints: ['index.ts'],
      assets: [
        { path: 'data.json', role: 'reference' },
        { path: 'schema.sql', targetPath: 'db/schema.sql', role: 'deliverable', notes: 'keep schema' },
      ],
    },
    target: { path: join(root, 'target'), language: 'javascript' },
  }, root);

  const dbPath = join(stateDir, 'lore.db');
  const canonicalSource = await realpath(sourceDir);
  await indexCodebase({
    rootDir: canonicalSource,
    dbPath,
    exclude: ['data.json', 'schema.sql'],
    respectGitignore: false,
    runIndexers: false,
  });

  const structure = sha256(
    `${JSON.stringify(['index.ts', sha256(codeBytes), 1, false])}${JSON.stringify([0, 0, 0])}`,
  );
  const manifest = canonical({
    files: ['index.ts'],
    inputs: {
      'data.json': sha256(refAssetBytes),
      'index.ts': sha256(codeBytes),
      'schema.sql': sha256(delivAssetBytes),
    },
    lines: { 'index.ts': 1 },
    executable: [],
    structure,
  });
  return { spec, dbPath, binding: { manifest, fingerprint: sha256(manifest) } };
}

describe('knowledge source management', () => {
  it('handles out-of-tree compile_commands.json and sweeps orphan dirs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-knowledge-'));
    try {
      const stateDir = join(root, 'state');
      const cSource = join(root, 'c-src');
      const cSourceLink = join(root, 'c-src-link');
      const buildDir = join(root, 'build');
      const snapshotDir = join(root, 'snapshot');
      const mirrorDir = join(root, 'mirror');
      await mkdir(join(cSource, 'build'), { recursive: true });
      await mkdir(buildDir, { recursive: true });
      await mkdir(snapshotDir, { recursive: true });
      await mkdir(mirrorDir, { recursive: true });
      const canonicalCSrc = await realpath(cSource);
      const canonicalBuild = await realpath(buildDir);
      await symlink(canonicalCSrc, cSourceLink);
      const mainC = join(canonicalCSrc, 'main.c');
      await writeFile(mainC, 'int main(void) { return 0; }\n', 'utf8');
      await writeFile(join(snapshotDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
      await writeFile(
        join(canonicalCSrc, 'compile_commands.json'),
        JSON.stringify([{
          directory: join(root, 'missing-build'),
          file: mainC,
          arguments: ['clang', '-c', mainC],
        }]),
        'utf8',
      );
      await writeFile(
        join(canonicalCSrc, 'build', 'compile_commands.json'),
        JSON.stringify([{
          directory: canonicalBuild,
          file: join(cSourceLink, 'main.c'),
          arguments: ['clang', '-c', mainC],
        }]),
        'utf8',
      );

      const cSpec = parseConfig({
        name: 'out-of-tree-compdb',
        stateDir,
        source: { path: cSource, languages: ['c'] },
        target: { path: join(root, 'target-c'), language: 'rust' },
      }, root);
      await projectInputs(
        cSpec,
        canonicalCSrc,
        ['main.c'],
        ['c'],
        new AbortController().signal,
        { root: mirrorDir, snapshot: snapshotDir },
        [],
        { indexerArgs: { c: ['--compdb-path={compdb}', '--index-output-path={output}'] } },
      );

      const mirroredCompdb = JSON.parse(await readFile(join(mirrorDir, 'compile_commands.json'), 'utf8'));
      expect(mirroredCompdb).toEqual([{
        directory: mirrorDir,
        file: join(mirrorDir, 'main.c'),
        arguments: ['clang', '-c', join(mirrorDir, 'main.c')],
      }]);

      await mkdir(join(stateDir, 'source-orphan'), { recursive: true });
      await mkdir(join(stateDir, 'raa-input-orphan'), { recursive: true });
      await mkdir(join(stateDir, 'raa-stage-orphan'), { recursive: true });
      await mkdir(join(stateDir, 'sandbox', 'agent-cache-orphan'), { recursive: true });
      await mkdir(join(stateDir, 'sandbox', 'shared-cache'), { recursive: true });
      await mkdir(join(stateDir, 'checks', 'check-orphan'), { recursive: true });

      await cleanupOrphans(stateDir);

      expect(existsSync(join(stateDir, 'source-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'raa-input-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'raa-stage-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'sandbox', 'agent-cache-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'sandbox', 'shared-cache'))).toBe(true);
      expect(existsSync(join(stateDir, 'checks', 'check-orphan'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses lazy clusterGraph, unitGraph, and bound assets on reuseSource without duplicating assets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-reuse-assets-'));
    try {
      const { spec, binding } = await seedReusableSource(root);
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();

      const graph = await source!.clusterGraph();
      expect(graph.totalFiles).toBe(1);
      expect(graph.clusters.map(c => c.id)).toEqual(['index.ts']);
      expect(graph.entryPoints).toEqual(['index.ts']);
      expect(graph.fileDeclarations).toEqual({ 'index.ts': [] });

      const unitGraph = await source!.unitGraph(['index.ts']);
      expect(unitGraph.files).toEqual({ 'index.ts': 1 });
      expect(unitGraph.entryPoints).toEqual(['index.ts']);

      expect(sourceManifest(source!)).toBe(binding.manifest);
      expect(sourceRetrieval(source!)).toBeDefined();
      const asset = await readBoundFile(source!, 'schema.sql', signal);
      expect(asset.bytes.toString('utf8')).toBe('CREATE TABLE t (id INT);\n');

      await releaseSource(source!);
      expect(sourceManifest(source!)).toBeUndefined();
      expect(sourceRetrieval(source!)).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('falls back cleanly to null in reuseSource when lore.db is corrupt or unreadable', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-corrupt-lore-'));
    try {
      const { spec, dbPath, binding } = await seedReusableSource(root);
      const signal = new AbortController().signal;

      const validBytes = await readFile(dbPath);
      const corrupted = Buffer.from(validBytes);
      corrupted.fill(0xff, 100, Math.min(corrupted.length, 4096));
      await writeFile(dbPath, corrupted);
      expect(await reuseSource(spec, binding, signal)).toBeNull();

      await writeFile(dbPath, 'not a sqlite database', 'utf8');
      expect(await reuseSource(spec, binding, signal)).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('parses command-string compdb entries and rejects missing response files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-compdb-'));
    try {
      const cSource = join(root, 'c-src');
      const snapshotDir = join(root, 'snapshot');
      const mirrorDir = join(root, 'mirror');
      await mkdir(cSource, { recursive: true });
      await mkdir(snapshotDir, { recursive: true });
      await mkdir(mirrorDir, { recursive: true });
      const canonicalCSrc = await realpath(cSource);
      const mainC = join(canonicalCSrc, 'main.c');
      await writeFile(mainC, 'int main(void) { return 0; }\n', 'utf8');
      await writeFile(join(snapshotDir, 'main.c'), 'int main(void) { return 0; }\n', 'utf8');
      await writeFile(join(canonicalCSrc, 'flags.rsp'), '-Wall\n', 'utf8');
      await writeFile(
        join(canonicalCSrc, 'compile_commands.json'),
        JSON.stringify([{
          directory: canonicalCSrc,
          file: mainC,
          command: `clang -DMSG="hello world" @flags.rsp -c ${mainC}`,
        }]),
        'utf8',
      );

      const cSpec = parseConfig({
        name: 'cmd-compdb',
        stateDir: join(root, 'state'),
        source: { path: cSource, languages: ['c'] },
        target: { path: join(root, 'target'), language: 'rust' },
      }, root);
      await projectInputs(
        cSpec,
        canonicalCSrc,
        ['main.c'],
        ['c'],
        new AbortController().signal,
        { root: mirrorDir, snapshot: snapshotDir },
      );

      const mirrored = JSON.parse(await readFile(join(mirrorDir, 'compile_commands.json'), 'utf8'));
      expect(mirrored).toEqual([{
        directory: mirrorDir,
        file: join(mirrorDir, 'main.c'),
        arguments: ['clang', '-DMSG=hello world', '@flags.rsp', '-c', join(mirrorDir, 'main.c')],
      }]);

      await writeFile(
        join(canonicalCSrc, 'compile_commands.json'),
        JSON.stringify([{
          directory: canonicalCSrc,
          file: mainC,
          arguments: ['clang', '@missing.rsp', '-c', mainC],
        }]),
        'utf8',
      );
      await expect(projectInputs(
        cSpec,
        canonicalCSrc,
        ['main.c'],
        ['c'],
        new AbortController().signal,
        { root: join(root, 'mirror-bad'), snapshot: snapshotDir },
      )).rejects.toThrow(/Incomplete SCIP compilation database/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('captures multi-directory snapshots in parallel with isolated permissions, fast-fails on drift, and projects read-only snapshots', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-parallel-snap-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      const mirrorDir = join(root, 'mirror');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(mirrorDir, { recursive: true });

      const files: string[] = [];
      const inputs: Record<string, string> = {};
      const lines: Record<string, number> = {};
      const executable: string[] = [];

      for (let i = 0; i < 40; i++) {
        const rel = `pkg-${i % 5}/sub-${i % 3}/mod-${i}.ts`;
        const body = `export const n${i} = ${i};\nexport function f${i}() { return n${i}; }\n`;
        const full = join(sourceDir, rel);
        await mkdir(join(sourceDir, `pkg-${i % 5}/sub-${i % 3}`), { recursive: true });
        const mode = i % 10 === 0 ? 0o755 : 0o644;
        await writeFile(full, body, { mode });
        if (preservesPosixMode()) await chmod(full, mode);
        files.push(rel);
        inputs[rel] = sha256(body);
        lines[rel] = 2;
        if (preservesPosixMode() && (mode & 0o111) !== 0) executable.push(rel);
      }
      files.sort();
      executable.sort();

      await writeFile(join(sourceDir, 'package.json'), '{"name":"multi"}\n', { mode: 0o644 });
      await writeFile(join(sourceDir, 'README.md'), 'context file\n', { mode: 0o644 });
      const assetBody = 'fixture-data\n';
      await writeFile(join(sourceDir, 'fixture.txt'), assetBody, { mode: 0o644 });
      inputs['fixture.txt'] = sha256(assetBody);

      const spec = parseConfig({
        name: 'parallel-snap',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: [files[0]!],
          assets: [{ path: 'fixture.txt', role: 'reference' }],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const dbPath = join(stateDir, 'lore.db');
      const canonicalSource = await realpath(sourceDir);
      await indexCodebase({
        rootDir: canonicalSource,
        dbPath,
        exclude: ['fixture.txt'],
        respectGitignore: false,
        runIndexers: false,
      });

      const hash = createHash('sha256');
      for (const file of files) {
        hash.update(JSON.stringify([file, inputs[file], 2, false]));
      }
      hash.update(JSON.stringify([0, 0, 0]));
      const manifest = canonical({
        files,
        inputs,
        lines,
        executable,
        structure: hash.digest('hex'),
      });
      const binding = { manifest, fingerprint: sha256(manifest) };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      expect(source!.files).toEqual(files);
      expect(source!.lines.get(files[0]!)).toBe(2);

      const sampleCode = join(sourceDir, files[0]!);
      const sampleSnap = join(source!.root, files[0]!);
      if (preservesPosixMode()) {
        expect((await stat(sampleCode)).mode & 0o777).toBe(0o755);
        expect((await stat(sampleSnap)).mode & 0o777).toBe(0o500);
        const nonExec = files.find(f => !executable.includes(f))!;
        expect((await stat(join(sourceDir, nonExec))).mode & 0o777).toBe(0o644);
        expect((await stat(join(source!.root, nonExec))).mode & 0o777).toBe(0o400);
      }

      await projectInputs(
        spec,
        canonicalSource,
        files,
        ['typescript'],
        signal,
        { root: mirrorDir, snapshot: source!.root },
        ['fixture.txt'],
      );
      expect(await readFile(join(mirrorDir, files[0]!), 'utf8')).toContain('export const');
      expect(await readFile(join(mirrorDir, 'package.json'), 'utf8')).toBe('{"name":"multi"}\n');
      expect(await readFile(join(mirrorDir, 'README.md'), 'utf8')).toBe('context file\n');

      await writeFile(join(sourceDir, files[0]!), 'export const mutated = true;\n', 'utf8');
      const bound = await readBoundFile(source!, files[0]!, signal);
      expect(bound.bytes.toString('utf8')).not.toContain('mutated');

      await releaseSource(source!);

      expect(await reuseSource(spec, binding, signal)).toBeNull();
      const stateEntries = await readdir(stateDir);
      expect(stateEntries.filter(name => name.startsWith('source-'))).toEqual([]);

      if (preservesPosixMode()) {
        const originalFirst = await readFile(join(mirrorDir, files[0]!), 'utf8');
        await writeFile(join(sourceDir, files[0]!), originalFirst, 'utf8');
        await chmod(join(sourceDir, files[0]!), 0o644);
        expect(await reuseSource(spec, binding, signal)).toBeNull();
        const afterModeDrift = await readdir(stateDir);
        expect(afterModeDrift.filter(name => name.startsWith('source-'))).toEqual([]);
      }
    } finally {
      await makeWritableRecursive(root);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('streams >1 MiB UTF-8 code and binary assets accurately and cleans up orphans on abort', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-stream-snap-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      await mkdir(sourceDir, { recursive: true });
      await mkdir(stateDir, { recursive: true });

      const emojiLine = `export const msg = "${'🚀'.repeat(40)}";\n`;
      const repeatCount = Math.ceil(1_150_000 / Buffer.byteLength(emojiLine, 'utf8'));
      const largeCode = Buffer.from(emojiLine.repeat(repeatCount), 'utf8');
      const largeAsset = Buffer.alloc(1_100_000, 0xfe);
      await writeFile(join(sourceDir, 'large.ts'), largeCode);
      await writeFile(join(sourceDir, 'blob.bin'), largeAsset);

      const spec = parseConfig({
        name: 'stream-snap',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['large.ts'],
          assets: [{ path: 'blob.bin', role: 'reference' }],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const dbPath = join(stateDir, 'lore.db');
      const canonicalSource = await realpath(sourceDir);
      await indexCodebase({
        rootDir: canonicalSource,
        dbPath,
        exclude: ['blob.bin'],
        respectGitignore: false,
        runIndexers: false,
      });

      const structure = sha256(
        `${JSON.stringify(['large.ts', sha256(largeCode), repeatCount, false])}${JSON.stringify([0, 0, 0])}`,
      );
      const manifest = canonical({
        files: ['large.ts'],
        inputs: {
          'blob.bin': sha256(largeAsset),
          'large.ts': sha256(largeCode),
        },
        lines: { 'large.ts': repeatCount },
        executable: [],
        structure,
      });
      const binding = { manifest, fingerprint: sha256(manifest) };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      expect(source!.lines.get('large.ts')).toBe(repeatCount);
      const boundAsset = await readBoundFile(source!, 'blob.bin', signal);
      expect(boundAsset.bytes.length).toBe(largeAsset.length);
      await releaseSource(source!);

      const aborted = new AbortController();
      aborted.abort(new Error('user-cancel'));
      await expect(reuseSource(spec, binding, aborted.signal)).rejects.toThrow('user-cancel');
      expect((await readdir(stateDir)).filter(name => name.startsWith('source-'))).toEqual([]);
    } finally {
      await makeWritableRecursive(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});
