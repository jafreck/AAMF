import { afterAll, describe, expect, it } from 'vitest';
import { openDb } from '@jafreck/lore';
import { extractSourceGraphSnapshot, sourceSnippetReader } from '../../../src/analysis/source-index.js';
import { auditBurndown } from '../../../src/policy/index.js';
import {
  MAX_SOURCE_REF_LINES_PER_FINDING,
  MAX_SOURCE_REF_LINES_TOTAL,
  applyStage5DiffConfirmationGuardrails,
  buildStage5DiffConfirmationPromptSections,
  verificationProfileId,
  parseSourceRef,
  resolveSourceRefSnippetsSection,
  settleRemainingObligations,
} from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { type GateFinding } from '../../../src/spec/index.js';
import { createStage45Harness, writeTargetFile } from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage5-audit-final-tests');

afterAll(async () => {
  await harness.cleanup();
});

describe('Stage 5 confirmation contracts', () => {

  it('renders Resolver Feedback and enforces diff-anchored confirmation guardrails (omitted fail-closed, constrained invalid, mechanical changedFiles diff-scope)', () => {
    const openFindings: GateFinding[] = [
      {
        id: 'parity:core:fixed',
        severity: 'critical',
        category: 'parity',
        filePath: 'crates/core/src/impl_core.rs',
        repairPaths: ['crates/core/src/impl_core.rs'],
        sourceRef: 'src/core.c::core_fn',
        message: 'Core parity bug',
      },
      {
        id: 'parity:core:omitted',
        severity: 'major',
        category: 'parity',
        filePath: 'crates/core/src/impl_core.rs',
        repairPaths: ['crates/core/src/impl_core.rs'],
        message: 'Auditor forgot to emit verdict for this ID',
      },
      {
        id: 'parity:core:uncontested-invalid',
        severity: 'major',
        category: 'parity',
        filePath: 'crates/core/src/impl_core.rs',
        repairPaths: ['crates/core/src/impl_core.rs'],
        message: 'Uncontested finding auditor tries to close as invalid',
      },
      {
        id: 'missing-export:core:no-citation',
        severity: 'critical',
        category: 'missing-export',
        filePath: 'crates/core/src/lib.rs',
        repairPaths: ['crates/core/src/lib.rs'],
        message: 'Contested structural finding closed without live target citation',
      },
      {
        id: 'missing-export:core:cited',
        severity: 'critical',
        category: 'missing-export',
        filePath: 'crates/core/src/lib.rs',
        repairPaths: ['crates/core/src/lib.rs'],
        message: 'Contested structural finding closed with live target file/symbol citation',
      },
    ];

    const feedback = [
      {
        findingIds: ['missing-export:core:no-citation', 'missing-export:core:cited'],
        summary: 'Verified crates/core/src/lib.rs already exports run_core matching upstream C ABI',
        round: 1,
      },
    ];

    const sections = buildStage5DiffConfirmationPromptSections({
      scopeLabel: 'verified',
      treeOid: 'a'.repeat(40),
      preRoundTree: 'b'.repeat(40),
      round: 1,
      openFindings,
      diffPatch: 'diff --git a/crates/core/src/impl_core.rs b/crates/core/src/impl_core.rs\n+pub fn run_core() {}\n',
      changedFiles: new Set(['crates/core/src/impl_core.rs']),
      operatorOraclePassed: true,
      resolverFeedback: feedback,
      sourceRefSnippets: '#### `parity:core:fixed` — `src/core.c::core_fn`\n```\n1: int core_fn(int x) { return x + 1; }\n```',
    });
    expect(sections['Resolver Feedback on Contested / Unresolved Findings']).toContain('missing-export:core:cited');
    expect(sections['Open Blocking Findings Requiring Verdict']).toContain('[sourceRef: src/core.c::core_fn]');
    expect(sections['Upstream Source Reference Snippets']).toContain('int core_fn');
    expect(sections['Promoted Git Diff']).toContain('crates/core/src/impl_core.rs');

    const guarded = applyStage5DiffConfirmationGuardrails({
      openFindings,
      changedFiles: new Set(['crates/core/src/impl_core.rs']),
      resolverFeedback: feedback,
      auditorOutput: {
        verdicts: [
          { findingId: 'parity:core:fixed', status: 'confirmed-fixed', evidence: 'Fixed in impl_core.rs' },
          // parity:core:omitted deliberately omitted -> MUST fail closed and stay open!
          { findingId: 'parity:core:uncontested-invalid', status: 'invalid', evidence: 'Not needed' },
          { findingId: 'missing-export:core:no-citation', status: 'invalid', evidence: 'Already exists somewhere' },
          { findingId: 'missing-export:core:cited', status: 'invalid', evidence: 'Exported in crates/core/src/lib.rs::run_core' },
        ],
        findings: [
          // Diff-scoped regression intersecting changedFiles -> MUST be retained!
          {
            id: 'parity:core:new-regression',
            severity: 'critical',
            category: 'parity',
            filePath: 'crates/core/src/impl_core.rs',
            repairPaths: ['crates/core/src/impl_core.rs'],
            message: 'Fix broke overflow check',
          },
          // Unlinked pre-existing discovery outside changedFiles -> MUST be dropped during confirmation!
          {
            id: 'parity:app:unrelated-preexisting',
            severity: 'major',
            category: 'parity',
            filePath: 'crates/app/src/impl_app.rs',
            repairPaths: ['crates/app/src/impl_app.rs'],
            message: 'Unrelated pre-existing issue',
          },
        ],
      },
    });

    expect(guarded.confirmedFixedIds).toEqual(['parity:core:fixed']);
    expect(guarded.omittedVerdictIds).toEqual(['parity:core:omitted']);
    expect(guarded.rejectedInvalidIds).toEqual([
      'parity:core:uncontested-invalid',
      'missing-export:core:no-citation',
    ]);
    expect(guarded.newlyInvalidFindings).toEqual([
      { findingId: 'missing-export:core:cited', evidence: 'Exported in crates/core/src/lib.rs::run_core' },
    ]);
    expect(guarded.newlyAddedRegressions.map((f) => f.id)).toEqual(['parity:core:new-regression']);
    expect(guarded.droppedUnlinkedNewFindings.map((f) => f.id)).toEqual(['parity:app:unrelated-preexisting']);
    expect(guarded.remainingOpenFindings.map((f) => f.id)).toEqual([
      'parity:core:omitted',
      'parity:core:uncontested-invalid',
      'missing-export:core:no-citation',
      'parity:core:new-regression',
    ]);
  });

  it('requires both causal edits and one checked-code verdict to confirm a tracked obligation', () => {
    const filePath = 'src/wire.rs';
    const id = 'routed-audit:workspace:missing-wire';
    const finding: GateFinding = {
      id, filePath, repairPaths: [filePath], category: 'unwired-integration', severity: 'major', message: 'Missing wire',
    };
    const verdict = { findingId: id, status: 'confirmed-fixed' as const, evidence: 'Connected in src/wire.rs' };
    const confirm = (changed: string[], verdicts: typeof verdict[]) => applyStage5DiffConfirmationGuardrails({
      openFindings: [finding], changedFiles: new Set(changed), obligationIds: new Set([id]),
      auditorOutput: { findings: [], verdicts, coverage: { checkedFiles: [filePath, 'src/unrelated.rs'], checkedSymbols: [] } },
    });
    expect(confirm(['src/unrelated.rs'], [verdict]).remainingOpenFindings).toEqual([finding]);
    expect(confirm([filePath], [{ ...verdict, evidence: 'It is fixed' }]).remainingOpenFindings).toEqual([finding]);
    expect(confirm([filePath], [{ ...verdict, evidence: 'Checked src/unrelated.rs' }]).remainingOpenFindings).toEqual([finding]);
    expect(confirm([filePath], [verdict, verdict]).remainingOpenFindings).toEqual([finding]);
    expect(confirm([filePath], [verdict])).toMatchObject({ remainingOpenFindings: [], confirmedFixedIds: [id] });
  });

  it('parses soft sourceRef variants and caps resolved upstream snippets to 80 lines/finding and 300 lines total with clean fallback', async () => {
    expect(parseSourceRef('src/core.c')).toEqual({ relPath: 'src/core.c' });
    expect(parseSourceRef('src/core.c::decode_frame')).toEqual({ relPath: 'src/core.c', symbolName: 'decode_frame' });
    expect(parseSourceRef('src/core.c:10-25')).toEqual({ relPath: 'src/core.c', startLine: 10, endLine: 25 });

    const dir = await harness.makeTestDir('source-ref-snippets');
    const longBody = Array.from({ length: 120 }, (_, i) => `int line_${i + 1} = ${i + 1};`).join('\n');
    await writeTargetFile(dir, 'src/big.c', 'checkout drift');
    const db = openDb(':memory:');
    db.exec("INSERT INTO baseline_generations (branch, generation) VALUES ('main', 0)");
    db.prepare(`INSERT INTO files (id, path, branch, language, source, size_bytes, layer, generation)
      VALUES (1, 'src/big.c', 'main', 'c', ?, ?, 'baseline', 0)`).run(longBody, longBody.length);
    db.exec(`INSERT INTO symbols (file_id, name, kind, start_line, end_line, layer, generation) VALUES
      (1, 'big_fn', 'function', 9, 114, 'baseline', 0),
      (1, 'ambiguous', 'function', 0, 0, 'baseline', 0),
      (1, 'ambiguous', 'function', 1, 1, 'baseline', 0)`);
    const graph = extractSourceGraphSnapshot(db, { branch: 'main', rootDir: dir });
    const fakeCtx = { spec: { source: { path: dir } }, sourceIndex: { graph, readSnippet: sourceSnippetReader(db, graph) } };

    const findings: GateFinding[] = [
      // 106-line symbol span -> clamped to MAX_SOURCE_REF_LINES_PER_FINDING (80)
      { id: 'f-sym', severity: 'critical', category: 'parity', sourceRef: 'src/big.c::big_fn', message: 'm1' },
      // Missing file & traversal attempt -> clean fallback, never throws (tested while budget remains)
      { id: 'f-missing', severity: 'major', category: 'parity', sourceRef: 'src/missing.c:1-5', message: 'm6' },
      { id: 'f-escape', severity: 'major', category: 'parity', sourceRef: '../etc/passwd', message: 'm7' },
      { id: 'f-ambiguous', severity: 'major', category: 'parity', sourceRef: 'src/big.c::ambiguous', message: 'm8' },
      { id: 'f-suffix', severity: 'major', category: 'parity', sourceRef: 'big.c::big_fn', message: 'm9' },
      { id: 'f-clamp', severity: 'major', category: 'parity', sourceRef: 'src/big.c:119-121', message: 'm10' },
      // 3 more 80-line refs -> total capped at MAX_SOURCE_REF_LINES_TOTAL (300), leaving 60 lines on 4th and fallback on 5th
      { id: 'f-r1', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm2' },
      { id: 'f-r2', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm3' },
      { id: 'f-r3', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm4' },
      { id: 'f-budget', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-20', message: 'm5' },
    ];

    const section = await resolveSourceRefSnippetsSection(fakeCtx, findings).finally(() => db.close());
    expect(section).not.toContain('checkout drift');
    expect(section).toContain('`f-ambiguous` ->');
    expect(section).toContain('`f-suffix` ->');
    expect(section).toContain('`f-clamp` ->');
    expect(section).toBeDefined();
    expect(MAX_SOURCE_REF_LINES_PER_FINDING).toBe(80);
    expect(MAX_SOURCE_REF_LINES_TOTAL).toBe(300);
    // Symbol span clamped from 10..115 to 10..89 (80 lines)
    expect(section).toContain('#### `f-sym` — `src/big.c::big_fn` (lines 10-89, truncated from 115)');
    expect(section).toContain('10: int line_10 = 10;');
    expect(section).not.toContain('90: int line_90 = 90;');
    // 4th finding clamped to remaining 60 lines (80+80+80+60 = 300)
    expect(section).toContain('#### `f-r3` — `src/big.c:1-80` (lines 1-60, truncated from 80)');
    // 5th finding falls back cleanly due to 300-line budget
    expect(section).toContain('`f-budget` -> `src/big.c:1-20` (snippet budget reached)');
    expect(section).toContain('`f-missing` -> `src/missing.c:1-5` (file unavailable)');
    expect(section).toContain('`f-escape` -> `../etc/passwd`');
  });

  it('keeps colliding regressions and rejects contradictory or zero-edit fixed verdicts', () => {
    const original: GateFinding = {
      id: 'F1', filePath: 'core.rs', severity: 'critical', category: 'parity', message: 'wrong result',
    };
    const fixed = { findingId: 'F1', status: 'confirmed-fixed' as const, evidence: 'Fixed in core.rs' };
    const check = (changedFiles: string[], findings: GateFinding[], conflicting = false) =>
      applyStage5DiffConfirmationGuardrails({
        openFindings: [original],
        auditorOutput: {
          findings,
          verdicts: conflicting ? [fixed, { ...fixed, status: 'invalid' }] : [fixed],
        },
        changedFiles: new Set(changedFiles),
      });
    expect(check([], []).remainingOpenFindings).toEqual([original]);
    expect(check(['core.rs'], [], true).remainingOpenFindings).toEqual([original]);
    const regression = { ...original, filePath: 'app.rs', message: 'new defect' };
    const result = check(['core.rs', 'app.rs'], [regression]);
    expect(result.remainingOpenFindings).toEqual([{ ...regression, id: 'regression:F1' }]);
  });

  it('normalizes changed-file evidence and explicit workspace-root repair prefixes for new regressions', () => {
    const finding = (id: string, filePath: string, repairPaths?: string[]): GateFinding => ({
      id, filePath, severity: 'major', category: 'parity', message: id, ...(repairPaths ? { repairPaths } : {}),
    });
    const guarded = applyStage5DiffConfirmationGuardrails({
      openFindings: [],
      changedFiles: new Set(['./src/a.rs']),
      auditorOutput: { findings: [
        finding('same', 'src\\a.rs'),
        finding('ancestor', 'src/symptom.rs', ['./src/']),
        finding('root', 'elsewhere.rs', ['.']),
        finding('unrelated', 'src-other/a.rs'),
      ] },
    });
    expect(guarded.newlyAddedRegressions.map((f) => f.id)).toEqual(['same', 'ancestor', 'root']);
    expect(guarded.droppedUnlinkedNewFindings.map((f) => f.id)).toEqual(['unrelated']);
  });

  it('tracks net burn-down over (openBlockingCount, openCriticalCount) and catches 5->5->5 churn after 3 consecutive zero-burn-down rounds', () => {
    const makeFindings = (crit: number, maj: number): GateFinding[] => [
      ...Array.from({ length: crit }, (_, i) => ({
        id: `c-${i}`,
        severity: 'critical' as const,
        category: 'parity',
        message: 'c',
      })),
      ...Array.from({ length: maj }, (_, i) => ({
        id: `m-${i}`,
        severity: 'major' as const,
        category: 'parity',
        message: 'm',
      })),
    ];

    // Churn 5 -> 5 -> 5 (same 2 critical + 3 major) stalls on 3rd zero-burn-down round
    const r1 = auditBurndown({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: 5,
      previousOpenCriticalCount: 2,
      consecutiveZeroBurndownRounds: 0,
    });
    expect(r1).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 1, stalled: false });

    const r2 = auditBurndown({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: r1.openBlockingCount,
      previousOpenCriticalCount: r1.openCriticalCount,
      consecutiveZeroBurndownRounds: r1.consecutiveZeroBurndownRounds,
    });
    expect(r2).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 2, stalled: false });

    const r3 = auditBurndown({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: r2.openBlockingCount,
      previousOpenCriticalCount: r2.openCriticalCount,
      consecutiveZeroBurndownRounds: r2.consecutiveZeroBurndownRounds,
    });
    expect(r3).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 3, stalled: true });

    // Severity burn-down (5 blocking, 2->1 critical) resets stall counter to 0
    const sevProgress = auditBurndown({
      openFindings: makeFindings(1, 4),
      previousOpenBlockingCount: 5,
      previousOpenCriticalCount: 2,
      consecutiveZeroBurndownRounds: 2,
    });
    expect(sevProgress).toMatchObject({ burnedDown: true, consecutiveZeroBurndownRounds: 0, stalled: false });

    const oscillating = auditBurndown({
      openFindings: makeFindings(0, 5),
      previousOpenBlockingCount: 4,
      previousOpenCriticalCount: 1,
      consecutiveZeroBurndownRounds: 2,
    });
    expect(oscillating).toMatchObject({ burnedDown: false, stalled: true });
  });
});

