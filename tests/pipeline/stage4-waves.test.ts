/**
 * Regression tests for Stage 4 speedups:
 *   1. Warm incremental verification during Stage 4 convergence (Rounds 2..N) +
 *      mandatory cold-cache final certification pass (including stale-cache catch).
 *   2. Full grouped failure manifest (`failure-summary.md` & `failure-clusters.json`)
 *      and deterministic `$0` failure clustering (`partitionStage4FailureClusters`).
 *   3. Safe triaged parallel convergence waves (disjoint 3-way merge, conflict
 *      skip safety, deterministic-gate regression skip, and broken-build serial fallback).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import {
  formatStage4RoundPillLabel,
  loadStage4Progress,
} from '../../src/observability/index.js';
import {
  AamfRuntime,
  areDeterministicGatesPassing,
  buildStage4FailureManifestJson,
  deriveGenericFamilyStem,
  extractStage4FailureItems,
  filterFindingsForCluster,
  formatStage4FailureSummaryMarkdown,
  isPureTimeoutOracleFailure,
  normalizeRepoRelativePath,
  partitionStage4FailureClusters,
  reconcileStage4PendingHandoff,
  resolveClusterPathBoundaries,
  validateOwnershipBlockedFindings,
} from '../../src/pipeline/index.js';
import { buildDiagnosticPack } from '../../src/verification/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type GateResult,
  type MigrationSpec,
  type ObligationRecord,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'stage4-waves');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

afterAll(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Minimal Test Harness ────────────────────────────────────────────────────

interface FakeSourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
}

function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly FakeSourceFileSpec[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(dbPath);
      try {
        wdb
          .prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)')
          .run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();

        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 120, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 12, ?, 1, 'baseline', 0)`,
        );

        for (const fs of fileSpecs) {
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid,
          );
          insSym.run(fileId, fs.symbolName, `int ${fs.symbolName}(int x)`);
        }
      } finally {
        wdb.close();
      }

      const rdb = openReadOnly(dbPath, { consumer: 'stage4-waves-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, {
        branch: spec.source.branch,
        rootDir: sourceRoot,
      });
      rdb.close();

      return {
        dbPath,
        fingerprint: 'fp-stage4-waves',
        summary,
        graph,
        fileSccs: graph.fileSccs,
        obligations: buildInitialObligations(spec, graph),
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

interface AgentHandlerContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

class MockBackendAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-agent',
      args: [req.role, req.taskId ?? '', req.unitId ?? '', String(req.attempt ?? 1)],
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number): BackendParsedOutput {
    if (exitCode !== 0) {
      return {
        success: false,
        textContent: stdout,
        usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
        error: stderr || `exit ${exitCode}`,
      };
    }
    const parsed = JSON.parse(stdout) as {
      textContent: string;
      usage: { inputTokens: number; cachedTokens: number; outputTokens: number };
    };
    return { success: true, textContent: parsed.textContent, usage: parsed.usage };
  }
}

function createMockSandbox(
  onAgent: (ctx: AgentHandlerContext) => Promise<{ readonly json: Record<string, unknown> }>,
  onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      const start = Date.now();
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
          writableRoots: req.writableRoots,
          readableRoots: req.readableRoots,
          env: req.env,
        });
        const textContent = `Completed ${role}.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: { inputTokens: 400, cachedTokens: 200, outputTokens: 100 },
          }),
          stderr: '',
          durationMs: Math.max(1, Date.now() - start),
          timedOut: false,
        };
      }

      if (onOfflineExec) {
        const custom = await onOfflineExec(req);
        if (custom) return custom;
      }

      if (req.command === 'capture-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) {
          return { exitCode: 1, stdout: '', stderr: 'missing AAMF_ORACLE_DIR', durationMs: 1, timedOut: false };
        }
        await mkdir(oracleDir, { recursive: true });
        await writeFile(join(oracleDir, 'golden.json'), '{"ok":true}', 'utf-8');
        return { exitCode: 0, stdout: 'captured\n', stderr: '', durationMs: 1, timedOut: false };
      }
      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;\n',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

function makeStandardAgentHandler(
  units: readonly CompilationUnitSpec[],
  overrides?: Partial<Record<AgentRole, (ctx: AgentHandlerContext) => Promise<{ readonly json: Record<string, unknown> }>>>,
): (ctx: AgentHandlerContext) => Promise<{ readonly json: Record<string, unknown> }> {
  return async (req) => {
    const custom = overrides?.[req.role];
    if (custom) return custom(req);

    if (req.role === 'architect') {
      return {
        json: {
          status: 'completed',
          summary: 'Arch',
          outputFiles: [],
          units,
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
        },
      };
    }
    if (req.role === 'implementer') {
      const unitId = req.unitId ?? units[0]!.id;
      const targetFile = `crates/${unitId}/src/impl_${unitId}.rs`;
      await writeTargetFile(
        req.cwd,
        targetFile,
        `// INITIAL_${unitId.toUpperCase()}\npub fn run_${unitId}() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_${unitId}(), 1); } }\n`,
      );
      return {
        json: {
          status: 'completed',
          summary: `Impl ${unitId}`,
          taskId: req.taskId!,
          implementedFiles: [targetFile],
          testFiles: [targetFile],
          dischargedPlaceholders: [],
        },
      };
    }
    if (req.role === 'auditor') {
      return {
        json: {
          status: 'completed',
          summary: 'Audit ok',
          outputFiles: [],
          passed: true,
          coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['init'] },
          findings: [],
        },
      };
    }
    return {
      json: {
        status: 'completed',
        summary: `Done ${req.role}`,
        resolvedFindingIds: [],
        unresolvedFindingIds: [],
        modifiedFiles: [],
      },
    };
  };
}

// ─── Unit Tests: Clustering & Failure Manifest ───────────────────────────────

describe('Stage 4 failure clustering and manifest formatting', () => {
  it('derives generic subsystem/family stems without domain hardcoding', () => {
    expect(deriveGenericFamilyStem('alter2.test')).toBe('alter');
    expect(deriveGenericFamilyStem('fts3aa.test')).toBe('fts3');
    expect(deriveGenericFamilyStem('fts5simple.test')).toBe('fts5');
    expect(deriveGenericFamilyStem('window1.test')).toBe('window');
    expect(deriveGenericFamilyStem('json101.test')).toBe('json');
    expect(deriveGenericFamilyStem('crates/parser/src/expr.rs')).toBe('parser');
    expect(deriveGenericFamilyStem('test_lexer_numbers.py')).toBe('lexer');
    expect(deriveGenericFamilyStem('http2client_test.go')).toBe('http2');
  });

  it('detects dominant global blockers (>60% same normalized reason) and falls back to serial', () => {
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'oracle failed' }],
      evidence: {
        gateKind: 'oracle',
        outputs: {
          differential: {
            exitCode: 1,
            stdout: '',
            stderr: [
              '  [TCL FAIL] alter.test (errors=1/10): EPERM opening /tmp/db-111/test.db',
              '  [TCL FAIL] btree01.test (errors=1/12): EPERM opening /tmp/db-222/test.db',
              '  [TCL FAIL] fts5aa.test (errors=1/8): EPERM opening /tmp/db-333/test.db',
              '  [TCL FAIL] window1.test (errors=1/5): EPERM opening /tmp/db-444/test.db',
              '  [TCL FAIL] json101.test (errors=2/6): ! json-1.1 expected [1] got [0]',
            ].join('\n'),
          },
        },
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
    });
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('dominant-global-blocker');
    expect(partition.dominantBlocker?.count).toBe(4);
    expect(partition.dominantBlocker?.ratio).toBeCloseTo(0.8, 2);

    const md = formatStage4FailureSummaryMarkdown(partition, [oracleGate]);
    expect(md).toContain('Dominant global blocker detected');
  });

  it('canonicalizes detailed and overflow timeout reasons so 45/45 timeouts across 5 families trigger dominant-global-blocker serial fallback', () => {
    const familyNames = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const detailedLines: string[] = [];
    const overflowSubjects: string[] = [];
    for (const fam of familyNames) {
      for (let i = 1; i <= 5; i++) {
        detailedLines.push(
          `  [TCL FAIL] ${fam}0${i}.test (errors=1/1): timed out after 20000ms`,
        );
      }
      for (let i = 6; i <= 9; i++) {
        overflowSubjects.push(`${fam}0${i}.test`);
      }
    }

    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'd'.repeat(40),
      durationMs: 30,
      findings: [{ id: 'o-timeout', severity: 'critical', category: 'oracle', message: '45 tests timed out' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          ...detailedLines,
          '  Grouped failing files (45 total):',
          `    Timed out (20): ${overflowSubjects.join(', ')}`,
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 4,
    });
    expect(partition.totalItems).toBe(45);
    expect(partition.families).toHaveLength(5);
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('dominant-global-blocker');
    expect(partition.dominantBlocker).toEqual({
      reason: 'timed out',
      count: 45,
      totalReasoned: 45,
      ratio: 1,
    });
  });

  it('unifies btree.test and btree01.test..btree03.test into a single unit:btree family when unit id "btree" exists', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'btree', name: 'BTree', targetPath: 'crates/btree', sourceFiles: ['src/btree.c'], dependsOn: [] },
    ];
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'e'.repeat(40),
      durationMs: 12,
      findings: [{ id: 'o-btree', severity: 'critical', category: 'oracle', message: 'btree failures' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] btree.test (errors=1/5): ! btree-1.1 root split mismatch',
          '  [TCL FAIL] btree01.test (errors=1/5): ! btree01-2.1 interior cell order',
          '  [TCL FAIL] btree02.test (errors=1/5): ! btree02-3.4 overflow chain truncated',
          '  [TCL FAIL] btree03.test (errors=1/5): ! btree03-4.2 cursor delete reseek',
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
      units,
    });
    expect(partition.totalItems).toBe(4);
    expect(partition.families).toHaveLength(1);
    expect(partition.families[0]?.family).toBe('unit:btree');
    expect(partition.families[0]?.targetUnits).toEqual(['btree']);
    expect(partition.families[0]?.count).toBe(4);
    expect(partition.clusters).toEqual([]);
    expect(partition.fallbackReason).toBe('too-few-families');
  });

  it('falls back to serial when fewer than 4 items, fewer than 2 families, or width < 2', () => {
    const makeGate = (stderr: string): GateResult => ({
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'b'.repeat(40),
      durationMs: 5,
      findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'failed' }],
      evidence: { gateKind: 'oracle', stderr },
    });

    const tooFew = partitionStage4FailureClusters({
      results: [
        makeGate('[TEST FAIL] alpha1.test: mismatch A\n[TEST FAIL] beta1.test: mismatch B\n[TEST FAIL] gamma1.test: mismatch C'),
      ],
      maxClusters: 3,
    });
    expect(tooFew.clusters).toEqual([]);
    expect(tooFew.fallbackReason).toBe('too-few-items');

    const oneFamily = partitionStage4FailureClusters({
      results: [
        makeGate([
          '[TEST FAIL] parser1.test: bad token 1',
          '[TEST FAIL] parser2.test: bad token 2',
          '[TEST FAIL] parser3.test: bad token 3',
          '[TEST FAIL] parser4.test: bad token 4',
        ].join('\n')),
      ],
      maxClusters: 3,
    });
    expect(oneFamily.clusters).toEqual([]);
    expect(oneFamily.fallbackReason).toBe('too-few-families');

    const widthOne = partitionStage4FailureClusters({
      results: [
        makeGate([
          'FAILED alpha_a.spec: err a',
          'FAILED alpha_b.spec: err b',
          'FAILED beta_a.spec: err c',
          'FAILED beta_b.spec: err d',
        ].join('\n')),
      ],
      maxClusters: 1,
    });
    expect(widthOne.clusters).toEqual([]);
    expect(widthOne.fallbackReason).toBe('width-below-two');
  });

  it('partitions multi-family failures (including overflow grouped lists and audit debt) into balanced disjoint clusters', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'parser', name: 'Parser', targetPath: 'crates/parser', sourceFiles: ['src/p.c'], dependsOn: [] },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/s.c'], dependsOn: [] },
    ];
    const openAuditDebt: ObligationRecord[] = [
      {
        id: 'audit-debt:parser:edge',
        kind: 'audit-debt',
        unitId: 'parser',
        subject: 'handle nested parens in parser',
        status: 'open',
      },
    ];
    const oracleGate: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'c'.repeat(40),
      durationMs: 20,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'multi-family diff' }],
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] alter.test (errors=2/10): ! alter-1.1 expected [ok] got [err]',
          '  [TCL FAIL] alter2.test (errors=1/8): ! alter-2.3 expected [1] got [0]',
          '  [TCL FAIL] fts5aa.test (errors=4/20): ! fts5-1.2 missing match',
          '  [TCL FAIL] window1.test (errors=1/5): ! win-1.1 wrong frame',
          '  test crates/storage/src/page.rs ... FAILED',
          '  --- FAIL: TestCodecEncode',
          '  Grouped failing files (8 total):',
          '    fts5* (3): fts5aa.test, fts5ab.test, fts5ac.test',
          '    window* (2): window1.test, window2.test',
        ].join('\n'),
      },
    };

    const partition = partitionStage4FailureClusters({
      results: [oracleGate],
      maxClusters: 3,
      units,
      openAuditDebt,
    });

    expect(partition.fallbackReason).toBeUndefined();
    expect(partition.clusters).toHaveLength(3);
    // Overflow subjects fts5ab.test, fts5ac.test, window2.test were captured without distorting global blocker
    expect(partition.totalItems).toBe(10);
    // Clusters are strictly disjoint by family
    const seenFamilies = new Set<string>();
    for (const c of partition.clusters) {
      expect(c.items.length).toBeGreaterThanOrEqual(2);
      for (const f of c.families) {
        expect(seenFamilies.has(f)).toBe(false);
        seenFamilies.add(f);
      }
    }
    expect(seenFamilies.has('unit:storage')).toBe(true);
    expect(seenFamilies.has('unit:parser')).toBe(true);
    expect(seenFamilies.has('fts5')).toBe(true);

    const md = formatStage4FailureSummaryMarkdown(partition, [oracleGate]);
    expect(md).toContain('## Failures by Family');
    expect(md).toContain('## Planned Parallel Wave Clusters');
    const json = buildStage4FailureManifestJson(partition, [oracleGate]);
    expect(json['totalItems']).toBe(10);
    expect(Array.isArray(json['clusters'])).toBe(true);
  });

  it('checks deterministic gate status accurately', () => {
    const passBuild: GateResult = {
      gateName: 'verified-build',
      tier: 3,
      passed: true,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'build' },
    };
    const failTest: GateResult = {
      gateName: 'verified-test',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'test' },
    };
    const failOracle: GateResult = {
      gateName: 'verified-oracle',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 1,
      findings: [],
      evidence: { gateKind: 'oracle' },
    };

    expect(areDeterministicGatesPassing([passBuild, failOracle])).toBe(true);
    expect(areDeterministicGatesPassing([passBuild, failTest, failOracle])).toBe(false);
    expect(areDeterministicGatesPassing([passBuild])).toBe(false);
  });
});

// ─── Pipeline Tests: Warm Verify + Cold Certification + Parallel Waves ──────

describe.concurrent('Stage 4 warm verification, cold certification, and parallel convergence waves', () => {
  it('runs Round 1 cold -> Round 2 warm -> mandatory cold-cache certification, and recovers if cold catches a stale-cache bug', async () => {
    const root = await makeTempDir('warm-and-cold-cert');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-warm-cert',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 6, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const stage4VerifyPasses: Array<{ warm: boolean; cacheInWritable: boolean; passed: boolean }> = [];
    let resolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverCalls += 1;
        // Attempt 1 writes WARM_ONLY_FIX (passes warm cache, fails cold certification!).
        // Attempt 2 writes COLD_SAFE_FIX (passes both warm and cold!).
        const tag = resolverCalls === 1 ? 'WARM_ONLY_FIX' : 'COLD_SAFE_FIX';
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// ${tag}\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `applied ${tag}`,
            resolvedFindingIds: ['oracle-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const cacheDir = req.env?.['CARGO_TARGET_DIR'];
        const warm = Boolean(cacheDir);
        const cacheInWritable = warm ? Boolean(req.writableRoots?.includes(cacheDir!)) : true;

        const passed = content.includes('COLD_SAFE_FIX') || (warm && content.includes('WARM_ONLY_FIX'));
        stage4VerifyPasses.push({ warm, cacheInWritable, passed });
        return {
          exitCode: passed ? 0 : 1,
          stdout: passed ? 'oracle ok\n' : '',
          stderr: passed ? '' : (warm ? 'oracle initial failure' : 'stale-cache bug caught on cold certification'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-warm-cold-cert',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCalls).toBe(2);

    // Exact sequence:
    // 1. Round 1: cold -> fail
    // 2. Round 2: warm -> pass (with cacheDir in writableRoots!)
    // 3. Round 2 mandatory cold certification -> fail (caught stale-cache bug!)
    // 4. Round 3: warm -> pass
    // 5. Round 3 mandatory cold certification -> pass!
    expect(stage4VerifyPasses).toEqual([
      { warm: false, cacheInWritable: true, passed: false },
      { warm: true, cacheInWritable: true, passed: true },
      { warm: false, cacheInWritable: true, passed: false },
      { warm: true, cacheInWritable: true, passed: true },
      { warm: false, cacheInWritable: true, passed: true },
    ]);
  });

  it('executes a parallel convergence wave on disjoint subsystems, 3-way merges both cleanly, writes failure manifests, and converges in 1 wave', async () => {
    const root = await makeTempDir('parallel-wave-disjoint');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-disjoint',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkerInvocations = 0;
    let sawFailureSummaryAndManifest = false;
    const workerCacheDirs = new Set<string>();

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        waveWorkerInvocations += 1;
        expect(req.prompt).toContain('Stage 4 Parallel Wave Assignment');
        if (req.env?.['CARGO_TARGET_DIR']) {
          workerCacheDirs.add(req.env['CARGO_TARGET_DIR']);
        }

        const summaryMatch = /`([^`]+failure-summary\.md)`/.exec(req.prompt);
        const manifestMatch = /`([^`]+failure-clusters\.json)`/.exec(req.prompt);
        if (summaryMatch?.[1] && manifestMatch?.[1]) {
          const summaryMd = await readFile(summaryMatch[1], 'utf-8');
          const manifestJson = JSON.parse(await readFile(manifestMatch[1], 'utf-8')) as { totalItems: number; clusters: unknown[] };
          if (summaryMd.includes('Failures by Family') && manifestJson.totalItems === 4 && manifestJson.clusters.length === 2) {
            sawFailureSummaryAndManifest = true;
          }
        }

        // Each worker edits ONLY its assigned subsystem file!
        if (req.prompt.includes('`alpha`')) {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed alpha cluster',
              resolvedFindingIds: ['alpha'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/u2/src/impl_u2.rs',
          '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed beta cluster',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    let oracleCalls = 0;
    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: string[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push('  [TCL FAIL] alpha1.test (errors=1/4): ! alpha-1.1 wrong value');
          missing.push('  [TCL FAIL] alpha2.test (errors=1/4): ! alpha-2.1 wrong value');
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push('  [TCL FAIL] beta1.test (errors=1/4): ! beta-1.1 wrong value');
          missing.push('  [TCL FAIL] beta2.test (errors=1/4): ! beta-2.1 wrong value');
        }
        if (missing.length > 0) {
          return { exitCode: 1, stdout: '', stderr: missing.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'all 4 tests passed\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-disjoint',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    // Both workers ran in 1 parallel wave with distinct private cache dirs
    expect(waveWorkerInvocations).toBe(2);
    expect(workerCacheDirs.size).toBe(2);
    expect(sawFailureSummaryAndManifest).toBe(true);
    // Oracle ran exactly 3 times: Round 1 cold (fail) -> Round 2 warm (pass) -> Round 2 mandatory cold (pass)!
    expect(oracleCalls).toBe(3);
  });

  it('safely skips a conflicting or regressing sibling candidate during 3-way merge without corrupting integration', async () => {
    const root = await makeTempDir('parallel-wave-conflict');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-conflict',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let waveRound = 0;
    let serialFollowupCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveRound += 1;
          // Both wave workers edit the EXACT same line in crates/u1/src/impl_u1.rs -> guaranteed 3-way merge conflict!
          if (req.prompt.includes('`alpha`')) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
          } else {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// BETA_CONFLICT_LINE\npub fn run_u1() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 20); } }\n',
            );
          }
          return {
            json: {
              status: 'completed',
              summary: 'wave edit',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        // Round 2 falls back to serial (only beta's 2 items remain -> <4 items) and fixes beta cleanly!
        serialFollowupCalls += 1;
        const current = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
        // Candidate 1's ALPHA_FIXED MUST be intact with zero conflict markers!
        expect(current).toContain('ALPHA_FIXED');
        expect(current).not.toContain('<<<<<<<');
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// ALPHA_FIXED BETA_FIXED\npub fn run_u1() -> i32 { 30 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 30); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'fixed remaining beta serially',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const failures: string[] = [];
        if (!content.includes('ALPHA_FIXED')) {
          failures.push('  [TCL FAIL] alpha1.test (errors=1/2): ! alpha-1.1 failed');
          failures.push('  [TCL FAIL] alpha2.test (errors=1/2): ! alpha-2.1 failed');
        }
        if (!content.includes('BETA_FIXED')) {
          failures.push('  [TCL FAIL] beta1.test (errors=1/2): ! beta-1.1 failed');
          failures.push('  [TCL FAIL] beta2.test (errors=1/2): ! beta-2.1 failed');
        }
        if (failures.length > 0) {
          return { exitCode: 1, stdout: '', stderr: failures.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-conflict',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(waveRound).toBe(2); // 2 parallel workers in Round 1
    expect(serialFollowupCalls).toBe(1); // Clean serial follow-up in Round 2 after conflict skip!
  });

  it('discards a wave candidate that merges cleanly but regresses deterministic tests, and falls back to serial when build/test fails', async () => {
    const root = await makeTempDir('parallel-wave-regression');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-regression',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkers = 0;
    let serialWorkers = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveWorkers += 1;
          if (req.prompt.includes('`alpha`')) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
          } else {
            // Disjoint file -> merges cleanly in Git, but introduces BREAKS_TESTS regression!
            await writeTargetFile(
              req.cwd,
              'crates/u2/src/impl_u2.rs',
              '// BETA_FIXED BREAKS_TESTS\npub fn run_u2() -> i32 { 20 }\n',
            );
          }
          return {
            json: {
              status: 'completed',
              summary: 'wave edit',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        serialWorkers += 1;
        // Verify u2's regressing edit was discarded while u1's ALPHA_FIXED was kept!
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8');
        expect(u1).toContain('ALPHA_FIXED');
        expect(u2).not.toContain('BREAKS_TESTS');
        await writeTargetFile(
          req.cwd,
          'crates/u2/src/impl_u2.rs',
          '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'fixed beta cleanly',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('BREAKS_TESTS')) {
          return { exitCode: 1, stdout: 'test result: FAILED. 1 passed; 1 failed;\n', stderr: 'regression in u2', durationMs: 1, timedOut: false };
        }
        return undefined;
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const failures: string[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          failures.push('  [TCL FAIL] alpha1.test (errors=1/2): ! alpha-1.1 failed');
          failures.push('  [TCL FAIL] alpha2.test (errors=1/2): ! alpha-2.1 failed');
        }
        if (!u2.includes('BETA_FIXED')) {
          failures.push('  [TCL FAIL] beta1.test (errors=1/2): ! beta-1.1 failed');
          failures.push('  [TCL FAIL] beta2.test (errors=1/2): ! beta-2.1 failed');
        }
        if (failures.length > 0) {
          return { exitCode: 1, stdout: '', stderr: failures.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-regression',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(waveWorkers).toBe(2);
    expect(serialWorkers).toBe(1);
  });

  it('falls back to serial single-resolver whenever deterministic build/lint/test gates fail, even with multi-family oracle failures', async () => {
    const root = await makeTempDir('parallel-wave-broken-build-fallback');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-broken-build-serial',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 3 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let sawWavePrompt = false;
    let sawSerialFailureSummaryPointer = false;
    let serialResolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        serialResolverCalls += 1;
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          sawWavePrompt = true;
        }
        if (
          req.prompt.includes('failure-summary.md')
          && req.prompt.includes('failure-clusters.json')
          && req.prompt.includes('targeted repro')
        ) {
          sawSerialFailureSummaryPointer = true;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// BUILD_AND_ORACLE_FIXED\npub fn run_u1() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'fixed build and oracle serially',
            resolvedFindingIds: ['build-1', 'oracle-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
      const fixed = content.includes('BUILD_AND_ORACLE_FIXED');
      if (req.command === 'mock-build' && !fixed && content.includes('INITIAL_U1')) {
        return { exitCode: 1, stdout: '', stderr: 'error[E0425]: cannot find value `x`', durationMs: 1, timedOut: false };
      }
      if (req.command === 'verify-oracle' && !fixed) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: [
            '  [TCL FAIL] alpha1.test (errors=1/2): ! alpha-1.1 failed',
            '  [TCL FAIL] alpha2.test (errors=1/2): ! alpha-2.1 failed',
            '  [TCL FAIL] beta1.test (errors=1/2): ! beta-1.1 failed',
            '  [TCL FAIL] beta2.test (errors=1/2): ! beta-2.1 failed',
          ].join('\n'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-broken-build-serial',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(sawWavePrompt).toBe(false);
    expect(sawSerialFailureSummaryPointer).toBe(true);
    expect(serialResolverCalls).toBe(1);
  });

  it('restores auto-generated Cargo.lock before snapshotting wave workers so concurrent lockfile dirtiness does not cause 3-way merge conflicts', async () => {
    const root = await makeTempDir('parallel-wave-lockfile');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-lockfile',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkers = 0;
    let serialWorkers = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialWorkers += 1;
          return {
            json: {
              status: 'completed',
              summary: 'unexpected serial',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }
        waveWorkers += 1;
        if (req.prompt.includes('`alpha`')) {
          await writeTargetFile(req.cwd, 'Cargo.lock', '# dirty from alpha worker\nversion = 3\n');
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed alpha',
              resolvedFindingIds: ['alpha'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        await writeTargetFile(req.cwd, 'Cargo.lock', '# dirty from beta worker\nversion = 4\n');
        await writeTargetFile(
          req.cwd,
          'crates/u2/src/impl_u2.rs',
          '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u2(), 20); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed beta',
            resolvedFindingIds: ['beta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    let oracleCalls = 0;
    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: string[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push('  [TCL FAIL] alpha1.test (errors=1/4): ! alpha-1.1 wrong value');
          missing.push('  [TCL FAIL] alpha2.test (errors=1/4): ! alpha-2.1 wrong value');
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push('  [TCL FAIL] beta1.test (errors=1/4): ! beta-1.1 wrong value');
          missing.push('  [TCL FAIL] beta2.test (errors=1/4): ! beta-2.1 wrong value');
        }
        if (missing.length > 0) {
          return { exitCode: 1, stdout: '', stderr: missing.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-lockfile',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(waveWorkers).toBe(2);
    expect(serialWorkers).toBe(0);
    expect(oracleCalls).toBe(3);
  });

  it('aborts cleanly when cancelled during wave merge verification instead of treating cancellation as a gate regression', async () => {
    const root = await makeTempDir('parallel-wave-cancel');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-cancel',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    const ac = new AbortController();
    let waveCheckBuilds = 0;
    let serialWorkers = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialWorkers += 1;
        }
        if (req.prompt.includes('`alpha`')) {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/impl_u1.rs',
            '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n',
          );
        } else {
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/impl_u2.rs',
            '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n',
          );
        }
        return {
          json: {
            status: 'completed',
            summary: 'wave edit',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-build' && req.cwd.includes('stage4-wave-check-')) {
        waveCheckBuilds += 1;
        ac.abort();
        return {
          exitCode: 130,
          stdout: '',
          stderr: 'cancelled',
          durationMs: 1,
          timedOut: false,
          cancelled: true,
        };
      }
      if (req.command === 'verify-oracle') {
        return {
          exitCode: 1,
          stdout: '',
          stderr: [
            '  [TCL FAIL] alpha1.test (errors=1/4): ! alpha-1.1 wrong value',
            '  [TCL FAIL] alpha2.test (errors=1/4): ! alpha-2.1 wrong value',
            '  [TCL FAIL] beta1.test (errors=1/4): ! beta-1.1 wrong value',
            '  [TCL FAIL] beta2.test (errors=1/4): ! beta-2.1 wrong value',
          ].join('\n'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-cancel',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    await expect(runtime.run({ until: 'verified', signal: ac.signal })).rejects.toThrow(
      /Stage 4 parallel wave cancelled/i,
    );
    expect(waveCheckBuilds).toBe(1);
    expect(serialWorkers).toBe(0);
  });

  it('records stage4-wave parent span, K stage4-wave-worker child spans, and stage4-wave-merge child span with merged/conflicted/regressed/no-edits outcomes in run.db', async () => {
    const root = await makeTempDir('parallel-wave-spans');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-wave-spans',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 4 },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          if (req.prompt.includes('`alpha`')) {
            // Cluster 1 -> merged cleanly
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 10); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Fixed alpha cleanly',
                resolvedFindingIds: ['alpha'],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u1/src/impl_u1.rs'],
              },
            };
          }
          if (req.prompt.includes('`beta`')) {
            // Cluster 2 -> edits same line in impl_u1.rs -> conflicted on 3-way merge
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// BETA_CONFLICT\npub fn run_u1() -> i32 { 99 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 99); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Conflicting beta patch',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u1/src/impl_u1.rs'],
              },
            };
          }
          if (req.prompt.includes('`gamma`')) {
            // Cluster 3 -> disjoint file but fails deterministic tests -> regressed
            await writeTargetFile(
              req.cwd,
              'crates/u2/src/impl_u2.rs',
              '// GAMMA_REGRESSION BREAKS_TESTS\npub fn run_u2() -> i32 { 0 }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Gamma edit that regresses tests',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/u2/src/impl_u2.rs'],
              },
            };
          }
          // Cluster 4 (`delta`) -> makes no edits -> no-edits
          return {
            json: {
              status: 'completed',
              summary: 'Investigated delta, no edits needed',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Serial follow-up resolves everything so Stage 4 completes
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// ALPHA_FIXED BETA_FIXED GAMMA_FIXED DELTA_FIXED\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolved remaining clusters serially',
            resolvedFindingIds: ['beta', 'gamma', 'delta'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('BREAKS_TESTS')) {
          return { exitCode: 1, stdout: 'test result: FAILED. 0 passed; 1 failed;\n', stderr: 'u2 regressed', durationMs: 1, timedOut: false };
        }
        return undefined;
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const failures: string[] = [];
        if (!u1.includes('ALPHA_FIXED')) failures.push('  [TCL FAIL] alpha1.test (errors=1/2): ! alpha err');
        if (!u1.includes('BETA_FIXED')) failures.push('  [TCL FAIL] beta1.test (errors=1/2): ! beta err');
        if (!u1.includes('GAMMA_FIXED')) failures.push('  [TCL FAIL] gamma1.test (errors=1/2): ! gamma err');
        if (!u1.includes('DELTA_FIXED')) failures.push('  [TCL FAIL] delta1.test (errors=1/2): ! delta err');
        if (failures.length > 0) {
          return { exitCode: 1, stdout: '', stderr: failures.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-spans',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Spans = ledger.listSpans({ stage: 4 });
      const waveSpans = s4Spans.filter((s) => s.kind === 'stage4-wave');
      expect(waveSpans).toHaveLength(1);
      const waveSpan = waveSpans[0]!;
      expect(waveSpan.status).toBe('ok');
      expect(waveSpan.meta?.['clusterCount']).toBe(4);

      const workerSpans = s4Spans.filter(
        (s) => s.kind === 'stage4-wave-worker' && s.parentSpanId === waveSpan.spanId,
      );
      expect(workerSpans).toHaveLength(4);
      for (const ws of workerSpans) {
        expect(ws.status).toBe('ok');
        expect(typeof ws.meta?.['clusterId']).toBe('string');
        expect(typeof ws.meta?.['invocationId']).toBe('string');
        expect(Array.isArray(ws.meta?.['families'])).toBe(true);
        expect(ws.meta?.['itemCount']).toBe(1);
      }

      const mergeSpans = s4Spans.filter(
        (s) => s.kind === 'stage4-wave-merge' && s.parentSpanId === waveSpan.spanId,
      );
      expect(mergeSpans).toHaveLength(1);
      const mergeMeta = mergeSpans[0]!.meta!;
      expect(mergeMeta['promotedCount']).toBe(1);
      expect(mergeMeta['skippedCount']).toBe(2);
      expect(mergeMeta['noEditCount']).toBe(1);
      const outcomes = mergeMeta['outcomes'] as Array<{ label: string; status: string }>;
      expect(outcomes).toHaveLength(4);
      const statusByLabel = new Map(outcomes.map((o) => [o.label, o.status]));
      expect(statusByLabel.get('alpha')).toBe('merged');
      expect(statusByLabel.get('beta')).toBe('conflicted');
      expect(statusByLabel.get('gamma')).toBe('regressed');
      expect(statusByLabel.get('delta')).toBe('no-edits');
    } finally {
      ledger.close();
    }
  });

  it('hydrates prior Stage 4 rounds on resume for monotonic global round numbering while preserving full per-invocation maxStage4Rounds budget', async () => {
    const root = await makeTempDir('resume-monotonic-rounds');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-resume-monotonic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      pipeline: { stateDir },
      verification: {
        maxStage4Rounds: 3,
        stage4ParallelWidth: 1,
        offlineVerify: true,
      },
      agents: { concurrency: 1 },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
    ];

    const resolverAttemptsSeen: number[] = [];
    const resolverPromptsSeen: string[] = [];
    const resolverDiagDirsSeen: string[] = [];
    const verifyLeaseKinds: Array<{ readonly warm: boolean; readonly stage4VerifyCall: number }> = [];
    let oracleCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverAttemptsSeen.push(req.attempt);
        resolverPromptsSeen.push(req.prompt);
        const diagDir = (req.readableRoots ?? []).find((p) => p.includes('stage4-diagnostics'));
        if (diagDir) resolverDiagDirsSeen.push(diagDir);
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// FIXED_ROUND_${req.attempt}\npub fn run_u1() -> i32 { ${req.attempt} }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), ${req.attempt}); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Applied fix for round ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-build' && req.cwd.includes('stage4-verified-')) {
        verifyLeaseKinds.push({
          warm: req.cwd.includes('stage4-verified-warm-'),
          stage4VerifyCall: verifyLeaseKinds.length + 1,
        });
      }
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        // Session 1: fail rounds 1, 2, 3 (exhausts per-invocation budget of 3)
        // Session 2 (resumed): fail global rounds 4 & 5, pass global round 6 (session 3/3)!
        if (oracleCalls <= 5) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `  [TCL FAIL] alpha${oracleCalls}.test (errors=1/4): ! failure-${oracleCalls}\n`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-resume-monotonic',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
        ]),
      });

    // Session 1 exhausts its 3-round budget (rounds 1, 2, 3)
    await expect(makeRuntime().run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 cold-cache verification failed after 3 attempt\(s\)/i,
    );
    expect(resolverAttemptsSeen).toEqual([1, 2]);

    // Session 2 resumes and gets a FULL fresh 3-round per-invocation budget (global rounds 4, 5, 6)
    const resumed = await makeRuntime().resume({ until: 'verified' });
    expect(resumed.status).toBe('completed');

    // Resolver attempts are strictly monotonic across sessions (never reset to 1, 2)
    expect(resolverAttemptsSeen).toEqual([1, 2, 4, 5]);
    expect(resolverDiagDirsSeen.map((d) => d.split('/').pop())).toEqual([
      'round-1',
      'round-2',
      'round-4',
      'round-5',
    ]);
    expect(resolverPromptsSeen[0]).toContain('round 1/3');
    expect(resolverPromptsSeen[2]).toContain('round 4 (session 1/3)');
    expect(resolverPromptsSeen[3]).toContain('round 5 (session 2/3)');

    // Session 2 round 1 (call #4, global round 4) starts COLD (`useWarmVerify = sessionAttempt > 1`),
    // while Session 2 round 2 (call #5, global round 5) runs WARM!
    expect(verifyLeaseKinds[0]?.warm).toBe(false); // S1 round 1: cold
    expect(verifyLeaseKinds[1]?.warm).toBe(true);  // S1 round 2: warm
    expect(verifyLeaseKinds[2]?.warm).toBe(true);  // S1 round 3: warm
    expect(verifyLeaseKinds[3]?.warm).toBe(false); // S2 round 1 (global 4): cold!
    expect(verifyLeaseKinds[4]?.warm).toBe(true);  // S2 round 2 (global 5): warm!

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Resolvers = ledger
        .listInvocations()
        .filter((inv) => inv.stage === 4 && inv.role === 'resolver');
      expect(s4Resolvers.map((inv) => inv.attempt)).toEqual([1, 2, 4, 5]);

      const roundSpans = ledger
        .listSpans({ stage: 4 })
        .filter((sp) => sp.kind === 'stage4-round');
      expect(roundSpans).toHaveLength(6);
      expect(roundSpans.map((sp) => sp.label)).toEqual([
        'Stage 4 round 1/3',
        'Stage 4 round 2/3',
        'Stage 4 round 3/3',
        'Stage 4 round 4 (session 1/3)',
        'Stage 4 round 5 (session 2/3)',
        'Stage 4 round 6 (session 3/3)',
      ]);
      for (const [idx, expectedMeta] of [
        { round: 1, attempt: 1, sessionAttempt: 1, maxAttempts: 3 },
        { round: 2, attempt: 2, sessionAttempt: 2, maxAttempts: 3 },
        { round: 3, attempt: 3, sessionAttempt: 3, maxAttempts: 3 },
        { round: 4, attempt: 4, sessionAttempt: 1, maxAttempts: 3 },
        { round: 5, attempt: 5, sessionAttempt: 2, maxAttempts: 3 },
        { round: 6, attempt: 6, sessionAttempt: 3, maxAttempts: 3 },
      ].entries()) {
        expect(roundSpans[idx]?.meta).toMatchObject(expectedMeta);
      }
    } finally {
      ledger.close();
    }

    // Visualizer Stage 4 progress reflects multi-session round counts honestly (never `7 / 3` or `6 / 3`)
    const s4View = await loadStage4Progress({
      stateDir,
      dbPath: join(stateDir, 'run.db'),
      currentStage: 4,
      runStatus: 'completed',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: new Date().toISOString() }],
      maxStage4Rounds: 3,
    });
    expect(s4View).toBeDefined();
    expect(s4View!.currentRound).toBe(6);
    expect(s4View!.currentSessionRound).toBe(3);
    expect(formatStage4RoundPillLabel(s4View!)).toBe('Round 6 · session 3/3');
  });

  it('hydrates prior zero-edit Stage 4 rounds on resume from stage4-round spans and resolver attempts without colliding on globalRound', async () => {
    const root = await makeTempDir('resume-zero-edit-watermark');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-resume-zero-edit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      pipeline: { stateDir },
      verification: {
        maxStage4Rounds: 3,
        stage4ParallelWidth: 1,
        offlineVerify: true,
      },
      agents: { concurrency: 1 },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit 1', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
    ];

    const resolverAttemptsSeen: number[] = [];
    const resolverDiagDirsSeen: string[] = [];
    let oracleCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        resolverAttemptsSeen.push(req.attempt);
        const diagDir = (req.readableRoots ?? []).find((p) => p.includes('stage4-diagnostics'));
        if (diagDir) resolverDiagDirsSeen.push(diagDir);

        // Session 1 (attempts 1 & 2): make ZERO edits so Round 2 skips verification (only 1 verified gate round in run.db)
        if (req.attempt <= 2) {
          return {
            json: {
              status: 'completed',
              summary: `No edits on round ${req.attempt}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Session 2 (attempt 3): apply real fix so Round 4 passes warm + mandatory cold certification
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          `// FIXED_ROUND_${req.attempt}\npub fn run_u1() -> i32 { ${req.attempt} }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), ${req.attempt}); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Applied fix on round ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleCalls += 1;
        // Call 1: Session 1 round 1 fails; Call 2: Session 2 round 3 (session 1/3) fails;
        // Call 3 (warm) & Call 4 (mandatory cold): Session 2 round 4 (session 2/3) pass!
        if (oracleCalls <= 2) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: `  [TCL FAIL] alpha${oracleCalls}.test (errors=1/4): ! failure-${oracleCalls}\n`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-resume-zero-edit',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
        ]),
      });

    // Session 1 stalls after 2 consecutive zero-edit rounds (rounds 1 & 2, only 1 verified gate round recorded)
    await expect(makeRuntime().run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 convergence stalled after 2 consecutive zero-edit round\(s\)/i,
    );
    expect(resolverAttemptsSeen).toEqual([1, 2]);

    // Session 2 must hydrate watermark = 2 (NOT 1 from gate rounds alone) so resumed rounds are 3 & 4
    const resumed = await makeRuntime().resume({ until: 'verified' });
    expect(resumed.status).toBe('completed');

    expect(resolverAttemptsSeen).toEqual([1, 2, 3]);
    expect(resolverDiagDirsSeen.map((d) => d.split('/').pop())).toEqual([
      'round-1',
      'round-2',
      'round-3',
    ]);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const s4Resolvers = ledger
        .listInvocations()
        .filter((inv) => inv.stage === 4 && inv.role === 'resolver');
      expect(s4Resolvers.map((inv) => inv.attempt)).toEqual([1, 2, 3]);

      const roundSpans = ledger
        .listSpans({ stage: 4 })
        .filter((sp) => sp.kind === 'stage4-round');
      expect(roundSpans.map((sp) => sp.label)).toEqual([
        'Stage 4 round 1/3',
        'Stage 4 round 2/3',
        'Stage 4 round 3 (session 1/3)',
        'Stage 4 round 4 (session 2/3)',
      ]);
      expect(roundSpans.map((sp) => sp.meta?.['round'])).toEqual([1, 2, 3, 4]);
      expect(roundSpans.map((sp) => sp.meta?.['sessionAttempt'])).toEqual([1, 2, 1, 2]);
    } finally {
      ledger.close();
    }
  });

  it('preserves multiple distinct cross-unit audit findings on the same file and clusters multi-unit audit findings for parallel waves', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'capi', name: 'C API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];
    const results: GateResult[] = [
      {
        gateName: 'verified-build',
        tier: 3,
        passed: true,
        treeOid: 'a'.repeat(40),
        durationMs: 1,
        findings: [],
        evidence: { gateKind: 'build' },
      },
      {
        gateName: 'verified-cross-unit-audit',
        tier: 3,
        passed: false,
        treeOid: 'a'.repeat(40),
        durationMs: 1,
        findings: [
          {
            id: 'missing-export:crates/capi/src/lib.rs:exports',
            severity: 'critical',
            category: 'missing-export',
            filePath: 'crates/capi/src/lib.rs',
            line: 100,
            message: 'Missing C export foo',
          },
          {
            id: 'abi:crates/capi/src/lib.rs:callbacks',
            severity: 'critical',
            category: 'abi',
            filePath: 'crates/capi/src/lib.rs',
            line: 200,
            message: 'Missing callback table bar',
          },
          {
            id: 'unwired:crates/engine/src/vtab.rs:vocab',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/engine/src/vtab.rs',
            line: 45,
            message: 'Virtual table module not registered',
          },
          {
            id: 'parity:crates/engine/src/vtab.rs:destroy',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/vtab.rs',
            line: 90,
            message: 'xDestroy rejected prematurely',
          },
        ],
        evidence: { gateKind: 'semantic-audit' },
      },
    ];

    const items = extractStage4FailureItems(results, units);
    expect(items).toHaveLength(4);
    expect(areDeterministicGatesPassing(results)).toBe(true);

    const partition = partitionStage4FailureClusters({
      results,
      maxClusters: 2,
      units,
    });
    expect(partition.totalItems).toBe(4);
    expect(partition.clusters).toHaveLength(2);
    expect(
      partition.clusters
        .map((c) => c.targetUnits)
        .sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? '')),
    ).toEqual([['capi'], ['engine']]);
  });

  it('converges pre-safe/verified cross-unit audit failures through bounded resolver repair, mandatory cold re-verification, and re-audit', async () => {
    const root = await makeTempDir('stage4-verified-audit-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-verified-audit-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let stage4AuditCalls = 0;
    let resolverCalls = 0;
    let sawSuggestedFix = false;
    const oracleWarmFlags: boolean[] = [];

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 unit audit passed',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        stage4AuditCalls += 1;
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (!content.includes('AUDIT_EXPORT_FIXED')) {
          return {
            json: {
              status: 'completed',
              summary: 'Cross-unit audit found missing export',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [
                {
                  id: 'missing-export:crates/u1/src/impl_u1.rs:core_fn',
                  severity: 'critical',
                  category: 'missing-export',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  line: 1,
                  message: 'core_fn export missing from C surface',
                  suggestedFix: 'Export core_fn with AUDIT_EXPORT_FIXED marker',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Cross-unit audit clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        if (req.prompt.includes('Export core_fn with AUDIT_EXPORT_FIXED marker')) {
          sawSuggestedFix = true;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// AUDIT_EXPORT_FIXED\npub fn run_u1() -> i32 { 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed cross-unit audit finding',
            resolvedFindingIds: ['missing-export:crates/u1/src/impl_u1.rs:core_fn'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleWarmFlags.push(Boolean(req.env?.['CARGO_TARGET_DIR']));
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-verified-audit-retry',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    expect(stage4AuditCalls).toBe(2);
    expect(resolverCalls).toBe(1);
    expect(sawSuggestedFix).toBe(true);
    // Round 1 cold -> audit fail -> resolver edit -> Round 2 warm -> Round 2 mandatory cold -> audit pass
    expect(oracleWarmFlags).toEqual([false, true, false]);
  });

  it('fails fast without invoking resolver when the cross-unit auditor invocation itself errors, and respects maxStage4Rounds on unresolved audit findings', async () => {
    const root = await makeTempDir('stage4-audit-error-and-budget');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    // Part A: auditor invocation fails (non-zero exit) -> do NOT send auditor crash to resolver
    let resolverCallsPartA = 0;
    const specA = parseMigrationSpec({
      projectName: 'stage4-audit-crash',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const baseHandlerA = makeStandardAgentHandler(units, {
      resolver: async () => {
        resolverCallsPartA += 1;
        return {
          json: {
            status: 'completed',
            summary: 'should not be called',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });
    const sandboxA: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('Cross-Unit Final Audit Scope')
        ) {
          return { exitCode: 1, stdout: '', stderr: 'auditor process crashed', durationMs: 1, timedOut: false };
        }
        return createMockSandbox(baseHandlerA).exec(req);
      },
    };

    const runtimeA = new AamfRuntime(specA, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-crash',
      sandbox: sandboxA,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    await expect(runtimeA.run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 cross-unit audit failed before safe\/verified/i,
    );
    expect(resolverCallsPartA).toBe(0);

    // Part B: maxStage4Rounds: 1 with persistent audit finding -> fails cleanly with zero resolver calls
    const rootB = await makeTempDir('stage4-audit-budget-one');
    const stateDirB = join(rootB, 'state');
    const targetDirB = join(rootB, 'target');
    let resolverCallsPartB = 0;
    const specB = parseMigrationSpec({
      projectName: 'stage4-audit-budget-one',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 1, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDirB, confinement: { enabled: false } },
    });
    const handlerB = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'unresolved cross-unit finding',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [
              {
                id: 'parity:u1:missing',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/u1/src/impl_u1.rs',
                message: 'still missing feature',
              },
            ],
          },
        };
      },
      resolver: async () => {
        resolverCallsPartB += 1;
        return {
          json: {
            status: 'completed',
            summary: 'should not run with maxStage4Rounds=1',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });
    const runtimeB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-budget-one',
      sandbox: createMockSandbox(handlerB),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    await expect(runtimeB.run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 cross-unit audit failed before safe\/verified after 1 attempt\(s\)/i,
    );
    expect(resolverCallsPartB).toBe(0);
  });

  it('recovers post-finalization role regressions and final cross-unit audit failures via bounded convergence before recording safe/final', async () => {
    const root = await makeTempDir('stage4-finalization-and-final-audit-retry');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-finalization-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 2, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let e2eRepairCalls = 0;
    let finalAuditRepairCalls = 0;
    let finalAuditCalls = 0;
    let sawVerifiedAudit = false;

    const handler = makeStandardAgentHandler(units, {
      'e2e-tester': async (req) => {
        // Introduce a failing E2E test that triggers post-e2e-tester resolver recovery
        await writeTargetFile(req.cwd, 'tests/e2e.rs', '// BROKEN_E2E\n#[test] fn e2e_ok() { panic!(); }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Added initial e2e test',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1'], scenarios: ['smoke'] }],
          },
        };
      },
      'doc-writer': async (req) => {
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Draft docs (NEEDS_FINAL_AUDIT_FIX)\n');
        return {
          json: {
            status: 'completed',
            summary: 'Added migration docs',
            documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
          },
        };
      },
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        const docs = await readFile(join(req.cwd, 'MIGRATION.md'), 'utf-8').catch(() => '');
        if (!docs) {
          // Pre-safe/verified cross-unit audit passes cleanly
          sawVerifiedAudit = true;
          return {
            json: {
              status: 'completed',
              summary: 'verified audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        // Final cross-unit audit after e2e-tester + doc-writer
        finalAuditCalls += 1;
        if (docs.includes('NEEDS_FINAL_AUDIT_FIX')) {
          return {
            json: {
              status: 'completed',
              summary: 'final audit found doc mismatch',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['MIGRATION.md'], checkedSymbols: [] },
              findings: [
                {
                  id: 'docs:MIGRATION.md:stale-note',
                  severity: 'major',
                  category: 'documentation',
                  filePath: 'MIGRATION.md',
                  message: 'MIGRATION.md contains unresolved draft marker',
                  suggestedFix: 'Replace draft marker with verified documentation',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'final audit ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['MIGRATION.md', 'tests/e2e.rs'], checkedSymbols: [] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('final-e2e-tester')) {
          e2eRepairCalls += 1;
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// FIXED_E2E\n#[test] fn e2e_ok() { assert!(true); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Repaired broken E2E test',
              resolvedFindingIds: ['e2e'],
              unresolvedFindingIds: [],
              modifiedFiles: ['tests/e2e.rs'],
            },
          };
        }
        finalAuditRepairCalls += 1;
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Verified Migration Notes\n');
        return {
          json: {
            status: 'completed',
            summary: 'Fixed final audit doc finding',
            resolvedFindingIds: ['docs:MIGRATION.md:stale-note'],
            unresolvedFindingIds: [],
            modifiedFiles: ['MIGRATION.md'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const e2e = await readFile(join(req.cwd, 'tests/e2e.rs'), 'utf-8').catch(() => '');
        if (e2e.includes('BROKEN_E2E')) {
          return { exitCode: 1, stdout: 'test e2e_ok ... FAILED', stderr: 'e2e panic', durationMs: 1, timedOut: false };
        }
      }
      if (req.command === 'verify-oracle') {
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-finalization-retry',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'final' });
    expect(res.status).toBe('completed');
    expect(res.stage4?.stoppedAtVerified).toBe(false);
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    expect(sawVerifiedAudit).toBe(true);
    expect(e2eRepairCalls).toBe(1);
    expect(finalAuditCalls).toBe(2);
    expect(finalAuditRepairCalls).toBe(1);

    // Final tree must have BOTH passing cold verification AND passing final-cross-unit-audit!
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const finalSp = ledger.getSafePoint('final');
      expect(finalSp?.treeOid).toBe(res.stage4?.finalTree);
      const finalGates = ledger
        .listGateResults({ generation: res.generation })
        .filter((g) => g.treeOid === res.stage4?.finalTree);
      expect(finalGates.some((g) => g.gateName === 'final-test' && g.passed)).toBe(true);
      expect(finalGates.some((g) => g.gateName === 'oracle-verify' && g.passed)).toBe(true);
      expect(finalGates.some((g) => g.gateName === 'final-cross-unit-audit' && g.passed)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('retries auditor schema validation errors and routes status=failed auditor findings into Stage 4 convergence', async () => {
    const root = await makeTempDir('stage4-audit-schema-and-semantic');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-audit-schema-semantic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let stage4AuditAttempts = 0;
    let resolverCalls = 0;
    let sawSchemaRetryFeedback = false;

    const baseHandler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        stage4AuditAttempts += 1;
        if (req.prompt.includes('failed schema validation')) {
          sawSchemaRetryFeedback = true;
        }
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (!content.includes('FIXED_FROM_SEMANTIC_AUDIT')) {
          // Attempt 2 (after schema retry on attempt 1): returns status="failed" with concrete findings!
          return {
            json: {
              status: 'failed',
              summary: 'Audit failed with concrete defect',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [
                {
                  id: 'parity:u1:semantic-status',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  message: 'Missing FIXED_FROM_SEMANTIC_AUDIT behavior',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Cross-unit audit passed',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// FIXED_FROM_SEMANTIC_AUDIT\npub fn run_u1() -> i32 { 7 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 7); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed semantic-status audit finding',
            resolvedFindingIds: ['parity:u1:semantic-status'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const baseSandbox = createMockSandbox(baseHandler);
    let injectedMalformedSchemaOnce = false;
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          !injectedMalformedSchemaOnce
          && req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('Cross-Unit Final Audit Scope')
        ) {
          injectedMalformedSchemaOnce = true;
          stage4AuditAttempts += 1;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              textContent: 'No fenced json block here!',
              usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 5 },
            }),
            stderr: '',
            durationMs: 1,
            timedOut: false,
          };
        }
        return baseSandbox.exec(req);
      },
    };

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-audit-schema-semantic',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(sawSchemaRetryFeedback).toBe(true);
    expect(resolverCalls).toBe(1);
    // Attempt 1 (schema error) -> Attempt 2 (retry returns status=failed + findings) -> resolver fixes -> Attempt 3 (passes)
    expect(stage4AuditAttempts).toBe(3);
  });

  it('rolls back integration to safe/verified when finalization fails and does not inflate priorVerifiedRounds on resume', async () => {
    const root = await makeTempDir('stage4-finalization-rollback');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-finalization-rollback',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 3, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let failE2e = true;
    let resolverAttemptCount = 0;

    const handler = makeStandardAgentHandler(units, {
      'e2e-tester': async (req) => {
        if (failE2e) {
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// UNFIXABLE_E2E\n#[test] fn bad() { panic!(); }\n');
        } else {
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// CLEAN_E2E\n#[test] fn good() { assert!(true); }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'Wrote e2e test',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1'], scenarios: ['smoke'] }],
          },
        };
      },
      'doc-writer': async (req) => {
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Migration Notes\n');
        return {
          json: {
            status: 'completed',
            summary: 'Wrote migration docs',
            documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
          },
        };
      },
      resolver: async (req) => {
        resolverAttemptCount += 1;
        if (resolverAttemptCount === 1) {
          const seedLedger = new RunLedger(join(stateDir, 'run.db'));
          try {
            seedLedger.saveStage4PendingHandoff(0, {
              scopeLabel: 'final-e2e-tester',
              sourceRound: 1,
              baseTreeOid: 'a'.repeat(40),
              blockedFindings: [
                {
                  findingId: 'e2e-blocked',
                  clusterId: 'cluster-1',
                  clusterLabel: 'e2e',
                  requiredPaths: ['crates/u1/src/impl_u1.rs'],
                },
              ],
            });
          } finally {
            seedLedger.close();
          }
        }
        // Make a partial edit that does not fix UNFIXABLE_E2E on attempts 1..3 so resolver runs 3 times before exhausting maxFinalRetries
        await writeTargetFile(
          req.cwd,
          'tests/e2e.rs',
          `// UNFIXABLE_E2E attempt ${req.attempt}\n#[test] fn bad() { panic!(); }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Attempted e2e fix ${req.attempt}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: ['e2e'],
            modifiedFiles: ['tests/e2e.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-test') {
        const e2e = await readFile(join(req.cwd, 'tests/e2e.rs'), 'utf-8').catch(() => '');
        if (e2e.includes('UNFIXABLE_E2E')) {
          return { exitCode: 1, stdout: 'test bad ... FAILED', stderr: `failed: ${e2e.split('\n')[0]}`, durationMs: 1, timedOut: false };
        }
      }
      return undefined;
    });

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-finalization-rollback',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

    // Session 1: verified passes in 1 round (0 resolvers), then e2e-tester fails after 3 resolver attempts
    await expect(makeRuntime().run({ until: 'final' })).rejects.toThrow(
      /Stage 4 post-e2e-tester verification failed/i,
    );
    expect(resolverAttemptCount).toBe(3);

    // Integration tip MUST have been rolled back to the exact certified safe/verified tree!
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-finalization-rollback' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const verifiedSp = ledgerCheck.getSafePoint('verified');
      expect(verifiedSp).toBeDefined();
      const tipCommit = await gitRepo.getTipCommit();
      const tipTree = await gitRepo.getCommitTree(tipCommit);
      expect(tipTree).toBe(verifiedSp!.treeOid);
      const entries = await gitRepo.readTreeEntries(tipTree);
      expect(entries.has('tests/e2e.rs')).toBe(false);
      expect(ledgerCheck.loadStage4PendingHandoff(0, 'final-e2e-tester')).toBeUndefined();
    } finally {
      ledgerCheck.close();
    }

    // Session 2: resume cleanly -> priorVerifiedRounds must be 1 (NOT inflated to 3 by final-e2e-tester resolvers!)
    failE2e = false;
    const resumed = await makeRuntime().resume({ until: 'final' });
    expect(resumed.status).toBe('completed');

    const ledgerAfter = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const roundSpans = ledgerAfter
        .listSpans({ stage: 4 })
        .filter((sp) => sp.kind === 'stage4-round');
      expect(roundSpans.map((sp) => sp.meta?.['round'])).toEqual([1, 2]);
    } finally {
      ledgerAfter.close();
    }
  });

  it('does not inflate Stage 4 parallel wave fanout with historical Stage 3 audit-debt when an operator oracle fails on a single test', async () => {
    const root = await makeTempDir('audit-debt-no-wave-inflation');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-no-debt-wave',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxAuditRounds: 1,
        maxStage4Rounds: 4,
        stage4ParallelWidth: 3,
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let stage4WavePrompts = 0;
    let stage4SerialResolvers = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        // Leave multiple open Stage 3 audit-debt findings across BOTH units
        if (req.unitId === 'u1' || req.unitId === 'u2') {
          const u = req.unitId;
          return {
            json: {
              status: 'completed',
              summary: `contested stage3 debt in ${u}`,
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: [`crates/${u}/src/impl_${u}.rs`], checkedSymbols: [`run_${u}`] },
              findings: [
                { id: `parity:${u}:debt-1`, severity: 'major', category: 'parity', message: `${u} edge 1`, filePath: `crates/${u}/src/impl_${u}.rs` },
                { id: `parity:${u}:debt-2`, severity: 'major', category: 'parity', message: `${u} edge 2`, filePath: `crates/${u}/src/impl_${u}.rs` },
                { id: `parity:${u}:debt-3`, severity: 'major', category: 'parity', message: `${u} edge 3`, filePath: `crates/${u}/src/impl_${u}.rs` },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'stage4 cross-unit audit clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: [] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.unitId) {
          // Stage 3 unit-gate resolver leaves contested debt open
          return {
            json: {
              status: 'completed',
              summary: 'stage3 partial',
              resolvedFindingIds: [],
              unresolvedFindingIds: [`parity:${req.unitId}:debt-1`, `parity:${req.unitId}:debt-2`, `parity:${req.unitId}:debt-3`],
              modifiedFiles: [],
            },
          };
        }
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          stage4WavePrompts += 1;
        } else {
          stage4SerialResolvers += 1;
        }
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/impl_u1.rs',
          '// SINGLE_ORACLE_FIXED\npub fn run_u1() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_u1(), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed single oracle failure',
            resolvedFindingIds: ['sort3'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        if (!u1.includes('SINGLE_ORACLE_FIXED')) {
          return {
            exitCode: 1,
            stdout: '',
            stderr: '  [TCL FAIL] sort3.test (errors=1/1): ! sort3-1.1 wrong order',
            durationMs: 1,
            timedOut: false,
          };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-no-debt-wave',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // 6 open Stage 3 audit-debt items across u1 & u2 must NOT fan out a parallel wave for 1 oracle failure!
    expect(stage4WavePrompts).toBe(0);
    expect(stage4SerialResolvers).toBe(1);
  });

  it('enforces sibling-unit path isolation, rejects non-conflicting same-file overlaps, and scopes worker prompts to cluster findings', async () => {
    // Unit-level checks for path boundaries & finding filtering
    const sampleUnits: CompilationUnitSpec[] = [
      { id: 'capi', name: 'CAPI', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: ['engine'] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];
    const sampleAuditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        { id: 'f-capi-1', severity: 'critical', category: 'abi', filePath: 'crates/capi/src/a.rs', line: 10, message: 'capi 1' },
        { id: 'f-capi-2', severity: 'critical', category: 'abi', filePath: 'crates/capi/src/b.rs', line: 20, message: 'capi 2' },
        { id: 'f-eng-1', severity: 'critical', category: 'wiring', filePath: 'crates/engine/src/x.rs', line: 30, message: 'engine 1' },
        { id: 'f-eng-2', severity: 'critical', category: 'wiring', filePath: 'crates/engine/src/y.rs', line: 40, message: 'engine 2' },
      ],
      evidence: { gateKind: 'semantic-audit' },
    };
    const part = partitionStage4FailureClusters({
      results: [sampleAuditGate],
      maxClusters: 2,
      units: sampleUnits,
    });
    expect(part.clusters).toHaveLength(2);
    const bounds = resolveClusterPathBoundaries(part.clusters, sampleUnits);
    const capiCluster = part.clusters.find((c) => c.targetUnits.includes('capi'))!;
    const engineCluster = part.clusters.find((c) => c.targetUnits.includes('engine'))!;
    expect(bounds.get(capiCluster.clusterIndex)).toEqual({
      ownedPaths: ['crates/capi'],
      siblingOwnedPaths: ['crates/engine'],
    });
    expect(
      filterFindingsForCluster(sampleAuditGate.findings, capiCluster, ['crates/capi']).map((f) => f.id),
    ).toEqual(['f-capi-1', 'f-capi-2']);
    expect(
      filterFindingsForCluster(sampleAuditGate.findings, engineCluster, ['crates/engine']).map((f) => f.id),
    ).toEqual(['f-eng-1', 'f-eng-2']);

    // End-to-end wave check:
    // - Cluster 0 (`u1`): stays inside crates/u1 + edits line 1 of shared file `shared.rs`
    // - Cluster 1 (`u2`): violates sibling boundary by editing `crates/u1/src/trespass.rs` -> rejected!
    // - Cluster 2 (`gamma`): edits line 9 (non-conflicting hunk!) of `shared.rs` -> rejected by same-file overlap guard!
    const root = await makeTempDir('wave-isolation-guards');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');
    await writeFile(
      join(sourceDir, 'shared.txt'),
      'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n',
    );

    const spec = parseMigrationSpec({
      projectName: 'stage4-isolation-guards',
      source: {
        path: sourceDir,
        language: 'c',
        assets: [
          { path: 'shared.txt', kind: 'asset', role: 'deliverable', targetPath: 'shared.txt' },
        ],
      },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 3 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let sawSiblingWarningInU2Prompt = false;
    let sawU1OnlyFindingsInU1Prompt = false;
    let sawLintCommandInWavePrompt = false;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const unitId = req.unitId ?? 'u1';
        const targetFile = `crates/${unitId}/src/impl_${unitId}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `// INITIAL_${unitId.toUpperCase()}\npub fn run_${unitId}() -> i32 { 1 }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Impl ${unitId}`,
            taskId: req.taskId!,
            implementedFiles: [targetFile],
            testFiles: [targetFile],
            dischargedPlaceholders: [],
          },
        };
      },
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [], checkedSymbols: [] },
              findings: [],
            },
          };
        }
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const shared = await readFile(join(req.cwd, 'shared.txt'), 'utf-8').catch(() => '');
        const findings = [];
        if (!u1.includes('U1_CLEAN')) {
          findings.push(
            { id: 'audit:u1:1', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', line: 1, message: 'u1 finding 1' },
            { id: 'audit:u1:2', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', line: 2, message: 'u1 finding 2' },
          );
        }
        if (!u2.includes('U2_CLEAN')) {
          findings.push(
            { id: 'audit:u2:1', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', line: 1, message: 'u2 finding 1' },
          );
        }
        if (!shared.includes('GAMMA_CLEAN')) {
          findings.push(
            { id: 'audit:gamma:1', severity: 'critical', category: 'parity', filePath: 'gamma.spec', line: 1, message: 'gamma finding 1' },
          );
        }
        return {
          json: {
            status: 'completed',
            summary: findings.length === 0 ? 'clean' : 'findings open',
            outputFiles: [],
            passed: findings.length === 0,
            coverage: { checkedFiles: ['shared.txt'], checkedSymbols: [] },
            findings,
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          if (req.prompt.includes('`mock-lint`')) {
            sawLintCommandInWavePrompt = true;
          }
          if (req.prompt.includes('`unit:u1`')) {
            // Cluster 0 (u1) prompt must contain u1 findings and NOT u2's finding
            if (req.prompt.includes('u1 finding 1') && !req.prompt.includes('u2 finding 1')) {
              sawU1OnlyFindingsInU1Prompt = true;
            }
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_CLEAN\npub fn run_u1() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'shared.txt', 'LINE1_BY_U1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\n');
          } else if (req.prompt.includes('`unit:u2`')) {
            if (req.prompt.includes('DO NOT EDIT:** `crates/u1`')) {
              sawSiblingWarningInU2Prompt = true;
            }
            // Deliberately trespass into sibling-owned crates/u1
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_CLEAN\npub fn run_u2() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'crates/u1/src/trespass.rs', '// BAD_TRESPASS\n');
          } else {
            // Gamma edits line 9 of shared.txt (textually non-conflicting with u1's line 1 edit!)
            await writeTargetFile(req.cwd, 'shared.txt', 'line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nGAMMA_CLEAN\n');
          }
          return {
            json: {
              status: 'completed',
              summary: 'wave edit',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }

        // Round 2 serial follow-up: verify neither trespass nor overlapping edit was promoted!
        const trespass = await readFile(join(req.cwd, 'crates/u1/src/trespass.rs'), 'utf-8').catch(() => '');
        const shared = await readFile(join(req.cwd, 'shared.txt'), 'utf-8');
        expect(trespass).toBe('');
        expect(shared).toContain('LINE1_BY_U1');
        expect(shared).not.toContain('GAMMA_CLEAN');

        await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_CLEAN\npub fn run_u2() -> i32 { 1 }\n');
        await writeTargetFile(req.cwd, 'shared.txt', 'LINE1_BY_U1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nGAMMA_CLEAN\n');
        return {
          json: {
            status: 'completed',
            summary: 'fixed remaining serially',
            resolvedFindingIds: ['audit:u2:1', 'audit:gamma:1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/impl_u2.rs', 'shared.txt'],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-isolation-guards',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(sawSiblingWarningInU2Prompt).toBe(true);
    expect(sawU1OnlyFindingsInU1Prompt).toBe(true);
    expect(sawLintCommandInWavePrompt).toBe(true);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const mergeSpan = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(mergeSpan).toBeDefined();
      const outcomes = mergeSpan!.meta?.['outcomes'] as Array<{ label: string; status: string; error?: string }>;
      const byLabel = new Map(outcomes.map((o) => [o.label, o]));
      expect(byLabel.get('u1')?.status).toBe('merged');
      expect(byLabel.get('u2')?.status).toBe('conflicted');
      expect(byLabel.get('u2')?.error).toContain('Out-of-scope sibling path');
      expect(byLabel.get('gamma')?.status).toBe('conflicted');
      expect(byLabel.get('gamma')?.error).toContain('Cross-cluster file overlap');
    } finally {
      ledger.close();
    }
  });

  it('rescues a lint-only wave merge regression via bounded lint-fix instead of discarding the candidate', async () => {
    const root = await makeTempDir('wave-lint-rescue');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-lint-rescue',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let lintRescueCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Wave Lint-Fix Rescue')) {
          lintRescueCalls += 1;
          expect(req.prompt).toContain('clippy::unused_mut');
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/impl_u2.rs',
            '// BETA_FIXED LINT_CLEAN\npub fn run_u2() -> i32 { 20 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed clippy unused_mut warning',
              resolvedFindingIds: ['lint'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u2/src/impl_u2.rs'],
            },
          };
        }
        if (req.prompt.includes('`alpha`')) {
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n');
        } else {
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// BETA_FIXED HAS_LINT_WARNING\npub fn run_u2() -> i32 { 20 }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'wave fix',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'mock-lint') {
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (u2.includes('HAS_LINT_WARNING')) {
          return { exitCode: 1, stdout: '', stderr: 'error: clippy::unused_mut in crates/u2/src/impl_u2.rs', durationMs: 1, timedOut: false };
        }
      }
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const missing: string[] = [];
        if (!u1.includes('ALPHA_FIXED')) {
          missing.push('  [TCL FAIL] alpha1.test: mismatch 1', '  [TCL FAIL] alpha2.test: mismatch 2');
        }
        if (!u2.includes('BETA_FIXED')) {
          missing.push('  [TCL FAIL] beta1.test: mismatch 1', '  [TCL FAIL] beta2.test: mismatch 2');
        }
        if (missing.length > 0) {
          return { exitCode: 1, stdout: '', stderr: missing.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-lint-rescue',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(lintRescueCalls).toBe(1);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const mergeSpan = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(mergeSpan?.meta?.['promotedCount']).toBe(2);
      const outcomes = mergeSpan!.meta?.['outcomes'] as Array<{ label: string; status: string; lintRescued?: boolean }>;
      const betaOutcome = outcomes.find((o) => o.label === 'beta');
      expect(betaOutcome?.status).toBe('merged');
      expect(betaOutcome?.lintRescued).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('defers mandatory cold-cache certification until cross-unit audit also passes, avoiding wasted cold rebuilds on intermediate audit rounds', async () => {
    const root = await makeTempDir('defer-cold-until-audit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-defer-cold',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const oracleWarmFlags: boolean[] = [];
    let resolverRound = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: { status: 'completed', summary: 'stage3 ok', outputFiles: [], passed: true, coverage: { checkedFiles: [], checkedSymbols: [] }, findings: [] },
          };
        }
        const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const openFindings = [];
        if (!content.includes('AUDIT_STEP_1')) {
          openFindings.push({
            id: 'audit:step1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/u1/src/impl_u1.rs',
            message: 'missing step1',
          });
        }
        if (!content.includes('AUDIT_STEP_2')) {
          openFindings.push({
            id: 'audit:step2',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/u1/src/impl_u1.rs',
            message: 'missing step2',
          });
        }
        if (openFindings.length > 0) {
          return {
            json: {
              status: 'completed',
              summary: `audit missing ${openFindings.map((f) => f.id).join(', ')}`,
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] },
              findings: openFindings,
            },
          };
        }
        return {
          json: { status: 'completed', summary: 'audit clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] }, findings: [] },
        };
      },
      resolver: async (req) => {
        resolverRound += 1;
        const tag = resolverRound === 1 ? 'AUDIT_STEP_1' : 'AUDIT_STEP_1 AUDIT_STEP_2';
        await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', `// ${tag}\npub fn run_u1() -> i32 { 1 }\n`);
        return {
          json: { status: 'completed', summary: `applied ${tag}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        oracleWarmFlags.push(Boolean(req.env?.['CARGO_TARGET_DIR']));
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-defer-cold',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Round 1: cold (fail audit) -> Round 2: warm (fail audit — NO wasted cold rebuild!) -> Round 3: warm (pass audit) -> mandatory cold certification!
    expect(oracleWarmFlags).toEqual([false, true, true, false]);

    const s4View = await loadStage4Progress({
      stateDir,
      dbPath: join(stateDir, 'run.db'),
      currentStage: 4,
      runStatus: 'completed',
      safePoints: [{ name: 'verified', kind: 'stage', recordedAt: new Date().toISOString() }],
      maxStage4Rounds: 5,
    });
    expect(s4View?.currentRound).toBe(3);
  });

  it('pipelines in-order wave merges while later straggler workers are still running, and retries transient pure-timeout oracle failures once', async () => {
    // Unit check for isPureTimeoutOracleFailure
    const pureTimeoutGate: GateResult = {
      gateName: 'oracle-verify',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 42_000,
      findings: [{ id: 'o1', severity: 'critical', category: 'oracle', message: 'timeout' }],
      evidence: { gateKind: 'oracle', stderr: '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms' },
    };
    const mixedGate: GateResult = {
      ...pureTimeoutGate,
      evidence: {
        gateKind: 'oracle',
        stderr: [
          '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms',
          '  [TCL FAIL] alter.test (errors=1/2): ! alter-1.1 expected [ok] got [err]',
        ].join('\n'),
      },
    };
    expect(isPureTimeoutOracleFailure(pureTimeoutGate)).toBe(true);
    expect(isPureTimeoutOracleFailure(mixedGate)).toBe(false);

    // Part A: Transient pure-timeout oracle failure recovers via single retry with zero resolver calls
    {
      const root = await makeTempDir('oracle-timeout-retry');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-timeout-retry',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle', timeoutMs: 300_000 },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 3, stage4ParallelWidth: 1 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];

      let oracleAttempts = 0;
      let resolverCalls = 0;
      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          resolverCalls += 1;
          return { json: { status: 'completed', summary: 'unexpected', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        },
      });
      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          oracleAttempts += 1;
          if (oracleAttempts === 1) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: '  [TCL FAIL] sort3.test (errors=1/0): timed out after 40000ms',
              durationMs: 100,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle passed on retry\n', stderr: '', durationMs: 100, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-timeout-retry',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(oracleAttempts).toBe(2);
      expect(resolverCalls).toBe(0);
    }

    // Part B: Pipelined merge starts cluster 0 merge verification while cluster 1 worker is still blocked
    {
      const root = await makeTempDir('pipelined-wave-merge');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-pipelined-merge',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
        agents: { runtime: 'replay', concurrency: 2 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
        { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
      ];

      let releaseStraggler!: () => void;
      const stragglerGate = new Promise<void>((resolve) => {
        releaseStraggler = resolve;
      });
      let cluster0MergeStartedBeforeStragglerFinished = false;
      let stragglerFinished = false;

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          if (req.prompt.includes('`alpha`')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// ALPHA_FIXED\npub fn run_u1() -> i32 { 10 }\n');
            return { json: { status: 'completed', summary: 'fast cluster 0', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }
          // Cluster 1 waits until Cluster 0's merge verification has already started!
          await Promise.race([
            stragglerGate,
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Pipelined merge deadlocked waiting for straggler')), 5_000),
            ),
          ]);
          stragglerFinished = true;
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// BETA_FIXED\npub fn run_u2() -> i32 { 20 }\n');
          return { json: { status: 'completed', summary: 'slow cluster 1', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'mock-build' && req.cwd.includes('stage4-wave-check-')) {
          if (!stragglerFinished) {
            cluster0MergeStartedBeforeStragglerFinished = true;
            releaseStraggler();
          }
        }
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const missing: string[] = [];
          if (!u1.includes('ALPHA_FIXED')) missing.push('  [TCL FAIL] alpha1.test: a1', '  [TCL FAIL] alpha2.test: a2');
          if (!u2.includes('BETA_FIXED')) missing.push('  [TCL FAIL] beta1.test: b1', '  [TCL FAIL] beta2.test: b2');
          if (missing.length > 0) return { exitCode: 1, stdout: '', stderr: missing.join('\n'), durationMs: 1, timedOut: false };
          return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-pipelined-merge',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [
          { path: 'src/alpha.c', symbolName: 'alpha' },
          { path: 'src/beta.c', symbolName: 'beta' },
        ]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(cluster0MergeStartedBeforeStragglerFinished).toBe(true);
    }
  });

  it('grounds parallel wave worker prompts with Upstream Source Context and scopes previous-round diff-audit findings per cluster', async () => {
    const root = await makeTempDir('wave-source-grounding-and-diff-audit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-wave-grounding',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxStage4Rounds: 4,
        stage4ParallelWidth: 2,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'alpha', name: 'Alpha', targetPath: 'crates/alpha', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'beta', name: 'Beta', targetPath: 'crates/beta', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    const alphaWorkerPrompts: string[] = [];
    const betaWorkerPrompts: string[] = [];
    const diffAuditPrompts: string[] = [];

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (req.prompt.includes('Diff-Scoped Stage 4 Audit Scope')) {
          diffAuditPrompts.push(req.prompt);
          return {
            json: {
              status: 'completed',
              summary: 'Wave diff audit found per-unit defects',
              passed: false,
              coverage: { checkedFiles: ['crates/alpha/src/impl_alpha.rs'], checkedSymbols: ['run_alpha'] },
              findings: [
                {
                  id: 'diff-alpha',
                  severity: 'major',
                  category: 'parity',
                  filePath: './crates/alpha/src/impl_alpha.rs:12:4',
                  message: 'Alpha silent fallback introduced',
                },
                {
                  id: 'diff-beta',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates\\beta\\src\\impl_beta.rs:7',
                  message: 'Beta silent fallback introduced',
                },
                {
                  id: 'diff-repair-routed',
                  severity: 'critical',
                  category: 'wiring',
                  filePath: 'crates/alpha/src/impl_alpha.rs:2',
                  repairPaths: ['crates/beta/src/impl_beta.rs'],
                  message: 'Alpha evidence repaired in beta',
                },
                {
                  id: 'diff-unowned',
                  severity: 'major',
                  category: 'wiring',
                  filePath: './Cargo.toml:3',
                  message: 'Unowned workspace manifest finding',
                },
                {
                  id: 'diff-no-path',
                  severity: 'major',
                  category: 'parity',
                  message: 'Filepath-less cross-cutting finding',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Audit clean',
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('Primary target unit(s): `alpha`')) {
          alphaWorkerPrompts.push(req.prompt);
          const roundNum = alphaWorkerPrompts.length;
          const lines = Array.from({ length: 18 }, (_, i) => `pub fn a_${roundNum}_${i}() -> i32 { ${i} }`).join('\n');
          const marker = roundNum >= 2 ? 'ALPHA_DONE' : 'ALPHA_PARTIAL';
          await writeTargetFile(
            req.cwd,
            'crates/alpha/src/impl_alpha.rs',
            `// ${marker}\n${lines}\npub fn run_alpha() -> i32 { ${roundNum} }\n`,
          );
          return {
            json: {
              status: 'completed',
              summary: `Alpha wave ${roundNum}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/alpha/src/impl_alpha.rs'],
            },
          };
        }
        betaWorkerPrompts.push(req.prompt);
        const roundNum = betaWorkerPrompts.length;
        const lines = Array.from({ length: 18 }, (_, i) => `pub fn b_${roundNum}_${i}() -> i32 { ${i} }`).join('\n');
        const marker = roundNum >= 2 ? 'BETA_DONE' : 'BETA_PARTIAL';
        await writeTargetFile(
          req.cwd,
          'crates/beta/src/impl_beta.rs',
          `// ${marker}\n${lines}\npub fn run_beta() -> i32 { ${roundNum} }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Beta wave ${roundNum}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/beta/src/impl_beta.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const a = await readFile(join(req.cwd, 'crates/alpha/src/impl_alpha.rs'), 'utf-8').catch(() => '');
        const b = await readFile(join(req.cwd, 'crates/beta/src/impl_beta.rs'), 'utf-8').catch(() => '');
        if (a.includes('ALPHA_DONE') && b.includes('BETA_DONE')) {
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        const tag = a.includes('ALPHA_PARTIAL') ? 'r2' : 'r1';
        return {
          exitCode: 1,
          stdout: '',
          stderr: [
            `  [FAIL] crates/alpha/src/impl_alpha.rs:1: alpha_1 (${tag})`,
            `  [FAIL] crates/alpha/src/impl_alpha.rs:2: alpha_2 (${tag})`,
            `  [FAIL] crates/beta/src/impl_beta.rs:1: beta_1 (${tag})`,
            `  [FAIL] crates/beta/src/impl_beta.rs:2: beta_2 (${tag})`,
          ].join('\n'),
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-wave-grounding',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(diffAuditPrompts.length).toBeGreaterThanOrEqual(1);
    expect(diffAuditPrompts[0]).toContain('triggered by: cross-unit-seam-edit');
    expect(alphaWorkerPrompts).toHaveLength(2);
    expect(betaWorkerPrompts).toHaveLength(2);

    // Each wave worker prompt is source-grounded with its own mapped upstream source file
    expect(alphaWorkerPrompts[0]).toContain('Upstream Source Context');
    expect(alphaWorkerPrompts[0]).toContain('`src/alpha.c`');
    expect(alphaWorkerPrompts[0]).not.toContain('`src/beta.c`');
    expect(betaWorkerPrompts[0]).toContain('Upstream Source Context');
    expect(betaWorkerPrompts[0]).toContain('`src/beta.c`');
    expect(betaWorkerPrompts[0]).not.toContain('`src/alpha.c`');

    // Round 2 wave workers receive ONLY their cluster's diff-audit finding (not sibling-owned findings!),
    // with :line(:col) & backslash normalization, and unowned / filePath-less findings go ONLY to worker 0!
    expect(alphaWorkerPrompts[1]).toContain('Diff-Scoped Audit Findings from Previous Round');
    expect(alphaWorkerPrompts[1]).toContain('Alpha silent fallback introduced');
    expect(alphaWorkerPrompts[1]).not.toContain('Beta silent fallback introduced');
    expect(alphaWorkerPrompts[1]).not.toContain('Alpha evidence repaired in beta');
    expect(betaWorkerPrompts[1]).toContain('Diff-Scoped Audit Findings from Previous Round');
    expect(betaWorkerPrompts[1]).toContain('Beta silent fallback introduced');
    expect(betaWorkerPrompts[1]).toContain('Alpha evidence repaired in beta');
    expect(betaWorkerPrompts[1]).toContain('[repair: crates/beta/src/impl_beta.rs]');
    expect(betaWorkerPrompts[1]).not.toContain('Alpha silent fallback introduced');

    const round2Worker0 = alphaWorkerPrompts[1]!.includes('You are worker 1/2')
      ? alphaWorkerPrompts[1]!
      : betaWorkerPrompts[1]!;
    const round2Worker1 = alphaWorkerPrompts[1]!.includes('You are worker 2/2')
      ? alphaWorkerPrompts[1]!
      : betaWorkerPrompts[1]!;
    expect(round2Worker0).toContain('You are worker 1/2');
    expect(round2Worker1).toContain('You are worker 2/2');
    expect(round2Worker0).toContain('Unowned workspace manifest finding');
    expect(round2Worker0).toContain('Filepath-less cross-cutting finding');
    expect(round2Worker1).not.toContain('Unowned workspace manifest finding');
    expect(round2Worker1).not.toContain('Filepath-less cross-cutting finding');
  });

  it('delivers shared Layer 2 charter/patterns/architecture and full per-cluster findings (>25 total) without global truncation to Stage 4 wave workers and workspace-seam auditor', async () => {
    const root = await makeTempDir('stage4-layer2-and-full-findings');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-layer2-findings',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: ['u1'], isPublicBoundary: true },
    ];

    const waveWorkerLayer2s: string[] = [];
    const waveFindingCounts = new Map<string, number>();
    let workspaceSeamSawLayer2 = false;
    let workspaceSeamSawDischargedSourceOb = false;
    let u1SawLastSuggestedFix = false;
    let u2SawLastSuggestedFix = false;

    const handler = makeStandardAgentHandler(units, {
      architect: async () => ({
        json: {
          status: 'completed',
          summary: 'Arch with charter & patterns',
          outputFiles: [],
          units,
          charter: '## Charter Contract\nUse CHARTER_INVARIANT_MARKER across all units.',
          patterns: '## Patterns Guide\nAlways apply PATTERNS_INVARIANT_MARKER.',
          boundaryContracts: [{ unitId: 'u2', contract: 'BOUNDARY_CONTRACT_MARKER', sharedTypes: ['SharedVal'] }],
          ownershipSketch: {},
        },
      }),
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] },
              findings: [],
            },
          };
        }
        if (req.prompt.includes('workspace-seam')) {
          if (
            req.prompt.includes('CHARTER_INVARIANT_MARKER')
            && req.prompt.includes('PATTERNS_INVARIANT_MARKER')
            && req.prompt.includes('BOUNDARY_CONTRACT_MARKER')
          ) {
            workspaceSeamSawLayer2 = true;
          }
          if (req.prompt.includes('source-file, discharged')) {
            workspaceSeamSawDischargedSourceOb = true;
          }
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (!u1.includes('U1_ALL_16_FIXED')) {
            // Emit 260 critical findings on u1 (>250) + 16 major findings on u2 to verify
            // skewed high-volume waves never starve lower-severity sibling clusters and cap each worker at 30.
            return {
              json: {
                status: 'completed',
                summary: '260 u1 findings',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
                findings: Array.from({ length: 260 }, (_, i) => ({
                  id: `parity:u1:bug-${String(i + 1).padStart(3, '0')}`,
                  severity: 'critical' as const,
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  line: i + 1,
                  message: `u1 defect #${i + 1}`,
                  suggestedFix: `U1_FIX_HINT_${i + 1}`,
                })),
              },
            };
          }
          return {
            json: { status: 'completed', summary: 'ws clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] }, findings: [] },
          };
        }
        // public-boundary:u2 shard emits 16 major findings -> 276 total findings (>250!)
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        if (!u2.includes('U2_ALL_16_FIXED')) {
          return {
            json: {
              status: 'completed',
              summary: '16 u2 findings',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u2/src/impl_u2.rs'], checkedSymbols: ['run_u2'] },
              findings: Array.from({ length: 16 }, (_, i) => ({
                id: `parity:u2:bug-${String(i + 1).padStart(2, '0')}`,
                severity: 'major' as const,
                category: 'parity',
                filePath: 'crates/u2/src/impl_u2.rs',
                line: i + 1,
                message: `u2 defect #${i + 1}`,
                suggestedFix: `U2_FIX_HINT_${i + 1}`,
              })),
            },
          };
        }
        return {
          json: { status: 'completed', summary: 'u2 clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u2/src/impl_u2.rs'], checkedSymbols: ['run_u2'] }, findings: [] },
        };
      },
      resolver: async (req) => {
        const layers = req.prompt.split('\n\n---\n\n');
        // Layer 1 + Layer 2 + Layer 3 => 3 layers!
        expect(layers).toHaveLength(3);
        const layer2 = layers[1]!;
        expect(layer2).toContain('CHARTER_INVARIANT_MARKER');
        expect(layer2).toContain('PATTERNS_INVARIANT_MARKER');
        expect(layer2).toContain('BOUNDARY_CONTRACT_MARKER');
        expect(layer2).toContain('`u1` (Alpha) at `crates/u1`');
        expect(layer2).toContain('`u2` (Beta) at `crates/u2`');
        expect(layer2).not.toContain('src/alpha.c');
        waveWorkerLayer2s.push(layer2);

        const findingsSection = req.prompt.split('### Findings\n')[1]?.split('\n\n### ')[0] ?? '';
        const structuredCount = findingsSection.split('\n').filter((l) => l.startsWith('- [')).length;

        if (req.prompt.includes('`unit:u1`')) {
          waveFindingCounts.set('u1', structuredCount);
          if (req.prompt.includes('U1_FIX_HINT_')) u1SawLastSuggestedFix = true;
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_ALL_16_FIXED\npub fn run_u1() -> i32 { 1 }\n');
        } else {
          waveFindingCounts.set('u2', structuredCount);
          if (req.prompt.includes('U2_FIX_HINT_16')) u2SawLastSuggestedFix = true;
          expect(req.prompt).not.toContain('u1 defect #');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_ALL_16_FIXED\npub fn run_u2() -> i32 { 2 }\n');
        }
        return {
          json: {
            status: 'completed',
            summary: 'fixed all 16 cluster findings',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-layer2-full-findings',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(workspaceSeamSawLayer2).toBe(true);
    expect(workspaceSeamSawDischargedSourceOb).toBe(false);
    // Both concurrent wave workers received byte-identical Layer 2 for KV-cache sharing
    expect(waveWorkerLayer2s).toHaveLength(2);
    expect(waveWorkerLayer2s[0]).toBe(waveWorkerLayer2s[1]);
    // u1 (260 critical findings) is bounded cleanly at 30 per cluster while u2 (16 major findings)
    // is NEVER starved by u1's 260 critical findings and receives all 16 with suggestedFix!
    expect(waveFindingCounts.get('u1')).toBe(30);
    expect(waveFindingCounts.get('u2')).toBe(16);
    expect(u1SawLastSuggestedFix).toBe(true);
    expect(u2SawLastSuggestedFix).toBe(true);

    // Edge case: filterFindingsForCluster never leaks sibling-owned findings on empty match
    const siblingOnlyFindings = [
      { id: 'sib-1', severity: 'critical' as const, category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'u1 only 1' },
      { id: 'sib-2', severity: 'critical' as const, category: 'parity', filePath: 'crates/u1/src/b.rs', message: 'u1 only 2' },
    ];
    const u2Cluster = {
      clusterIndex: 1,
      clusterId: 'cluster-2',
      label: 'u2',
      families: ['unit:u2'],
      targetUnits: ['u2'],
      items: [{ gateName: 'audit', subject: 'crates/u2/src/missing.rs', family: 'unit:u2', targetUnit: 'u2', reason: 'unmatched', rawLine: 'unmatched' }],
      summary: 'u2',
    };
    expect(
      filterFindingsForCluster(siblingOnlyFindings, u2Cluster, ['crates/u2'], ['crates/u1']),
    ).toEqual([]);
    // Unscoped coarse finding (no filePath) is still preserved in fallback while sibling-owned findings are excluded
    const mixedFallback = [
      ...siblingOnlyFindings,
      { id: 'coarse-oracle', severity: 'critical' as const, category: 'oracle', message: 'oracle failed' },
    ];
    expect(
      filterFindingsForCluster(mixedFallback, u2Cluster, ['crates/u2'], ['crates/u1']).map((f) => f.id),
    ).toEqual(['coarse-oracle']);
  });

  it('validates worker ownership-blocked findings and routes clusters by repair footprint without over-merging static dependencies', () => {
    // 1. Path normalization rejects traversal, absolute, drive-letter, and empty paths
    expect(normalizeRepoRelativePath('./crates/engine/src/catalog.rs')).toBe('crates/engine/src/catalog.rs');
    expect(normalizeRepoRelativePath('crates\\engine\\src\\catalog.rs')).toBe('crates/engine/src/catalog.rs');
    expect(normalizeRepoRelativePath('/etc/passwd')).toBeUndefined();
    expect(normalizeRepoRelativePath('../outside/file.rs')).toBeUndefined();
    expect(normalizeRepoRelativePath('crates/engine/../../escape.rs')).toBeUndefined();
    expect(normalizeRepoRelativePath('C:\\windows\\system32')).toBeUndefined();
    expect(normalizeRepoRelativePath('.')).toBeUndefined();

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/pragma.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['compiler'] },
      { id: 'capi', name: 'C-API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: ['engine'] },
    ];

    // 2. Findings with evidence in `compiler` but repairPaths in `engine` route to `engine`,
    //    and `capi` stays independent despite depending on `engine` in `dependsOn`.
    const auditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        {
          id: 'unwired:pragma:busy',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'busy_timeout reaches CompileHost default in ConnectionRuntime',
        },
        {
          id: 'unwired:pragma:threads',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 526,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'threads setter reaches CompileHost default in ConnectionRuntime',
        },
        {
          id: 'compiler:expr:bug',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 40,
          message: 'compiler-only expression folding bug',
        },
        {
          id: 'cross:host:signature',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/host.rs',
          line: 12,
          repairPaths: ['crates/compiler/src/host.rs', 'crates/engine/src/runtime/catalog.rs'],
          message: 'host hook signature mismatch across compiler and engine',
        },
        {
          id: 'capi:export:1',
          severity: 'critical',
          category: 'missing-export',
          filePath: 'crates/capi/src/lib.rs',
          line: 10,
          message: 'missing sqlite3_expanded_sql export',
        },
        {
          id: 'capi:export:2',
          severity: 'critical',
          category: 'missing-export',
          filePath: 'crates/capi/src/lib.rs',
          line: 20,
          message: 'missing sqlite3_column_value export',
        },
      ],
    };

    const partition = partitionStage4FailureClusters({
      results: [auditGate],
      maxClusters: 3,
      units,
    });
    expect(partition.clusters).toHaveLength(2);
    const capiCluster = partition.clusters.find((c) => c.targetUnits.includes('capi'));
    const compilerEngineCluster = partition.clusters.find((c) => c.targetUnits.includes('engine'));
    expect(capiCluster?.targetUnits).toEqual(['capi']);
    expect(compilerEngineCluster?.targetUnits).toEqual(['compiler', 'engine']);

    // Evidence in `compiler` with repairPaths exclusively in `engine` is excluded from a pure `compiler` cluster
    const pureRouteGate: GateResult = {
      ...auditGate,
      findings: [
        {
          id: 'unwired:pragma:busy',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'busy_timeout missing on ConnectionRuntime',
        },
        {
          id: 'unwired:pragma:threads',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 526,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'threads setter missing on ConnectionRuntime',
        },
        {
          id: 'compiler:expr:1',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 10,
          message: 'expr bug 1',
        },
        {
          id: 'compiler:expr:2',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 20,
          message: 'expr bug 2',
        },
      ],
    };
    const purePartition = partitionStage4FailureClusters({
      results: [pureRouteGate],
      maxClusters: 2,
      units,
    });
    expect(purePartition.clusters).toHaveLength(2);
    const pureCompiler = purePartition.clusters.find((c) => c.targetUnits.includes('compiler'))!;
    const pureEngine = purePartition.clusters.find((c) => c.targetUnits.includes('engine'))!;
    const pureBoundaries = resolveClusterPathBoundaries(purePartition.clusters, units);
    const purePack = buildDiagnosticPack([pureRouteGate]);
    const compilerFiltered = filterFindingsForCluster(
      purePack.findings,
      pureCompiler,
      pureBoundaries.get(pureCompiler.clusterIndex)!.ownedPaths,
    );
    const engineFiltered = filterFindingsForCluster(
      purePack.findings,
      pureEngine,
      pureBoundaries.get(pureEngine.clusterIndex)!.ownedPaths,
    );
    expect(compilerFiltered.map((f) => f.message).sort()).toEqual(['expr bug 1', 'expr bug 2']);
    expect(engineFiltered.map((f) => f.message).sort()).toEqual([
      'busy_timeout missing on ConnectionRuntime',
      'threads setter missing on ConnectionRuntime',
    ]);

    // 3. When all multi-unit findings share one overlapping workspace-root repair file, fall back cleanly to serial
    const sharedRootGate: GateResult = {
      ...auditGate,
      findings: [
        {
          id: 'f1',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/a.rs',
          repairPaths: ['crates/compiler/src/a.rs', 'Cargo.toml'],
          message: 'compiler workspace manifest issue 1',
        },
        {
          id: 'f2',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/b.rs',
          repairPaths: ['crates/compiler/src/b.rs', 'Cargo.toml'],
          message: 'compiler workspace manifest issue 2',
        },
        {
          id: 'f3',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/capi/src/a.rs',
          repairPaths: ['crates/capi/src/a.rs', 'Cargo.toml'],
          message: 'capi workspace manifest issue 1',
        },
        {
          id: 'f4',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/capi/src/b.rs',
          repairPaths: ['crates/capi/src/b.rs', 'Cargo.toml'],
          message: 'capi workspace manifest issue 2',
        },
      ],
    };
    const overlapPartition = partitionStage4FailureClusters({
      results: [sharedRootGate],
      maxClusters: 2,
      units,
    });
    expect(overlapPartition.clusters).toEqual([]);
    expect(overlapPartition.fallbackReason).toBe('overlapping-repair-footprints');

    // 4. validateOwnershipBlockedFindings enforces assignment membership, repo-relative paths, and external ownership
    const exprFindingId = compilerFiltered[0]!.id;
    const validation = validateOwnershipBlockedFindings({
      output: {
        blockedFindings: [
          {
            findingId: exprFindingId,
            reason: 'ownership',
            requiredPaths: ['./crates/engine/src/runtime/catalog.rs', '../escape.rs'],
            note: 'needs live host override',
          },
          {
            findingId: 'unassigned-fabricated-id',
            reason: 'ownership',
            requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'ownership',
            requiredPaths: ['crates/compiler/src/expr.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'ownership',
            requiredPaths: ['/abs/path.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'external-dependency',
            requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
          },
        ],
      },
      cluster: pureCompiler,
      clusterFindings: compilerFiltered,
      boundaries: pureBoundaries.get(pureCompiler.clusterIndex)!,
    });
    expect(validation.accepted).toHaveLength(1);
    expect(validation.accepted[0]).toMatchObject({
      findingId: exprFindingId,
      gateName: 'verified-cross-unit-audit',
      clusterLabel: 'compiler',
      requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
      note: 'needs live host override',
    });
    expect(validation.rejectedReasons).toHaveLength(3);

    // 5. reconcileStage4PendingHandoff clears only empirically verified fixes and defers unevaluated gates
    const handoff = {
      scopeLabel: 'verified',
      generation: 0,
      sourceRound: 51,
      baseTreeOid: 'b'.repeat(40),
      blockedFindings: [
        {
          findingId: purePack.findings[0]!.id,
          rawFindingId: 'unwired:pragma:busy',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:506',
          clusterId: 'cluster-2',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
        },
        {
          findingId: purePack.findings[1]!.id,
          rawFindingId: 'unwired:pragma:threads',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:526',
          clusterId: 'cluster-2',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    // When audit gate did not run (e.g., oracle failed earlier), both findings remain deferred (NOT cleared)
    const deferredRecon = reconcileStage4PendingHandoff(
      handoff,
      [
        {
          gateName: 'oracle-verify',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [{ id: 'oracle:1', severity: 'critical', category: 'oracle', message: 'mismatch' }],
        },
      ],
      units,
    );
    expect(deferredRecon.activeInCurrentRound).toHaveLength(0);
    expect(deferredRecon.deferredUntilGateRuns).toHaveLength(2);
    expect(deferredRecon.cleared).toHaveLength(0);

    // When audit gate ran and only 1 finding remains, the fixed finding is empirically cleared
    const partialRecon = reconcileStage4PendingHandoff(
      handoff,
      [
        {
          ...pureRouteGate,
          findings: [pureRouteGate.findings[0]!],
        },
      ],
      units,
    );
    expect(partialRecon.activeInCurrentRound.map((b) => b.rawFindingId)).toEqual(['unwired:pragma:busy']);
    expect(partialRecon.cleared.map((b) => b.rawFindingId)).toEqual(['unwired:pragma:threads']);
  });

  it('schedules a guaranteed serial follow-up on the merged tree when one wave worker succeeds and another reports ownership-blocked findings (including partial edits)', async () => {
    const root = await makeTempDir('wave-ownership-handoff');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_pragma(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_host(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-ownership-handoff',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 6, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    let serialCalls = 0;
    let serialSawEngineSiblingEdit = false;
    let serialSawCompilerPartialEdit = false;
    let serialPromptHadHandoffSection = false;
    let waveCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: [] },
              findings: [],
            },
          };
        }
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        const findings = [];
        // Two compiler-located findings: one local compiler fix (partial edit), one requiring engine host override
        if (!comp.includes('COMPILER_LOCAL_FIXED')) {
          findings.push({
            id: 'parity:crates/compiler/src/impl_compiler.rs:local',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 1,
            message: 'compiler local bug',
          });
        }
        if (!eng.includes('ENGINE_PRAGMA_HOST_FIXED')) {
          findings.push({
            id: 'unwired:crates/compiler/src/impl_compiler.rs:pragma_host',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 2,
            message: 'PRAGMA hook falls through to default in engine live host',
          });
        }
        // Two engine findings so parallel clustering has 2 families and >= 4 items on round 1
        if (!eng.includes('ENGINE_SIBLING_FIXED')) {
          findings.push(
            {
              id: 'parity:crates/engine/src/impl_engine.rs:e1',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/engine/src/impl_engine.rs',
              line: 1,
              message: 'engine sibling bug 1',
            },
            {
              id: 'parity:crates/engine/src/impl_engine.rs:e2',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/engine/src/impl_engine.rs',
              line: 2,
              message: 'engine sibling bug 2',
            },
          );
        }
        return {
          json: {
            status: 'completed',
            summary: findings.length > 0 ? `${findings.length} open findings` : 'audit clean',
            outputFiles: [],
            passed: findings.length === 0,
            coverage: {
              checkedFiles: ['crates/compiler/src/impl_compiler.rs', 'crates/engine/src/impl_engine.rs'],
              checkedSymbols: ['run_compiler', 'run_engine'],
            },
            findings,
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          waveCalls += 1;
          if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
            // Compiler worker applies its local partial edit AND reports the cross-crate PRAGMA finding as ownership-blocked
            await writeTargetFile(
              req.cwd,
              'crates/compiler/src/impl_compiler.rs',
              '// COMPILER_LOCAL_FIXED\npub fn run_compiler() -> i32 { 1 }\n',
            );
            const match = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*\s+\(unwired-integration\)/.exec(req.prompt);
            expect(match?.[1]).toBeDefined();
            return {
              json: {
                status: 'completed',
                summary: 'Fixed local compiler bug; PRAGMA hook requires sibling-owned crates/engine/src/impl_engine.rs',
                resolvedFindingIds: [],
                unresolvedFindingIds: [match![1]!],
                blockedFindings: [
                  {
                    findingId: match![1]!,
                    reason: 'ownership',
                    requiredPaths: ['crates/engine/src/impl_engine.rs'],
                    note: 'Live CompileHost implementation lives in sibling-owned engine crate',
                  },
                ],
                modifiedFiles: ['crates/compiler/src/impl_compiler.rs'],
              },
            };
          }
          // Engine worker fixes its own sibling findings cleanly
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// ENGINE_SIBLING_FIXED\npub fn run_engine() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed engine sibling bugs',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        // Serial full-workspace follow-up on the merged tree!
        serialCalls += 1;
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        serialSawCompilerPartialEdit = comp.includes('COMPILER_LOCAL_FIXED');
        serialSawEngineSiblingEdit = eng.includes('ENGINE_SIBLING_FIXED');
        serialPromptHadHandoffSection =
          req.prompt.includes('Ownership-Blocked Findings From Prior Parallel Wave')
          && req.prompt.includes('crates/engine/src/impl_engine.rs');

        if (serialCalls === 1) {
          // First serial attempt claims resolved without actually fixing the engine hook -> verification must KEEP handoff!
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// ENGINE_SIBLING_FIXED INCOMPLETE_ATTEMPT\npub fn run_engine() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Claimed resolved prematurely',
              resolvedFindingIds: ['unwired:crates/compiler/src/impl_compiler.rs:pragma_host'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED ENGINE_PRAGMA_HOST_FIXED\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Implemented live CompileHost PRAGMA hook in engine',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ownership-handoff',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(waveCalls).toBe(2); // Round 1 ran 2 parallel wave workers
    expect(serialCalls).toBe(2); // Round 2 + Round 3 ran serially until verification cleared the finding
    expect(serialSawCompilerPartialEdit).toBe(true);
    expect(serialSawEngineSiblingEdit).toBe(true);
    expect(serialPromptHadHandoffSection).toBe(true);

    // Handoff must be cleared from run.db once verification passes
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.loadStage4PendingHandoff(0, 'verified')).toBeUndefined();
      const waveMerge = ledger.listSpans({ stage: 4 }).find((s) => s.kind === 'stage4-wave-merge');
      expect(waveMerge?.meta?.['promotedCount']).toBe(2);
      expect(waveMerge?.meta?.['ownershipBlockedCount']).toBe(1);
    } finally {
      ledger.close();
    }
  });

  it('preserves pending ownership-blocked handoff across resume and runs serial follow-up instead of another parallel wave', async () => {
    const root = await makeTempDir('wave-handoff-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_pragma(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_host(int x) { return x; }\n');

    const makeSpec = (maxStage4Rounds: number) =>
      parseMigrationSpec({
        projectName: 'stage4-handoff-resume',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds, stage4ParallelWidth: 2 },
        agents: { runtime: 'replay', concurrency: 2 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    const auditorHandler = async (req: { cwd: string; prompt: string }) => {
      if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
        return {
          json: {
            status: 'completed',
            summary: 'stage3 ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: [] },
            findings: [],
          },
        };
      }
      const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
      const findings = [];
      if (!eng.includes('ENGINE_PRAGMA_HOST_FIXED')) {
        findings.push(
          {
            id: 'unwired:pragma:1',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 10,
            message: 'PRAGMA 1 missing on engine live host',
          },
          {
            id: 'unwired:pragma:2',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 20,
            message: 'PRAGMA 2 missing on engine live host',
          },
        );
      }
      if (!eng.includes('ENGINE_SIBLING_FIXED')) {
        findings.push(
          {
            id: 'parity:engine:1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 10,
            message: 'engine bug 1',
          },
          {
            id: 'parity:engine:2',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 20,
            message: 'engine bug 2',
          },
        );
      }
      if (!eng.includes('ENGINE_FOLLOWUP_2')) {
        // Present from Sweep 1 (in F_0) so Session 2 still has >= 2 families & >= 4 items
        findings.push(
          {
            id: 'parity:engine:3',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 30,
            message: 'engine remaining bug 3',
          },
          {
            id: 'parity:engine:4',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 40,
            message: 'engine remaining bug 4',
          },
        );
      }
      return {
        json: {
          status: 'completed',
          summary: findings.length > 0 ? `${findings.length} findings` : 'audit clean',
          outputFiles: [],
          passed: findings.length === 0,
          coverage: {
            checkedFiles: ['crates/compiler/src/impl_compiler.rs', 'crates/engine/src/impl_engine.rs'],
            checkedSymbols: ['run_compiler', 'run_engine'],
          },
          findings,
        },
      };
    };

    // Session 1: maxStage4Rounds = 2 => Round 1 runs parallel wave (engine merges, compiler reports ownership-blocked),
    // Round 2 re-verifies and stops at attempt budget BEFORE invoking serial resolver — handoff must remain in run.db!
    const session1Handler = makeStandardAgentHandler(units, {
      auditor: auditorHandler,
      resolver: async (req) => {
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
          const ids = [...req.prompt.matchAll(/\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*\s+\(unwired-integration\)/g)].map(
            (m) => m[1]!,
          );
          expect(ids.length).toBeGreaterThanOrEqual(2);
          return {
            json: {
              status: 'failed',
              summary: 'Requires changes to sibling-owned crates/engine/src/impl_engine.rs',
              resolvedFindingIds: [],
              unresolvedFindingIds: ids,
              blockedFindings: ids.map((id) => ({
                findingId: id,
                reason: 'ownership',
                requiredPaths: ['crates/engine/src/impl_engine.rs'],
              })),
              modifiedFiles: [],
            },
          };
        }
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed first two engine bugs',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const runtime1 = new AamfRuntime(makeSpec(2), {
      ...fakeWs.runtimeOptions,
      runId: 'run-handoff-resume',
      sandbox: createMockSandbox(session1Handler, async (req) =>
        req.command === 'verify-oracle'
          ? { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false }
          : undefined,
      ),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    await expect(runtime1.run({ until: 'verified' })).rejects.toThrow(
      /Stage 4 cross-unit audit failed/,
    );

    // Confirm pending handoff survived Session 1 durably in run.db
    const ledgerMid = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const saved = ledgerMid.loadStage4PendingHandoff(0, 'verified');
      expect(saved).toBeDefined();
      expect(saved!.blockedFindings).toHaveLength(2);
      expect(saved!.blockedFindings[0]?.requiredPaths).toEqual(['crates/engine/src/impl_engine.rs']);
    } finally {
      ledgerMid.close();
    }

    // Session 2: resume() must restore pending handoff and run full-workspace serial resolver on the merged tree
    // (NOT another parallel wave, even though 2 families / 4 items are still failing!)
    let session2WaveCalls = 0;
    let session2SerialCalls = 0;
    let session2SerialSawMergedEdit = false;

    const session2Handler = makeStandardAgentHandler(units, {
      auditor: auditorHandler,
      resolver: async (req) => {
        if (req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          session2WaveCalls += 1;
          return { json: { status: 'failed', summary: 'unexpected wave', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        }
        session2SerialCalls += 1;
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        session2SerialSawMergedEdit = eng.includes('ENGINE_SIBLING_FIXED');
        expect(req.prompt).toContain('Ownership-Blocked Findings From Prior Parallel Wave');
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          '// ENGINE_SIBLING_FIXED ENGINE_PRAGMA_HOST_FIXED ENGINE_FOLLOWUP_2\npub fn run_engine() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolved cross-boundary PRAGMA hooks and remaining engine findings serially',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      },
    });

    const runtime2 = new AamfRuntime(makeSpec(4), {
      ...fakeWs.runtimeOptions,
      runId: 'run-handoff-resume',
      sandbox: createMockSandbox(session2Handler, async (req) =>
        req.command === 'verify-oracle'
          ? { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false }
          : undefined,
      ),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_pragma' },
        { path: 'src/engine.c', symbolName: 'engine_host' },
      ]),
    });

    const res2 = await runtime2.resume({ until: 'verified' });
    expect(res2.status).toBe('completed');
    expect(session2WaveCalls).toBe(0);
    expect(session2SerialCalls).toBe(1);
    expect(session2SerialSawMergedEdit).toBe(true);

    const ledgerEnd = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledgerEnd.loadStage4PendingHandoff(0, 'verified')).toBeUndefined();
    } finally {
      ledgerEnd.close();
    }
  });

  it('does not serialize the next wave when workers leave ordinary unresolvedFindingIds without ownership blockedFindings', async () => {
    const root = await makeTempDir('wave-ordinary-unresolved');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-ordinary-unresolved',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let waveWorkerCalls = 0;
    let serialResolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialResolverCalls += 1;
          return { json: { status: 'failed', summary: 'unexpected serial', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        }
        waveWorkerCalls += 1;
        if (req.prompt.includes('`alpha`')) {
          const cur = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const next = cur.includes('ALPHA_PART1') ? '// ALPHA_PART1 ALPHA_PART2\npub fn run_u1() -> i32 { 1 }\n' : '// ALPHA_PART1\npub fn run_u1() -> i32 { 1 }\n';
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', next);
          return {
            json: {
              status: 'completed',
              summary: cur.includes('ALPHA_PART1') ? 'Finished alpha' : 'Fixed first half of alpha; remaining work is local',
              resolvedFindingIds: [],
              unresolvedFindingIds: cur.includes('ALPHA_PART1') ? [] : ['alpha2.test', 'alpha3.test'],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }
        const cur = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const next = cur.includes('BETA_PART1') ? '// BETA_PART1 BETA_PART2\npub fn run_u2() -> i32 { 2 }\n' : '// BETA_PART1\npub fn run_u2() -> i32 { 2 }\n';
        await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', next);
        return {
          json: {
            status: 'completed',
            summary: cur.includes('BETA_PART1') ? 'Finished beta' : 'Fixed first half of beta; remaining work is local',
            resolvedFindingIds: [],
            unresolvedFindingIds: cur.includes('BETA_PART1') ? [] : ['beta2.test', 'beta3.test'],
            modifiedFiles: ['crates/u2/src/impl_u2.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command === 'verify-oracle') {
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const lines: string[] = [];
        if (!u1.includes('ALPHA_PART1')) lines.push('  [TCL FAIL] alpha1.test: a1');
        if (!u1.includes('ALPHA_PART2')) lines.push('  [TCL FAIL] alpha2.test: a2', '  [TCL FAIL] alpha3.test: a3');
        if (!u2.includes('BETA_PART1')) lines.push('  [TCL FAIL] beta1.test: b1');
        if (!u2.includes('BETA_PART2')) lines.push('  [TCL FAIL] beta2.test: b2', '  [TCL FAIL] beta3.test: b3');
        if (lines.length > 0) {
          return { exitCode: 1, stdout: '', stderr: lines.join('\n'), durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-ordinary-unresolved',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Both Round 1 and Round 2 ran as parallel waves (2 workers each = 4), with 0 serial fallbacks!
    expect(waveWorkerCalls).toBe(4);
    expect(serialResolverCalls).toBe(0);
  });

  it('handles edge cases in reconcileStage4PendingHandoff, effective footprint merging, and filterFindingsForCluster isolation', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/pragma.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    // 1. Oracle/command-gate rawId survives stderr changes between wave round 1 and round 2
    const oracleRound1: GateResult = {
      gateName: 'oracle-verify',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        {
          id: 'oracle-verify:verify-failed',
          severity: 'critical',
          category: 'oracle-verify-failure',
          message: "Oracle 'verify' failed (exit 1): alpha1.test, alpha2.test, beta1.test, beta2.test",
        },
      ],
      evidence: {
        stderr: [
          '  [TCL FAIL] alpha1.test: mismatch 1',
          '  [TCL FAIL] alpha2.test: mismatch 2',
          '  [TCL FAIL] beta1.test: mismatch 3',
          '  [TCL FAIL] beta2.test: mismatch 4',
        ].join('\n'),
      },
    };
    const oraclePart = partitionStage4FailureClusters({ results: [oracleRound1], maxClusters: 2, units });
    const oraclePack = buildDiagnosticPack([oracleRound1]);
    expect(oraclePack.findings[0]?.rawId).toBe('oracle-verify:verify-failed');
    const alphaCluster = oraclePart.clusters.find((c) => c.families.includes('alpha'))!;
    const oracleBounds = resolveClusterPathBoundaries(oraclePart.clusters, units);
    const alphaFiltered = filterFindingsForCluster(
      oraclePack.findings,
      alphaCluster,
      oracleBounds.get(alphaCluster.clusterIndex)!.ownedPaths,
    );
    const oracleBlocked = validateOwnershipBlockedFindings({
      output: {
        blockedFindings: [
          {
            findingId: oraclePack.findings[0]!.id,
            reason: 'ownership',
            requiredPaths: ['crates/engine/src/runtime.rs'],
          },
        ],
      },
      cluster: alphaCluster,
      clusterFindings: alphaFiltered,
      boundaries: oracleBounds.get(alphaCluster.clusterIndex)!,
    });
    expect(oracleBlocked.accepted).toHaveLength(1);
    expect(oracleBlocked.accepted[0]?.rawFindingId).toBe('oracle-verify:verify-failed');

    // Sibling fixed beta1/beta2 so oracle message (and 12-char hash) changed on Round 2, yet rawFindingId keeps handoff active
    const oracleRound2: GateResult = {
      ...oracleRound1,
      findings: [
        {
          id: 'oracle-verify:verify-failed',
          severity: 'critical',
          category: 'oracle-verify-failure',
          message: "Oracle 'verify' failed (exit 1): alpha1.test, alpha2.test",
        },
      ],
      evidence: {
        stderr: ['  [TCL FAIL] alpha1.test: mismatch 1', '  [TCL FAIL] alpha2.test: mismatch 2'].join('\n'),
      },
    };
    const oracleRecon = reconcileStage4PendingHandoff(
      {
        scopeLabel: 'verified',
        generation: 0,
        sourceRound: 1,
        baseTreeOid: 'a'.repeat(40),
        blockedFindings: [...oracleBlocked.accepted],
        updatedAt: new Date().toISOString(),
      },
      [oracleRound2],
      units,
    );
    expect(oracleRecon.activeInCurrentRound).toHaveLength(1);
    expect(oracleRecon.cleared).toHaveLength(0);

    // 2. open-audit-debt handoff: deferred when audit debt not evaluated, active when open, cleared when closed
    const debtHandoff = {
      scopeLabel: 'verified',
      generation: 0,
      sourceRound: 1,
      baseTreeOid: 'a'.repeat(40),
      blockedFindings: [
        {
          findingId: 'routed-audit:compiler:1',
          rawFindingId: 'routed-audit:compiler:1',
          gateName: 'open-audit-debt',
          subject: 'compiler:routed-audit:compiler:1',
          clusterId: 'cluster-1',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/host.rs'],
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    expect(reconcileStage4PendingHandoff(debtHandoff, [oracleRound2], units, undefined).deferredUntilGateRuns).toHaveLength(1);
    const activeDebt = reconcileStage4PendingHandoff(
      debtHandoff,
      [oracleRound2],
      units,
      [{ id: 'routed-audit:compiler:1', kind: 'audit-debt', subject: 'unwired host', unitId: 'compiler', status: 'open' }],
    );
    expect(activeDebt.activeInCurrentRound).toHaveLength(1);
    expect(reconcileStage4PendingHandoff(debtHandoff, [oracleRound2], units, []).cleared).toHaveLength(1);

    // 3. Same-file/same-line collision & cross-gate collision do not falsely retain a fixed structured finding
    const sameLineHandoff = {
      scopeLabel: 'verified',
      generation: 0,
      sourceRound: 1,
      baseTreeOid: 'a'.repeat(40),
      blockedFindings: [
        {
          findingId: 'aaaaaaaaaaaa',
          rawFindingId: 'unwired:pragma:busy',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:506',
          clusterId: 'cluster-1',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/catalog.rs'],
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    const sameLineRecon = reconcileStage4PendingHandoff(
      sameLineHandoff,
      [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'parity:pragma:different-finding',
              severity: 'major',
              category: 'parity',
              filePath: 'crates/compiler/src/pragma.rs',
              line: 506,
              message: 'different finding on same line',
            },
          ],
        },
        {
          gateName: 'verified-lint',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [
            {
              id: 'lint:pragma',
              severity: 'major',
              category: 'lint',
              filePath: 'crates/compiler/src/pragma.rs',
              line: 506,
              message: 'lint warning on same line in another gate',
            },
          ],
        },
      ],
      units,
    );
    expect(sameLineRecon.activeInCurrentRound).toHaveLength(0);
    expect(sameLineRecon.cleared).toHaveLength(1);

    // 4. Raw-stream gate with empty findings[] clears fixed subject instead of falsely matching coarseGateMatch
    const rawStreamRecon = reconcileStage4PendingHandoff(
      {
        scopeLabel: 'verified',
        generation: 0,
        sourceRound: 1,
        baseTreeOid: 'a'.repeat(40),
        blockedFindings: [
          {
            findingId: 'alpha1.test',
            gateName: 'oracle-verify',
            subject: 'alpha1.test',
            clusterId: 'cluster-1',
            clusterLabel: 'alpha',
            requiredPaths: ['crates/engine/src/catalog.rs'],
          },
        ],
        updatedAt: new Date().toISOString(),
      },
      [
        {
          gateName: 'oracle-verify',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [],
          evidence: { stderr: '  [TCL FAIL] beta1.test: unrelated failure\n' },
        },
      ],
      units,
    );
    expect(rawStreamRecon.cleared).toHaveLength(1);
    expect(rawStreamRecon.activeInCurrentRound).toHaveLength(0);

    // 5. Partial audit shard failure (auditorInvocationFailed=true) defers unseen findings instead of clearing them
    const partialShardRecon = reconcileStage4PendingHandoff(
      sameLineHandoff,
      [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'other-shard:1',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/engine/src/other.rs',
              message: 'finding from healthy shard',
            },
          ],
          evidence: { gateKind: 'semantic-audit', auditorInvocationFailed: true },
        },
      ],
      units,
    );
    expect(partialShardRecon.deferredUntilGateRuns).toHaveLength(1);
    expect(partialShardRecon.cleared).toHaveLength(0);

    // 6. Effective-footprint union-find merges mixed explicit repairPaths + plain filePath AND parent-dir repairPaths
    const mixedManifestPartition = partitionStage4FailureClusters({
      results: [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/compiler/src/a.rs',
              repairPaths: ['crates/compiler/src/a.rs', 'Cargo.toml'],
              message: 'm1',
            },
            {
              id: 'f2',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/compiler/src/b.rs',
              repairPaths: ['crates/compiler/src/b.rs', 'Cargo.toml'],
              message: 'm2',
            },
            { id: 'f3', severity: 'critical', category: 'parity', filePath: 'Cargo.toml', message: 'm3' },
            { id: 'f4', severity: 'critical', category: 'parity', filePath: 'Cargo.toml', message: 'm4' },
          ],
        },
      ],
      maxClusters: 2,
      units,
    });
    expect(mixedManifestPartition.clusters).toEqual([]);
    expect(mixedManifestPartition.fallbackReason).toBe('overlapping-repair-footprints');

    const parentDirPartition = partitionStage4FailureClusters({
      results: [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            { id: 'p1', severity: 'critical', category: 'parity', filePath: 'crates/compiler/src/a.rs', message: 'p1' },
            { id: 'p2', severity: 'critical', category: 'parity', filePath: 'crates/compiler/src/b.rs', message: 'p2' },
            { id: 'p3', severity: 'critical', category: 'parity', filePath: 'scripts/gen.sh', repairPaths: ['crates'], message: 'p3' },
            { id: 'p4', severity: 'critical', category: 'parity', filePath: 'scripts/gen2.sh', repairPaths: ['crates'], message: 'p4' },
          ],
        },
      ],
      maxClusters: 2,
      units,
    });
    expect(parentDirPartition.clusters).toEqual([]);
    expect(parentDirPartition.fallbackReason).toBe('overlapping-repair-footprints');

    // 7. filterFindingsForCluster does not leak file-scoped sibling findings to a debt-only cluster
    const debtOnlyCluster = {
      clusterIndex: 1,
      clusterId: 'cluster-2',
      label: 'engine',
      families: ['unit:engine'],
      targetUnits: ['engine'],
      items: [
        {
          gateName: 'open-audit-debt',
          subject: 'engine:debt-1',
          family: 'unit:engine',
          targetUnit: 'engine',
          targetUnits: ['engine'],
          findingId: 'debt-1',
          reason: 'open debt in engine',
          rawLine: '[audit-debt] engine:debt-1: open debt in engine',
        },
      ],
      summary: 'engine debt',
    };
    const siblingOnlyFindings = [
      {
        id: 'comp-1',
        severity: 'critical' as const,
        category: 'parity',
        filePath: 'crates/compiler/src/a.rs',
        message: 'compiler bug 1',
      },
      {
        id: 'comp-2',
        severity: 'critical' as const,
        category: 'parity',
        filePath: 'crates/compiler/src/b.rs',
        message: 'compiler bug 2',
      },
    ];
    expect(filterFindingsForCluster(siblingOnlyFindings, debtOnlyCluster, ['crates/engine'])).toEqual([]);
  });

  it('routes untruncated per-cluster findings to wave workers when DiagnosticPack truncates beyond 25 findings', async () => {
    const root = await makeTempDir('wave-truncated-pack');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-truncated-pack',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 4, stage4ParallelWidth: 2 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
    ];

    let u2SawOwnMajorFinding = false;
    let u2SawSiblingU1Finding = false;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: [] },
              findings: [],
            },
          };
        }
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const findings = [];
        // 26 critical findings in u1 so default buildDiagnosticPack (maxFindings=25) truncates ALL u2 major findings!
        if (!u1.includes('U1_ALL_FIXED')) {
          for (let i = 1; i <= 26; i++) {
            findings.push({
              id: `parity:u1:crit-${i}`,
              severity: 'critical' as const,
              category: 'parity',
              filePath: 'crates/u1/src/impl_u1.rs',
              line: i,
              message: `u1 critical defect #${i}`,
            });
          }
        }
        if (!u2.includes('U2_ALL_FIXED')) {
          for (let i = 1; i <= 3; i++) {
            findings.push({
              id: `parity:u2:maj-${i}`,
              severity: 'major' as const,
              category: 'parity',
              filePath: 'crates/u2/src/impl_u2.rs',
              line: i,
              message: `u2 major defect #${i}`,
            });
          }
        }
        return {
          json: {
            status: 'completed',
            summary: findings.length === 0 ? 'clean' : `${findings.length} open findings`,
            outputFiles: [],
            passed: findings.length === 0,
            coverage: {
              checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'],
              checkedSymbols: ['run_u1', 'run_u2'],
            },
            findings,
          },
        };
      },
      resolver: async (req) => {
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/u2`')) {
          u2SawOwnMajorFinding = req.prompt.includes('u2 major defect #1');
          u2SawSiblingU1Finding = req.prompt.includes('u1 critical defect #1');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// U2_ALL_FIXED\npub fn run_u2() -> i32 { 2 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Fixed u2 major defects',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u2/src/impl_u2.rs'],
            },
          };
        }
        await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// U1_ALL_FIXED\npub fn run_u1() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Fixed u1 critical defects',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/impl_u1.rs'],
          },
        };
      },
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-truncated-pack',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(u2SawOwnMajorFinding).toBe(true);
    expect(u2SawSiblingU1Finding).toBe(false);
  });
});
