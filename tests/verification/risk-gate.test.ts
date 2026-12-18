import { describe, expect, it } from 'vitest';
import { createRiskGate, evaluateTaskRisk, type RiskEvaluationInput } from '../../src/verification/risk-gate.js';

const noEdits: RiskEvaluationInput = {
  planHash: 'plan',
  task: { id: 'a' },
  auditMode: 'risk-gated',
  sampleRate: 0,
  authoredDelta: { added: [], modified: [], deleted: [] },
};

describe('task audit policy', () => {
  it.each(['added', 'modified', 'deleted'] as const)('audits a %s path without inferring risk from its name', (kind) => {
    const authoredDelta = { ...noEdits.authoredDelta, [kind]: ['tests/README.md'] };
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta })).toMatchObject({
      requiresImmediateAudit: true, reasons: ['authored-tree-changed'],
    });
  });

  it('distinguishes authored changes, explicit boundary paths, and waiver evidence', () => {
    const authoredDelta = { ...noEdits.authoredDelta, modified: ['api/core.rs', 'other/api/core.rs'] };
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, usedWaiver: true, publicBoundaryPaths: ['api'] }).reasons)
      .toEqual(['authored-tree-changed', 'public-boundary-changed', 'operator-waiver-used']);
    expect(evaluateTaskRisk({ ...noEdits, authoredDelta, publicBoundaryPaths: ['core.rs'] }).reasons)
      .toEqual(['authored-tree-changed']);
  });

  it('defers only unchanged tasks in risk-gated mode without a waiver or sample', async () => {
    expect(await createRiskGate().run({ ...noEdits, treeOid: 'tree' })).toMatchObject({ treeOid: 'tree', deferred: true });
    expect(evaluateTaskRisk({ ...noEdits, auditMode: 'every-task' }).requiresImmediateAudit).toBe(true);
    expect(evaluateTaskRisk({ ...noEdits, sampleRate: 1 })).toMatchObject({
      requiresImmediateAudit: true, sampledForBenchmark: true, reasons: ['benchmark-sample'],
    });
  });
});
