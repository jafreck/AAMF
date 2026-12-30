import { describe, expect, it } from 'vitest';
import type { CrossFileEdge, FileGraphEdge, SourceDeclaration } from '../../../src/contracts.ts';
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
  it('rolls up directories, weights inter-cluster edges, detects SCC cycles, and supports prefix drill-down', () => {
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
    const edges: FileGraphEdge[] = [
      { from: 'src/a/one.ts', to: 'src/b/three.ts', weight: 1 },
      { from: 'src/a/two.ts', to: 'src/b/three.ts', weight: 1 },
      { from: 'src/a/two.ts', to: 'src/b/four.ts', weight: 1 },
      { from: 'src/b/three.ts', to: 'src/a/one.ts', weight: 1 },
      { from: 'src/b/four.ts', to: 'src/c/five.ts', weight: 1 },
    ];

    const rolled = buildClusterGraph(fileLines, declarations, edges, {
      maxClusters: 3,
      entryPoints: ['src/c/five.ts'],
    });

    expect(rolled.totalFiles).toBe(5);
    expect(rolled.totalLines).toBe(155);
    expect(rolled.totalSymbols).toBe(5);
    expect(rolled.clusters).toEqual([
      { id: 'src/a', prefix: 'src/a', fileCount: 2, totalLines: 70, hasEntryPoint: false, canDrillDown: true },
      { id: 'src/b', prefix: 'src/b', fileCount: 2, totalLines: 70, hasEntryPoint: false, canDrillDown: true },
      { id: 'src/c/five.ts', prefix: 'src/c/five.ts', fileCount: 1, totalLines: 15, hasEntryPoint: true, canDrillDown: false },
    ]);
    expect(rolled.edges).toEqual([
      { from: 'src/a', to: 'src/b', count: 3 },
      { from: 'src/b', to: 'src/a', count: 1 },
      { from: 'src/b', to: 'src/c/five.ts', count: 1 },
    ]);
    expect(rolled.cycles).toEqual([['src/a', 'src/b']]);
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

  it('caps flat overflow graphs, dense edges, and omits inline fileDeclarations when exceeding budgets or missing decls', () => {
    const flatLines = new Map<string, number>();
    const flatDecls = new Map<string, SourceDeclaration[]>();
    for (let i = 0; i < 60; i++) {
      const name = `file_${String(i).padStart(3, '0')}.ts`;
      flatLines.set(name, 10 + i);
      flatDecls.set(name, [decl(`s${i}`, `fn${i}`, 'function', 1, 10)]);
    }

    const capped = buildClusterGraph(flatLines, flatDecls, [], { maxClusters: 10, maxInlineFiles: 100 });
    expect(capped.clusters.length).toBeLessThanOrEqual(10);
    expect(capped.clusters.some(c => c.id === '(other)')).toBe(true);
    expect(capped.totalFiles).toBe(60);
    expect(capped.clusters.reduce((sum, c) => sum + c.fileCount, 0)).toBe(60);
    expect(capped.fileDeclarations).toBeUndefined();

    const smallLines = new Map<string, number>([['a.ts', 10], ['b.ts', 10]]);
    const smallDecls = new Map<string, SourceDeclaration[]>([
      ['a.ts', [decl('a1', 'alpha', 'function', 1, 10)]],
      ['b.ts', [decl('b1', 'beta', 'function', 1, 10)]],
    ]);
    expect(buildClusterGraph(smallLines, smallDecls, [], { maxClusters: 10, maxInlineBytes: 4096 }).fileDeclarations).toBeDefined();
    expect(buildClusterGraph(smallLines, smallDecls, [], { maxClusters: 10, maxInlineBytes: 16 }).fileDeclarations).toBeUndefined();
    expect(buildClusterGraph(smallLines, new Map([['a.ts', smallDecls.get('a.ts')!]]), [], { maxClusters: 10 }).fileDeclarations).toBeUndefined();
  });

  it('builds unitGraph with internal edges, boundary seams, and deterministic capping', () => {
    const fileLines = new Map<string, number>([
      ['service.ts', 100],
      ['local.ts', 30],
      ['other.ts', 40],
    ]);
    const declarations = new Map<string, SourceDeclaration[]>([
      ['service.ts', [
        decl('cls', 'Service', 'class', 1, 100, null),
        decl('m1', 'read', 'method', 5, 45, 'cls'),
        decl('m2', 'write', 'method', 50, 95, 'cls'),
      ]],
      ['local.ts', [decl('l1', 'helper', 'function', 1, 20)]],
      ['other.ts', [decl('o1', 'sink', 'function', 1, 20)]],
    ]);
    const edges: CrossFileEdge[] = [
      { from: 'service.ts', to: 'local.ts', kind: 'call', name: 'helper', line: 20, targetId: 'l1' },
      { from: 'service.ts', to: 'other.ts', kind: 'call', name: 'sink', line: 30, targetId: 'o1' },
      { from: 'other.ts', to: 'service.ts', kind: 'call', name: 'read', line: 10, targetId: 'm1' },
    ];

    const graph = buildUnitGraph(['service.ts', 'local.ts'], fileLines, declarations, edges, ['local.ts']);
    expect(graph.files).toEqual({ 'local.ts': 30, 'service.ts': 100 });
    expect(graph.entryPoints).toEqual(['local.ts']);
    expect(graph.declarations['service.ts']!.map(d => d.name)).toEqual(['Service', 'read', 'write']);
    expect(graph.internalEdges).toEqual([
      { from: 'service.ts', to: 'local.ts', kind: 'call', name: 'helper', lines: [20] },
    ]);
    expect(graph.boundarySeams).toEqual([
      { direction: 'inbound', from: 'other.ts', to: 'service.ts', kind: 'call', name: 'read', lines: [10] },
      { direction: 'outbound', from: 'service.ts', to: 'other.ts', kind: 'call', name: 'sink', lines: [30] },
    ]);

    const denseEdges: CrossFileEdge[] = [];
    for (let i = 0; i < 300; i++) {
      const caller = `pkg/f${String(i).padStart(3, '0')}.ts`;
      fileLines.set(caller, 20);
      for (let line = 1; line <= 15; line++) {
        denseEdges.push({ from: caller, to: 'service.ts', kind: 'call', name: 'read', line, targetId: 'm1' });
      }
    }
    const capped = buildUnitGraph(['service.ts'], fileLines, declarations, denseEdges);
    expect(capped.boundarySeams.length).toBeLessThanOrEqual(250);
    expect(capped.boundarySeams.every(s => s.lines.length <= 10)).toBe(true);
  });
});
