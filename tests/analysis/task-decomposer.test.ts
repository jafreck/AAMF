import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb, openReadOnly } from '@jafreck/lore';
import { parseMigrationSpec } from '../../src/spec/index.js';
import { sourceSnippetReader } from '../../src/analysis/source-index.js';
import {
  computeOversizedUnitSccs,
  extractSourceGraphSnapshot,
  freezeExecutablePlan,
  sliceTaskContext,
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
    it('accepts root and trailing-slash owners but rejects overlapping generated write scopes', () => {
      const owner = { id: 'core', name: 'Core', sourceFiles: graph.files.map((f) => f.path), dependsOn: [] };
      for (const targetPath of ['.', 'pkg/']) {
        const proposal = {
          units: [{ ...owner, targetPath }],
          fileMappings: { 'src/types.h': targetPath === '.' ? 'src/types.rs' : 'pkg/src/types.rs' },
        };
        expect(validateArchitectureProposal(proposal, graph, createSpec()).violations.map((v) => v.code))
          .not.toContain('invalid-target-ownership');
      }
      expect(() => freezeExecutablePlan({ units: [
        { ...owner, targetPath: 'pkg/', sourceFiles: ['src/types.h'] },
        { ...owner, id: 'other', targetPath: 'pkg', sourceFiles: ['src/cli.c'] },
      ] }, graph, createSpec())).toThrow(/overlapping write roots/);
    });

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
      const { plan } = freezeExecutablePlan(proposal, graph, createSpec(), {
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

    it('projects disjoint ownedPaths for split files and computes deterministic planHash', () => {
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

      const res1 = freezeExecutablePlan(proposal, graph, createSpec(), {
        maxLinesPerTask: 300,
        createdAt: '2026-12-08T00:00:00.000Z',
      });
      const res2 = freezeExecutablePlan(proposal, graph, createSpec(), {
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

      // Width report matches FrozenPlan
      expect(res1.widthReport.totalTasks).toBe(res1.plan.tasks.length);
      expect(res1.plan.effectiveParallelWidth).toBe(res1.widthReport.effectiveParallelWidth);
      expect(res1.plan.serializationRatio).toBe(res1.widthReport.serializationRatio);
    });

    it('serializes tasks sharing a target file via dependsOn and splits oversized source files', () => {
      const proposal: ArchitectureProposal = {
        units: [
          { id: 'types', name: 'Types', targetPath: 'crates/types', sourceFiles: ['src/types.h'], dependsOn: [] },
          { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core_a.c', 'src/core_b.c'], dependsOn: ['types'] },
          { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/big_engine.c', 'src/cli.c'], dependsOn: ['core'] },
        ],
        // Two independent units cannot own the same target.
        fileMappings: {
          'src/types.h': 'crates/shared/src/lib.rs',
          'src/cli.c': 'crates/shared/src/lib.rs',
        },
      };

      expect(() => freezeExecutablePlan(proposal, graph, createSpec(), { maxLinesPerTask: 250 })).toThrow(/Invalid target ownership/);
      expect(validateArchitectureProposal(proposal, graph, createSpec()).violations.map((v) => v.code)).toContain('target-path-collision');
      const valid = { ...proposal, fileMappings: { 'src/types.h': 'crates/types/src/lib.rs', 'src/cli.c': 'crates/engine/src/lib.rs' } };
      const res = freezeExecutablePlan(valid, graph, createSpec(), { maxLinesPerTask: 250 });

      const sharingTasks = res.plan.tasks.filter((t) => t.ownedPaths.includes('crates/types/src/lib.rs'));
      expect(sharingTasks.length).toBeGreaterThan(0);

      expect(sharingTasks[0]!.ownedPaths).toContain('crates/types/src/lib.rs');
      expect(validateArchitectureProposal(valid, graph, createSpec()).violations.filter((v) => v.code === 'invalid-target-ownership')).toEqual([]);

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
      const coalesced = freezeExecutablePlan(proposal, graph, specLarge);
      const uncoalesced = freezeExecutablePlan(proposal, graph, specLarge, {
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
      const res = freezeExecutablePlan(proposal, siblingGraph, createSpec(), {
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

      const frozen = freezeExecutablePlan(proposal, sccGraph, createSpec(), {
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

    it('classifies difficulty using symbol metrics and explicit public boundaries', () => {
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
      const frozen = freezeExecutablePlan(proposal, metricsGraph, createSpec(), {
        maxLinesPerTask: 1500,
        coalesceSmallTasks: false,
      });

      const smallTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/small.c'))!;
      const complexTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/complex.c'))!;
      const wireTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/wire_lock.c'))!;
      const apiTask = frozen.plan.tasks.find((t) => t.sourceFiles.includes('src/api.c'))!;

      // External contract alone & exported symbols in non-public unit do NOT trigger touchesPublicApi
      expect(smallTask.touchesPublicApi).toBe(false);
      expect(smallTask.difficulty).toBe('low');
      expect(smallTask.maxCyclomatic).toBe(2);

      // Cyclomatic >= 150 forces high difficulty
      expect(complexTask.difficulty).toBe('high');
      expect(complexTask.maxCyclomatic).toBe(180);

      expect(wireTask.difficulty).not.toBe('high');
      expect(wireTask.crossUnitFanIn).toBe(1);

      // Terminal public boundary (isPublicBoundary && 0 downstream units) -> touchesPublicApi & high difficulty
      expect(apiTask.touchesPublicApi).toBe(true);
      expect(apiTask.difficulty).toBe('high');
      expect(apiTask.crossUnitFanOut).toBe(1);
    });

    it('does not score concurrency or wire-format words as structural risk', () => {
      const dbPath = join(workDir, 'polyglot-hazards.db');
      const db = openDb(dbPath);
      try {
        db.prepare("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 0)").run();
        const insertFile = db.prepare("INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', ?, 100, 'baseline', 0)");
        const native = Number(insertFile.run('src/native.c', 'c').lastInsertRowid);
        const script = Number(insertFile.run('src/script.ts', 'typescript').lastInsertRowid);
        const toy = Number(insertFile.run('src/gateway', 'toy').lastInsertRowid);
        const insertSymbol = db.prepare("INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation) VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)");
        const entry = Number(insertSymbol.run(native, 'start', 0, 29, 'void start(void)').lastInsertRowid);
        insertSymbol.run(script, 'pthread', 0, 29, 'function pthread(): void');
        const acquire = Number(insertSymbol.run(toy, 'acquire', 0, 29, 'expose acquire(lease@exclusive)').lastInsertRowid);
        const insertCall = db.prepare("INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation) VALUES (?, ?, ?, 'acquire', ?, 'direct', 'scip_definition', 'baseline', 0)");
        for (const line of [5, 6, 7]) insertCall.run(entry, native, acquire, line);
      } finally {
        db.close();
      }

      const reader = openReadOnly(dbPath, { consumer: 'polyglot-risk-test' });
      try {
        const graph = extractSourceGraphSnapshot(reader, { branch: 'main' });
        const spec = parseMigrationSpec({
          projectName: 'polyglot-risk',
          source: { path: '/src', language: ['c', 'typescript', 'toy'] },
          target: { outputPath: '/out', language: 'rust' },
        });
        const proposal: ArchitectureProposal = {
          units: [
            { id: 'toy', name: 'Toy', targetPath: 'crates/toy', sourceFiles: ['src/gateway'], dependsOn: [] },
            { id: 'native', name: 'Native', targetPath: 'crates/native', sourceFiles: ['src/native.c'], dependsOn: ['toy'] },
            { id: 'script', name: 'Script', targetPath: 'crates/script', sourceFiles: ['src/script.ts'], dependsOn: [] },
          ],
        };
        const symbolById = new Map(graph.symbols.map((symbol) =>
          [symbol.id, { ...symbol, name: `unsafe_varint_${symbol.id}`, signature: 'unsafe pthread_mutex_t' }],
        ));
        const renamed = {
          ...graph,
          symbols: [...symbolById.values()],
          symbolsByFile: new Map([...graph.symbolsByFile].map(([path, symbols]) =>
            [path, symbols.map((symbol) => symbolById.get(symbol.id)!)],
          )),
          symbolById,
        };
        const scores = (input: SourceGraphSnapshot) => freezeExecutablePlan(proposal, input, spec).plan.tasks
          .map(({ unitId, difficulty, difficultyScore }) => ({ unitId, difficulty, difficultyScore }));
        expect(scores(renamed)).toEqual(scores(graph));
      } finally {
        reader.close();
      }
    });

    it('preserves exact coverage through reordered SCIP insertion and rejects a partial match', () => {
      const proposal = {
        units: [{ id: 'core', name: 'Core', targetPath: 'core', sourceFiles: ['core.c'], dependsOn: [] }],
      };
      const original = openDb(':memory:');
      const rebuilt = openDb(':memory:');
      try {
        const index = (db: typeof original, lines: number[]) => {
          db.exec("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 0)");
          db.prepare(`INSERT INTO files (id, path, branch, language, size_bytes, source, layer, generation)
            VALUES (1, 'core.c', 'main', 'c', 21, ?, 'baseline', 0)`).run('first\nunassigned\nlast');
          const insert = db.prepare(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation)
            VALUES (1, 'overload', 'function', ?, ?, 'baseline', 0)`);
          for (const line of lines) insert.run(line, line);
          return extractSourceGraphSnapshot(db, { branch: 'main' });
        };
        const before = index(original, [0, 2]);
        const after = index(rebuilt, [2, 0]);
        const plan = freezeExecutablePlan(proposal, before, createSpec()).plan;
        expect(freezeExecutablePlan(proposal, after, createSpec()).plan.planHash).toBe(plan.planHash);
        const task = plan.tasks[0]!;
        const slice = (snapshot: SourceGraphSnapshot, db: typeof original) =>
          sliceTaskContext(task, snapshot, { readSnippet: sourceSnippetReader(db, snapshot), includeNeighborSignatures: false });
        expect(slice(after, rebuilt)).toEqual(slice(before, original));
        expect(slice(after, rebuilt).sourceSpans.map(span => span.snippet)).toEqual(['first', 'last']);
        rebuilt.exec('DELETE FROM symbols WHERE start_line = 2');
        expect(() => slice(extractSourceGraphSnapshot(rebuilt, { branch: 'main' }), rebuilt))
          .toThrow(/missing or ambiguous frozen source declaration/i);
      } finally {
        original.close();
        rebuilt.close();
      }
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

      const frozen = freezeExecutablePlan(proposal, hdrGraph, createSpec(), {
        maxLinesPerTask: 300,
        coalesceSmallTasks: false,
      });

      const rtreeTasks = frozen.plan.tasks.filter((t) => t.unitId === 'rtree');
      // No spurious 1-line header task; rtree.h folds directly into the chunk defining sqlite3RtreeInit
      expect(rtreeTasks).toHaveLength(2);
      const initTask = rtreeTasks.find((t) => t.symbolNames.includes('sqlite3RtreeInit'))!;
      expect(initTask.sourceFiles).toEqual(['ext/rtree/rtree.c', 'ext/rtree/rtree.h']);
      expect(initTask.sourceRanges).toEqual([
        { filePath: 'ext/rtree/rtree.c', startLine: 252, endLine: 361 },
        { filePath: 'ext/rtree/rtree.h', startLine: 26, endLine: 26 },
      ]);
      expect(initTask.sourceSymbols).toMatchObject(initTask.sourceRanges!);
      // Call edge targeting header symbol ID resolves cleanly to initTask
      const engineTask = frozen.plan.tasks.find((t) => t.unitId === 'engine')!;
      expect(engineTask.dependsOn).toContain(initTask.id);
    });

    it('orders intra-unit submoduleSplit and non-split chunk cliques deterministically via weighted MFAS and prunes weak edges', () => {
      const splitCliqueDbPath = join(workDir, 'split-clique.db');
      const db = openDb(splitCliqueDbPath);
      try {
        db.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run('main', 0);
        const insFile = db.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, 'main', 'c', 800, 'baseline', 0)`,
        );
        const fEngine = Number(insFile.run('src/engine.c').lastInsertRowid);
        const fHelper = Number(insFile.run('src/helper.c').lastInsertRowid);

        const insSym = db.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', ?, ?, ?, 1, 'baseline', 0)`,
        );
        // 4 submoduleSplit chunks of src/engine.c + 1 non-split sibling file src/helper.c
        const sFound = Number(insSym.run(fEngine, 'engine_found', 1, 200, 'int engine_found(void)').lastInsertRowid);
        const sMidA = Number(insSym.run(fEngine, 'engine_mid_a', 201, 400, 'int engine_mid_a(void)').lastInsertRowid);
        const sMidB = Number(insSym.run(fEngine, 'engine_mid_b', 401, 600, 'int engine_mid_b(void)').lastInsertRowid);
        const sTop = Number(insSym.run(fEngine, 'engine_top', 601, 800, 'int engine_top(void)').lastInsertRowid);
        const sHelper = Number(insSym.run(fHelper, 'helper_fn', 1, 180, 'int helper_fn(void)').lastInsertRowid);

        const insCall = db.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, ?, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        // Strong structural edges (weight 20 each): mid_a/mid_b/helper -> found, top -> mid_a/mid_b/helper
        for (let i = 0; i < 20; i++) {
          insCall.run(sMidA, fEngine, sFound, 'engine_found', 210 + i);
          insCall.run(sMidB, fEngine, sFound, 'engine_found', 410 + i);
          insCall.run(sHelper, fHelper, sFound, 'engine_found', 10 + i);
          insCall.run(sTop, fEngine, sMidA, 'engine_mid_a', 610 + i);
          insCall.run(sTop, fEngine, sMidB, 'engine_mid_b', 640 + i);
          insCall.run(sTop, fEngine, sHelper, 'helper_fn', 670 + i);
        }
        // Weak mutual peer edges among mid_a, mid_b, helper (weight 1 each: < 15 and 1/22 < 0.20)
        insCall.run(sMidA, fEngine, sMidB, 'engine_mid_b', 250);
        insCall.run(sMidB, fEngine, sMidA, 'engine_mid_a', 450);
        insCall.run(sMidA, fEngine, sHelper, 'helper_fn', 260);
        insCall.run(sHelper, fHelper, sMidA, 'engine_mid_a', 60);
        // Weak forward shortcut top -> found (transitively already covered via mid_a/mid_b/helper)
        insCall.run(sTop, fEngine, sFound, 'engine_found', 710);
        // Weak back-edge closing the 5-chunk SCC: found -> top (weight 1)
        insCall.run(sFound, fEngine, sTop, 'engine_top', 50);
      } finally {
        db.close();
      }

      const rdb = openReadOnly(splitCliqueDbPath, { consumer: 'split-clique-test' });
      const cliqueGraph = extractSourceGraphSnapshot(rdb, { branch: 'main' });
      rdb.close();

      const proposal: ArchitectureProposal = {
        units: [
          {
            id: 'engine',
            name: 'Engine',
            targetPath: 'crates/engine',
            sourceFiles: ['src/engine.c', 'src/helper.c'],
            dependsOn: [],
          },
        ],
        submoduleSplits: {
          'src/engine.c': [
            { targetPath: 'crates/engine/src/found.rs', startLine: 1, endLine: 200, name: 'engine_found' },
            { targetPath: 'crates/engine/src/mid_a.rs', startLine: 201, endLine: 400, name: 'engine_mid_a' },
            { targetPath: 'crates/engine/src/mid_b.rs', startLine: 401, endLine: 600, name: 'engine_mid_b' },
            { targetPath: 'crates/engine/src/top.rs', startLine: 601, endLine: 800, name: 'engine_top' },
          ],
        },
      };

      const fixedTime = '2026-12-11T00:00:00.000Z';
      const normal = freezeExecutablePlan(proposal, cliqueGraph, createSpec(), {
        maxLinesPerTask: 300,
        coalesceSmallTasks: false,
        createdAt: fixedTime,
      });
      const reversedGraph: SourceGraphSnapshot = {
        ...cliqueGraph,
        callEdges: [...cliqueGraph.callEdges].reverse(),
        typeRefs: [...cliqueGraph.typeRefs].reverse(),
      };
      const reversed = freezeExecutablePlan(proposal, reversedGraph, createSpec(), {
        maxLinesPerTask: 300,
        coalesceSmallTasks: false,
        createdAt: fixedTime,
      });

      // Deterministic and completely independent of SQLite callEdges iteration order
      expect(normal.plan.planHash).toBe(reversed.plan.planHash);
      expect(normal.plan.tasks).toEqual(reversed.plan.tasks);

      const bySym = (sym: string) => normal.plan.tasks.find((t) => t.symbolNames.includes(sym))!;
      const tFound = bySym('engine_found');
      const tMidA = bySym('engine_mid_a');
      const tMidB = bySym('engine_mid_b');
      const tTop = bySym('engine_top');
      const tHelper = bySym('helper_fn');

      // Foundation ordered first, back-edge found -> top broken into deferredCycleDeps
      expect(tFound.dependsOn).toEqual([]);
      expect(tFound.deferredCycleDeps).toContain(tTop.id);

      // Middle tier (split chunks + non-split helper) all depend ONLY on foundation and run in parallel
      expect(tMidA.dependsOn).toEqual([tFound.id]);
      expect(tMidB.dependsOn).toEqual([tFound.id]);
      expect(tHelper.dependsOn).toEqual([tFound.id]);
      expect(tMidA.deferredCycleDeps).toEqual([tMidB.id, tHelper.id].sort());
      expect(tMidB.deferredCycleDeps).toEqual([tMidA.id]);
      expect(tHelper.deferredCycleDeps).toEqual([tMidA.id]);

      // Top depends on middle tier; weak shortcut top -> found is transitively satisfied so not deferred
      expect(tTop.dependsOn).toEqual([tMidA.id, tMidB.id, tHelper.id].sort());
      expect(tTop.deferredCycleDeps).toBeUndefined();

      // Critical path is 3 waves (found -> {mid_a, mid_b, helper} -> top), not a 5-deep greedy chain
      expect(normal.widthReport.totalTasks).toBe(5);
      expect(normal.widthReport.criticalPathLength).toBe(3);
      expect(normal.widthReport.maxConcurrentTasks).toBe(3);
      expect(normal.widthReport.serializationRatio).toBe(0.5);
    });
  });
});
