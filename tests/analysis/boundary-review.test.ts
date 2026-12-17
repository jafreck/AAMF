import { describe, expect, it } from 'vitest';
import {
  computePreProposalBoundarySummary,
  computeProposalBoundaryReview,
  type ArchitectureProposal,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';
import { PromptAssembler } from '../../src/agents/index.js';
import { parseMigrationSpec } from '../../src/spec/index.js';

function makeGraph(): SourceGraphSnapshot {
  const files = [
    { id: 1, path: 'include/errors.h', branch: 'main', language: 'c', size_bytes: 200, last_hash: 'h1', source: '', layer: 'baseline', generation: 0 },
    { id: 2, path: 'src/core.c', branch: 'main', language: 'c', size_bytes: 500, last_hash: 'h2', source: '', layer: 'baseline', generation: 0 },
    { id: 3, path: 'src/storage.c', branch: 'main', language: 'c', size_bytes: 500, last_hash: 'h3', source: '', layer: 'baseline', generation: 0 },
    { id: 4, path: 'src/query.c', branch: 'main', language: 'c', size_bytes: 500, last_hash: 'h4', source: '', layer: 'baseline', generation: 0 },
  ];
  const symbols = [
    { id: 10, file_id: 1, file_path: 'include/errors.h', name: 'ERR_BUSY', kind: 'constant', start_line: 1, end_line: 1, signature: '#define ERR_BUSY 5', is_exported: 1 },
    { id: 20, file_id: 2, file_path: 'src/core.c', name: 'core_init', kind: 'function', start_line: 1, end_line: 20, signature: 'int core_init(void)', is_exported: 1 },
    { id: 30, file_id: 3, file_path: 'src/storage.c', name: 'page_read', kind: 'function', start_line: 1, end_line: 20, signature: 'int page_read(void)', is_exported: 1 },
    { id: 40, file_id: 4, file_path: 'src/query.c', name: 'run_query', kind: 'function', start_line: 1, end_line: 20, signature: 'int run_query(void)', is_exported: 1 },
  ];

  const callEdges = [
    // Normal downstream -> upstream call
    {
      caller_id: 40, caller_name: 'run_query', caller_kind: 'function', caller_file_path: 'src/query.c',
      callee_id: 30, callee_name: 'page_read', callee_kind: 'function', callee_file_path: 'src/storage.c',
      call_line: 10, call_kind: 'direct', resolution_method: 'scip_definition',
    },
    // Inverted upstream -> downstream call (core calls query!)
    {
      caller_id: 20, caller_name: 'core_init', caller_kind: 'function', caller_file_path: 'src/core.c',
      callee_id: 40, callee_name: 'run_query', callee_kind: 'function', callee_file_path: 'src/query.c',
      call_line: 12, call_kind: 'direct', resolution_method: 'scip_definition',
    },
    // Unresolved callback / macro edge
    {
      caller_id: 30, caller_name: 'page_read', caller_kind: 'function', caller_file_path: 'src/storage.c',
      callee_id: null, callee_name: 'VFS_CALLBACK_HOOK', callee_kind: null, callee_file_path: null,
      call_line: 15, call_kind: 'indirect', resolution_method: 'unresolved',
    },
  ];

  const typeRefs = [
    {
      symbol_id: 20, symbol_name: 'core_init', symbol_kind: 'function', symbol_file_path: 'src/core.c',
      type_id: 10, type_name: 'ERR_BUSY', type_kind: 'constant', type_file_path: 'include/errors.h',
      ref_kind: 'type_use', resolution_method: 'scip_definition',
    },
    {
      symbol_id: 30, symbol_name: 'page_read', symbol_kind: 'function', symbol_file_path: 'src/storage.c',
      type_id: 10, type_name: 'ERR_BUSY', type_kind: 'constant', type_file_path: 'include/errors.h',
      ref_kind: 'type_use', resolution_method: 'scip_definition',
    },
    {
      symbol_id: 40, symbol_name: 'run_query', symbol_kind: 'function', symbol_file_path: 'src/query.c',
      type_id: 10, type_name: 'ERR_BUSY', type_kind: 'constant', type_file_path: 'include/errors.h',
      ref_kind: 'macro', resolution_method: 'heuristic',
    },
  ];

  return {
    branch: 'main',
    rootDir: '/repo',
    files,
    symbols,
    callEdges,
    typeRefs,
    relationships: [],
    fileByPath: new Map(files.map((f) => [f.path, f])),
    pathByFileId: new Map(files.map((f) => [f.id, f.path])),
    symbolsByFile: new Map([
      ['include/errors.h', [symbols[0]!]],
      ['src/core.c', [symbols[1]!]],
      ['src/storage.c', [symbols[2]!]],
      ['src/query.c', [symbols[3]!]],
    ]),
    symbolById: new Map(symbols.map((s) => [s.id, s])),
    symbolMetricsById: new Map(),
    fileCallAdjacency: new Map([
      ['src/query.c', ['src/storage.c']],
      ['src/core.c', ['src/query.c']],
    ]),
    fileSccs: [],
  } as unknown as SourceGraphSnapshot;
}

describe('Pillar 1: $0 Lore Boundary Review Report & Layer 2 Charter', () => {
  it('rejects unknown boundary and cycle-break units without hiding known inversions', () => {
    const graph = makeGraph();
    const proposal: ArchitectureProposal = { units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: [], dependsOn: [] }] };
    expect(() => computeProposalBoundaryReview({ ...proposal, boundaryContracts: [{ unitId: 'missing', contract: 'x' }] }, graph))
      .toThrow(/unknown unit: missing/);
    expect(() => computeProposalBoundaryReview({ ...proposal, cycleBreaks: [{ fromUnit: 'core', toUnit: 'missing', contract: 'x' }] }, graph))
      .toThrow(/unknown unit: missing/);
  });

  it('computes pre-proposal header hubs, unresolved macro/callback edges, and post-proposal inverted edges', () => {
    const graph = makeGraph();

    const pre = computePreProposalBoundarySummary(graph);
    expect(pre.headerOwnedConstants.some((h) => h.symbolName === 'ERR_BUSY' && h.filePath === 'include/errors.h')).toBe(true);
    expect(pre.unresolvedMacroOrCallbackEdges.some((e) => e.symbolName === 'VFS_CALLBACK_HOOK')).toBe(true);
    expect(pre.topCrossFileHubs.some((h) => h.filePath === 'include/errors.h')).toBe(true);
    expect(pre.summaryMarkdown).toContain('ERR_BUSY');
    expect(pre.summaryMarkdown).toContain('VFS_CALLBACK_HOOK');

    const proposal: ArchitectureProposal = {
      units: [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['include/errors.h', 'src/core.c'], dependsOn: [] },
        { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/storage.c'], dependsOn: ['core'] },
        { id: 'query', name: 'Query', targetPath: 'crates/query', sourceFiles: ['src/query.c'], dependsOn: ['storage'] },
      ],
    };

    const review = computeProposalBoundaryReview(proposal, graph);
    expect(review.crossUnitCallEdges.length).toBeGreaterThanOrEqual(2);
    expect(review.crossUnitTypeEdges.some((t) => t.typeName === 'ERR_BUSY')).toBe(true);
    // core -> query is a strict inversion because query transitively depends on core!
    const inv = review.invertedEdges.find((e) => e.fromUnit === 'core' && e.toUnit === 'query');
    expect(inv).toBeDefined();
    expect(inv?.strictInversion).toBe(true);
    expect(inv?.symbolName).toBe('run_query');
    expect(review.headerOwnedConstants.some((h) => h.symbolName === 'ERR_BUSY' && h.unitId === 'core')).toBe(true);
    expect(review.summaryMarkdown).toContain('[INVERTED: upstream->downstream]');
    expect(review.summaryMarkdown).toContain('run_query');
  });

  it('includes charter.md in Layer 2 unit prefix with deterministic SHA-256 caching', async () => {
    const spec = parseMigrationSpec({
      projectName: 'charter-demo',
      source: { path: './src', language: 'c' },
      target: { outputPath: './out', language: 'rust' },
    });
    const assembler = new PromptAssembler(spec);
    assembler.registerUnitPrefix('core', {
      architecture: 'Unit core',
      charterMd: '# Charter\n- Error codes live in core::ErrorCode.\n- Connection mutex owned by runtime.',
      patternsMd: '# Patterns\nUse Result<T, ErrorCode>.',
    });

    const p1 = await assembler.assemble({ role: 'implementer', unitId: 'core' });
    const p2 = await assembler.assemble({ role: 'implementer', unitId: 'core' });
    expect(p1.unitPrefix).toContain('## Cross-Cutting Contract Charter (charter.md)');
    expect(p1.unitPrefix).toContain('Error codes live in core::ErrorCode.');
    expect(p1.layer2Sha256).toBe(p2.layer2Sha256);
  });
});
