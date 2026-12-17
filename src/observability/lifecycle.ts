import type { TaskProgressStatus } from './progress.js';

export interface LifecycleStatusInput {
  readonly kind: 'spine' | 'integrate';
  readonly unitDone: boolean;
  readonly live: boolean;
  readonly spans: readonly { readonly status: string }[];
  readonly progressStatus?: TaskProgressStatus;
  readonly trustProgressRunning: boolean;
  readonly anyLeafStarted: boolean;
  readonly allLeavesIntegrated: boolean;
  readonly enteredUnitGate: boolean;
}

/** Resolve the same lifecycle precedence for the projector and entity inspector. */
export function resolveLifecycleStatus(input: LifecycleStatusInput): TaskProgressStatus | undefined {
  if (input.unitDone) return 'integrated';
  if (input.live) return 'running';
  const latest = input.spans.at(-1)?.status;
  if (input.kind === 'spine') {
    if (input.spans.some((s) => s.status === 'ok') || input.progressStatus === 'integrated' || input.anyLeafStarted) return 'integrated';
  } else if (input.allLeavesIntegrated) {
    if (input.spans.some((s) => s.status === 'ok') || input.progressStatus === 'integrated' || input.enteredUnitGate) return 'integrated';
  }
  if (input.progressStatus === 'running' && input.trustProgressRunning) return 'running';
  if (input.progressStatus === 'failed' || latest === 'failed') return 'failed';
  return undefined;
}

export function unitEnteredGateAfterIntegration(
  unitId: string,
  latestIntegrationAt: string | undefined,
  gates: readonly { readonly scopeKind: string; readonly scopeId: string; readonly createdAt: string }[],
  invocations: readonly { readonly unitId?: string; readonly taskId?: string; readonly role: string; readonly createdAt: string }[],
  spans: readonly { readonly unitId?: string; readonly kind: string }[],
): boolean {
  const atOrAfter = (at: string): boolean => latestIntegrationAt === undefined || at >= latestIntegrationAt;
  return gates.some((g) => g.scopeKind === 'unit' && g.scopeId === unitId && atOrAfter(g.createdAt))
    || invocations.some((i) => i.unitId === unitId && !i.taskId && (i.role === 'auditor' || i.role === 'resolver')
      && latestIntegrationAt !== undefined && atOrAfter(i.createdAt))
    || spans.some((s) => s.unitId === unitId && (
      s.kind === 'unit-gate-det' || s.kind === 'unit-gate-audit' || s.kind === 'unit-audit-shard' || s.kind === 'unit-publish'
    ));
}

export function latestIntegrationInvocationAt(
  unitId: string,
  invocations: readonly { readonly taskId?: string; readonly createdAt: string; readonly startedAt?: string; readonly completedAt?: string }[],
): string | undefined {
  let latest: string | undefined;
  for (const inv of invocations) {
    if (inv.taskId !== `integrate:${unitId}`) continue;
    const at = inv.completedAt ?? inv.createdAt ?? inv.startedAt;
    if (at && (!latest || at > latest)) latest = at;
  }
  return latest;
}
