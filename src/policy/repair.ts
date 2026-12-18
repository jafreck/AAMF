import type { GateFinding } from '../spec/contracts.js';

export type AuditRepairAction = 'skip' | 'confirm' | 'remediate';
export type ResolverDisposition = 'cancelled' | 'skip' | 'reject-api' | 'defer-api' | 'dispatch-api' | 'candidate';
export const MAX_AUDIT_BURNDOWN_ROUNDS = 3;

export const convergenceRepair = {
  maxZeroEditRounds: 2,
  maxSameFailureWithEdits: 4,
  coldAttempts: 2,
  progress(previousZeroEdits: number, promoted: boolean) {
    const consecutiveZeroEditRounds = promoted ? 0 : previousZeroEdits + 1;
    return { consecutiveZeroEditRounds, stalled: consecutiveZeroEditRounds >= this.maxZeroEditRounds };
  },
};

export function selectAuditRepair(input: {
  readonly openBlockingFindings: boolean;
  readonly needsConfirmation: boolean;
}): AuditRepairAction {
  if (!input.openBlockingFindings) return 'skip';
  return input.needsConfirmation ? 'confirm' : 'remediate';
}

function shouldPreservePartialRepair(result: {
  readonly ok: boolean;
  readonly errorKind?: string;
  readonly output?: { readonly resolvedFindingIds?: readonly string[]; readonly apiChangeRequest?: unknown };
}, mode: 'unit' | 'audit' = 'unit'): boolean {
  if (result.ok || result.errorKind !== 'semantic' || !result.output) return false;
  return mode === 'unit' || result.output.apiChangeRequest !== undefined || (result.output.resolvedFindingIds?.length ?? 0) > 0;
}

export function isBlockingFinding(finding: Pick<GateFinding, 'severity'>): boolean {
  return finding.severity === 'critical' || finding.severity === 'major';
}

export function hasBlockingFindings(findings: readonly GateFinding[]): boolean {
  return findings.some(isBlockingFinding);
}

export function resolverDisposition(input: {
  readonly ok: boolean;
  readonly errorKind?: string;
  readonly cancelled?: boolean;
  readonly output?: { readonly apiChangeRequest?: unknown; readonly resolvedFindingIds?: readonly string[] };
  readonly mode: 'unit' | 'audit' | 'bounded' | 'workspace';
  readonly isolated?: boolean;
}): ResolverDisposition {
  if (input.cancelled || (!input.ok && input.errorKind === 'cancelled')) return 'cancelled';
  if (!input.ok && !shouldPreservePartialRepair(input, input.mode === 'audit' ? 'audit' : 'unit')) return 'skip';
  if (input.output?.apiChangeRequest !== undefined) {
    if (input.mode === 'workspace') return 'candidate';
    if (input.mode === 'bounded') return 'reject-api';
    return input.isolated ? 'defer-api' : 'dispatch-api';
  }
  return 'candidate';
}

export interface AuditBurndownInput {
  readonly openFindings: readonly GateFinding[];
  readonly previousOpenBlockingCount?: number;
  readonly previousOpenCriticalCount?: number;
  readonly consecutiveZeroBurndownRounds: number;
  readonly maxZeroBurndownRounds?: number;
  readonly noEdits?: boolean;
}

export function auditBurndown(input: AuditBurndownInput) {
  const openBlockingCount = input.openFindings.filter(isBlockingFinding).length;
  const openCriticalCount = input.openFindings.filter((finding) => finding.severity === 'critical').length;
  const threshold = input.maxZeroBurndownRounds ?? MAX_AUDIT_BURNDOWN_ROUNDS;
  const burnedDown = !input.noEdits && (input.previousOpenBlockingCount === undefined
    || openBlockingCount < input.previousOpenBlockingCount
    || (openBlockingCount === input.previousOpenBlockingCount && input.previousOpenCriticalCount !== undefined && openCriticalCount < input.previousOpenCriticalCount));
  const consecutiveZeroBurndownRounds = burnedDown ? 0 : input.consecutiveZeroBurndownRounds + 1;
  return { openBlockingCount, openCriticalCount, burnedDown, consecutiveZeroBurndownRounds, stalled: openBlockingCount > 0 && consecutiveZeroBurndownRounds >= threshold };
}

export const repairPolicy = {
  selectAudit: selectAuditRepair,
  hasBlocking: hasBlockingFindings,
  disposition: resolverDisposition,
  auditBurndown,
  convergence: convergenceRepair,
};
