import { createHash } from 'node:crypto';
import type { AuthoredDelta, GateResult, TaskSpec, VerificationGate } from '../spec/contracts.js';
import type { AuditMode } from '../spec/schema.js';
import { isPathInsidePrefix } from '../workspace/paths.js';

export interface RiskEvaluationInput {
  readonly planHash: string;
  readonly treeOid?: string;
  readonly task: Pick<TaskSpec, 'id'>;
  readonly auditMode: AuditMode;
  readonly sampleRate: number;
  readonly authoredDelta: AuthoredDelta;
  readonly usedWaiver?: boolean;
  readonly publicBoundaryPaths?: readonly string[];
}

export interface RiskDecision {
  readonly requiresImmediateAudit: boolean;
  readonly reasons: readonly string[];
  readonly sampledForBenchmark: boolean;
  readonly deferralReason?: string;
  readonly sampleHashValue: number;
}

export function computeDeterministicSampleValue(planHash: string, taskId: string): number {
  const digest = createHash('sha256').update(`${planHash}:${taskId}`).digest('hex');
  return Number.parseInt(digest.slice(0, 8), 16) / 0x1_0000_0000;
}

/** A changed tree has no task-level semantic evidence until it has been audited. */
export function evaluateTaskRisk(input: RiskEvaluationInput): RiskDecision {
  const reasons: string[] = [];
  const changed = [...input.authoredDelta.added, ...input.authoredDelta.modified, ...input.authoredDelta.deleted];
  if (input.auditMode === 'every-task') reasons.push('audit-mode:every-task');
  if (changed.length > 0) reasons.push('authored-tree-changed');
  if (changed.some((path) => input.publicBoundaryPaths?.some((prefix) => isPathInsidePrefix(path, prefix)))) {
    reasons.push('public-boundary-changed');
  }
  if (input.usedWaiver) reasons.push('operator-waiver-used');

  const sampleHashValue = computeDeterministicSampleValue(input.planHash, input.task.id);
  const sampledForBenchmark = reasons.length === 0 && sampleHashValue < input.sampleRate;
  if (sampledForBenchmark) reasons.push('benchmark-sample');
  return {
    requiresImmediateAudit: reasons.length > 0,
    reasons,
    sampledForBenchmark,
    sampleHashValue,
    ...(reasons.length === 0 ? { deferralReason: `No authored tree changes for task '${input.task.id}'` } : {}),
  };
}

export function createRiskGate(): VerificationGate<RiskEvaluationInput> {
  return {
    name: 'task-risk-gate',
    tier: 1,
    async run(input): Promise<GateResult> {
      const start = Date.now();
      const decision = evaluateTaskRisk(input);
      return {
        gateName: 'task-risk-gate',
        tier: 1,
        passed: true,
        treeOid: input.treeOid ?? 'unbound',
        durationMs: Date.now() - start,
        findings: [],
        deferred: !decision.requiresImmediateAudit,
        ...(decision.deferralReason ? { deferralReason: decision.deferralReason } : {}),
        evidence: { gateKind: 'static', ...decision },
      };
    },
  };
}
