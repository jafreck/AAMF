import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCodebase, openLore } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { canonical } from '../../../src/contracts.ts';
import {
  cleanupOrphans,
  indexSource,
  readBoundFile,
  releaseSource,
  reuseSource,
  sourceManifest,
  sourceRetrieval,
} from '../../../src/knowledge/index.ts';
import { projectInputs } from '../../../src/knowledge/project.ts';
import { containsPath } from '../../../src/platform.ts';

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

  const lore = openLore(dbPath);
  let structure: string;
  try {
    const status = lore.status();
    const record = lore.listFiles().find(file => file.path === 'index.ts')!;
    structure = createHash('sha256')
      .update(JSON.stringify(['index.ts', record.hash, record.lineCount, record.scipIndexed]))
      .update(JSON.stringify([status.symbols, status.edges, status.imports]))
      .digest('hex');
  } finally {
    lore.close();
  }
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

  it('reuses lazy Source queries and bound assets on reuseSource without duplicating assets in clusterGraph', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-reuse-assets-'));
    try {
      const { spec, binding } = await seedReusableSource(root);
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();

      const graph = await source!.clusterGraph();
      expect('assets' in graph).toBe(false);
      expect(graph.totalFiles).toBe(1);
      expect(graph.clusters.map(c => c.sampleFiles)).toEqual([['index.ts']]);
      expect(graph.entryPoints).toEqual(['index.ts']);
      expect(graph.fileDeclarations).toEqual({ 'index.ts': [] });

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

  it('indexes .h, .inl, and .ipp headers under cpp while excluding .c files with Lore 0.11.0', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-lore-cpp-'));
    try {
      const sourceDir = join(root, 'source');
      const dbPath = join(root, 'lore.db');
      await mkdir(join(sourceDir, 'include'), { recursive: true });
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'include', 'angle.h'), 'int angle(void);\n', 'utf8');
      await writeFile(join(sourceDir, 'include', 'inline.inl'), 'inline int one() { return 1; }\n', 'utf8');
      await writeFile(join(sourceDir, 'include', 'detail.ipp'), 'template <typename T> T id(T x) { return x; }\n', 'utf8');
      await writeFile(join(sourceDir, 'src', 'angle.cpp'), '#include "angle.h"\nint angle() { return 0; }\n', 'utf8');
      await writeFile(join(sourceDir, 'src', 'legacy.c'), 'int legacy(void) { return 0; }\n', 'utf8');

      await indexCodebase({
        rootDir: await realpath(sourceDir),
        dbPath,
        languages: ['cpp'],
        respectGitignore: false,
        runIndexers: false,
      });

      const lore = openLore(dbPath);
      try {
        expect(lore.listFiles().map(file => file.path)).toEqual([
          'include/angle.h',
          'include/detail.ipp',
          'include/inline.inl',
          'src/angle.cpp',
        ]);
      } finally {
        lore.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('stages the SCIP indexing project mirror outside stateDir and cleans it up immediately', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-index-mirror-'));
    try {
      const enclosing = join(root, 'enclosing-worktree');
      const sourceDir = join(enclosing, 'source');
      const stateDir = join(enclosing, 'state');
      await mkdir(sourceDir, { recursive: true });
      await writeFile(join(enclosing, '.git'), 'gitdir: /nonexistent/worktree\n', 'utf8');
      await writeFile(join(sourceDir, 'index.ts'), 'export function answer(): number { return 42; }\n', 'utf8');
      await writeFile(
        join(sourceDir, 'tsconfig.json'),
        JSON.stringify({ compilerOptions: { target: 'es2022', module: 'esnext', strict: true } }),
        'utf8',
      );
      await writeFile(join(sourceDir, 'package.json'), JSON.stringify({ name: 'mirror-test', type: 'module' }), 'utf8');

      const spec = parseConfig({
        name: 'index-mirror-isolation',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['index.ts'],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const source = await indexSource(spec, new AbortController().signal);
      try {
        const canonicalState = await realpath(stateDir);
        const lore = openLore(join(canonicalState, 'lore.db'));
        try {
          const indexedRoot = lore.status().rootDir!;
          expect(containsPath(canonicalState, indexedRoot)).toBe(false);
          expect(containsPath(await realpath(enclosing), indexedRoot)).toBe(false);
          expect(existsSync(indexedRoot)).toBe(false);
        } finally {
          lore.close();
        }
      } finally {
        await releaseSource(source);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
