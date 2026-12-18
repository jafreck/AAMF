import { describe, it, expect, beforeAll } from 'vitest';
import { openDb } from '@jafreck/lore';
import { parseMigrationSpec, type TaskSpec } from '../../src/spec/index.js';
import { renderTargetContext } from '../../src/analysis/target-context.js';
import {
  buildScipSharedTypeInventory,
  extractSourceGraphSnapshot,
  sliceTaskContext,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';

function contextGraph(): SourceGraphSnapshot {
  const db = openDb(':memory:');
  try {
    db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
    const insFile = db.prepare(
      `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 400, 'baseline', 0)`,
    );
    const fCaller = Number(insFile.run('src/api.c').lastInsertRowid);
    const fTarget = Number(insFile.run('src/codec.c').lastInsertRowid);
    const fHelper = Number(insFile.run('src/bitstream.c').lastInsertRowid);
    const fTypes = Number(insFile.run('src/frame.h').lastInsertRowid);

    const insSym = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'baseline', 0)`,
    );
    const sApi = Number(insSym.run(fCaller, 'api_compress', 'function', 0, 12, 'size_t api_compress(const Frame *f)', 1).lastInsertRowid);
    const sEncode = Number(insSym.run(fTarget, 'encode_block', 'function', 0, 19, 'int encode_block(const Frame *f)', 1).lastInsertRowid);
    const sBitWrite = Number(insSym.run(fHelper, 'bit_write', 'function', 0, 14, 'void bit_write(uint64_t bits)', 0).lastInsertRowid);
    const sFrame = Number(insSym.run(fTypes, 'Frame', 'struct', 0, 9, 'typedef struct Frame { size_t len; } Frame;', 1).lastInsertRowid);

    const insCall = db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
       VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
    );
    insCall.run(sApi, fCaller, sEncode, 'encode_block', 6);
    insCall.run(sEncode, fTarget, sBitWrite, 'bit_write', 11);

    db.prepare(
      `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method, layer, generation)
       VALUES (?, ?, ?, 'Frame', 'Frame', 'param', 1, 'scip_definition', 'baseline', 0)`,
    ).run(fTarget, sEncode, sFrame);
    return extractSourceGraphSnapshot(db, { branch: 'main' });
  } finally {
    db.close();
  }
}

describe('analysis/context-slicer', () => {
  it('renders literal target excerpts with exact line numbers and a UTF-8 byte budget', () => {
    const result = renderTargetContext('tree-123', [
      { path: 'api.toy', firstLine: 3, lines: ['def divide(n=10 // 2): # retain the default', 'é'.repeat(100)] },
    ], 200);
    expect(result).toContain('Target tree tree-123');
    expect(result).toContain('"api.toy":3 (source)\n    3: def divide(n=10 // 2): # retain the default');
    expect(result).toContain('Additional target context omitted.');
    expect(Buffer.byteLength(result!)).toBeLessThanOrEqual(200);
  });
  let graph: SourceGraphSnapshot;

  const task: TaskSpec = {
    id: 'codec-t01',
    unitId: 'codec',
    name: 'Codec: encode_block',
    description: 'Migrate encode_block',
    sourceFiles: ['src/codec.c'],
    symbolNames: ['encode_block'],
    ownedPaths: ['crates/codec/src/codec.rs'],
    dependsOn: [],
    difficulty: 'medium',
    estimatedLines: 20,
    acceptanceCriteria: ['Compile and pass tests'],
  };

  beforeAll(() => {
    graph = contextGraph();
  });

  it.each(['src/Conditional.cs', 'src/generated'])('honors indexed C# build directives in %s', (file) => {
    const fileByPath = new Map(graph.fileByPath);
    fileByPath.set(file, { ...graph.fileByPath.get('src/codec.c')!, path: file, language: 'csharp' });
    const packet = sliceTaskContext({ ...task, sourceFiles: [file], symbolNames: [] }, { ...graph, fileByPath }, {
      buildProfiles: [{ name: 'portable', defines: ['PORTABLE'] }],
      readFileText: () => '#if PORTABLE\npublic class Api {}\n#endif',
    });
    expect(packet.buildProfileHints).toEqual([
      { filePath: file, line: 1, directive: '#if PORTABLE', matchedProfiles: ['portable'], matchedDefines: ['PORTABLE'] },
    ]);
  });

  it('only reports conditionals from the file language and declared profiles', () => {
    const text = [
      '#ifdef UNDECLARED',
      '#ifdef RELEASE',
      '#if defined(FEATURE) /* ' + 'documented build switch '.repeat(8) + '*/',
      '#endif',
    ].join('\n');
    const options = {
      buildProfiles: [{ name: 'release', defines: ['-DFEATURE=1', 'invalid define'] }],
      readFileText: () => text,
    };
    expect(sliceTaskContext(task, graph, options).buildProfileHints).toEqual([
      {
        filePath: 'src/codec.c', line: 3, directive: text.split('\n')[2]!.slice(0, 157) + '...',
        matchedProfiles: ['release'], matchedDefines: ['-DFEATURE=1'],
      },
    ]);
    expect(sliceTaskContext({ ...task, sourceFiles: ['notes.txt'], symbolNames: [] }, graph, options).buildProfileHints).toEqual([]);
    expect(sliceTaskContext(task, graph, { ...options, buildProfiles: [] }).buildProfileHints).toEqual([]);
  });

  it('includes 1-hop callers, callees, referenced types, skeleton refs, and #ifdef build-profile hints deterministically', () => {
    const spec = parseMigrationSpec({
      projectName: 'codec-demo',
      source: {
        path: '/src',
        language: 'c',
        buildProfiles: [
          { name: 'avx2', defines: ['ENABLE_AVX2=1'] },
          { name: 'legacy-v1', defines: ['LEGACY_FORMAT'] },
        ],
      },
      target: { outputPath: '/out', language: 'rust' },
    });

    const fakeFiles: Record<string, string> = {
      'src/codec.c': [
        '#include "frame.h"',
        '#ifdef ENABLE_AVX2',
        'static void fast_path(void) {}',
        '#elif defined(LEGACY_FORMAT)',
        'static void legacy_path(void) {}',
        '#endif',
        'int encode_block(const Frame *f) {',
        '  bit_write(f->len);',
        '  return 0;',
        '}',
        ...Array(10).fill('// trailing source'),
      ].join('\n'),
    };

    const opts = {
      spec,
      fileMappings: {
        'src/api.c': 'crates/api/src/api.rs',
        'src/bitstream.c': 'crates/codec/src/bitstream.rs',
        'src/frame.h': 'crates/types/src/frame.rs',
      },
      readFileText: (p: string) => fakeFiles[p],
    };

    const packet1 = sliceTaskContext(task, graph, opts);
    const packet2 = sliceTaskContext(task, graph, opts);

    expect(packet1).toEqual(packet2);
    expect(packet1.truncated).toBe(false);
    expect(packet1.actualBytes).toBeLessThanOrEqual(packet1.maxBytes);
    expect(packet1.pinnedSourcePaths).toEqual(['src/codec.c']);

    expect(packet1.oneHopCallers).toHaveLength(1);
    expect(packet1.oneHopCallers[0]).toMatchObject({
      direction: 'caller',
      symbolName: 'api_compress',
      sourceFile: 'src/api.c',
      targetFile: 'crates/api/src/api.rs',
      signature: 'size_t api_compress(const Frame *f)',
    });

    expect(packet1.oneHopCallees).toHaveLength(1);
    expect(packet1.oneHopCallees[0]).toMatchObject({
      direction: 'callee',
      symbolName: 'bit_write',
      sourceFile: 'src/bitstream.c',
      targetFile: 'crates/codec/src/bitstream.rs',
    });

    expect(packet1.referencedTypes).toHaveLength(1);
    expect(packet1.referencedTypes[0]).toMatchObject({
      direction: 'type',
      symbolName: 'Frame',
      sourceFile: 'src/frame.h',
      targetFile: 'crates/types/src/frame.rs',
    });

    expect(packet1.buildProfileHints).toEqual([
      {
        filePath: 'src/codec.c',
        line: 2,
        directive: '#ifdef ENABLE_AVX2',
        matchedProfiles: ['avx2'],
        matchedDefines: ['ENABLE_AVX2=1'],
      },
      {
        filePath: 'src/codec.c',
        line: 4,
        directive: '#elif defined(LEGACY_FORMAT)',
        matchedProfiles: ['legacy-v1'],
        matchedDefines: ['LEGACY_FORMAT'],
      },
    ]);
  });

  it('identifies out-of-line declarations from SCIP provenance without confusing assigned definitions', () => {
    const symbolsByFile = new Map(graph.symbolsByFile);
    symbolsByFile.set('src/codec.c', symbolsByFile.get('src/codec.c')!.map((s) => ({
      ...s, definition_path: '/src/src/bitstream.c',
    })));
    const declarationGraph = { ...graph, symbolsByFile };
    const packet = sliceTaskContext(task, declarationGraph, { sourceRoot: '/src' });
    expect(packet.outOfLineDeclarations).toEqual([{
      symbolName: 'encode_block', declarationFile: 'src/codec.c', definitionFile: 'src/bitstream.c',
    }]);
    expect(sliceTaskContext({
      ...task, sourceFiles: ['src/codec.c', 'src/bitstream.c'], symbolNames: ['encode_block', 'bit_write'],
    }, declarationGraph, { sourceRoot: '/src' }).outOfLineDeclarations).toBeUndefined();
    expect(sliceTaskContext(task, graph, { sourceRoot: '/src' }).outOfLineDeclarations).toBeUndefined();
  });

  it('pins partial-function source ranges and excludes sibling calls and type references', () => {
    const text = Array.from({ length: 20 }, (_, i) => `source line ${i + 1}`).join('\n');
    const early = sliceTaskContext({
      ...task,
      sourceRanges: [{ filePath: 'src/codec.c', startLine: 1, endLine: 10 }],
    }, graph, { readFileText: () => text });
    const late = sliceTaskContext({
      ...task,
      sourceRanges: [{ filePath: 'src/codec.c', startLine: 11, endLine: 20 }],
    }, graph, { readFileText: () => text });

    expect(early.sourceSpans).toMatchObject([{ startLine: 1, endLine: 10 }]);
    expect(late.sourceSpans).toMatchObject([{ startLine: 11, endLine: 20 }]);
    expect(early.sourceSpans[0]!.snippet).toBe(text.split('\n').slice(0, 10).join('\n'));
    expect(late.sourceSpans[0]!.snippet).toBe(text.split('\n').slice(10).join('\n'));
    expect(early.oneHopCallees).toEqual([]);
    expect(late.oneHopCallees.map((s) => s.symbolName)).toEqual(['bit_write']);
    expect(early.referencedTypes.map((s) => s.symbolName)).toEqual(['Frame']);
    expect(late.referencedTypes).toEqual([]);

    const declarations = sliceTaskContext({
      ...task,
      symbolNames: [],
      sourceRanges: [{ filePath: 'src/codec.c', startLine: 21, endLine: 25 }],
    }, graph, { readFileText: () => text + '\n' + Array(5).fill('declaration').join('\n') });
    expect(declarations.sourceSpans).toMatchObject([{
      startLine: 21, endLine: 25, symbolNames: [], snippet: Array(5).fill('declaration').join('\n'),
    }]);
    expect(declarations.oneHopCallees).toEqual([]);
  });

  it('strictly enforces maxBytes budget with truncation markers while preserving pinned paths', () => {
    const hugeSource = Array.from({ length: 200 }, (_, i) => `  int v_${i} = ${i} * 123456789; // line ${i + 1}`).join('\n');

    const packet = sliceTaskContext(task, graph, {
      maxBytes: 1_200,
      readFileText: () => hugeSource,
    });

    expect(packet.truncated).toBe(true);
    expect(packet.actualBytes).toBeLessThanOrEqual(1_200);
    expect(Buffer.byteLength(JSON.stringify(packet), 'utf-8')).toBeLessThanOrEqual(1_200);
    expect(packet.pinnedSourcePaths).toEqual(['src/codec.c']);

    // Extremely tight budget drops trailing queues while preserving pinned paths
    const tiny = sliceTaskContext(task, graph, {
      maxBytes: 512,
      readFileText: () => hugeSource,
    });
    expect(tiny.truncated).toBe(true);
    expect(tiny.actualBytes).toBeLessThanOrEqual(512);
    expect(tiny.pinnedSourcePaths).toEqual(['src/codec.c']);
  });

  it('provides chunks for wide single lines and never claims a partial range is inline', () => {
    const assignment = { ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine: 1, endLine: 1 }] };
    for (const maxBytes of [512, 65536]) {
      const packet = sliceTaskContext(assignment, graph, {
        maxBytes, readFileText: () => 'x'.repeat(maxBytes === 512 ? 440 : 13000),
      });

      expect(packet.assignedSourceCoverage[0]?.status).toBe('retrieval-required');
      expect(packet.sourceSpans[0]?.chunks?.map((c) => c.id)).toEqual(['src/codec.c:1-1']);
    }
    for (const startLine of [1, 2]) {
      const packet = sliceTaskContext({
        ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine, endLine: 2 }],
      }, graph, { readFileText: () => 'one line\n' });
      expect(packet.assignedSourceCoverage[0]?.status).toBe('unavailable');
      expect(packet.sourceSpans[0]?.snippet).toBeUndefined();
    }
  });

  it('drops optional cross-file context before assigned UTF-8 bytes and preserves exact retrieval ranges', () => {
    const assignment = { ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine: 1, endLine: 2 }] };
    const snippet = '// \u00e9'.repeat(48) + '\nreturn 0;';
    const opts = { readFileText: () => snippet, assignedInlineBytes: 2_000, assignedChunkLines: 1 };
    const full = sliceTaskContext(assignment, graph, opts);
    expect(full.referencedTypes).toMatchObject([{ symbolName: 'Frame', sourceFile: 'src/frame.h' }]);

    const compact = sliceTaskContext(assignment, graph, { ...opts, maxBytes: 850 });
    expect(compact.oneHopCallers).toEqual([]);
    expect(compact.sourceSpans[0]?.snippet).toBe(snippet);
    expect(compact.actualBytes).toBeLessThanOrEqual(850);

    const retrieval = sliceTaskContext(assignment, graph, { ...opts, maxBytes: 660 });
    expect(retrieval.assignedSourceCoverage).toEqual([
      { filePath: 'src/codec.c', startLine: 1, endLine: 2, status: 'retrieval-required' },
    ]);
    expect(retrieval.sourceSpans[0]?.chunks?.map(chunk => chunk.id)).toEqual(['src/codec.c:1-1', 'src/codec.c:2-2']);
    expect(retrieval.actualBytes).toBeLessThanOrEqual(660);
  });

  it('coalesces overlapping assignments and includes each selected type dependency only once', () => {
    const ref = graph.typeRefs[0]!;
    const frame = graph.symbolById.get(ref.type_id!)!;
    const relationship = {
      ref_id: 1, source_symbol_id: ref.symbol_id, source_name: ref.symbol_name, source_kind: ref.symbol_kind,
      source_file_id: ref.symbol_file_id, source_file_path: ref.symbol_file_path,
      target_symbol_id: frame.id, target_symbol_name: frame.name,
      target_kind: frame.kind, target_file_id: frame.file_id, target_file_path: 'src/frame.h',
      relationship_type: 'implements', line: 3, character: null, resolution_method: 'scip_definition',
    };
    const assignment = {
      ...task,
      sourceRanges: [
        { filePath: 'src/codec.c', startLine: 3, endLine: 4 },
        { filePath: 'src/codec.c', startLine: 1, endLine: 2 },
        { filePath: 'src/codec.c', startLine: 1, endLine: 3 },
        { filePath: 'src/codec.c', startLine: 7, endLine: 8 },
      ],
    };
    const options = { readFileText: () => '1\n2\n3\n4\n5\n6\n7\n8\n' };
    const withBoth = sliceTaskContext(assignment, { ...graph, relationships: [relationship] }, options);
    expect(withBoth.sourceSpans.map(({ startLine, endLine, snippet }) => [startLine, endLine, snippet]))
      .toEqual([[1, 4, '1\n2\n3\n4'], [7, 8, '7\n8']]);
    expect(withBoth.referencedTypes).toMatchObject([{ symbolName: 'Frame', refKind: 'param' }]);

    const relationshipsOnly = {
      ...graph,
      typeRefs: [],
      relationships: [
        { ...relationship, line: 6 },
        { ...relationship, target_symbol_id: null, target_symbol_name: 'Unresolved' },
        relationship,
      ],
    };
    expect(sliceTaskContext(assignment, relationshipsOnly, options).referencedTypes)
      .toMatchObject([{ symbolName: 'Frame', sourceFile: 'src/frame.h', refKind: 'implements' }]);
    expect(sliceTaskContext({
      ...assignment, sourceRanges: [{ filePath: 'src/codec.c', startLine: 1, endLine: 2 }],
    }, relationshipsOnly, options).referencedTypes).toEqual([]);
    expect(sliceTaskContext(assignment, relationshipsOnly, { ...options, includeNeighborSignatures: false }).referencedTypes)
      .toEqual([]);
  });

  it('lists only confirmed intra-unit types with references from distinct files for the unit spine', () => {
    const ref = graph.typeRefs[0]!;
    const frame = graph.symbolById.get(ref.type_id!)!;
    const header = 'src/frame.h';
    const other = { ...frame, id: frame.id + 100, signature: null, name: 'Block' };
    const singleFile = { ...frame, id: frame.id + 101, name: 'CodecPrivate' };
    const external = { ...frame, id: frame.id + 102, name: 'External' };
    const sourceFiles = ['src/codec.c', 'src/api.c', 'src/bitstream.c', header];
    const snapshot = {
      ...graph,
      symbolById: new Map([...graph.symbolById, ...[other, singleFile, external].map(type => [type.id, type] as const)]),
      typeRefs: [
        ref,
        { ...ref, symbol_file_path: 'src/api.c', type_file_path: null },
        { ...ref, symbol_file_path: 'src/bitstream.c' },
        { ...ref, symbol_file_path: 'outside.c' },
        { ...ref, type_id: other.id, type_name: other.name },
        { ...ref, type_id: other.id, type_name: other.name, symbol_file_path: 'src/api.c' },
        { ...ref, type_id: singleFile.id, type_name: singleFile.name },
        { ...ref, type_id: singleFile.id, type_name: singleFile.name, ref_line: 2 },
        { ...ref, type_id: external.id, type_file_path: 'outside.h' },
        { ...ref, type_id: external.id, type_file_path: 'outside.h', symbol_file_path: 'src/api.c' },
        { ...ref, type_id: null, type_name: 'Unresolved' },
      ],
    };
    const inventory = buildScipSharedTypeInventory(snapshot, { sourceFiles });
    expect(inventory?.markdown.split('\n').slice(1)).toEqual([
      '- `Frame` (struct, 3 files, from `src/frame.h`)',
      '- `Block` (struct, 2 files, from `src/frame.h`)',
    ]);
    expect(inventory?.assignment).toMatchObject({
      sourceFiles: [header], symbolNames: ['Block', 'Frame'],
      sourceRanges: [{ filePath: header, startLine: 1, endLine: 10 }],
    });
    expect(buildScipSharedTypeInventory(snapshot, { sourceFiles: ['src/codec.c', header] })).toBeUndefined();
    expect(buildScipSharedTypeInventory(undefined, { sourceFiles })).toBeUndefined();
  });

  it('preserves long assigned ranges with disjoint retrieval chunks and never evicts source for optional signatures', () => {
    const text = Array.from({ length: 800 }, (_, i) => `source line ${i + 1}`).join('\n');
    const packet = sliceTaskContext({
      ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine: 20, endLine: 470 }],
      symbolNames: [],
    }, graph, { readFileText: () => text, assignedInlineBytes: 1024, assignedChunkLines: 200, includeNeighborSignatures: false });
    expect(packet.sourceSpans[0]!.snippet).toBeUndefined();
    expect(packet.sourceSpans[0]!.chunks).toEqual([
      { id: 'src/codec.c:20-219', filePath: 'src/codec.c', startLine: 20, endLine: 219 },
      { id: 'src/codec.c:220-419', filePath: 'src/codec.c', startLine: 220, endLine: 419 },
      { id: 'src/codec.c:420-470', filePath: 'src/codec.c', startLine: 420, endLine: 470 },
    ]);
    expect(packet.assignedSourceCoverage[0]!.status).toBe('retrieval-required');
    const inline = sliceTaskContext({ ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine: 20, endLine: 470 }] }, graph, { readFileText: () => text, assignedInlineBytes: 20_000 });
    expect(inline.sourceSpans[0]!.snippet?.split('\n')).toHaveLength(451);
    expect(inline.assignedSourceCoverage[0]!.status).toBe('inline');
    const unavailable = sliceTaskContext({ ...task, sourceRanges: [{ filePath: 'src/codec.c', startLine: 20, endLine: 470 }] }, graph, { readFileText: () => undefined });
    expect(unavailable.assignedSourceCoverage[0]!.status).toBe('unavailable');
    expect(() => sliceTaskContext({ ...task, symbolNames: ['missing_symbol'] }, graph, { readFileText: () => text }))
      .toThrow(/Cannot resolve assigned/);
  });

  it('does not visit graph edges when neighbors are disabled', () => {
    const guarded = new Proxy(graph, {
      get(target, key) {
        if (['callEdges', 'typeRefs', 'relationships'].includes(String(key))) throw new Error(`scanned ${String(key)}`);
        return Reflect.get(target, key);
      },
    });
    expect(sliceTaskContext(task, guarded, { includeNeighborSignatures: false }).sourceSpans)
      .toMatchObject([{ startLine: 1, endLine: 20 }]);
  });

});
