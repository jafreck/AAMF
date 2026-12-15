/**
 * Focused tests for the 6-stage pipeline split (Stages 4 & 5),
 * Stage 5 Dispute Adjudication, and Stage 5 Crash-Safe Oracle Regression Guard.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { RemediationPlan } from '../../src/agents/index.js';
import {
  AamfRuntime,
  MAX_DISPUTES_PER_FINDING,
  applyStage5ShardCausalFilter,
  createStage5CrossUnitAuditState,
  dismissedFindingKey,
  normalizeRemediationPlan,
  partitionHandoffFindingsByShard,
  resolveFindingShardOwners,
  shouldBypassRemediationTriage,
} from '../../src/pipeline/index.js';
import { runStage5DisputeAdjudication } from '../../src/pipeline/stage5-audit.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type GateFinding,
  type SandboxExecRequest,
  type SandboxExecResult,
} from '../../src/spec/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import {
  MockBackendAdapter,
  createFakeSourceIndexService,
  createMockSandbox,
  makeStandardAgentHandler,
  writeTargetFile,
  type AgentHandlerContext,
  type AgentHandlerResponse,
} from '../helpers/chaos-pipeline-harness.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'stage5-dispute-guard-tests');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

const TWO_UNITS: CompilationUnitSpec[] = [
  {
    id: 'core',
    name: 'Core',
    targetPath: 'crates/core',
    sourceFiles: ['src/core.c'],
    dependsOn: [],
    isPublicBoundary: true,
    externalContract: 'core C ABI',
  },
  {
    id: 'app',
    name: 'App',
    targetPath: 'crates/app',
    sourceFiles: ['src/app.c'],
    dependsOn: ['core'],
    isPublicBoundary: true,
    externalContract: 'app C ABI',
  },
];

async function makeTestDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterAll(async () => {
  for (const dir of createdDirs) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function setupTwoUnitWorkspace(input: {
  readonly label: string;
  readonly maxConvergenceRounds?: number;
  readonly maxFinalRetries?: number;
  readonly withOracle?: boolean;
}) {
  const root = await makeTestDir(input.label);
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  await mkdir(join(sourceDir, 'src'), { recursive: true });
  await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
  await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

  const spec = parseMigrationSpec({
    projectName: input.label,
    source: { path: sourceDir, language: 'c' },
    target: {
      outputPath: targetDir,
      language: 'rust',
      commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
    },
    ...(input.withOracle !== false
      ? { oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' } }
      : {}),
    verification: {
      auditMode: 'risk-gated',
      sampleRate: 0,
      maxConvergenceRounds: input.maxConvergenceRounds ?? 6,
      ...(input.maxFinalRetries !== undefined ? { maxFinalRetries: input.maxFinalRetries } : {}),
      stage4ParallelWidth: 1,
      auditFreezeAfterSweeps: 1,
    },
    agents: { runtime: 'replay', concurrency: 2 },
    pipeline: { stateDir, confinement: { enabled: false } },
  });

  const sourceIndexService = createFakeSourceIndexService(sourceDir, [
    { path: 'src/core.c', symbolName: 'core_fn' },
    { path: 'src/app.c', symbolName: 'app_fn', calls: ['core_fn'] },
  ]);

  const makeRuntime = (
    overrides?: Partial<Record<AgentRole, (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>>>,
    onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
  ) => {
    const handler = makeStandardAgentHandler(TWO_UNITS, {
      implementer: async (req) => {
        const unitId = req.unitId!;
        const file = `crates/${unitId}/src/impl_${unitId}.rs`;
        await writeTargetFile(req.cwd, file, `pub fn run_${unitId}() -> i32 { 1 }\n`);
        return {
          json: {
            status: 'completed',
            summary: `Implemented ${unitId}`,
            taskId: req.taskId!,
            implementedFiles: [file],
            testFiles: [file],
            dischargedPlaceholders: [],
          },
        };
      },
      ...overrides,
    });
    const sandbox = createMockSandbox(handler, onOfflineExec);
    return new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: `run-${input.label}`,
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
  };

  return { root, sourceDir, targetDir, stateDir, spec, makeRuntime };
}

describe('6-stage pipeline unit contracts (disputes, shard routing, handoff partitioning)', () => {
  it('validates disputes in normalizeRemediationPlan (WP precedence, evidence length, anti-ping-pong cap, duplicate propagation, catch-all note)', () => {
    const findings: GateFinding[] = [
      { id: 'f-wp', severity: 'critical', category: 'parity', filePath: 'crates/core/src/a.rs', message: 'real bug' },
      { id: 'f-dispute-ok', severity: 'major', category: 'parity', filePath: 'crates/core/src/b.rs', message: 'already fixed' },
      { id: 'f-dup-of-disputed', severity: 'major', category: 'parity', filePath: 'crates/app/src/b.rs', message: 'cross-shard duplicate of disputed' },
      { id: 'f-short-evidence', severity: 'major', category: 'parity', filePath: 'crates/app/src/c.rs', message: 'weak dispute' },
      { id: 'f-already-upheld', severity: 'critical', category: 'parity', filePath: 'crates/app/src/d.rs', message: 'exhausted dispute budget' },
    ];

    const plan: RemediationPlan = {
      status: 'completed',
      summary: 'Mixed WPs and disputes',
      outputFiles: [],
      duplicates: [
        { duplicateId: 'f-dup-of-disputed', canonicalId: 'f-dispute-ok', reason: 'Same finding across shards' },
      ],
      packages: [
        {
          id: 'wp-1',
          title: 'Fix f-wp',
          findingIds: ['f-wp'],
          targetUnits: ['core'],
          affectedPaths: ['crates/core/src/a.rs'],
          dependsOn: [],
          designBrief: 'Fix real bug in core.',
          antiPatterns: ['None'],
          verificationHint: 'Run tests',
        },
      ],
      disputedFindings: [
        // Also assigned to wp-1 -> WP takes precedence!
        {
          findingId: 'f-wp',
          reason: 'false-positive',
          evidence: 'Assigned to WP so WP must take precedence over this dispute.',
          citedFiles: ['crates/core/src/a.rs'],
        },
        // Valid dispute (>= 20 chars, disputeCount 0) -> accepted AND propagated to f-dup-of-disputed!
        {
          findingId: 'f-dispute-ok',
          reason: 'already-fixed',
          evidence: 'Verified symbol is already exported and tested in crates/core/src/b.rs:12.',
          citedFiles: ['crates/core/src/b.rs'],
        },
        // Evidence < 20 chars -> rejected & packed into wp-catchall!
        {
          findingId: 'f-short-evidence',
          reason: 'false-positive',
          evidence: 'too short',
          citedFiles: [],
        },
        // Dispute budget exhausted (disputeCounts === 1) -> rejected & packed into wp-catchall!
        {
          findingId: 'f-already-upheld',
          reason: 'policy-contradiction',
          evidence: 'Detailed evidence that exceeds twenty characters but already exhausted cap.',
          citedFiles: ['crates/app/src/d.rs'],
        },
      ],
    };

    const norm = normalizeRemediationPlan(plan, findings, TWO_UNITS, 'Run tests', {
      allowDisputes: true,
      disputeCounts: { 'f-already-upheld': MAX_DISPUTES_PER_FINDING },
    });

    expect(norm.disputedFindings.map((d) => d.findingId)).toEqual([
      'f-dispute-ok',
      'f-dup-of-disputed',
    ]);
    expect([...norm.rejectedDisputeIds].sort()).toEqual(['f-already-upheld', 'f-short-evidence']);
    expect(norm.catchAllIncluded).toBe(true);
    const catchAll = norm.packages.find((p) => p.id === 'wp-catchall');
    expect(catchAll?.findingIds.sort()).toEqual(['f-already-upheld', 'f-short-evidence']);
    expect(catchAll?.designBrief).toContain('rejected or already upheld');

    // When allowDisputes is false (Stage 4 oracle triage), ALL disputes are rejected and packed
    const stage4Norm = normalizeRemediationPlan(plan, findings, TWO_UNITS, 'Run tests', {
      allowDisputes: false,
    });
    expect(stage4Norm.disputedFindings).toEqual([]);
    expect(stage4Norm.catchAllIncluded).toBe(true);

    // shouldBypassRemediationTriage respects disputeCounts
    expect(shouldBypassRemediationTriage([findings[0]!], TWO_UNITS, {}, {})).toBe(true);
    expect(shouldBypassRemediationTriage([findings[0]!], TWO_UNITS, {}, { 'f-wp': 1 })).toBe(false);
  });

  it('resolves raw, shard-prefixed, and cross-shard deduplicated owners and pre-filters dismissed findings in causal filter', () => {
    const spec = parseMigrationSpec({
      projectName: 'owner-routing-test',
      source: { path: '/tmp/src', language: 'c' },
      target: { outputPath: '/tmp/out', language: 'rust' },
      pipeline: { stateDir: '/tmp/state' },
    });
    const state = createStage5CrossUnitAuditState({
      plan: { units: TWO_UNITS },
      spec,
      routedAuditObs: [],
    });

    const fShared: GateFinding = {
      id: 'parity:shared:1',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/core/src/lib.rs',
      message: 'shared defect',
    };
    const fAppOnly: GateFinding = {
      id: 'parity:app:1',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/app/src/lib.rs',
      message: 'app defect',
    };

    state.shardStates.get('public-boundary:core')!.frozenQueue.set(fShared.id, fShared);
    state.shardStates.get('public-boundary:app')!.frozenQueue.set(fShared.id, fShared);
    state.shardStates.get('public-boundary:app')!.activeRegressions.set(fAppOnly.id, fAppOnly);

    // Cross-shard dedup returns BOTH owning shards
    const sharedOwners = resolveFindingShardOwners(state, 'parity:shared:1');
    expect(sharedOwners.map((o) => o.shard.id).sort()).toEqual([
      'public-boundary:app',
      'public-boundary:core',
    ]);

    // Shard-prefixed ID (`public-boundary:app:parity:app:1` and suffixed `:2`) resolves cleanly
    const prefixedOwners = resolveFindingShardOwners(state, 'public-boundary:app:parity:app:1');
    expect(prefixedOwners).toHaveLength(1);
    expect(prefixedOwners[0]!.rawFindingId).toBe('parity:app:1');

    const suffixedOwners = resolveFindingShardOwners(state, 'public-boundary:app:parity:app:1:2');
    expect(suffixedOwners).toHaveLength(1);
    expect(suffixedOwners[0]!.rawFindingId).toBe('parity:app:1');

    // Dismissed findings are pre-filtered before Sweep 1/2/3 causal logic
    const dismissed = new Set([dismissedFindingKey('public-boundary:core', 'parity:shared:1')]);
    const filtered = applyStage5ShardCausalFilter({
      shardId: 'public-boundary:core',
      sweepNumber: 1,
      freezeAfterSweeps: 1,
      findings: [fShared, fAppOnly],
      dismissedFindingIds: dismissed,
      changedFiles: new Set(),
    });
    expect(filtered.droppedDismissedFindings.map((f) => f.id)).toEqual(['parity:shared:1']);
    expect(filtered.retainedFindings.map((f) => f.id)).toEqual(['parity:app:1']);

    // Handoff partitioning routes unit-matched findings to unit shards and unmatched to workspace-seam
    const handoffMap = partitionHandoffFindingsByShard(
      state.shards,
      [
        fAppOnly,
        { id: 'diff:root:1', severity: 'critical', category: 'parity', filePath: 'Cargo.toml', message: 'root' },
      ],
      TWO_UNITS,
    );
    expect(handoffMap.get('public-boundary:app')?.map((f) => f.id)).toEqual(['parity:app:1']);
    expect(handoffMap.get('workspace-seam')?.map((f) => f.id)).toEqual(['diff:root:1']);
  });
});

describe('6-stage pipeline runtime: Stage 4 -> safe/oracle, Stage 5 Dispute Adjudication & Oracle Regression Guard', () => {
  it('supports --until oracle, resume into Stage 5 with ctx.stage4 undefined + handoffFindings, --from-safe-point oracle cold re-cert at G+1, and no-oracle projects', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'stage4-oracle-resume', withOracle: true });

    let stage4OracleFixed = false;
    let diffAuditTriggered = false;
    const rt1 = scenario.makeRuntime(
      {
        auditor: async (req) => {
          if (req.taskId?.startsWith('stage4-diff-audit')) {
            diffAuditTriggered = true;
            return {
              json: {
                status: 'completed',
                summary: 'Flagged handoff finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
                findings: [
                  {
                    id: 'diff-audit:app:handoff',
                    severity: 'critical',
                    category: 'parity',
                    filePath: 'crates/app/src/impl_app.rs',
                    message: 'Verify handoff finding in Stage 5 Sweep 1',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        },
        resolver: async (req) => {
          stage4OracleFixed = true;
          await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', '// ORACLE_FIXED\npub fn run_app() -> i32 { 42 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Fixed oracle in app',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/app/src/impl_app.rs'],
            },
          };
        },
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8').catch(() => '');
          if (!content.includes('ORACLE_FIXED')) {
            return { exitCode: 1, stdout: '', stderr: '  [ORACLE FAIL] app.test: expected 42', durationMs: 1, timedOut: false };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    // 1. Run --until oracle -> records safe/oracle, does NOT run Stage 5, leaves run status non-completed
    const rOracle = await rt1.run({ until: 'oracle' });
    expect(rOracle.stage4?.operatorOraclePassed).toBe(true);
    expect(rOracle.stage5).toBeUndefined();
    expect(stage4OracleFixed).toBe(true);
    expect(diffAuditTriggered).toBe(true);

    const ledgerMid = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledgerMid.getSafePoint('oracle')).toBeDefined();
      expect(ledgerMid.getSafePoint('verified')).toBeUndefined();
      expect(ledgerMid.getRunMeta()?.status).not.toBe('completed');
      expect(ledgerMid.loadStage4OracleState(0, 'oracle')?.handoffFindings?.map((f) => f.id)).toEqual([
        'diff-audit:app:handoff',
      ]);
    } finally {
      ledgerMid.close();
    }

    // 2. Resume into Stage 5 (fresh runtime -> ctx.stage4 is undefined!):
    //    Stage 5 Sweep 1 receives Stage 4 handoffFindings and skips redundant cold verify because safe/oracle tree is already cold-certified at Gen 0!
    let sawHandoffInStage5Sweep1 = false;
    let stage5ColdVerifyCalls = 0;
    const rt2 = scenario.makeRuntime(
      {
        auditor: async (req) => {
          if (req.prompt.includes('Stage 4 Diff-Audit Handoff Findings') && req.prompt.includes('diff-audit:app:handoff')) {
            sawHandoffInStage5Sweep1 = true;
          }
          return {
            json: {
              status: 'completed',
              summary: 'Stage 5 clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [],
            },
          };
        },
      },
      async (req) => {
        if (req.command === 'verify-oracle' && req.cwd.includes('stage5-verified-cold-')) {
          stage5ColdVerifyCalls += 1;
        }
        return undefined;
      },
    );

    const rResumed = await rt2.resume({ until: 'verified' });
    expect(rResumed.stage4).toBeUndefined();
    expect(rResumed.stage5?.stoppedAtVerified).toBe(true);
    expect(rResumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(sawHandoffInStage5Sweep1).toBe(true);
    expect(stage5ColdVerifyCalls).toBe(0);

    // 3. Rewind --from-safe-point oracle -> bumps generation 0 -> 1 -> Stage 5 MUST run mandatory cold verification at Gen 1!
    let gen1Stage5ColdVerifyCalls = 0;
    const rt3 = scenario.makeRuntime(
      {},
      async (req) => {
        if (req.command === 'verify-oracle' && req.cwd.includes('stage5-verified-cold-')) {
          gen1Stage5ColdVerifyCalls += 1;
        }
        return undefined;
      },
    );
    const rRewound = await rt3.resume({ fromSafePoint: 'oracle', until: 'verified' });
    expect(rRewound.generation).toBe(1);
    expect(gen1Stage5ColdVerifyCalls).toBe(1);
    expect(rRewound.stage5?.assuranceLevel).toBe('differentially-verified');

    // 4. No-oracle project certifies built-and-audited (never false differentially-verified!)
    const noOracleScenario = await setupTwoUnitWorkspace({ label: 'no-oracle-stage4-5', withOracle: false });
    const rNoOracle = await noOracleScenario.makeRuntime().run({ until: 'verified' });
    expect(rNoOracle.stage4?.operatorOraclePassed).toBe(false);
    expect(rNoOracle.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it('adjudicates architect zero-WP disputes (dismissing permanently & synthesizing passing audit gate) and upholds false disputes with anti-ping-pong cap = 1', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'stage5-dispute-adjudication' });

    let disputeCalls = 0;
    let auditCallsOnCore = 0;
    let triageCalls = 0;
    let resolverCalls = 0;

    const rt = scenario.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        triageCalls += 1;
        if (triageCalls === 1) {
          // Round 1: dispute ALL findings with packages: []!
          return {
            json: {
              status: 'completed',
              summary: 'Disputing both findings',
              outputFiles: [],
              duplicates: [],
              packages: [],
              disputedFindings: [
                {
                  findingId: 'parity:core:false-alarm',
                  reason: 'already-fixed',
                  evidence: 'Symbol run_core is already implemented and verified at crates/core/src/impl_core.rs:1.',
                  citedFiles: ['crates/core/src/impl_core.rs'],
                },
                {
                  findingId: 'parity:app:real-bug',
                  reason: 'source-parity-verified',
                  evidence: 'Attempting to dispute app finding to test upheld + anti-ping-pong enforcement.',
                  citedFiles: ['crates/app/src/impl_app.rs'],
                },
              ],
            },
          };
        }
        // Round 2: architect stubbornly tries to re-dispute upheld finding -> MUST be rejected & auto-packed into wp-catchall!
        expect(req.prompt).toContain('Findings Already Disputed (Dispute Budget Exhausted)');
        expect(req.prompt).toContain('dispute-upheld');
        return {
          json: {
            status: 'completed',
            summary: 'Re-disputing upheld finding (should be rejected by anti-ping-pong)',
            outputFiles: [],
            duplicates: [],
            packages: [],
            disputedFindings: [
              {
                findingId: 'parity:app:real-bug',
                reason: 'false-positive',
                evidence: 'Second dispute attempt with more than twenty characters of rationale.',
                citedFiles: ['crates/app/src/impl_app.rs'],
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        // Targeted Dispute Adjudication invocations
        if (req.taskId?.startsWith('stage5-dispute-')) {
          disputeCalls += 1;
          if (req.taskId.includes('public-boundary:core')) {
            return {
              json: {
                status: 'completed',
                summary: 'Dismissed core false alarm',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
                verdicts: [
                  {
                    findingId: 'parity:core:false-alarm',
                    decision: 'dismissed',
                    rationale: 'Verified run_core already returns expected value.',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Upheld app finding',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              verdicts: [
                {
                  findingId: 'parity:app:real-bug',
                  decision: 'upheld',
                  rationale: 'crates/app/src/impl_app.rs still lacks APP_FIXED behavior.',
                },
              ],
            },
          };
        }

        // Regular Stage 5 cross-unit audit shards
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          auditCallsOnCore += 1;
          // Even if core tries to emit parity:core:false-alarm again, dismissedFindingIds must filter it out!
          return {
            json: {
              status: 'completed',
              summary: 'core audit',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [
                {
                  id: 'parity:core:false-alarm',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  message: 'False positive finding',
                },
              ],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          const appContent = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8').catch(() => '');
          if (appContent.includes('APP_FIXED')) {
            return {
              json: {
                status: 'completed',
                summary: 'app clean',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
                findings: [],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'app bug',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [
                {
                  id: 'parity:app:real-bug',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/app/src/impl_app.rs',
                  message: 'Missing APP_FIXED implementation',
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['workspace'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        expect(req.taskId).toContain('wp-catchall');
        expect(req.prompt).toContain('rejected or already upheld');
        await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', '// APP_FIXED\npub fn run_app() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Fixed upheld app bug',
            resolvedFindingIds: ['parity:app:real-bug'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/app/src/impl_app.rs'],
          },
        };
      },
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(disputeCalls).toBe(2);
    expect(auditCallsOnCore).toBe(1); // Core shard became lastPassed=true upon dismissal and was never re-run!
    expect(resolverCalls).toBe(1);

    // Also verify ALL-dismissed case synthesizes passing audit gate with zero edits!
    const allDismissed = await setupTwoUnitWorkspace({ label: 'stage5-all-dismissed' });
    let resolverCallsZeroEdit = 0;
    const rtAll = allDismissed.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'All findings are false positives',
            outputFiles: [],
            duplicates: [],
            packages: [],
            disputedFindings: [
              {
                findingId: 'parity:core:fp1',
                reason: 'false-positive',
                evidence: 'Verified directly in crates/core/src/impl_core.rs that run_core is complete.',
                citedFiles: ['crates/core/src/impl_core.rs'],
              },
              {
                findingId: 'parity:app:fp2',
                reason: 'out-of-scope',
                evidence: 'Verified directly in crates/app/src/impl_app.rs that requirement is out of scope.',
                citedFiles: ['crates/app/src/impl_app.rs'],
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        if (req.taskId?.startsWith('stage5-dispute-')) {
          const fid = req.taskId.includes('core') ? 'parity:core:fp1' : 'parity:app:fp2';
          return {
            json: {
              status: 'completed',
              summary: 'Dismissed',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              verdicts: [{ findingId: fid, decision: 'dismissed', rationale: 'Confirmed false positive' }],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          return {
            json: {
              status: 'completed',
              summary: 'fp1',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [{ id: 'parity:core:fp1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'fp1' }],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          return {
            json: {
              status: 'completed',
              summary: 'fp2',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [{ id: 'parity:app:fp2', severity: 'critical', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'fp2' }],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
      resolver: async () => {
        resolverCallsZeroEdit += 1;
        return { json: { status: 'completed', summary: 'unused', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
      },
    });
    const resAll = await rtAll.run({ until: 'verified' });
    expect(resAll.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCallsZeroEdit).toBe(0);
    const ledgerAll = new RunLedger(join(allDismissed.stateDir, 'run.db'), { readOnly: true });
    try {
      const synthGate = ledgerAll
        .listGateResults({ generation: 0, scopeId: 'verified' })
        .find((g) => g.gateName === 'verified-cross-unit-audit' && g.passed && Array.isArray(g.evidence?.['adjudicatedDismissals']));
      expect(synthGate).toBeDefined();
    } finally {
      ledgerAll.close();
    }
  });

  it('handles resolver disputes and fails closed on adjudication error without infinite-looping', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'stage5-resolver-dispute-err', maxConvergenceRounds: 5 });

    let resolverCalls = 0;
    let disputeErrors = 0;
    const rt = scenario.makeRuntime({
      auditor: async (req) => {
        if (req.taskId?.startsWith('stage5-dispute-')) {
          disputeErrors += 1;
          // Return malformed/failed output to exercise fail-closed error handling
          return {
            json: { status: 'failed', summary: 'provider error during adjudication', outputFiles: [], coverage: { checkedFiles: [], checkedSymbols: [] }, verdicts: [] },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
          if (core.includes('ACTUALLY_FIXED')) {
            return {
              json: {
                status: 'completed',
                summary: 'clean',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
                findings: [],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'core issue',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [{ id: 'parity:core:contested', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'contested defect' }],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        resolverCalls += 1;
        if (resolverCalls === 1) {
          // Resolver makes 0 edits and disputes the finding
          return {
            json: {
              status: 'completed',
              summary: 'Disputing finding',
              resolvedFindingIds: [],
              unresolvedFindingIds: ['parity:core:contested'],
              disputedFindings: [
                {
                  findingId: 'parity:core:contested',
                  reason: 'already-fixed',
                  evidence: 'Verified directly in crates/core/src/impl_core.rs that run_core matches src/core.c.',
                  citedFiles: ['crates/core/src/impl_core.rs'],
                },
              ],
              modifiedFiles: [],
            },
          };
        }
        // After adjudication failed closed (dispute-error recorded & budget exhausted), resolver fixes it!
        expect(req.prompt).toContain('dispute-error');
        await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// ACTUALLY_FIXED\npub fn run_core() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'Applied concrete fix after failed dispute',
            resolvedFindingIds: ['parity:core:contested'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(disputeErrors).toBeGreaterThanOrEqual(1);
    expect(resolverCalls).toBe(2);
  });

  it('runs Stage 5 Oracle Regression Guard (2-attempt repair, unrestorable rollback with history & dispute filtering, crash-resume guard, and full finalization rollback to safe/verified)', async () => {
    // Part A: Unrestorable oracle regression rolls back integration to preBatchTree + records oracle-regressed-rolled-back + keeps triageDisputes / drops resolverDisputes!
    const rollbackScenario = await setupTwoUnitWorkspace({ label: 'stage5-oracle-guard-rollback', maxConvergenceRounds: 5 });

    let auditRound = 0;
    let oracleRepairCalls = 0;
    let sawRollbackHistory = false;
    const adjudicatedIds: string[] = [];

    const rtRollback = rollbackScenario.makeRuntime(
      {
        architect: async (req) => {
          if (!req.taskId?.startsWith('stage5-triage')) {
            return {
              json: {
                status: 'completed',
                summary: 'Stage 1',
                outputFiles: [],
                units: TWO_UNITS,
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.prompt.includes('oracle-regressed-rolled-back')) {
            sawRollbackHistory = true;
            return {
              json: {
                status: 'completed',
                summary: 'Safe fix after rollback',
                outputFiles: [],
                duplicates: [],
                packages: [
                  {
                    id: 'wp-safe',
                    title: 'Safe fix preserving oracle',
                    findingIds: ['parity:core:1'],
                    targetUnits: ['core'],
                    affectedPaths: ['crates/core/src/impl_core.rs'],
                    dependsOn: [],
                    designBrief: 'Apply SAFE_FIX without breaking oracle.',
                    antiPatterns: ['Do not break oracle'],
                    verificationHint: 'Run tests',
                  },
                ],
              },
            };
          }
          // Round 1: assign parity:core:1 to WP AND dispute parity:app:triage-fp (read-only architect dispute)
          return {
            json: {
              status: 'completed',
              summary: 'WP + read-only architect dispute',
              outputFiles: [],
              duplicates: [],
              packages: [
                {
                  id: 'wp-bad',
                  title: 'Fix core (regresses oracle)',
                  findingIds: ['parity:core:1'],
                  targetUnits: ['core'],
                  affectedPaths: ['crates/core/src/impl_core.rs'],
                  dependsOn: [],
                  designBrief: 'Edit core.',
                  antiPatterns: ['None'],
                  verificationHint: 'Run tests',
                },
              ],
              disputedFindings: [
                {
                  findingId: 'parity:app:triage-fp',
                  reason: 'false-positive',
                  evidence: 'Verified crates/app/src/impl_app.rs satisfies contract cleanly already.',
                  citedFiles: ['crates/app/src/impl_app.rs'],
                },
              ],
            },
          };
        },
        auditor: async (req) => {
          if (req.taskId?.startsWith('stage5-dispute-')) {
            const matches = [...req.prompt.matchAll(/#### Finding `([^`]+)`/g)].map((m) => m[1]!);
            adjudicatedIds.push(...matches);
            return {
              json: {
                status: 'completed',
                summary: 'Dismissed triage dispute',
                outputFiles: [],
                coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
                verdicts: matches.map((id) => ({ findingId: id, decision: 'dismissed' as const, rationale: 'Confirmed ok' })),
              },
            };
          }
          if (req.prompt.includes('Shard `public-boundary:core`')) {
            auditRound += 1;
            const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
            if (core.includes('SAFE_FIX')) {
              return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] }, findings: [] } };
            }
            return {
              json: {
                status: 'completed',
                summary: 'core bug',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
                findings: [{ id: 'parity:core:1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'core bug' }],
              },
            };
          }
          if (req.prompt.includes('Shard `public-boundary:app`')) {
            return {
              json: {
                status: 'completed',
                summary: 'app fp',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
                findings: [{ id: 'parity:app:triage-fp', severity: 'major', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'triage fp' }],
              },
            };
          }
          return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] }, findings: [] } };
        },
        resolver: async (req) => {
          if (req.taskId?.startsWith('stage5-oracle-repair')) {
            oracleRepairCalls += 1;
            // Attempt 1 edits file with still-failing oracle (deterministic gates pass) -> Attempt 2 gets updated oracle diagnostics!
            if (oracleRepairCalls === 1) {
              await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// ORACLE_BROKEN_ATTEMPT_2\npub fn run_core() -> i32 { 2 }\n');
              return { json: { status: 'completed', summary: 'repair attempt 1', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/impl_core.rs'] } };
            }
            expect(req.prompt).toContain('ATTEMPT_2_DIAG');
            await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// ORACLE_STILL_BROKEN\npub fn run_core() -> i32 { 3 }\n');
            return { json: { status: 'completed', summary: 'repair attempt 2 still broken', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/impl_core.rs'] } };
          }
          if (req.taskId?.includes('wp-bad')) {
            await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// ORACLE_BROKEN\npub fn run_core() -> i32 { 0 }\n');
            // Resolver also emits a dispute on parity:core:1 -> MUST be discarded when wp-bad rolls back!
            return {
              json: {
                status: 'completed',
                summary: 'broke oracle',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                disputedFindings: [
                  {
                    findingId: 'parity:core:1',
                    reason: 'false-positive',
                    evidence: 'Resolver dispute from rolled-back WP that must be discarded cleanly.',
                    citedFiles: ['crates/core/src/impl_core.rs'],
                  },
                ],
                modifiedFiles: ['crates/core/src/impl_core.rs'],
              },
            };
          }
          await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// SAFE_FIX\npub fn run_core() -> i32 { 1 }\n');
          return { json: { status: 'completed', summary: 'safe fix', resolvedFindingIds: ['parity:core:1'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/impl_core.rs'] } };
        },
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
          if (core.includes('ORACLE_BROKEN_ATTEMPT_2')) {
            return { exitCode: 1, stdout: '', stderr: '  [ORACLE FAIL] core.test: ATTEMPT_2_DIAG', durationMs: 1, timedOut: false };
          }
          if (core.includes('ORACLE_BROKEN') || core.includes('ORACLE_STILL_BROKEN')) {
            return { exitCode: 1, stdout: '', stderr: '  [ORACLE FAIL] core.test: broken', durationMs: 1, timedOut: false };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const resRollback = await rtRollback.run({ until: 'verified' });
    expect(resRollback.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(oracleRepairCalls).toBe(2);
    expect(sawRollbackHistory).toBe(true);
    expect(auditRound).toBeGreaterThanOrEqual(2);
    // Read-only architect triage dispute WAS adjudicated; rolled-back resolver dispute was DISCARDED!
    expect(adjudicatedIds).toEqual(['parity:app:triage-fp']);

    // Part B: Finalization failure in doc-writer AFTER e2e-tester mutated the tree rolls back ALL the way to safe/verified!
    const finScenario = await setupTwoUnitWorkspace({ label: 'stage5-final-rollback-verified' });
    const rtFin = finScenario.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, 'tests/e2e_integration.rs', '#[test] fn e2e() {}\n');
        return {
          json: {
            status: 'completed',
            summary: 'Added e2e tests',
            outputFiles: ['tests/e2e_integration.rs'],
            suites: [{ name: 'e2e', filePath: 'tests/e2e_integration.rs', coveredUnits: ['core', 'app'], scenarios: ['basic'] }],
          },
        };
      },
      'doc-writer': async () => ({
        json: {
          status: 'failed',
          summary: 'doc-writer provider failure',
          outputFiles: [],
          documents: [],
        },
      }),
    });

    await expect(rtFin.run({ until: 'final' })).rejects.toThrow(/Stage 5 doc-writer failed/);
    const gitRepoFin = fakeWs.createGitRepo({
      targetRoot: finScenario.targetDir,
      stateDir: finScenario.stateDir,
      runId: 'run-stage5-final-rollback-verified',
    });
    const ledgerFin = new RunLedger(join(finScenario.stateDir, 'run.db'), { readOnly: true });
    try {
      const verifiedSp = ledgerFin.getSafePoint('verified');
      expect(verifiedSp).toBeDefined();
      const tipTree = await gitRepoFin.getCommitTree(await gitRepoFin.getTipCommit());
      expect(tipTree).toBe(verifiedSp!.treeOid);
      const entries = await gitRepoFin.readTreeEntries(tipTree);
      // e2e-tester's file MUST also be rolled back so integration matches exact safe/verified tree!
      expect(entries.has('tests/e2e_integration.rs')).toBe(false);
    } finally {
      ledgerFin.close();
    }
  });

  it('runs persisted pendingOracleGuard immediately before audit on crash-resume and fails cleanly after 2 consecutive zero-edit upheld disputes', async () => {
    // Part A: Crash right after promoting a Stage 5 WP (leaving pendingOracleGuard in SQLite),
    // then resume -> Oracle Regression Guard MUST run BEFORE any Stage 5 audit!
    const crashScenario = await setupTwoUnitWorkspace({ label: 'stage5-pending-guard-resume', maxConvergenceRounds: 4 });
    const rOracle = await crashScenario.makeRuntime().run({ until: 'oracle' });
    expect(rOracle.stage4).toBeDefined();

    // Simulate a promoted WP that crashed before Oracle Regression Guard ran
    const gitRepo = fakeWs.createGitRepo({
      targetRoot: crashScenario.targetDir,
      stateDir: crashScenario.stateDir,
      runId: 'run-stage5-pending-guard-resume',
    });
    const preCommit = await gitRepo.getTipCommit();
    const preTree = await gitRepo.getCommitTree(preCommit);
    const ledgerSeed = new RunLedger(join(crashScenario.stateDir, 'run.db'));
    try {
      ledgerSeed.saveStage5RemediationState(0, {
        scopeLabel: 'verified',
        auditShards: [],
        findingHistory: {},
        lastKnownOracleGreenTree: preTree,
        pendingOracleGuard: {
          batch: {
            batchId: 'stage5-batch-verified-r1',
            sourceRound: 1,
            preBatchCommit: preCommit,
            preBatchTree: preTree,
            lastPromotedCommit: preCommit,
            lastPromotedTree: preTree,
            packages: [
              {
                id: 'wp-1',
                title: 'Simulated promoted WP',
                findingIds: ['parity:core:1'],
                targetUnits: ['core'],
                affectedPaths: ['crates/core/src/impl_core.rs'],
                dependsOn: [],
                designBrief: 'Simulated',
                antiPatterns: ['None'],
                verificationHint: 'test',
                status: 'promoted',
                commitOid: preCommit,
                modifiedFiles: ['crates/core/src/impl_core.rs'],
              },
            ],
          },
          preBatchTree: preTree,
          postBatchCommit: preCommit,
          postBatchTree: preTree,
          round: 1,
          resolverDisputes: [],
          triageDisputes: [],
        },
        dismissedFindingIds: [],
        disputeCounts: {},
        pendingDisputes: [],
        stage4HandoffConsumed: true,
      });
    } finally {
      ledgerSeed.close();
    }

    const resumedEvents: string[] = [];
    const rtResume = crashScenario.makeRuntime(
      {
        auditor: async () => {
          resumedEvents.push('audit');
          return {
            json: {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [],
            },
          };
        },
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          resumedEvents.push('oracle-guard');
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );
    const rAfterCrash = await rtResume.resume({ until: 'verified' });
    expect(rAfterCrash.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resumedEvents[0]).toBe('oracle-guard');
    expect(resumedEvents[1]).toBe('audit');

    // Part B: 2 consecutive zero-edit upheld disputes trigger clean stall failure
    const stallScenario = await setupTwoUnitWorkspace({ label: 'stage5-zero-edit-dispute-stall', maxConvergenceRounds: 6 });
    let triageIdx = 0;
    const rtStall = stallScenario.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        triageIdx += 1;
        // Round 1: dispute finding #1 with 0 edits (upheld -> no-progress 1/2)
        // Round 2: dispute finding #2 with 0 edits (upheld -> no-progress 2/2 -> stall!)
        if (triageIdx === 1) {
          return {
            json: {
              status: 'completed',
              summary: 'Dispute f1 and f2',
              outputFiles: [],
              duplicates: [],
              packages: [],
              disputedFindings: [
                {
                  findingId: 'parity:core:stall-1',
                  reason: 'false-positive',
                  evidence: 'Disputing stall-1 with concrete evidence over twenty characters.',
                  citedFiles: ['crates/core/src/impl_core.rs'],
                },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Dispute f2',
            outputFiles: [],
            duplicates: [],
            packages: [],
            disputedFindings: [
              {
                findingId: 'parity:app:stall-2',
                reason: 'false-positive',
                evidence: 'Disputing stall-2 with concrete evidence over twenty characters.',
                citedFiles: ['crates/app/src/impl_app.rs'],
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        if (req.taskId?.startsWith('stage5-dispute-')) {
          const matches = [...req.prompt.matchAll(/#### Finding `([^`]+)`/g)].map((m) => m[1]!);
          return {
            json: {
              status: 'completed',
              summary: 'Upheld',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              verdicts: matches.map((id) => ({ findingId: id, decision: 'upheld' as const, rationale: 'Defect still present' })),
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          return {
            json: {
              status: 'completed',
              summary: 'core stall',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [{ id: 'parity:core:stall-1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'stall-1' }],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          return {
            json: {
              status: 'completed',
              summary: 'app stall',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [{ id: 'parity:app:stall-2', severity: 'critical', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'stall-2' }],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
      resolver: async () => ({
        json: {
          status: 'completed',
          summary: 'no edits',
          resolvedFindingIds: [],
          unresolvedFindingIds: [],
          modifiedFiles: [],
        },
      }),
    });

    await expect(rtStall.run({ until: 'verified' })).rejects.toThrow(/Stage 5 convergence stalled/i);
  });

  // ─── Review Regression Tests (Must-Fix 1–7 & Should-Fix 2) ────────────────

  it('plain resume after --from-safe-point oracle|verified does not strip stage4 when oracleSp.generation < currentGen (Must-Fix 1)', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'mf1-resume-after-rewind', withOracle: true });

    // Gen 0: run through --until oracle
    await scenario.makeRuntime().run({ until: 'oracle' });

    // Gen 1: rewind --from-safe-point oracle and stop at --until verified
    // (oracle safe point remains at gen 0, currentGen is 1, flow_snapshot has stage4 completed)
    await scenario.makeRuntime().resume({ fromSafePoint: 'oracle', until: 'verified' });

    // Plain resume (no fromSafePoint) to final: MUST NOT re-run Stage 4!
    let stage4OracleCallsDuringPlainResume = 0;
    const rtPlain = scenario.makeRuntime(undefined, async (req) => {
      if (req.command === 'verify-oracle' && req.cwd.includes('/stage4-')) {
        stage4OracleCallsDuringPlainResume += 1;
      }
      return undefined;
    });
    const resFinal = await rtPlain.resume({ until: 'final' });
    expect(resFinal.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage4OracleCallsDuringPlainResume).toBe(0);

    const ledger = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.getRunMeta()?.generation).toBe(1);
      // oracle safe point was never re-recorded at gen 1 because Stage 4 stayed skipped
      expect(ledger.getSafePoint('oracle')?.generation).toBe(0);
      expect(ledger.getSafePoint('final')?.generation).toBe(1);
    } finally {
      ledger.close();
    }

    // Also verify plain resume after --from-safe-point verified (bumps gen 1 -> 2)
    await scenario.makeRuntime().resume({ fromSafePoint: 'verified', until: 'verified' });
    let stage4CallsAfterVerifiedRewind = 0;
    const rtPlain2 = scenario.makeRuntime(undefined, async (req) => {
      if (req.command === 'verify-oracle' && req.cwd.includes('/stage4-')) {
        stage4CallsAfterVerifiedRewind += 1;
      }
      return undefined;
    });
    const resFinal2 = await rtPlain2.resume({ until: 'final' });
    expect(resFinal2.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage4CallsAfterVerifiedRewind).toBe(0);
  });

  it('does not synthesize a passing audit gate on mixed promoted+disputed tree T1 != lastAuditedTree T0 (Must-Fix 2)', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'mf2-mixed-promoted-disputed', withOracle: true });

    let coreAuditCalls = 0;
    let appAuditCalls = 0;
    let disputeAdjCalls = 0;
    let sawCoreT1AuditAfterDispute = false;
    let triageCalls = 0;

    const rt = scenario.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        triageCalls += 1;
        // Round 1: promote WP fixing core (creating tree T1) AND dispute app's finding!
        return {
          json: {
            status: 'completed',
            summary: 'Fix core and dispute app',
            outputFiles: [],
            duplicates: [],
            packages: [
              {
                id: 'wp-core',
                title: 'Fix core',
                findingIds: ['parity:core:1'],
                targetUnits: ['core'],
                affectedPaths: ['crates/core/src/impl_core.rs'],
                dependsOn: [],
                designBrief: 'Apply CORE_T1_FIX to impl_core.rs.',
                antiPatterns: ['None'],
                verificationHint: 'Run tests',
              },
            ],
            disputedFindings: [
              {
                findingId: 'parity:app:fp',
                reason: 'false-positive',
                evidence: 'Verified crates/app/src/impl_app.rs satisfies upstream contract cleanly.',
                citedFiles: ['crates/app/src/impl_app.rs'],
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        if (req.taskId?.startsWith('stage5-dispute-')) {
          disputeAdjCalls += 1;
          const matches = [...req.prompt.matchAll(/#### Finding `([^`]+)`/g)].map((m) => m[1]!);
          return {
            json: {
              status: 'completed',
              summary: 'Dismissed app fp',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              verdicts: matches.map((id) => ({ findingId: id, decision: 'dismissed' as const, rationale: 'Confirmed ok' })),
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          coreAuditCalls += 1;
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
          if (core.includes('CORE_T1_FIX')) {
            if (disputeAdjCalls > 0) sawCoreT1AuditAfterDispute = true;
            return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] }, findings: [] } };
          }
          return {
            json: {
              status: 'completed',
              summary: 'core bug',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [{ id: 'parity:core:1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'core bug' }],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          appAuditCalls += 1;
          // Emit parity:app:fp on Sweep 1 (T0) and again on T1 to verify dismissedFindingIds filters it cleanly!
          return {
            json: {
              status: 'completed',
              summary: 'app fp',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [{ id: 'parity:app:fp', severity: 'major', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'false positive' }],
            },
          };
        }
        return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] }, findings: [] } };
      },
      resolver: async (req) => {
        await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// CORE_T1_FIX\npub fn run_core() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'fixed core',
            resolvedFindingIds: ['parity:core:1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(triageCalls).toBe(1);
    expect(disputeAdjCalls).toBe(1);
    // Core shard MUST have been re-audited on T1 after adjudication (not synthesized-passed on stale T0)!
    expect(sawCoreT1AuditAfterDispute).toBe(true);
    expect(coreAuditCalls).toBe(2);
    // App shard was NOT marked lastPassed=true on T0 during adjudication on T1, so Step 2 ran on T1 (and filtered dismissed finding)
    expect(appAuditCalls).toBe(2);
  });

  it('persists triageDisputes and completed WP disputes across mid-batch crash and sets pendingAdjudicationWasZeroEdit on zero-promotion resume (Must-Fix 3)', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'mf3-mid-batch-dispute-crash', maxConvergenceRounds: 4 });
    await scenario.makeRuntime().run({ until: 'oracle' });

    const abortCtrl = new AbortController();
    const rtCrash = scenario.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Triage dispute + 2 WPs',
            outputFiles: [],
            duplicates: [],
            packages: [
              {
                id: 'wp-1',
                title: 'Investigate core-1',
                findingIds: ['parity:core:1'],
                targetUnits: ['core'],
                affectedPaths: ['crates/core/src/impl_core.rs'],
                dependsOn: [],
                designBrief: 'Check core-1.',
                antiPatterns: ['None'],
                verificationHint: 'Run tests',
              },
              {
                id: 'wp-2',
                title: 'Investigate core-2',
                findingIds: ['parity:core:2'],
                targetUnits: ['core'],
                affectedPaths: ['crates/core/src/impl_core.rs'],
                dependsOn: [],
                designBrief: 'Check core-2.',
                antiPatterns: ['None'],
                verificationHint: 'Run tests',
              },
            ],
            disputedFindings: [
              {
                findingId: 'parity:app:triage-d',
                reason: 'false-positive',
                evidence: 'Architect triage dispute with detailed evidence exceeding twenty chars.',
                citedFiles: ['crates/app/src/impl_app.rs'],
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          return {
            json: {
              status: 'completed',
              summary: '2 core findings',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [
                { id: 'parity:core:1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'core 1' },
                { id: 'parity:core:2', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'core 2' },
              ],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          return {
            json: {
              status: 'completed',
              summary: 'app finding',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [
                { id: 'parity:app:triage-d', severity: 'major', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'app d' },
              ],
            },
          };
        }
        return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] }, findings: [] } };
      },
      resolver: async (req) => {
        if (req.taskId?.includes('wp-1')) {
          // WP1 finishes cleanly with zero edits + dispute (persisting wp-1.disputedFindings)
          return {
            json: {
              status: 'completed',
              summary: 'disputed core:1',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              disputedFindings: [
                {
                  findingId: 'parity:core:1',
                  reason: 'already-fixed',
                  evidence: 'WP1 verified crates/core/src/impl_core.rs already implements parity cleanly.',
                  citedFiles: ['crates/core/src/impl_core.rs'],
                },
              ],
              modifiedFiles: [],
            },
          };
        }
        // Simulate mid-batch crash during WP2 (leaving WP2 pending and WP1 + triageDisputes persisted!)
        abortCtrl.abort();
        return { json: { status: 'completed', summary: 'aborted during wp-2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
      },
    });

    await expect(rtCrash.resume({ until: 'verified', signal: abortCtrl.signal })).rejects.toThrow();

    // Verify durable persistence BEFORE resume: activeBatch holds BOTH triageDisputes and wp-1's disputedFindings!
    const ledgerCheck = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
    try {
      const saved = ledgerCheck.loadStage5RemediationState(0, 'verified');
      expect(saved?.activeBatch?.triageDisputes?.map((d) => d.findingId)).toEqual(['parity:app:triage-d']);
      const wp1 = saved?.activeBatch?.packages.find((p) => p.id === 'wp-1');
      expect(wp1?.status).toBe('skipped');
      expect(wp1?.disputedFindings?.map((d) => d.findingId)).toEqual(['parity:core:1']);
      const wp2 = saved?.activeBatch?.packages.find((p) => p.id === 'wp-2');
      expect(wp2?.status).toBe('pending');
    } finally {
      ledgerCheck.close();
    }

    // Resume: WP2 produces zero edits & no disputes (so 0 WPs promoted in the whole batch).
    // BOTH parity:app:triage-d AND parity:core:1 MUST be adjudicated; upholding both counts as zero-edit no-progress #1,
    // and then next round's zero-edit failure triggers stall after 2 consecutive no-progress rounds!
    const adjudicatedIds: string[] = [];
    const rtResume = scenario.makeRuntime({
      architect: async (req) => {
        if (!req.taskId?.startsWith('stage5-triage')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'Next round single WP',
            outputFiles: [],
            duplicates: [],
            packages: [
              {
                id: 'wp-retry',
                title: 'Retry remaining',
                findingIds: ['parity:core:1', 'parity:core:2', 'parity:app:triage-d'],
                targetUnits: ['core', 'app'],
                affectedPaths: ['crates/core/src/impl_core.rs'],
                dependsOn: [],
                designBrief: 'Fix all.',
                antiPatterns: ['None'],
                verificationHint: 'Run tests',
              },
            ],
          },
        };
      },
      auditor: async (req) => {
        if (req.taskId?.startsWith('stage5-dispute-')) {
          const matches = [...req.prompt.matchAll(/#### Finding `([^`]+)`/g)].map((m) => m[1]!);
          adjudicatedIds.push(...matches);
          return {
            json: {
              status: 'completed',
              summary: 'Upheld all',
              outputFiles: [],
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              verdicts: matches.map((id) => ({ findingId: id, decision: 'upheld' as const, rationale: 'Still broken' })),
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'still failing',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
            findings: [{ id: 'parity:core:2', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'core 2' }],
          },
        };
      },
      resolver: async () => ({
        json: {
          status: 'completed',
          summary: 'no edits',
          resolvedFindingIds: [],
          unresolvedFindingIds: [],
          modifiedFiles: [],
        },
      }),
    });

    await expect(rtResume.resume({ until: 'verified' })).rejects.toThrow(/Stage 5 convergence stalled/i);
    expect(adjudicatedIds.sort()).toEqual(['parity:app:triage-d', 'parity:core:1']);
  });

  it('repairs coldVerify failures directly in cold mode without warm re-verify and fails cleanly when unrollbackable (Must-Fix 4)', async () => {
    // Part A: Cold verification fails on stale-cache-masked bug; guard skips warm verify,
    // passes coldVerify diagnostics to resolver, verifies repair COLD (no CARGO_TARGET_DIR), and certifies!
    const scenarioA = await setupTwoUnitWorkspace({ label: 'mf4-cold-repair', maxConvergenceRounds: 4 });
    await scenarioA.makeRuntime().run({ until: 'oracle' });

    const testEnvLog: Array<{ readonly warm: boolean; readonly hasFix: boolean }> = [];
    let repairPrompts: string[] = [];
    const rtA = scenarioA.makeRuntime(
      {
        resolver: async (req) => {
          if (req.taskId?.startsWith('stage5-oracle-repair')) {
            repairPrompts.push(req.prompt);
            await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// COLD_FIXED\npub fn run_core() -> i32 { 1 }\n');
            return {
              json: {
                status: 'completed',
                summary: 'Fixed cold-only failure',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/core/src/impl_core.rs'],
              },
            };
          }
          return { json: { status: 'completed', summary: 'noop', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        },
      },
      async (req) => {
        if (req.command === 'mock-test') {
          const warm = req.env?.['CARGO_TARGET_DIR'] !== undefined;
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
          const hasFix = core.includes('COLD_FIXED');
          testEnvLog.push({ warm, hasFix });
          if (!warm && !hasFix) {
            return { exitCode: 1, stdout: '', stderr: 'COLD_ONLY_FAILURE_DIAG: missing cold symbol', durationMs: 1, timedOut: false };
          }
          return undefined;
        }
        return undefined;
      },
    );

    // Rewind --from-safe-point oracle bumps gen 0 -> 1 so Stage 5 must run mandatory cold verification
    const resA = await rtA.resume({ fromSafePoint: 'oracle', until: 'verified' });
    expect(resA.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(repairPrompts).toHaveLength(1);
    expect(repairPrompts[0]).toContain('COLD_ONLY_FAILURE_DIAG');
    // Zero warm test executions happened during coldVerify -> cold guard repair!
    expect(testEnvLog.every((e) => !e.warm)).toBe(true);
    expect(testEnvLog).toEqual([
      { warm: false, hasFix: false }, // initial coldVerify failed
      { warm: false, hasFix: true },  // in-lease cold repair verification passed!
    ]);

    // Part B: Unrollbackable coldVerify failure (rollbackTargetTree === activeTree) with failed repair
    // fails cleanly without a no-op rollback loop!
    const scenarioB = await setupTwoUnitWorkspace({ label: 'mf4-unrollbackable-cold', maxConvergenceRounds: 4 });
    await scenarioB.makeRuntime().run({ until: 'oracle' });

    let coldTestCallsB = 0;
    const rtB = scenarioB.makeRuntime(
      {
        resolver: async () => ({
          json: {
            status: 'completed',
            summary: 'cannot fix',
            resolvedFindingIds: [],
            unresolvedFindingIds: [],
            modifiedFiles: [],
          },
        }),
      },
      async (req) => {
        if (req.command === 'mock-test' && req.env?.['CARGO_TARGET_DIR'] === undefined) {
          coldTestCallsB += 1;
          return { exitCode: 1, stdout: '', stderr: 'UNFIXABLE_COLD_ERR', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    await expect(rtB.resume({ fromSafePoint: 'oracle', until: 'verified' })).rejects.toThrow(
      /cannot be rolled back|verification failed/i,
    );
    // Only 1 cold verify ran (no pointless no-op rollback + repeat rounds!)
    expect(coldTestCallsB).toBe(1);
  });

  it('falls through to resolver repair when post-finalization cold verification fails after warm pass, and skips re-verify for zero-edit finalization roles on cold-certified tree (Must-Fix 5 & Should-Fix 2)', async () => {
    const scenario = await setupTwoUnitWorkspace({
      label: 'mf5-final-cold-fallthrough',
      maxFinalRetries: 2,
    });

    const resolverPrompts: string[] = [];
    let finalBuildCallsForDocWriter = 0;
    let e2eResolverCall = 0;

    const rt = scenario.makeRuntime(
      {
        'e2e-tester': async (req) => {
          await writeTargetFile(req.cwd, 'tests/e2e.rs', '// E2E_BROKEN_ALL\n#[test] fn e2e() {}\n');
          return {
            json: {
              status: 'completed',
              summary: 'Added e2e test',
              outputFiles: ['tests/e2e.rs'],
              suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['core'], scenarios: ['s1'] }],
            },
          };
        },
        'doc-writer': async () => ({
          // Zero edits on already cold-certified tree -> Should-Fix 2 skips redundant verification!
          json: {
            status: 'completed',
            summary: 'No doc edits needed',
            outputFiles: [],
            documents: [],
          },
        }),
        resolver: async (req) => {
          resolverPrompts.push(req.prompt);
          e2eResolverCall += 1;
          if (e2eResolverCall === 1) {
            // Attempt 1 repair: passes warm verification (attempt 2), FAILS cold verification!
            await writeTargetFile(req.cwd, 'tests/e2e.rs', '// E2E_WARM_ONLY\n#[test] fn e2e() {}\n');
          } else {
            // Attempt 2 repair (triggered by coldRes fallthrough!): passes cold verification!
            await writeTargetFile(req.cwd, 'tests/e2e.rs', '// E2E_COLD_OK\n#[test] fn e2e() {}\n');
          }
          return {
            json: {
              status: 'completed',
              summary: `e2e repair ${e2eResolverCall}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['tests/e2e.rs'],
            },
          };
        },
      },
      async (req) => {
        if (req.command === 'mock-build' && req.cwd.includes('final-doc-writer')) {
          finalBuildCallsForDocWriter += 1;
        }
        if (req.command === 'mock-test') {
          const e2e = await readFile(join(req.cwd, 'tests/e2e.rs'), 'utf-8').catch(() => '');
          const warm = req.env?.['CARGO_TARGET_DIR'] !== undefined;
          if (e2e.includes('E2E_BROKEN_ALL')) {
            return { exitCode: 1, stdout: '', stderr: 'E2E_INITIAL_ERR', durationMs: 1, timedOut: false };
          }
          if (e2e.includes('E2E_WARM_ONLY') && !warm) {
            return { exitCode: 1, stdout: '', stderr: 'E2E_COLD_FINAL_ERR', durationMs: 1, timedOut: false };
          }
        }
        return undefined;
      },
    );

    const res = await rt.run({ until: 'final' });
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // Resolver was called twice: once for initial failure, and ONCE MORE when attempt 2 warm passed but cold failed!
    expect(e2eResolverCall).toBe(2);
    expect(resolverPrompts[1]).toContain('E2E_COLD_FINAL_ERR');
    // Should-Fix 2: zero-edit doc-writer on already cold-certified tree ran 0 post-doc-writer builds!
    expect(finalBuildCallsForDocWriter).toBe(0);
  });

  it('routes cross-shard finding ID collisions by dupKey and isolates prefixed dispute counts and history (Must-Fix 6)', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'mf6-collision-routing' });
    await scenario.makeRuntime().run({ until: 'oracle' });

    const state = createStage5CrossUnitAuditState({
      plan: { units: TWO_UNITS },
      spec: scenario.spec,
      routedAuditObs: [],
    });

    // Shard order in auditState.shards is alphabetical: public-boundary:app, public-boundary:core, workspace-seam
    const fAppPrimary: GateFinding = {
      id: 'F-COLLIDE',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/app/src/a.rs',
      line: 10,
      message: 'app defect (first shard owner of unprefixed F-COLLIDE)',
    };
    const fCoreDistinct: GateFinding = {
      id: 'F-COLLIDE',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/core/src/b.rs',
      line: 99,
      message: 'unrelated core defect sharing raw ID',
    };
    const fWorkspaceDupOfApp: GateFinding = {
      id: 'F-COLLIDE',
      severity: 'major',
      category: 'parity',
      filePath: './crates/app/src/a.rs',
      line: 10,
      message: 'same app defect seen by workspace shard',
    };

    const coreSt = state.shardStates.get('public-boundary:core')!;
    const appSt = state.shardStates.get('public-boundary:app')!;
    const wsSt = state.shardStates.get('workspace-seam')!;
    coreSt.sweepsRun = 1;
    appSt.sweepsRun = 1;
    wsSt.sweepsRun = 1;
    appSt.frozenQueue.set(fAppPrimary.id, fAppPrimary);
    coreSt.frozenQueue.set(fCoreDistinct.id, fCoreDistinct);
    wsSt.frozenQueue.set(fWorkspaceDupOfApp.id, fWorkspaceDupOfApp);

    // Unprefixed 'F-COLLIDE' matches app + workspace-seam (same dupKey as first matching shard), NOT core (different file/line)!
    const unprefixedOwners = resolveFindingShardOwners(state, 'F-COLLIDE');
    expect(unprefixedOwners.map((o) => o.shard.id)).toEqual([
      'public-boundary:app',
      'workspace-seam',
    ]);

    // Prefixed 'public-boundary:core:F-COLLIDE' matches ONLY core!
    const prefixedOwners = resolveFindingShardOwners(state, 'public-boundary:core:F-COLLIDE');
    expect(prefixedOwners.map((o) => o.shard.id)).toEqual(['public-boundary:core']);

    // Run dispute adjudication on prefixed 'public-boundary:core:F-COLLIDE' (upheld):
    // MUST record disputeCounts & findingHistory ONLY under 'public-boundary:core:F-COLLIDE', NEVER under raw 'F-COLLIDE'!
    const gitRepo = fakeWs.createGitRepo({
      targetRoot: scenario.targetDir,
      stateDir: scenario.stateDir,
      runId: 'run-mf6-collision-routing',
    });
    const tipCommit = await gitRepo.getTipCommit();
    const tipTree = await gitRepo.getCommitTree(tipCommit);
    appSt.lastAuditedTree = tipTree;
    coreSt.lastAuditedTree = tipTree;
    wsSt.lastAuditedTree = tipTree;

    const disputeCounts: Record<string, number> = {};
    const findingHistory: Record<string, import('../../src/spec/contracts.js').RemediationFindingAttempt[]> = {};
    const dismissed = new Set<string>();

    const fakeCtx = {
      spec: scenario.spec,
      getGeneration: () => 0,
      worktreePool: {
        acquire: async () => ({
          path: scenario.targetDir,
          env: {},
          release: async () => undefined,
        }),
      },
      promptAssembler: { assemble: async () => ({ stable: '', dynamic: '' }) },
      launcher: {
        launch: async () => ({
          ok: true as const,
          output: {
            status: 'completed' as const,
            summary: 'upheld core collision',
            outputFiles: [],
            coverage: { checkedFiles: ['crates/core/src/b.rs'], checkedSymbols: ['run_core'] },
            verdicts: [{ findingId: 'F-COLLIDE', decision: 'upheld' as const, rationale: 'Core bug persists' }],
          },
        }),
      },
      getMcpServers: () => ({}),
      progress: { notify: () => undefined },
      logger: { info: () => undefined, warn: () => undefined, debug: () => undefined, error: () => undefined },
    } as unknown as import('../../src/pipeline/types.js').PipelineContext;

    const adj = await runStage5DisputeAdjudication({
      ctx: fakeCtx,
      commitOid: tipCommit,
      treeOid: tipTree,
      scopeLabel: 'verified',
      round: 1,
      auditState: state,
      disputes: [
        {
          findingId: 'public-boundary:core:F-COLLIDE',
          reason: 'false-positive',
          evidence: 'Disputing only the core shard collision finding with enough detail.',
          citedFiles: ['crates/core/src/b.rs'],
        },
      ],
      dismissedFindingIds: dismissed,
      disputeCounts,
      findingHistory,
    });

    expect(adj.upheldCount).toBe(1);
    expect(disputeCounts['public-boundary:core:F-COLLIDE']).toBe(1);
    expect(disputeCounts['F-COLLIDE']).toBeUndefined();
    expect(findingHistory['public-boundary:core:F-COLLIDE']).toHaveLength(1);
    expect(findingHistory['F-COLLIDE']).toBeUndefined();
  });

  it('retains stage4HandoffFindings and stage4_oracle_state until EVERY audit shard completes Sweep 1 (Must-Fix 7)', async () => {
    const scenario = await setupTwoUnitWorkspace({ label: 'mf7-handoff-all-shards', maxConvergenceRounds: 4 });
    await scenario.makeRuntime().run({ until: 'oracle' });

    // Seed a Stage 4 handoff finding routed to shard public-boundary:app
    const ledgerSeed = new RunLedger(join(scenario.stateDir, 'run.db'));
    try {
      ledgerSeed.saveStage4OracleState(0, {
        scopeLabel: 'oracle',
        findingHistory: {},
        handoffFindings: [
          {
            id: 's4-handoff:app:1',
            severity: 'major',
            category: 'parity',
            filePath: 'crates/app/src/impl_app.rs',
            message: 'Stage 4 diff-audit handoff for app shard',
          },
        ],
      });
    } finally {
      ledgerSeed.close();
    }

    let appAttempts = 0;
    let appSawHandoffOnSweep1 = false;
    let oracleStateClearedAfterRound1: boolean | undefined;

    const rt = scenario.makeRuntime({
      auditor: async (req) => {
        if (req.prompt.includes('Shard `public-boundary:app`')) {
          appAttempts += 1;
          // Round 1 (first two calls = initial + 1 retry): fail invocation so app shard stays at sweepsRun = 0!
          if (appAttempts <= 2) {
            return {
              json: {
                // Invalid payload (missing coverage) -> triggers schema/invocation failure on app shard
                status: 'failed',
                summary: 'transient app shard outage',
              },
            };
          }
          // Round 2: app shard finally runs Sweep 1 and MUST still see the Stage 4 handoff finding!
          if (req.prompt.includes('s4-handoff:app:1')) {
            appSawHandoffOnSweep1 = true;
          }
          return {
            json: {
              status: 'completed',
              summary: 'app clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/app/src/impl_app.rs'], checkedSymbols: ['run_app'] },
              findings: [],
            },
          };
        }
        if (req.prompt.includes('Shard `public-boundary:core`')) {
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
          if (core.includes('CORE_FIXED_MF7')) {
            return {
              json: {
                status: 'completed',
                summary: 'core clean',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
                findings: [],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'core actionable finding',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/impl_core.rs'], checkedSymbols: ['run_core'] },
              findings: [
                { id: 'parity:core:mf7', severity: 'critical', category: 'parity', filePath: 'crates/core/src/impl_core.rs', message: 'fix core' },
              ],
            },
          };
        }
        return {
          json: {
            status: 'completed',
            summary: 'ws clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
      resolver: async (req) => {
        // Check stage4_oracle_state during Round 1 remediation (after core & ws completed Sweep 1, while app is still sweepsRun === 0)
        if (oracleStateClearedAfterRound1 === undefined) {
          const l = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
          try {
            oracleStateClearedAfterRound1 = l.loadStage4OracleState(0, 'oracle') === undefined;
          } finally {
            l.close();
          }
        }
        await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', '// CORE_FIXED_MF7\npub fn run_core() -> i32 { 1 }\n');
        return {
          json: {
            status: 'completed',
            summary: 'fixed core',
            resolvedFindingIds: ['parity:core:mf7'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/core/src/impl_core.rs'],
          },
        };
      },
    });

    const res = await rt.resume({ until: 'verified' });
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // After Round 1, stage4_oracle_state MUST NOT have been cleared because app shard had sweepsRun === 0!
    expect(oracleStateClearedAfterRound1).toBe(false);
    // On Round 2, app shard received the handoff finding on its Sweep 1!
    expect(appSawHandoffOnSweep1).toBe(true);
    // Once all shards completed Sweep 1, stage4_oracle_state IS cleared!
    const ledgerEnd = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledgerEnd.loadStage4OracleState(0, 'oracle')).toBeUndefined();
    } finally {
      ledgerEnd.close();
    }
  });
});
