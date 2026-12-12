import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb, openReadOnly } from '@jafreck/lore';
import { parseMigrationSpec } from '../../src/spec/index.js';
import {
  ContractOwnershipValidationError,
  computeOversizedUnitSccs,
  extractSourceGraphSnapshot,
  freezeExecutablePlan,
  planProvisionalTasks,
  validateArchitectureProposal,
  validateUnitContractOwnership,
  type ArchitectureProposal,
  type SourceGraphSnapshot,
} from '../../src/analysis/index.js';
import { resolveLanguageMetadata } from '../../src/languages/metadata.js';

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
    it.each([true, false])('keeps intra-function splits bounded and assigns outgoing calls by line (explicit symbols=%s)', (explicitSymbols) => {
      const giant = graph.symbols.find((s) => s.name === 'engine_init')!;
      const coreA = graph.symbols.find((s) => s.name === 'core_a')!;
      const coreB = graph.symbols.find((s) => s.name === 'core_b')!;
      const db = openDb(dbPath);
      try {
        db.prepare('UPDATE symbols SET end_line = 599 WHERE id = ?').run(giant.id);
        const insert = db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        insert.run(giant.id, giant.file_id, coreA.id, coreA.name, 49);
        insert.run(giant.id, giant.file_id, coreB.id, coreB.name, 449);
        graph = extractSourceGraphSnapshot(db, { branch: 'main' });
      } finally {
        db.close();
      }
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'a', name: 'A', targetPath: 'crates/a', sourceFiles: ['src/core_a.c'], dependsOn: [] },
          { id: 'b', name: 'B', targetPath: 'crates/b', sourceFiles: ['src/core_b.c'], dependsOn: [] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c'], dependsOn: ['a', 'b'] },
        ],
        submoduleSplits: {
          'src/big_engine.c': [0, 1, 2].map((i) => ({
            targetPath: `crates/engine/src/family_${i}.rs`,
            startLine: i * 200 + 1,
            endLine: (i + 1) * 200,
            ...(explicitSymbols ? { symbols: ['engine_init'] } : {}),
          })),
        },
      };
      const { plan } = freezeExecutablePlan(proposal, graph, createSpec(), { placeholders: [] }, {
        maxLinesPerTask: 300,
        coalesceSmallTasks: false,
      });
      const tasks = plan.tasks.filter((t) => t.unitId === 'engine');
      expect(tasks.map((t) => t.estimatedLines)).toEqual([200, 200, 200]);
      expect(tasks.map((t) => t.sourceRanges)).toEqual([
        [{ filePath: 'src/big_engine.c', startLine: 1, endLine: 200 }],
        [{ filePath: 'src/big_engine.c', startLine: 201, endLine: 400 }],
        [{ filePath: 'src/big_engine.c', startLine: 401, endLine: 600 }],
      ]);
      expect(tasks.every((t) => t.symbolNames.includes('engine_init'))).toBe(true);
      expect(tasks[0]!.dependsOn).toContain('a-t01');
      expect(tasks[0]!.dependsOn).not.toContain('b-t01');
      expect(tasks[2]!.dependsOn).toContain('b-t01');
      expect(tasks[2]!.dependsOn).not.toContain('a-t01');
    });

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
        expect(lockTask.difficulty).toBe('medium');
        expect(lockTask.difficultyScore).toBeGreaterThanOrEqual(30);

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

    it('eliminates spurious cross-unit edges between unrelated sibling units', () => {
      const siblingDbPath = join(workDir, 'sibling.db');
      const db = openDb(siblingDbPath);
      try {
        db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
        const insFile = db.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 200, 'baseline', 0)`,
        );
        const fBase = Number(insFile.run('src/base.c').lastInsertRowid);
        const fAlpha = Number(insFile.run('src/alpha.c').lastInsertRowid);
        const fBeta = Number(insFile.run('src/beta.c').lastInsertRowid);

        const insSym = db.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 0, 29, ?, 1, 'baseline', 0)`,
        );
        const sBase = Number(insSym.run(fBase, 'base_fn', 'int base_fn(void)').lastInsertRowid);
        const sAlpha = Number(insSym.run(fAlpha, 'alpha_fn', 'int alpha_fn(void)').lastInsertRowid);
        const sBeta = Number(insSym.run(fBeta, 'beta_fn', 'int beta_fn(void)').lastInsertRowid);

        const insCall = db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        insCall.run(sAlpha, fAlpha, sBase, 'base_fn');
        insCall.run(sBeta, fBeta, sBase, 'base_fn');
        // Unrelated sibling call beta -> alpha (beta does NOT depend on alpha in unit DAG)
        insCall.run(sBeta, fBeta, sAlpha, 'alpha_fn');
      } finally {
        db.close();
      }

      const rdb = openReadOnly(siblingDbPath, { consumer: 'sibling-test' });
      const siblingGraph = extractSourceGraphSnapshot(rdb, { branch: 'main' });
      rdb.close();

      const proposal: ArchitectureProposal = {
        units: [
          { id: 'base', name: 'Base', targetPath: 'crates/base', sourceFiles: ['src/base.c'], dependsOn: [] },
          { id: 'alpha', name: 'Alpha', targetPath: 'crates/alpha', sourceFiles: ['src/alpha.c'], dependsOn: ['base'] },
          { id: 'beta', name: 'Beta', targetPath: 'crates/beta', sourceFiles: ['src/beta.c'], dependsOn: ['base'] },
        ],
      };
      const res = freezeExecutablePlan(proposal, siblingGraph, createSpec(), { placeholders: [] }, {
        coalesceSmallTasks: false,
      });
      const baseTask = res.plan.tasks.find((t) => t.unitId === 'base')!;
      const alphaTask = res.plan.tasks.find((t) => t.unitId === 'alpha')!;
      const betaTask = res.plan.tasks.find((t) => t.unitId === 'beta')!;

      expect(alphaTask.dependsOn).toContain(baseTask.id);
      expect(betaTask.dependsOn).toContain(baseTask.id);
      // Spurious sibling edge beta -> alpha MUST NOT be added
      expect(betaTask.dependsOn).not.toContain(alphaTask.id);
    });

    it('breaks oversized multi-file SCCs with cohesion clustering, MFAS ordering, strong-edge pruning, and deferredCycleDeps', () => {
      const sccDbPath = join(workDir, 'oversized-scc.db');
      const db = openDb(sccDbPath);
      try {
        db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
        const insFile = db.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 800, 'baseline', 0)`,
        );
        const fFound = Number(insFile.run('src/found.c').lastInsertRowid);
        const fMidA = Number(insFile.run('src/mid_a.c').lastInsertRowid);
        const fMidB = Number(insFile.run('src/mid_b.c').lastInsertRowid);
        const fTop = Number(insFile.run('src/top.c').lastInsertRowid);

        const insSym = db.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 0, ?, ?, 1, 'baseline', 0)`,
        );
        // 4 files x 450 lines + 2 cohesive small files (100 lines each) > maxLinesPerTask (600)
        const fSmallA = Number(insFile.run('src/small_a.c').lastInsertRowid);
        const fSmallB = Number(insFile.run('src/small_b.c').lastInsertRowid);
        const sFound = Number(insSym.run(fFound, 'found_core', 449, 'int found_core(void)').lastInsertRowid);
        const sMidA = Number(insSym.run(fMidA, 'mid_a_step', 449, 'int mid_a_step(void)').lastInsertRowid);
        const sMidB = Number(insSym.run(fMidB, 'mid_b_step', 449, 'int mid_b_step(void)').lastInsertRowid);
        const sTop = Number(insSym.run(fTop, 'top_driver', 449, 'int top_driver(void)').lastInsertRowid);
        const sSmallA = Number(insSym.run(fSmallA, 'small_a_hlp', 99, 'int small_a_hlp(void)').lastInsertRowid);
        const sSmallB = Number(insSym.run(fSmallB, 'small_b_hlp', 99, 'int small_b_hlp(void)').lastInsertRowid);

        const insCall = db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        // Strong forward edges toward found.c (weight 20 each), weak back-edge found -> top (weight 1) forming SCC
        for (let i = 0; i < 20; i++) {
          insCall.run(sMidA, fMidA, sFound, 'found_core', 10 + i);
          insCall.run(sMidB, fMidB, sFound, 'found_core', 10 + i);
          insCall.run(sTop, fTop, sMidA, 'mid_a_step', 10 + i);
          insCall.run(sTop, fTop, sMidB, 'mid_b_step', 50 + i);
        }
        // Tight bidirectional pair small_a <-> small_b so Step 1 cohesion merges them into one cluster
        for (let i = 0; i < 5; i++) {
          insCall.run(sSmallA, fSmallA, sSmallB, 'small_b_hlp', 10 + i);
          insCall.run(sSmallB, fSmallB, sSmallA, 'small_a_hlp', 10 + i);
        }
        insCall.run(sSmallA, fSmallA, sFound, 'found_core', 30);
        insCall.run(sTop, fTop, sSmallA, 'small_a_hlp', 90);
        // Weak forward peer edge top -> found (weight 1 < 15 and 1/42 < 0.20)
        insCall.run(sTop, fTop, sFound, 'found_core', 100);
        // Back-edges closing the SCC
        insCall.run(sFound, fFound, sTop, 'top_driver', 20);
        insCall.run(sMidA, fMidA, sMidB, 'mid_b_step', 20);
        insCall.run(sMidB, fMidB, sMidA, 'mid_a_step', 20);
      } finally {
        db.close();
      }

      const rdb = openReadOnly(sccDbPath, { consumer: 'scc-test' });
      const sccGraph = extractSourceGraphSnapshot(rdb, { branch: 'main' });
      rdb.close();

      const proposal: ArchitectureProposal = {
        units: [
          {
            id: 'engine',
            name: 'Engine',
            targetPath: 'crates/engine',
            sourceFiles: ['src/found.c', 'src/mid_a.c', 'src/mid_b.c', 'src/top.c', 'src/small_a.c', 'src/small_b.c'],
            dependsOn: [],
          },
        ],
      };

      const cuts = computeOversizedUnitSccs(proposal.units, sccGraph, 600);
      expect(cuts.allCuts).toHaveLength(1);
      const cut = cuts.allCuts[0]!;
      expect(cut.clusters.length).toBeGreaterThanOrEqual(4);
      // Cohesive small pair merged into a single cluster
      expect(cut.clusters.some((c) => c.files.includes('src/small_a.c') && c.files.includes('src/small_b.c'))).toBe(true);
      // Foundation cluster (found.c) should be ordered first (index 0)
      expect(cut.clusters[0]!.files).toContain('src/found.c');
      // Strong forward edges kept, back-edges & weak forward peer edges broken with concrete seams
      expect(cut.keptEdges.length).toBeGreaterThan(0);
      expect(cut.brokenEdges.some((e) => e.kind === 'back-edge')).toBe(true);
      expect(cut.seams.some((s) => s.fromFile === 'src/found.c' && s.toFile === 'src/top.c' && s.calleeName === 'top_driver')).toBe(true);

      const frozen = freezeExecutablePlan(proposal, sccGraph, createSpec(), { placeholders: [] }, {
        maxLinesPerTask: 600,
        coalesceSmallTasks: true,
      });
      expect(frozen.plan.tasks.length).toBeGreaterThanOrEqual(3);
      for (const t of frozen.plan.tasks) {
        expect(t.estimatedLines).toBeLessThanOrEqual(600);
      }
      // At least one task carries deferredCycleDeps from the broken cycle seams
      const tasksWithDeferred = frozen.plan.tasks.filter((t) => (t.deferredCycleDeps?.length ?? 0) > 0);
      expect(tasksWithDeferred.length).toBeGreaterThanOrEqual(1);
    });

    it('classifies difficulty using symbol_metrics, scale-invariant touchesPublicApi, and executable-only concurrency checks', () => {
      const metricsDbPath = join(workDir, 'metrics-diff.db');
      const db = openDb(metricsDbPath);
      try {
        db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
        const insFile = db.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 400, 'baseline', 0)`,
        );
        const fSmall = Number(insFile.run('src/small.c').lastInsertRowid);
        const fComplex = Number(insFile.run('src/complex.c').lastInsertRowid);
        const fApi = Number(insFile.run('src/api.c').lastInsertRowid);

        const insSym = db.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, doc_comment, is_exported, layer, generation)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'baseline', 0)`,
        );
        // Small helper with doc_comment mentioning "mutex" and a macro mentioning "atomic" -> MUST NOT trip touchesConcurrencyOrUnsafe
        const sSmall = Number(insSym.run(fSmall, 'add_nums', 'function', 0, 14, 'int add_nums(int a, int b)', 'does not need mutex or unsafe', 1).lastInsertRowid);
        insSym.run(fSmall, 'ATOMIC_FLAG_DOC', 'macro', 16, 16, '#define ATOMIC_FLAG_DOC 1', null, 0);
        // Extremely complex function (cyclomatic = 180)
        const sComplex = Number(insSym.run(fComplex, 'eval_vm', 'function', 0, 299, 'int eval_vm(void *ctx)', null, 0).lastInsertRowid);
        // Terminal public API function
        const sApi = Number(insSym.run(fApi, 'public_entry', 'function', 0, 19, 'int public_entry(void)', null, 1).lastInsertRowid);
        // Wire-format + heavy concurrency file
        const fWire = Number(insFile.run('src/wire_lock.c').lastInsertRowid);
        const sWire1 = Number(insSym.run(fWire, 'encode_varint', 'function', 0, 99, 'int encode_varint(void *p)', null, 1).lastInsertRowid);
        const sWire2 = Number(insSym.run(fWire, 'decode_varint', 'function', 100, 199, 'int decode_varint(void *p)', null, 1).lastInsertRowid);
        const sLock1 = Number(insSym.run(fWire, 'mutex_enter_1', 'function', 200, 249, 'void mutex_enter_1(pthread_mutex_t *m)', null, 0).lastInsertRowid);
        const sLock2 = Number(insSym.run(fWire, 'mutex_enter_2', 'function', 250, 299, 'void mutex_enter_2(pthread_mutex_t *m)', null, 0).lastInsertRowid);
        const sLock3 = Number(insSym.run(fWire, 'mutex_enter_3', 'function', 300, 349, 'void mutex_enter_3(pthread_mutex_t *m)', null, 0).lastInsertRowid);
        const sLock4 = Number(insSym.run(fWire, 'mutex_enter_4', 'function', 350, 399, 'void mutex_enter_4(pthread_mutex_t *m)', null, 0).lastInsertRowid);
        const sLock5 = Number(insSym.run(fWire, 'mutex_enter_5', 'function', 400, 449, 'void mutex_enter_5(pthread_mutex_t *m)', null, 0).lastInsertRowid);
        const sLock6 = Number(insSym.run(fWire, 'mutex_enter_6', 'function', 450, 499, 'void mutex_enter_6(pthread_mutex_t *m)', null, 0).lastInsertRowid);

        const insMetric = db.prepare(
          `INSERT INTO symbol_metrics (symbol_id, line_count, param_count, cyclomatic, max_nesting, layer, generation)
           VALUES (?, ?, ?, ?, ?, 'baseline', 0)`,
        );
        insMetric.run(sSmall, 15, 2, 2, 1);
        insMetric.run(sComplex, 300, 1, 180, 8);
        insMetric.run(sApi, 20, 0, 3, 1);
        for (const sid of [sWire1, sWire2, sLock1, sLock2, sLock3, sLock4, sLock5, sLock6]) {
          insMetric.run(sid, 50, 1, 4, 2);
        }
        // Cross-unit call from public-api -> wire_lock so crossUnitFanIn/Out are populated
        db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, 'encode_varint', 5, 'direct', 'scip_definition', 'baseline', 0)`,
        ).run(sApi, fApi, sWire1);
      } finally {
        db.close();
      }

      const rdb = openReadOnly(metricsDbPath, { consumer: 'metrics-diff-test' });
      const metricsGraph = extractSourceGraphSnapshot(rdb, { branch: 'main' });
      rdb.close();

      const proposal: ArchitectureProposal = {
        units: [
          { id: 'internal', name: 'Internal', targetPath: 'crates/internal', sourceFiles: ['src/small.c', 'src/complex.c', 'src/wire_lock.c'], dependsOn: [], externalContract: 'InternalContract' },
          { id: 'public-api', name: 'PublicAPI', targetPath: 'crates/public-api', sourceFiles: ['src/api.c'], dependsOn: ['internal'], isPublicBoundary: true },
        ],
      };
      const frozen = freezeExecutablePlan(proposal, metricsGraph, createSpec(), { placeholders: [] }, {
        maxLinesPerTask: 1500,
        coalesceSmallTasks: false,
      });

      const smallTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/small.c'))!;
      const complexTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/complex.c'))!;
      const wireTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/wire_lock.c'))!;
      const apiTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/api.c'))!;

      // External contract alone & exported symbols in non-public unit do NOT trigger touchesPublicApi
      expect(smallTask.touchesPublicApi).toBe(false);
      // Doc comments & macros do NOT trigger touchesConcurrencyOrUnsafe
      expect(smallTask.touchesConcurrencyOrUnsafe).toBe(false);
      expect(smallTask.difficulty).toBe('low');
      expect(smallTask.maxCyclomatic).toBe(2);

      // Cyclomatic >= 150 forces high difficulty
      expect(complexTask.difficulty).toBe('high');
      expect(complexTask.maxCyclomatic).toBe(180);

      // Heavy concurrency (>= 6 conc fns) with sizeRatio >= 0.3 triggers high difficulty & crossUnitFanIn
      expect(wireTask.touchesConcurrencyOrUnsafe).toBe(true);
      expect(wireTask.difficulty).toBe('high');
      expect(wireTask.crossUnitFanIn).toBe(1);

      // Terminal public boundary (isPublicBoundary && 0 downstream units) -> touchesPublicApi & high difficulty
      expect(apiTask.touchesPublicApi).toBe(true);
      expect(apiTask.difficulty).toBe('high');
      expect(apiTask.crossUnitFanOut).toBe(1);
    });

    it('folds SCIP declaration-only headers into their canonical definition chunk and keeps provisional IDs 1-to-1 with frozen IDs', () => {
      const hdrDbPath = join(workDir, 'header-fold.db');
      const db = openDb(hdrDbPath);
      try {
        db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
        const insFile = db.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 500, 'baseline', 0)`,
        );
        const fHdr = Number(insFile.run('ext/rtree/rtree.h').lastInsertRowid);
        const fImpl = Number(insFile.run('ext/rtree/rtree.c').lastInsertRowid);
        const fEngine = Number(insFile.run('src/engine.c').lastInsertRowid);

        const insSym = db.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, definition_path, is_exported, layer, generation)
           VALUES (?, ?, 'function', ?, ?, ?, ?, 1, 'baseline', 0)`,
        );
        // Header declares sqlite3RtreeInit whose canonical SCIP definition lives in ext/rtree/rtree.c
        const sDecl = Number(insSym.run(fHdr, 'sqlite3RtreeInit', 25, 25, 'int sqlite3RtreeInit(void)', 'ext/rtree/rtree.c').lastInsertRowid);
        // Large impl file splits across two chunks (maxLinesPerTask=300): part 1 has helpers, part 2 defines sqlite3RtreeInit
        insSym.run(fImpl, 'rtree_helper', 1, 250, 'void rtree_helper(void)', 'ext/rtree/rtree.c');
        insSym.run(fImpl, 'sqlite3RtreeInit', 251, 360, 'int sqlite3RtreeInit(void)', 'ext/rtree/rtree.c');
        const sEngine = Number(insSym.run(fEngine, 'engine_boot', 1, 20, 'int engine_boot(void)', 'src/engine.c').lastInsertRowid);

        // Engine calls the header declaration symbol ID directly
        db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, 'sqlite3RtreeInit', 10, 'direct', 'scip_definition', 'baseline', 0)`,
        ).run(sEngine, fEngine, sDecl);
      } finally {
        db.close();
      }

      const rdb = openReadOnly(hdrDbPath, { consumer: 'header-fold-test' });
      const hdrGraph = extractSourceGraphSnapshot(rdb, { branch: 'main' });
      rdb.close();

      const proposal: ArchitectureProposal = {
        units: [
          { id: 'rtree', name: 'R-tree', targetPath: 'crates/rtree', sourceFiles: ['ext/rtree/rtree.h', 'ext/rtree/rtree.c'], dependsOn: [] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['rtree'] },
        ],
      };

      const provisional = planProvisionalTasks(proposal, hdrGraph, createSpec(), {
        maxLinesPerTask: 300,
        coalesceSmallTasks: false,
      });
      const rtreeProv = provisional.tasksByUnit.get('rtree')!;
      // No spurious 1-line header task; rtree.h folds directly into the chunk defining sqlite3RtreeInit
      expect(rtreeProv).toHaveLength(2);
      const initProv = rtreeProv.find((t) => t.symbolNames.includes('sqlite3RtreeInit'))!;
      expect(initProv.sourceFiles).toEqual(['ext/rtree/rtree.c', 'ext/rtree/rtree.h']);
      expect(rtreeProv[0]!.sameLevelPeers).toEqual([rtreeProv[1]!.id]);

      const frozen = freezeExecutablePlan(
        proposal,
        hdrGraph,
        createSpec(),
        {
          unitFiles: {
            rtree: ['crates/rtree/src/rtree/table.rs', 'crates/rtree/src/rtree.rs', 'crates/rtree/src/types.rs'],
            engine: ['crates/engine/src/boot.rs'],
          },
          unitFacadeFiles: {
            rtree: ['crates/rtree/src/types.rs'],
          },
          taskTargetMappings: {
            [rtreeProv[0]!.id]: { taskId: rtreeProv[0]!.id, ownedPaths: ['crates/rtree/src/rtree/table.rs'], facadeFiles: ['crates/rtree/src/types.rs'] },
            [initProv.id]: { taskId: initProv.id, ownedPaths: ['crates/rtree/src/rtree.rs'], facadeFiles: ['crates/rtree/src/types.rs'] },
            'engine-t01': { taskId: 'engine-t01', ownedPaths: ['crates/engine/src/boot.rs'] },
          },
          placeholders: [
            { unitId: 'rtree', filePath: 'crates/rtree/src/rtree.rs', symbolName: 'RtreeExtension::register', ownerTaskId: initProv.id },
          ],
        },
        {
          maxLinesPerTask: 300,
          coalesceSmallTasks: false,
          requireExplicitContractOwnership: true,
        },
      );

      // Frozen IDs match provisional IDs 1-to-1 and inherit explicit ownedPaths + facadeFiles
      expect(frozen.plan.tasks.map((t) => t.id)).toEqual(provisional.tasks.map((t) => t.id));
      const frozenInit = frozen.plan.tasks.find((t) => t.id === initProv.id)!;
      expect(frozenInit.ownedPaths).toEqual(['crates/rtree/src/rtree.rs']);
      expect(frozenInit.facadeFiles).toEqual(['crates/rtree/src/types.rs']);
      // Call edge targeting header symbol ID resolves cleanly to initProv
      const engineTask = frozen.plan.tasks.find((t) => t.unitId === 'engine')!;
      expect(engineTask.dependsOn).toContain(initProv.id);
      // Placeholder obligation is assigned strictly to initProv
      expect(frozen.placeholderObligations).toHaveLength(1);
      expect(frozen.placeholderObligations[0]?.ownerTaskId).toBe(initProv.id);
    });

    it('rejects unmapped tasks, unowned skeleton files, barrel/facade placeholders, and impossible placeholder ownership', () => {
      const rustPack = resolveLanguageMetadata('rust');
      const unit = { id: 'rtree', targetPath: 'crates/rtree', sourceFiles: ['ext/rtree/rtree.c'] };
      const provisionalTasks = [
        {
          id: 'rtree-t01',
          unitId: 'rtree',
          name: 'R-tree part 1',
          sourceFiles: ['ext/rtree/rtree.c'],
          symbolNames: ['rtree_helper'],
          suggestedOwnedPaths: ['crates/rtree/src/rtree/part_01.rs'],
          estimatedLines: 200,
          dependsOn: [],
          sameLevelPeers: ['rtree-t02'],
        },
        {
          id: 'rtree-t02',
          unitId: 'rtree',
          name: 'R-tree part 2',
          sourceFiles: ['ext/rtree/rtree.c'],
          symbolNames: ['sqlite3RtreeInit'],
          suggestedOwnedPaths: ['crates/rtree/src/rtree/part_02.rs'],
          estimatedLines: 150,
          dependsOn: [],
          sameLevelPeers: ['rtree-t01'],
        },
      ];

      const check = validateUnitContractOwnership({
        unit,
        provisionalTasks,
        languagePack: rustPack,
        existingFiles: new Set([
          'crates/rtree/src/lib.rs',
          'crates/rtree/src/types.rs',
          'crates/rtree/src/orphan.rs',
          'crates/rtree/src/table.rs',
        ]),
        contractOutput: {
          skeletonFiles: [
            'crates/rtree/src/lib.rs',
            'crates/rtree/src/types.rs',
            'crates/rtree/src/orphan.rs',
            'crates/rtree/src/table.rs',
          ],
          facadeFiles: ['crates/rtree/src/types.rs', 'crates/rtree/src/missing_facade.rs'],
          taskTargetMappings: [
            // rtree-t01 maps to table.rs + overlaps own facade + tries to own barrel; rtree-t02 omitted!
            {
              taskId: 'rtree-t01',
              ownedPaths: ['crates/rtree/src/table.rs', 'crates/rtree/src/lib.rs', 'crates/other/src/bad.rs'],
              facadeFiles: ['crates/rtree/src/table.rs'],
            },
            { taskId: 'rtree-t99', ownedPaths: ['crates/rtree/src/table.rs'] },
          ],
          placeholders: [
            { filePath: 'crates/rtree/src/lib.rs', symbol: 'barrel_fn' },
            { filePath: 'crates/rtree/src/types.rs', symbol: 'facade_fn' },
            { filePath: 'crates/rtree/src/ghost.rs', symbol: 'ghost_fn' },
            { filePath: 'crates/rtree/src/table.rs', symbol: 'wrong_owner', ownerTaskId: 'rtree-t02' },
          ],
        },
      });

      expect(check.valid).toBe(false);
      const codes = new Set(check.violations.map((v) => v.code));
      expect(codes).toEqual(new Set([
        'protected-barrel-path',
        'path-outside-unit',
        'facade-owned-overlap',
        'unknown-task-mapping',
        'missing-facade-file',
        'unmapped-task',
        'placeholder-in-protected-file',
        'facade-with-placeholder',
        'placeholder-unowned',
        'placeholder-missing-file',
        'placeholder-owner-mismatch',
        'unowned-skeleton-file',
      ]));

      // freezeExecutablePlan NEVER silently falls back to unitTasks[0] for unowned placeholders
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c'], dependsOn: ['types'] },
          { id: 'cli', name: 'CLI', targetPath: 'crates/cli', sourceFiles: ['src/cli.c'], dependsOn: ['core', 'engine'] },
        ],
      };
      expect(() =>
        freezeExecutablePlan(proposal, graph, createSpec(), {
          placeholders: [{ unitId: 'engine', filePath: 'crates/engine/src/unowned.rs', symbolName: 'orphan_fn' }],
        }),
      ).toThrow(ContractOwnershipValidationError);
    });
  });
});
