import { createHash } from 'node:crypto';
import type { AuthoredDelta, GateResult, TaskSpec, VerificationGate } from '../spec/contracts.js';
import type { AuditMode } from '../spec/schema.js';
import { isPathInsidePrefix } from '../workspace/paths.js';

export interface RiskEvaluationInput {
  readonly planHash: string;
  readonly treeOid?: string;
  readonly task: Pick<TaskSpec, 'id'> & Partial<Pick<TaskSpec, 'difficulty' | 'estimatedLines'>>;
  readonly auditMode: AuditMode;
  readonly sampleRate: number;
  readonly authoredDelta: AuthoredDelta;
  readonly unifiedDiff?: string;
  readonly usedWaiver?: boolean;
  readonly priorFailure?: boolean;
  readonly requiresTaskEvidence?: boolean;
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

export function evaluateTaskRisk(input: RiskEvaluationInput): RiskDecision {
  const reasons: string[] = [];
  const changed = [...input.authoredDelta.added, ...input.authoredDelta.modified, ...input.authoredDelta.deleted];
  const editedLines = input.unifiedDiff?.split('\n').filter(line => /^[+-](?![+-])/.test(line)) ?? [];
  if (input.auditMode === 'every-task') reasons.push('audit-mode:every-task');
  if (changed.length > 0 && input.task.difficulty !== 'low') reasons.push('task-complexity');
  if (changed.length > 3 || editedLines.length > 200 || (changed.length > 0 && (input.task.estimatedLines ?? Infinity) > 200)) {
    reasons.push('large-change');
  }
  if (editedLines.some(line => /\b(?:unsafe|extern|mutex|atomic|volatile)\b|#\s*\[\s*repr\s*\(/i.test(line))) {
    reasons.push('sensitive-code-change');
  }
  if (input.authoredDelta.deleted.length > 0) reasons.push('file-deletion');
  if (input.priorFailure) reasons.push('prior-failure');
  if (input.requiresTaskEvidence) reasons.push('requires-task-evidence');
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
    ...(reasons.length === 0 ? { deferralReason: changed.length > 0
      ? 'Low-risk task; semantic coverage required during unit certification'
      : 'No authored tree changes' } : {}),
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
        passed: decision.requiresImmediateAudit,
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
