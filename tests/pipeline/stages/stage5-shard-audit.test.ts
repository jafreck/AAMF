import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { awaitSignal } from '../../helpers/test-signals.js';
import { AgentLauncher } from '../../../src/agents/index.js';
import { PromptAssembler } from '../../../src/agents/prompt-assembler.js';
import { AamfRuntime, createStage5CrossUnitAuditState, runShardedCrossUnitAudit, type PipelineContext } from '../../../src/pipeline/index.js';
import { parseMigrationSpec, type CompilationUnitSpec, type MigrationSpec, type ObligationRecord } from '../../../src/spec/index.js';
import { hydrateStage5AuditState, runStage5ObligationVerdicts, serializeStage5AuditState } from '../../../src/pipeline/stages/stage5/audit.js';
import { buildStage5ObligationVerdictItem } from '../../../src/pipeline/stages/stage5/audit-verdicts.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { ScriptedMigrationIO } from '../../helpers/scripted-migration-io.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from '../../helpers/test-resources.js';
import { createMockSandbox, MockBackendAdapter, makePlan, makeMinimalSpec } from '../../helpers/shard-audit-fixtures.js';
import { extractStage5ObligationIds } from '../../helpers/stage4-5-harness.js';
import { waveSourceIndex } from '../../helpers/stage4-waves-harness.js';

const resources = createTestResources();
const fakeWs = createKeyedFakeWorkspace();
const makeTempDir = (label: string) =>
  resources.directory('memory', `stage4-audit-${label}`);
afterAll(async () => {
  fakeWs.clear();
  await resources.cleanup();
});

