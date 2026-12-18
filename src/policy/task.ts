import type { ApiChangeRequest, GateFinding, GateResult } from '../spec/contracts.js';
import { effectiveRepairPaths, isPathInsidePrefix } from '../workspace/paths.js';

export const MAX_NON_SEMANTIC_SCHEMA_RETRIES = 2;

export type TaskRetryKind = 'localized-fix' | 'full';

export type TaskAttemptDecision =
  | {
      readonly kind: 'accept';
      readonly audited: boolean;
      readonly taskAuditPassedCleanly: boolean;
    }
  | {
      readonly kind: 'retry';
      readonly retryKind: TaskRetryKind;
      readonly reason: string;
      readonly grantNonSemanticRetry?: boolean;
      readonly keepDiagnosticPack?: boolean;
      readonly isLocalizedFailure?: boolean;
    }
  | {
      readonly kind: 'evolve-api';
      readonly request: ApiChangeRequest;
    }
  | {
      readonly kind: 'defer-audit';
      readonly blockingFindings: readonly GateFinding[];
      readonly nextTaskAuditFailures: number;
      readonly shouldFreezeQueue: boolean;
      readonly isLocalizedFailure: boolean;
    }
  | {
      readonly kind: 'reject';
      readonly reason: string;
      readonly cancelled?: boolean;
    };

export function selectImplementerRetryKind(
  semanticAttempt: number,
  lastFailureWasLocalized: boolean,
): TaskRetryKind {
  return semanticAttempt === 2 && lastFailureWasLocalized ? 'localized-fix' : 'full';
}

export interface ImplementerLaunchFailureInput {
  readonly taskId: string;
  readonly errorKind: string;
  readonly error: string;
  readonly signalAborted: boolean;
  readonly nonSemanticRetriesUsed: number;
  readonly maxNonSemanticRetries?: number;
  readonly hasOwnedDiffs: boolean;
  readonly hasDiagnosticPack: boolean;
  readonly retryKind?: TaskRetryKind;
}

export function decideImplementerLaunchFailure(
  input: ImplementerLaunchFailureInput,
): TaskAttemptDecision {
  if (input.errorKind === 'cancelled' || input.signalAborted) {
    return {
      kind: 'reject',
      reason: `Task "${input.taskId}" cancelled: ${input.error}`,
      cancelled: true,
    };
  }
  if (input.errorKind !== 'semantic' && input.errorKind !== 'schema') {
    return { kind: 'reject', reason: `Task "${input.taskId}" implementer failed (${input.errorKind}): ${input.error}` };
  }
  const maxRetries = input.maxNonSemanticRetries ?? MAX_NON_SEMANTIC_SCHEMA_RETRIES;
  const eligibleNonSemantic =
    input.errorKind === 'schema'
    && input.nonSemanticRetriesUsed < maxRetries
    && !input.hasOwnedDiffs;

  return {
    kind: 'retry',
    retryKind: input.retryKind ?? 'full',
    grantNonSemanticRetry: eligibleNonSemantic,
    keepDiagnosticPack: eligibleNonSemantic && input.hasDiagnosticPack,
    reason: `Implementer invocation failed (${input.errorKind}): ${input.error}`,
  };
}

export interface ImplementerApiRequestInput {
  readonly request: ApiChangeRequest;
  readonly selfRefError?: string;
  readonly budgetAllowed: boolean;
  readonly budgetReason?: string;
  readonly allowedWritePaths: readonly string[];
}

export function decideImplementerApiRequest(
  input: ImplementerApiRequestInput,
): TaskAttemptDecision {
  if (input.selfRefError) {
    return {
      kind: 'retry',
      retryKind: 'full',
      reason: input.selfRefError,
    };
  }
  if (!input.budgetAllowed) {
    const base = input.budgetReason ?? 'API change budget exhausted';
    return {
      kind: 'retry',
      retryKind: 'full',
      reason:
        `${base}. Do NOT emit another \`apiChangeRequest\` for this API; implement this task directly inside your owned paths (\`${input.allowedWritePaths.join('`, `')}\`) using the currently available APIs, and leave cross-module or leaf-to-spine wiring to Step C.`,
    };
  }
  return {
    kind: 'evolve-api',
    request: input.request,
  };
}

