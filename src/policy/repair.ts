import type { GateFinding, GateResult } from '../spec/contracts.js';

export type RepairStrategy = 'serial' | 'wave' | 'batch';
export type AuditRepairAction = 'skip' | 'confirm' | 'remediate';
export type ResolverDisposition = 'cancelled' | 'skip' | 'reject-api' | 'ignore-api' | 'defer-api' | 'dispatch-api' | 'candidate';
export const MAX_AUDIT_BURNDOWN_ROUNDS = 3;

export interface RepairStrategyInput {
  readonly deterministicGatesPassing: boolean;
  readonly forceSerial: boolean;
  readonly ownershipHandoff: boolean;
  readonly waveWidth: number;
  readonly clusterCount: number;
  readonly dominantGlobalBlocker: boolean;
}

export interface RepairStrategyDecision {
  readonly strategy: RepairStrategy;
  readonly forceSerial: boolean;
}

export function selectWorkspaceRepair(input: RepairStrategyInput): RepairStrategyDecision {
  if (!input.deterministicGatesPassing) return { strategy: 'serial', forceSerial: true };
  if (input.ownershipHandoff || input.forceSerial || input.dominantGlobalBlocker) {
    return { strategy: 'batch', forceSerial: true };
  }
  if (input.waveWidth >= 2 && input.clusterCount >= 2) return { strategy: 'wave', forceSerial: false };
  return { strategy: 'batch', forceSerial: false };
}

export function selectAuditRepair(input: {
  readonly openBlockingFindings: boolean;
  readonly needsConfirmation: boolean;
}): AuditRepairAction {
  if (!input.openBlockingFindings) return 'skip';
  return input.needsConfirmation ? 'confirm' : 'remediate';
}

export function repairFindingsForHandoff(
  findings: readonly GateFinding[],
  blocked: readonly { readonly findingId: string; readonly rawFindingId?: string; readonly subject?: string; readonly requiredPaths: readonly string[] }[],
): GateFinding[] {
  if (blocked.length === 0) return [...findings];
  return findings.map((finding) => {
    const matches = blocked.filter((item) =>
      item.findingId === finding.id || item.rawFindingId === finding.id
      || (item.subject !== undefined && finding.id === `oracle:${item.subject}`),
    );
    if (matches.length === 0) return finding;
    return { ...finding, repairPaths: [...new Set([...(finding.repairPaths ?? []), ...matches.flatMap((item) => item.requiredPaths)])].sort() };
  });
}

export function shouldPreservePartialRepair(result: {
  readonly ok: boolean;
  readonly errorKind?: string;
  readonly output?: { readonly resolvedFindingIds?: readonly string[]; readonly apiChangeRequest?: unknown };
}, mode: 'unit' | 'audit' | 'workspace' = 'unit'): boolean {
  if (result.ok || result.errorKind !== 'semantic' || !result.output) return false;
  // Full-workspace repair can land incremental edits without a claimed finding;
  // isolated audit repair retains its stricter evidence requirement.
  return mode !== 'audit' || result.output.apiChangeRequest !== undefined || (result.output.resolvedFindingIds?.length ?? 0) > 0;
}

export function hasBlockingFindings(findings: readonly GateFinding[]): boolean {
  return findings.some((finding) => finding.severity === 'critical' || finding.severity === 'major');
}

export function resolverDisposition(this: { readonly preservePartial?: typeof shouldPreservePartialRepair } | void, input: {
  readonly ok: boolean;
  readonly errorKind?: string;
  readonly cancelled?: boolean;
  readonly output?: { readonly apiChangeRequest?: unknown; readonly resolvedFindingIds?: readonly string[] };
  readonly mode: 'unit' | 'audit' | 'bounded' | 'workspace';
  readonly isolated?: boolean;
}): ResolverDisposition {
  if (input.cancelled || (!input.ok && input.errorKind === 'cancelled')) return 'cancelled';
  const preservePartial = this?.preservePartial ?? shouldPreservePartialRepair;
  const partialMode = input.mode === 'audit' ? 'audit' : input.mode === 'workspace' ? 'workspace' : 'unit';
  if (!input.ok && !preservePartial(input, partialMode)) return 'skip';
  if (input.output?.apiChangeRequest !== undefined) {
    if (input.mode === 'bounded') return 'reject-api';
    if (input.mode === 'workspace') return 'ignore-api';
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
}

export function auditBurndown(input: AuditBurndownInput) {
  const openBlockingCount = input.openFindings.filter((finding) => finding.severity === 'critical' || finding.severity === 'major').length;
  const openCriticalCount = input.openFindings.filter((finding) => finding.severity === 'critical').length;
  const threshold = input.maxZeroBurndownRounds ?? MAX_AUDIT_BURNDOWN_ROUNDS;
  const burnedDown = input.previousOpenBlockingCount === undefined
    || openBlockingCount < input.previousOpenBlockingCount
    || (openBlockingCount === input.previousOpenBlockingCount && input.previousOpenCriticalCount !== undefined && openCriticalCount < input.previousOpenCriticalCount);
  const consecutiveZeroBurndownRounds = burnedDown ? 0 : input.consecutiveZeroBurndownRounds + 1;
  return { openBlockingCount, openCriticalCount, burnedDown, consecutiveZeroBurndownRounds, stalled: openBlockingCount > 0 && consecutiveZeroBurndownRounds >= threshold };
}

export function failedOracleGates(results: readonly GateResult[], isOracle: (gate: GateResult) => boolean): GateResult[] {
  return results.filter((gate) => !gate.passed && isOracle(gate));
}

export const repairPolicy = {
  selectWorkspace: selectWorkspaceRepair,
  selectAudit: selectAuditRepair,
  mergeHandoff: repairFindingsForHandoff,
  preservePartial: shouldPreservePartialRepair,
  hasBlocking: hasBlockingFindings,
  failedOracleGates,
  disposition: resolverDisposition,
  auditBurndown,
};
