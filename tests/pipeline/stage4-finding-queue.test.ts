/**
 * Systemic regression tests for the Stage 4 Finding Queue, durable audit state
 * across `aamf resume`, smart parallel re-routing vs. serial escalation,
 * targeted zero-edit auditor dispute adjudication, and configurable convergence
 * controls.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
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
  AamfRuntime,
  applyStage4DispositionsToQueue,
  classifyRequiredPathsEscalation,
  createStage4CrossUnitAuditState,
  formatExhaustedStage4FindingsError,
  reconcileStage4FindingQueue,
  snapshotStage4CrossUnitAuditState,
  validateStage4ResolverDispositions,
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
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';

const SCRATCH_ROOT = resolve(process.cwd(), '.test-scratch-stage4-finding-queue');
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
  await rm(SCRATCH_ROOT, { recursive: true, force: true }).catch(() => undefined);
});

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

      const rdb = openReadOnly(dbPath, { consumer: 'stage4-finding-queue-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, {
        branch: spec.source.branch,
        rootDir: sourceRoot,
      });
      rdb.close();

      return {
        dbPath,
        fingerprint: 'fp-stage4-finding-queue',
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
  overrides?: Partial<
    Record<AgentRole, (ctx: AgentHandlerContext) => Promise<{ readonly json: Record<string, unknown> }>>
  >,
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
          summary: 'Audit clean',
          outputFiles: [],
          passed: true,
          coverage: {
            checkedFiles: units.map((u) => `${u.targetPath}/src/impl_${u.id}.rs`),
            checkedSymbols: units.map((u) => `run_${u.id}`),
          },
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

describe('Stage 4 Finding Queue, re-routing, dispute adjudication, and convergence controls', () => {
  it('unit: validates disputedFindings (audit-only + anti-ping-pong cap), classifies multi-cluster paths, and formats exhausted diagnostics', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/c.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/e.c'], dependsOn: [] },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/s.c'], dependsOn: [] },
    ];

    expect(classifyRequiredPathsEscalation(['crates/engine/src/catalog.rs'], units)).toEqual({
      forceSerial: false,
      matchedUnits: ['engine'],
    });
    expect(
      classifyRequiredPathsEscalation(
        ['crates/engine/src/catalog.rs', 'crates/storage/src/pager.rs'],
        units,
      ),
    ).toEqual({
      forceSerial: true,
      matchedUnits: ['engine', 'storage'],
    });
    expect(classifyRequiredPathsEscalation(['Cargo.toml'], units)).toEqual({
      forceSerial: true,
      matchedUnits: [],
    });

    const auditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        {
          id: 'parity:compiler:fp',
          severity: 'major',
          category: 'parity',
          filePath: 'crates/compiler/src/c.rs',
          message: 'false positive finding',
        },
        {
          id: 'parity:compiler:reaffirmed',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/c.rs',
          message: 'already disputed once',
        },
      ],
    };
    const buildGate: GateResult = {
      gateName: 'verified-build',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        {
          id: 'build:err1',
          severity: 'critical',
          category: 'build',
          filePath: 'crates/compiler/src/c.rs',
          message: 'cannot find type Foo',
        },
      ],
    };
    const pack = buildDiagnosticPack([auditGate, buildGate]);
    const fpDiag = pack.findings.find((f) => f.rawId === 'parity:compiler:fp')!;
    const reaffirmedDiag = pack.findings.find((f) => f.rawId === 'parity:compiler:reaffirmed')!;
    const buildDiag = pack.findings.find((f) => f.rawId === 'build:err1')!;

    const res = validateStage4ResolverDispositions({
      output: {
        blockedFindings: [
          {
            findingId: reaffirmedDiag.id,
            reason: 'contract-mismatch',
            requiredPaths: ['crates/engine/src/e.rs'],
            note: 'signature disagrees with charter',
          },
        ],
        disputedFindings: [
          {
            findingId: fpDiag.id,
            reason: 'invalid',
            evidence: 'line 12 already validates input bounds',
          },
          {
            findingId: reaffirmedDiag.id,
            reason: 'invalid',
            evidence: 'trying to re-dispute after reaffirmation',
          },
          {
            findingId: buildDiag.id,
            reason: 'out-of-scope',
            evidence: 'cannot dispute deterministic build failure',
          },
          {
            findingId: 'nonexistent-id',
            reason: 'waived',
            evidence: 'fabricated',
          },
        ],
      },
      assignedFindings: pack.findings,
      existingDisputeCounts: new Map([['parity:compiler:reaffirmed', 1]]),
    });

    expect(res.disputedFindings).toHaveLength(1);
    expect(res.disputedFindings[0]).toMatchObject({
      findingId: fpDiag.id,
      rawFindingId: 'parity:compiler:fp',
      reason: 'invalid',
    });
    expect(res.blockedFindings).toHaveLength(1);
    expect(res.blockedFindings[0]).toMatchObject({
      rawFindingId: 'parity:compiler:reaffirmed',
      reason: 'contract-mismatch',
      note: 'signature disagrees with charter',
    });
    expect(res.rejectedReasons).toHaveLength(3);
    expect(res.rejectedReasons.some((r) => r.includes('dispute cap'))).toBe(true);
    expect(res.rejectedReasons.some((r) => r.includes('deterministic gate'))).toBe(true);

    // Apply dispositions and verify bounce escalation on rerouteCount >= 2 + error formatting
    const recon1 = reconcileStage4FindingQueue({
      scopeLabel: 'verified',
      generation: 0,
      round: 1,
      existingRecords: [],
      roundResults: [auditGate],
      units,
      evaluatedThisRound: true,
      maxAttemptsPerFinding: 3,
    });
    const firstReroute = applyStage4DispositionsToQueue({
      records: recon1.records,
      blockedFindings: [
        {
          findingId: 'parity:compiler:fp',
          rawFindingId: 'parity:compiler:fp',
          gateName: 'verified-cross-unit-audit',
          reason: 'ownership',
          requiredPaths: ['crates/engine/src/e.rs'],
        },
      ],
      disputedFindings: [],
      scopeLabel: 'verified',
      generation: 0,
      round: 1,
      units,
      maxAttemptsPerFinding: 3,
    });
    expect(firstReroute.changedRecords[0]?.rerouteCount).toBe(1);
    expect(firstReroute.changedRecords[0]?.forceSerial).toBe(false);

    const secondBounce = applyStage4DispositionsToQueue({
      records: firstReroute.records,
      blockedFindings: [
        {
          findingId: 'parity:compiler:fp',
          rawFindingId: 'parity:compiler:fp',
          gateName: 'verified-cross-unit-audit',
          reason: 'ownership',
          requiredPaths: ['crates/storage/src/s.rs'],
          note: 'actually belongs in storage',
        },
      ],
      disputedFindings: [],
      scopeLabel: 'verified',
      generation: 0,
      round: 2,
      units,
      maxAttemptsPerFinding: 3,
    });
    expect(secondBounce.changedRecords[0]?.rerouteCount).toBe(2);
    expect(secondBounce.changedRecords[0]?.forceSerial).toBe(true);

    const errMsg = formatExhaustedStage4FindingsError(
      'Stage 4 audit failed',
      'round 4/10',
      3,
      [{ ...secondBounce.changedRecords[0]!, attemptCount: 3, disputeCount: 1, disputeReason: 'invalid' }],
    );
    expect(errMsg).toContain('stage4MaxAttemptsPerFinding (3)');
    expect(errMsg).toContain('parity:compiler:fp');
    expect(errMsg).toContain('blocked=ownership: actually belongs in storage');
    expect(errMsg).toContain('paths=[crates/storage/src/s.rs]');
  });

  it('1. preserves durable audit shard sweepsRun, F_0 frozenQueue, and finding attemptCount/repairPaths across aamf resume', async () => {
    const root = await makeTempDir('durable-audit-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const makeSpec = (maxStage4Rounds: number) =>
      parseMigrationSpec({
        projectName: 'stage4-durable-resume',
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
          maxStage4Rounds,
          stage4ParallelWidth: 1,
          stage4AuditFreezeAfterSweeps: 1,
          stage4MaxAttemptsPerFinding: 5,
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

    // Session 1: Sweep 1 emits F_0 = {parity:core:real}, resolver makes partial edit,
    // Round 2 runs Sweep 2 (strict-frozen) and hits maxStage4Rounds=2.
    const session1AuditPrompts: string[] = [];
    const session1Handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        }
        session1AuditPrompts.push(req.prompt);
        return {
          json: {
            status: 'completed',
            summary: '1 blocking finding',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [
              {
                id: 'parity:core:real',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                line: 1,
                repairPaths: ['crates/core/src/impl_core.rs'],
                message: 'missing real parity check',
              },
            ],
          },
        };
      },
      resolver: async (req) => {
        await writeTargetFile(
          req.cwd,
          'crates/core/src/impl_core.rs',
          '// SESSION1_PARTIAL\npub fn run_core() -> i32 { 1 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'partial edit',
            resolvedFindingIds: [],
            unresolvedFindingIds: ['parity:core:real'],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const rt1 = new AamfRuntime(makeSpec(2), {
      ...fakeWs.runtimeOptions,
      runId: 'run-durable-audit-resume',
      sandbox: createMockSandbox(session1Handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    await expect(rt1.run({ until: 'verified' })).rejects.toThrow(/Stage 4 cross-unit audit failed/);
    expect(session1AuditPrompts).toHaveLength(2);
    expect(session1AuditPrompts[0]).not.toContain('strict frozen causal mode');
    expect(session1AuditPrompts[1]).toContain('strict frozen causal mode');

    // Inspect persisted audit shard snapshot & finding queue in run.db before resume!
    const ledgerMid = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const shards = ledgerMid.listStage4AuditShards(0, 'verified');
      expect(shards).toHaveLength(1);
      expect(shards[0]?.sweepsRun).toBe(2);
      expect(shards[0]?.frozenFindings.map((f) => f.id)).toEqual(['parity:core:real']);

      const queue = ledgerMid.listStage4Findings(0, 'verified');
      expect(queue).toHaveLength(1);
      expect(queue[0]?.findingId).toBe('parity:core:real');
      expect(queue[0]?.attemptCount).toBe(1);
      expect(queue[0]?.repairPaths).toEqual(['crates/core/src/impl_core.rs']);

      // Also verify createStage4CrossUnitAuditState + snapshot round-trip filters dismissed IDs
      const restored = createStage4CrossUnitAuditState({
        spec: makeSpec(4),
        routedAuditObs: [],
        persistedShards: shards,
        dismissedFindingIds: new Set(['parity:core:real']),
      });
      expect(restored.shardStates.get('workspace')?.sweepsRun).toBe(2);
      expect(restored.shardStates.get('workspace')?.frozenQueue.size).toBe(0);
      expect(snapshotStage4CrossUnitAuditState('verified', restored)[0]?.sweepsRun).toBe(2);
    } finally {
      ledgerMid.close();
    }

    // Session 2 (resume): Auditor MUST start at Sweep 3 (strict frozen causal mode — NOT Sweep 1 discovery!),
    // mechanically dropping a brand-new unlinked nitpick while resolving parity:core:real!
    const session2AuditPrompts: string[] = [];
    const session2Handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        session2AuditPrompts.push(req.prompt);
        const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
        if (!content.includes('REAL_FIXED')) {
          return {
            json: {
              status: 'completed',
              summary: 'still failing + brand-new unlinked nitpick',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [
                {
                  id: 'parity:core:real',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  line: 1,
                  message: 'missing real parity check',
                },
                {
                  id: 'parity:core:brand-new-unlinked-nit',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  line: 2,
                  message: 'unrelated brand-new nitpick that MUST be dropped under strict-frozen',
                },
              ],
            },
          };
        }
        // After fix, auditor STILL emits the unlinked nitpick — strict-frozen MUST drop it and PASS!
        return {
          json: {
            status: 'completed',
            summary: 'only unlinked nitpick left',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [
              {
                id: 'parity:core:brand-new-unlinked-nit',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                line: 2,
                message: 'unrelated brand-new nitpick that MUST be dropped under strict-frozen',
              },
            ],
          },
        };
      },
      resolver: async (req) => {
        // Must NOT see the dropped unlinked nitpick
        expect(req.prompt).not.toContain('brand-new-unlinked-nit');
        await writeTargetFile(
          req.cwd,
          'crates/core/src/impl_core.rs',
          '// REAL_FIXED\npub fn run_core() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed real parity check',
            resolvedFindingIds: ['parity:core:real'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const rt2 = new AamfRuntime(makeSpec(4), {
      ...fakeWs.runtimeOptions,
      runId: 'run-durable-audit-resume',
      sandbox: createMockSandbox(session2Handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res2 = await rt2.resume({ until: 'verified' });
    expect(res2.status).toBe('completed');
    expect(session2AuditPrompts.length).toBeGreaterThanOrEqual(2);
    // First audit prompt on resume MUST be Sweep 3 strict frozen causal mode (never reset to Sweep 1!)
    expect(session2AuditPrompts[0]).toContain('Sweep 3 (strict frozen causal mode)');
    expect(session2AuditPrompts[0]).toContain('parity:core:real');
  });

  it('2. re-routes an ownership-blocked finding into its owning unit cluster on the next parallel wave without serializing', async () => {
    const root = await makeTempDir('parallel-reroute');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/storage.c'), 'int storage_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/storage.c'], dependsOn: [] },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-parallel-reroute',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 5, stage4ParallelWidth: 3 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let waveWorkerCalls = 0;
    let serialCalls = 0;
    let engineReceivedReroutedFinding = false;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [],
            },
          };
        }
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        const sto = await readFile(join(req.cwd, 'crates/storage/src/impl_storage.rs'), 'utf-8').catch(() => '');

        const findings = [];
        if (!comp.includes('COMP_LOCAL_OK')) {
          findings.push({
            id: 'parity:compiler:local',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 1,
            message: 'compiler local bug',
          });
        }
        if (!eng.includes('ENGINE_REROUTED_FIXED')) {
          // Evidence filePath is in compiler, but real repair lives in engine!
          findings.push({
            id: 'unwired:compiler:host_hook',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 5,
            message: 'host hook unwired in engine runtime',
          });
        }
        if (!eng.includes('ENG_PART1')) {
          findings.push({
            id: 'parity:engine:e1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 1,
            message: 'engine bug 1',
          });
        }
        if (!eng.includes('ENG_PART2')) {
          findings.push({
            id: 'parity:engine:e2',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 2,
            message: 'engine bug 2',
          });
        }
        if (!sto.includes('STO_PART1')) {
          findings.push({
            id: 'parity:storage:s1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/storage/src/impl_storage.rs',
            line: 1,
            message: 'storage bug 1',
          });
        }
        if (!sto.includes('STO_PART2')) {
          findings.push(
            {
              id: 'parity:storage:s2',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/storage/src/impl_storage.rs',
              line: 2,
              message: 'storage bug 2',
            },
            {
              id: 'parity:storage:s3',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/storage/src/impl_storage.rs',
              line: 3,
              message: 'storage bug 3',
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
              checkedFiles: [
                'crates/compiler/src/impl_compiler.rs',
                'crates/engine/src/impl_engine.rs',
                'crates/storage/src/impl_storage.rs',
              ],
              checkedSymbols: ['run_compiler', 'run_engine', 'run_storage'],
            },
            findings,
          },
        };
      },
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialCalls += 1;
          return {
            json: {
              status: 'failed',
              summary: 'unexpected serial fallback',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        }
        waveWorkerCalls += 1;

        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
          await writeTargetFile(
            req.cwd,
            'crates/compiler/src/impl_compiler.rs',
            '// COMP_LOCAL_OK\npub fn run_compiler() -> i32 { 2 }\n',
          );
          const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*\s+\(unwired-integration\)/.exec(req.prompt);
          expect(m?.[1]).toBeDefined();
          return {
            json: {
              status: 'completed',
              summary: 'Fixed compiler local bug; re-routing host hook to engine',
              resolvedFindingIds: [],
              unresolvedFindingIds: [m![1]!],
              blockedFindings: [
                {
                  findingId: m![1]!,
                  reason: 'ownership',
                  requiredPaths: ['crates/engine/src/impl_engine.rs'],
                  note: 'Live host hook belongs to engine crate',
                },
              ],
              modifiedFiles: ['crates/compiler/src/impl_compiler.rs'],
            },
          };
        }

        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/engine`')) {
          const cur = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8');
          if (!cur.includes('ENG_PART1')) {
            await writeTargetFile(
              req.cwd,
              'crates/engine/src/impl_engine.rs',
              '// ENG_PART1\npub fn run_engine() -> i32 { 2 }\n',
            );
          } else {
            // Round 2 parallel wave: engine MUST have received the re-routed finding from compiler!
            if (
              req.prompt.includes('Re-Routed Findings Assigned to This Cluster')
              && req.prompt.includes('unwired:compiler:host_hook')
            ) {
              engineReceivedReroutedFinding = true;
            }
            await writeTargetFile(
              req.cwd,
              'crates/engine/src/impl_engine.rs',
              '// ENG_PART1 ENG_PART2 ENGINE_REROUTED_FIXED\npub fn run_engine() -> i32 { 3 }\n',
            );
          }
          return {
            json: {
              status: 'completed',
              summary: 'Updated engine',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        const cur = await readFile(join(req.cwd, 'crates/storage/src/impl_storage.rs'), 'utf-8');
        const next = cur.includes('STO_PART1')
          ? '// STO_PART1 STO_PART2\npub fn run_storage() -> i32 { 3 }\n'
          : '// STO_PART1\npub fn run_storage() -> i32 { 2 }\n';
        await writeTargetFile(req.cwd, 'crates/storage/src/impl_storage.rs', next);
        return {
          json: {
            status: 'completed',
            summary: 'Updated storage',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/storage/src/impl_storage.rs'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-reroute',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_fn' },
        { path: 'src/engine.c', symbolName: 'engine_fn' },
        { path: 'src/storage.c', symbolName: 'storage_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Round 1: 3 parallel wave workers (compiler, engine, storage).
    // Round 2: 2 parallel wave workers (engine with re-routed finding + storage).
    expect(waveWorkerCalls).toBe(5);
    expect(serialCalls).toBe(0);
    expect(engineReceivedReroutedFinding).toBe(true);
  });

  it('3. escalates to full-workspace serial resolution on multi-cluster requiredPaths and on re-route bounce (rerouteCount >= 2)', async () => {
    const root = await makeTempDir('bounce-serial-escalation');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/storage.c'), 'int storage_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/storage.c'], dependsOn: [] },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-bounce-serial',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 6, stage4ParallelWidth: 3 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let waveCount = 0;
    let serialCount = 0;
    let serialSawBounceNote = false;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [],
            },
          };
        }
        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        const sto = await readFile(join(req.cwd, 'crates/storage/src/impl_storage.rs'), 'utf-8').catch(() => '');
        const comp = await readFile(join(req.cwd, 'crates/compiler/src/impl_compiler.rs'), 'utf-8').catch(() => '');

        const findings = [];
        if (!comp.includes('C1')) {
          findings.push({
            id: 'parity:compiler:c1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 1,
            message: 'compiler c1',
          });
        }
        if (!sto.includes('BOUNCED_FIXED')) {
          findings.push({
            id: 'unwired:compiler:bounced',
            severity: 'critical',
            category: 'unwired-integration',
            filePath: 'crates/compiler/src/impl_compiler.rs',
            line: 9,
            message: 'cross-crate hook that bounces compiler -> engine -> storage',
          });
        }
        if (!eng.includes('E1')) {
          findings.push({
            id: 'parity:engine:e1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 1,
            message: 'engine e1',
          });
        }
        if (!eng.includes('E2')) {
          findings.push({
            id: 'parity:engine:e2',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/engine/src/impl_engine.rs',
            line: 2,
            message: 'engine e2',
          });
        }
        if (!sto.includes('S1')) {
          findings.push({
            id: 'parity:storage:s1',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/storage/src/impl_storage.rs',
            line: 1,
            message: 'storage s1',
          });
        }
        if (!sto.includes('S2')) {
          findings.push(
            {
              id: 'parity:storage:s2',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/storage/src/impl_storage.rs',
              line: 2,
              message: 'storage s2',
            },
            {
              id: 'parity:storage:s3',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/storage/src/impl_storage.rs',
              line: 3,
              message: 'storage s3',
            },
          );
        }
        return {
          json: {
            status: 'completed',
            summary: findings.length > 0 ? `${findings.length} open` : 'clean',
            outputFiles: [],
            passed: findings.length === 0,
            coverage: {
              checkedFiles: [
                'crates/compiler/src/impl_compiler.rs',
                'crates/engine/src/impl_engine.rs',
                'crates/storage/src/impl_storage.rs',
              ],
              checkedSymbols: ['run_compiler', 'run_engine', 'run_storage'],
            },
            findings,
          },
        };
      },
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialCount += 1;
          serialSawBounceNote = req.prompt.includes('bounced 2x');
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// E1 E2\npub fn run_engine() -> i32 { 3 }\n',
          );
          await writeTargetFile(
            req.cwd,
            'crates/storage/src/impl_storage.rs',
            '// S1 S2 BOUNCED_FIXED\npub fn run_storage() -> i32 { 3 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Fixed bounced finding and remaining items serially',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs', 'crates/storage/src/impl_storage.rs'],
            },
          };
        }

        waveCount += 1;
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
          await writeTargetFile(
            req.cwd,
            'crates/compiler/src/impl_compiler.rs',
            '// C1\npub fn run_compiler() -> i32 { 2 }\n',
          );
          const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*\s+\(unwired-integration\)/.exec(req.prompt);
          return {
            json: {
              status: 'completed',
              summary: 'Re-route bounced hook to engine',
              resolvedFindingIds: [],
              unresolvedFindingIds: [m![1]!],
              blockedFindings: [
                {
                  findingId: m![1]!,
                  reason: 'ownership',
                  requiredPaths: ['crates/engine/src/impl_engine.rs'],
                },
              ],
              modifiedFiles: ['crates/compiler/src/impl_compiler.rs'],
            },
          };
        }
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/engine`')) {
          const cur = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8');
          if (!cur.includes('E1')) {
            await writeTargetFile(
              req.cwd,
              'crates/engine/src/impl_engine.rs',
              '// E1\npub fn run_engine() -> i32 { 2 }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Fixed E1',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/engine/src/impl_engine.rs'],
              },
            };
          }
          // Round 2: engine receives the re-routed finding and bounces it to storage -> rerouteCount = 2 -> forceSerial!
          const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*\s+\(unwired-integration\)/.exec(req.prompt);
          expect(m?.[1]).toBeDefined();
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// E1 E2_PART\npub fn run_engine() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Bouncing hook to storage',
              resolvedFindingIds: [],
              unresolvedFindingIds: [m![1]!],
              blockedFindings: [
                {
                  findingId: m![1]!,
                  reason: 'ownership',
                  requiredPaths: ['crates/storage/src/impl_storage.rs'],
                  note: 'Actually lives in storage pager',
                },
              ],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }
        await writeTargetFile(
          req.cwd,
          'crates/storage/src/impl_storage.rs',
          '// S1\npub fn run_storage() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed S1',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/storage/src/impl_storage.rs'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-bounce-serial',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_fn' },
        { path: 'src/engine.c', symbolName: 'engine_fn' },
        { path: 'src/storage.c', symbolName: 'storage_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Round 1: 3 workers (compiler re-routes to engine); Round 2: 2 workers (engine bounces to storage); Round 3: serial!
    expect(waveCount).toBe(5);
    expect(serialCount).toBe(1);
    expect(serialSawBounceNote).toBe(true);
  });

  it('4a. resolver zero-edit dispute triggers targeted shard-only auditor adjudication and dismissal passes cleanly', async () => {
    const root = await makeTempDir('dispute-dismissal');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [], isPublicBoundary: true },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [], isPublicBoundary: true },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-dispute-dismiss',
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
        maxStage4Rounds: 4,
        stage4ParallelWidth: 1,
        stage4MaxConsecutiveZeroEditRounds: 1,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const shardAuditCalls = new Map<string, number>();
    let sawDisputeSection = false;
    let resolverCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [],
            },
          };
        }
        const shardMatch = /Shard `([^`]+)`/.exec(req.prompt);
        const shardLabel = shardMatch?.[1] ?? 'workspace';
        shardAuditCalls.set(shardLabel, (shardAuditCalls.get(shardLabel) ?? 0) + 1);

        if (shardLabel === 'public-boundary:compiler') {
          if (req.prompt.includes('### Disputed Findings Requiring Adjudication')) {
            sawDisputeSection =
              req.prompt.includes('parity:compiler:false_pos')
              && req.prompt.includes('already returns 1 per charter section 2');
            return {
              json: {
                status: 'completed',
                summary: 'Verified resolver evidence; dismissing false-positive finding',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
                findings: [],
                dismissedFindingIds: ['parity:compiler:false_pos'],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Found false positive',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [
                {
                  id: 'parity:compiler:false_pos',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/compiler/src/impl_compiler.rs',
                  line: 1,
                  message: 'run_compiler returns wrong constant',
                },
              ],
            },
          };
        }

        return {
          json: {
            status: 'completed',
            summary: 'clean shard',
            outputFiles: [],
            passed: true,
            coverage: {
              checkedFiles: ['crates/engine/src/impl_engine.rs'],
              checkedSymbols: ['run_engine'],
            },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*/.exec(req.prompt);
        expect(m?.[1]).toBeDefined();
        // ZERO file edits — purely submitting a formal dispute with evidence!
        return {
          json: {
            status: 'needs-review',
            summary: 'Disputing false-positive finding with evidence',
            resolvedFindingIds: [],
            unresolvedFindingIds: [m![1]!],
            disputedFindings: [
              {
                findingId: m![1]!,
                reason: 'invalid',
                evidence: 'crates/compiler/src/impl_compiler.rs:1 already returns 1 per charter section 2',
              },
            ],
            modifiedFiles: [],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-dispute-dismiss',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_fn' },
        { path: 'src/engine.c', symbolName: 'engine_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(resolverCalls).toBe(1);
    expect(sawDisputeSection).toBe(true);
    // ONLY public-boundary:compiler ran twice (initial + targeted adjudication); engine & workspace-seam stayed skipped!
    expect(shardAuditCalls.get('public-boundary:compiler')).toBe(2);
    expect(shardAuditCalls.get('public-boundary:engine')).toBe(1);
    expect(shardAuditCalls.get('workspace-seam')).toBe(1);
  });

  it('4b. auditor reaffirmation prevents infinite dispute ping-pong and lets resolver converge with a concrete fix', async () => {
    const root = await makeTempDir('dispute-reaffirm');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-dispute-reaffirm',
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
        maxStage4Rounds: 6,
        stage4ParallelWidth: 1,
        stage4MaxConsecutiveZeroEditRounds: 2,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let auditCalls = 0;
    let resolverCalls = 0;
    let sawReaffirmedWarning = false;
    let sawRepeatDisputeReminder = false;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        }
        auditCalls += 1;
        const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
        if (content.includes('GENUINELY_FIXED')) {
          return {
            json: {
              status: 'completed',
              summary: 'Now genuinely fixed',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        }
        const isAdjudication = req.prompt.includes('### Disputed Findings Requiring Adjudication');
        return {
          json: {
            status: 'completed',
            summary: isAdjudication ? 'Reaffirming defect with counter-evidence' : 'Found real defect',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [
              {
                id: 'parity:core:overflow',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                line: 1,
                message: isAdjudication
                  ? 'Counter-evidence: run_core still overflows on i32::MAX'
                  : 'run_core overflows on i32::MAX',
              },
            ],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*/.exec(req.prompt);
        const fid = m![1]!;
        if (resolverCalls === 1) {
          // Attempt 1: dispute with zero edits
          return {
            json: {
              status: 'needs-review',
              summary: 'Disputing overflow finding',
              resolvedFindingIds: [],
              unresolvedFindingIds: [fid],
              disputedFindings: [
                { findingId: fid, reason: 'invalid', evidence: 'looks safe to me' },
              ],
              modifiedFiles: [],
            },
          };
        }
        if (resolverCalls === 2) {
          // Attempt 2: auditor reaffirmed — resolver tries to ping-pong dispute again with zero edits!
          sawReaffirmedWarning = req.prompt.includes('prior dispute REAFFIRMED by auditor');
          return {
            json: {
              status: 'needs-review',
              summary: 'Trying to dispute again',
              resolvedFindingIds: [],
              unresolvedFindingIds: [fid],
              disputedFindings: [
                { findingId: fid, reason: 'invalid', evidence: 'still disagree' },
              ],
              modifiedFiles: [],
            },
          };
        }
        // Attempt 3: host rejected repeat dispute (did NOT re-invoke auditor!) and injected reminder; resolver fixes it!
        sawRepeatDisputeReminder = req.prompt.includes('already reaffirmed by the auditor');
        await writeTargetFile(
          req.cwd,
          'crates/core/src/impl_core.rs',
          '// GENUINELY_FIXED\npub fn run_core() -> i32 { 2 }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Applied concrete fix for overflow',
            resolvedFindingIds: [fid],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-dispute-reaffirm',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(resolverCalls).toBe(3);
    // Audit calls: 1 (initial) + 1 (targeted adjudication) + 1 (post-fix verification) = 3 (repeat dispute did NOT trigger an extra audit!)
    expect(auditCalls).toBe(3);
    expect(sawReaffirmedWarning).toBe(true);
    expect(sawRepeatDisputeReminder).toBe(true);
  });

  it('5a. enforces stage4MaxAuditConvergenceRounds cleanly', async () => {
    const root = await makeTempDir('max-audit-convergence');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-max-audit-rounds',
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
        maxStage4Rounds: 10,
        stage4MaxAuditConvergenceRounds: 2,
        stage4MaxAttemptsPerFinding: 10,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let resolverCalls = 0;
    let auditCalls = 0;
    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        }
        auditCalls += 1;
        return {
          json: {
            status: 'completed',
            summary: 'failing audit',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [
              {
                id: 'parity:core:persistent',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                message: `audit failure variant ${auditCalls}`,
              },
            ],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        await writeTargetFile(
          req.cwd,
          'crates/core/src/impl_core.rs',
          `// EDIT_${resolverCalls}\npub fn run_core() -> i32 { ${resolverCalls} }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `edit ${resolverCalls}`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-max-audit-rounds',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    await expect(rt.run({ until: 'verified' })).rejects.toThrow(
      /exhausted stage4MaxAuditConvergenceRounds \(2\)/,
    );
    expect(auditCalls).toBe(2);
    expect(resolverCalls).toBe(1);
  });

  it('5b. tracks contract-mismatch blockedFindings durably, escalates to serial, and fails fast at stage4MaxAttemptsPerFinding', async () => {
    const root = await makeTempDir('max-attempts-per-finding');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-max-attempts-finding',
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
        maxStage4Rounds: 10,
        stage4MaxAuditConvergenceRounds: 10,
        stage4MaxAttemptsPerFinding: 2,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let resolverCalls = 0;
    let sawContractMismatchNoteInRound2 = false;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        }
        const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
        // Mutate message subtly so failure signature changes across rounds (proving per-finding cap triggers, NOT same-sig stall!)
        const suffix = content.includes('TRY_2') ? 'v2' : content.includes('TRY_1') ? 'v1' : 'v0';
        return {
          json: {
            status: 'completed',
            summary: 'stuck contract mismatch',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [
              {
                id: 'parity:core:abi_mismatch',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                line: 1,
                message: `ABI signature mismatch (${suffix})`,
              },
            ],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        if (resolverCalls === 2) {
          sawContractMismatchNoteInRound2 =
            req.prompt.includes('blocked: contract-mismatch')
            && req.prompt.includes('charter requires u64 but C ABI passes i32')
            && req.prompt.includes('attempt 1/2');
        }
        const m = /\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*/.exec(req.prompt);
        await writeTargetFile(
          req.cwd,
          'crates/core/src/impl_core.rs',
          `// TRY_${resolverCalls}\npub fn run_core() -> i32 { ${resolverCalls} }\n`,
        );
        return {
          json: {
            status: 'needs-review',
            summary: `Attempt ${resolverCalls} blocked by contract mismatch`,
            resolvedFindingIds: [],
            unresolvedFindingIds: [m![1]!],
            blockedFindings:
              resolverCalls === 1
                ? [
                    {
                      findingId: m![1]!,
                      reason: 'contract-mismatch',
                      requiredPaths: ['crates/core/src/impl_core.rs'],
                      note: 'charter requires u64 but C ABI passes i32',
                    },
                  ]
                : [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-max-attempts-finding',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    await expect(rt.run({ until: 'verified' })).rejects.toThrow(
      /exceeded stage4MaxAttemptsPerFinding \(2\).*parity:core:abi_mismatch.*blocked=contract-mismatch: charter requires u64 but C ABI passes i32/,
    );
    expect(resolverCalls).toBe(2);
    expect(sawContractMismatchNoteInRound2).toBe(true);

    // Durable finding queue retains the stuck record with attemptCount=2, lastBlockedReason='contract-mismatch'
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const records = ledger.listStage4Findings(0, 'verified');
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        findingId: 'parity:core:abi_mismatch',
        attemptCount: 2,
        lastBlockedReason: 'contract-mismatch',
        lastBlockedNote: 'charter requires u64 but C ABI passes i32',
        forceSerial: true,
      });
    } finally {
      ledger.close();
    }
  });

  it('4c. wave-level zero-edit dispute carries forward untouched failing shards without re-invoking them and escalates multi-cluster ownership blocks to serial', async () => {
    const root = await makeTempDir('wave-dispute-and-multicluster');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/compiler.c'), 'int compile_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/storage.c'), 'int storage_fn(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/compiler.c'], dependsOn: [], isPublicBoundary: true },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [], isPublicBoundary: true },
      { id: 'storage', name: 'Storage', targetPath: 'crates/storage', sourceFiles: ['src/storage.c'], dependsOn: [], isPublicBoundary: true },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-wave-dispute-multi',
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
        maxStage4Rounds: 6,
        stage4ParallelWidth: 3,
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const shardAuditCalls = new Map<string, number>();
    let waveCalls = 0;
    let serialCalls = 0;

    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [],
            },
          };
        }
        const shardLabel = /Shard `([^`]+)`/.exec(req.prompt)?.[1] ?? 'workspace';
        shardAuditCalls.set(shardLabel, (shardAuditCalls.get(shardLabel) ?? 0) + 1);

        const eng = await readFile(join(req.cwd, 'crates/engine/src/impl_engine.rs'), 'utf-8').catch(() => '');
        const sto = await readFile(join(req.cwd, 'crates/storage/src/impl_storage.rs'), 'utf-8').catch(() => '');

        if (shardLabel === 'public-boundary:compiler') {
          if (req.prompt.includes('### Disputed Findings Requiring Adjudication')) {
            // Dismiss both disputed compiler findings implicitly on zero-edit adjudication!
            return {
              json: {
                status: 'completed',
                summary: 'Dismissed disputed compiler findings',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
                findings: [],
                dismissedFindingIds: ['parity:compiler:fp1', 'parity:compiler:fp2'],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: '2 compiler false positives',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
              findings: [
                {
                  id: 'parity:compiler:fp1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/compiler/src/impl_compiler.rs',
                  line: 1,
                  message: 'compiler fp 1',
                },
                {
                  id: 'parity:compiler:fp2',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/compiler/src/impl_compiler.rs',
                  line: 2,
                  message: 'compiler fp 2',
                },
              ],
            },
          };
        }

        if (shardLabel === 'public-boundary:engine') {
          if (eng.includes('MULTI_FIXED')) {
            return {
              json: {
                status: 'completed',
                summary: 'engine clean',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
                findings: [],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: '2 engine findings',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
              findings: [
                {
                  id: 'parity:engine:m1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  line: 1,
                  message: 'engine+storage multi-cluster contract 1',
                },
                {
                  id: 'parity:engine:m2',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  line: 2,
                  message: 'engine+storage multi-cluster contract 2',
                },
              ],
            },
          };
        }

        if (shardLabel === 'public-boundary:storage') {
          if (sto.includes('MULTI_FIXED')) {
            return {
              json: {
                status: 'completed',
                summary: 'storage clean',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/storage/src/impl_storage.rs'], checkedSymbols: ['run_storage'] },
                findings: [],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: '2 storage findings',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/storage/src/impl_storage.rs'], checkedSymbols: ['run_storage'] },
              findings: [
                {
                  id: 'parity:storage:s1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/storage/src/impl_storage.rs',
                  line: 1,
                  message: 'storage s1',
                },
                {
                  id: 'parity:storage:s2',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/storage/src/impl_storage.rs',
                  line: 2,
                  message: 'storage s2',
                },
              ],
            },
          };
        }

        return {
          json: {
            status: 'completed',
            summary: 'workspace-seam clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/compiler/src/impl_compiler.rs'], checkedSymbols: ['run_compiler'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        if (!req.prompt.includes('Stage 4 Parallel Wave Assignment')) {
          serialCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            '// MULTI_FIXED\npub fn run_engine() -> i32 { 2 }\n',
          );
          await writeTargetFile(
            req.cwd,
            'crates/storage/src/impl_storage.rs',
            '// MULTI_FIXED\npub fn run_storage() -> i32 { 2 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Resolved multi-cluster engine+storage findings serially',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs', 'crates/storage/src/impl_storage.rs'],
            },
          };
        }

        waveCalls += 1;
        const ids = [...req.prompt.matchAll(/\[`([a-f0-9]{12})`\]\s+\*\*CRITICAL\*\*/g)].map(
          (m) => m[1]!,
        );
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/compiler`')) {
          return {
            json: {
              status: 'needs-review',
              summary: 'Disputing both compiler false positives with zero edits',
              resolvedFindingIds: [],
              unresolvedFindingIds: ids,
              disputedFindings: ids.map((id) => ({
                findingId: id,
                reason: 'invalid',
                evidence: 'verified against source semantics',
              })),
              modifiedFiles: [],
            },
          };
        }
        if (req.prompt.includes('Primary owned path(s) for this cluster: `crates/engine`')) {
          // Multi-cluster requiredPaths spanning engine AND storage -> immediate forceSerial = true!
          return {
            json: {
              status: 'failed',
              summary: 'Requires simultaneous edits in engine and storage',
              resolvedFindingIds: [],
              unresolvedFindingIds: ids,
              blockedFindings: [
                {
                  findingId: ids[0]!,
                  reason: 'ownership',
                  requiredPaths: [
                    'crates/engine/src/impl_engine.rs',
                    'crates/storage/src/impl_storage.rs',
                  ],
                  note: 'atomic engine+storage format change',
                },
              ],
              modifiedFiles: [],
            },
          };
        }
        return {
          json: {
            status: 'needs-review',
            summary: 'waiting for multi-cluster change',
            resolvedFindingIds: [],
            unresolvedFindingIds: ids,
            modifiedFiles: [],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wave-dispute-multi',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/compiler.c', symbolName: 'compile_fn' },
        { path: 'src/engine.c', symbolName: 'engine_fn' },
        { path: 'src/storage.c', symbolName: 'storage_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Round 1: 3 wave workers (compiler disputes, engine reports multi-cluster ownership block, storage no-edits)
    // Round 2: targeted zero-edit adjudication ONLY re-runs public-boundary:compiler (engine & storage carried forward!),
    //          then multi-cluster forceSerial escalates directly to 1 serial resolver!
    // Round 3: engine & storage shards re-run after serial edits -> PASS!
    expect(waveCalls).toBe(3);
    expect(serialCalls).toBe(1);
    expect(shardAuditCalls.get('public-boundary:compiler')).toBe(2); // initial + dispute adjudication
    expect(shardAuditCalls.get('public-boundary:engine')).toBe(2); // initial + post-serial (NOT re-run during zero-edit adjudication!)
    expect(shardAuditCalls.get('public-boundary:storage')).toBe(2); // initial + post-serial (NOT re-run during zero-edit adjudication!)
    expect(shardAuditCalls.get('workspace-seam')).toBe(1); // clean untouched
  });

  it('persists and restores #445 strict-frozen activeRegressions, regression budget, and baseline size across resume and prunes dismissed regressions', async () => {
    const root = await makeTempDir('strict-frozen-snapshot-roundtrip');
    const ledger = new RunLedger(join(root, 'run.db'));
    try {
      ledger.initRun({ runId: 'run-sf', planHash: 'h'.repeat(64), activeCommit: '1'.repeat(40), generation: 0 });
      const spec = parseMigrationSpec({
        projectName: 'sf-roundtrip',
        source: { path: join(root, 'src'), language: 'c' },
        target: { outputPath: join(root, 'target'), language: 'rust', commands: {} },
        verification: { stage4AuditFreezeAfterSweeps: 1 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir: root, confinement: { enabled: false } },
      });

      const state = createStage4CrossUnitAuditState({ spec, routedAuditObs: [] });
      const st = state.shardStates.get('workspace')!;
      st.sweepsRun = 3;
      st.lastAuditedTree = 'a'.repeat(40);
      st.lastPassed = false;
      st.lastCheckedFiles = ['crates/u1/src/lib.rs'];
      st.strictFrozenBaselineSize = 2;
      st.strictFrozenRegressionsAdded = 3;
      st.frozenQueue.set('f0:keep', {
        id: 'f0:keep',
        severity: 'critical',
        category: 'parity',
        filePath: 'crates/u1/src/lib.rs',
        message: 'original F_0 defect',
      });
      st.activeRegressions.set('reg:keep', {
        id: 'reg:keep',
        severity: 'critical',
        category: 'parity',
        filePath: 'crates/u1/src/lib.rs',
        line: 20,
        message: 'diff-proven regression 1',
        causedByChange: 'crates/u1/src/lib.rs::run',
      });
      st.activeRegressions.set('reg:dismissed', {
        id: 'reg:dismissed',
        severity: 'major',
        category: 'parity',
        filePath: 'crates/u1/src/lib.rs',
        line: 30,
        message: 'disputed regression',
        causedByChange: 'crates/u1/src/lib.rs::run',
      });

      const snapshots = snapshotStage4CrossUnitAuditState('verified', state);
      ledger.saveStage4AuditShards(0, snapshots);

      const loaded = ledger.listStage4AuditShards(0, 'verified');
      expect(loaded).toHaveLength(1);
      expect(loaded[0]).toMatchObject({
        sweepsRun: 3,
        strictFrozenBaselineSize: 2,
        strictFrozenRegressionsAdded: 3,
      });
      expect(loaded[0]!.activeRegressions.map((r) => r.id).sort()).toEqual(['reg:dismissed', 'reg:keep']);

      const hydrated = createStage4CrossUnitAuditState({
        spec,
        routedAuditObs: [],
        persistedShards: loaded,
        dismissedFindingIds: new Set(['reg:dismissed']),
      });
      const hSt = hydrated.shardStates.get('workspace')!;
      expect(hSt.sweepsRun).toBe(3);
      expect(hSt.strictFrozenBaselineSize).toBe(2);
      expect(hSt.strictFrozenRegressionsAdded).toBe(3);
      expect([...hSt.frozenQueue.keys()]).toEqual(['f0:keep']);
      expect([...hSt.activeRegressions.keys()]).toEqual(['reg:keep']);
    } finally {
      ledger.close();
    }
  });

  it('does not increment attemptCount on untouched sibling findings when a batch makes empirical progress, while still penalizing false resolvedFindingIds claims and zero-progress batches', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'capi', name: 'C-API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: [] },
    ];
    const baseGate = (findings: GateResult['findings']): GateResult => ({
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: findings.length === 0,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings,
    });
    const f1 = { id: 'capi:f1', severity: 'critical' as const, category: 'missing-export', filePath: 'crates/capi/src/lib.rs', line: 10, message: 'export 1 missing' };
    const f2 = { id: 'capi:f2', severity: 'critical' as const, category: 'missing-export', filePath: 'crates/capi/src/lib.rs', line: 20, message: 'export 2 missing' };
    const f3 = { id: 'capi:f3', severity: 'critical' as const, category: 'missing-export', filePath: 'crates/capi/src/lib.rs', line: 30, message: 'export 3 missing' };

    // Round 1: seed 3 findings in queue
    const r1 = reconcileStage4FindingQueue({
      scopeLabel: 'verified',
      generation: 0,
      round: 1,
      existingRecords: [],
      roundResults: [baseGate([f1, f2, f3])],
      units,
      evaluatedThisRound: true,
      maxAttemptsPerFinding: 3,
    });
    expect(r1.activeRecords.map((r) => r.attemptCount)).toEqual([0, 0, 0]);

    // Round 2: worker fixed f1, falsely claimed f2 resolved, and left f3 untouched ->
    // f1 cleared, f2 increments to 1 (false claim), f3 stays at 0 (productive batch progress!)
    const r2 = reconcileStage4FindingQueue({
      scopeLabel: 'verified',
      generation: 0,
      round: 2,
      existingRecords: r1.records,
      roundResults: [baseGate([f2, f3])],
      units,
      attemptedBatches: [
        {
          assignedFindingIds: new Set(['capi:f1', 'capi:f2', 'capi:f3']),
          claimedResolvedIds: new Set(['capi:f1', 'capi:f2']),
        },
      ],
      evaluatedThisRound: true,
      maxAttemptsPerFinding: 3,
    });
    const byId2 = new Map(r2.activeRecords.map((r) => [r.findingId, r]));
    expect(byId2.get('capi:f2')?.attemptCount).toBe(1);
    expect(byId2.get('capi:f3')?.attemptCount).toBe(0);
    expect(byId2.get('capi:f3')?.forceSerial).toBe(false);

    // Round 3: worker made ZERO progress on [f2, f3] -> BOTH increment (f2 -> 2 escalates to serial, f3 -> 1)
    const r3 = reconcileStage4FindingQueue({
      scopeLabel: 'verified',
      generation: 0,
      round: 3,
      existingRecords: r2.records,
      roundResults: [baseGate([f2, f3])],
      units,
      attemptedBatches: [{ assignedFindingIds: new Set(['capi:f2', 'capi:f3']) }],
      evaluatedThisRound: true,
      maxAttemptsPerFinding: 3,
    });
    const byId3 = new Map(r3.activeRecords.map((r) => [r.findingId, r]));
    expect(byId3.get('capi:f2')?.attemptCount).toBe(2);
    expect(byId3.get('capi:f2')?.forceSerial).toBe(true);
    expect(byId3.get('capi:f3')?.attemptCount).toBe(1);
  });

  it('allows the Stage 4 full-workspace serial resolver to commit updated Cargo.lock without reverting it', async () => {
    const root = await makeTempDir('serial-cargo-lock-update');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-serial-lockfile',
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
        maxStage4Rounds: 4,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    let serialCalls = 0;
    const handler = makeStandardAgentHandler(units, {
      auditor: async (req) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'stage3 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        expect(req.prompt).toContain('auto-generated root lockfiles');
        const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf-8').catch(() => '');
        if (!lock.includes('LOCKFILE_SYNCED')) {
          return {
            json: {
              status: 'completed',
              summary: 'Cargo.lock missing path dependency entry',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['Cargo.lock'], checkedSymbols: [] },
              findings: [
                {
                  id: 'build-profile:Cargo.lock:deps',
                  severity: 'critical',
                  category: 'build-profile',
                  filePath: 'Cargo.lock',
                  line: 1,
                  message: 'Cargo.lock omits workspace path dependency',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'audit clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.lock'], checkedSymbols: [] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        serialCalls += 1;
        await writeTargetFile(req.cwd, 'Cargo.lock', '# LOCKFILE_SYNCED\nversion = 4\n');
        return {
          json: {
            status: 'completed',
            summary: 'Regenerated Cargo.lock for workspace path deps',
            resolvedFindingIds: ['build-profile:Cargo.lock:deps'],
            unresolvedFindingIds: [],
            modifiedFiles: ['Cargo.lock'],
          },
        };
      },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-serial-lockfile',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(serialCalls).toBe(1);
  });
});