export interface DeterministicGateFailureInput {
  readonly taskId: string;
  readonly ownsFullUnit: boolean;
  readonly attempt: number;
  readonly signalAborted: boolean;
  readonly hasTaskLint: boolean;
  readonly hasTaskBuild: boolean;
  readonly remainingFailedResults: readonly GateResult[];
  readonly allowedWritePaths: readonly string[];
  readonly hasPriorLeafWiringDeltas: boolean;
  readonly tempLeafWiringApplied: boolean;
}

export interface DeterministicGateFailureDecision {
  readonly shouldProbeBaselineLint: boolean;
  readonly shouldProbeBaselineBuild: boolean;
  readonly isLocalizedFailure: boolean;
  readonly decision: TaskAttemptDecision;
}

function extractDiagnosticPaths(result: GateResult | undefined): string[] {
  return result?.findings.flatMap(effectiveRepairPaths) ?? [];
}

function isOwnedPath(path: string, allowedWritePaths: readonly string[]): boolean {
  return allowedWritePaths.some((owned) => isPathInsidePrefix(path, owned));
}

export function decideDeterministicGateFailure(
  input: DeterministicGateFailureInput,
): DeterministicGateFailureDecision {
  const { remainingFailedResults, allowedWritePaths, taskId } = input;
  if (remainingFailedResults.length === 0) {
    return {
      shouldProbeBaselineLint: false,
      shouldProbeBaselineBuild: false,
      isLocalizedFailure: false,
      decision: { kind: 'accept', audited: false, taskAuditPassedCleanly: false },
    };
  }

  const onlyFailedTaskLint =
    !input.ownsFullUnit
    && input.hasTaskLint
    && !input.signalAborted
    && remainingFailedResults.length === 1
    && remainingFailedResults[0]!.gateName === `task-lint:${taskId}`
    && !remainingFailedResults[0]!.evidence?.['timedOut'];
  const lintPaths = onlyFailedTaskLint ? extractDiagnosticPaths(remainingFailedResults[0]) : [];
  const shouldProbeBaselineLint =
    onlyFailedTaskLint && !lintPaths.some((path) => isOwnedPath(path, allowedWritePaths));

  const failedBuild = remainingFailedResults.find((r) => r.gateName === `task-build:${taskId}`);
  const buildPaths = extractDiagnosticPaths(failedBuild);
  const unownedBuildFailure =
    buildPaths.length > 0 && buildPaths.some((path) => !isOwnedPath(path, allowedWritePaths));
  const authoredBuildFailure = buildPaths.some((path) => isOwnedPath(path, allowedWritePaths));
  const shouldProbeBaselineBuild =
    !input.ownsFullUnit
    && input.attempt === 1
    && failedBuild !== undefined
    && input.hasTaskBuild
    && !authoredBuildFailure
    && (input.hasPriorLeafWiringDeltas || input.tempLeafWiringApplied || unownedBuildFailure);

  const isLocalizedFailure = remainingFailedResults.every(
    (r) =>
      r.evidence?.['gateKind'] === 'build'
      || r.evidence?.['gateKind'] === 'test'
      || r.evidence?.['gateKind'] === 'lint',
  );

  return {
    shouldProbeBaselineLint,
    shouldProbeBaselineBuild,
    isLocalizedFailure,
    decision: {
      kind: 'retry',
      retryKind: isLocalizedFailure ? 'localized-fix' : 'full',
      isLocalizedFailure,
      reason: `Deterministic gates failed for task "${taskId}"`,
    },
  };
}

export interface AuditorApiRequestInput {
  readonly request?: ApiChangeRequest;
  readonly selfRefError?: string;
}

