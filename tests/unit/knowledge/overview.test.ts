import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { SourceOverview } from '../../../src/contracts.ts';
import { buildModuleGraph, serializeSourceOverview } from '../../../src/knowledge/index.ts';
import { indexerConfiguration } from '../../../src/knowledge/indexers.ts';

describe('source overview serialization', () => {
  it('includes configured spec.source.assets alongside the validated overview graph', () => {
    const spec = parseConfig({
      name: 'overview-assets',
      source: {
        path: 'source',
        languages: ['typescript'],
        entryPoints: ['index.ts'],
        assets: [
          { path: 'fixtures/data.json', role: 'reference' },
          { path: 'schema.sql', targetPath: 'db/schema.sql', role: 'deliverable', notes: 'preserve schema' },
        ],
      },
      target: { path: 'target', language: 'javascript' },
    }, '/tmp/overview-unit');

    const overview: SourceOverview = {
      files: { 'index.ts': 10 },
      entryPoints: ['index.ts'],
      declarations: { 'index.ts': [] },
      modules: [],
      cycles: [],
      seams: [],
      unresolved: [],
    };

    const parsed = JSON.parse(serializeSourceOverview(overview, spec.source.assets));
    expect(parsed.assets).toEqual(spec.source.assets);
    expect(parsed.files).toEqual({ 'index.ts': 10 });
    expect(parsed.entryPoints).toEqual(['index.ts']);
  });
});

describe('module graph clustering and cycle detection', () => {
  it('groups multi-directory codebases by directory and detects strongly connected cycles', () => {
    const files = ['src/a/one.ts', 'src/b/two.ts', 'src/c/three.ts'];
    const lineCounts = { 'src/a/one.ts': 20, 'src/b/two.ts': 30, 'src/c/three.ts': 10 };
    const declarations = {
      'src/a/one.ts': [{ id: '1', name: 'alpha', kind: 'function', signature: null, startLine: 1, endLine: 5 }],
      'src/b/two.ts': [{ id: '2', name: 'beta', kind: 'function', signature: null, startLine: 1, endLine: 5 }],
      'src/c/three.ts': [{ id: '3', name: 'gamma', kind: 'function', signature: null, startLine: 1, endLine: 5 }],
    };
    const edges = [
      { from: 'src/a/one.ts', to: 'src/b/two.ts', kind: 'call', name: 'beta', line: 3 },
      { from: 'src/b/two.ts', to: 'src/a/one.ts', kind: 'call', name: 'alpha', line: 4 },
      { from: 'src/b/two.ts', to: 'src/c/three.ts', kind: 'call', name: 'gamma', line: 5 },
    ];

    const { modules, cycles } = buildModuleGraph(files, lineCounts, declarations, edges);
    expect(modules).toEqual([
      { id: 0, files: ['src/a/one.ts'], symbolCount: 1, symbols: ['alpha'], totalLines: 20, dependsOn: [1], dependedOnBy: [1] },
      { id: 1, files: ['src/b/two.ts'], symbolCount: 1, symbols: ['beta'], totalLines: 30, dependsOn: [0, 2], dependedOnBy: [0] },
      { id: 2, files: ['src/c/three.ts'], symbolCount: 1, symbols: ['gamma'], totalLines: 10, dependsOn: [], dependedOnBy: [1] },
    ]);
    expect(cycles).toEqual([[0, 1]]);
  });

  it('groups flat single-directory repositories by file', () => {
    const files = ['app.ts', 'math.ts'];
    const { modules, cycles } = buildModuleGraph(
      files,
      { 'app.ts': 10, 'math.ts': 12 },
      { 'app.ts': [], 'math.ts': [] },
      [{ from: 'app.ts', to: 'math.ts', kind: 'call', name: 'add', line: 2 }],
    );
    expect(modules.map(m => ({ id: m.id, files: m.files, dependsOn: m.dependsOn, dependedOnBy: m.dependedOnBy }))).toEqual([
      { id: 0, files: ['app.ts'], dependsOn: [1], dependedOnBy: [] },
      { id: 1, files: ['math.ts'], dependsOn: [], dependedOnBy: [0] },
    ]);
    expect(cycles).toEqual([]);
  });
});

describe('indexer configuration', () => {
  it('passes per-indexer env, cwd, and inferTsconfig and deduplicates identical multi-language overrides', () => {
    const envAndCwdSpec = parseConfig({
      name: 'idx-env',
      source: {
        path: 'source',
        languages: ['typescript'],
        indexers: {
          typescript: {
            cwd: 'packages/app',
            timeoutMs: 90_000,
            env: { NODE_OPTIONS: '--max-old-space-size=4096' },
          },
        },
      },
      target: { path: 'target', language: 'javascript' },
    }, '/tmp/idx-unit');
    const envAndCwd = indexerConfiguration(envAndCwdSpec);
    expect(envAndCwd.timeoutMs).toBe(90_000);
    expect(envAndCwd.overrides).toEqual([
      {
        id: 'aamf:typescript',
        languages: ['typescript'],
        command: 'scip-typescript',
        args: ['index', '--output', '{output}'],
        inferTsconfig: true,
        cwd: 'packages/app',
        env: { NODE_OPTIONS: '--max-old-space-size=4096' },
      },
    ]);

    const sharedJvmSpec = parseConfig({
      name: 'idx-jvm',
      source: {
        path: 'source',
        languages: ['scala', 'java'],
        indexers: {
          scala: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
          java: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
        },
      },
      target: { path: 'target', language: 'rust' },
    }, '/tmp/idx-unit');
    const sharedJvm = indexerConfiguration(sharedJvmSpec);
    expect(sharedJvm.overrides).toEqual([
      {
        id: 'aamf:java+scala',
        languages: ['java', 'scala'],
        command: '/bin/sh',
        args: ['-c', 'echo ok', 'sh', '{output}'],
      },
    ]);
  });
});
