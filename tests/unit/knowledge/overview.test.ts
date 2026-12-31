import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../../src/config.ts';
import type { CommunityGraphNode } from '../../../src/contracts.ts';
import { computeCommunityCycles } from '../../../src/knowledge/index.ts';
import { indexerConfiguration } from '../../../src/knowledge/indexers.ts';

function fakeNode(id: string): CommunityGraphNode {
  return {
    id,
    parentId: null,
    label: id,
    kind: 'community',
    level: 0,
    fileCount: 1,
    symbolCount: 1,
    totalLines: 10,
    hubSymbols: [],
    sampleFiles: [],
    canDrillDown: false,
  };
}

describe('computeCommunityCycles', () => {
  it('detects strongly connected cycles deterministically and ignores acyclic edges', () => {
    const nodes = ['c-a', 'c-b', 'c-c', 'c-d', 'c-e'].map(fakeNode);
    const edges = [
      { from: 'c-b', to: 'c-a', weight: 2 },
      { from: 'c-a', to: 'c-b', weight: 1 },
      { from: 'c-b', to: 'c-c', weight: 1 },
      { from: 'c-c', to: 'c-d', weight: 1 },
      { from: 'c-d', to: 'c-e', weight: 1 },
      { from: 'c-e', to: 'c-c', weight: 1 },
    ];
    expect(computeCommunityCycles(nodes, edges)).toEqual([
      ['c-a', 'c-b'],
      ['c-c', 'c-d', 'c-e'],
    ]);
    expect(computeCommunityCycles(nodes, [{ from: 'c-a', to: 'c-b', weight: 1 }])).toEqual([]);
  });
});

describe('indexer configuration', () => {
  it('passes per-indexer env, cwd, and inferTsconfig and deduplicates identical multi-language overrides', () => {
    const envAndCwdSpec = parseConfig({
      name: 'idx-env',
      source: {
        path: 'source',
        languages: ['typescript'],
        indexing: {
          indexers: {
            typescript: {
              cwd: 'packages/app',
              timeoutMs: 90_000,
              env: { NODE_OPTIONS: '--max-old-space-size=4096' },
            },
          },
        },
      },
      target: { path: 'target', language: 'javascript' },
    }, '/tmp/idx-unit');
    const envAndCwd = indexerConfiguration(envAndCwdSpec);
    expect(envAndCwd.timeoutMs).toBe(90_000);
    expect(envAndCwd.overrides).toEqual([
      {
        id: 'raa:typescript',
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
        indexing: {
          indexers: {
            scala: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
            java: { command: '/bin/sh', args: ['-c', 'echo ok', 'sh', '{output}'] },
          },
        },
      },
      target: { path: 'target', language: 'rust' },
    }, '/tmp/idx-unit');
    const sharedJvm = indexerConfiguration(sharedJvmSpec);
    expect(sharedJvm.overrides).toEqual([
      {
        id: 'raa:java+scala',
        languages: ['java', 'scala'],
        command: '/bin/sh',
        args: ['-c', 'echo ok', 'sh', '{output}'],
      },
    ]);

    const customLangSpec = parseConfig({
      name: 'idx-custom',
      source: {
        path: 'source',
        languages: ['ocaml'],
        indexing: {
          indexers: {
            ocaml: { command: 'scip-ocaml', args: ['index', '--out', '{output}'] },
          },
        },
      },
      target: { path: 'target', language: 'rust' },
      languages: {
        ocaml: { extensions: ['.ml'] },
      },
    }, '/tmp/idx-unit');
    const customLang = indexerConfiguration(customLangSpec);
    expect(customLang.effective.ocaml).toEqual({
      id: 'raa:ocaml',
      command: 'scip-ocaml',
      args: ['index', '--out', '{output}'],
      requiresCompdb: false,
      inferTsconfig: false,
    });
    expect(customLang.overrides).toEqual([
      {
        id: 'raa:ocaml',
        languages: ['ocaml'],
        command: 'scip-ocaml',
        args: ['index', '--out', '{output}'],
      },
    ]);
  });
});
