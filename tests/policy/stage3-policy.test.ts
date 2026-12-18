import { describe, expect, it } from 'vitest';
import {
  MAX_NON_SEMANTIC_SCHEMA_RETRIES,
  migrationPolicy,
} from '../../src/policy/index.js';
import type { ApiChangeRequest, GateFinding, GateResult } from '../../src/spec/contracts.js';

const apiReq = (targetUnit = 'core'): ApiChangeRequest => ({
  targetUnit,
  kind: 'additive',
  reason: 'need helper',
  proposedApi: 'pub fn helper()',
});

const finding = (id: string, overrides: Partial<GateFinding> = {}): GateFinding => ({
  id,
  severity: 'critical',
  category: 'parity',
  message: `finding ${id}`,
  ...overrides,
});

const gate = (gateName: string, overrides: Partial<GateResult> = {}): GateResult => ({
  gateName,
  tier: 1,
  passed: false,
  treeOid: 'tree-1',
  durationMs: 5,
  findings: [],
  evidence: { gateKind: 'build' },
  ...overrides,
});

describe('stage 3 task policy', () => {
  it('selects localized-fix only on semantic attempt 2 after a localized failure', () => {
    expect(migrationPolicy.task.selectRetryKind(1, true)).toBe('full');
    expect(migrationPolicy.task.selectRetryKind(2, true)).toBe('localized-fix');
    expect(migrationPolicy.task.selectRetryKind(2, false)).toBe('full');
    expect(migrationPolicy.task.selectRetryKind(3, true)).toBe('full');
  });

  it('classifies implementer launch failures across cancel, zero-progress non-semantic, and semantic retry', () => {
    expect(migrationPolicy.task.decideLaunchFailure({
      taskId: 't1',
      errorKind: 'cancelled',
      error: 'aborted by user',
      signalAborted: false,
      nonSemanticRetriesUsed: 0,
      hasOwnedDiffs: false,
      hasDiagnosticPack: false,
    })).toEqual({
      kind: 'reject',
      reason: 'Task "t1" cancelled: aborted by user',
      cancelled: true,
    });

    expect(migrationPolicy.task.decideLaunchFailure({
      taskId: 't1',
      errorKind: 'semantic',
      error: 'signal abort',
      signalAborted: true,
      nonSemanticRetriesUsed: 0,
      hasOwnedDiffs: false,
      hasDiagnosticPack: false,
    })).toMatchObject({ kind: 'reject', cancelled: true });

    expect(migrationPolicy.task.decideLaunchFailure({
      taskId: 't1',
      errorKind: 'schema',
      error: 'invalid json',
      signalAborted: false,
      nonSemanticRetriesUsed: 0,
      hasOwnedDiffs: false,
      hasDiagnosticPack: true,
      retryKind: 'localized-fix',
    })).toEqual({
      kind: 'retry',
      retryKind: 'localized-fix',
      grantNonSemanticRetry: true,
      keepDiagnosticPack: true,
      reason: 'Implementer invocation failed (schema): invalid json',
    });

    for (const errorKind of ['transport', 'timeout', 'cli', 'malformed-request', 'safety-refusal']) {
      for (const nonSemanticRetriesUsed of [0, MAX_NON_SEMANTIC_SCHEMA_RETRIES]) {
        expect(migrationPolicy.task.decideLaunchFailure({
          taskId: 't1', errorKind, error: 'failed', signalAborted: false, nonSemanticRetriesUsed,
          hasOwnedDiffs: false, hasDiagnosticPack: true,
        })).toMatchObject({ kind: 'reject' });
      }
    }

    expect(migrationPolicy.task.decideLaunchFailure({
      taskId: 't1',
      errorKind: 'schema',
      error: 'bad output after writes',
      signalAborted: false,
      nonSemanticRetriesUsed: 0,
      hasOwnedDiffs: true,
      hasDiagnosticPack: true,
    })).toMatchObject({
      kind: 'retry',
      grantNonSemanticRetry: false,
      keepDiagnosticPack: false,
    });
  });

  it('decides implementer API requests for self-ref rejection, budget exhaustion, and dispatch', () => {
    const req = apiReq('u1');
    expect(migrationPolicy.task.decideImplementerApiRequest({
      request: req,
      selfRefError: 'unmerged self ref',
      budgetAllowed: true,
      allowedWritePaths: ['crates/u1/src/leaf.rs'],
    })).toEqual({ kind: 'retry', retryKind: 'full', reason: 'unmerged self ref' });

    const budgetDenied = migrationPolicy.task.decideImplementerApiRequest({
      request: req,
      budgetAllowed: false,
      budgetReason: 'limit reached',
      allowedWritePaths: ['crates/u1/src/leaf.rs'],
    });
    expect(budgetDenied.kind).toBe('retry');
    if (budgetDenied.kind === 'retry') {
      expect(budgetDenied.reason).toContain('limit reached');
      expect(budgetDenied.reason).toContain('crates/u1/src/leaf.rs');
    }

    const budgetDefault = migrationPolicy.task.decideImplementerApiRequest({
      request: req,
      budgetAllowed: false,
      allowedWritePaths: ['crates/u1/src/leaf.rs'],
    });
    expect(budgetDefault.kind === 'retry' && budgetDefault.reason.includes('API change budget exhausted')).toBe(true);

    expect(migrationPolicy.task.decideImplementerApiRequest({
      request: req,
      budgetAllowed: true,
      allowedWritePaths: ['crates/u1/src/leaf.rs'],
    })).toEqual({ kind: 'evolve-api', request: req });
  });

  it('decides deterministic gate failure localization and baseline probes', () => {
    const passed = migrationPolicy.task.decideDeterministicGateFailure({
      taskId: 't1',
      ownsFullUnit: false,
      attempt: 1,
      signalAborted: false,
      hasTaskLint: true,
      hasTaskBuild: true,
      remainingFailedResults: [],
      allowedWritePaths: ['crates/u/src/leaf.rs'],
      hasPriorLeafWiringDeltas: false,
      tempLeafWiringApplied: false,
    });
    expect(passed.decision.kind).toBe('accept');

    const lintUnowned = migrationPolicy.task.decideDeterministicGateFailure({
      taskId: 't1',
      ownsFullUnit: false,
      attempt: 1,
      signalAborted: false,
      hasTaskLint: true,
      hasTaskBuild: true,
      remainingFailedResults: [
        gate('task-lint:t1', { evidence: { gateKind: 'lint' }, findings: [{ id: 'lint', severity: 'critical', category: 'lint', message: 'failed', filePath: 'crates/u/src/other.rs' }] }),
      ],
      allowedWritePaths: ['crates/u/src/leaf.rs'],
      hasPriorLeafWiringDeltas: false,
      tempLeafWiringApplied: false,
    });
    expect(lintUnowned.shouldProbeBaselineLint).toBe(true);
    expect(lintUnowned.shouldProbeBaselineBuild).toBe(false);
    expect(lintUnowned.isLocalizedFailure).toBe(true);
    expect(lintUnowned.decision).toMatchObject({ kind: 'retry', retryKind: 'localized-fix' });

    const lintOwned = migrationPolicy.task.decideDeterministicGateFailure({
      taskId: 't1',
      ownsFullUnit: false,
      attempt: 1,
      signalAborted: false,
      hasTaskLint: true,
      hasTaskBuild: true,
      remainingFailedResults: [
        gate('task-lint:t1', { evidence: { gateKind: 'lint' }, findings: [{ id: 'lint', severity: 'critical', category: 'lint', message: 'failed', filePath: 'crates/u/src/leaf.rs' }] }),
      ],
      allowedWritePaths: ['crates/u/src/leaf.rs'],
      hasPriorLeafWiringDeltas: false,
      tempLeafWiringApplied: false,
    });
    expect(lintOwned.shouldProbeBaselineLint).toBe(false);

    const buildProbe = migrationPolicy.task.decideDeterministicGateFailure({
      taskId: 't1',
      ownsFullUnit: false,
      attempt: 1,
      signalAborted: false,
      hasTaskLint: false,
      hasTaskBuild: true,
      remainingFailedResults: [
        gate('task-build:t1', { evidence: { gateKind: 'build' }, findings: [{ id: 'build', severity: 'critical', category: 'build', message: 'failed', filePath: 'crates/u/src/spine.rs' }] }),
      ],
      allowedWritePaths: ['crates/u/src/leaf.rs'],
      hasPriorLeafWiringDeltas: false,
      tempLeafWiringApplied: false,
    });
    expect(buildProbe.shouldProbeBaselineBuild).toBe(true);

    const staticFailure = migrationPolicy.task.decideDeterministicGateFailure({
      taskId: 't1',
      ownsFullUnit: true,
      attempt: 1,
      signalAborted: false,
      hasTaskLint: false,
      hasTaskBuild: true,
      remainingFailedResults: [
        gate('stub-policy', { evidence: { gateKind: 'static' } }),
      ],
      allowedWritePaths: ['crates/u'],
      hasPriorLeafWiringDeltas: false,
      tempLeafWiringApplied: false,
    });
    expect(staticFailure.isLocalizedFailure).toBe(false);
    expect(staticFailure.decision).toMatchObject({ kind: 'retry', retryKind: 'full' });
  });

  it('decides auditor API requests and task audit outcomes (accept, retry, defer contested audit)', () => {
    const req = apiReq('core');
    expect(migrationPolicy.task.decideAuditorApiRequest({})).toEqual({ kind: 'none' });
    expect(migrationPolicy.task.decideAuditorApiRequest({ request: req, selfRefError: 'bad ref' })).toEqual({
      kind: 'reject-self-ref',
      reason: 'bad ref',
    });
    expect(migrationPolicy.task.decideAuditorApiRequest({ request: req })).toEqual({
      kind: 'evolve-api',
      request: req,
    });

    expect(migrationPolicy.task.decideAuditOutcome({
      enforcedPassed: true,
      auditOk: true,
      rebasedOnAuditorRequest: false,
      blockingFindings: [],
      findingCount: 0,
      taskAuditFailures: 0,
      totalTaskAudits: 1,
      maxTaskAuditRounds: 2,
      attempt: 1,
      effectiveMaxAttempts: 3,
      hasFrozenQueue: false,
    })).toEqual({ kind: 'accept', audited: true, taskAuditPassedCleanly: true });

    const firstFail = migrationPolicy.task.decideAuditOutcome({
      enforcedPassed: false,
      auditOk: true,
      rebasedOnAuditorRequest: false,
      blockingFindings: [finding('f1')],
      findingCount: 1,
      taskAuditFailures: 0,
      totalTaskAudits: 1,
      maxTaskAuditRounds: 2,
      attempt: 1,
      effectiveMaxAttempts: 3,
      hasFrozenQueue: false,
      failureSummary: '1 finding',
    });
    expect(firstFail).toEqual({
      kind: 'retry',
      retryKind: 'localized-fix',
      reason: '1 finding',
      isLocalizedFailure: true,
      nextTaskAuditFailures: 1,
      shouldFreezeQueue: true,
    });

    const rebasedFail = migrationPolicy.task.decideAuditOutcome({
      enforcedPassed: false,
      auditOk: true,
      rebasedOnAuditorRequest: true,
      blockingFindings: [finding('f1'), finding('f2'), finding('f3')],
      findingCount: 3,
      taskAuditFailures: 2,
      totalTaskAudits: 4,
      maxTaskAuditRounds: 2,
      attempt: 3,
      effectiveMaxAttempts: 3,
      hasFrozenQueue: true,
    });
    expect(rebasedFail).toMatchObject({
      kind: 'retry',
      retryKind: 'full',
      nextTaskAuditFailures: 2,
      shouldFreezeQueue: false,
    });

    const deferredOnLastAttempt = migrationPolicy.task.decideAuditOutcome({
      enforcedPassed: false,
      auditOk: true,
      rebasedOnAuditorRequest: false,
      blockingFindings: [finding('f1')],
      findingCount: 1,
      taskAuditFailures: 1,
      totalTaskAudits: 2,
      maxTaskAuditRounds: 2,
      attempt: 3,
      effectiveMaxAttempts: 3,
      hasFrozenQueue: true,
    });
    expect(deferredOnLastAttempt).toEqual({
      kind: 'defer-audit',
      blockingFindings: [finding('f1')],
      nextTaskAuditFailures: 2,
      shouldFreezeQueue: false,
      isLocalizedFailure: true,
    });
  });
});

