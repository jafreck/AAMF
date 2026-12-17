import type { ApiChangeRequest, CompilationUnitSpec, GateFinding, TaskSpec } from '../spec/contracts.js';
import { isPathInsidePrefix, normalizeRepoRelativePath, normalizeUnitTargetPath } from '../workspace/paths.js';

export type UnitMode = 'stateful-unit-branch' | 'wide-unit';
export type UnitTransition = 'spine' | 'leaves' | 'integrate' | 'certify';
export type UnitPhase = UnitTransition | 'publish';
export type UnitResumeAction = 'rebase-and-health' | 'health' | 'skip';

export type UnitAuditRoundEntryDecision =
  | { readonly kind: 'dispatch-pending-api'; readonly requests: readonly ApiChangeRequest[] }
  | { readonly kind: 'grouped-repair'; readonly actionableFindings: readonly GateFinding[]; readonly activeBatch: readonly GateFinding[] }
  | { readonly kind: 'settle'; readonly reason: 'clean' | 'non-code-only' | 'rounds-exhausted' };

export type UnitAuditPostRepairDecision =
  | { readonly kind: 'repeat-round' }
  | { readonly kind: 'advance-round' }
  | { readonly kind: 're-audit' };

export type UnitAuditSettlementDecision =
  | { readonly kind: 'certified'; readonly openAuditDebt: readonly GateFinding[] }
  | { readonly kind: 'provisional'; readonly openAuditDebt: readonly GateFinding[] }
  | { readonly kind: 'block'; readonly remainingFindings: readonly GateFinding[] };

export type StepBLeafDrainDecision = 'continue' | 'stop-drain';

export type StepBStaleEpochDecision =
  | { readonly kind: 'rebase-and-verify'; readonly nextAttempt: number }
  | { readonly kind: 'fail'; readonly reason: 'non-stale-error' | 'epoch-retries-exhausted' };

export type StepBPostRebaseHealthDecision =
  | { readonly kind: 'retry-merge' }
  | { readonly kind: 'stop-drain' }
  | { readonly kind: 'readapt' };

export function resolveUnitMode(scheduled: UnitMode, loaded?: UnitMode): UnitMode {
  return loaded ?? scheduled;
}

export function unitResumeAction(input: {
  readonly liveTip: string;
  readonly forkCommit: string;
  readonly completedTaskCount: number;
  readonly spineDone: boolean;
  readonly integrateDone: boolean;
}): UnitResumeAction {
  if (input.liveTip !== input.forkCommit) return 'rebase-and-health';
  if ((input.completedTaskCount > 0 || input.spineDone) && !input.integrateDone) return 'health';
  return 'skip';
}

export function unitTransitions(input: {
  readonly mode: UnitMode;
  readonly tasks: readonly TaskSpec[];
  readonly completedTasks: ReadonlySet<string>;
  readonly spineDone: boolean;
  readonly integrateDone: boolean;
}): readonly UnitTransition[] {
  if (input.mode === 'stateful-unit-branch') return input.tasks.some((task) => !input.completedTasks.has(task.id))
    ? ['leaves', 'certify'] : ['certify'];
  const transitions: UnitTransition[] = [];
  if (!input.spineDone) transitions.push('spine');
  if (input.tasks.some((task) => !input.completedTasks.has(task.id))) transitions.push('leaves');
  if (!input.integrateDone) transitions.push('integrate');
  transitions.push('certify');
  return transitions;
}

export function canSkipWideIntegration(input: {
  readonly zeroSpine: boolean;
  readonly raceNotes: readonly string[];
  readonly hasModuleSync: boolean;
  readonly languageId: string;
}): boolean {
  return input.zeroSpine && input.raceNotes.length === 0 && input.hasModuleSync
    && input.languageId !== 'typescript' && input.languageId !== 'javascript';
}

export function unitRepairPaths(unit: Pick<CompilationUnitSpec, 'targetPath'>, paths: readonly string[]): readonly string[] {
  const prefix = normalizeUnitTargetPath(unit.targetPath);
  const scoped = paths.map(normalizeRepoRelativePath);
  if (prefix && scoped.length > 0 && scoped.every((path): path is string => path !== undefined && isPathInsidePrefix(path, prefix))) {
    return [...new Set(scoped)];
  }
  return [unit.targetPath];
}

