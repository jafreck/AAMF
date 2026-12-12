import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb, openReadOnly } from '@jafreck/lore';
import { parseMigrationSpec, type TaskSpec } from '../../src/spec/index.js';
import {
  extractSourceGraphSnapshot,
  sliceTaskContext,
  sliceUnitBoundaryContext,
  type BoundaryUnitLike,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';

function seedContextDb(dbPath: string): void {
  const db = openDb(dbPath);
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
  } finally {
    db.close();
  }
}

describe('analysis/context-slicer', () => {
  let workDir: string;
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

  beforeEach(async () => {
    workDir = join(import.meta.dirname, `.tmp-slicer-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
    const dbPath = join(workDir, 'kb.db');
    seedContextDb(dbPath);
    const db = openReadOnly(dbPath, { consumer: 'slicer-test' });
    try {
      graph = extractSourceGraphSnapshot(db, { branch: 'main' });
    } finally {
      db.close();
    }
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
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
      ].join('\n'),
    };

    const opts = {
      spec,
      fileMappings: {
        'src/api.c': 'crates/api/src/api.rs',
        'src/bitstream.c': 'crates/codec/src/bitstream.rs',
        'src/frame.h': 'crates/types/src/frame.rs',
      },
      skeletonFiles: ['crates/codec/src/lib.rs', 'crates/codec/src/codec.rs'],
      skeletonInterfaces: [
        { filePath: 'crates/codec/src/lib.rs', unitId: 'codec', signatures: ['pub fn encode_block(f: &Frame) -> i32'] },
      ],
      readFileText: (p: string) => fakeFiles[p],
    };

    const packet1 = sliceTaskContext(task, graph, opts);
    const packet2 = sliceTaskContext(task, graph, opts);

    expect(packet1).toEqual(packet2);
    expect(packet1.truncated).toBe(false);
    expect(packet1.actualBytes).toBeLessThanOrEqual(packet1.maxBytes);
    expect(packet1.pinnedSourcePaths).toEqual(['src/codec.c']);
    expect(packet1.pinnedSkeletonPaths).toEqual(['crates/codec/src/codec.rs', 'crates/codec/src/lib.rs']);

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
      ...task, sourceFiles: ['src/codec.c', 'src/bitstream.c'],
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
      skeletonFiles: ['crates/codec/src/codec.rs'],
      readFileText: () => hugeSource,
    });

    expect(packet.truncated).toBe(true);
    expect(packet.actualBytes).toBeLessThanOrEqual(1_200);
    expect(Buffer.byteLength(JSON.stringify(packet), 'utf-8')).toBeLessThanOrEqual(1_200);
    expect(packet.pinnedSourcePaths).toEqual(['src/codec.c']);
    expect(packet.pinnedSkeletonPaths).toEqual(['crates/codec/src/codec.rs']);

    // Extremely tight budget drops trailing queues while preserving pinned paths
    const tiny = sliceTaskContext(task, graph, {
      maxBytes: 512,
      skeletonFiles: ['crates/codec/src/codec.rs'],
      skeletonInterfaces: [{ filePath: 'crates/codec/src/codec.rs', signatures: ['pub fn a()', 'pub fn b()'] }],
      readFileText: () => hugeSource,
    });
    expect(tiny.truncated).toBe(true);
    expect(tiny.actualBytes).toBeLessThanOrEqual(512);
    expect(tiny.pinnedSourcePaths).toEqual(['src/codec.c']);
    expect(tiny.pinnedSkeletonPaths).toEqual(['crates/codec/src/codec.rs']);
  });

  it('sliceUnitBoundaryContext extracts outbound prereq refs, ranked inbound API surface, upstream skeletons, and enforces maxBytes', () => {
    const units: BoundaryUnitLike[] = [
      { id: 'types', sourceFiles: ['src/frame.h'], dependsOn: [] },
      { id: 'bitstream', sourceFiles: ['src/bitstream.c'], dependsOn: [] },
      { id: 'codec', sourceFiles: ['src/codec.c'], dependsOn: ['types', 'bitstream'] },
      { id: 'api', sourceFiles: ['src/api.c'], dependsOn: ['codec', 'types'] },
    ];

    const codecUnit = units[2]!;
    const upstreamSkeletons = {
      'crates/types/src/lib.rs': 'pub struct Frame { pub len: usize }\n',
      'crates/bitstream/src/lib.rs': 'pub fn bit_write(bits: u64) { todo!() }\n',
    };

    const packet1 = sliceUnitBoundaryContext(codecUnit, units, graph, { upstreamSkeletons });
    const packet2 = sliceUnitBoundaryContext(codecUnit, units, graph, { upstreamSkeletons });

    expect(packet1).toEqual(packet2);
    expect(packet1.unitId).toBe('codec');
    expect(packet1.truncated).toBe(false);
    expect(packet1.actualBytes).toBeLessThanOrEqual(packet1.maxBytes);

    // Outbound calls & type refs grouped by prerequisite unit
    expect(packet1.outboundByUnit).toEqual({
      bitstream: [
        {
          name: 'bit_write',
          kind: 'function',
          signature: 'void bit_write(uint64_t bits)',
          sourceFile: 'src/bitstream.c',
        },
      ],
      types: [
        {
          name: 'Frame',
          kind: 'struct',
          signature: 'typedef struct Frame { size_t len; } Frame;',
          sourceFile: 'src/frame.h',
        },
      ],
    });

    // Inbound API surface called by downstream `api` unit
    expect(packet1.inboundSurface).toEqual([
      {
        name: 'encode_block',
        kind: 'function',
        signature: 'int encode_block(const Frame *f)',
        sourceFile: 'src/codec.c',
        refCount: 1,
      },
    ]);

    // Compiled upstream skeleton excerpts sorted by path
    expect(packet1.upstreamSkeletonExcerpts.map((e) => e.filePath)).toEqual([
      'crates/bitstream/src/lib.rs',
      'crates/types/src/lib.rs',
    ]);

    // Byte-budget cap trims huge skeleton excerpts cleanly and sets truncated=true
    const hugeSkeleton = Array.from({ length: 200 }, (_, i) => `pub fn helper_${i}() -> i32 { todo!() }`).join('\n');
    const bounded = sliceUnitBoundaryContext(codecUnit, units, graph, {
      maxBytes: 1_024,
      upstreamSkeletons: {
        'crates/types/src/lib.rs': hugeSkeleton,
        'crates/bitstream/src/lib.rs': hugeSkeleton,
      },
    });
    expect(bounded.truncated).toBe(true);
    expect(bounded.actualBytes).toBeLessThanOrEqual(1_024);
    expect(Buffer.byteLength(JSON.stringify(bounded), 'utf-8')).toBeLessThanOrEqual(1_024);
    // Outbound and inbound signatures survive excerpt truncation
    expect(bounded.inboundSurface).toHaveLength(1);

    // Ultra-tight budget drops trailing outbound/inbound entries to guarantee maxBytes
    const tight = sliceUnitBoundaryContext(codecUnit, units, graph, {
      maxBytes: 512,
      upstreamSkeletons: { 'crates/types/src/lib.rs': hugeSkeleton },
    });
    expect(tight.truncated).toBe(true);
    expect(tight.actualBytes).toBeLessThanOrEqual(512);
    expect(Buffer.byteLength(JSON.stringify(tight), 'utf-8')).toBeLessThanOrEqual(512);
  });
});