export function decideAuditorApiRequest(
  input: AuditorApiRequestInput,
): { readonly kind: 'none' } | { readonly kind: 'reject-self-ref'; readonly reason: string } | { readonly kind: 'evolve-api'; readonly request: ApiChangeRequest } {
  if (!input.request) return { kind: 'none' };
  if (input.selfRefError) return { kind: 'reject-self-ref', reason: input.selfRefError };
  return { kind: 'evolve-api', request: input.request };
}

export interface TaskAuditEvaluationInput {
  readonly enforcedPassed: boolean;
  readonly auditOk: boolean;
  readonly rebasedOnAuditorRequest: boolean;
  readonly blockingFindings: readonly GateFinding[];
  readonly findingCount: number;
  readonly taskAuditFailures: number;
  readonly totalTaskAudits: number;
  readonly maxTaskAuditRounds: number;
  readonly attempt: number;
  readonly effectiveMaxAttempts: number;
  readonly hasFrozenQueue: boolean;
  readonly failureSummary?: string;
}

export interface TaskAuditRetryDecision {
  readonly kind: 'retry';
  readonly retryKind: TaskRetryKind;
  readonly reason: string;
  readonly isLocalizedFailure: boolean;
  readonly nextTaskAuditFailures: number;
  readonly shouldFreezeQueue: boolean;
}

export type TaskAuditDecision =
  | {
      readonly kind: 'accept';
      readonly audited: true;
      readonly taskAuditPassedCleanly: true;
    }
  | {
      readonly kind: 'defer-audit';
      readonly blockingFindings: readonly GateFinding[];
      readonly nextTaskAuditFailures: number;
      readonly shouldFreezeQueue: boolean;
      readonly isLocalizedFailure: boolean;
    }
  | TaskAuditRetryDecision;

export function decideTaskAuditOutcome(input: TaskAuditEvaluationInput): TaskAuditDecision {
  if (input.enforcedPassed) {
    return {
      kind: 'accept',
      audited: true,
      taskAuditPassedCleanly: true,
    };
  }

  const isLocalizedFailure = input.findingCount > 0 && input.findingCount <= 2;
  const nextTaskAuditFailures =
    input.auditOk && !input.rebasedOnAuditorRequest
      ? input.taskAuditFailures + 1
      : input.taskAuditFailures;
  const shouldFreezeQueue =
    input.auditOk && !input.hasFrozenQueue && input.blockingFindings.length > 0;

  const maxTotalTaskAudits = input.maxTaskAuditRounds + 2;
  const deferContestedAuditToUnitGate =
    input.auditOk
    && !input.rebasedOnAuditorRequest
    && input.blockingFindings.length > 0
    && (
      nextTaskAuditFailures > input.maxTaskAuditRounds
      || input.totalTaskAudits >= maxTotalTaskAudits
      || (input.attempt >= input.effectiveMaxAttempts && nextTaskAuditFailures >= 2)
    );

  if (deferContestedAuditToUnitGate) {
    return {
      kind: 'defer-audit',
      blockingFindings: input.blockingFindings,
      nextTaskAuditFailures,
      shouldFreezeQueue,
      isLocalizedFailure,
    };
  }

  return {
    kind: 'retry',
    retryKind: isLocalizedFailure ? 'localized-fix' : 'full',
    reason: input.failureSummary ?? 'Task semantic audit failed',
    isLocalizedFailure,
    nextTaskAuditFailures,
    shouldFreezeQueue,
  };
}

export const taskPolicy = {
  maxNonSemanticSchemaRetries: MAX_NON_SEMANTIC_SCHEMA_RETRIES,
  selectRetryKind: selectImplementerRetryKind,
  decideLaunchFailure: decideImplementerLaunchFailure,
  decideImplementerApiRequest,
  decideDeterministicGateFailure,
  decideAuditorApiRequest,
  decideAuditOutcome: decideTaskAuditOutcome,
};