describe.concurrent('Stage 5 sharded audit orchestration', () => {

  // ─── 2. End-to-End Stage 4 Runtime Convergence Tests ───────────────────────

  it('runs sharded seam audits in parallel, skips clean untouched shards, invalidates watched dependency shards, injects oracle note, and converges past moving-goalpost findings after freeze', async () => {
    const root = await makeTempDir('e2e-sharded-freeze');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/api.c'), 'int public_entry(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      {
        id: 'engine',
        name: 'Engine',
        targetPath: 'crates/engine',
        sourceFiles: ['src/engine.c'],
        dependsOn: ['leaf-a', 'leaf-b'],
      },
      {
        id: 'public-api',
        name: 'Public API',
        targetPath: 'crates/public-api',
        sourceFiles: ['src/api.c'],
        dependsOn: ['engine'],
        isPublicBoundary: true,
        externalContract: 'include/public_api.h',
      },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-sharded-freeze-e2e',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitBoundaryCheck: 'mock-boundary-check {unit}' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      verification: {
        sampleRate: 0,
        maxConvergenceRounds: 4,
        stage4ParallelWidth: 1,
        // 4 units (< 10) -> auto freezeAfterSweeps === 1
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir },
    });

    const shardAuditCalls = new Map<string, number>();
    const shardPromptsWithOracleNote: string[] = [];
    let resolverCalls = 0;

    const sandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '4-unit DAG',
              units,
              boundaryContracts: [],
              cycleBreaks: [],
              charter: '# Cross-Cutting Contract Charter\n\nUse Result error handling and forbid unsafe.',
              patterns: '# Shared Patterns\n\nWorkspace layout with unit tests.',
            },
          };
        }

        if (req.role === 'implementer') {
          const unitId = req.unitId ?? 'leaf-a';
          const file = `crates/${unitId}/src/impl_${unitId.replace('-', '_')}.rs`;
          await writeTargetFile(req.cwd, file, `pub fn run_${unitId.replace('-', '_')}() -> i32 { 1 }\n`);
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? `${unitId}-t01`,
              summary: `Implemented ${unitId}`,
              outputFiles: [file],
            },
          };
        }

        if (req.role === 'auditor') {
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return {
              json: {
                status: 'completed',
                summary: 'Stage 3 unit audit ok',
                coverage: { checkedFiles: ['crates/leaf-a/src/lib.rs'], checkedSymbols: ['run'] },
                findings: [],
              },
            };
          }

          if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
            // Diff-anchored confirmation: confirm f0-engine-wire fixed and try an out-of-diff pre-existing finding -> MUST be dropped!
            return {
              json: {
                status: 'completed',
                summary: 'Confirmed f0-engine-wire fixed',
                coverage: {
                  checkedFiles: ['crates/engine/src/impl_engine.rs'],
                  checkedSymbols: ['run_engine'],
                },
                verdicts: [
                  {
                    findingId: 'f0-engine-wire',
                    status: 'confirmed-fixed',
                    evidence: 'Engine host wired in crates/engine/src/impl_engine.rs',
                  },
                ],
                findings: [
                  {
                    id: 'out-of-diff-preexisting',
                    severity: 'major',
                    category: 'tests',
                    filePath: 'crates/public-api/src/lib.rs',
                    repairPaths: ['crates/public-api/src/lib.rs'],
                    message: 'Out-of-diff nit that confirmation must drop',
                  },
                ],
              },
            };
          }

          const shardMatch = /Shard `([^`]+)`/.exec(req.prompt);
          const shardLabel = shardMatch?.[1] ?? 'unknown';
          const count = (shardAuditCalls.get(shardLabel) ?? 0) + 1;
          shardAuditCalls.set(shardLabel, count);

          if (req.prompt.includes('The external verification and differential oracle suite has already PASSED')) {
            shardPromptsWithOracleNote.push(shardLabel);
          }

          if (shardLabel === 'integrator:engine') {
            if (count === 1) {
              // Pass 1 discovery: report 1 real seam finding
              return {
                json: {
                  status: 'completed',
                  summary: 'Engine host seam incomplete',
                  coverage: {
                    checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'],
                    checkedSymbols: ['run_engine'],
                  },
                  findings: [
                    {
                      id: 'f0-engine-wire',
                      severity: 'major',
                      category: 'unwired-integration',
                      filePath: 'crates/engine/src/impl_engine.rs',
                      repairPaths: ['crates/engine/src/impl_engine.rs'],
                      message: 'Engine must call leaf_a and leaf_b hosts',
                    },
                  ],
                },
              };
            }
            // Pass 2 discovery on invalidated engine shard: clean
            return {
              json: {
                status: 'completed',
                summary: 'Engine seam clean on pass 2',
                coverage: {
                  checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'],
                  checkedSymbols: ['run_engine'],
                },
                findings: [],
              },
            };
          }

          return {
            json: {
              status: 'completed',
              summary: `Shard ${shardLabel} passed`,
              coverage: {
                checkedFiles: req.unitId ? ['crates/public-api/src/impl_public_api.rs', 'crates/public-api/src/lib.rs'] : ['Cargo.toml'],
                checkedSymbols: ['check'],
              },
              findings: [],
            },
          };
        }

        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            'pub fn run_engine() -> i32 { 42 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Wired engine host cleanly',
              resolvedFindingIds: ['f0-engine-wire'],
              unresolvedFindingIds: [],
            },
          };
        }

        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 0, stdout: 'oracle passed\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-sharded-freeze-e2e',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: waveSourceIndex([
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
        { path: 'src/api.c', symbolName: 'public_entry' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCalls).toBe(1);

    // Leaf units were never audited as dedicated Stage 4 shards.
    expect(shardAuditCalls.has('leaf-a')).toBe(false);
    expect(shardAuditCalls.has('leaf-b')).toBe(false);
    // workspace-seam ran on Round 1 and was SKIPPED on Round 2 (clean & untouched)!
    expect(shardAuditCalls.get('workspace-seam')).toBe(1);
    // integrator:engine ran on Pass 1 (discovered f0) + Pass 2 (after confirmation dropped out-of-diff nit -> passed!)
    expect(shardAuditCalls.get('integrator:engine')).toBe(2);
    // public-boundary:public-api ran on Round 1 (clean) AND re-ran on Round 2 because its direct dependency `crates/engine` changed!
    expect(shardAuditCalls.get('public-boundary:public-api')).toBe(2);

    // Every executed shard prompt received the oracle-aware note
    expect(shardPromptsWithOracleNote).toHaveLength(5);

    // Ledger recorded aggregated `verified-cross-unit-audit` gate results (Pass 1 failed + synthesized final passing) AND `stage5-audit-shard` spans
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const generation = ledger.getRunMeta()?.generation ?? 0;
      const auditGates = ledger
        .listGateResults({ generation, scopeId: 'verified' })
        .filter((g) => g.gateName === 'verified-cross-unit-audit');
      const actualAudits = auditGates.filter(g => g.verificationId);
      expect(actualAudits).toMatchObject([
        { passed: false, roundSpanId: expect.any(String) },
        { passed: true, roundSpanId: expect.any(String) },
      ]);
      const activities = ledger.listSpans({ generation, stage: 5 });
      for (const audit of actualAudits) {
        expect(activities.find(activity => activity.spanId === audit.spanId)?.roundSpanId).toBe(audit.roundSpanId);
        expect(activities.find(activity => activity.spanId === audit.roundSpanId)?.kind).toBe('stage5-round');
        expect(ledger.listVerifications(generation).find(execution => execution.id === audit.verificationId)?.roundSpanId).toBe(audit.roundSpanId);
      }
      const finalGate = auditGates.find(g => g.decisionKind === 'assurance' && g.passed)!;
      expect(finalGate.treeOid).toBe(res.stage5?.verifiedTree);

      const finalShards = finalGate.evidence?.['shards'] as Array<Record<string, unknown>>;
      expect(finalShards.map((s) => `${String(s['id'])}:${String(s['passed'])}`)).toEqual([
        'public-boundary:public-api:true',
        'integrator:engine:true',
        'workspace-seam:true',
      ]);

      const shardSpans = ledger
        .listSpans({ generation, stage: 5 })
        .filter((sp) => sp.kind === 'stage5-audit-shard');
      expect(shardSpans).toHaveLength(5);
    } finally {
      ledger.close();
    }
  });

  it('rechecks invalidated shards on the second discovery pass and retries a transient auditor error', async () => {
    const root = await makeTempDir('e2e-transient-and-pass2');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      {
        id: 'engine',
        name: 'Engine',
        targetPath: 'crates/engine',
        sourceFiles: ['src/engine.c'],
        dependsOn: ['leaf-a', 'leaf-b'],
      },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-transient-and-pass2',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: {
        sampleRate: 0,
        maxConvergenceRounds: 5,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir },
    });

    let engineAuditorInvocations = 0;
    let workspaceAuditorInvocations = 0;
    let confirmInvocations = 0;
    const resolverPrompts: string[] = [];

    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: '3-unit DAG',
            units,
            boundaryContracts: [],
            cycleBreaks: [],
            charter: '# Cross-Cutting Contract Charter\n\nUse Result error handling and forbid unsafe.',
            patterns: '# Shared Patterns\n\nWorkspace layout with unit tests.',
          },
        };
      }

      if (req.role === 'implementer') {
        const unitId = req.unitId ?? 'leaf-a';
        const file = `crates/${unitId}/src/impl_${unitId.replace('-', '_')}.rs`;
        await writeTargetFile(req.cwd, file, `pub fn run_${unitId.replace('-', '_')}() -> i32 { 1 }\n`);
        return {
          json: {
            status: 'completed',
            taskId: req.taskId ?? `${unitId}-t01`,
            summary: `Impl ${unitId}`,
            outputFiles: [file],
          },
        };
      }

      if (req.role === 'auditor') {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 ok',
              coverage: { checkedFiles: ['crates/leaf-a/src/lib.rs'], checkedSymbols: ['run'] },
              findings: [],
            },
          };
        }

        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          confirmInvocations += 1;
          const findingId = confirmInvocations === 1 ? 'f0-wire' : 'f2-structural-export';
          return {
            json: {
              status: 'completed',
              summary: `Confirmed ${findingId}`,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
              findings: [],
              verdicts: [{ findingId, status: 'confirmed-fixed', evidence: 'Verified in live tree' }],
            },
          };
        }

        if (req.prompt.includes('Shard `workspace-seam`')) {
          workspaceAuditorInvocations += 1;
          return {
            json: {
              status: 'completed',
              summary: 'workspace seam ok',
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['workspace'] },
              findings: [],
            },
          };
        }

        // `integrator:engine` shard
        engineAuditorInvocations += 1;
        if (engineAuditorInvocations === 1) {
          // Transient CLI error on first try -> MUST be retried once without aborting Stage 5!
          return { failExit: 1, stderr: 'transient provider timeout' };
        }
        if (engineAuditorInvocations === 2) {
          return {
            json: {
              status: 'completed',
              summary: 'Found f0-wire',
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'], checkedSymbols: ['run_engine'] },
              findings: [
                {
                  id: 'f0-wire',
                  severity: 'major',
                  category: 'unwired-integration',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  repairPaths: ['crates/engine/src/impl_engine.rs'],
                  message: 'Missing host integration',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Pass 2 finding',
            coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'], checkedSymbols: ['run_engine'] },
            findings: [
              {
                id: 'f2-structural-export',
                severity: 'major',
                category: 'missing-export',
                filePath: 'crates/engine/src/impl_engine.rs',
                repairPaths: ['crates/engine/src/impl_engine.rs'],
                message: 'Missing public re-export for engine API',
              },
            ],
          },
        };
      }

      if (req.role === 'resolver') {
        resolverPrompts.push(req.prompt);
        const editNum = resolverPrompts.length;
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          `pub fn run_engine() -> i32 { ${editNum + 10} }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Resolver fix ${editNum}`,
            resolvedFindingIds: editNum === 1 ? ['f0-wire'] : ['f2-structural-export'],
            unresolvedFindingIds: [],
          },
        };
      }

      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-transient-and-pass2',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: waveSourceIndex([
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(workspaceAuditorInvocations).toBe(1);
    expect(engineAuditorInvocations).toBe(3);
    expect(confirmInvocations).toBe(2);
    expect(resolverPrompts).toHaveLength(2);
    expect(resolverPrompts[1]).toContain('Missing public re-export for engine API');
  });

  // ─── 3. Direct Unit/Integration Regression Tests for Edge Cases ───────────

  const directAuditLedgers: RunLedger[] = [];
  afterAll(() => directAuditLedgers.forEach(ledger => ledger.close()));
  function makeDirectAuditContext(options: {
    readonly spec: MigrationSpec;
    readonly signal?: AbortSignal;
    readonly obligations?: () => readonly ObligationRecord[];
    readonly onLaunch: (req: {
      readonly unitId?: string;
      readonly attempt: number;
      readonly prompt: string;
    }) => Promise<
      | { readonly ok: true; readonly output: Record<string, unknown> }
      | { readonly ok: false; readonly errorKind: string; readonly error: string }
    >;
    readonly onLeaseRelease?: () => void;
    readonly onSpanStart?: (kind: string, label?: string) => string;
    readonly onSpanEnd?: (spanId: string, status: string) => void;
    readonly diffTrees?: (fromTree: string, toTree: string) => Promise<readonly { path: string }[]>;
    readonly diffTreesPatch?: (fromTree: string, toTree: string) => Promise<string>;
    readonly onLogInfo?: (msg: string) => void;
  }): PipelineContext {
    let spanCounter = 0;
    const ledger = new RunLedger(':memory:');
    ledger.initRun({ runId: 'direct-audit', planHash: 'plan', activeCommit: 'commit' });
    directAuditLedgers.push(ledger);
    return {
      spec: options.spec,
      ledger,
      getGeneration: () => 0,
      ...(options.signal ? { signal: options.signal } : {}),
      logger: {
        info: (msg: string) => options.onLogInfo?.(msg),
        warn: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
      progress: { notify: () => undefined },
      obligationLedger: { list: () => options.obligations?.() ?? [] },
      getMcpServers: () => ({}),
      gitRepo: {
        diffTrees: options.diffTrees ?? (async () => []),
        diffTreesPatch: options.diffTreesPatch ?? (async () => ''),
      },
      withSpan: async <T>(
        spanInput: { kind: string; label?: string },
        fn: (spanId: string) => Promise<T>,
      ): Promise<T> => {
        const spanId = options.onSpanStart
          ? options.onSpanStart(spanInput.kind, spanInput.label)
          : `span-${++spanCounter}`;
        let status = 'ok';
        try {
          return await fn(spanId);
        } catch (err) {
          status = 'error';
          throw err;
        } finally {
          options.onSpanEnd?.(spanId, status);
        }
      },
      worktreePool: {
        acquire: async () => ({
          path: '/mock/worktree',
          release: async () => {
            options.onLeaseRelease?.();
          },
        }),
      },
      promptAssembler: {
        assemble: async (req: {
          jobDirectives?: Record<string, string>;
          taskContext?: { extraSections?: Record<string, string>; requiredSections?: Record<string, string> };
        }) => ({
          combinedPrompt: JSON.stringify({
            ...req.jobDirectives, ...req.taskContext?.requiredSections, ...req.taskContext?.extraSections,
          }),
        }),
      },
      launcher: {
        launch: async (req: { unitId?: string; attempt: number; prompt: { combinedPrompt: string } }) =>
          options.onLaunch({
            ...(req.unitId ? { unitId: req.unitId } : {}),
            attempt: req.attempt,
            prompt: req.prompt.combinedPrompt,
          }),
      },
    } as unknown as PipelineContext;
  }

  it('rejects a Stage 5 API-only report rather than certifying an undispatched request', async () => {
    const spec = makeMinimalSpec();
    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async () => ({ ok: true, output: {
        status: 'completed', summary: 'Needs another API', findings: [],
        coverage: { checkedFiles: ['src/api.rs'], checkedSymbols: [] },
        apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'Missing API', proposedApi: 'fn read()' },
      } }),
    });
    const result = await runShardedCrossUnitAudit({
      ctx, auditState: createStage5CrossUnitAuditState({ spec, routedAuditObs: [] }),
      commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), scopeLabel: 'verified', operatorOraclePassed: true, attempt: 1,
    });
    expect(result.passed).toBe(false);
    expect(result.findings[0]?.message).toContain('cannot dispatch API changes');
  });

  it('only reruns the focused job for a new or failed verdict on a clean discovery tree', async () => {
    const spec = makeMinimalSpec();
    const createState = () => createStage5CrossUnitAuditState({ spec, routedAuditObs: [] });
    const obligation: ObligationRecord = {
      id: 'entry-point:src/main.c', kind: 'entry-point', status: 'open', subject: 'src/main.c',
    };
    const obligations: ObligationRecord[] = [];
    const treeOid = 'b'.repeat(40);
    const auditState = createState();
    const calls: string[] = [];
    let duplicate = true;
    const ctx = makeDirectAuditContext({
      spec,
      obligations: () => obligations,
      onLaunch: async ({ prompt }) => {
        const discovery = prompt.includes('Cross-Unit Final Audit Scope');
        calls.push(discovery ? 'discovery' : 'verdict');
        if (discovery) expect(prompt).not.toContain(obligation.id);
        else {
          expect(prompt).toContain(obligation.id);
          expect(prompt).toContain(treeOid);
          expect(prompt).toContain('Mapped upstream references: src/main.c');
        }
        const verdict = { findingId: obligation.id, status: 'confirmed-fixed', evidence: 'Entry point wired in src/main.rs' };
        return { ok: true, output: {
          status: 'completed', summary: 'Test audit',
          coverage: { checkedFiles: [discovery ? 'Cargo.toml' : 'src/main.rs'], checkedSymbols: [] }, findings: [],
          ...(discovery ? {} : { verdicts: duplicate ? [verdict, verdict] : [verdict] }),
        } };
      },
    });
    const inputs = { ctx, auditState, commitOid: 'a'.repeat(40), treeOid, scopeLabel: 'verified', operatorOraclePassed: true };
    await expect(runShardedCrossUnitAudit({ ...inputs, attempt: 1 })).resolves.toMatchObject({ passed: true });
    expect(calls).toEqual(['discovery']);

    obligations.push(obligation);
    await expect(runShardedCrossUnitAudit({ ...inputs, attempt: 2 })).resolves.toMatchObject({
      passed: false, evidence: { auditorInvocationFailed: true },
      findings: [{ message: expect.stringContaining(`Missing or inconsistent obligation verdict for ${obligation.id}`) }],
    });
    duplicate = false;
    await expect(runShardedCrossUnitAudit({ ...inputs, attempt: 3 })).resolves.toMatchObject({
      passed: true, evidence: { checkedFiles: ['Cargo.toml', 'src/main.rs'] },
    });

    const restored = createState();
    const snapshot = serializeStage5AuditState(auditState);
    expect(snapshot[0]?.obligationVerdicts?.[obligation.id]).toMatchObject({ treeOid, status: 'confirmed-fixed' });
    hydrateStage5AuditState(restored, snapshot);
    await expect(runShardedCrossUnitAudit({ ...inputs, auditState: restored, attempt: 4 })).resolves.toMatchObject({
      passed: true, evidence: { checkedFiles: ['Cargo.toml', 'src/main.rs'], activeShardCount: 0 },
    });
    expect(calls).toEqual(['discovery', 'verdict', 'verdict', 'verdict']);
  });

  it('resolves debt from its stored Git path and frozen ownership, never from the displayed subject', async () => {
    const ctx = makeDirectAuditContext({ spec: makeMinimalSpec(), onLaunch: async () => { throw new Error('unexpected launch'); } });
    const plan = makePlan([]);
    const targetPath = 'src/dir: special';
    for (const [id, ownedPath] of [['parent', 'src'], ['child', `${targetPath}/lib.rs`], ['other', 'src2']] as const) {
      plan.tasks.push({
        id, unitId: 'api', name: id, description: '', ownedPaths: [ownedPath], sourceFiles: [`${id}.c`],
        sourceRanges: [{ filePath: `${id}.c`, startLine: 1, endLine: 10 }],
        dependsOn: [], symbolNames: [], difficulty: 'low', estimatedLines: 10, acceptanceCriteria: [],
      });
    }
    const store = ctx.ledger.obligationStore();
    store.edit(0, draft => draft.seed([
      { id: 'routed', kind: 'audit-debt', targetPath, subject: '[parity] src2: text is not a path' },
      { id: 'unscoped', kind: 'audit-debt', subject: 'src2: not an assignment' },
    ]));
    const input = { ...ctx, frozenPlan: plan };
    await expect(buildStage5ObligationVerdictItem(input, store.get('routed')!)).resolves.toMatchObject({
      targetPaths: ['src', targetPath, `${targetPath}/lib.rs`], sourceRefs: ['child.c:1-10', 'parent.c:1-10'],
    });
    await expect(buildStage5ObligationVerdictItem(input, store.get('unscoped')!)).resolves.toMatchObject({
      targetPaths: [], sourceRefs: [],
    });
  });

  it('launches one verdict per exact obligation across split shards and leaves discovery and explicit routes intact', async () => {
    const spec = makeMinimalSpec({ buildProfiles: [{ name: 'default', defines: [] }] });
    const plan = makePlan([
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: [], dependsOn: [], isPublicBoundary: true },
      { id: 'leaf', name: 'Leaf', targetPath: 'crates/leaf', sourceFiles: [], dependsOn: ['api'] },
    ]);
    const files = ['a', 'b', 'c'].map((name) => ({ path: `crates/api/${name}/lib.rs`, estimatedLines: 16_000 }));
    const routed: ObligationRecord = {
      id: 'routed-audit:api:evidence', kind: 'audit-debt', status: 'open', unitId: 'api',
      targetPath: files[1]!.path, subject: 'Check exact routed evidence',
    };
    const records: ObligationRecord[] = [
      { id: 'build-profile:default', kind: 'build-profile', status: 'open', subject: 'default' },
      { id: 'boundary-contract:workspace', kind: 'boundary-contract', status: 'open', subject: 'workspace contract' },
      { id: 'boundary-contract:api', kind: 'boundary-contract', status: 'open', subject: 'unit contract', unitId: 'api' },
      { id: 'entry-point:leaf', kind: 'entry-point', status: 'open', subject: 'src/leaf.c', unitId: 'leaf' },
      ...Array.from({ length: 60 }, (_, i): ObligationRecord => ({
        id: `non-code-asset:${i}`, kind: 'non-code-asset', status: 'open', subject: `asset-${i}`,
      })),
    ];
    const auditState = createStage5CrossUnitAuditState({
      plan, spec, routedAuditObs: [routed], unitAuditFiles: new Map([['api', files]]),
    });
    const discovery: string[] = [];
    const assigned: string[][] = [];
    const treeOid = 'e'.repeat(40);
    const ctx = makeDirectAuditContext({
      spec,
      obligations: () => records,
      onLaunch: async ({ prompt }) => {
        const headers = JSON.parse(prompt) as Record<string, string>;
        const isDiscovery = headers['Cross-Unit Final Audit Scope'] !== undefined;
        const ids = [...(headers['Assigned Obligation Records']?.matchAll(/^- `([^`\n]+)` \(/gm) ?? [])].map((m) => m[1]!);
        const file = 'Cargo.toml';
        if (isDiscovery) {
          expect(ids).toEqual([]);
          discovery.push(headers['Cross-Unit Final Audit Scope']!);
        } else {
          assigned.push(ids);
        }
        return { ok: true, output: {
          status: 'completed', summary: 'Test audit', findings: [],
          coverage: { checkedFiles: [file, ...files.map(({ path }) => path)], checkedSymbols: [] },
          ...(isDiscovery ? {} : { verdicts: ids.map((findingId) => ({
            findingId, status: 'confirmed-fixed', evidence: `Verified ${findingId === routed.id ? routed.targetPath : file}`,
          })) }),
        } };
      },
    });
    const inputs = { ctx, auditState, commitOid: 'a'.repeat(40), treeOid, scopeLabel: 'verified', operatorOraclePassed: true };
    await expect(runShardedCrossUnitAudit({ ...inputs, attempt: 1 })).resolves.toMatchObject({ passed: true });
    expect(new Set(discovery).size).toBe(4);
    expect(discovery).toHaveLength(4);
    expect(assigned.map((ids) => ids.length).sort((a, b) => a - b)).toEqual([1, 1, 3, 60]);
    expect(assigned.flat().sort()).toEqual([...records, routed].map(({ id }) => id).sort());
    const snapshots = serializeStage5AuditState(auditState);
    const owners = new Map(snapshots.flatMap((snap) => Object.keys(snap.obligationVerdicts ?? {}).map((id) => [id, snap.shardId])));
    expect(owners.get(routed.id)).toBe(auditState.shards.find((shard) => shard.assignedFiles?.includes(files[1]!.path))?.id);
    expect(owners.get('boundary-contract:api')).toBe('public-boundary:api:s1');
    for (const id of ['build-profile:default', 'boundary-contract:workspace', 'entry-point:leaf']) {
      expect(owners.get(id)).toBe('workspace-seam');
    }
    await expect(runShardedCrossUnitAudit({ ...inputs, attempt: 2 })).resolves.toMatchObject({ passed: true });
    expect(discovery).toHaveLength(4);
    expect(assigned).toHaveLength(4);
  });

  it('keeps actionable discovery findings when a routed verdict is missing, and routes exact-ID incomplete verdicts to repair', async () => {
    const spec = makeMinimalSpec();
    const routed: ObligationRecord = {
      id: 'routed-audit:workspace:missing-wire', kind: 'audit-debt', status: 'open', targetPath: 'src/wire.rs', subject: 'Missing wiring',
    };
    const seamFinding = {
      id: 'missing-export:src/api.rs:api', severity: 'major', category: 'missing-export', message: 'New seam defect',
      filePath: 'src/api.rs', repairPaths: ['src/api.rs'],
    };
    const routedFinding = {
      id: routed.id, severity: 'major', category: 'unwired-integration', message: 'Missing wiring',
      filePath: 'src/wire.rs', repairPaths: ['src/wire.rs'],
    };
    let omitVerdict = true;
    const ctx = makeDirectAuditContext({
      spec,
      obligations: () => [routed],
      onLaunch: async ({ prompt }) => {
        const discovery = prompt.includes('Cross-Unit Final Audit Scope');
        return { ok: true, output: {
          status: 'completed', summary: 'Audit found defects',
          coverage: { checkedFiles: [discovery ? 'src/api.rs' : 'src/wire.rs'], checkedSymbols: [] },
          findings: discovery ? [seamFinding] : [routedFinding],
          ...(!discovery && !omitVerdict
            ? { verdicts: [{ findingId: routed.id, status: 'incomplete', evidence: 'Wire missing in src/wire.rs' }] }
            : {}),
        } };
      },
    });
    const run = () => runShardedCrossUnitAudit({
      ctx, auditState: createStage5CrossUnitAuditState({ spec, routedAuditObs: [routed] }),
      commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), scopeLabel: 'verified', operatorOraclePassed: true, attempt: 1,
    });
    const rejected = await run();
    expect(rejected.evidence?.auditorInvocationFailed).toBe(true);
    expect(rejected.findings.map((f) => f.id)).toEqual([seamFinding.id, 'verified-cross-unit-audit:error']);
    omitVerdict = false;
    const actionable = await run();
    expect(actionable.passed).toBe(false);
    expect(actionable.evidence?.auditorInvocationFailed).toBeUndefined();
    expect(actionable.findings).toEqual([routedFinding, seamFinding]);
  });

  it.each(['other.rs', 'src/api.rs.bak', '::other'])('rejects a mapped verdict citing only %s despite batch coverage', async citation => {
    const ctx = makeDirectAuditContext({
      spec: makeMinimalSpec(),
      onLaunch: async () => ({ ok: true, output: {
        status: 'completed', summary: 'Inspected both files', findings: [],
        coverage: { checkedFiles: ['src/api.rs', 'other.rs', 'src/api.rs.bak'], checkedSymbols: ['other'] },
        verdicts: [{ findingId: 'entry', status: 'confirmed-fixed', evidence: `Implemented in ${citation}` }],
      } }),
    });
    const outcome = await runStage5ObligationVerdicts({
      ctx, treeOid: 'a'.repeat(40), leasePath: '/mock/worktree', attempt: 1, generation: 0, scope: 'verified:obligation-verdict',
      items: [{
        obligation: { id: 'entry', kind: 'entry-point', subject: 'src/api.c', status: 'open' },
        targetPaths: ['src/api.rs'],
      }],
    });
    expect(outcome.errors).toEqual([expect.stringContaining('Missing or inconsistent obligation verdict for entry')]);
    expect(outcome.verdicts.size).toBe(0);
  });

  it('splits focused work at the prompt byte limit without dropping assigned context', async () => {
    const spec = makeMinimalSpec();
    const treeOid = 'b'.repeat(40);
    const ids = ['one', 'two'].map((name) => `entry-point:src/${name}.c`);
    const calls: string[][] = [];
    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async ({ prompt }) => {
        const assigned = extractStage5ObligationIds(prompt);
        calls.push(assigned);
        const name = assigned[0]?.split('/')[1]?.split('.')[0];
        const checked = `src/${name}.rs`;
        expect(prompt).toContain(`src/${name}.c:3-7`);
        expect(prompt).toContain(`end of context for ${name}`);
        return { ok: true, output: {
          status: 'completed', summary: 'Focused review complete', findings: [],
          coverage: { checkedFiles: [checked], checkedSymbols: [] },
          verdicts: assigned.map((findingId) => ({ findingId, status: 'confirmed-fixed', evidence: `Verified ${checked}` })),
        } };
      },
    });
    const outcome = await runStage5ObligationVerdicts({
      ctx: { ...ctx, promptAssembler: new PromptAssembler(spec, { maxDynamicBytes: 1_900 }) },
      treeOid, leasePath: '/mock/worktree', attempt: 1, generation: 0, scope: 'verified:obligation-verdict',
      items: ids.map((id, i) => {
        const name = i === 0 ? 'one' : 'two';
        return {
          obligation: { id, kind: 'entry-point', subject: `src/${name}.c`, status: 'open' },
          targetPaths: [`src/${name}.rs`], requiredCheckedFiles: [`src/${name}.rs`], sourceRefs: [`src/${name}.c:3-7`],
          context: `${'Scoped evidence. '.repeat(43)}end of context for ${name}`,
        };
      }),
    });
    expect(outcome.errors).toEqual([]);
    expect(calls).toEqual([[ids[0]], [ids[1]]]);
    expect([...outcome.verdicts.keys()]).toEqual(ids);
  });

  it('retries and then rejects manifest-only coverage of explicitly assigned production files', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf', name: 'Leaf', targetPath: 'leaf', sourceFiles: ['leaf.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'api', sourceFiles: ['api.c'], dependsOn: ['leaf'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({
      plan: makePlan(units), spec, routedAuditObs: [],
      unitAuditFiles: new Map([['api', ['one', 'two'].map((name) => ({ path: `api/${name}.rs`, estimatedLines: 12_000 }))]]),
    });
    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async () => ({ ok: true, output: {
        status: 'completed', summary: 'Manifest only',
        coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: [] }, findings: [],
      } }),
    });
    const result = await runShardedCrossUnitAudit({
      ctx, commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), scopeLabel: 'verified',
      auditState, operatorOraclePassed: true, attempt: 1,
    });
    expect(result.passed).toBe(false);
    expect(result.findings.map((f) => f.message)).toEqual([
      expect.stringContaining('api/one.rs'), expect.stringContaining('api/two.rs'),
    ]);
  });

  it('fails closed on unrecovered single-shard crash after retry (auditorInvocationFailed + resets lastPassed) while sibling shards succeed', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    // Pre-seed api shard as previously clean to prove error resets lastPassed without mutating discoveryPassesRun
    const apiState = auditState.shardStates.get('public-boundary:api')!;
    apiState.lastPassed = true;
    apiState.discoveryPassesRun = 1;
    apiState.lastAuditedTree = '1'.repeat(40);

    const apiAttempts: number[] = [];
    let wsCalls = 0;
    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async () => [{ path: 'crates/api/src/lib.rs' }],
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          apiAttempts.push(req.attempt);
          return { ok: false, errorKind: 'cli', error: 'persistent provider failure' };
        }
        wsCalls += 1;
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'workspace ok',
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['workspace'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '2'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });

    expect(result.passed).toBe(false);
    expect(result.evidence?.['auditorInvocationFailed']).toBe(true);
    expect(apiAttempts).toEqual([1, 2]); // initial + 1 retry
    expect(wsCalls).toBe(1);
    // Api shard reset lastPassed to false while preserving discoveryPassesRun
    expect(apiState.lastPassed).toBe(false);
    expect(apiState.discoveryPassesRun).toBe(1);
    // Sibling workspace-seam shard succeeded cleanly
    expect(auditState.shardStates.get('workspace-seam')!.lastPassed).toBe(true);
    expect(result.findings.some((f) => f.category === 'audit-error')).toBe(true);
  });

  it('scripts a first-pass retry and Pass 2 separately when their attempt numbers coincide', async () => {
    const spec = makeMinimalSpec();
    const script = new ScriptedMigrationIO();
    const pass = (summary: string) => ({
      output: {
        status: 'completed' as const, summary, outputFiles: [],
        coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['core'] }, findings: [],
      },
    });
    const pass1Scope = 'verified:discovery:p1:r1:workspace:0';
    const pass2Scope = 'verified:discovery:p2:r2:workspace:0';
    script.agent('auditor', { stage: 5, scope: pass1Scope, attempt: 1 }, () => ({
      raw: '', result: { exitCode: 1, stderr: 'synthetic auditor failure' },
    }));
    script.agent('auditor', { stage: 5, scope: pass1Scope, attempt: 2 }, () => pass('First-pass retry'));
    script.agent('auditor', { stage: 5, scope: pass2Scope, attempt: 2 }, () => pass('Second-pass verification'));
    const ctx = {
      ...makeDirectAuditContext({
        spec,
        diffTrees: async () => [{ path: 'crates/core/src/lib.rs' }],
        onLaunch: async () => { throw new Error('Bypassed the scripted launcher'); },
      }),
      promptAssembler: new PromptAssembler(spec),
      launcher: new AgentLauncher({ spec, backend: script.backend, sandbox: script.sandbox }),
    };
    const auditState = createStage5CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const tree = 'b'.repeat(40);
    const inputs = { ctx, commitOid: 'a'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: true };
    await expect(runShardedCrossUnitAudit({
      ...inputs, treeOid: tree, attempt: 1, discoveryPass: 1,
    })).resolves.toMatchObject({ passed: true });
    await expect(runShardedCrossUnitAudit({
      ...inputs, treeOid: 'c'.repeat(40), attempt: 2, discoveryPass: 2, onlyInvalidatedSinceTree: tree,
    })).resolves.toMatchObject({ passed: true });
    expect(script.agentCalls.map(call => [call.dispatch?.scope, call.attempt])).toEqual([
      [pass1Scope, 1], [pass1Scope, 2], [pass2Scope, 2],
    ]);
    script.assertComplete();
  });

  it('bounds Stage 5 to four in-flight requests and preserves all evidence across 129 shards', async () => {
    const base = makeMinimalSpec();
    const spec = { ...base, agents: { ...base.agents, concurrency: 4 } };
    const units: CompilationUnitSpec[] = Array.from({ length: 128 }, (_, i) => ({
      id: `api-${i}`, name: `API ${i}`, isPublicBoundary: true, sourceFiles: [`api-${i}.c`],
      targetPath: `crates/api-${i}`, dependsOn: [],
    }));
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const firstWave = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const deadline = AbortSignal.timeout(8_000);
    const stop = () => {
      firstWave.reject(new Error('Stage 5 did not admit four concurrent shards'));
      release.resolve();
    };
    deadline.addEventListener('abort', stop, { once: true });
    const ctx = makeDirectAuditContext({
      spec,
      signal: deadline,
      onLaunch: async ({ unitId }) => {
        active++;
        peak = Math.max(active, peak);
        calls.push(unitId ?? 'workspace-seam');
        if (active >= spec.agents.concurrency) firstWave.resolve();
        try {
          await release.promise;
          return {
            ok: true, output: {
              status: 'completed', summary: 'Synthetic coverage',
              coverage: { checkedFiles: [unitId ? `crates/${unitId}/src/lib.rs` : 'Cargo.toml'], checkedSymbols: [] }, findings: [],
            },
          };
        } finally { active--; }
      },
    });
    const audit = runShardedCrossUnitAudit({
      ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified',
      auditState, operatorOraclePassed: true, attempt: 1,
    });
    try {
      await Promise.race([firstWave.promise, audit.then(() => { throw new Error('Audit finished before admission was observed'); })]);
      expect(calls).toHaveLength(4);
    } finally { release.resolve(); }
    try {
      const result = await audit;
      expect(result.passed).toBe(true);
      expect(peak).toBe(4);
      expect(calls).toHaveLength(129);
      expect(new Set(calls).size).toBe(129);
      expect(result.evidence?.shards).toHaveLength(129);
    } finally { deadline.removeEventListener('abort', stop); }
  });

  it('settles all in-flight shards and closes child spans before releasing worktree lease on cancellation, and aborts before retry launch', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const abortController = new AbortController();
    const events: string[] = [];
    const siblingStarted = Promise.withResolvers<void>();
    const cancelled = Promise.withResolvers<void>();
    const spanLabels = new Map<string, string>();
    let spanSeq = 0;

    const ctx = makeDirectAuditContext({
      spec,
      signal: abortController.signal,
      onSpanStart: (kind, label) => {
        const id = `sp-${++spanSeq}`;
        spanLabels.set(id, `${kind}:${label ?? id}`);
        return id;
      },
      onSpanEnd: (spanId) => {
        events.push(`span-end:${spanLabels.get(spanId)}`);
      },
      onLeaseRelease: () => {
        events.push('lease-release');
      },
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          await awaitSignal(siblingStarted.promise, 'the sibling shard before cancellation');
          abortController.abort();
          cancelled.resolve();
          return { ok: false, errorKind: 'cancelled', error: 'user aborted' };
        }
        siblingStarted.resolve();
        await awaitSignal(cancelled.promise, 'the API shard to cancel while holding the lease');
        events.push('sibling-settled');
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ok',
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
    });

    await expect(
      runShardedCrossUnitAudit({
        ctx,
        commitOid: 'c'.repeat(40),
        treeOid: '3'.repeat(40),
        scopeLabel: 'verified',
        auditState,
        operatorOraclePassed: false,
        attempt: 1,
      }),
    ).rejects.toThrow(/cancelled/i);

    const leaseIdx = events.indexOf('lease-release');
    const siblingIdx = events.indexOf('sibling-settled');
    const spanEndIndices = events.map((e, i) => (e.startsWith('span-end:stage5-audit-shard:') || e.startsWith('span-end:stage4-audit-shard:') ? i : -1)).filter((i) => i >= 0);
    expect(siblingIdx).toBeGreaterThanOrEqual(0);
    expect(leaseIdx).toBeGreaterThan(siblingIdx);
    expect(spanEndIndices).toHaveLength(2);
    expect(Math.max(...spanEndIndices)).toBeLessThan(leaseIdx);

    // Pre-aborted signal must bail BEFORE calling launcher.launch
    const preAborted = new AbortController();
    preAborted.abort();
    let launchesWhenAborted = 0;
    const abortedCtx = makeDirectAuditContext({
      spec,
      signal: preAborted.signal,
      onLaunch: async () => {
        launchesWhenAborted += 1;
        return { ok: true, output: { status: 'completed', summary: 'ok', passed: true, findings: [] } };
      },
    });
    const freshState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    await expect(
      runShardedCrossUnitAudit({
        ctx: abortedCtx,
        commitOid: 'c'.repeat(40),
        treeOid: '3'.repeat(40),
        scopeLabel: 'verified',
        auditState: freshState,
        operatorOraclePassed: false,
        attempt: 1,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(launchesWhenAborted).toBe(0);
  });

  it('preserves distinct cross-shard findings with colliding generic IDs (F1) while deduplicating true duplicates by keeping higher severity', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['e.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });

    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'api findings',
              coverage: { checkedFiles: ['crates/api/src/lib.rs'], checkedSymbols: ['api'] },
              findings: [
                { id: 'F1', severity: 'major', category: 'missing-export', filePath: 'crates/api/src/lib.rs', line: 10, message: 'API missing export' },
                { id: 'SHARED', severity: 'major', category: 'parity', filePath: './crates/engine/src/seam.rs', line: 42, message: 'Shared seam defect (major)' },
              ],
            },
          };
        }
        if (req.unitId === 'engine') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'engine findings',
              coverage: { checkedFiles: ['crates/engine/src/wire.rs'], checkedSymbols: ['engine'] },
              findings: [
                // Colliding ID `F1`, DIFFERENT file/category -> MUST be preserved and disambiguated!
                { id: 'F1', severity: 'major', category: 'unwired-integration', filePath: 'crates/engine/src/wire.rs', line: 25, message: 'Engine host unwired' },
                // True duplicate of SHARED (same normalized path, line, category, id) with HIGHER severity -> deduplicate & keep critical!
                { id: 'SHARED', severity: 'critical', category: 'parity', filePath: 'crates/engine/src/seam.rs', line: 42, message: 'Shared seam defect (critical)' },
              ],
            },
          };
        }
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ws ok',
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '4'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });

    expect(result.passed).toBe(false);
    expect(result.findings).toHaveLength(3);
    expect(result.findings.find((f) => f.id === 'F1')?.filePath).toBe('crates/api/src/lib.rs');
    expect(result.findings.find((f) => f.id === 'integrator:engine:F1')?.filePath).toBe('crates/engine/src/wire.rs');
    expect(result.findings.find((f) => f.id === 'SHARED')?.severity).toBe('critical');
  });

  it('excludes policy-waived findings with evidence and passes minor-only discovery sweeps', async () => {
    const spec = makeMinimalSpec({
      waivers: [
        { id: 'w-api-1', scope: 'audit-debt:api:waived-f1', reason: 'Accepted ABI variance' },
      ],
    });
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    let wsSweep = 0;

    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async () => [{ path: 'Cargo.toml' }],
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'Only waived finding',
              coverage: { checkedFiles: ['crates/api/src/ffi.rs'], checkedSymbols: [] },
              findings: [
                { id: 'waived-f1', severity: 'critical', category: 'abi', filePath: 'crates/api/src/ffi.rs', message: 'Waived ABI difference' },
              ],
            },
          };
        }
        wsSweep += 1;
        if (wsSweep === 1) {
          // Sweep 1: one major finding entering F_0 + one minor finding
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'ws sweep 1',
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
              findings: [
                { id: 'f0-downgraded', severity: 'major', category: 'parity', filePath: 'Cargo.toml', message: 'Needs check' },
              ],
            },
          };
        }
        // Sweep 2: f0-downgraded is downgraded to minor -> must pass AND be pruned from frozenQueue!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ws sweep 2 minor only',
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [
              { id: 'f0-downgraded', severity: 'minor', category: 'parity', filePath: 'Cargo.toml', message: 'Now minor nit only' },
            ],
          },
        };
      },
    });

    // Round 1: api passes (waived finding excluded from F_0), ws fails with f0-downgraded in F_0
    const round1 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '5'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(round1.passed).toBe(false);
    expect(auditState.shardStates.get('public-boundary:api')!.lastPassed).toBe(true);
    expect(round1.findings.map((f) => f.id)).toEqual(['f0-downgraded']);

    // Round 2: api skipped clean, ws downgrades f0-downgraded to minor -> passes!
    const round2 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'd'.repeat(40),
      treeOid: '6'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 2,
    });
    expect(round2.passed).toBe(true);

    // Unified Pass 1 minor-only pass + fail-closed on passed:false with 0 findings
    const singleSpec = makeMinimalSpec();
    const minorState = createStage5CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
    const minorCtx = makeDirectAuditContext({
      spec: singleSpec,
      onLaunch: async () => ({
        ok: true,
        output: {
          status: 'completed',
          summary: 'minor only on sweep 1',
          coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
          findings: [{ id: 'm1', severity: 'minor', category: 'style', filePath: 'src/lib.rs', message: 'Minor style note' }],
        },
      }),
    });
    const minorRes = await runShardedCrossUnitAudit({
      ctx: minorCtx,
      commitOid: 'c'.repeat(40),
      treeOid: '7'.repeat(40),
      scopeLabel: 'verified',
      auditState: minorState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(minorRes.passed).toBe(true);

    const zeroFindingFailState = createStage5CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
    const zeroFailCtx = makeDirectAuditContext({
      spec: singleSpec,
      onLaunch: async () => ({
        ok: false,
        errorKind: 'semantic',
        error: 'failed with empty findings',
        output: {
          status: 'failed',
          summary: 'failed with empty findings',
          coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
          findings: [],
        },
      }),
    });
    const zeroFailRes = await runShardedCrossUnitAudit({
      ctx: zeroFailCtx,
      commitOid: 'c'.repeat(40),
      treeOid: '7'.repeat(40),
      scopeLabel: 'verified',
      auditState: zeroFindingFailState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(zeroFailRes.passed).toBe(false);
  });

  it('retries safety-refusal shard failures with neutral framing without echoing provider safety text', async () => {
    const spec = makeMinimalSpec();
    const auditState = createStage5CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];

    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        if (prompts.length === 1) {
          return {
            ok: false,
            errorKind: 'safety-refusal',
            error: '422 This content was flagged for possible cybersecurity risk.',
          };
        }
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'audit ok after neutral retry',
            coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '8'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: true,
      attempt: 1,
    });

    expect(result.passed).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('authorized first-party source-to-target code review');
    expect(prompts[1]).not.toContain('cybersecurity');
  });
});