export function decideUnitAuditRoundEntry(input: {
  readonly round: number;
  readonly maxAuditRounds: number;
  readonly remainingFindings: readonly GateFinding[];
  readonly pendingApiChangeRequests?: readonly ApiChangeRequest[];
  readonly landedFindingIds: ReadonlySet<string>;
  readonly nonCodeCategories: ReadonlySet<string>;
}): UnitAuditRoundEntryDecision {
  if (input.pendingApiChangeRequests && input.pendingApiChangeRequests.length > 0) {
    return { kind: 'dispatch-pending-api', requests: input.pendingApiChangeRequests };
  }
  if (input.remainingFindings.length === 0) {
    return { kind: 'settle', reason: 'clean' };
  }
  if (input.round > input.maxAuditRounds) {
    return { kind: 'settle', reason: 'rounds-exhausted' };
  }
  const actionableFindings = input.remainingFindings.filter(
    (finding) => !input.nonCodeCategories.has(finding.category),
  );
  if (actionableFindings.length === 0) {
    return { kind: 'settle', reason: 'non-code-only' };
  }
  const pendingFindings = actionableFindings.filter((finding) => !input.landedFindingIds.has(finding.id));
  const activeBatch = pendingFindings.length > 0 ? pendingFindings : actionableFindings;
  return { kind: 'grouped-repair', actionableFindings, activeBatch };
}

export function decideUnitAuditPostRepair(input: {
  readonly triggeredApiEvoRebase: boolean;
  readonly landedAnyChunk: boolean;
}): UnitAuditPostRepairDecision {
  if (input.triggeredApiEvoRebase) return { kind: 'repeat-round' };
  if (!input.landedAnyChunk) return { kind: 'advance-round' };
  return { kind: 're-audit' };
}

export function decideUnitAuditSettlement(input: {
  readonly certStatus: 'certified' | 'provisional' | 'blocked';
  readonly remainingFindings: readonly GateFinding[];
}): UnitAuditSettlementDecision {
  if (input.certStatus === 'blocked') {
    return { kind: 'block', remainingFindings: input.remainingFindings };
  }
  if (input.certStatus === 'provisional') {
    return { kind: 'provisional', openAuditDebt: input.remainingFindings };
  }
  return { kind: 'certified', openAuditDebt: [] };
}

export function decideStepBLeafDrain(input: {
  readonly hasFatalError: boolean;
  readonly signalAborted: boolean;
  readonly allowFirstAttempt?: boolean;
  readonly attempt?: number;
}): StepBLeafDrainDecision {
  if (input.signalAborted) return 'stop-drain';
  if (!input.hasFatalError) return 'continue';
  if (input.allowFirstAttempt && (input.attempt ?? 1) <= 1) return 'continue';
  return 'stop-drain';
}

export function decideStepBStaleEpoch(input: {
  readonly isStaleEpochError: boolean;
  readonly epochAttempt: number;
  readonly maxEpochRetries: number;
}): StepBStaleEpochDecision {
  if (!input.isStaleEpochError) return { kind: 'fail', reason: 'non-stale-error' };
  if (input.epochAttempt >= input.maxEpochRetries) return { kind: 'fail', reason: 'epoch-retries-exhausted' };
  return { kind: 'rebase-and-verify', nextAttempt: input.epochAttempt + 1 };
}

export function decideStepBPostRebaseHealth(input: {
  readonly healthPassed: boolean;
  readonly shouldStop: boolean;
}): StepBPostRebaseHealthDecision {
  if (input.healthPassed) return { kind: 'retry-merge' };
  if (input.shouldStop) return { kind: 'stop-drain' };
  return { kind: 'readapt' };
}

export const unitPolicy = {
  resolveMode: resolveUnitMode,
  resume: unitResumeAction,
  transitions: unitTransitions,
  skipWideIntegration: canSkipWideIntegration,
  repairPaths: unitRepairPaths,
  decideAuditRoundEntry: decideUnitAuditRoundEntry,
  decideAuditPostRepair: decideUnitAuditPostRepair,
  decideAuditSettlement: decideUnitAuditSettlement,
  decideStepBDrain: decideStepBLeafDrain,
  decideStepBStaleEpoch,
  decideStepBPostRebaseHealth,
};
