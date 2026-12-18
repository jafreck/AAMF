import { describe, expect, it } from 'vitest';
import { createRiskGate, evaluateTaskRisk, type RiskEvaluationInput } from '../../src/verification/risk-gate.js';

const noEdits: RiskEvaluationInput = {
  planHash: 'plan',
  task: { id: 'a', difficulty: 'low', estimatedLines: 60 },
  auditMode: 'risk-gated',
  sampleRate: 0,
  authoredDelta: { added: [], modified: [], deleted: [] },
};

describe('task audit policy', () => {
  it('only defers small, low-risk edits and records a deferral rather than a pass', async () => {
    const authoredDelta = { ...noEdits.authoredDelta, modified: ['src/core.rs'] };
    expect(await createRiskGate().run({ ...noEdits, authoredDelta, treeOid: 'tree' })).toMatchObject({
      passed: false, deferred: true, treeOid: 'tree',
    });
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, priorFailure: true }).reasons).toEqual(['prior-failure']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, requiresTaskEvidence: true }).reasons).toEqual(['requires-task-evidence']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta: { ...authoredDelta, deleted: ['old.rs'] } }).reasons).toEqual(['file-deletion']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, task: { id: 'a', difficulty: 'high', estimatedLines: 400 } }).reasons)
      .toEqual(['task-complexity', 'large-change']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, unifiedDiff: '+#[repr(C)]\n+struct Header {}' }).reasons)
      .toEqual(['sensitive-code-change']);
  });

  it('distinguishes authored changes, explicit boundary paths, and waiver evidence', () => {
    const authoredDelta = { ...noEdits.authoredDelta, modified: ['api/core.rs', 'other/api/core.rs'] };
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, usedWaiver: true, publicBoundaryPaths: ['api'] }).reasons)
      .toEqual(['public-boundary-changed', 'operator-waiver-used']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, publicBoundaryPaths: ['core.rs'] }).reasons)
      .toEqual([]);
  });

  it('audits on demand or by deterministic sampling', async () => {
    expect(await createRiskGate().run({ ...noEdits, treeOid: 'tree' })).toMatchObject({ treeOid: 'tree', deferred: true });
    expect(evaluateTaskRisk({ ...noEdits, auditMode: 'every-task' }).requiresImmediateAudit).toBe(true);
    expect(evaluateTaskRisk({ ...noEdits, sampleRate: 1 })).toMatchObject({
      requiresImmediateAudit: true, sampledForBenchmark: true, reasons: ['benchmark-sample'],
    });
  });
});
