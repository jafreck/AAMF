import { describe, expect, it } from 'vitest';
import type { CrossFileEdge, SourceDeclaration } from '../../../src/contracts.ts';
import { buildClusterGraph, buildUnitGraph } from '../../../src/knowledge/graph.ts';

function decl(
  id: string,
  name: string,
  kind: string,
  startLine: number,
  endLine: number,
  parentId: string | null = null,
): SourceDeclaration {
  return { id, name, kind, signature: null, startLine, endLine, parentId };
}

describe('cluster graph and unit graph extraction', () => {
  it('rolls up directories, weights inter-cluster edges, detects SCC cycles, and emits cycle-break hints', () => {
    const fileLines = new Map<string, number>([
      ['src/a/one.ts', 40],
      ['src/a/two.ts', 30],
      ['src/b/three.ts', 50],
      ['src/b/four.ts', 20],
      ['src/c/five.ts', 15],
    ]);
    const declarations = new Map<string, readonly SourceDeclaration[]>([
      ['src/a/one.ts', [decl('1', 'alpha', 'function', 1, 10)]],
      ['src/a/two.ts', [decl('2', 'alphaHelper', 'function', 1, 10)]],
      ['src/b/three.ts', [decl('3', 'beta', 'function', 1, 10)]],
      ['src/b/four.ts', [decl('4', 'betaHelper', 'function', 1, 10)]],
      ['src/c/five.ts', [decl('5', 'gamma', 'function', 1, 10)]],
    ]);
    const edges: CrossFileEdge[] = [
      { from: 'src/a/one.ts', to: 'src/b/three.ts', kind: 'call', name: 'beta', line: 3 },
      { from: 'src/a/two.ts', to: 'src/b/three.ts', kind: 'call', name: 'beta', line: 4 },
      { from: 'src/a/two.ts', to: 'src/b/four.ts', kind: 'call', name: 'betaHelper', line: 5 },
      { from: 'src/b/three.ts', to: 'src/a/one.ts', kind: 'call', name: 'alpha', line: 6 },
      { from: 'src/b/four.ts', to: 'src/c/five.ts', kind: 'call', name: 'gamma', line: 7 },
    ];

    const rolled = buildClusterGraph(fileLines, declarations, edges, {
      maxClusters: 3,
      entryPoints: ['src/c/five.ts'],
    });

    expect(rolled.totalFiles).toBe(5);
    expect(rolled.totalLines).toBe(155);
    expect(rolled.totalSymbols).toBe(5);
    expect(rolled.clusters).toEqual([
      {
        id: 'src/a',
        prefix: 'src/a',
        fileCount: 2,
        totalLines: 70,
        symbolCount: 2,
        hasEntryPoint: false,
        topSymbols: ['alpha', 'alphaHelper'],
        canDrillDown: true,
      },
      {
        id: 'src/b',
        prefix: 'src/b',
        fileCount: 2,
        totalLines: 70,
        symbolCount: 2,
        hasEntryPoint: false,
        topSymbols: ['beta', 'betaHelper'],
        canDrillDown: true,
      },
      {
        id: 'src/c/five.ts',
        prefix: 'src/c/five.ts',
        fileCount: 1,
        totalLines: 15,
        symbolCount: 1,
        hasEntryPoint: true,
        topSymbols: ['gamma'],
        canDrillDown: false,
      },
    ]);
    expect(rolled.edges).toEqual([
      { from: 'src/a', to: 'src/b', count: 3, topSymbols: ['beta', 'betaHelper'] },
      { from: 'src/b', to: 'src/a', count: 1, topSymbols: ['alpha'] },
      { from: 'src/b', to: 'src/c/five.ts', count: 1, topSymbols: ['gamma'] },
    ]);
    expect(rolled.cycles).toEqual([['src/a', 'src/b']]);
    expect(rolled.cycleBreakHints[0]).toEqual({
      cycle: ['src/a', 'src/b'],
      from: 'src/b',
      to: 'src/a',
      count: 1,
      topSymbols: ['alpha'],
    });
    expect(rolled.fileDeclarations).toBeUndefined();

    const drilled = buildClusterGraph(fileLines, declarations, edges, {
      prefix: 'src/a',
      maxClusters: 10,
    });
    expect(drilled.prefix).toBe('src/a');
    expect(drilled.totalFiles).toBe(2);
    expect(drilled.clusters.map(c => c.id)).toEqual(['src/a/one.ts', 'src/a/two.ts']);
    expect(drilled.clusters.every(c => !c.canDrillDown)).toBe(true);
    expect(Object.keys(drilled.fileDeclarations ?? {}).sort()).toEqual(['src/a/one.ts', 'src/a/two.ts']);
  });

  it('caps flat and nested graphs to maxClusters and omits inline fileDeclarations when exceeding byte budget', () => {
    const flatLines = new Map<string, number>();
    const flatDecls = new Map<string, SourceDeclaration[]>();
    for (let i = 0; i < 200; i++) {
      const name = `file_${String(i).padStart(3, '0')}.ts`;
      flatLines.set(name, 10 + i);
      flatDecls.set(name, [decl(`s${i}`, `fn${i}`, 'function', 1, 10)]);
    }

    const capped = buildClusterGraph(flatLines, flatDecls, [], { maxClusters: 20 });
    expect(capped.clusters.length).toBeLessThanOrEqual(20);
    expect(capped.totalFiles).toBe(200);
    expect(capped.clusters.reduce((sum, c) => sum + c.fileCount, 0)).toBe(200);
    expect(capped.fileDeclarations).toBeUndefined();

    const smallLines = new Map<string, number>([['a.ts', 10], ['b.ts', 10]]);
    const smallDecls = new Map<string, SourceDeclaration[]>([
      ['a.ts', [decl('a1', 'alpha', 'function', 1, 10)]],
      ['b.ts', [decl('b1', 'beta', 'function', 1, 10)]],
    ]);
    const inlineOk = buildClusterGraph(smallLines, smallDecls, [], { maxClusters: 10, maxInlineBytes: 4096 });
    expect(inlineOk.fileDeclarations).toBeDefined();
    expect(Object.keys(inlineOk.fileDeclarations!).sort()).toEqual(['a.ts', 'b.ts']);

    const inlineTooLarge = buildClusterGraph(smallLines, smallDecls, [], { maxClusters: 10, maxInlineBytes: 16 });
    expect(inlineTooLarge.fileDeclarations).toBeUndefined();
  });

  it('builds unitGraph with range filtering on shared files and classifies internal edges vs boundary seams', () => {
    const fileLines = new Map<string, number>([
      ['shared.ts', 100],
      ['local.ts', 30],
      ['other.ts', 40],
    ]);
    const declarations = new Map<string, SourceDeclaration[]>([
      ['shared.ts', [
        decl('cls', 'Service', 'class', 1, 100, null),
        decl('m1', 'read', 'method', 5, 45, 'cls'),
        decl('m2', 'write', 'method', 50, 95, 'cls'),
      ]],
      ['local.ts', [decl('l1', 'helper', 'function', 1, 20)]],
      ['other.ts', [decl('o1', 'sink', 'function', 1, 20)]],
    ]);
    const edges: CrossFileEdge[] = [
      { from: 'shared.ts', to: 'local.ts', kind: 'call', name: 'helper', line: 20, targetId: 'l1' },
      { from: 'shared.ts', to: 'other.ts', kind: 'call', name: 'sink', line: 30, targetId: 'o1' },
      { from: 'other.ts', to: 'shared.ts', kind: 'call', name: 'read', line: 10, targetId: 'm1' },
      { from: 'other.ts', to: 'shared.ts', kind: 'call', name: 'write', line: 15, targetId: 'm2' },
    ];

    const graph = buildUnitGraph(
      ['shared.ts', 'local.ts'],
      [{ path: 'shared.ts', start: 5, end: 45 }],
      fileLines,
      declarations,
      edges,
      ['local.ts'],
    );

    expect(graph.files).toEqual({ 'local.ts': 30, 'shared.ts': 100 });
    expect(graph.entryPoints).toEqual(['local.ts']);
    expect(graph.declarations['shared.ts']!.map(d => d.name)).toEqual(['Service', 'read']);
    expect(graph.internalEdges).toEqual([
      { from: 'shared.ts', to: 'local.ts', kind: 'call', name: 'helper', lines: [20] },
    ]);
    expect(graph.boundarySeams).toEqual([
      { direction: 'inbound', from: 'other.ts', to: 'shared.ts', kind: 'call', name: 'read', lines: [10] },
      { direction: 'outbound', from: 'shared.ts', to: 'other.ts', kind: 'call', name: 'sink', lines: [30] },
    ]);
  });

  it('computes accurate directoryStats symbol counts, handles single-file prefix, and caps dense cluster edges while retaining cycle-break hints', () => {
    const fileLines = new Map<string, number>();
    const edges: CrossFileEdge[] = [];
    const dirStats = new Map<string, { readonly files: number; readonly symbols: number }>();
    for (let g = 0; g < 25; g++) {
      const dir = `pkg/g${String(g).padStart(2, '0')}`;
      dirStats.set(dir, { files: 2, symbols: 10 });
      fileLines.set(`${dir}/a.ts`, 20);
      fileLines.set(`${dir}/b.ts`, 20);
    }
    for (let i = 0; i < 25; i++) {
      for (let j = 0; j < 25; j++) {
        if (i === j) continue;
        const from = `pkg/g${String(i).padStart(2, '0')}/a.ts`;
        const to = `pkg/g${String(j).padStart(2, '0')}/a.ts`;
        edges.push({ from, to, kind: 'call', name: `fn${j}`, line: 1 });
        if (i < j) edges.push({ from, to, kind: 'call', name: `fn${j}`, line: 2 });
      }
    }

    const dense = buildClusterGraph(fileLines, new Map(), edges, {
      maxClusters: 25,
      symbolSummary: { totalSymbols: 250, directoryStats: dirStats },
    });
    expect(dense.clusters).toHaveLength(25);
    expect(dense.clusters.every(c => c.symbolCount === 10)).toBe(true);
    expect(dense.totalSymbols).toBe(250);
    expect(dense.edges.length).toBeLessThanOrEqual(400);
    expect(dense.cycleBreakHints.length).toBeGreaterThan(0);
    for (const hint of dense.cycleBreakHints) {
      expect(dense.edges.some(e => e.from === hint.from && e.to === hint.to)).toBe(true);
    }

    const singleFile = buildClusterGraph(fileLines, new Map(), edges, {
      prefix: 'pkg/g00/a.ts',
      maxClusters: 10,
      symbolSummary: { totalSymbols: 250, directoryStats: dirStats },
    });
    expect(singleFile.totalFiles).toBe(1);
    expect(singleFile.clusters).toHaveLength(1);
    expect(singleFile.clusters[0]!.id).toBe('pkg/g00/a.ts');
    expect(singleFile.clusters[0]!.symbolCount).toBe(5);
  });

  it('caps high-fan-in boundarySeams and sample lines per edge in buildUnitGraph while keeping distinct inbound targets', () => {
    const fileLines = new Map<string, number>([['core/log.ts', 50], ['core/err.ts', 50]]);
    const declarations = new Map<string, SourceDeclaration[]>([
      ['core/log.ts', [decl('log', 'log', 'function', 1, 20)]],
      ['core/err.ts', [decl('err', 'fail', 'function', 1, 20)]],
    ]);
    const edges: CrossFileEdge[] = [];
    for (let i = 0; i < 320; i++) {
      const caller = `pkg/f${String(i).padStart(3, '0')}.ts`;
      fileLines.set(caller, 20);
      for (let line = 1; line <= 15; line++) {
        edges.push({ from: caller, to: 'core/log.ts', kind: 'call', name: 'log', line, targetId: 'log' });
      }
    }
    edges.push({ from: 'pkg/f000.ts', to: 'core/err.ts', kind: 'call', name: 'fail', line: 5, targetId: 'err' });
    edges.push({ from: 'core/log.ts', to: 'pkg/f000.ts', kind: 'call', name: 'hook', line: 10 });

    const graph = buildUnitGraph(['core/log.ts', 'core/err.ts'], undefined, fileLines, declarations, edges);
    expect(graph.boundarySeams.length).toBeLessThanOrEqual(250);
    expect(graph.boundarySeams.some(s => s.direction === 'outbound' && s.name === 'hook')).toBe(true);
    expect(graph.boundarySeams.some(s => s.direction === 'inbound' && s.name === 'fail')).toBe(true);
    expect(graph.boundarySeams.every(s => s.lines.length <= 10)).toBe(true);
  });

  it('omits fileDeclarations for flat (other) overflow graphs even when maxInlineFiles allows all files and when declarations are absent', () => {
    const flatLines = new Map<string, number>();
    const flatDecls = new Map<string, SourceDeclaration[]>();
    for (let i = 0; i < 15; i++) {
      const name = `flat_${String(i).padStart(2, '0')}.ts`;
      flatLines.set(name, 10 + i);
      flatDecls.set(name, [decl(`s${i}`, `fn${i}`, 'function', 1, 10)]);
    }

    const overflowed = buildClusterGraph(flatLines, flatDecls, [], {
      maxClusters: 5,
      maxInlineFiles: 100,
    });
    expect(overflowed.clusters.some(c => c.id === '(other)')).toBe(true);
    expect(overflowed.clusters.every(c => !c.canDrillDown)).toBe(true);
    expect(overflowed.fileDeclarations).toBeUndefined();

    const missingDecls = buildClusterGraph(
      new Map([['a.ts', 10], ['b.ts', 10]]),
      new Map([['a.ts', [decl('a1', 'a', 'function', 1, 10)]]]),
      [],
      { maxClusters: 10, maxInlineFiles: 10 },
    );
    expect(missingDecls.fileDeclarations).toBeUndefined();
  });
});
