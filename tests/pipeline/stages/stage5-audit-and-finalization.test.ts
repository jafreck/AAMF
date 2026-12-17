/**
 * Focused tests for the 6-stage pipeline split (Stages 4 & 5),
 * Stage 5 verify-before-promote remediation, lightweight resolver bailout
 * feedback, atomic cold certification, mid-batch resume, and finalization
 * rollback to `safe/verified`.
 */

import { DatabaseSync } from 'node:sqlite';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import {
  MAX_SOURCE_REF_LINES_PER_FINDING,
  MAX_SOURCE_REF_LINES_TOTAL,
  MAX_STAGE5_ZERO_BURNDOWN_ROUNDS,
  STAGE5_FINALIZATION_FLOW_ID,
  STAGE5_FINALIZATION_METADATA_KEY,
  STAGE5_STATE_METADATA_KEY,
  applyStage5DiffConfirmationGuardrails,
  buildStage5DiffConfirmationPromptSections,
  evaluateStage5BurndownProgress,
  hasColdCertificationOnTree,
  verificationProfileId,
  parseSourceRef,
  resolveSourceRefSnippetsSection,
  stage5ScopeFlowId,
} from '../../../src/pipeline/index.js';
import { migrationPolicy } from '../../../src/policy/index.js';
import { convergenceWaiverOptions, runWarmDeterministicGates } from '../../../src/pipeline/convergence/policy.js';
import { runVerificationInLease } from '../../../src/pipeline/convergence/helpers.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import {
  Stage5FlowStateSchema,
  type GateFinding,
} from '../../../src/spec/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import { FakeGitWorkspaceRepo } from '../../helpers/fake-git-workspace.js';
import {
  PUBLIC_BOUNDARY_TWO_UNITS,
  createStage45Harness,
  extractConfirmOpenFindingIds,
  isStage5AuditRequest,
  isStage5ConfirmationRequest,
  makeConfirmAudit,
  makeFailingAudit,
  makePassingAudit,
  makeResolverOk,
  makeStage5AuditResponse,
  writeTargetFile,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage5-audit-final-tests');

afterAll(async () => {
  await harness.cleanup();
});

describe('Stage 5 unit contracts (diff-anchored confirmation guardrails, sourceRef snippets, burn-down stall & atomic cold certification)', () => {
  it('honors primary and legacy zero-test waiver scopes during full Stage 5 verification', async () => {
    for (const [label, scope] of [['primary', 'stage5'], ['legacy', 'zero-tests:stage4']]) {
      const ws = await harness.setupWorkspace({
        label: `stage5-waiver-${label}`, withOracle: false,
        policy: { waivers: [{ id: 'w', scope, reason: 'known empty workspace suite' }] },
      });
      let zeroTestCalls = 0;
      const runtime = ws.makeRuntime(undefined, async (req) => {
        if (req.command !== 'mock-test') return undefined;
        zeroTestCalls++;
        return { exitCode: 0, stdout: 'running 0 tests\ntest result: ok. 0 passed; 0 failed;', stderr: '', durationMs: 1, timedOut: false };
      }, {
        recipe: {
          id: 'test-stage5-waiver',
          description: 'Exercise full and warm Stage 5 verification with a real runtime context',
          buildFlow: () => defineFlow<PipelineContext>('test-stage5-waiver', [
            step<PipelineContext>({
              id: 'check-waiver',
              run: async ({ context: ctx }) => {
                const commit = await ctx.gitRepo.getTipCommit();
                const tree = await ctx.gitRepo.getCommitTree(commit);
                const lease = await ctx.worktreePool.acquire(commit);
                try {
                  const full = await runVerificationInLease(ctx, lease, tree, 'verified', { stage: 5, changedManifestPaths: [] });
                  expect(full.passed).toBe(true);
                  expect(full.results.find((gate) => gate.gateName === 'verified-test')).toMatchObject({ passed: true, evidence: { testsDiscovered: 0, testsPassed: 0 } });
                  const waiver = convergenceWaiverOptions(5);
                  const warm = await runWarmDeterministicGates(ctx, lease, tree, 'verified-warm', [], waiver.waiverScope, waiver.waiverScopes);
                  expect(warm.passed).toBe(true);
                  const gate = ctx.ledger.listGateResults({ treeOid: tree }).find((row) => row.gateName === 'verified-test');
                  expect(gate).toMatchObject({ passed: true, scopeKind: 'stage', scopeId: 'verified', evidence: { testsDiscovered: 0, testsPassed: 0 } });
                } finally {
                  await lease.release();
                }
              },
            }),
          ]),
        },
      });
      await runtime.run();
      expect(zeroTestCalls).toBe(2);
    }
  });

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

  it('parses soft sourceRef variants and caps resolved upstream snippets to 80 lines/finding and 300 lines total with clean fallback', async () => {
    expect(parseSourceRef('src/core.c')).toEqual({ relPath: 'src/core.c' });
    expect(parseSourceRef('src/core.c::decode_frame')).toEqual({ relPath: 'src/core.c', symbolName: 'decode_frame' });
    expect(parseSourceRef('src/core.c:10-25')).toEqual({ relPath: 'src/core.c', startLine: 10, endLine: 25 });

    const dir = await harness.makeTestDir('source-ref-snippets');
    const longBody = Array.from({ length: 120 }, (_, i) => `int line_${i + 1} = ${i + 1};`).join('\n');
    await writeTargetFile(dir, 'src/big.c', longBody);

    const fakeCtx = {
      spec: { source: { path: dir } },
      sourceIndex: {
        graph: {
          symbolsByFile: new Map([
            ['src/big.c', [{ name: 'big_fn', start_line: 10, end_line: 115 }]],
          ]),
        },
      },
    } as unknown as Parameters<typeof resolveSourceRefSnippetsSection>[0];

    const findings: GateFinding[] = [
      // 106-line symbol span -> clamped to MAX_SOURCE_REF_LINES_PER_FINDING (80)
      { id: 'f-sym', severity: 'critical', category: 'parity', sourceRef: 'src/big.c::big_fn', message: 'm1' },
      // Missing file & traversal attempt -> clean fallback, never throws (tested while budget remains)
      { id: 'f-missing', severity: 'major', category: 'parity', sourceRef: 'src/missing.c:1-5', message: 'm6' },
      { id: 'f-escape', severity: 'major', category: 'parity', sourceRef: '../etc/passwd', message: 'm7' },
      // 3 more 80-line refs -> total capped at MAX_SOURCE_REF_LINES_TOTAL (300), leaving 60 lines on 4th and fallback on 5th
      { id: 'f-r1', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm2' },
      { id: 'f-r2', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm3' },
      { id: 'f-r3', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-80', message: 'm4' },
      { id: 'f-budget', severity: 'major', category: 'parity', sourceRef: 'src/big.c:1-20', message: 'm5' },
    ];

    const section = await resolveSourceRefSnippetsSection(fakeCtx, findings);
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

  it('tracks net burn-down over (openBlockingCount, openCriticalCount) and catches 5->5->5 churn after 3 consecutive zero-burn-down rounds', () => {
    expect(MAX_STAGE5_ZERO_BURNDOWN_ROUNDS).toBe(3);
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
    const r1 = evaluateStage5BurndownProgress({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: 5,
      previousOpenCriticalCount: 2,
      consecutiveZeroBurndownRounds: 0,
    });
    expect(r1).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 1, stalled: false });

    const r2 = evaluateStage5BurndownProgress({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: r1.openBlockingCount,
      previousOpenCriticalCount: r1.openCriticalCount,
      consecutiveZeroBurndownRounds: r1.consecutiveZeroBurndownRounds,
    });
    expect(r2).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 2, stalled: false });

    const r3 = evaluateStage5BurndownProgress({
      openFindings: makeFindings(2, 3),
      previousOpenBlockingCount: r2.openBlockingCount,
      previousOpenCriticalCount: r2.openCriticalCount,
      consecutiveZeroBurndownRounds: r2.consecutiveZeroBurndownRounds,
    });
    expect(r3).toMatchObject({ burnedDown: false, consecutiveZeroBurndownRounds: 3, stalled: true });

    // Severity burn-down (5 blocking, 2->1 critical) resets stall counter to 0
    const sevProgress = evaluateStage5BurndownProgress({
      openFindings: makeFindings(1, 4),
      previousOpenBlockingCount: 5,
      previousOpenCriticalCount: 2,
      consecutiveZeroBurndownRounds: 2,
    });
    expect(sevProgress).toMatchObject({ burnedDown: true, consecutiveZeroBurndownRounds: 0, stalled: false });

    const oscillating = evaluateStage5BurndownProgress({
      openFindings: makeFindings(0, 5),
      previousOpenBlockingCount: 4,
      previousOpenCriticalCount: 1,
      consecutiveZeroBurndownRounds: 2,
    });
    expect(oscillating).toMatchObject({ burnedDown: false, stalled: true });
  });

  it('rejects fabricated cold certification across two failed runs and requires atomic verificationRunId + runPassed', async () => {
    const ws = await harness.setupWorkspace({ label: 'atomic-cold-cert', withOracle: true });
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-atomic', planHash: 'plan-hash', activeCommit: 'c'.repeat(40) });
    const tree = 'b'.repeat(40);
    const makeRow = (id: string, gateName: string, gateKind: string, passed: boolean, runId: string, runPassed: boolean) => ({
      id,
      scopeKind: 'stage' as const,
      scopeId: 'oracle',
      gateName,
      treeOid: tree,
      passed,
      findings: [],
      evidence: { gateKind, coldCertified: true, verificationRunId: runId, runPassed, verificationProfileId: verificationProfileId(ws.spec) },
      durationMs: 1,
    });

    // Run 1: build+lint+test pass, oracle fails
    ledger.recordGateResult(0, makeRow('g1', 'oracle-build', 'build', true, 'run-1', false));
    ledger.recordGateResult(0, makeRow('g2', 'oracle-lint', 'lint', true, 'run-1', false));
    ledger.recordGateResult(0, makeRow('g3', 'oracle-test', 'test', true, 'run-1', false));
    ledger.recordGateResult(0, makeRow('g4', 'oracle-oracle', 'oracle', false, 'run-1', false));
    // Run 2: oracle passes, build fails -> union covers all kinds, but NO single runPassed===true!
    ledger.recordGateResult(0, makeRow('g5', 'oracle-build', 'build', false, 'run-2', false));
    ledger.recordGateResult(0, makeRow('g6', 'oracle-oracle', 'oracle', true, 'run-2', false));

    const fakeCtx = { spec: ws.spec, ledger } as unknown as Parameters<typeof hasColdCertificationOnTree>[0];
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(false);

    // Run 3: single atomic passing run covering all 4 kinds -> certified at gen 0, NOT gen 1!
    ledger.recordGateResult(0, makeRow('g7', 'oracle-build', 'build', true, 'run-3', true));
    ledger.recordGateResult(0, makeRow('g8', 'oracle-lint', 'lint', true, 'run-3', true));
    ledger.recordGateResult(0, makeRow('g9', 'oracle-test', 'test', true, 'run-3', true));
    ledger.recordGateResult(0, makeRow('g10', 'oracle-oracle', 'oracle', true, 'run-3', true));
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(true);
    expect(hasColdCertificationOnTree(fakeCtx, 1, tree)).toBe(false);
    const withMutation = { ...ws.spec, oracle: { ...ws.spec.oracle, mutationCommand: 'mutate' } };
    expect(hasColdCertificationOnTree({ ...fakeCtx, spec: withMutation }, 0, tree)).toBe(false);
    for (const command of ['verifyCommand', 'policyCommand', 'differentialCommand']) {
      const changed = { ...ws.spec, oracle: { ...ws.spec.oracle, [command]: 'new-check' } };
      expect(hasColdCertificationOnTree({ ...fakeCtx, spec: changed }, 0, tree)).toBe(false);
    }
    ledger.close();
  });
});

describe('Stage 5 runtime: 6-stage split, verify-before-promote, resolver bailout, cold certification & finalization', () => {
  it('cannot certify a failed confirmation, even with a fixed verdict on a contested ID', async () => {
    const ws = await harness.setupWorkspace({ label: 'failed-confirmation' });
    const finding: GateFinding = {
      id: 'missing-export:core', severity: 'critical', category: 'missing-export',
      filePath: 'crates/core/src/lib.rs', message: 'Missing export',
    };
    const run = ws.makeRuntime({
      auditor: async (req) => {
        if (isStage5ConfirmationRequest(req)) {
          const report = makeConfirmAudit([
            { findingId: finding.id, status: 'confirmed-fixed', evidence: 'Unable to inspect code' },
          ], { files: [], symbols: [] });
          return { json: { ...report.json, status: 'failed', passed: false, summary: 'Audit interrupted' } };
        }
        return isStage5AuditRequest(req) && req.unitId === 'core' ? makeFailingAudit([finding]) : makePassingAudit();
      },
      resolver: async () => makeResolverOk('Cannot verify', { unresolvedFindingIds: [finding.id] }),
    }).run({ until: 'verified' });
    await expect(run).rejects.toThrow('Audit interrupted');
  });

  it('does not clear an unavailable Pass 2 shard when another shard burns down', async () => {
    const ws = await harness.setupWorkspace({ label: 'failed-second-pass' });
    let failures = 0;
    const run = ws.makeRuntime({
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        if (isStage5ConfirmationRequest(req)) return makeStage5AuditResponse(req, []);
        const second = req.prompt.includes('discovery pass 2');
        if (second && req.unitId === 'core') {
          failures++;
          return { json: { ...makePassingAudit().json, status: 'failed', passed: false, summary: 'Unavailable' } };
        }
        const id = second ? 'app' : 'core';
        return req.unitId === id ? makeFailingAudit([{
          id: `parity:${id}`, severity: 'critical', category: 'parity',
          filePath: `crates/${id}/src/impl_${id}.rs`, message: 'Incorrect result',
        }]) : makePassingAudit();
      },
      resolver: async (req) => {
        const id = req.prompt.includes('`parity:app`') ? 'app' : 'core';
        await writeTargetFile(req.cwd, `crates/${id}/src/impl_${id}.rs`, `pub fn run_${id}() -> i32 { 2 }\n`);
        return makeResolverOk('Repaired result');
      },
    }).run({ until: 'verified' });
    await expect(run).rejects.toThrow('one or more cross-unit audit shards did not complete cleanly');
    expect(failures).toBe(2);
  });

  it('cold-verifies a repair without resolver artifacts and resumes a failed post-repair audit on its own tree', async () => {
    const ws = await harness.setupWorkspace({ label: 'resume-cold-rejection' });
    const file = 'crates/core/src/impl_core.rs';
    await ws.makeRuntime().run({ until: 'oracle' });
    let followupRepairs = 0;
    const runtime = () => ws.makeRuntime({
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        const text = await readFile(join(req.cwd, file), 'utf8');
        return makeStage5AuditResponse(req, req.unitId === 'core' && text.includes('COLD_REGRESSION') ? [{
          id: 'parity:after-cold', filePath: file, category: 'parity', severity: 'critical', message: 'Regression in cold repair',
        }] : []);
      },
      resolver: async (req) => {
        if (req.taskId?.includes('cold-repair')) {
          await writeTargetFile(req.cwd, file, 'pub fn run_core() -> i32 { /* COLD_REGRESSION */ 0 }\n');
          await writeTargetFile(req.cwd, 'target/resolver-only', 'dirty cache');
        } else {
          expect(req.prompt).toContain('parity:after-cold');
          followupRepairs++;
          await writeTargetFile(req.cwd, file, 'pub fn run_core() -> i32 { 2 }\n');
        }
        return makeResolverOk('Updated core');
      },
    }, async (req) => {
      if (req.command !== 'mock-build') return undefined;
      const text = await readFile(join(req.cwd, file), 'utf8');
      if (text.includes('COLD_REGRESSION')) {
        await expect(readFile(join(req.cwd, 'target/resolver-only'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      if (text.includes('{ 1 }')) {
        return { exitCode: 1, stdout: '', stderr: 'cold failure', durationMs: 1, timedOut: false };
      }
      return undefined;
    });
    await expect(runtime().resume({ fromSafePoint: 'oracle', until: 'verified' })).rejects.toThrow('cross-unit audit failed');
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const rejectedTree = ledger.listGateResults({ generation: 1 }).find((g) => !g.passed && g.gateName === 'verified-cross-unit-audit')?.treeOid;
    expect(rejectedTree).toBeDefined();
    expect(ledger.getSafePoint('verified')).toBeUndefined();
    ledger.close();
    const resumed = await runtime().resume({ until: 'verified' });
    expect(followupRepairs).toBe(1);
    expect(resumed.stage5?.verifiedTree).not.toBe(rejectedTree);
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
  });

  it('keeps lockfile-only fixes in both cold and post-finalization repairs', async () => {
    const ws = await harness.setupWorkspace({ label: 'targeted-lockfile' });
    await ws.makeRuntime().run({ until: 'oracle' });
    const fixes: string[] = [];
    const result = await ws.makeRuntime({
      resolver: async (req) => {
        const version = req.taskId?.includes('cold-repair') ? 'cold' : 'docs';
        fixes.push(version);
        await writeTargetFile(req.cwd, 'Cargo.lock', version);
        return makeResolverOk('Reconciled Cargo.lock');
      },
    }, async (req) => {
      if (req.command !== 'mock-build') return undefined;
      const version = req.cwd.includes('final-doc-writer') ? 'docs' : 'cold';
      const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf8').catch(() => '');
      if (!lock || (version === 'docs' && lock !== 'docs')) {
        return { exitCode: 1, stdout: '', stderr: 'Cargo.lock needs updating', durationMs: 1, timedOut: false };
      }
      return undefined;
    }).resume({ fromSafePoint: 'oracle' });
    expect(fixes).toEqual(['cold', 'docs']);
    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
  });

  it('supports --until oracle, resume into Stage 5, --from-safe-point oracle (G+1 cold re-cert + plain resume), --from-safe-point verified, and no-oracle projects', async () => {
    const ws = await harness.setupWorkspace({ label: 'six-stage-split', withOracle: true });
    let stage5AuditCalls = 0;
    const overrides = {
      auditor: async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
        if (isStage5AuditRequest(req)) stage5AuditCalls += 1;
        return makePassingAudit();
      },
    };

    // 1. Run --until oracle -> stops after Stage 4 without invoking Stage 5 auditor
    const run1 = await ws.makeRuntime(overrides).run({ until: 'oracle' });
    expect(run1.stage4?.operatorOraclePassed).toBe(true);
    expect(run1.stage5).toBeUndefined();
    expect(stage5AuditCalls).toBe(0);

    // 2. Resume into Stage 5 (--until verified) -> hydrates durably from SQLite/Git and reuses Stage 4 cold cert
    let coldVerifyAtResume = 0;
    const run2 = await ws
      .makeRuntime(overrides, async (req) => {
        if (req.command === 'verify-oracle') coldVerifyAtResume += 1;
        return undefined;
      })
      .resume({ until: 'verified' });
    expect(run2.stage5?.stoppedAtVerified).toBe(true);
    expect(run2.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage5AuditCalls).toBeGreaterThanOrEqual(1);
    expect(coldVerifyAtResume).toBe(0);

    // 3. --from-safe-point oracle bumps generation to G+1 and runs fresh cold cert
    let coldVerifyAtRewind = 0;
    const rewound = await ws
      .makeRuntime(overrides, async (req) => {
        if (req.command === 'verify-oracle') coldVerifyAtRewind += 1;
        return undefined;
      })
      .resume({ fromSafePoint: 'oracle', until: 'verified' });
    expect(rewound.stage5?.stoppedAtVerified).toBe(true);
    expect(coldVerifyAtRewind).toBe(1);

    // 4. --from-safe-point verified skips re-auditing verified scope and skips re-verify for zero-edit finalization roles
    const auditsBeforeVerifiedResume = stage5AuditCalls;
    let verifyCallsFromVerified = 0;
    const fromVerified = await ws
      .makeRuntime(
        {
          ...overrides,
          'e2e-tester': async () => ({
            json: { status: 'completed', summary: 'No new e2e files needed', outputFiles: [], suites: [] },
          }),
          'doc-writer': async () => ({
            json: { status: 'completed', summary: 'Docs already up to date', outputFiles: [], documents: [] },
          }),
        },
        async (req) => {
          if (req.command === 'verify-oracle') verifyCallsFromVerified += 1;
          return undefined;
        },
      )
      .resume({ fromSafePoint: 'verified' });
    expect(fromVerified.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage5AuditCalls).toBe(auditsBeforeVerifiedResume);
    expect(verifyCallsFromVerified).toBe(0);

    // 5. No-oracle project certifies built-and-audited cleanly
    const noOracle = await harness.setupWorkspace({ label: 'no-oracle-project', withOracle: false });
    const noOracleRes = await noOracle.makeRuntime().run();
    expect(noOracleRes.stage4?.operatorOraclePassed).toBe(false);
    expect(noOracleRes.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it('verifies Stage 5 audit WPs (including oracle) inside the lease BEFORE promotion: repairs in-lease and discards unrepairable oracle regressions without mutating integration', async () => {
    const ws = await harness.setupWorkspace({ label: 'verify-before-promote', concurrency: 1, maxConvergenceRounds: 4 });
    const seenOraclePayloads: string[] = [];
    let architectCalls = 0;
    let auditRound = 0;
    let wpCoreAttempts = 0;
    let wpAppAttempts = 0;
    let sawGateFailedHistory = false;

    const result = await ws
      .makeRuntime(
        {
          architect: async () => {
            architectCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: '2-unit plan',
                outputFiles: [],
                units: [...PUBLIC_BOUNDARY_TWO_UNITS],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: { core: ['crates/core/src'], app: ['crates/app/src'] },
                risks: [],
              },
            };
          },
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const coreContent = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const appContent = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            // Integration MUST NEVER contain the broken oracle-regressing marker!
            expect(coreContent).not.toContain('ORACLE_BROKEN');
            expect(appContent).not.toContain('ORACLE_BROKEN');
            if (isStage5ConfirmationRequest(req)) {
              const remaining: GateFinding[] = [];
              if (!coreContent.includes('CORE_FIXED_CLEAN')) {
                remaining.push({
                  id: 'parity:core:1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'Core parity defect',
                });
              }
              if (!appContent.includes('APP_FIXED_CLEAN')) {
                remaining.push({
                  id: 'parity:app:1',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/app/src/impl_app.rs',
                  repairPaths: ['crates/app/src/impl_app.rs'],
                  message: 'App parity defect',
                });
              }
              auditRound += 1;
              return makeStage5AuditResponse(req, remaining);
            }
            const findings: GateFinding[] = [];
            if (req.unitId === 'core' && !coreContent.includes('CORE_FIXED_CLEAN')) {
              findings.push({
                id: 'parity:core:1',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                repairPaths: ['crates/core/src/impl_core.rs'],
                message: 'Core parity defect',
              });
            }
            if (req.unitId === 'app' && !appContent.includes('APP_FIXED_CLEAN')) {
              findings.push({
                id: 'parity:app:1',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/app/src/impl_app.rs',
                repairPaths: ['crates/app/src/impl_app.rs'],
                message: 'App parity defect',
              });
            }
            if (findings.length > 0) {
              auditRound += 1;
              return makeFailingAudit(findings);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            if (req.prompt.includes('outcome: `gate-failed`')) sawGateFailedHistory = true;
            if (req.prompt.includes('`parity:core:1`') && wpCoreAttempts < 3) {
              wpCoreAttempts += 1;
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                `pub fn run_core() -> i32 { /* ORACLE_BROKEN attempt ${wpCoreAttempts} */ 0 }\n`,
              );
              return makeResolverOk('Attempted core edit', { modifiedFiles: ['crates/core/src/impl_core.rs'] });
            }
            if (req.prompt.includes('`parity:app:1`')) {
              wpAppAttempts += 1;
              if (wpAppAttempts === 1) {
                await writeTargetFile(
                  req.cwd,
                  'crates/app/src/impl_app.rs',
                  'pub fn run_app() -> i32 { /* ORACLE_BROKEN */ 0 }\n',
                );
                return makeResolverOk('First app attempt');
              }
              // Retry prompt must carry full WP design brief + oracle diagnostics!
              expect(req.prompt).toContain('App parity defect');
              expect(req.prompt).toContain('oracle regression detected in lease');
              await writeTargetFile(
                req.cwd,
                'crates/app/src/impl_app.rs',
                'pub fn run_app() -> i32 { /* APP_FIXED_CLEAN */ 1 }\n',
              );
              return makeResolverOk('Repaired app oracle regression in-lease', {
                resolvedFindingIds: ['parity:app:1'],
                modifiedFiles: ['crates/app/src/impl_app.rs'],
              });
            }
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              'pub fn run_core() -> i32 { /* CORE_FIXED_CLEAN */ 1 }\n',
            );
            return makeResolverOk('Applied clean core fix', {
              resolvedFindingIds: ['parity:core:1'],
              modifiedFiles: ['crates/core/src/impl_core.rs'],
            });
          },
        },
        async (req) => {
          if (req.command === 'verify-oracle') {
            const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
            const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8').catch(() => '');
            if (core.includes('ORACLE_BROKEN') || app.includes('ORACLE_BROKEN')) {
              seenOraclePayloads.push('broken');
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'oracle regression detected in lease\n',
                durationMs: 2,
                timedOut: false,
              };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(architectCalls).toBe(1);
    expect(auditRound).toBeGreaterThanOrEqual(2);
    // core WP retried 1 + MAX_WP_GATE_RETRIES (2) = 3 times and was discarded WITHOUT promoting
    expect(wpCoreAttempts).toBe(3);
    // app WP failed attempt 1, succeeded in-lease on retry 1, and promoted cleanly!
    expect(wpAppAttempts).toBe(2);
    expect(seenOraclePayloads.length).toBeGreaterThanOrEqual(4);
    expect(sawGateFailedHistory).toBe(true);

    // Verify no promoted commit on integration ever contained ORACLE_BROKEN!
    const gitRepo = harness.fakeWs.createGitRepo({
      targetRoot: ws.targetDir,
      stateDir: ws.stateDir,
      runId: 'run-verify-before-promote',
    });
    const finalTip = await gitRepo.getTipCommit();
    expect(finalTip).toBe(result.stage5?.finalCommit);
  });

  it('forwards lightweight resolver bailout rationale into forced diff-anchored confirmation on unchanged tree, and stalls cleanly after 3 consecutive zero-burn-down rounds', async () => {
    // Part A: Resolver bails out with zero edits + rationale -> forced diff-anchored confirmation closes invalid finding
    const wsOk = await harness.setupWorkspace({ label: 'resolver-bailout-close', maxConvergenceRounds: 4 });
    let sawResolverFeedbackInConfirm = false;

    const okRes = await wsOk
      .makeRuntime({
        auditor: async (req) => {
          if (!isStage5AuditRequest(req)) return makePassingAudit();
          if (isStage5ConfirmationRequest(req)) {
            sawResolverFeedbackInConfirm = true;
            expect(req.prompt).toContain('Resolver Feedback on Contested / Unresolved Findings');
            expect(req.prompt).toContain('parity:core:false-alarm');
            expect(req.prompt).toContain('Already matches C ABI in impl_core.rs');
            return makeConfirmAudit(
              [
                {
                  findingId: 'parity:core:false-alarm',
                  status: 'invalid',
                  evidence: 'Verified crates/core/src/impl_core.rs::run_core matches upstream C ABI',
                },
              ],
              { files: ['crates/core/src/impl_core.rs'], symbols: ['run_core'] },
            );
          }
          if (req.unitId === 'core') {
            return makeFailingAudit([
              {
                id: 'parity:core:false-alarm',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                message: 'Claimed missing run_core behavior',
              },
            ]);
          }
          return makePassingAudit();
        },
        resolver: async () =>
          // Zero edits; list contested ID in unresolvedFindingIds with concrete rationale
          makeResolverOk('Already matches C ABI in impl_core.rs', {
            unresolvedFindingIds: ['parity:core:false-alarm'],
            notes: 'Verified line-by-line against src/core.c',
          }),
      })
      .run();

    expect(okRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(sawResolverFeedbackInConfirm).toBe(true);

    // Part B: Auditor upholds contested finding across 3 consecutive zero-burn-down confirmation rounds -> clean stall error
    const wsStall = await harness.setupWorkspace({ label: 'resolver-bailout-stall', maxConvergenceRounds: 6 });
    let stallConfirmCalls = 0;
    await expect(
      wsStall
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              stallConfirmCalls += 1;
              return makeConfirmAudit([
                {
                  findingId: 'parity:core:persistent',
                  status: 'incomplete',
                  evidence: 'Defect genuinely persists in crates/core/src/impl_core.rs',
                },
              ]);
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:persistent',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  message: 'Defect genuinely persists',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async () =>
            makeResolverOk('Cannot fix without policy change', {
              unresolvedFindingIds: ['parity:core:persistent'],
            }),
        })
        .run(),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(stallConfirmCalls).toBe(3);

    // Part C: 0 edits WITHOUT resolverFeedback increments stall counter immediately (no wasted confirmation calls)
    const wsDead = await harness.setupWorkspace({ label: 'zero-edit-no-feedback-stall', maxConvergenceRounds: 6 });
    let deadConfirmCalls = 0;
    await expect(
      wsDead
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              deadConfirmCalls += 1;
              return makeConfirmAudit([]);
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:dead',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  message: 'Unresolved defect',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async () => makeResolverOk('Did nothing'),
        })
        .run(),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(deadConfirmCalls).toBe(0);
  });

  it('runs Outer Pass 1 -> Inner Burn-Down + Diff Confirmation (with sourceRef snippets) -> Pass 2 ONLY on Pass-1-invalidated shards (carrying invalid evidence) -> single cold certify + synthesized GateResult', async () => {
    const ws = await harness.setupWorkspace({ label: 'outer-inner-pass2-flow', maxConvergenceRounds: 6 });
    const pass2CorePrompts: string[] = [];
    const pass2AppPrompts: string[] = [];
    let confirmCalls = 0;
    let sawSourceRefInResolver = '';
    let sawSourceRefInConfirm = '';
    let coldVerifyOracleCalls = 0;

    const result = await ws
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              confirmCalls += 1;
              sawSourceRefInConfirm = req.prompt.slice(
                Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')),
                Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')) + 300,
              );
              const openIds = extractConfirmOpenFindingIds(req.prompt);
              return makeConfirmAudit(
                openIds.map((id) =>
                  id === 'parity:core:contested-invalid'
                    ? {
                        findingId: id,
                        status: 'invalid' as const,
                        evidence: 'Confirmed crates/core/src/impl_core.rs::run_core already matches spec',
                      }
                    : {
                        findingId: id,
                        status: 'confirmed-fixed' as const,
                        evidence: 'Verified fix in crates/core/src/impl_core.rs',
                      },
                ),
                { files: ['crates/core/src/impl_core.rs'], symbols: ['run_core'] },
              );
            }

            if (req.prompt.includes('discovery pass 2')) {
              if (req.unitId === 'core') pass2CorePrompts.push(req.prompt);
              if (req.unitId === 'app') pass2AppPrompts.push(req.prompt);
              return makePassingAudit();
            }

            // Pass 1 discovery: emit 1 real defect (with sourceRef) + 1 contested invalid finding ONLY in core
            if (req.unitId === 'core') {
              return makeFailingAudit(
                [
                  {
                    id: 'parity:core:real',
                    severity: 'critical',
                    category: 'parity',
                    filePath: 'crates/core/src/impl_core.rs',
                    repairPaths: ['crates/core/src/impl_core.rs'],
                    sourceRef: 'src/core.c::core_fn',
                    message: 'Real core parity defect',
                  },
                  {
                    id: 'parity:core:contested-invalid',
                    severity: 'major',
                    category: 'parity',
                    filePath: 'crates/core/src/impl_core.rs',
                    repairPaths: ['crates/core/src/impl_core.rs'],
                    message: 'False positive contested by resolver',
                  },
                ],
                ['crates/core/src/impl_core.rs', 'crates/core/src/lib.rs'],
                ['run_core'],
              );
            }
            return makePassingAudit(['crates/app/src/impl_app.rs', 'crates/app/src/lib.rs'], ['run_app']);
          },
          resolver: async (req) => {
            sawSourceRefInResolver = req.prompt.slice(
              Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')),
              Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')) + 300,
            );
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              'pub fn run_core() -> i32 { /* CORE_PASS1_FIXED */ 1 }\n',
            );
            return makeResolverOk('Fixed parity:core:real; contested parity:core:contested-invalid as already compliant', {
              resolvedFindingIds: ['parity:core:real'],
              unresolvedFindingIds: ['parity:core:contested-invalid'],
              modifiedFiles: ['crates/core/src/impl_core.rs'],
            });
          },
        },
        async (req) => {
          if (req.command === 'verify-oracle' && !req.env?.['CARGO_TARGET_DIR']) {
            coldVerifyOracleCalls += 1;
          }
          return undefined;
        },
      )
      .run({ until: 'verified' });

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(confirmCalls).toBe(1);
    expect(sawSourceRefInResolver).toContain('Upstream Source Reference Snippets');
    expect(sawSourceRefInResolver).toContain('int core_fn');
    expect(sawSourceRefInConfirm).toContain('Upstream Source Reference Snippets');
    expect(sawSourceRefInConfirm).toContain('int core_fn');
    // Pass 2 ran on core (modified) AND app (depends on core), and BOTH received "Previously Closed as Invalid"!
    expect(pass2CorePrompts).toHaveLength(1);
    expect(pass2CorePrompts[0]).toContain('Previously Closed as Invalid');
    expect(pass2CorePrompts[0]).toContain('parity:core:contested-invalid');
    expect(pass2AppPrompts).toHaveLength(1);
    // Cold verify ran once in Stage 4 + once in Stage 5 stage5-cold-certify (not per round!)
    expect(coldVerifyOracleCalls).toBe(2);

    // Verify ONE passing synthesized `verified-cross-unit-audit` GateResult bound to verifiedTree with merged coverage
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const passingAuditRows = ledger
      .listGateResults({ generation: 0, treeOid: result.stage5!.verifiedTree })
      .filter((r) => r.gateName === 'verified-cross-unit-audit' && r.passed);
    expect(passingAuditRows).toHaveLength(1);
    const checkedFiles = passingAuditRows[0]!.evidence?.['checkedFiles'] as string[];
    expect(checkedFiles).toContain('crates/core/src/impl_core.rs');
    expect(checkedFiles).toContain('crates/app/src/impl_app.rs');
    ledger.close();
  });

  it('aborts on 5->5->5 churn when resolver edits fix findings while introducing equal diff-scoped regressions for 3 consecutive rounds', async () => {
    const ws = await harness.setupWorkspace({ label: 'churn-stall-5-5-5', maxConvergenceRounds: 6 });
    let churnRound = 0;

    await expect(
      ws
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              churnRound += 1;
              const openIds = extractConfirmOpenFindingIds(req.prompt);
              // Confirm old finding fixed, but report a brand-new diff-scoped regression on the edited file (1->1->1 churn)
              return makeConfirmAudit(
                openIds.map((id) => ({
                  findingId: id,
                  status: 'confirmed-fixed' as const,
                  evidence: 'Fixed old issue',
                })),
                {
                  findings: [
                    {
                      id: `parity:core:churn-${churnRound}`,
                      severity: 'critical',
                      category: 'parity',
                      filePath: 'crates/core/src/impl_core.rs',
                      repairPaths: ['crates/core/src/impl_core.rs'],
                      message: `Churn regression ${churnRound}`,
                    },
                  ],
                },
              );
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:churn-0',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'Initial churn defect',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              `pub fn run_core() -> i32 { /* CHURN_${churnRound + 1} */ 1 }\n`,
            );
            return makeResolverOk(`Applied churn edit ${churnRound + 1}`, {
              modifiedFiles: ['crates/core/src/impl_core.rs'],
            });
          },
        })
        .run({ until: 'verified' }),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(churnRound).toBe(3);
  });

  it('handles cold certification failures via bounded in-lease cold repair (never promoting unverified edits) and fails cleanly when unrepairable', async () => {
    // Part A: Cold verify fails after warm pass -> repaired in-lease cold before promotion -> converges
    const wsRepair = await harness.setupWorkspace({ label: 'cold-cert-repair', maxConvergenceRounds: 4 });
    let coldRepairCalls = 0;

    const repairedRes = await wsRepair
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const remaining: GateFinding[] =
              !content.includes('AUDIT_FIXED') && (isStage5ConfirmationRequest(req) || req.unitId === 'core')
                ? [
                    {
                      id: 'parity:core:cold-trigger',
                      severity: 'major',
                      category: 'parity',
                      filePath: 'crates/core/src/impl_core.rs',
                      message: 'Needs audit fix',
                    },
                  ]
                : [];
            return makeStage5AuditResponse(req, remaining);
          },
          resolver: async (req) => {
            if (req.taskId?.startsWith('stage5-cold-repair-')) {
              coldRepairCalls += 1;
              expect(req.prompt).toContain('Stage 5 Cold-Cache Certification Repair');
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                'pub fn run_core() -> i32 { /* AUDIT_FIXED COLD_CLEAN */ 1 }\n',
              );
              return makeResolverOk('Fixed cold-build failure in-lease');
            }
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              'pub fn run_core() -> i32 { /* AUDIT_FIXED */ 1 }\n',
            );
            return makeResolverOk('Applied audit fix', { resolvedFindingIds: ['parity:core:cold-trigger'] });
          },
        },
        async (req) => {
          // Warm verify (with CARGO_TARGET_DIR set in env) passes on AUDIT_FIXED,
          // while cold verify (no CARGO_TARGET_DIR) fails until COLD_CLEAN is added.
          if (req.command === 'mock-build' && !req.env?.['CARGO_TARGET_DIR']) {
            const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
            if (content.includes('AUDIT_FIXED') && !content.includes('COLD_CLEAN')) {
              return { exitCode: 1, stdout: '', stderr: 'cold build missing cfg feature\n', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(repairedRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(coldRepairCalls).toBe(1);

    // Part B: Unrepairable cold failure discards lease without mutating integration
    const wsFail = await harness.setupWorkspace({ label: 'cold-cert-unrepairable', maxConvergenceRounds: 4 });
    let failedColdRepairCalls = 0;
    await expect(
      wsFail
        .makeRuntime(
          {
            auditor: async (req) => {
              if (!isStage5AuditRequest(req)) return makePassingAudit();
              const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
              const remaining: GateFinding[] =
                !content.includes('AUDIT_FIXED') && (isStage5ConfirmationRequest(req) || req.unitId === 'core')
                  ? [
                      {
                        id: 'parity:core:cold-unfixable',
                        severity: 'major',
                        category: 'parity',
                        filePath: 'crates/core/src/impl_core.rs',
                        message: 'Needs audit fix',
                      },
                    ]
                  : [];
              return makeStage5AuditResponse(req, remaining);
            },
            resolver: async (req) => {
              if (req.taskId?.startsWith('stage5-cold-repair-')) {
                failedColdRepairCalls += 1;
                await writeTargetFile(
                  req.cwd,
                  'crates/core/src/impl_core.rs',
                  `pub fn run_core() -> i32 { /* AUDIT_FIXED UNVERIFIED_COLD_${failedColdRepairCalls} */ 1 }\n`,
                );
                return makeResolverOk('Attempted cold fix');
              }
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                'pub fn run_core() -> i32 { /* AUDIT_FIXED */ 1 }\n',
              );
              return makeResolverOk('Applied audit fix');
            },
          },
          async (req) => {
            if (req.command === 'mock-build' && !req.env?.['CARGO_TARGET_DIR']) {
              const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
              if (content.includes('AUDIT_FIXED')) {
                return { exitCode: 1, stdout: '', stderr: 'unfixable cold build error\n', durationMs: 2, timedOut: false };
              }
            }
            return undefined;
          },
        )
        .run(),
    ).rejects.toThrow(/cold-cache verification failed and could not be repaired in-lease/);

    expect(failedColdRepairCalls).toBe(2);
    // Integration tip must NOT contain UNVERIFIED_COLD_1 or UNVERIFIED_COLD_2!
    const gitRepo = harness.fakeWs.createGitRepo({
      targetRoot: wsFail.targetDir,
      stateDir: wsFail.stateDir,
      runId: 'run-cold-cert-unrepairable',
    });
    const tipCommit = await gitRepo.getTipCommit();
    const tipTree = await gitRepo.getCommitTree(tipCommit);
    const entries = await gitRepo.readTreeEntries(tipTree);
    const coreEntry = entries.get('crates/core/src/impl_core.rs');
    expect(coreEntry).toBeDefined();
    const tipContent = await gitRepo.readBlob(coreEntry!.oid);
    expect(tipContent).not.toContain('UNVERIFIED_COLD');
  });

  it('supports Stage 5 mid-batch resume via Cadre flow_snapshots and warns cleanly on corrupt snapshots', async () => {
    const ws = await harness.setupWorkspace({
      label: 'stage5-mid-batch-resume',
      concurrency: 1,
      maxConvergenceRounds: 4,
    });
    const ac = new AbortController();
    let wpCalls = 0;

    // Run 1: WP1 (core, critical) promotes, WP2 (app, major) aborts mid-batch -> flow_snapshots retains WP1 promoted + WP2 pending
    await expect(
      ws
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            if (req.unitId === 'core' && !core.includes('M1_DONE')) {
              return makeFailingAudit([
                {
                  id: 'parity:core:m1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'm1',
                },
              ]);
            }
            if (req.unitId === 'app' && !app.includes('M2_DONE')) {
              return makeFailingAudit([
                {
                  id: 'parity:app:m2',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/app/src/impl_app.rs',
                  repairPaths: ['crates/app/src/impl_app.rs'],
                  message: 'm2',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            wpCalls += 1;
            if (req.taskId?.includes('wp-1')) {
              await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', 'pub fn run_core() -> i32 { /* M1_DONE */ 1 }\n');
              return makeResolverOk('Fixed m1', { resolvedFindingIds: ['parity:core:m1'] });
            }
            ac.abort();
            throw new Error('simulated crash during wp-2');
          },
        })
        .run({ signal: ac.signal }),
    ).rejects.toThrow();

    // Verify durable Cadre snapshot holds WP1 promoted and WP2 pending
    const ledgerCheck = new RunLedger(join(ws.stateDir, 'run.db'));
    const snapRow = ledgerCheck.getFlowSnapshot(stage5ScopeFlowId('verified'));
    const persisted = Stage5FlowStateSchema.parse(
      (snapRow?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_STATE_METADATA_KEY],
    );
    expect(persisted.activeBatch?.packages.find((p) => p.id === 'wp-1')?.status).toBe('promoted');
    expect(persisted.activeBatch?.packages.find((p) => p.id === 'wp-2')?.status).toBe('pending');
    ledgerCheck.close();

    // Run 2: Resume drains ONLY wp-2 (never re-runs wp-1) and completes cleanly!
    const resumedTaskIds: string[] = [];
    const resumed = await ws
      .makeRuntime({
        auditor: async (req) => {
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
          const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
          expect(core).toContain('M1_DONE');
          const remaining: GateFinding[] =
            !app.includes('M2_DONE') && (isStage5ConfirmationRequest(req) || req.unitId === 'app')
              ? [
                  { id: 'parity:app:m2', severity: 'major', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'm2' },
                ]
              : [];
          return makeStage5AuditResponse(req, remaining);
        },
        resolver: async (req) => {
          resumedTaskIds.push(req.taskId ?? '');
          await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', 'pub fn run_app() -> i32 { /* M2_DONE */ 1 }\n');
          return makeResolverOk('Fixed m2 on resume', { resolvedFindingIds: ['parity:app:m2'] });
        },
      })
      .resume();

    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(wpCalls).toBe(2);
    expect(resumedTaskIds).toHaveLength(1);
    expect(resumedTaskIds[0]).toContain('wp-2');

    // Also verify corrupt flow_snapshots row logs warning and recovers cleanly
    const wsCorrupt = await harness.setupWorkspace({ label: 'stage5-finalization-role-crash', maxConvergenceRounds: 4 });
    await wsCorrupt.makeRuntime().run({ until: 'oracle' });
    const db = new DatabaseSync(join(wsCorrupt.stateDir, 'run.db'));
    db.prepare(
      `INSERT OR REPLACE INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(
      stage5ScopeFlowId('verified'),
      0,
      JSON.stringify({
        flowId: stage5ScopeFlowId('verified'),
        status: 'failed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedExecutionIds: [],
        outputs: {},
        executionOutputs: {},
        metadata: { [STAGE5_STATE_METADATA_KEY]: { auditShards: 'corrupt-not-an-array' } },
      }),
      new Date().toISOString(),
    );
    db.close();

    const warnings: string[] = [];
    const spyLogger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg: string) => {
        warnings.push(msg);
      },
      error: () => undefined,
      child: () => spyLogger,
    };
    const recovered = await wsCorrupt
      .makeRuntime({ auditor: async () => makePassingAudit() }, undefined, { logger: spyLogger as never })
      .resume({ until: 'verified' });
    expect(recovered.stage5?.stoppedAtVerified).toBe(true);
    expect(warnings.some((m) => m.includes('Discarding invalid Stage 5 checkpoint state'))).toBe(true);
  });

  it('allows final parity remediation when finalization role retries are disabled', async () => {
    const ws = await harness.setupWorkspace({
      label: 'independent-final-audit', maxFinalRetries: 0, maxConvergenceRounds: 2,
    });
    const path = 'crates/app/src/impl_app.rs';
    const id = 'parity:app:final';
    let repairs = 0;
    const result = await ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { 0 }\n');
        return { json: { status: 'completed', summary: 'Updated app', outputFiles: [path], suites: [] } };
      },
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        if (isStage5ConfirmationRequest(req)) {
          expect(await readFile(join(req.cwd, path), 'utf-8')).toContain('{ 1 }');
          return makeConfirmAudit([{ findingId: id, status: 'confirmed-fixed', evidence: `${path}::run_app returns 1` }]);
        }
        if (req.unitId === 'app' && (await readFile(join(req.cwd, path), 'utf-8')).includes('{ 0 }')) {
          return makeFailingAudit([{ id, severity: 'major', category: 'parity', filePath: path, message: 'Expected 1' }]);
        }
        return makePassingAudit();
      },
      resolver: async (req) => {
        repairs++;
        await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { 1 }\n');
        return makeResolverOk('Restored app behavior', { resolvedFindingIds: [id], modifiedFiles: [path] });
      },
    }).run();
    expect(result.status).toBe('completed');
    expect(repairs).toBe(1);
  });

  it('persists E2E progress across a docs crash, surfaces rollback failure, and replays completed roles without relaunching on resume', async () => {
    const ws = await harness.setupWorkspace({ label: 'finalization-crash-restart', maxFinalRetries: 0 });
    await ws.makeRuntime().run({ until: 'verified' });
    const path = 'crates/core/src/impl_core.rs';
    let e2eCalls = 0;
    let docCalls = 0;
    let rollbackCalls = 0;
    const e2e = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      e2eCalls++;
      await writeTargetFile(req.cwd, path, 'pub fn run_core() -> i32 { /* e2e_checkpoint */ 1 }\n');
      return { json: { status: 'completed', summary: 'E2E persisted', outputFiles: [path], suites: [] } };
    };
    const failingDocs = async () => {
      docCalls++;
      throw new Error('simulated crash between E2E and docs');
    };
    const promote = Reflect.get(FakeGitWorkspaceRepo.prototype, 'promote') as FakeGitWorkspaceRepo['promote'];
    const factory = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'promote').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
      if (request.subject?.includes('rollback failed stage5 final')) {
        rollbackCalls++;
        if (rollbackCalls === 1) throw new Error('simulated rollback promotion failure');
      }
      return promote.call(this, ledger, request);
    });
    const crashing = ws.makeRuntime({ 'e2e-tester': e2e, 'doc-writer': failingDocs });
    const failure = await crashing.resume().catch((error: Error) => error);
    factory.mockRestore();
    expect({ e2eCalls, docCalls, rollbackCalls }).toEqual({ e2eCalls: 1, docCalls: 1, rollbackCalls: 1 });
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/simulated crash between E2E and docs.*simulated rollback promotion failure/);

    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const snapshot = ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
    const state = (snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_FINALIZATION_METADATA_KEY];
    expect(state).toMatchObject({
      rollbackRequired: true,
      roles: { 'e2e-tester': { completed: true } },
    });
    expect((snapshot?.snapshot as { completedExecutionIds?: string[] })?.completedExecutionIds)
      .toContain(`${STAGE5_FINALIZATION_FLOW_ID}/stage5-final-e2e-tester`);
    const verified = ledger.getSafePoint('verified')!;
    expect(ledger.getSafePoint('final')).toBeUndefined();
    ledger.close();
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-finalization-crash-restart' });
    expect(await repo.getCommitTree(await repo.getTipCommit())).not.toBe(verified.treeOid);

    const resumed = await ws.makeRuntime({
      'e2e-tester': e2e,
      'doc-writer': async (req) => {
        docCalls++;
        expect(await readFile(join(req.cwd, path), 'utf8')).toContain('e2e_checkpoint');
        return { json: { status: 'completed', summary: 'Docs resumed', outputFiles: [], documents: [] } };
      },
    }).resume();
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(e2eCalls).toBe(1);
    expect(docCalls).toBe(2);
    const repeated = await ws.makeRuntime({ 'e2e-tester': e2e, 'doc-writer': failingDocs }).resume();
    expect(repeated.stage5?.finalTree).toBe(resumed.stage5?.finalTree);
    expect(repeated.stage5?.reportJsonPath).toBe(resumed.stage5?.reportJsonPath);
    expect(e2eCalls).toBe(1);
    expect(docCalls).toBe(2);
  });

  it('recovers a Git-promoted role when the checkpoint was not written and honors injected bounded resolver disposition', async () => {
    const ws = await harness.setupWorkspace({ label: 'finalization-git-recovery', maxFinalRetries: 0 });
    await ws.makeRuntime().run({ until: 'verified' });
    const path = 'crates/app/src/impl_app.rs';
    let e2eCalls = 0;
    const e2e = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      e2eCalls++;
      await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { /* git_recovery */ 1 }\n');
      return { json: { status: 'completed', summary: 'E2E Git promotion', outputFiles: [path], suites: [] } };
    };
    const promote = Reflect.get(FakeGitWorkspaceRepo.prototype, 'promote') as FakeGitWorkspaceRepo['promote'];
    const factory = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'promote').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
      const result = await promote.call(this, ledger, request);
      if (request.taskId === 'stage5-final-e2e-tester' && request.kind === 'stage') {
        throw new Error('simulated crash after Git promotion');
      }
      if (request.subject?.includes('rollback failed stage5 final')) {
        throw new Error('simulated rollback failure');
      }
      return result;
    });
    const crashing = ws.makeRuntime({ 'e2e-tester': e2e });
    const failure = await crashing.resume().catch((error: Error) => error);
    factory.mockRestore();
    expect(e2eCalls).toBe(1);
    expect((failure as Error).message).toMatch(/simulated crash after Git promotion.*simulated rollback failure/);
    const resumed = await ws.makeRuntime({ 'e2e-tester': e2e }).resume();
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(e2eCalls).toBe(1);

    const calls: string[] = [];
    const policy = {
      ...migrationPolicy,
      repair: {
        ...migrationPolicy.repair,
        auditBurndown: (input: Parameters<typeof migrationPolicy.repair.auditBurndown>[0]) => {
          calls.push('audit');
          return migrationPolicy.repair.auditBurndown(input);
        },
        disposition: (input: Parameters<typeof migrationPolicy.repair.disposition>[0]) => {
          calls.push(input.mode);
          return 'skip' as const;
        },
      },
    };
    expect(evaluateStage5BurndownProgress({ openFindings: [], consecutiveZeroBurndownRounds: 0 }, { migrationPolicy: policy }).stalled).toBe(false);
    expect(calls).toEqual(['audit']);
    expect(policy.repair.disposition({ ok: true, mode: 'bounded' })).toBe('skip');
  });

  it('honors injected bounded resolver disposition during cold repair and preserves semantic/cancellation defaults', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-injected-resolver', maxFinalRetries: 1 });
    await ws.makeRuntime().run({ until: 'oracle' });
    let resolverCalls = 0;
    const modes: string[] = [];
    const disposition = vi.spyOn(migrationPolicy.repair, 'disposition').mockImplementation((input) => {
      modes.push(input.mode);
      return 'skip';
    });
    try {
      await expect(ws.makeRuntime({
        resolver: async (req) => {
          resolverCalls++;
          await writeTargetFile(req.cwd, 'Cargo.lock', 'should-not-promote');
          return makeResolverOk('Would repair but policy skipped');
        },
      }, async (req) => req.command === 'mock-build'
        ? { exitCode: 1, stdout: '', stderr: 'injected cold failure', durationMs: 1, timedOut: false }
        : undefined).resume({ fromSafePoint: 'oracle', until: 'verified' }))
        .rejects.toThrow(/cold-cache verification failed and could not be repaired in-lease/);
    } finally {
      disposition.mockRestore();
    }
    expect(modes).toEqual(['bounded', 'bounded']);
    expect(resolverCalls).toBe(2);
    expect(migrationPolicy.repair.disposition({ ok: false, errorKind: 'semantic', output: {}, mode: 'bounded' })).toBe('candidate');
    expect(migrationPolicy.repair.disposition({ ok: true, cancelled: true, mode: 'bounded' })).toBe('cancelled');
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-stage5-injected-resolver' });
    const tree = await repo.getCommitTree(await repo.getTipCommit());
    expect((await repo.readTreeEntries(tree)).get('Cargo.lock')).toBeUndefined();
  });

  it('preserves explicitly reported partial E2E regression tests across a Git crash and forwards production-defect evidence to the resolver', async () => {
    const ws = await harness.setupWorkspace({ label: 'partial-e2e-regression', maxFinalRetries: 1 });
    await ws.makeRuntime().run({ until: 'verified' });
    const testPath = 'tests/e2e.rs';
    const productionPath = 'crates/core/src/impl_core.rs';
    const notes = 'Production core returns 1 instead of 2; preserve the accurate regression test.';
    let e2eCalls = 0;
    let resolverCalls = 0;
    const e2e = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      e2eCalls++;
      await writeTargetFile(req.cwd, testPath, '#[test] fn core_regression() { assert_eq!(2, run_core()); }\n');
      await writeTargetFile(req.cwd, productionPath, 'pub fn run_core() -> i32 { /* UNREPORTED_PRODUCTION_EDIT */ 99 }\n');
      return { json: {
        status: 'needs-review', summary: 'E2E exposed a production defect', notes,
        outputFiles: [testPath, productionPath],
        suites: [{ name: 'core-regression', filePath: testPath, coveredUnits: ['core'], scenarios: ['returns two'] }],
      } };
    };
    const offline = async (req: Parameters<NonNullable<Parameters<typeof ws.makeRuntime>[1]>>[0]) => {
      if (req.command !== 'mock-test') return undefined;
      const test = await readFile(join(req.cwd, testPath), 'utf8').catch(() => '');
      const production = await readFile(join(req.cwd, productionPath), 'utf8').catch(() => '');
      if (test.includes('core_regression') && !production.includes('FIXED')) {
        return { exitCode: 1, stdout: '', stderr: 'E2E regression: expected 2, got 1', durationMs: 1, timedOut: false };
      }
      return undefined;
    };
    const auditor = async () => makePassingAudit([
      'Cargo.toml', testPath, productionPath, 'crates/core/src/lib.rs',
      'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs',
    ]);
    const promote = Reflect.get(FakeGitWorkspaceRepo.prototype, 'promote') as FakeGitWorkspaceRepo['promote'];
    const fault = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'promote').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
      if (request.subject?.includes('rollback failed stage5 final')) throw new Error('simulated partial rollback failure');
      const result = await promote.call(this, ledger, request);
      if (request.kind === 'stage' && request.taskId === 'stage5-final-e2e-tester') throw new Error('simulated partial Git crash');
      return result;
    });
    try {
      await expect(ws.makeRuntime({ 'e2e-tester': e2e, auditor }, offline).resume())
        .rejects.toThrow(/simulated partial Git crash.*simulated partial rollback failure/);
    } finally {
      fault.mockRestore();
    }
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const snapshot = ledger.getFlowSnapshot(STAGE5_FINALIZATION_FLOW_ID);
    const state = (snapshot?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_FINALIZATION_METADATA_KEY];
    expect(state).toMatchObject({ e2eEvidence: { status: 'needs-review', notes, testPaths: [testPath] } });
    ledger.close();
    const result = await ws.makeRuntime({
      'e2e-tester': e2e,
      auditor,
      resolver: async (req) => {
        resolverCalls++;
        expect(req.prompt).toContain(notes);
        expect(req.prompt).toContain('Preserve these regression tests');
        expect(req.prompt).toContain('core-regression');
        expect(await readFile(join(req.cwd, testPath), 'utf8')).toContain('core_regression');
        expect(await readFile(join(req.cwd, productionPath), 'utf8')).not.toContain('UNREPORTED_PRODUCTION_EDIT');
        await writeTargetFile(req.cwd, productionPath, 'pub fn run_core() -> i32 { /* FIXED */ 2 }\n');
        return makeResolverOk('Fixed production core', { modifiedFiles: [productionPath] });
      },
    }, offline).resume();
    expect(result.status).toBe('completed');
    expect(e2eCalls).toBe(1);
    expect(resolverCalls).toBe(1);
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-partial-e2e-regression' });
    const entries = await repo.readTreeEntries(result.stage5!.finalTree);
    expect(await repo.readBlob(entries.get(testPath)!.oid)).toContain('core_regression');
    expect(await repo.readBlob(entries.get(productionPath)!.oid)).toContain('FIXED');
  });

  it('does not implicitly pass needs-review without edits or when deterministic verification passes', async () => {
    const ws = await harness.setupWorkspace({ label: 'e2e-needs-review-no-edits', maxFinalRetries: 0 });
    await ws.makeRuntime().run({ until: 'verified' });
    let calls = 0;
    await expect(ws.makeRuntime({
      'e2e-tester': async () => {
        calls++;
        return { json: { status: 'needs-review', summary: 'No explicit test edits', notes: 'Unresolved', suites: [] } };
      },
    }).resume()).rejects.toThrow(/no explicitly reported E2E test edits/);
    expect(calls).toBe(1);

    for (const status of ['needs-review', 'failed'] as const) {
      const passing = await harness.setupWorkspace({ label: `e2e-${status}-passing-gates`, maxFinalRetries: 1 });
      await passing.makeRuntime().run({ until: 'verified' });
      let resolverCalls = 0;
      const testPath = 'tests/e2e.rs';
      const result = await passing.makeRuntime({
        auditor: async () => makePassingAudit(['Cargo.toml', testPath, 'crates/core/src/impl_core.rs', 'crates/core/src/lib.rs', 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']),
        'e2e-tester': async (req) => {
          await writeTargetFile(req.cwd, testPath, '#[test] fn regression() {}\n');
          return { json: { status, summary: 'Review production defect', notes: 'Explicit evidence', outputFiles: [testPath], suites: [] } };
        },
        resolver: async (req) => {
          resolverCalls++;
          expect(req.prompt).toContain('Explicit evidence');
          expect(await readFile(join(req.cwd, testPath), 'utf8')).toContain('regression');
          await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', 'pub fn run_core() -> i32 { /* RESOLVED */ 1 }\n');
          return makeResolverOk('Resolved explicit evidence');
        },
      }).resume();
      expect(result.status).toBe('completed');
      expect(resolverCalls).toBe(1);
    }
  });

  it('rejects resolver deletion of an explicitly preserved E2E test before promotion', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-e2e-resolver-deletion', maxFinalRetries: 1 });
    await ws.makeRuntime().run({ until: 'verified' });
    const path = 'tests/e2e.rs';
    const result = ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, path, '#[test] fn regression() { assert!(false); }\n');
        return { json: { status: 'needs-review', summary: 'Regression found', outputFiles: [path], suites: [] } };
      },
      resolver: async (req) => {
        expect(await readFile(join(req.cwd, path), 'utf8')).toContain('regression');
        await rm(join(req.cwd, path));
        return makeResolverOk('Deleted the regression', { modifiedFiles: [path] });
      },
    }, async (req) => req.command === 'mock-test'
      ? { exitCode: 1, stdout: '', stderr: 'regression failed', durationMs: 1, timedOut: false }
      : undefined).resume();
    await expect(result).rejects.toThrow(/resolver deleted preserved E2E test path\(s\): tests\/e2e.rs/);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const verified = ledger.getSafePoint('verified')!;
    expect(ledger.getSafePoint('final')).toBeUndefined();
    ledger.close();
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-stage5-e2e-resolver-deletion' });
    const tip = await repo.getTipCommit();
    expect(await repo.getCommitTree(tip)).toBe(verified.treeOid);
    const receipts = await repo.listReceiptsSince(verified.commitOid, tip);
    expect(receipts.some((item) => item.receipt.kind === 'repair' && item.receipt.taskId === 'stage5-final-e2e-tester')).toBe(false);
  });

  it('guards checkpointed E2E tests against post-docs and final-audit resolver candidates', async () => {
    for (const scope of ['docs', 'audit'] as const) {
      const ws = await harness.setupWorkspace({ label: `stage5-${scope}-resolver-e2e-guard`, maxFinalRetries: 1, maxConvergenceRounds: 2 });
      await ws.makeRuntime().run({ until: 'verified' });
      const testPath = 'tests/e2e.rs';
      const corePath = 'crates/core/src/impl_core.rs';
      const docsPath = 'MIGRATION.md';
      let resolverCalls = 0;
      const finding: GateFinding = {
        id: 'parity:core:guard-probe', severity: 'critical', category: 'parity',
        filePath: corePath, repairPaths: [corePath], message: 'Core regression for guard probe',
      };
      const auditor = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
        if (scope === 'audit' && isStage5AuditRequest(req) && req.unitId === 'core' && req.cwd.includes('stage5-audit-final-')) {
          return makeFailingAudit([finding]);
        }
        return makePassingAudit(['Cargo.toml', testPath, corePath, docsPath, 'crates/core/src/lib.rs', 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']);
      };
      const result = ws.makeRuntime({
        auditor,
        'e2e-tester': async (req) => {
          await writeTargetFile(req.cwd, testPath, '#[test] fn preserved_regression() {}\n');
          if (scope === 'audit') await writeTargetFile(req.cwd, corePath, 'pub fn run_core() -> i32 { /* E2E_INVALIDATES_CORE */ 1 }\n');
          return { json: { status: 'completed', summary: 'Wrote E2E regression', outputFiles: [testPath], suites: [] } };
        },
        'doc-writer': async (req) => {
          if (scope === 'docs') await writeTargetFile(req.cwd, docsPath, '# DOCS_BREAK\n');
          return { json: { status: 'completed', summary: 'Docs', outputFiles: scope === 'docs' ? [docsPath] : [], documents: [] } };
        },
        resolver: async (req) => {
          resolverCalls++;
          expect(await readFile(join(req.cwd, testPath), 'utf8')).toContain('preserved_regression');
          await rm(join(req.cwd, testPath));
          if (scope === 'docs') await writeTargetFile(req.cwd, docsPath, '# DOCS_FIXED\n');
          else await writeTargetFile(req.cwd, corePath, 'pub fn run_core() -> i32 { /* AUDIT_FIXED */ 2 }\n');
          return makeResolverOk('Fixed assigned issue but deleted preserved E2E');
        },
      }, async (req) => {
        if (scope !== 'docs' || req.command !== 'mock-test' || !req.cwd.includes('stage5-final-doc-writer')) return undefined;
        const docs = await readFile(join(req.cwd, docsPath), 'utf8').catch(() => '');
        if (docs.includes('DOCS_BREAK')) return { exitCode: 1, stdout: '', stderr: 'docs regression', durationMs: 1, timedOut: false };
        return undefined;
      }).resume();
      await expect(result).rejects.toThrow(/resolver deleted preserved E2E test path\(s\): tests\/e2e.rs/);
      expect(resolverCalls).toBe(1);
      const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
      const verified = ledger.getSafePoint('verified')!;
      expect(ledger.getSafePoint('final')).toBeUndefined();
      ledger.close();
      const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-stage5-${scope}-resolver-e2e-guard` });
      const tip = await repo.getTipCommit();
      expect(await repo.getCommitTree(tip)).toBe(verified.treeOid);
      const receipts = await repo.listReceiptsSince(verified.commitOid, tip);
      expect(receipts.some((item) => item.receipt.kind === 'repair' && item.receipt.resultTreeOid !== verified.treeOid
        && item.receipt.authoredDelta.deleted.includes(testPath))).toBe(false);
    }
  });

  it('verifies recovered resolver promotions before redispatch and only retries when verification still fails', async () => {
    for (const fixedFirst of [true, false]) {
      const ws = await harness.setupWorkspace({ label: `stage5-e2e-resolver-crash-${fixedFirst}`, maxFinalRetries: 1 });
      await ws.makeRuntime().run({ until: 'verified' });
      const testPath = 'tests/e2e.rs';
      const productionPath = 'crates/core/src/impl_core.rs';
      let e2eCalls = 0;
      let resolverCalls = 0;
      const e2e = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
        e2eCalls++;
        await writeTargetFile(req.cwd, testPath, '#[test] fn regression() { assert!(false); }\n');
        return { json: { status: 'needs-review', summary: 'Regression found', notes: 'Production must be fixed', outputFiles: [testPath], suites: [] } };
      };
      const resolver = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
        resolverCalls++;
        expect(req.prompt).toContain('Production must be fixed');
        expect(await readFile(join(req.cwd, testPath), 'utf8')).toContain('regression');
        const fixed = fixedFirst || resolverCalls > 1;
        await writeTargetFile(req.cwd, productionPath, `pub fn run_core() -> i32 { /* ${fixed ? 'FIXED' : 'PARTIAL'} */ 1 }\n`);
        return makeResolverOk('Applied resolver candidate', { modifiedFiles: [productionPath] });
      };
      const auditor = async () => makePassingAudit(['Cargo.toml', testPath, productionPath, 'crates/core/src/lib.rs', 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']);
      const offline = async (req: Parameters<NonNullable<Parameters<typeof ws.makeRuntime>[1]>>[0]) => {
        if (req.command !== 'mock-test') return undefined;
        const test = await readFile(join(req.cwd, testPath), 'utf8').catch(() => '');
        const production = await readFile(join(req.cwd, productionPath), 'utf8').catch(() => '');
        if (test.includes('regression') && !production.includes('FIXED')) {
          return { exitCode: 1, stdout: '', stderr: 'regression failed', durationMs: 1, timedOut: false };
        }
        return undefined;
      };
      const promote = Reflect.get(FakeGitWorkspaceRepo.prototype, 'promote') as FakeGitWorkspaceRepo['promote'];
      const fault = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'promote').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
        if (request.subject?.includes('rollback failed stage5 final')) throw new Error('simulated resolver rollback failure');
        const result = await promote.call(this, ledger, request);
        if (request.kind === 'repair' && request.taskId === 'stage5-final-e2e-tester') throw new Error('simulated resolver Git crash');
        return result;
      });
      try {
        await expect(ws.makeRuntime({ 'e2e-tester': e2e, resolver, auditor }, offline).resume())
          .rejects.toThrow(/simulated resolver Git crash.*simulated resolver rollback failure/);
      } finally {
        fault.mockRestore();
      }
      const resumed = await ws.makeRuntime({ 'e2e-tester': e2e, resolver, auditor }, offline).resume();
      expect(resumed.status).toBe('completed');
      expect(e2eCalls).toBe(1);
      expect(resolverCalls).toBe(fixedFirst ? 1 : 2);
    }
  });

  it('honors explicit E2E suite paths in source files while filtering unrelated production edits in the same file', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-e2e-mixed-suite', maxFinalRetries: 1 });
    await ws.makeRuntime().run({ until: 'verified' });
    const suitePath = 'crates/core/src/lib.rs';
    const productionPath = 'crates/core/src/impl_core.rs';
    let resolverCalls = 0;
    const result = await ws.makeRuntime({
      auditor: async () => makePassingAudit(['Cargo.toml', suitePath, productionPath, 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']),
      'e2e-tester': async (req) => {
        const base = await readFile(join(req.cwd, suitePath), 'utf8');
        await writeTargetFile(req.cwd, suitePath, `${base}\npub fn unreported_production() {}\n\n#[cfg(test)]\nmod e2e_regression {\n    #[test]\n    fn regression() { assert!(false); }\n}\n`);
        return { json: {
          status: 'needs-review', summary: 'Mixed-file regression', notes: 'Keep the explicit suite',
          outputFiles: [], suites: [{ name: 'e2e_regression', filePath: suitePath, coveredUnits: ['core'], scenarios: ['regression'] }],
        } };
      },
      resolver: async (req) => {
        resolverCalls++;
        const suite = await readFile(join(req.cwd, suitePath), 'utf8');
        expect(suite).toContain('mod e2e_regression');
        expect(suite).not.toContain('unreported_production');
        await writeTargetFile(req.cwd, productionPath, 'pub fn run_core() -> i32 { /* FIXED */ 2 }\n');
        return makeResolverOk('Fixed production');
      },
    }, async (req) => {
      if (req.command !== 'mock-test') return undefined;
      const suite = await readFile(join(req.cwd, suitePath), 'utf8').catch(() => '');
      const production = await readFile(join(req.cwd, productionPath), 'utf8').catch(() => '');
      if (suite.includes('e2e_regression') && !production.includes('FIXED')) {
        return { exitCode: 1, stdout: '', stderr: 'mixed regression failed', durationMs: 1, timedOut: false };
      }
      return undefined;
    }).resume();
    expect(result.status).toBe('completed');
    expect(resolverCalls).toBe(1);
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-stage5-e2e-mixed-suite' });
    const entries = await repo.readTreeEntries(result.stage5!.finalTree);
    const suite = await repo.readBlob(entries.get(suitePath)!.oid);
    expect(suite).toContain('mod e2e_regression');
    expect(suite).not.toContain('unreported_production');
    expect(suite).toMatch(/fn regression\(\) \{ assert!\(false\); \}\n\}\n/);
    let balance = 0;
    for (const char of suite.replace(/\/\/[^\n]*/g, '').replace(/"[^"]*"/g, '')) {
      if (char === '{') balance++;
      if (char === '}') balance--;
      expect(balance).toBeGreaterThanOrEqual(0);
    }
    expect(balance).toBe(0);
    const rustDir = await harness.makeTestDir('stage5-e2e-rust-syntax');
    await repo.materializeTreeToDir(result.stage5!.finalTree, rustDir);
    const rustc = spawnSync('rustc', ['--edition=2021', '--crate-type=lib', '--test', '--emit=metadata', '-o', join(rustDir, 'core.rmeta'), join(rustDir, suitePath)], { encoding: 'utf8' });
    if (!rustc.error || !('code' in rustc.error) || rustc.error.code !== 'ENOENT') {
      expect(rustc.error).toBeUndefined();
      expect(rustc.status, rustc.stderr).toBe(0);
    }
  });

  it('resumes a docs promotion committed before its checkpoint without replaying E2E or docs', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-descendant-docs-promotion' });
    await ws.makeRuntime().run({ until: 'verified' });
    let e2eCalls = 0;
    let docsCalls = 0;
    const docsPath = 'MIGRATION.md';
    const docs = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      docsCalls++;
      await writeTargetFile(req.cwd, docsPath, '# Migration notes\n');
      return { json: { status: 'completed', summary: 'Docs promoted', outputFiles: [docsPath], documents: [] } };
    };
    const e2e = async () => {
      e2eCalls++;
      return { json: { status: 'completed', summary: 'No E2E edits', outputFiles: [], suites: [] } };
    };
    const auditor = async () => makePassingAudit(['Cargo.toml', docsPath, 'crates/core/src/impl_core.rs', 'crates/core/src/lib.rs', 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']);
    const promote = Reflect.get(FakeGitWorkspaceRepo.prototype, 'promote') as FakeGitWorkspaceRepo['promote'];
    const fault = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'promote').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, request) {
      if (request.subject?.includes('rollback failed stage5 final')) throw new Error('simulated docs rollback failure');
      const result = await promote.call(this, ledger, request);
      if (request.kind === 'stage' && request.taskId === 'stage5-final-doc-writer') throw new Error('simulated docs Git crash');
      return result;
    });
    try {
      await expect(ws.makeRuntime({ 'e2e-tester': e2e, 'doc-writer': docs, auditor }).resume())
        .rejects.toThrow(/simulated docs Git crash.*simulated docs rollback failure/);
    } finally {
      fault.mockRestore();
    }
    const resumed = await ws.makeRuntime({ 'e2e-tester': e2e, 'doc-writer': docs, auditor }).resume();
    expect(resumed.status).toBe('completed');
    expect(e2eCalls).toBe(1);
    expect(docsCalls).toBe(1);
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'run-stage5-descendant-docs-promotion' });
    const entries = await repo.readTreeEntries(resumed.stage5!.finalTree);
    expect(await repo.readBlob(entries.get(docsPath)!.oid)).toContain('Migration notes');
  });

  it('re-audits a descendant after final audit completed but safe/final was not recorded, and rebinds non-source obligations', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-descendant-final-audit' });
    await ws.makeRuntime().run({ until: 'verified' });
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const verified = ledger.getSafePoint('verified')!;
    for (const kind of ['entry-point', 'non-code-asset', 'boundary-contract', 'build-profile'] as const) {
      ledger.upsertObligation(0, {
        id: `${kind}:final-rebind`, kind, subject: 'final-rebind', status: 'discharged',
        evidenceTreeOid: verified.treeOid, evidence: `Verified ${kind}`,
      });
    }
    ledger.close();
    const productionPath = 'crates/core/src/impl_core.rs';
    const downstreamPath = 'MIGRATION.md';
    let e2eCalls = 0;
    let downstreamAudits = 0;
    const e2e = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      e2eCalls++;
      await writeTargetFile(req.cwd, productionPath, 'pub fn run_core() -> i32 { /* E2E */ 1 }\n');
      return { json: { status: 'completed', summary: 'E2E edit', outputFiles: [productionPath], suites: [] } };
    };
    const auditor = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      if (req.cwd.includes('stage5-audit-final-')) {
        const downstream = await readFile(join(req.cwd, downstreamPath), 'utf8').catch(() => '');
        if (downstream.includes('DOWNSTREAM')) downstreamAudits++;
      }
      return makePassingAudit(['Cargo.toml', downstreamPath, productionPath, 'crates/core/src/lib.rs', 'crates/app/src/impl_app.rs', 'crates/app/src/lib.rs']);
    };
    const recordSafePoint = Reflect.get(FakeGitWorkspaceRepo.prototype, 'recordSafePoint') as FakeGitWorkspaceRepo['recordSafePoint'];
    const fault = vi.spyOn(FakeGitWorkspaceRepo.prototype, 'recordSafePoint').mockImplementation(async function (this: FakeGitWorkspaceRepo, ledger, input) {
      if (input.name === 'final') {
        const dir = await harness.makeTestDir('stage5-final-descendant');
        await this.materializeTreeToDir(input.treeOid, dir);
        await writeTargetFile(dir, downstreamPath, '# DOWNSTREAM\n');
        const tree = await this.writeTreeFromDir(dir);
        await this.promote(ledger, {
          generation: input.generation, planHash: ledger.getRunMeta()!.planHash, kind: 'repair',
          expectedParentCommit: input.commitOid, resultTreeOid: tree,
          authoredDelta: { added: [downstreamPath], modified: [], deleted: [] },
          subject: 'aamf: downstream final audit fault',
        });
        throw new Error('simulated final safe-point crash');
      }
      return recordSafePoint.call(this, ledger, input);
    });
    try {
      await expect(ws.makeRuntime({ 'e2e-tester': e2e, auditor }).resume()).rejects.toThrow('simulated final safe-point crash');
    } finally {
      fault.mockRestore();
    }
    const resumed = await ws.makeRuntime({ 'e2e-tester': e2e, auditor }).resume();
    expect(resumed.status).toBe('completed');
    expect(e2eCalls).toBe(1);
    expect(downstreamAudits).toBeGreaterThan(0);
    expect(resumed.stage5?.finalTree).not.toBe(verified.treeOid);
    expect(resumed.stage5?.report.obligations.closure.closed).toBe(true);
    const finalLedger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    for (const kind of ['entry-point', 'non-code-asset', 'boundary-contract', 'build-profile']) {
      expect(finalLedger.listObligations().find((ob) => ob.id === `${kind}:final-rebind`))
        .toMatchObject({ status: 'discharged', evidenceTreeOid: resumed.stage5!.finalTree });
    }
    expect(finalLedger.getSafePoint('final')?.treeOid).toBe(resumed.stage5!.finalTree);
    finalLedger.close();
  });

  it('resets invalidated shards on verified -> final while skipping clean shards, handles finalization cold-repair, and rolls back integration to safe/verified on finalization failure', async () => {
    // Part A: verified -> final resets invalidated app shard to Sweep 1 discovery while untouched core shard stays skipped!
    const wsFinal = await harness.setupWorkspace({ label: 'final-shard-reset', maxFinalRetries: 2 });
    const finalAppPrompts: string[] = [];
    let coreStage5AuditCount = 0;

    const finalRes = await wsFinal
      .makeRuntime({
        auditor: async (req) => {
          if (!isStage5AuditRequest(req)) return makePassingAudit();
          if (req.unitId === 'core') {
            coreStage5AuditCount += 1;
            return makePassingAudit(['crates/core/src/impl_core.rs', 'crates/core/src/lib.rs'], ['run_core']);
          }
          if (req.unitId === 'app') {
            const content = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            if (content.includes('E2E_TOUCHED')) {
              finalAppPrompts.push(req.prompt);
            }
          }
          return makePassingAudit();
        },
        'e2e-tester': async (req) => {
          // Mutate ONLY app (downstream of core) so app shard is invalidated while core shard stays clean!
          await writeTargetFile(
            req.cwd,
            'crates/app/src/impl_app.rs',
            'pub fn run_app() -> i32 { /* E2E_TOUCHED */ 1 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Added e2e test touch in app',
              outputFiles: ['crates/app/src/impl_app.rs'],
              suites: [{ name: 'e2e', filePath: 'crates/app/src/impl_app.rs', coveredUnits: ['app'], scenarios: ['basic'] }],
            },
          };
        },
      })
      .run();

    expect(finalRes.stage5?.assuranceLevel).toBe('differentially-verified');
    // Core shard ran once during `verified` and was skipped-clean during `final`
    expect(coreStage5AuditCount).toBe(1);
    // App shard was reset to Sweep 1 discovery on `final` (NO "Re-Audit Causal Scope" section!)
    expect(finalAppPrompts).toHaveLength(1);
    expect(finalAppPrompts[0]).not.toContain('Re-Audit Causal Scope');

    // Part B: Post-safe/verified finalization failure rolls back integration cleanly to safe/verified!
    const wsRollback = await harness.setupWorkspace({ label: 'finalization-rollback', maxFinalRetries: 0 });
    await expect(
      wsRollback
        .makeRuntime({
          'e2e-tester': async (req) => {
            await writeTargetFile(
              req.cwd,
              'crates/core/src/e2e_dirty.rs',
              'pub fn dirty_finalization_edit() {}\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Wrote e2e file',
                outputFiles: ['crates/core/src/e2e_dirty.rs'],
                suites: [],
              },
            };
          },
          'doc-writer': async () => {
            throw new Error('simulated doc-writer crash');
          },
        })
        .run(),
    ).rejects.toThrow();

    const ledger = new RunLedger(join(wsRollback.stateDir, 'run.db'));
    const verifiedSp = ledger.getSafePoint('verified');
    expect(verifiedSp).toBeDefined();
    expect(ledger.getSafePoint('final')).toBeUndefined();
    const gitRepo = harness.fakeWs.createGitRepo({
      targetRoot: wsRollback.targetDir,
      stateDir: wsRollback.stateDir,
      runId: 'run-finalization-rollback',
    });
    const tipTree = await gitRepo.getCommitTree(await gitRepo.getTipCommit());
    // Integration tip must be rolled back exactly to safe/verified tree!
    expect(tipTree).toBe(verifiedSp!.treeOid);
    ledger.close();
  });
});
