/**
 * Focused tests for Stage 4 Phase 4B Architect-Triaged Cross-Unit Audit Remediation.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Stage4RemediationPlan } from '../../src/agents/index.js';
import {
  AamfRuntime,
  MAX_WORK_PACKAGES_PER_BATCH,
  buildStage4SourceContextSection,
  createStage4CrossUnitAuditState,
  evaluateStage4DiffAuditTrigger,
  formatDiffAuditFindingsSection,
  formatPhase4bOracleAttributionSection,
  hydrateStage4AuditState,
  normalizeRemediationPlan,
  serializeStage4AuditState,
  shouldBypassStage4Triage,
} from '../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type GateFinding,
  type SandboxExecRequest,
  type SandboxExecResult,
  type Stage4FindingAttempt,
  type Stage4RemediationBatch,
} from '../../src/spec/index.js';
import { detectProductionDiffHardRisk, isTestFilePath } from '../../src/verification/index.js';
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

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'stage4-remediation-tests');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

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
  await rm(SCRATCH_ROOT, { recursive: true, force: true }).catch(() => undefined);
});

const TWO_UNITS: CompilationUnitSpec[] = [
  { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
  { id: 'u2', name: 'Engine', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: ['u1'] },
];

async function setupTwoUnitSource(root: string): Promise<{ sourceDir: string; targetDir: string; stateDir: string }> {
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  await mkdir(join(sourceDir, 'src'), { recursive: true });
  await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x; }\n');
  await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x; }\n');
  return { sourceDir, targetDir, stateDir };
}

async function runTwoUnitScenario(options: {
  readonly label: string;
  readonly maxStage4Rounds?: number;
  readonly stage4ParallelWidth?: number;
  readonly concurrency?: number;
  readonly stage4AuditFreezeAfterSweeps?: number;
  readonly policy?: Record<string, unknown>;
  readonly overrides: Partial<Record<AgentRole, (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>>>;
  readonly onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>;
  readonly signal?: AbortSignal;
}) {
  const root = await makeTestDir(options.label);
  const { sourceDir, targetDir, stateDir } = await setupTwoUnitSource(root);
  const makeSpec = () =>
    parseMigrationSpec({
      projectName: `stage4-${options.label}`,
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
        maxStage4Rounds: options.maxStage4Rounds ?? 4,
        stage4ParallelWidth: options.stage4ParallelWidth ?? 2,
        ...(options.stage4AuditFreezeAfterSweeps !== undefined
          ? { stage4AuditFreezeAfterSweeps: options.stage4AuditFreezeAfterSweeps }
          : {}),
      },
      ...(options.policy ? { policy: options.policy } : {}),
      agents: { runtime: 'replay', concurrency: options.concurrency ?? options.stage4ParallelWidth ?? 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

  const makeRuntime = (
    overrides = options.overrides,
    onOfflineExec = options.onOfflineExec,
  ) =>
    new AamfRuntime(makeSpec(), {
      ...fakeWs.runtimeOptions,
      runId: `run-${options.label}`,
      sandbox: createMockSandbox(makeStandardAgentHandler(TWO_UNITS, overrides), onOfflineExec),
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/alpha.c', symbolName: 'alpha' },
        { path: 'src/beta.c', symbolName: 'beta' },
      ]),
    });

  const runtime = makeRuntime();
  return { root, sourceDir, targetDir, stateDir, makeSpec, makeRuntime, runtime };
}

describe('Stage 4 Phase 4B remediation unit invariants', () => {
  it('bypasses triage only for <=2 findings in <=1 unit with zero prior attempt history', () => {
    const f1: GateFinding = {
      id: 'parity:u1:1',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/u1/src/a.rs',
      message: 'u1 bug 1',
    };
    const f2: GateFinding = {
      id: 'parity:u1:2',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/u1/src/b.rs',
      message: 'u1 bug 2',
    };
    const f3: GateFinding = {
      id: 'parity:u1:3',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/u1/src/c.rs',
      message: 'u1 bug 3',
    };
    const fU2: GateFinding = {
      id: 'parity:u2:1',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/u2/src/x.rs',
      message: 'u2 bug 1',
    };
    const fCrossRepair: GateFinding = {
      id: 'unwired:u2:seam',
      severity: 'critical',
      category: 'unwired-integration',
      filePath: 'crates/u2/src/x.rs',
      repairPaths: ['crates/u1/src/a.rs', 'crates/u2/src/x.rs'],
      message: 'cross-unit seam',
    };
    const priorAttempt: Stage4FindingAttempt = {
      round: 1,
      workPackageId: 'wp-1',
      outcome: 'promoted',
      summary: 'Attempted local fix',
      modifiedFiles: ['crates/u1/src/a.rs'],
    };

    // <=2 findings in 1 unit with no prior history -> bypass
    expect(shouldBypassStage4Triage([f1], TWO_UNITS, {})).toBe(true);
    expect(shouldBypassStage4Triage([f1, f2], TWO_UNITS, {})).toBe(true);

    // >=3 findings -> run architect triage
    expect(shouldBypassStage4Triage([f1, f2, f3], TWO_UNITS, {})).toBe(false);
    // Cross-unit findings (or cross-unit repairPaths) -> run architect triage
    expect(shouldBypassStage4Triage([f1, fU2], TWO_UNITS, {})).toBe(false);
    expect(shouldBypassStage4Triage([fCrossRepair], TWO_UNITS, {})).toBe(false);
    // Prior attempt in findingHistory -> run architect triage
    expect(shouldBypassStage4Triage([f1], TWO_UNITS, { [f1.id]: [priorAttempt] })).toBe(false);
  });

  it('collapses cross-shard duplicates, auto-packs omitted findings, filters unknown IDs, topologically sorts, and caps at 5 WPs', () => {
    const blocking: GateFinding[] = [
      { id: 'f-canon', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'canonical defect' },
      { id: 'f-dup', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'duplicate from second shard' },
      { id: 'f-dep', severity: 'major', category: 'parity', filePath: 'crates/u2/src/b.rs', message: 'downstream consumer defect' },
      { id: 'f-omitted', severity: 'critical', category: 'missing-export', filePath: 'crates/u2/src/c.rs', message: 'omitted by architect' },
      { id: 'f-4', severity: 'minor', category: 'parity', filePath: 'crates/u1/src/d.rs', message: 'extra 4' },
      { id: 'f-5', severity: 'minor', category: 'parity', filePath: 'crates/u1/src/e.rs', message: 'extra 5' },
      { id: 'f-6', severity: 'minor', category: 'parity', filePath: 'crates/u1/src/f.rs', message: 'extra 6' },
    ];

    const plan: Stage4RemediationPlan = {
      status: 'completed',
      summary: 'Plan with duplicate, unknown ID, reversed dependency order, and omitted finding',
      outputFiles: [],
      duplicates: [
        { duplicateId: 'f-dup', canonicalId: 'f-canon', reason: 'Same lock bug seen in 2 shards' },
        { duplicateId: 'f-unknown', canonicalId: 'f-canon', reason: 'Hallucinated ID' },
      ],
      packages: [
        {
          id: 'wp-consumer',
          title: 'Update downstream consumer',
          findingIds: ['f-dep', 'f-nonexistent'],
          targetUnits: ['u2'],
          affectedPaths: ['crates/u2/src/b.rs'],
          dependsOn: ['wp-core'],
          designBrief: 'Wire consumer to new core seam.',
          antiPatterns: ['No local snapshot'],
          verificationHint: 'Run tests',
        },
        {
          id: 'wp-core',
          title: 'Refactor core lock seam',
          findingIds: ['f-canon'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/a.rs'],
          dependsOn: [],
          designBrief: 'Fix core lock seam.',
          antiPatterns: ['No unsafe workaround'],
          verificationHint: 'Run tests',
        },
        {
          id: 'wp-extra-4',
          title: 'Extra 4',
          findingIds: ['f-4'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/d.rs'],
          dependsOn: [],
          designBrief: 'Fix 4',
          antiPatterns: ['None'],
          verificationHint: 'Run tests',
        },
        {
          id: 'wp-extra-5',
          title: 'Extra 5',
          findingIds: ['f-5'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/e.rs'],
          dependsOn: [],
          designBrief: 'Fix 5',
          antiPatterns: ['None'],
          verificationHint: 'Run tests',
        },
        {
          id: 'wp-extra-6',
          title: 'Extra 6',
          findingIds: ['f-6'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/f.rs'],
          dependsOn: [],
          designBrief: 'Fix 6',
          antiPatterns: ['None'],
          verificationHint: 'Run tests',
        },
      ],
    };

    const normalized = normalizeRemediationPlan(plan, blocking, TWO_UNITS, 'Run mock-test');
    expect(normalized.omittedCount).toBe(1);
    expect(normalized.catchAllIncluded).toBe(true);
    expect(normalized.packages.length).toBe(MAX_WORK_PACKAGES_PER_BATCH);

    // wp-core MUST precede wp-consumer, and catch-all critical finding MUST be prioritized into top 5
    const ids = normalized.packages.map((p) => p.id);
    expect(ids.indexOf('wp-core')).toBeLessThan(ids.indexOf('wp-consumer'));
    expect(ids).toContain('wp-catchall');
    const catchAll = normalized.packages.find((p) => p.id === 'wp-catchall')!;
    expect(catchAll.findingIds).toEqual(['f-omitted']);

    // Unknown ID filtered out of wp-consumer and duplicates
    const consumer = normalized.packages.find((p) => p.id === 'wp-consumer')!;
    expect(consumer.findingIds).toEqual(['f-dep']);
    expect(normalized.duplicates).toEqual([
      { duplicateId: 'f-dup', canonicalId: 'f-canon', reason: 'Same lock bug seen in 2 shards' },
    ]);
  });

  it('normalizes whitespace fallbacks, transitive duplicate chains, duplicate cycles, and cyclic topological sort preserving downstream order', () => {
    const blocking: GateFinding[] = [
      { id: 'f-a', severity: 'major', category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'root bug a' },
      { id: 'f-b', severity: 'major', category: 'parity', filePath: 'crates/u1/src/b.rs', message: 'cycle bug b' },
      { id: 'f-d', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/d.rs', message: 'downstream critical d' },
      { id: 'f-dup-mid', severity: 'major', category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'mid dup' },
      { id: 'f-dup-leaf', severity: 'major', category: 'parity', filePath: 'crates/u1/src/a.rs', message: 'leaf dup' },
      { id: 'f-cyc-1', severity: 'minor', category: 'parity', filePath: 'crates/u2/src/c1.rs', message: 'dup cycle 1' },
      { id: 'f-cyc-2', severity: 'minor', category: 'parity', filePath: 'crates/u2/src/c2.rs', message: 'dup cycle 2' },
    ];

    const plan: Stage4RemediationPlan = {
      status: 'completed',
      summary: 'Transitive duplicates, cyclic deps with high-priority downstream, and whitespace-only fields',
      outputFiles: [],
      duplicates: [
        { duplicateId: 'f-dup-leaf', canonicalId: 'f-dup-mid', reason: 'chain C -> B' },
        { duplicateId: 'f-dup-mid', canonicalId: 'f-a', reason: 'chain B -> A' },
        { duplicateId: 'f-cyc-1', canonicalId: 'f-cyc-2', reason: 'cycle 1 -> 2' },
        { duplicateId: 'f-cyc-2', canonicalId: 'f-cyc-1', reason: 'cycle 2 -> 1' },
      ],
      packages: [
        {
          id: 'wp-d',
          title: '   ',
          findingIds: ['f-d'],
          targetUnits: [' u2 ', ''],
          affectedPaths: ['crates/u2/src/d.rs'],
          dependsOn: [' wp-b '],
          designBrief: '   ',
          antiPatterns: ['  '],
          verificationHint: '  ',
        },
        {
          id: 'wp-a',
          title: 'Cycle A',
          findingIds: ['f-a'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/a.rs'],
          dependsOn: ['wp-b'],
          designBrief: 'Break lock cycle A',
          antiPatterns: ['No hack'],
          verificationHint: 'test',
        },
        {
          id: 'wp-b',
          title: 'Cycle B',
          findingIds: ['f-b'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/b.rs'],
          dependsOn: ['wp-a'],
          designBrief: 'Break lock cycle B',
          antiPatterns: ['No hack'],
          verificationHint: 'test',
        },
      ],
    };

    const normalized = normalizeRemediationPlan(plan, blocking, TWO_UNITS, 'Run fallback-test');
    const ids = normalized.packages.map((p) => p.id);
    // wp-d is critical, NOT in the wp-a <-> wp-b cycle, and depends on wp-b -> MUST come AFTER wp-b!
    expect(ids.indexOf('wp-b')).toBeLessThan(ids.indexOf('wp-d'));
    const wpD = normalized.packages.find((p) => p.id === 'wp-d')!;
    expect(wpD.title).toBe('Remediate wp-d');
    expect(wpD.designBrief).toContain('f-d');
    expect(wpD.targetUnits).toEqual(['u2']);
    expect(wpD.dependsOn).toEqual(['wp-b']);
    expect(wpD.verificationHint).toBe('Run fallback-test');

    // Transitive duplicates resolved to canonical 'f-a'; cyclic duplicates were NOT accepted and landed in wp-catchall
    expect(normalized.duplicates).toEqual([
      { duplicateId: 'f-dup-leaf', canonicalId: 'f-a', reason: 'chain C -> B' },
      { duplicateId: 'f-dup-mid', canonicalId: 'f-a', reason: 'chain B -> A' },
    ]);
    const catchAll = normalized.packages.find((p) => p.id === 'wp-catchall')!;
    expect(catchAll.findingIds).toEqual(['f-cyc-1', 'f-cyc-2']);
  });

  it('builds bounded source-context sections and evaluates deterministic diff-audit triggers without duplicate regexes', () => {
    const units: CompilationUnitSpec[] = [
      {
        id: 'api',
        name: 'API',
        targetPath: 'crates/api',
        sourceFiles: Array.from({ length: 25 }, (_, i) => `src/api_${i}.c`),
        dependsOn: ['core'],
        isPublicBoundary: true,
      },
      {
        id: 'core',
        name: 'Core',
        targetPath: 'crates/core',
        sourceFiles: ['src/core.c'],
        dependsOn: [],
      },
    ];
    const plan = {
      units,
      boundaryContracts: [
        { unitId: 'api', contract: 'Preserve C ABI return codes', sharedTypes: ['ApiStatus'] },
        { unitId: 'core', contract: 'Lock-free page cache', sharedTypes: [] },
      ],
    };

    expect(buildStage4SourceContextSection({ frozenPlan: plan }, { extraPaths: ['README.md'] })).toBeUndefined();
    const section = buildStage4SourceContextSection(
      { frozenPlan: plan },
      {
        targetUnitIds: ['api'],
        findings: [{ id: 'f1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/p.rs', message: 'bug' }],
      },
    )!;
    expect(section).toContain('src/api_0.c');
    expect(section).toContain('(+5 more; use Lore MCP to inspect)');
    expect(section).toContain('src/core.c');
    expect(section).toContain('Preserve C ABI return codes (shared types: ApiStatus)');
    expect(section).toContain('never introduce stubs, test-specific special cases');

    expect(isTestFilePath('crates/core/tests/unit.rs')).toBe(true);
    expect(isTestFilePath('crates/core/src/page.rs')).toBe(false);

    // Test-only & deleted production files do NOT trigger diff audit
    expect(
      evaluateStage4DiffAuditTrigger(
        [
          { path: 'crates/core/tests/t.rs', status: 'A' },
          { path: 'crates/core/src/old.rs', status: 'D' },
        ],
        '',
        units,
      ).shouldAudit,
    ).toBe(false);

    // Structural & hard-risk triggers all fire deterministically
    const riskDiff = [
      'diff --git a/crates/core/src/page.rs b/crates/core/src/page.rs',
      '+++ b/crates/core/src/page.rs',
      '@@ -1 +1,3 @@',
      '+#[repr(C)]',
      '+pub unsafe fn read_hdr() {}',
    ].join('\n');
    expect(detectProductionDiffHardRisk(riskDiff)).toMatchObject({
      hasWireOrAbi: true,
      hasConcurrencyUnsafeOrPlatform: true,
    });

    const trig = evaluateStage4DiffAuditTrigger(
      [
        { path: 'crates/core/src/new_mod.rs', status: 'A' },
        { path: 'crates/api/src/lib.rs', status: 'M' },
      ],
      riskDiff,
      units,
    );
    expect(trig.shouldAudit).toBe(true);
    expect(trig.reasons).toEqual([
      'new-production-file',
      'cross-unit-seam-edit',
      'public-boundary-edit',
      'wire-format-or-external-abi',
      'concurrency-unsafe-or-platform',
    ]);
    expect(formatDiffAuditFindingsSection([])).toBeUndefined();
    expect(
      formatDiffAuditFindingsSection([
        { id: 'da:1', severity: 'critical', category: 'parity', filePath: 'crates/api/src/lib.rs', line: 9, message: 'divergent error code' },
      ]),
    ).toContain('da:1');
  });

  it('serializes and hydrates audit shard state cleanly and clears remediation state on bumpGeneration', async () => {
    const root = await makeTestDir('ledger-and-audit-hydration');
    const spec = parseMigrationSpec({
      projectName: 'hydration-test',
      source: { path: join(root, 'src'), language: 'c' },
      target: { outputPath: join(root, 'out'), language: 'rust' },
      pipeline: { stateDir: join(root, 'state') },
    });

    const plan = { units: TWO_UNITS, boundaryContracts: [], cycleBreaks: [] };
    const state1 = createStage4CrossUnitAuditState({ plan, spec, routedAuditObs: [] });
    const wsShard = state1.shardStates.get('workspace-seam')!;
    wsShard.sweepsRun = 2;
    wsShard.lastAuditedTree = 'a'.repeat(40);
    wsShard.frozenQueue.set('f-1', {
      id: 'f-1',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/u1/src/a.rs',
      message: 'frozen bug',
    });
    wsShard.activeRegressions.set('r-1', {
      id: 'r-1',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/u2/src/b.rs',
      message: 'regression bug',
      causedByChange: 'crates/u2/src/b.rs::run',
    });
    wsShard.strictFrozenRegressionsAdded = 1;
    wsShard.strictFrozenBaselineSize = 1;
    wsShard.lastPassed = false;
    wsShard.lastCheckedFiles = ['crates/u1/src/a.rs'];
    wsShard.lastCheckedSymbols = ['run_u1'];

    const snapshots = serializeStage4AuditState(state1);
    const state2 = createStage4CrossUnitAuditState({ plan, spec, routedAuditObs: [] });
    hydrateStage4AuditState(state2, [
      ...snapshots,
      {
        shardId: 'removed-shard-id',
        sweepsRun: 9,
        frozenQueue: [],
        activeRegressions: [],
        strictFrozenRegressionsAdded: 0,
        lastPassed: true,
        lastCheckedFiles: [],
        lastCheckedSymbols: [],
      },
    ]);

    const hydrated = state2.shardStates.get('workspace-seam')!;
    expect(hydrated.sweepsRun).toBe(2);
    expect(hydrated.lastAuditedTree).toBe('a'.repeat(40));
    expect([...hydrated.frozenQueue.keys()]).toEqual(['f-1']);
    expect([...hydrated.activeRegressions.keys()]).toEqual(['r-1']);
    expect(hydrated.strictFrozenRegressionsAdded).toBe(1);
    expect(hydrated.strictFrozenBaselineSize).toBe(1);
    expect(hydrated.lastCheckedFiles).toEqual(['crates/u1/src/a.rs']);
    expect(state2.shardStates.has('removed-shard-id')).toBe(false);

    // Ledger persistence + generation fencing + bumpGeneration clearing
    const ledger = new RunLedger(join(root, 'state', 'run.db'));
    try {
      ledger.initRun({
        runId: 'run-remediation-ledger',
        planHash: 'hash-1',
        activeCommit: '1'.repeat(40),
      });
      ledger.saveStage4RemediationState(0, {
        scopeLabel: 'verified',
        auditShards: snapshots,
        findingHistory: {
          'f-1': [{ round: 1, workPackageId: 'wp-1', outcome: 'promoted', summary: 'fix', modifiedFiles: ['crates/u1/src/a.rs'] }],
        },
      });
      const loaded = ledger.loadStage4RemediationState(0, 'verified');
      expect(loaded?.auditShards).toHaveLength(1);
      expect(loaded?.findingHistory['f-1']).toHaveLength(1);

      const nextGen = ledger.bumpGeneration('2'.repeat(40), 'rewind');
      expect(nextGen).toBe(1);
      expect(ledger.loadStage4RemediationState(0, 'verified')).toBeUndefined();
      expect(ledger.loadStage4RemediationState(1, 'verified')).toBeUndefined();
    } finally {
      ledger.close();
    }

    // Attribution formatting helper
    const batch: Stage4RemediationBatch = {
      batchId: 'stage4-batch-verified-r1',
      batchMode: 'audit',
      sourceRound: 1,
      preBatchCommit: '1'.repeat(40),
      preBatchTree: 'a'.repeat(40),
      lastPromotedCommit: '2'.repeat(40),
      lastPromotedTree: 'b'.repeat(40),
      packages: [
        {
          id: 'wp-1',
          title: 'Unify seam',
          findingIds: ['f-1'],
          targetUnits: ['u1'],
          affectedPaths: ['crates/u1/src/a.rs'],
          dependsOn: [],
          designBrief: 'Unify',
          antiPatterns: ['None'],
          verificationHint: 'test',
          status: 'promoted',
          commitOid: '2'.repeat(40),
          modifiedFiles: ['crates/u1/src/a.rs'],
        },
      ],
    };
    const attr = formatPhase4bOracleAttributionSection(batch);
    expect(attr).toContain('wp-1');
    expect(attr).toContain('Unify seam');
    expect(attr).toContain('crates/u1/src/a.rs');
  });
});

describe('Stage 4 Phase 4B end-to-end runtime behavior', () => {
  it('executes sequential full-workspace WPs with 1-shot in-lease gate retry, discards failing WP without promoting, skips dependent WP, and keeps independent WP', async () => {
    let triageCalls = 0;
    let wp1Calls = 0;
    let wp2Calls = 0;
    let wp3Calls = 0;
    let wp4Calls = 0;

    const { runtime, stateDir } = await runTwoUnitScenario({
      label: 'wp-retry-discard-skip',
      maxStage4Rounds: 4,
      stage4ParallelWidth: 2,
      overrides: {
        architect: async (req) => {
          if (!req.taskId?.startsWith('stage4-triage')) {
            return {
              json: {
                status: 'completed',
                summary: 'Stage 1 arch',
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
          expect(req.prompt).toContain('Upstream Source Context');
          if (triageCalls === 1) {
            return {
              json: {
                status: 'completed',
                summary: 'Planned 4 WPs with dependency wp-3 -> wp-2',
                outputFiles: [],
                duplicates: [],
                packages: [
                  {
                    id: 'wp-1',
                    title: 'Fix u1 with in-lease gate retry',
                    findingIds: ['audit:u1:retry'],
                    targetUnits: ['u1'],
                    affectedPaths: ['crates/u1/src/impl_u1.rs'],
                    dependsOn: [],
                    designBrief: 'Refactor u1 cleanly.',
                    antiPatterns: ['No local hack'],
                    verificationHint: 'Run mock-build and mock-test',
                  },
                  {
                    id: 'wp-2',
                    title: 'Always-failing gate WP',
                    findingIds: ['audit:u2:gatefail'],
                    targetUnits: ['u2'],
                    affectedPaths: ['crates/u2/src/impl_u2.rs'],
                    dependsOn: [],
                    designBrief: 'Try fixing u2.',
                    antiPatterns: ['No local hack'],
                    verificationHint: 'Run mock-build',
                  },
                  {
                    id: 'wp-3',
                    title: 'Dependent WP skipped when wp-2 fails',
                    findingIds: ['audit:u2:dep'],
                    targetUnits: ['u2'],
                    affectedPaths: ['crates/u2/src/impl_u2.rs'],
                    dependsOn: ['wp-2'],
                    designBrief: 'Build on wp-2.',
                    antiPatterns: ['No local hack'],
                    verificationHint: 'Run mock-build',
                  },
                  {
                    id: 'wp-4',
                    title: 'Independent WP still runs after wp-2 fails',
                    findingIds: ['audit:u1:indep'],
                    targetUnits: ['u1'],
                    affectedPaths: ['crates/u1/src/extra.rs'],
                    dependsOn: [],
                    designBrief: 'Fix independent seam.',
                    antiPatterns: ['No local hack'],
                    verificationHint: 'Run mock-build',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Round 2 cleanup WP',
              outputFiles: [],
              duplicates: [],
              packages: [
                {
                  id: 'wp-final',
                  title: 'Cleanly resolve remaining u2 findings',
                  findingIds: ['audit:u2:gatefail', 'audit:u2:dep'],
                  targetUnits: ['u2'],
                  affectedPaths: ['crates/u2/src/impl_u2.rs'],
                  dependsOn: [],
                  designBrief: 'Fix u2 without breaking build.',
                  antiPatterns: ['Do not break build'],
                  verificationHint: 'Run mock-build',
                },
              ],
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
                coverage: { checkedFiles: ['crates/u1/src/lib.rs'], checkedSymbols: ['run'] },
                findings: [],
              },
            };
          }
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const extra = await readFile(join(req.cwd, 'crates/u1/src/extra.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          expect(u2).not.toContain('BROKEN_BUILD_WP2');

          const findings: GateFinding[] = [];
          if (!u1.includes('WP1_FIXED')) {
            findings.push({ id: 'audit:u1:retry', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', message: 'u1 retry defect' });
          }
          if (!u2.includes('WP2_FIXED')) {
            findings.push({ id: 'audit:u2:gatefail', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', message: 'u2 gatefail defect' });
            findings.push({ id: 'audit:u2:dep', severity: 'major', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', message: 'u2 dep defect' });
          }
          if (!extra.includes('WP4_FIXED')) {
            findings.push({ id: 'audit:u1:indep', severity: 'major', category: 'parity', filePath: 'crates/u1/src/extra.rs', message: 'u1 indep defect' });
          }
          return {
            json: {
              status: 'completed',
              summary: findings.length === 0 ? 'audit clean' : `${findings.length} open`,
              outputFiles: [],
              passed: findings.length === 0,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'], checkedSymbols: ['run'] },
              findings,
            },
          };
        },
        resolver: async (req) => {
          if (req.taskId?.startsWith('stage4-wp-wp-1')) {
            wp1Calls += 1;
            if (!req.taskId.includes('-retry')) {
              expect(req.prompt).toContain('Upstream Source Context');
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// BROKEN_BUILD_WP1\npub fn run() {}\n');
              return { json: { status: 'completed', summary: 'First edit (breaks build)', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
            }
            expect(req.prompt).toContain('Stage 4 Work Package Gate Repair Retry');
            expect(req.prompt).toContain('MOCK_BUILD_FAILED_WP1');
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// WP1_FIXED\npub fn run() {}\n');
            return { json: { status: 'completed', summary: 'Repaired build error in-lease', resolvedFindingIds: ['audit:u1:retry'], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }
          if (req.taskId?.startsWith('stage4-wp-wp-2')) {
            wp2Calls += 1;
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// BROKEN_BUILD_WP2\npub fn run() {}\n');
            return { json: { status: 'completed', summary: 'Broken edit', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
          }
          if (req.taskId?.startsWith('stage4-wp-wp-3')) {
            wp3Calls += 1;
            return { json: { status: 'completed', summary: 'Should have been skipped', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
          }
          if (req.taskId?.startsWith('stage4-wp-wp-4')) {
            wp4Calls += 1;
            await writeTargetFile(req.cwd, 'crates/u1/src/extra.rs', '// WP4_FIXED\npub fn extra() {}\n');
            return { json: { status: 'completed', summary: 'Fixed independent wp-4', resolvedFindingIds: ['audit:u1:indep'], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/extra.rs'] } };
          }
          expect(req.prompt).toContain('Prior Remediation Attempt History');
          expect(req.prompt).toContain('gate-failed');
          expect(req.prompt).toContain('skipped-dep');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// WP2_FIXED\npub fn run() {}\n');
          return { json: { status: 'completed', summary: 'Fixed u2 cleanly', resolvedFindingIds: ['audit:u2:gatefail', 'audit:u2:dep'], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
        },
      },
      onOfflineExec: async (req) => {
        if (req.command.includes('mock-build')) {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          if (u1.includes('BROKEN_BUILD_WP1')) {
            return { exitCode: 1, stdout: '', stderr: 'error[E0001]: MOCK_BUILD_FAILED_WP1', durationMs: 1, timedOut: false };
          }
          if (u2.includes('BROKEN_BUILD_WP2')) {
            return { exitCode: 1, stdout: '', stderr: 'error[E0002]: MOCK_BUILD_FAILED_WP2', durationMs: 1, timedOut: false };
          }
        }
        return undefined;
      },
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(triageCalls).toBe(2);
    expect(wp1Calls).toBe(2);
    expect(wp2Calls).toBe(2);
    expect(wp3Calls).toBe(0);
    expect(wp4Calls).toBe(1);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      expect(ledger.loadStage4RemediationState(0, 'verified')).toBeUndefined();
      const triageSpans = ledger.listSpans({ stage: 4 }).filter((s) => s.kind === 'stage4-triage');
      expect(triageSpans.length).toBe(2);
    } finally {
      ledger.close();
    }
  });

  it('falls back gracefully to deterministic remediation packages when architect triage fails', async () => {
    let triageFailedOnce = false;
    let resolverCalls = 0;

    const { runtime } = await runTwoUnitScenario({
      label: 'triage-fallback',
      maxStage4Rounds: 3,
      stage4ParallelWidth: 2,
      overrides: {
        architect: async (req) => {
          if (req.taskId?.startsWith('stage4-triage')) {
            triageFailedOnce = true;
            return { json: { status: 'failed', summary: 'Simulated triage failure', outputFiles: [], duplicates: [], packages: [] } };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Stage 1 arch',
              outputFiles: [],
              units: TWO_UNITS,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        },
        auditor: async (req) => {
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['fn'] }, findings: [] } };
          }
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
          const findings: GateFinding[] = [];
          if (!u1.includes('FALLBACK_U1')) {
            findings.push(
              { id: 'audit:u1:1', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', message: 'u1 bug 1' },
              { id: 'audit:u1:2', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', message: 'u1 bug 2' },
            );
          }
          if (!u2.includes('FALLBACK_U2')) {
            findings.push({ id: 'audit:u2:1', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', message: 'u2 bug 1' });
          }
          return {
            json: {
              status: 'completed',
              summary: findings.length === 0 ? 'clean' : 'open',
              outputFiles: [],
              passed: findings.length === 0,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'], checkedSymbols: ['run'] },
              findings,
            },
          };
        },
        resolver: async (req) => {
          resolverCalls += 1;
          if (req.prompt.includes('audit:u1:1')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// FALLBACK_U1\npub fn run() {}\n');
          }
          if (req.prompt.includes('audit:u2:1')) {
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// FALLBACK_U2\npub fn run() {}\n');
          }
          return { json: { status: 'completed', summary: 'Fixed via fallback WP', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        },
      },
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(triageFailedOnce).toBe(true);
    expect(resolverCalls).toBe(2);
  });

  it('supports durable mid-batch resume without redundant pre-drain verify/audit and preserves persisted batch findings & frozen audit shard state across resume', async () => {
    const abortCtrl = new AbortController();

    const makeAuditor = (onCrossUnitPrompt?: (prompt: string) => void) =>
      async (req: { cwd: string; prompt: string }) => {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['fn'] }, findings: [] } };
        }
        onCrossUnitPrompt?.(req.prompt);
        const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
        const u2 = await readFile(join(req.cwd, 'crates/u2/src/impl_u2.rs'), 'utf-8').catch(() => '');
        const findings: GateFinding[] = [];
        if (!u1.includes('WP1_RESUMED_DONE')) {
          findings.push({ id: 'audit:u1:1', severity: 'critical', category: 'parity', filePath: 'crates/u1/src/impl_u1.rs', message: 'u1 bug' });
        }
        if (!u2.includes('WP2_RESUMED_DONE')) {
          findings.push(
            { id: 'audit:u2:1', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', message: 'u2 bug 1 detailed message' },
            { id: 'audit:u2:2', severity: 'critical', category: 'parity', filePath: 'crates/u2/src/impl_u2.rs', message: 'u2 bug 2' },
          );
        }
        return {
          json: {
            status: 'completed',
            summary: findings.length === 0 ? 'clean' : 'open',
            outputFiles: [],
            passed: findings.length === 0,
            coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'], checkedSymbols: ['run'] },
            findings,
          },
        };
      };

    const scenario = await runTwoUnitScenario({
      label: 'mid-batch-resume',
      maxStage4Rounds: 4,
      stage4ParallelWidth: 2,
      stage4AuditFreezeAfterSweeps: 1,
      overrides: {
        architect: async (req) => {
          if (req.taskId?.startsWith('stage4-triage')) {
            return {
              json: {
                status: 'completed',
                summary: '2 WPs',
                outputFiles: [],
                duplicates: [],
                packages: [
                  {
                    id: 'wp-1',
                    title: 'Fix u1',
                    findingIds: ['audit:u1:1'],
                    targetUnits: ['u1'],
                    affectedPaths: ['crates/u1/src/impl_u1.rs'],
                    dependsOn: [],
                    designBrief: 'Fix u1',
                    antiPatterns: ['None'],
                    verificationHint: 'test',
                  },
                  {
                    id: 'wp-2',
                    title: 'Fix u2',
                    findingIds: ['audit:u2:1', 'audit:u2:2'],
                    targetUnits: ['u2'],
                    affectedPaths: ['crates/u2/src/impl_u2.rs'],
                    dependsOn: ['wp-1'],
                    designBrief: 'Fix u2',
                    antiPatterns: ['None'],
                    verificationHint: 'test',
                  },
                ],
              },
            };
          }
          return { json: { status: 'completed', summary: 'arch', outputFiles: [], units: TWO_UNITS, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] } };
        },
        auditor: makeAuditor(),
        resolver: async (req) => {
          if (req.taskId?.startsWith('stage4-wp-wp-1')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// WP1_RESUMED_DONE\npub fn run() {}\n');
            return { json: { status: 'completed', summary: 'wp-1 done', resolvedFindingIds: ['audit:u1:1'], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }
          abortCtrl.abort();
          return { json: { status: 'failed', summary: 'interrupted during wp-2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
        },
      },
    });

    await expect(scenario.runtime.run({ until: 'verified', signal: abortCtrl.signal })).rejects.toThrow(/cancelled/i);

    const ledgerMid = new RunLedger(join(scenario.stateDir, 'run.db'), { readOnly: true });
    try {
      const saved = ledgerMid.loadStage4RemediationState(0, 'verified');
      expect(saved).toBeDefined();
      expect(saved!.auditShards[0]?.sweepsRun).toBe(1);
      expect(saved!.activeBatch?.findings?.map((f) => f.id)).toEqual(['audit:u1:1', 'audit:u2:1', 'audit:u2:2']);
      expect(saved!.activeBatch?.packages.map((p) => [p.id, p.status])).toEqual([
        ['wp-1', 'promoted'],
        ['wp-2', 'pending'],
      ]);
    } finally {
      ledgerMid.close();
    }

    const eventOrder: string[] = [];
    let session2SawStrictFrozen = false;
    let session2TriageCalls = 0;

    const runtime2 = scenario.makeRuntime(
      {
        architect: async (req) => {
          if (req.taskId?.startsWith('stage4-triage')) session2TriageCalls += 1;
          return { json: { status: 'completed', summary: 'unexpected', outputFiles: [], units: TWO_UNITS, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] } };
        },
        auditor: makeAuditor((prompt) => {
          eventOrder.push('audit');
          if (prompt.includes('Sweep 2 (strict frozen causal mode)')) {
            session2SawStrictFrozen = true;
          }
        }),
        resolver: async (req) => {
          eventOrder.push(`resolver:${req.taskId}`);
          expect(req.taskId).toContain('wp-2');
          expect(req.prompt).toContain('u2 bug 1 detailed message');
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// WP2_RESUMED_DONE\npub fn run() {}\n');
          return { json: { status: 'completed', summary: 'wp-2 done on resume', resolvedFindingIds: ['audit:u2:1', 'audit:u2:2'], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
        },
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          eventOrder.push('oracle');
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const res2 = await runtime2.resume({ until: 'verified' });
    expect(res2.status).toBe('completed');
    expect(session2TriageCalls).toBe(0);
    expect(eventOrder).toEqual(['resolver:stage4-wp-wp-2-r1', 'oracle', 'audit']);
    expect(session2SawStrictFrozen).toBe(true);
  });

  it('escalates persistent findings, enforces Tier 0 prohibited-dep manifest guard with in-lease retry, preserves lockfiles only on manifest edit, and routes post-batch oracle regression through unified oracle triage', async () => {
    let auditTriageCalls = 0;
    let oracleTriageCalls = 0;
    let sawEscalationInTriage = false;
    let sawEscalationInResolver = false;
    let sawOracleAttributionInTriage = false;
    let sawOracleAttributionInWp = false;
    let sawAttributionInAuditWp = false;
    let sawProhibitedDepRetry = false;
    let auditCallCount = 0;
    let oracleRegressedOnce = false;

    const { runtime } = await runTwoUnitScenario({
      label: 'escalation-manifest-oracle-triage',
      maxStage4Rounds: 7,
      stage4ParallelWidth: 1,
      concurrency: 1,
      policy: {
        prohibitedDependencies: ['forbidden-crate'],
        allowExternalDependencies: true,
      },
      overrides: {
        architect: async (req) => {
          if (!req.taskId?.startsWith('stage4-triage')) {
            return { json: { status: 'completed', summary: 'arch', outputFiles: [], units: TWO_UNITS, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] } };
          }
          expect(req.prompt).toContain('Upstream Source Context');
          if (req.prompt.includes('Stage 4 Oracle Root-Cause & Parity Remediation Triage')) {
            oracleTriageCalls += 1;
            if (
              req.prompt.includes('Recent Cross-Unit Audit Remediation Context')
              && req.prompt.includes('crates/u1/src/impl_u1.rs')
            ) {
              sawOracleAttributionInTriage = true;
            }
            const findingIds = [
              ...new Set(
                [...req.prompt.matchAll(/^- `([^`]+)` \*\*(?:CRITICAL|MAJOR|MINOR)\*\*/gm)].map((m) => m[1]!),
              ),
            ];
            return {
              json: {
                status: 'completed',
                summary: 'Oracle root-cause parity plan',
                outputFiles: [],
                duplicates: [],
                packages: [
                  {
                    id: 'wp-oracle-parity',
                    title: 'Restore oracle parity while keeping audit fix',
                    findingIds: findingIds.length > 0 ? findingIds : ['oracle-verify:verify-failed'],
                    targetUnits: ['u1'],
                    affectedPaths: ['crates/u1/src/impl_u1.rs'],
                    dependsOn: [],
                    designBrief: 'Fix behavioral root cause against src/alpha.c without reverting the audit fix.',
                    antiPatterns: ['Do not revert the audit fix or stub oracle'],
                    verificationHint: 'Run mock-test',
                  },
                ],
              },
            };
          }
          auditTriageCalls += 1;
          if (req.prompt.includes('ESCALATED: Architectural Redesign Mandatory')) {
            sawEscalationInTriage = true;
          }
          return {
            json: {
              status: 'completed',
              summary: `Triage round ${auditTriageCalls}`,
              outputFiles: [],
              duplicates: [],
              packages: [
                {
                  id: `wp-r${auditTriageCalls}`,
                  title: `Architectural fix pass ${auditTriageCalls}`,
                  findingIds: ['audit:u1:persistent'],
                  targetUnits: ['u1'],
                  affectedPaths: ['crates/u1/src/impl_u1.rs'],
                  dependsOn: [],
                  designBrief: `Fix persistent finding (pass ${auditTriageCalls}).`,
                  antiPatterns: ['No band-aid'],
                  verificationHint: 'Run mock-test',
                },
              ],
            },
          };
        },
        auditor: async (req) => {
          if (req.taskId?.startsWith('stage4-diff-audit')) {
            return { json: { status: 'completed', summary: 'diff audit ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run'] }, findings: [] } };
          }
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['fn'] }, findings: [] } };
          }
          auditCallCount += 1;
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          const lockContent = await readFile(join(req.cwd, 'Cargo.lock'), 'utf-8').catch(() => '');
          const cargoContent = await readFile(join(req.cwd, 'Cargo.toml'), 'utf-8').catch(() => '');

          if (u1.includes('PASS_1_EDIT')) {
            expect(lockContent).not.toContain('DIRTY_LOCK_NO_MANIFEST');
          }
          if (u1.includes('PASS_2_EDIT')) {
            expect(lockContent).toContain('VALID_LOCK_WITH_MANIFEST');
            expect(cargoContent).not.toContain('forbidden-crate');
          }
          if (u1.includes('PASS_3_REDESIGN')) {
            return { json: { status: 'completed', summary: 'clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run'] }, findings: [] } };
          }
          return {
            json: {
              status: 'completed',
              summary: 'persistent finding still open',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run'] },
              findings: [
                {
                  id: 'audit:u1:persistent',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/u1/src/impl_u1.rs',
                  line: 1,
                  message: `Persistent seam issue (sweep ${auditCallCount})`,
                },
              ],
            },
          };
        },
        resolver: async (req) => {
          // Unified oracle-triage WP triggered after pass 1 broke the oracle!
          if (req.taskId?.startsWith('stage4-wp-wp-oracle-parity')) {
            if (
              req.prompt.includes('Recent Cross-Unit Audit Remediation Context')
              && req.prompt.includes('crates/u1/src/impl_u1.rs')
            ) {
              sawOracleAttributionInWp = true;
            }
            expect(req.prompt).toContain('Upstream Source Context');
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// PASS_1_EDIT ORACLE_RESTORED\npub fn run() {}\n');
            return { json: { status: 'completed', summary: 'Restored oracle parity', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }

          // Audit WP passes
          if (req.prompt.includes('Recent Cross-Unit Audit Remediation Context')) {
            sawAttributionInAuditWp = true;
          }
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (!u1.includes('PASS_1_EDIT')) {
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// PASS_1_EDIT BREAK_ORACLE_ONCE\npub fn run() {}\n');
            await writeTargetFile(req.cwd, 'Cargo.lock', '# DIRTY_LOCK_NO_MANIFEST\n');
            return { json: { status: 'completed', summary: 'Pass 1 local fix', resolvedFindingIds: ['audit:u1:persistent'], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
          }
          if (!u1.includes('PASS_2_EDIT') || req.taskId?.includes('-retry')) {
            const curManifest = await readFile(join(req.cwd, 'Cargo.toml'), 'utf-8').catch(() => '[workspace]\n');
            if (!req.taskId?.includes('-retry')) {
              // First attempt adds prohibited dependency -> Tier 0 prohibitedDepsGate MUST fail closed and trigger 1-shot retry!
              await writeTargetFile(req.cwd, 'Cargo.toml', `${curManifest}\n[dependencies]\nforbidden-crate = "1.0"\n`);
              await writeTargetFile(req.cwd, 'Cargo.lock', '# VALID_LOCK_WITH_MANIFEST\n');
              await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// PASS_1_EDIT PASS_2_EDIT ORACLE_RESTORED\npub fn run() {}\n');
              return { json: { status: 'completed', summary: 'Pass 2 with prohibited dep', resolvedFindingIds: ['audit:u1:persistent'], unresolvedFindingIds: [], modifiedFiles: ['Cargo.toml', 'Cargo.lock', 'crates/u1/src/impl_u1.rs'] } };
            }
            // In-lease retry receives prohibited-deps gate failure and removes forbidden-crate!
            expect(req.prompt).toContain('prohibited-deps');
            expect(req.prompt).toContain('forbidden-crate');
            sawProhibitedDepRetry = true;
            await writeTargetFile(req.cwd, 'Cargo.toml', `${curManifest.replace(/\[dependencies\]\nforbidden-crate = "1\.0"\n?/, '')}# manifest-updated\n`);
            await writeTargetFile(req.cwd, 'Cargo.lock', '# VALID_LOCK_WITH_MANIFEST\n');
            return { json: { status: 'completed', summary: 'Removed prohibited dependency', resolvedFindingIds: ['audit:u1:persistent'], unresolvedFindingIds: [], modifiedFiles: ['Cargo.toml', 'Cargo.lock'] } };
          }
          if (req.prompt.includes('ESCALATED: Architectural Redesign Mandatory')) {
            sawEscalationInResolver = true;
          }
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// PASS_1_EDIT PASS_2_EDIT PASS_3_REDESIGN ORACLE_RESTORED\npub fn run() {}\n');
          return { json: { status: 'completed', summary: 'Pass 3 architectural redesign', resolvedFindingIds: ['audit:u1:persistent'], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs'] } };
        },
      },
      onOfflineExec: async (req) => {
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (u1.includes('BREAK_ORACLE_ONCE')) {
            oracleRegressedOnce = true;
            return { exitCode: 1, stdout: '', stderr: '  [ORACLE FAIL] parity.test: regressed after WP', durationMs: 1, timedOut: false };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(auditTriageCalls).toBe(2);
    expect(oracleTriageCalls).toBe(1);
    expect(oracleRegressedOnce).toBe(true);
    expect(sawOracleAttributionInTriage).toBe(true);
    expect(sawOracleAttributionInWp).toBe(true);
    expect(sawAttributionInAuditWp).toBe(false);
    expect(sawProhibitedDepRetry).toBe(true);
    expect(sawEscalationInTriage).toBe(true);
    expect(sawEscalationInResolver).toBe(true);
  });

  it('routes non-disjoint multi-failure oracle regressions through unified oracle triage and feeds incremental diff-audit parity findings into the next round even after oracle turns green', async () => {
    let oracleTriageCalls = 0;
    let diffAuditCalls = 0;
    let sawDiffAuditFindingInNextRound = false;

    const { runtime, stateDir } = await runTwoUnitScenario({
      label: 'oracle-triage-and-diff-audit',
      maxStage4Rounds: 5,
      stage4ParallelWidth: 2,
      overrides: {
        architect: async (req) => {
          if (!req.taskId?.startsWith('stage4-triage')) {
            return { json: { status: 'completed', summary: 'arch', outputFiles: [], units: TWO_UNITS, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] } };
          }
          expect(req.prompt).toContain('Upstream Source Context');
          if (req.prompt.includes('Stage 4 Oracle Root-Cause & Parity Remediation Triage')) {
            oracleTriageCalls += 1;
            const ids = [
              ...new Set(
                [...req.prompt.matchAll(/^- `([^`]+)` \*\*(?:CRITICAL|MAJOR|MINOR)\*\*/gm)].map((m) => m[1]!),
              ),
            ];
            return {
              json: {
                status: 'completed',
                summary: 'Root-cause oracle parity fix across u1 and u2',
                outputFiles: [],
                duplicates: [],
                packages: [
                  {
                    id: 'wp-oracle-cross',
                    title: 'Fix cross-unit oracle parity defect',
                    findingIds: ids,
                    targetUnits: ['u1', 'u2'],
                    affectedPaths: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'],
                    dependsOn: [],
                    designBrief: 'Fix shared seam across u1 and u2 against src/alpha.c and src/beta.c.',
                    antiPatterns: ['Do not introduce stubs'],
                    verificationHint: 'Run mock-test',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Address diff-audit parity finding',
              outputFiles: [],
              duplicates: [],
              packages: [
                {
                  id: 'wp-diff-fix',
                  title: 'Fix diff-audit parity regression',
                  findingIds: ['diff-audit:u2:parity'],
                  targetUnits: ['u2'],
                  affectedPaths: ['crates/u2/src/impl_u2.rs'],
                  dependsOn: [],
                  designBrief: 'Eliminate fallback default in u2.',
                  antiPatterns: ['No silent fallback'],
                  verificationHint: 'Run mock-test',
                },
              ],
            },
          };
        },
        auditor: async (req) => {
          if (req.taskId?.startsWith('stage4-diff-audit')) {
            diffAuditCalls += 1;
            expect(req.prompt).toContain('Diff-Scoped Stage 4 Parity Audit Scope');
            expect(req.prompt).toContain('Upstream Source Context');
            return {
              json: {
                status: 'completed',
                summary: 'Found parity regression in cross-unit oracle edit',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'], checkedSymbols: ['run'] },
                findings: [
                  {
                    id: 'diff-audit:u2:parity',
                    severity: 'critical',
                    category: 'parity',
                    filePath: 'crates/u2/src/impl_u2.rs',
                    line: 1,
                    message: 'Silent fallback default diverges from src/beta.c',
                  },
                ],
              },
            };
          }
          // Cross-unit audit passes cleanly — pendingDiffAuditFindings must STILL force remediation before certification!
          return {
            json: {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'], checkedSymbols: ['run'] },
              findings: [],
            },
          };
        },
        resolver: async (req) => {
          if (req.taskId?.startsWith('stage4-wp-wp-oracle-cross')) {
            // Cross-unit edit touching u1 and u2 -> triggers cross-unit-seam-edit diff audit!
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// ORACLE_OK_U1\npub fn run() {}\n');
            await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// ORACLE_OK_U2_WITH_FALLBACK\npub fn run() {}\n');
            return { json: { status: 'completed', summary: 'Fixed oracle across u1 and u2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/u1/src/impl_u1.rs', 'crates/u2/src/impl_u2.rs'] } };
          }
          if (req.prompt.includes('Incremental Diff-Scoped Parity Audit Findings') && req.prompt.includes('diff-audit:u2:parity')) {
            sawDiffAuditFindingInNextRound = true;
          }
          await writeTargetFile(req.cwd, 'crates/u2/src/impl_u2.rs', '// ORACLE_OK_U2_CLEAN\npub fn run() {}\n');
          return { json: { status: 'completed', summary: 'Fixed diff-audit parity bug', resolvedFindingIds: ['diff-audit:u2:parity'], unresolvedFindingIds: [], modifiedFiles: ['crates/u2/src/impl_u2.rs'] } };
        },
      },
      onOfflineExec: async (req) => {
        if (req.command === 'verify-oracle') {
          const u1 = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (!u1.includes('ORACLE_OK_U1')) {
            // 4 failures sharing dominant global blocker -> parallel wave falls back -> unified oracle triage runs!
            return {
              exitCode: 1,
              stdout: '',
              stderr: [
                '  [TCL FAIL] a1.test: shared ABI error code mismatch',
                '  [TCL FAIL] a2.test: shared ABI error code mismatch',
                '  [TCL FAIL] b1.test: shared ABI error code mismatch',
                '  [TCL FAIL] b2.test: shared ABI error code mismatch',
              ].join('\n'),
              durationMs: 1,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(oracleTriageCalls).toBe(1);
    expect(diffAuditCalls).toBe(1);
    expect(sawDiffAuditFindingInNextRound).toBe(true);

    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const diffAuditSpans = ledger.listSpans({ stage: 4 }).filter((s) => s.kind === 'stage4-diff-audit');
      expect(diffAuditSpans.length).toBe(1);
      expect(ledger.loadStage4RemediationState(0, 'verified')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });
});