describe('Stage 5 subject-specific obligation witnesses', () => {
  it('settles provisional debt only with one current owner and the recorded full oracle for this profile', async () => {
    const { MigrationSpecSchema } = await import('../../../src/spec/schema.js');
    const { ObligationLedger } = await import('../../../src/verification/index.js');
    const spec = MigrationSpecSchema.parse({
      projectName: 'debt', source: { path: '/src', language: 'c' }, target: { outputPath: '/out', language: 'rust' },
    });
    const treeOid = 'd'.repeat(40);
    const id = 'audit-debt:api:limit';
    const obligations = new ObligationLedger({
      initialRecords: [{ id, kind: 'audit-debt', subject: 'limit', status: 'open' }],
    });
    const gate = {
      gateName: 'oracle', passed: true, treeOid,
      evidence: { gateKind: 'oracle', mode: 'full', commandsRun: ['differential'], verificationProfileId: 'other' },
    };
    const ctx = {
      spec, getGeneration: () => 0, obligationLedger: obligations, ledger: { listEffectiveGateResults: () => [gate] },
    } as unknown as PipelineContext;
    const shard = {
      shardId: 'api', discoveryPassesRun: 1, lastPassed: true, lastCheckedFiles: ['api.rs'], lastCheckedSymbols: [],
      obligationVerdicts: { [id]: { treeOid, status: 'confirmed-fixed' as const, evidence: 'Limit checked in api.rs' } },
    };
    await settleRemainingObligations(ctx, treeOid, [shard]);
    expect(obligations.get(id)?.status).toBe('open');
    gate.evidence.verificationProfileId = verificationProfileId(spec);
    await expect(settleRemainingObligations(ctx, treeOid, [shard, { ...shard, shardId: 'second' }]))
      .rejects.toThrow(/Multiple verdict owners/);
    expect(obligations.get(id)?.status).toBe('open');
    await settleRemainingObligations(ctx, treeOid, [shard]);
    expect(obligations.get(id)?.witness).toMatchObject({
      kind: 'behavioral-oracle', commandsRun: ['differential'], provenance: 'auditor-shard:api', treeOid,
    });
  });

  it('settles build profiles and boundary contracts only with receipts naming the exact subject', async () => {
    const { MigrationSpecSchema } = await import('../../../src/spec/schema.js');
    const { ObligationLedger } = await import('../../../src/verification/index.js');
    const spec = MigrationSpecSchema.parse({
      projectName: 'witness',
      source: { path: '/src', language: 'c', buildProfiles: [{ name: 'posix' }, { name: 'tiny' }, { name: 'simd' }] },
      target: { outputPath: '/out', language: 'rust', commands: { build: 'cargo build', test: 'cargo test' } },
    });
    const profileId = verificationProfileId(spec);
    const tree = 'e'.repeat(40);
    const gate = (gateName: string, evidence: Record<string, unknown>) => ({
      gateName, passed: true, treeOid: tree, findings: [], evidence: { verificationProfileId: profileId, ...evidence },
    });
    const gates = [
      gate('stage5-build:posix', { gateKind: 'build', buildProfile: 'posix', effectiveCommand: 'cargo build' }),
      gate('stage5-build:tiny', { gateKind: 'build', buildProfile: 'tiny', verificationProfileId: 'old-profile' }),
      gate('unit-test', { gateKind: 'test', testsDiscovered: 1, testsPassed: 1 }),
      gate('stage5-boundary-check', { gateKind: 'boundary-check' }),
      gate('contract-witness:ffi', { gateKind: 'contract-witness', boundaryId: 'ffi', witnessCommand: 'check ffi' }),
    ];
    const obLedger = new ObligationLedger({
      initialRecords: [
        { id: 'build-profile:posix', kind: 'build-profile', subject: 'posix', status: 'open' },
        { id: 'build-profile:tiny', kind: 'build-profile', subject: 'tiny', status: 'open' },
        { id: 'build-profile:simd', kind: 'build-profile', subject: 'simd', status: 'open' },
        { id: 'boundary-contract:ffi', kind: 'boundary-contract', subject: 'C ABI', unitId: 'ffi', status: 'open' },
        { id: 'boundary-contract:core', kind: 'boundary-contract', subject: 'core ABI', unitId: 'core', status: 'open' },
        { id: 'boundary-contract:io', kind: 'boundary-contract', subject: 'io ABI', status: 'open' },
      ],
    });
    await settleRemainingObligations(
      {
        spec,
        ledger: { listEffectiveGateResults: () => gates, upsertObligation: () => undefined },
        obligationLedger: obLedger,
        getGeneration: () => 0,
        gitRepo: { readTreeEntries: async () => new Map() },
      } as unknown as PipelineContext,
      tree,
      [],
    );

    const posix = obLedger.get('build-profile:posix');
    expect(posix?.status).toBe('discharged');
    expect(posix?.witness).toMatchObject({ kind: 'command', gateName: 'stage5-build:posix', verificationProfileId: profileId });
    expect(obLedger.get('build-profile:tiny')?.status).toBe('open');
    expect(obLedger.get('build-profile:simd')?.status).toBe('open');
    expect(obLedger.get('boundary-contract:ffi')?.witness).toMatchObject({ kind: 'command', gateName: 'contract-witness:ffi' });
    expect(obLedger.get('boundary-contract:core')?.status).toBe('open');
    expect(obLedger.get('boundary-contract:io')?.status).toBe('open');
  });
});
