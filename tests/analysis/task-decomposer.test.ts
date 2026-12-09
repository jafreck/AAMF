import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb, openReadOnly } from '@jafreck/lore';
import { parseMigrationSpec } from '../../src/spec/index.js';
import {
  extractSourceGraphSnapshot,
  freezeExecutablePlan,
  validateArchitectureProposal,
  type ArchitectureProposal,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';

function createSpec() {
  return parseMigrationSpec({
    projectName: 'decomposer-test',
    source: { path: '/src', language: 'c' },
    target: { outputPath: '/out', language: 'rust' },
  });
}

function buildTestDb(dbPath: string): void {
  const db = openDb(dbPath);
  try {
    db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);

    const insFile = db.prepare(
      `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 500, 'baseline', 0)`,
    );
    const fTypes = Number(insFile.run('src/types.h').lastInsertRowid);
    const fCoreA = Number(insFile.run('src/core_a.c').lastInsertRowid);
    const fCoreB = Number(insFile.run('src/core_b.c').lastInsertRowid);
    const fBig = Number(insFile.run('src/big_engine.c').lastInsertRowid);
    const fCli = Number(insFile.run('src/cli.c').lastInsertRowid);

    const insSym = db.prepare(
      `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'baseline', 0)`,
    );
    const sRecord = Number(insSym.run(fTypes, 'Record', 'struct', 0, 29, 'struct Record', 1).lastInsertRowid);
    const sMacro = Number(insSym.run(fTypes, 'MAX_ITEMS', 'macro', 30, 31, '#define MAX_ITEMS 64', 0).lastInsertRowid);
    const sCoreA = Number(insSym.run(fCoreA, 'core_a', 'function', 0, 59, 'int core_a(Record *r)', 1).lastInsertRowid);
    const sCoreB = Number(insSym.run(fCoreB, 'core_b', 'function', 0, 59, 'int core_b(void)', 0).lastInsertRowid);
    // Giant file with 3 symbols totaling 600 lines (0..199, 200..399, 400..599 -> 1..200, 201..400, 401..600)
    const sBig1 = Number(insSym.run(fBig, 'engine_init', 'function', 0, 199, 'void engine_init(void)', 1).lastInsertRowid);
    const sBig2 = Number(insSym.run(fBig, 'engine_lock_step', 'function', 200, 399, 'void engine_lock_step(pthread_mutex_t *m)', 0).lastInsertRowid);
    const sBig3 = Number(insSym.run(fBig, 'engine_finish', 'function', 400, 599, 'void engine_finish(void)', 1).lastInsertRowid);
    const sCli = Number(insSym.run(fCli, 'run_cli', 'function', 0, 39, 'int run_cli(void)', 1).lastInsertRowid);

    const insCall = db.prepare(
      `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
       VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
    );
    // Strong SCC between core_a.c and core_b.c
    insCall.run(sCoreA, fCoreA, sCoreB, 'core_b', 10);
    insCall.run(sCoreB, fCoreB, sCoreA, 'core_a', 12);
    // CLI calls engine_init and core_a
    insCall.run(sCli, fCli, sBig1, 'engine_init', 5);
    insCall.run(sCli, fCli, sCoreA, 'core_a', 8);
    // engine_finish calls engine_lock_step
    insCall.run(sBig3, fBig, sBig2, 'engine_lock_step', 420);

    const insType = db.prepare(
      `INSERT INTO type_refs (file_id, symbol_id, type_id, type_name, type_name_bare, ref_kind, ref_line, resolution_method, layer, generation)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'baseline', 0)`,
    );
    // Strong type edge: core_a.c -> types.h (Record)
    insType.run(fCoreA, sCoreA, sRecord, 'Record', 'Record', 'param', 2, 'scip_definition');
    // Weak macro edge: cli.c -> types.h (MAX_ITEMS)
    insType.run(fCli, sCli, sMacro, 'MAX_ITEMS', 'MAX_ITEMS', 'macro', 4, 'scip_definition');
  } finally {
    db.close();
  }
}

describe('analysis/task-decomposer', () => {
  let workDir: string;
  let dbPath: string;
  let graph: SourceGraphSnapshot;

  beforeEach(async () => {
    workDir = join(import.meta.dirname, `.tmp-decomposer-${randomUUID()}`);
    await mkdir(workDir, { recursive: true });
    dbPath = join(workDir, 'kb.db');
    buildTestDb(dbPath);
    const db = openReadOnly(dbPath, { consumer: 'decomposer-test' });
    try {
      graph = extractSourceGraphSnapshot(db, { branch: 'main' });
    } finally {
      db.close();
    }
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  describe('Stage 1 validateArchitectureProposal', () => {
    it('accepts a valid proposal with full ownership, intact SCC, valid type prerequisites, and gap-free splits', () => {
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c'], dependsOn: ['types'] },
          { id: 'cli', name: 'CLI', targetPath: 'crates/cli', sourceFiles: ['src/cli.c'], dependsOn: ['core', 'engine'] },
        ],
        submoduleSplits: {
          'src/big_engine.c': [
            { targetPath: 'crates/engine/src/init.rs', startLine: 1, endLine: 200, symbols: ['engine_init'] },
            { targetPath: 'crates/engine/src/step.rs', startLine: 201, endLine: 400, symbols: ['engine_lock_step'] },
            { targetPath: 'crates/engine/src/finish.rs', startLine: 401, endLine: 600, symbols: ['engine_finish'] },
          ],
        },
      };

      const result = validateArchitectureProposal(proposal, graph, createSpec());
      expect(result.valid).toBe(true);
      expect(result.violations).toEqual([]);
      expect(result.repairPromptSummary).toBe('');
    });

    it('detects uncovered files, duplicate owners, unit cycles, cross-unit call SCCs, missing type prereqs, and bad splits', () => {
      const badProposal: ArchitectureProposal = {
        units: [
          { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/types.h', 'src/core_a.c'], dependsOn: ['u2'] },
          // Duplicate owner for src/core_a.c, splits SCC (core_a.c vs core_b.c), creates cycle u1 <-> u2, omits src/cli.c
          { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/core_a.c', 'src/core_b.c', 'src/big_engine.c'], dependsOn: ['u1'] },
        ],
        submoduleSplits: {
          'src/big_engine.c': [
            { targetPath: 'crates/u2/src/p1.rs', startLine: 10, endLine: 220 },
            // Overlaps with p1 and leaves trailing symbols uncovered
            { targetPath: 'crates/u2/src/p2.rs', startLine: 200, endLine: 350 },
            // Gap between 350 and 450
            { targetPath: 'crates/u2/src/p3.rs', startLine: 450, endLine: 500 },
          ],
        },
      };

      const result = validateArchitectureProposal(badProposal, graph, createSpec());
      expect(result.valid).toBe(false);
      const codes = new Set(result.violations.map((v) => v.code));
      expect(codes.has('unit-dag-cycle')).toBe(true);
      expect(codes.has('uncovered-source-file')).toBe(true);
      expect(codes.has('duplicate-source-owner')).toBe(true);
      expect(codes.has('invalid-submodule-split')).toBe(true);
      expect(result.repairPromptSummary).toContain('unit-dag-cycle');
      expect(result.repairPromptSummary).toContain('uncovered-source-file');

      // Cross-unit call SCC + missing strong type prerequisite check (without duplicate ownership)
      const splitSccProposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          // Missing dependsOn: ['types'] despite strong Record typeRef; splits core_a / core_b SCC
          { id: 'core-a', name: 'CoreA', targetPath: 'crates/core-a', sourceFiles: ['src/core_a.c'], dependsOn: [] },
          { id: 'core-b', name: 'CoreB', targetPath: 'crates/core-b', sourceFiles: ['src/core_b.c'], dependsOn: [] },
          { id: 'rest', name: 'Rest', targetPath: 'crates/rest', sourceFiles: ['src/big_engine.c', 'src/cli.c'], dependsOn: [] },
        ],
      };
      const splitRes = validateArchitectureProposal(splitSccProposal, graph, createSpec());
      expect(splitRes.valid).toBe(false);
      const splitCodes = new Set(splitRes.violations.map((v) => v.code));
      expect(splitCodes.has('cross-unit-call-scc')).toBe(true);
      expect(splitCodes.has('missing-type-prerequisite')).toBe(true);

      // Adding explicit cycleBreak + dependsOn resolves cross-unit SCC and type prerequisite
      const repaired: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core-a', name: 'CoreA', targetPath: 'crates/core-a', sourceFiles: ['src/core_a.c'], dependsOn: ['types'], externalContract: 'CoreAContract' },
          { id: 'core-b', name: 'CoreB', targetPath: 'crates/core-b', sourceFiles: ['src/core_b.c'], dependsOn: [] },
          { id: 'rest', name: 'Rest', targetPath: 'crates/rest', sourceFiles: ['src/big_engine.c', 'src/cli.c'], dependsOn: ['core-a'] },
        ],
      };
      expect(validateArchitectureProposal(repaired, graph, createSpec()).valid).toBe(true);
    });
  });

  describe('Stage 2 freezeExecutablePlan', () => {
    it('projects disjoint ownedPaths for split files, registers placeholder obligations, and computes deterministic planHash', () => {
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [], isPublicBoundary: true },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c'], dependsOn: ['types'] },
          { id: 'cli', name: 'CLI', targetPath: 'crates/cli', sourceFiles: ['src/cli.c'], dependsOn: ['core', 'engine'] },
        ],
        submoduleSplits: {
          'src/big_engine.c': [
            { targetPath: 'crates/engine/src/init.rs', startLine: 1, endLine: 200, symbols: ['engine_init'] },
            { targetPath: 'crates/engine/src/step.rs', startLine: 201, endLine: 400, symbols: ['engine_lock_step'] },
            { targetPath: 'crates/engine/src/finish.rs', startLine: 401, endLine: 600, symbols: ['engine_finish'] },
          ],
        },
      };

      const skeleton = {
        unitFiles: {
          types: ['crates/types/src/types.rs'],
          engine: ['crates/engine/src/init.rs', 'crates/engine/src/step.rs', 'crates/engine/src/finish.rs'],
        },
        placeholders: [
          { unitId: 'engine', filePath: 'crates/engine/src/init.rs', symbolName: 'engine_init' },
          { unitId: 'engine', filePath: 'crates/engine/src/step.rs', symbolName: 'engine_lock_step' },
        ],
      };

      const db = openReadOnly(dbPath, { consumer: 'freeze-test' });
      try {
        const res1 = freezeExecutablePlan(proposal, graph, createSpec(), skeleton, {
          db,
          maxLinesPerTask: 300,
          createdAt: '2026-12-08T00:00:00.000Z',
        });
        const res2 = freezeExecutablePlan(proposal, graph, createSpec(), skeleton, {
          db,
          maxLinesPerTask: 300,
          createdAt: '2026-12-09T12:34:56.000Z',
        });

        // Canonical planHash is independent of createdAt timestamp
        expect(res1.plan.planHash).toBe(res2.plan.planHash);
        expect(res1.plan.planHash).toMatch(/^[0-9a-f]{64}$/);

        // Engine split tasks have disjoint ownedPaths[]
        const engineTasks = res1.plan.tasks.filter((t) => t.unitId === 'engine');
        expect(engineTasks).toHaveLength(3);
        const enginePaths = engineTasks.flatMap((t) => t.ownedPaths);
        expect(new Set(enginePaths).size).toBe(3);

        // Concurrency/unsafe detection on engine_lock_step (pthread_mutex_t)
        const lockTask = engineTasks.find((t) => t.symbolNames.includes('engine_lock_step'))!;
        expect(lockTask.touchesConcurrencyOrUnsafe).toBe(true);
        expect(lockTask.difficulty).toBe('high');

        // Placeholders registered as open obligations assigned to their owning task
        expect(res1.placeholderObligations).toHaveLength(2);
        const lockObl = res1.placeholderObligations.find((o) => o.subject.includes('engine_lock_step'))!;
        expect(lockObl.kind).toBe('skeleton-placeholder');
        expect(lockObl.status).toBe('open');
        expect(lockObl.ownerTaskId).toBe(lockTask.id);

        // Width report matches FrozenPlan
        expect(res1.widthReport.totalTasks).toBe(res1.plan.tasks.length);
        expect(res1.plan.effectiveParallelWidth).toBe(res1.widthReport.effectiveParallelWidth);
        expect(res1.plan.serializationRatio).toBe(res1.widthReport.serializationRatio);
      } finally {
        db.close();
      }
    });

    it('emits automatic sequentialAfter edges when two tasks legitimately share a target file', () => {
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c', 'src/cli.c'], dependsOn: ['core'] },
        ],
        // Force two independent tasks in different units or same unit to target the same Rust file
        fileMappings: {
          'src/types.h': 'crates/shared/src/lib.rs',
          'src/cli.c': 'crates/shared/src/lib.rs',
        },
      };

      const res = freezeExecutablePlan(proposal, graph, createSpec(), { placeholders: [] }, {
        maxLinesPerTask: 250,
      });

      const sharingTasks = res.plan.tasks.filter((t) => t.ownedPaths.includes('crates/shared/src/lib.rs'));
      expect(sharingTasks).toHaveLength(2);

      const second = sharingTasks.find((t) => (t.sequentialAfter?.length ?? 0) > 0);
      const first = sharingTasks.find((t) => t.id !== second?.id);
      expect(second).toBeDefined();
      expect(first).toBeDefined();
      expect(second!.sequentialAfter).toContain(first!.id);
      expect(second!.dependsOn).toContain(first!.id);
      expect(second!.isFacadeOrShared).toBe(true);
      expect(res.widthReport.sharedPathEdges).toBeGreaterThanOrEqual(1);

      // Automatic splitting of big_engine.c (600 lines > 250 maxLinesPerTask) produced disjoint submodules
      const bigTasks = res.plan.tasks.filter((t) => t.sourceFiles.includes('src/big_engine.c'));
      expect(bigTasks.length).toBeGreaterThanOrEqual(2);
      const bigPaths = bigTasks.flatMap((t) => t.ownedPaths);
      expect(new Set(bigPaths).size).toBe(bigPaths.length);
    });

    it('coalesces small same-unit tasks up to pipeline.maxLinesPerTask while preserving unit boundaries and DAG acyclicity', () => {
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c', 'src/cli.c'], dependsOn: ['core'] },
        ],
      };

      const baseSpec = createSpec();
      const specLarge = {
        ...baseSpec,
        agents: {
          ...baseSpec.agents,
          concurrency: 1,
        },
        pipeline: {
          ...baseSpec.pipeline,
          maxLinesPerTask: 3000,
          coalesceSmallTasks: true,
        },
      };
      const coalesced = freezeExecutablePlan(proposal, graph, specLarge, { placeholders: [] });
      const uncoalesced = freezeExecutablePlan(proposal, graph, specLarge, { placeholders: [] }, {
        coalesceSmallTasks: false,
      });

      // Coalescing merges small sibling files within core and engine without crossing unit boundaries
      expect(coalesced.plan.tasks.length).toBeLessThan(uncoalesced.plan.tasks.length);
      expect(coalesced.plan.tasks.filter((t) => t.unitId === 'types')).toHaveLength(1);
      expect(coalesced.plan.tasks.filter((t) => t.unitId === 'core')).toHaveLength(1);
      expect(coalesced.plan.tasks.filter((t) => t.unitId === 'engine')).toHaveLength(1);
      // Every merged task stays within maxLinesPerTask and remains a valid DAG
      for (const t of coalesced.plan.tasks) {
        expect(t.estimatedLines).toBeLessThanOrEqual(3000);
      }
      // Every source file across all units is still covered exactly once
      const covered = coalesced.plan.tasks.flatMap((t) => t.sourceFiles).sort();
      expect(covered).toEqual(['src/big_engine.c', 'src/cli.c', 'src/core_a.c', 'src/core_b.c', 'src/types.h']);
    });
  });
});
