import { describe, expect, it } from 'vitest';
import type { CrossFileEdge, FileGraphEdge, SourceDeclaration } from '../../../src/contracts.ts';
import { buildClusterGraph, buildClusterGraphPartition, buildUnitGraph } from '../../../src/knowledge/graph.ts';

function decl(
  id: string,
  name: string,
  startLine: number,
  endLine: number,
  parentId: string | null = null,
): SourceDeclaration {
  return { id, name, kind: parentId ? 'method' : 'function', signature: null, startLine, endLine, parentId };
}

describe('symbol-graph community clustering and UnitSourceGraph builders', () => {
  it('separates flat-directory files into semantic communities purely from symbol edges and supports drill-down', () => {
    const fileLines = new Map<string, number>([
      ['flat/tar_read.c', 120],
      ['flat/tar_header.c', 80],
      ['flat/tar_util.c', 60],
      ['flat/zip_read.c', 110],
      ['flat/zip_central.c', 90],
      ['flat/zip_crc.c', 50],
    ]);
    const declarations = new Map<string, readonly SourceDeclaration[]>([
      ['flat/tar_read.c', [decl('tar-read', 'tar_read', 1, 120)]],
      ['flat/tar_header.c', [decl('tar-hdr', 'tar_header', 1, 80)]],
      ['flat/tar_util.c', [decl('tar-util', 'tar_util', 1, 60)]],
      ['flat/zip_read.c', [decl('zip-read', 'zip_read', 1, 110)]],
      ['flat/zip_central.c', [decl('zip-cen', 'zip_central', 1, 90)]],
      ['flat/zip_crc.c', [decl('zip-crc', 'zip_crc', 1, 50)]],
    ]);
    const symbolEdges: CrossFileEdge[] = [
      { from: 'flat/tar_read.c', to: 'flat/tar_header.c', kind: 'call', name: 'tar_header', line: 10, sourceId: 'tar-read', targetId: 'tar-hdr' },
      { from: 'flat/tar_read.c', to: 'flat/tar_util.c', kind: 'call', name: 'tar_util', line: 20, sourceId: 'tar-read', targetId: 'tar-util' },
      { from: 'flat/tar_header.c', to: 'flat/tar_util.c', kind: 'call', name: 'tar_util', line: 15, sourceId: 'tar-hdr', targetId: 'tar-util' },
      { from: 'flat/tar_util.c', to: 'flat/tar_header.c', kind: 'call', name: 'tar_header', line: 12, sourceId: 'tar-util', targetId: 'tar-hdr' },
      { from: 'flat/zip_read.c', to: 'flat/zip_central.c', kind: 'call', name: 'zip_central', line: 10, sourceId: 'zip-read', targetId: 'zip-cen' },
      { from: 'flat/zip_read.c', to: 'flat/zip_crc.c', kind: 'call', name: 'zip_crc', line: 20, sourceId: 'zip-read', targetId: 'zip-crc' },
      { from: 'flat/zip_central.c', to: 'flat/zip_crc.c', kind: 'call', name: 'zip_crc', line: 15, sourceId: 'zip-cen', targetId: 'zip-crc' },
      { from: 'flat/zip_crc.c', to: 'flat/zip_central.c', kind: 'call', name: 'zip_central', line: 12, sourceId: 'zip-crc', targetId: 'zip-cen' },
    ];

    const top = buildClusterGraphPartition(fileLines, declarations, [], {
      symbolEdges,
      entryPoints: ['flat/tar_read.c'],
    });
    expect(top.graph.clusters).toHaveLength(2);
    expect(top.graph.clusters.every(c => c.kind === 'community' && c.canDrillDown)).toBe(true);
    const tarCluster = top.graph.clusters.find(c => c.sampleFiles.includes('flat/tar_read.c'))!;
    const zipCluster = top.graph.clusters.find(c => c.sampleFiles.includes('flat/zip_read.c'))!;
    expect(tarCluster.hasEntryPoint).toBe(true);
    expect(zipCluster.hasEntryPoint).toBe(false);
    expect(top.primaryFilesByCluster.get(tarCluster.id)).toEqual(['flat/tar_header.c', 'flat/tar_read.c', 'flat/tar_util.c']);
    expect(top.primaryFilesByCluster.get(zipCluster.id)).toEqual(['flat/zip_central.c', 'flat/zip_crc.c', 'flat/zip_read.c']);

    const drilled = buildClusterGraph(fileLines, declarations, [], {
      symbolEdges,
      clusterPath: [tarCluster.id],
    });
    expect(drilled.scope).toEqual([{ id: tarCluster.id, label: tarCluster.label }]);
    expect(drilled.clusters.map(c => c.id).sort()).toEqual(['tar-hdr', 'tar-read', 'tar-util']);
    expect(drilled.clusters.every(c => c.kind === 'symbol' && !c.canDrillDown)).toBe(true);
  });

  it('clusters include/ and src/ symbols together by dependency and splits a mega-file at the symbol level', () => {
    const fileLines = new Map<string, number>([
      ['include/auth.h', 30],
      ['src/auth.c', 90],
      ['mega.c', 200],
    ]);
    const declarations = new Map<string, readonly SourceDeclaration[]>([
      ['include/auth.h', [decl('auth-h', 'AuthApi', 1, 30)]],
      ['src/auth.c', [decl('auth-c', 'auth_impl', 1, 90)]],
      ['mega.c', [
        decl('m-a1', 'billing_charge', 1, 50),
        decl('m-a2', 'billing_tax', 51, 90),
        decl('m-a3', 'billing_ledger', 91, 120),
      ]],
    ]);
    const symbolEdges: CrossFileEdge[] = [
      { from: 'src/auth.c', to: 'include/auth.h', kind: 'type_ref', name: 'AuthApi', line: 5, sourceId: 'auth-c', targetId: 'auth-h' },
      { from: 'include/auth.h', to: 'src/auth.c', kind: 'reference', name: 'auth_impl', line: 10, sourceId: 'auth-h', targetId: 'auth-c' },
      { from: 'mega.c', to: 'mega.c', kind: 'call', name: 'billing_tax', line: 10, sourceId: 'm-a1', targetId: 'm-a2' },
      { from: 'mega.c', to: 'mega.c', kind: 'call', name: 'billing_ledger', line: 20, sourceId: 'm-a1', targetId: 'm-a3' },
      { from: 'mega.c', to: 'mega.c', kind: 'call', name: 'billing_ledger', line: 60, sourceId: 'm-a2', targetId: 'm-a3' },
    ];

    const graph = buildClusterGraph(fileLines, declarations, [], { symbolEdges });
    expect(graph.clusters).toHaveLength(2);
    const authCommunity = graph.clusters.find(c => c.sampleFiles.includes('include/auth.h'))!;
    expect(authCommunity.sampleFiles).toEqual(['include/auth.h', 'src/auth.c']);
    const billingCommunity = graph.clusters.find(c => c.sampleFiles.includes('mega.c'))!;
    expect(billingCommunity.symbolCount).toBe(3);

    const megaOnlyLines = new Map<string, number>([['mega.ts', 400]]);
    const megaDecls = new Map<string, readonly SourceDeclaration[]>([
      ['mega.ts', [
        decl('p1', 'parseA', 1, 50),
        decl('p2', 'parseAHelper', 51, 100),
        decl('p3', 'parseAToken', 101, 150),
        decl('r1', 'renderB', 201, 250),
        decl('r2', 'renderBHelper', 251, 300),
        decl('r3', 'renderBStyle', 301, 350),
      ]],
    ]);
    const megaEdges: CrossFileEdge[] = [
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'parseAHelper', line: 10, sourceId: 'p1', targetId: 'p2' },
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'parseAToken', line: 15, sourceId: 'p1', targetId: 'p3' },
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'parseAToken', line: 60, sourceId: 'p2', targetId: 'p3' },
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'renderBHelper', line: 210, sourceId: 'r1', targetId: 'r2' },
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'renderBStyle', line: 215, sourceId: 'r1', targetId: 'r3' },
      { from: 'mega.ts', to: 'mega.ts', kind: 'call', name: 'renderBStyle', line: 260, sourceId: 'r2', targetId: 'r3' },
    ];
    const splitMega = buildClusterGraph(megaOnlyLines, megaDecls, [], { symbolEdges: megaEdges });
    expect(splitMega.clusters).toHaveLength(2);
    expect(splitMega.clusters.every(c => c.kind === 'community' && c.symbolCount === 3)).toBe(true);
  });

  it('detects inter-community SCC cycles, caps clusters, attaches exact unitIds, and enforces inline byte budget', () => {
    const fileLines = new Map<string, number>([
      ['a.ts', 200],
      ['b.ts', 300],
      ['c.ts', 100],
      ['d.ts', 50],
      ['e.ts', 40],
    ]);
    const declarations = new Map<string, readonly SourceDeclaration[]>([
      ['a.ts', [decl('da', 'alpha', 1, 200)]],
      ['b.ts', [decl('db', 'beta', 1, 300)]],
      ['c.ts', [decl('dc', 'gamma', 1, 100)]],
      ['d.ts', [decl('dd', 'delta', 1, 50)]],
      ['e.ts', [decl('de', 'eps', 1, 40)]],
    ]);
    const edges: FileGraphEdge[] = [
      { from: 'a.ts', to: 'b.ts', weight: 2 },
      { from: 'b.ts', to: 'a.ts', weight: 3 },
      { from: 'b.ts', to: 'c.ts', weight: 1 },
    ];
    const fileOwners = new Map<string, readonly string[]>([
      ['a.ts', ['unit-a']],
      ['b.ts', ['unit-b']],
      ['d.ts', ['unit-d']],
    ]);

    const full = buildClusterGraph(fileLines, new Map(), edges, {
      fileOwners,
      maxClusters: 10,
    });
    expect(full.clusters.find(c => c.sampleFiles.includes('d.ts'))?.unitIds).toEqual(['unit-d']);
    expect(full.clusters.find(c => c.sampleFiles.includes('e.ts'))?.unitIds).toEqual([]);

    const capped = buildClusterGraph(fileLines, new Map(), edges, { maxClusters: 2 });
    expect(capped.clusters.length).toBeLessThanOrEqual(2);

    const withDecls = buildClusterGraph(fileLines, declarations, edges, { maxInlineBytes: 48 * 1024 });
    expect(Object.keys(withDecls.fileDeclarations ?? {}).sort()).toEqual(['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts']);

    const tightDecls = buildClusterGraph(fileLines, declarations, edges, { maxInlineBytes: 16 });
    expect(tightDecls.fileDeclarations).toBeUndefined();
  });

  it('splits unit internal edges and inbound/outbound boundary seams in buildUnitGraph', () => {
    const fileLines = new Map<string, number>([
      ['a.ts', 15],
      ['b.ts', 25],
      ['ext.ts', 10],
    ]);
    const declarations = new Map<string, readonly SourceDeclaration[]>([
      ['a.ts', [decl('d-a', 'a', 1, 10)]],
      ['b.ts', [decl('d-b', 'b', 1, 10)]],
    ]);
    const edges: CrossFileEdge[] = [
      { from: 'a.ts', to: 'b.ts', kind: 'call', name: 'b', line: 4 },
      { from: 'b.ts', to: 'ext.ts', kind: 'call', name: 'extFn', line: 8 },
      { from: 'ext.ts', to: 'a.ts', kind: 'call', name: 'a', line: 2 },
    ];

    const unitGraph = buildUnitGraph(['a.ts', 'b.ts'], fileLines, declarations, edges, ['a.ts']);
    expect(unitGraph.files).toEqual({ 'a.ts': 15, 'b.ts': 25 });
    expect(unitGraph.entryPoints).toEqual(['a.ts']);
    expect(unitGraph.internalEdges).toEqual([{ from: 'a.ts', to: 'b.ts', kind: 'call', name: 'b', lines: [4] }]);
    expect(unitGraph.boundarySeams).toEqual([
      { direction: 'inbound', from: 'ext.ts', to: 'a.ts', kind: 'call', name: 'a', lines: [2] },
      { direction: 'outbound', from: 'b.ts', to: 'ext.ts', kind: 'call', name: 'extFn', lines: [8] },
    ]);
  });
});