describe('stage 3 unit certification and Step B policy', () => {
  const nonCode = new Set(['audit-error', 'semantic-audit-empty-coverage']);

  it('decides unit audit remediation round entry, post-repair transitions, and settlement', () => {
    const req = apiReq('core');
    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 1,
      maxAuditRounds: 2,
      remainingFindings: [finding('f1')],
      pendingApiChangeRequests: [req],
      landedFindingIds: new Set(),
      nonCodeCategories: nonCode,
    })).toEqual({ kind: 'dispatch-pending-api', requests: [req] });

    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 1,
      maxAuditRounds: 2,
      remainingFindings: [],
      landedFindingIds: new Set(),
      nonCodeCategories: nonCode,
    })).toEqual({ kind: 'settle', reason: 'clean' });

    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 3,
      maxAuditRounds: 2,
      remainingFindings: [finding('f1')],
      landedFindingIds: new Set(),
      nonCodeCategories: nonCode,
    })).toEqual({ kind: 'settle', reason: 'rounds-exhausted' });

    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 1,
      maxAuditRounds: 2,
      remainingFindings: [finding('e1', { category: 'audit-error' })],
      landedFindingIds: new Set(),
      nonCodeCategories: nonCode,
    })).toEqual({ kind: 'settle', reason: 'non-code-only' });

    const f1 = finding('f1');
    const f2 = finding('f2');
    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 1,
      maxAuditRounds: 2,
      remainingFindings: [f1, f2],
      landedFindingIds: new Set(['f1']),
      nonCodeCategories: nonCode,
    })).toEqual({
      kind: 'grouped-repair',
      actionableFindings: [f1, f2],
      activeBatch: [f2],
    });

    expect(migrationPolicy.unit.decideAuditRoundEntry({
      round: 1,
      maxAuditRounds: 2,
      remainingFindings: [f1],
      landedFindingIds: new Set(['f1']),
      nonCodeCategories: nonCode,
    })).toEqual({
      kind: 'grouped-repair',
      actionableFindings: [f1],
      activeBatch: [f1],
    });

    expect(migrationPolicy.unit.decideAuditPostRepair({ triggeredApiEvoRebase: true, landedAnyChunk: false })).toEqual({ kind: 'repeat-round' });
    expect(migrationPolicy.unit.decideAuditPostRepair({ triggeredApiEvoRebase: false, landedAnyChunk: false })).toEqual({ kind: 'advance-round' });
    expect(migrationPolicy.unit.decideAuditPostRepair({ triggeredApiEvoRebase: false, landedAnyChunk: true })).toEqual({ kind: 're-audit' });

    expect(migrationPolicy.unit.decideAuditSettlement({ certStatus: 'blocked', remainingFindings: [f1] })).toEqual({ kind: 'block', remainingFindings: [f1] });
    expect(migrationPolicy.unit.decideAuditSettlement({ certStatus: 'provisional', remainingFindings: [f1] })).toEqual({ kind: 'provisional', openAuditDebt: [f1] });
    expect(migrationPolicy.unit.decideAuditSettlement({ certStatus: 'certified', remainingFindings: [] })).toEqual({ kind: 'certified', openAuditDebt: [] });
  });

  it('decides Step B leaf drain, stale-epoch retries, and post-rebase health transitions', () => {
    expect(migrationPolicy.unit.decideStepBDrain({ hasFatalError: false, signalAborted: false })).toBe('continue');
    expect(migrationPolicy.unit.decideStepBDrain({ hasFatalError: false, signalAborted: true })).toBe('stop-drain');
    expect(migrationPolicy.unit.decideStepBDrain({ hasFatalError: true, signalAborted: false })).toBe('stop-drain');
    expect(migrationPolicy.unit.decideStepBDrain({ hasFatalError: true, signalAborted: false, allowFirstAttempt: true, attempt: 1 })).toBe('continue');
    expect(migrationPolicy.unit.decideStepBDrain({ hasFatalError: true, signalAborted: false, allowFirstAttempt: true, attempt: 2 })).toBe('stop-drain');

    expect(migrationPolicy.unit.decideStepBStaleEpoch({ isStaleEpochError: false, epochAttempt: 0, maxEpochRetries: 3 })).toEqual({ kind: 'fail', reason: 'non-stale-error' });
    expect(migrationPolicy.unit.decideStepBStaleEpoch({ isStaleEpochError: true, epochAttempt: 3, maxEpochRetries: 3 })).toEqual({ kind: 'fail', reason: 'epoch-retries-exhausted' });
    expect(migrationPolicy.unit.decideStepBStaleEpoch({ isStaleEpochError: true, epochAttempt: 1, maxEpochRetries: 3 })).toEqual({ kind: 'rebase-and-verify', nextAttempt: 2 });

    expect(migrationPolicy.unit.decideStepBPostRebaseHealth({ healthPassed: true, shouldStop: true })).toEqual({ kind: 'retry-merge' });
    expect(migrationPolicy.unit.decideStepBPostRebaseHealth({ healthPassed: false, shouldStop: true })).toEqual({ kind: 'stop-drain' });
    expect(migrationPolicy.unit.decideStepBPostRebaseHealth({ healthPassed: false, shouldStop: false })).toEqual({ kind: 'readapt' });
  });
});
