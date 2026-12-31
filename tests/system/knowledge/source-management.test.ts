import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { indexCodebase, openLore, resolveExecutable } from '@jafreck/lore';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import { canonical } from '../../../src/contracts.ts';
import { copyAssets, deliverables } from '../../../src/knowledge/assets.ts';
import {
  cleanupOrphans,
  indexSource,
  loreStructuralDigest,
  probeSource,
  readLoreCommunityGraph,
  reuseSource,
  SourceIdentityChangedError,
  validatePlan,
} from '../../../src/knowledge/index.ts';
import { projectInputs } from '../../../src/knowledge/project.ts';
import { containsPath, ensureDirectories, makeWritableRecursive, removeTree } from '../../../src/fs.ts';
import { preservesPosixMode } from '../../../src/platform.ts';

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

  const inputs = {
    'data.json': sha256(refAssetBytes),
    'index.ts': sha256(codeBytes),
    'schema.sql': sha256(delivAssetBytes),
  };
  const lore = openLore(dbPath);
  let structure: string;
  try {
    structure = loreStructuralDigest(lore, ['index.ts'], new Map(Object.entries(inputs))).structure;
  } finally {
    lore.close();
  }
  const manifest = canonical({
    files: ['index.ts'],
    inputs,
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
      await mkdir(join(stateDir, 'snapshots', 'stale-fingerprint'), { recursive: true });
      await mkdir(join(stateDir, 'snapshots', 'active-fingerprint'), { recursive: true });
      await mkdir(join(stateDir, 'sandbox', 'agent-cache-orphan'), { recursive: true });
      await mkdir(join(stateDir, 'sandbox', 'shared-cache'), { recursive: true });
      await mkdir(join(stateDir, 'checks', 'check-orphan'), { recursive: true });

      await cleanupOrphans(stateDir, 'active-fingerprint');

      expect(existsSync(join(stateDir, 'source-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'raa-input-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'raa-stage-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'snapshots', 'stale-fingerprint'))).toBe(false);
      expect(existsSync(join(stateDir, 'snapshots', 'active-fingerprint'))).toBe(true);
      expect(existsSync(join(stateDir, 'sandbox', 'agent-cache-orphan'))).toBe(false);
      expect(existsSync(join(stateDir, 'sandbox', 'shared-cache'))).toBe(true);
      expect(existsSync(join(stateDir, 'checks', 'check-orphan'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses lazy Lore queries and bound assets on reuseSource', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-reuse-assets-'));
    try {
      const { spec, binding } = await seedReusableSource(root);
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();

      expect(source!.lines.get('index.ts')).toBe(1);
      const graph = source!.communityGraph();
      expect(graph.totals.files).toBe(1);
      expect(graph.nodes).toHaveLength(1);
      const resolved = source!.resolveCommunity(graph.nodes[0]!.id);
      expect(resolved.wholeFiles).toEqual(['index.ts']);

      expect(source!.active).toBe(true);
      expect(source!.manifest).toBe(binding.manifest);
      expect(source!.retrieval).toBeDefined();
      const asset = await source!.readFile('schema.sql', signal);
      expect(asset.bytes.toString('utf8')).toBe('CREATE TABLE t (id INT);\n');

      await source!.release();
      expect(source!.active).toBe(false);
      await expect(source!.readFile('schema.sql', signal)).rejects.toThrow(/Source snapshot released/);
      expect(() => source!.communityGraph()).toThrow(/Source snapshot released/);
      expect(() => validatePlan(spec, source!, { architecture: 'a', units: [], skippedSources: [] })).toThrow(
        /Source snapshot released/,
      );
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
        await source.release();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('preserves source.exclude in mirror while pruning source.indexing.exclude, VCS, nested, and conflict excludes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-mirror-exclude-'));
    try {
      const cSource = join(root, 'c-src');
      const snapshotDir = join(root, 'snapshot');
      const mirrorDir = join(root, 'mirror');
      await mkdir(join(cSource, 'libarchive/test'), { recursive: true });
      await mkdir(join(cSource, 'cat/test'), { recursive: true });
      await mkdir(join(cSource, 'build/cmake'), { recursive: true });
      await mkdir(join(cSource, 'builddir'), { recursive: true });
      await mkdir(join(cSource, '.hg'), { recursive: true });
      await mkdir(join(cSource, '.lore'), { recursive: true });
      await mkdir(join(cSource, 'state'), { recursive: true });
      await mkdir(join(cSource, 'target'), { recursive: true });
      await mkdir(join(snapshotDir, 'libarchive'), { recursive: true });
      await mkdir(mirrorDir, { recursive: true });

      const archiveC = 'int archive_read(void) { return 0; }\n';
      await writeFile(join(cSource, 'libarchive/archive.c'), archiveC, 'utf8');
      await writeFile(join(snapshotDir, 'libarchive/archive.c'), archiveC, 'utf8');
      await writeFile(join(cSource, 'CMakeLists.txt'), 'add_subdirectory(libarchive)\nadd_subdirectory(cat)\n', 'utf8');
      await writeFile(join(cSource, 'libarchive/CMakeLists.txt'), 'add_subdirectory(test)\n', 'utf8');
      await writeFile(join(cSource, 'libarchive/test/CMakeLists.txt'), 'if(ENABLE_TEST)\nendif()\n', 'utf8');
      await writeFile(join(cSource, 'cat/CMakeLists.txt'), 'add_subdirectory(test)\n', 'utf8');
      await writeFile(join(cSource, 'cat/test/CMakeLists.txt'), 'if(ENABLE_TEST)\nendif()\n', 'utf8');
      await writeFile(join(cSource, 'build/version'), '3.8.12\n', 'utf8');
      await writeFile(join(cSource, 'build/cmake/helpers.cmake'), 'set(HELPER 1)\n', 'utf8');
      await writeFile(join(cSource, 'builddir/out.o'), 'obj\n', 'utf8');
      await writeFile(join(cSource, '.git'), 'gitdir: /nonexistent/worktree\n', 'utf8');
      await writeFile(join(cSource, '.hg/dirstate'), 'hg\n', 'utf8');
      await writeFile(join(cSource, '.lore/cache.db'), 'lore\n', 'utf8');
      await writeFile(join(cSource, 'state/lore.db'), 'state\n', 'utf8');
      await writeFile(join(cSource, 'target/Cargo.toml'), '[workspace]\n', 'utf8');

      const cSpec = parseConfig({
        name: 'libarchive-mirror-test',
        stateDir: join(cSource, 'state'),
        source: {
          path: cSource,
          languages: ['c'],
          exclude: ['.git', 'libarchive/test', 'cat/test'],
        },
        target: { path: join(cSource, 'target'), language: 'rust' },
      }, root);
      const indexerArgs = { c: ['-c', 'cmake -S "$PWD"', 'sh', '{output}'] };

      await projectInputs(
        cSpec,
        await realpath(cSource),
        ['libarchive/archive.c'],
        ['c'],
        new AbortController().signal,
        { root: mirrorDir, snapshot: snapshotDir },
        ['state', 'state/**', 'target', 'target/**'],
        { indexerArgs, explicitIndexing: true },
      );

      expect(await readFile(join(mirrorDir, 'libarchive/test/CMakeLists.txt'), 'utf8')).toContain('ENABLE_TEST');
      expect(await readFile(join(mirrorDir, 'cat/test/CMakeLists.txt'), 'utf8')).toContain('ENABLE_TEST');
      expect(await readFile(join(mirrorDir, 'build/version'), 'utf8')).toBe('3.8.12\n');
      expect(await readFile(join(mirrorDir, 'build/cmake/helpers.cmake'), 'utf8')).toContain('HELPER');
      expect(existsSync(join(mirrorDir, '.git'))).toBe(false);
      expect(existsSync(join(mirrorDir, '.hg/dirstate'))).toBe(false);
      expect(existsSync(join(mirrorDir, '.lore/cache.db'))).toBe(false);
      expect(existsSync(join(mirrorDir, 'state/lore.db'))).toBe(false);
      expect(existsSync(join(mirrorDir, 'target/Cargo.toml'))).toBe(false);

      const prunedSpec = parseConfig({
        name: 'libarchive-mirror-pruned-test',
        stateDir: join(cSource, 'state'),
        source: {
          path: cSource,
          languages: ['c'],
          exclude: ['.git', 'libarchive/test', 'cat/test'],
          indexing: {
            exclude: ['build', 'builddir'],
          },
        },
        target: { path: join(cSource, 'target'), language: 'rust' },
      }, root);
      const prunedMirror = join(root, 'mirror-pruned');
      await mkdir(prunedMirror, { recursive: true });
      await projectInputs(
        prunedSpec,
        await realpath(cSource),
        ['libarchive/archive.c'],
        ['c'],
        new AbortController().signal,
        { root: prunedMirror, snapshot: snapshotDir },
        ['state', 'state/**', 'target', 'target/**'],
        { indexerArgs, explicitIndexing: true },
      );
      expect(existsSync(join(prunedMirror, 'libarchive/test/CMakeLists.txt'))).toBe(true);
      expect(existsSync(join(prunedMirror, 'build/version'))).toBe(false);
      expect(existsSync(join(prunedMirror, 'build/cmake/helpers.cmake'))).toBe(false);
      expect(existsSync(join(prunedMirror, 'builddir/out.o'))).toBe(false);

      const javaSource = join(root, 'java-src');
      const javaSnapshot = join(root, 'java-snapshot');
      const javaMirror = join(root, 'java-mirror');
      await mkdir(join(javaSource, 'src/main/java'), { recursive: true });
      await mkdir(join(javaSnapshot, 'src/main/java'), { recursive: true });
      await mkdir(javaMirror, { recursive: true });
      await writeFile(join(javaSource, 'src/main/java/App.java'), 'class App {}\n', 'utf8');
      await writeFile(join(javaSnapshot, 'src/main/java/App.java'), 'class App {}\n', 'utf8');
      await writeFile(join(javaSource, 'pom.xml'), '<project/>\n', 'utf8');
      await writeFile(join(javaSource, 'build.gradle'), 'plugins {}\n', 'utf8');

      const javaSpec = parseConfig({
        name: 'java-conflict-test',
        stateDir: join(root, 'java-state'),
        source: { path: javaSource, languages: ['java'] },
        target: { path: join(root, 'java-target'), language: 'rust' },
      }, root);
      await projectInputs(
        javaSpec,
        await realpath(javaSource),
        ['src/main/java/App.java'],
        ['java'],
        new AbortController().signal,
        { root: javaMirror, snapshot: javaSnapshot },
      );
      expect(existsSync(join(javaMirror, 'pom.xml'))).toBe(true);
      expect(existsSync(join(javaMirror, 'build.gradle'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps source.exclude available to indexers while omitting source.indexing.exclude and nested state from mirror and Lore DB', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-index-excluded-dir-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(sourceDir, 'state');
      const scipTs = resolveExecutable('scip-typescript');
      expect(scipTs).toBeTruthy();

      await mkdir(join(sourceDir, 'src/test'), { recursive: true });
      await mkdir(join(sourceDir, 'tmp-build'), { recursive: true });
      await writeFile(join(sourceDir, 'tsconfig.json'), '{"include":["src/lib.ts"]}\n', 'utf8');
      await writeFile(join(sourceDir, 'src/lib.ts'), 'export function greet(): string { return "hi"; }\n', 'utf8');
      await writeFile(join(sourceDir, 'src/test/CMakeLists.txt'), 'if(ENABLE_TEST)\nendif()\n', 'utf8');
      await writeFile(join(sourceDir, 'src/test/lib.test.ts'), 'export const excluded = 1;\n', 'utf8');
      await writeFile(join(sourceDir, 'tmp-build/generated.ts'), 'export const artifact = 1;\n', 'utf8');

      const wrapperScript = [
        'const fs = require("node:fs");',
        'const cp = require("node:child_process");',
        'if (!fs.existsSync("src/test/CMakeLists.txt")) process.exit(2);',
        'if (fs.existsSync("tmp-build")) process.exit(3);',
        'if (fs.existsSync("state")) process.exit(4);',
        'const res = cp.spawnSync(process.argv[1], ["index", "--output", process.argv[2]], { stdio: "inherit" });',
        'process.exit(res.status ?? 1);',
      ].join(' ');

      const spec = parseConfig({
        name: 'excluded-subdir-index-test',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          exclude: ['.git', 'src/test'],
          indexing: {
            exclude: ['tmp-build'],
            indexers: {
              typescript: {
                command: process.execPath,
                args: ['-e', wrapperScript, scipTs!, '{output}'],
              },
            },
          },
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const source = await indexSource(spec, new AbortController().signal);
      try {
        expect(source.files).toEqual(['src/lib.ts']);
        const lore = openLore(join(stateDir, 'lore.db'));
        try {
          expect(lore.listFiles().map(file => file.path)).toEqual(['src/lib.ts']);
        } finally {
          lore.close();
        }
      } finally {
        await source.release();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('exercises unitGraph, fileGraph, symbolEdgesFor, and range-aware partialFiles ownership over a SCIP-indexed split file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-split-graph-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'tsconfig.json'), '{"include":["src/**/*.ts"]}\n', 'utf8');
      await writeFile(
        join(sourceDir, 'src/order-helper.ts'),
        'export function tax(n: number): number { return n * 2; }\n',
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'src/auth-helper.ts'),
        'export function hash(s: string): string { return s + "!"; }\n',
        'utf8',
      );
      await writeFile(
        join(sourceDir, 'src/god.ts'),
        [
          'import { tax } from "./order-helper";',
          'import { hash } from "./auth-helper";',
          'export function orderTotal(x: number): number {',
          '  return tax(x) + orderBonus(x);',
          '}',
          'export function orderBonus(x: number): number {',
          '  return tax(x);',
          '}',
          'export function authToken(s: string): string {',
          '  return hash(s) + authSalt(s);',
          '}',
          'export function authSalt(s: string): string {',
          '  return hash(s);',
          '}',
        ].join('\n') + '\n',
        'utf8',
      );

      const spec = parseConfig({
        name: 'split-graph-test',
        stateDir,
        source: { path: sourceDir, languages: ['typescript'], entryPoints: ['src/god.ts'] },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const source = await indexSource(spec, new AbortController().signal);
      try {
        const fg = source.fileGraph();
        expect(fg.some(e => e.sourceFile === 'src/god.ts' && e.targetFile === 'src/order-helper.ts')).toBe(true);
        expect(fg.some(e => e.sourceFile === 'src/god.ts' && e.targetFile === 'src/auth-helper.ts')).toBe(true);

        const symEdges = source.symbolEdgesFor(['src/god.ts']);
        expect(symEdges.some(e => e.fromFile === 'src/god.ts' && e.toFile === 'src/order-helper.ts' && e.name === 'tax')).toBe(true);
        expect(symEdges.some(e => e.fromFile === 'src/god.ts' && e.toFile === 'src/auth-helper.ts' && e.name === 'hash')).toBe(true);
        expect(symEdges.every(e => e.fromLine >= 1 && e.toStartLine >= 1 && e.toEndLine >= e.toStartLine)).toBe(true);

        const orderUnitGraph = source.unitGraph(
          ['src/god.ts', 'src/order-helper.ts'],
          [{ path: 'src/god.ts', start: 3, end: 8 }],
        );
        const godNode = orderUnitGraph.files.find(f => f.file === 'src/god.ts');
        expect(godNode?.declarations?.map(d => d.name).sort()).toEqual(['orderBonus', 'orderTotal']);
        expect(orderUnitGraph.internalEdges.some(e => e.sourceFile === 'src/god.ts' && e.targetFile === 'src/order-helper.ts')).toBe(true);
        expect(orderUnitGraph.boundaryEdges.some(e => e.sourceFile === 'src/god.ts' && e.targetFile === 'src/auth-helper.ts')).toBe(true);

        const tinyBudgetGraph = source.unitGraph(
          ['src/god.ts', 'src/order-helper.ts'],
          undefined,
          { maxDeclarationBytes: 180 },
        );
        expect(tinyBudgetGraph.files.find(f => f.file === 'src/god.ts')?.declarations).toBeUndefined();
        expect(tinyBudgetGraph.files.find(f => f.file === 'src/order-helper.ts')?.declarations?.map(d => d.name)).toEqual(['tax']);

        const unboundedGraph = source.unitGraph(['src/god.ts'], undefined, { maxDeclarationBytes: Number.POSITIVE_INFINITY });
        expect(unboundedGraph.files[0]?.declarations?.map(d => d.name).sort()).toEqual([
          'authSalt',
          'authToken',
          'orderBonus',
          'orderTotal',
        ]);

        const dashboard = readLoreCommunityGraph(join(stateDir, 'lore.db'), {
          entryPoints: ['src/god.ts'],
          ownership: [
            { unitId: 'unit-order', file: 'src/order-helper.ts', ranges: null },
            { unitId: 'unit-order', file: 'src/god.ts', ranges: [{ start: 3, end: 8 }] },
            { unitId: 'unit-auth', file: 'src/auth-helper.ts', ranges: null },
            { unitId: 'unit-auth', file: 'src/god.ts', ranges: [{ start: 9, end: 14 }] },
          ],
        });
        expect(dashboard).not.toBeNull();
        expect(dashboard!.nodes.length).toBeGreaterThanOrEqual(2);
        const orderCommunity = dashboard!.nodes.find(n => n.unitIds.includes('unit-order') && !n.unitIds.includes('unit-auth'));
        const authCommunity = dashboard!.nodes.find(n => n.unitIds.includes('unit-auth') && !n.unitIds.includes('unit-order'));
        expect(orderCommunity).toBeDefined();
        expect(authCommunity).toBeDefined();
        expect(orderCommunity!.hasEntryPoint).toBe(true);
        expect(authCommunity!.hasEntryPoint).toBe(true);
      } finally {
        await source.release();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('expands reference asset globs into snapshot inputs, excludes matched files from code selection, and rejects unmatched globs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-asset-globs-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'catalog'), { recursive: true });
      await mkdir(join(sourceDir, 'stopwords', 'extra'), { recursive: true });
      await mkdir(stateDir, { recursive: true });

      const codeBytes = Buffer.from('export const ok = 1;\n', 'utf8');
      const typeDat = Buffer.from('[ { oid => 23 } ]\n', 'utf8');
      const procDat = Buffer.from('[ { oid => 42 } ]\n', 'utf8');
      const stopEn = Buffer.from('the\nand\n', 'utf8');
      const skippedCodeAsset = Buffer.from('export const ignored = 0;\n', 'utf8');

      await writeFile(join(sourceDir, 'index.ts'), codeBytes);
      await writeFile(join(sourceDir, 'catalog', 'pg_type.dat'), typeDat);
      await writeFile(join(sourceDir, 'catalog', 'pg_proc.dat'), procDat);
      await writeFile(join(sourceDir, 'stopwords', 'extra', 'en.stop'), stopEn);
      await writeFile(join(sourceDir, 'catalog', 'generated.ts'), skippedCodeAsset);

      const spec = parseConfig({
        name: 'asset-globs-test',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['index.ts'],
          assets: [
            { path: 'catalog/pg_*.dat', role: 'reference' },
            { path: 'stopwords/**/*.stop', role: 'reference' },
            { path: 'catalog/*.ts', role: 'reference' },
          ],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);

      const probed = await probeSource(spec, true);
      expect(probed.files).toEqual(['index.ts']);

      const dbPath = join(stateDir, 'lore.db');
      const canonicalSource = await realpath(sourceDir);
      await indexCodebase({
        rootDir: canonicalSource,
        dbPath,
        exclude: ['catalog/pg_type.dat', 'catalog/pg_proc.dat', 'stopwords/extra/en.stop', 'catalog/generated.ts'],
        respectGitignore: false,
        runIndexers: false,
      });
      const lore = openLore(dbPath);
      const { structure } = loreStructuralDigest(lore, ['index.ts'], new Map([['index.ts', sha256(codeBytes)]]));
      lore.close();

      const manifest = canonical({
        files: ['index.ts'],
        inputs: {
          'catalog/generated.ts': sha256(skippedCodeAsset),
          'catalog/pg_proc.dat': sha256(procDat),
          'catalog/pg_type.dat': sha256(typeDat),
          'index.ts': sha256(codeBytes),
          'stopwords/extra/en.stop': sha256(stopEn),
        },
        lines: { 'index.ts': 1 },
        executable: [],
        structure,
      });
      const binding = { fingerprint: sha256(manifest), manifest };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      const persistedRoot = source!.root;
      try {
        expect((await source!.readFile('catalog/pg_type.dat', signal)).bytes.toString('utf8')).toBe(typeDat.toString('utf8'));
        expect((await source!.readFile('catalog/pg_proc.dat', signal)).bytes.toString('utf8')).toBe(procDat.toString('utf8'));
        expect((await source!.readFile('stopwords/extra/en.stop', signal)).bytes.toString('utf8')).toBe(stopEn.toString('utf8'));
      } finally {
        await source!.release();
      }

      await writeFile(join(sourceDir, 'catalog', 'pg_class.dat'), Buffer.from('new\n', 'utf8'));
      const pinned = await reuseSource(spec, binding, signal);
      expect(pinned).not.toBeNull();
      expect(pinned!.root).toBe(persistedRoot);
      await pinned!.release();

      await removeTree(persistedRoot);
      await expect(reuseSource(spec, binding, signal)).rejects.toThrow(SourceIdentityChangedError);

      const missingGlobSpec = parseConfig({
        name: 'asset-globs-missing',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['index.ts'],
          assets: [{ path: 'nonexistent/*.dat', role: 'reference' }],
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);
      await expect(probeSource(missingGlobSpec, true)).rejects.toThrow(/Asset glob matched no files/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('copies deliverable asset globs verbatim into targetPath and rejects target collisions at probe time', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-deliverable-globs-'));
    try {
      const sourceDir = join(root, 'source');
      const stateDir = join(root, 'state');
      const targetDir = join(root, 'target');
      await mkdir(join(sourceDir, 'catalog'), { recursive: true });
      await mkdir(join(sourceDir, 'stopwords', 'extra'), { recursive: true });
      await mkdir(join(sourceDir, 'conf'), { recursive: true });
      await mkdir(join(sourceDir, 'libpq'), { recursive: true });
      await mkdir(stateDir, { recursive: true });
      await mkdir(targetDir, { recursive: true });

      const codeBytes = Buffer.from('export const ok = 1;\n', 'utf8');
      const procDat = Buffer.from('[ { oid => 42 } ]\n', 'utf8');
      const typeDat = Buffer.from('[ { oid => 23 } ]\n', 'utf8');
      const stopEn = Buffer.from('the\nand\n', 'utf8');
      const stopFr = Buffer.from('le\nla\n', 'utf8');
      const pgConf = Buffer.from('listen_addresses = "localhost"\n', 'utf8');
      const hbaConf = Buffer.from('local all all trust\n', 'utf8');

      await writeFile(join(sourceDir, 'index.ts'), codeBytes);
      await writeFile(join(sourceDir, 'catalog', 'pg_proc.dat'), procDat);
      await writeFile(join(sourceDir, 'catalog', 'pg_type.dat'), typeDat);
      await writeFile(join(sourceDir, 'stopwords', 'en.stop'), stopEn);
      await writeFile(join(sourceDir, 'stopwords', 'extra', 'fr.stop'), stopFr);
      await writeFile(join(sourceDir, 'conf', 'postgresql.conf.sample'), pgConf);
      await writeFile(join(sourceDir, 'libpq', 'pg_hba.conf.sample'), hbaConf);

      const spec = parseConfig({
        name: 'deliverable-globs-test',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['index.ts'],
          assets: [
            { path: 'catalog/pg_*.dat', targetPath: 'assets/catalog', role: 'deliverable' },
            { path: 'stopwords/**/*.stop', targetPath: 'assets/stopwords', role: 'deliverable' },
            { path: 'conf/postgresql.conf.sample', targetPath: 'assets/conf/postgresql.conf.sample', role: 'deliverable' },
            { path: 'libpq/pg_*.conf.sample', targetPath: 'assets/conf', role: 'deliverable' },
          ],
        },
        target: { path: targetDir, language: 'javascript' },
      }, root);

      const probed = await probeSource(spec, true);
      expect(probed.files).toEqual(['index.ts']);

      const dbPath = join(stateDir, 'lore.db');
      await indexCodebase({
        rootDir: await realpath(sourceDir),
        dbPath,
        exclude: [
          'catalog/pg_proc.dat',
          'catalog/pg_type.dat',
          'stopwords/en.stop',
          'stopwords/extra/fr.stop',
          'conf/postgresql.conf.sample',
          'libpq/pg_hba.conf.sample',
        ],
        respectGitignore: false,
        runIndexers: false,
      });
      const lore = openLore(dbPath);
      const { structure } = loreStructuralDigest(lore, ['index.ts'], new Map([['index.ts', sha256(codeBytes)]]));
      lore.close();

      const manifest = canonical({
        files: ['index.ts'],
        inputs: {
          'catalog/pg_proc.dat': sha256(procDat),
          'catalog/pg_type.dat': sha256(typeDat),
          'conf/postgresql.conf.sample': sha256(pgConf),
          'index.ts': sha256(codeBytes),
          'libpq/pg_hba.conf.sample': sha256(hbaConf),
          'stopwords/en.stop': sha256(stopEn),
          'stopwords/extra/fr.stop': sha256(stopFr),
        },
        lines: { 'index.ts': 1 },
        executable: [],
        structure,
      });
      const binding = { fingerprint: sha256(manifest), manifest };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      try {
        const expanded = deliverables(spec, source!.assetFiles);
        expect(expanded).toEqual([
          { source: 'catalog/pg_proc.dat', target: 'assets/catalog/pg_proc.dat' },
          { source: 'catalog/pg_type.dat', target: 'assets/catalog/pg_type.dat' },
          { source: 'stopwords/en.stop', target: 'assets/stopwords/en.stop' },
          { source: 'stopwords/extra/fr.stop', target: 'assets/stopwords/extra/fr.stop' },
          { source: 'conf/postgresql.conf.sample', target: 'assets/conf/postgresql.conf.sample' },
          { source: 'libpq/pg_hba.conf.sample', target: 'assets/conf/pg_hba.conf.sample' },
        ]);

        await copyAssets((file, sig) => source!.readFile(file, sig), expanded, targetDir, signal);
        expect(await readFile(join(targetDir, 'assets/catalog/pg_proc.dat'))).toEqual(procDat);
        expect(await readFile(join(targetDir, 'assets/catalog/pg_type.dat'))).toEqual(typeDat);
        expect(await readFile(join(targetDir, 'assets/stopwords/en.stop'))).toEqual(stopEn);
        expect(await readFile(join(targetDir, 'assets/stopwords/extra/fr.stop'))).toEqual(stopFr);
        expect(await readFile(join(targetDir, 'assets/conf/postgresql.conf.sample'))).toEqual(pgConf);
        expect(await readFile(join(targetDir, 'assets/conf/pg_hba.conf.sample'))).toEqual(hbaConf);

        await copyAssets((file, sig) => source!.readFile(file, sig), expanded, targetDir, signal);
      } finally {
        await source!.release();
      }

      const pinned = await reuseSource(spec, binding, signal);
      expect(pinned).not.toBeNull();
      try {
        expect(deliverables(spec, pinned!.assetFiles)).toEqual([
          { source: 'catalog/pg_proc.dat', target: 'assets/catalog/pg_proc.dat' },
          { source: 'catalog/pg_type.dat', target: 'assets/catalog/pg_type.dat' },
          { source: 'stopwords/en.stop', target: 'assets/stopwords/en.stop' },
          { source: 'stopwords/extra/fr.stop', target: 'assets/stopwords/extra/fr.stop' },
          { source: 'conf/postgresql.conf.sample', target: 'assets/conf/postgresql.conf.sample' },
          { source: 'libpq/pg_hba.conf.sample', target: 'assets/conf/pg_hba.conf.sample' },
        ]);
      } finally {
        await pinned!.release();
      }

      await writeFile(join(sourceDir, 'conf', 'pg_hba.conf.sample'), Buffer.from('dup\n', 'utf8'));
      const collidingSpec = parseConfig({
        name: 'deliverable-globs-collision',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: ['index.ts'],
          assets: [
            { path: 'conf/pg_hba.conf.sample', targetPath: 'assets/conf/pg_hba.conf.sample', role: 'deliverable' },
            { path: 'libpq/*.conf.sample', targetPath: 'assets/conf', role: 'deliverable' },
          ],
        },
        target: { path: targetDir, language: 'javascript' },
      }, root);
      await expect(probeSource(collidingSpec, true)).rejects.toThrow(
        /Asset conflicts with generated path: assets\/conf\/pg_hba\.conf\.sample/,
      );
    } finally {
      await removeTree(root);
    }
  });

  it('persists snapshots across resumes, pins against live edits, and fast-fails on fallback or re-index drift', async () => {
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

      await writeFile(join(sourceDir, '.git'), 'gitdir: /nonexistent/worktree\n', 'utf8');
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

      const lore = openLore(dbPath);
      const { structure } = loreStructuralDigest(lore, files, new Map(Object.entries(inputs)));
      lore.close();

      const manifest = canonical({
        files,
        inputs,
        lines,
        executable,
        structure,
      });
      const binding = { manifest, fingerprint: sha256(manifest) };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      expect(source!.lines.get(files[0]!)).toBe(2);
      const persistedRoot = source!.root;
      expect(existsSync(persistedRoot)).toBe(true);
      expect((await readdir(stateDir)).filter(name => name.startsWith('source-'))).toEqual([]);

      const sampleCode = join(sourceDir, files[0]!);
      const sampleSnap = join(persistedRoot, files[0]!);
      if (preservesPosixMode()) {
        expect((await stat(sampleCode)).mode & 0o777).toBe(0o755);
        expect((await stat(sampleSnap)).mode & 0o777).toBe(0o500);
        const nonExec = files.find(f => !executable.includes(f))!;
        expect((await stat(join(sourceDir, nonExec))).mode & 0o777).toBe(0o644);
        expect((await stat(join(persistedRoot, nonExec))).mode & 0o777).toBe(0o400);
      }

      await projectInputs(
        spec,
        canonicalSource,
        files,
        ['typescript'],
        signal,
        { root: mirrorDir, snapshot: persistedRoot },
        ['fixture.txt'],
      );
      expect(await readFile(join(mirrorDir, files[0]!), 'utf8')).toContain('export const');
      expect(await readFile(join(mirrorDir, 'package.json'), 'utf8')).toBe('{"name":"multi"}\n');
      expect(await readFile(join(mirrorDir, 'README.md'), 'utf8')).toBe('context file\n');
      expect(existsSync(join(mirrorDir, '.git'))).toBe(false);

      await source!.release();
      expect(existsSync(persistedRoot)).toBe(true);

      await writeFile(join(sourceDir, files[0]!), 'export const mutated = true;\n', 'utf8');
      const pinned = await reuseSource(spec, binding, signal);
      expect(pinned).not.toBeNull();
      expect(pinned!.root).toBe(persistedRoot);
      const bound = await pinned!.readFile(files[0]!, signal);
      expect(bound.bytes.toString('utf8')).not.toContain('mutated');
      await pinned!.release();

      await removeTree(persistedRoot);
      await expect(reuseSource(spec, binding, signal)).rejects.toThrow(SourceIdentityChangedError);
      expect((await readdir(stateDir)).filter(name => name.startsWith('source-'))).toEqual([]);

      const markerPath = join(root, 'indexer-ran.flag');
      const failFastSpec = parseConfig({
        name: 'parallel-snap-fail-fast',
        stateDir,
        source: {
          path: sourceDir,
          languages: ['typescript'],
          entryPoints: [files[0]!],
          assets: [{ path: 'fixture.txt', role: 'reference' }],
          indexing: {
            indexers: {
              typescript: {
                command: process.execPath,
                args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'ran')`, '{output}'],
              },
            },
          },
        },
        target: { path: join(root, 'target'), language: 'javascript' },
      }, root);
      await rm(dbPath, { force: true });
      expect(await reuseSource(failFastSpec, binding, signal)).toBeNull();
      await expect(indexSource(failFastSpec, signal, binding)).rejects.toThrow(SourceIdentityChangedError);
      expect(existsSync(markerPath)).toBe(false);

      if (preservesPosixMode()) {
        const originalFirst = await readFile(join(mirrorDir, files[0]!), 'utf8');
        await writeFile(join(sourceDir, files[0]!), originalFirst, 'utf8');
        await chmod(join(sourceDir, files[0]!), 0o644);
        await indexCodebase({
          rootDir: canonicalSource,
          dbPath,
          exclude: ['fixture.txt'],
          respectGitignore: false,
          runIndexers: false,
        });
        await expect(reuseSource(spec, binding, signal)).rejects.toThrow(SourceIdentityChangedError);
        expect((await readdir(stateDir)).filter(name => name.startsWith('source-'))).toEqual([]);
      }
    } finally {
      await removeTree(root);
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

      const lore = openLore(dbPath);
      const inputs = {
        'blob.bin': sha256(largeAsset),
        'large.ts': sha256(largeCode),
      };
      const { structure } = loreStructuralDigest(lore, ['large.ts'], new Map(Object.entries(inputs)));
      lore.close();

      const manifest = canonical({
        files: ['large.ts'],
        inputs,
        lines: { 'large.ts': repeatCount },
        executable: [],
        structure,
      });
      const binding = { manifest, fingerprint: sha256(manifest) };
      const signal = new AbortController().signal;

      const source = await reuseSource(spec, binding, signal);
      expect(source).not.toBeNull();
      expect(source!.lines.get('large.ts')).toBe(repeatCount);
      const boundAsset = await source!.readFile('blob.bin', signal);
      expect(boundAsset.bytes.length).toBe(largeAsset.length);
      await source!.release();

      const aborted = new AbortController();
      aborted.abort(new Error('user-cancel'));
      await expect(reuseSource(spec, binding, aborted.signal)).rejects.toThrow('user-cancel');
      expect((await readdir(stateDir)).filter(name => name.startsWith('source-'))).toEqual([]);
    } finally {
      await removeTree(root);
    }
  });

  it('creates deduplicated directories and removes writable and read-only trees', async () => {
    const root = await mkdtemp(join(tmpdir(), 'raa-sys-tree-'));
    try {
      const writableDir = join(root, 'writable/nested');
      const destParent = join(root, 'dest/nested');
      const destDir = join(destParent, 'deep');
      await ensureDirectories([writableDir, join(root, 'dest'), destParent, destDir], 0o700);
      await writeFile(join(writableDir, 'ok.txt'), 'ok\n', 'utf8');
      await removeTree(join(root, 'writable'));
      await expect(lstat(join(root, 'writable'))).rejects.toThrow();

      const destFile = join(destDir, 'mod.ts');
      await writeFile(destFile, 'export const v = 1;\n', { mode: 0o400 });
      if (preservesPosixMode()) {
        await chmod(destFile, 0o400);
        await chmod(destDir, 0o500);
        await chmod(destParent, 0o500);
        await chmod(join(root, 'dest'), 0o500);
      }
      await removeTree(join(root, 'dest'));
      await expect(lstat(join(root, 'dest'))).rejects.toThrow();
    } finally {
      await makeWritableRecursive(root);
      await rm(root, { recursive: true, force: true });
    }
  });
});
