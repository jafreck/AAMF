export type SessionLiveness = 'running' | 'unknown' | 'stopped';
export type StageIndex = 0 | 1 | 2 | 3 | 4 | 5;
export type ExecutionStage = 'init' | 'plan' | 'skeleton' | 'units' | 'oracle' | 'verified' | 'final';
export type NonExecutingPhase = 'starting' | 'indexing' | 'recovery' | 'finishing';
export type MigrationPhase = NonExecutingPhase | 'executing';
export type LiveActivity =
  | { phase: NonExecutingPhase; stage: null }
  | { phase: 'executing'; stage: StageIndex };
export type LiveStatus = LiveActivity & {
  runId: string;
  session: string;
  started: number;
  updated: number;
  pid: number;
};
export interface LiveObservation {
  active?: boolean;
  status?: LiveStatus | null;
}
export interface LiveKey {
  liveness?: SessionLiveness;
  phase?: MigrationPhase | null;
  stage?: StageIndex | null;
}
export const stageIndexByExecution: Readonly<Record<ExecutionStage, StageIndex>> = {
  init: 0,
  plan: 1,
  skeleton: 2,
  units: 3,
  oracle: 4,
  verified: 5,
  final: 5,
};
export const maxAttempts = 64;

export function validAttemptSelection(ids: readonly number[]) {
  return ids.length <= maxAttempts && ids.every(id => Number.isSafeInteger(id) && id > 0);
}

const nonExecutingPhases: ReadonlySet<string> = new Set<NonExecutingPhase>([
  'starting', 'indexing', 'recovery', 'finishing',
]);

export function sessionLiveness(session: { outcome: string | null } | undefined, active?: boolean): SessionLiveness | undefined {
  if (!session) return undefined;
  if (session.outcome !== null) return 'stopped';
  if (active === true) return 'running';
  if (active === false) return 'stopped';
  return 'unknown';
}

export function isSessionLiveness(value: unknown): value is SessionLiveness {
  return value === 'running' || value === 'unknown' || value === 'stopped';
}

export function isStageIndex(value: unknown): value is StageIndex {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4 || value === 5;
}

export function isNonExecutingPhase(value: unknown): value is NonExecutingPhase {
  return typeof value === 'string' && nonExecutingPhases.has(value);
}

export function isMigrationPhase(value: unknown): value is MigrationPhase {
  return value === 'executing' || isNonExecutingPhase(value);
}

export function parseLiveActivity(phase: unknown, stage: unknown): LiveActivity | null {
  if (phase === 'executing') return isStageIndex(stage) ? { phase, stage } : null;
  if (isNonExecutingPhase(phase) && stage === null) return { phase, stage: null };
  return null;
}

export function parseLiveStatus(value: unknown): LiveStatus | null {
  if (!object(value) || typeof value.runId !== 'string' || typeof value.session !== 'string'
    || typeof value.started !== 'number' || !Number.isFinite(value.started)
    || typeof value.updated !== 'number' || !Number.isFinite(value.updated)
    || typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid < 1) {
    return null;
  }
  const activity = parseLiveActivity(value.phase, value.stage);
  if (!activity) return null;
  return {
    ...activity,
    runId: value.runId,
    session: value.session,
    started: value.started,
    updated: value.updated,
    pid: value.pid,
  };
}

export function matchingLiveStatus(
  expected: { runId: string; owner: string | null },
  status: LiveStatus | null | undefined,
): LiveStatus | null {
  if (!status || expected.owner === null) return null;
  return status.runId === expected.runId && status.session === expected.owner ? status : null;
}

export function resolveLiveState(
  expected: { runId: string; owner: string | null },
  latestSession: { outcome: string | null } | undefined,
  observation?: LiveObservation,
): { liveness: SessionLiveness | undefined; live: LiveStatus | null } {
  const liveness = sessionLiveness(latestSession, observation?.active);
  const live = liveness === 'running' ? matchingLiveStatus(expected, observation?.status) : null;
  return { liveness, live };
}

export function liveKey(value: { liveness?: SessionLiveness; live?: LiveActivity | null }): LiveKey {
  return {
    liveness: value.liveness,
    phase: value.live?.phase ?? null,
    stage: value.live?.stage ?? null,
  };
}

export function sameLiveState(a: LiveKey, b: LiveKey): boolean {
  return (a.liveness ?? null) === (b.liveness ?? null)
    && (a.phase ?? null) === (b.phase ?? null)
    && (a.stage ?? null) === (b.stage ?? null);
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export type StepKind = 'agent' | 'deterministic';

export interface StepInfo {
  readonly kind: StepKind;
  readonly label: string;
  readonly detail: string | null;
}

export function classifyStep(
  attempt: { readonly name: string; readonly outcome: string | null; readonly kind?: string },
  hasAgent: boolean,
): StepInfo {
  if (!hasAgent && (attempt.kind === 'init' || attempt.name === 'init')) {
    return { kind: 'deterministic', label: 'Source index', detail: null };
  }
  if (!hasAgent && (attempt.kind === 'merge' || attempt.name.startsWith('merge:'))) {
    return { kind: 'deterministic', label: 'Merge', detail: null };
  }
  if (!hasAgent && (attempt.kind === 'verify' || attempt.kind === 'reverify' || attempt.name.endsWith(':verify'))) {
    return { kind: 'deterministic', label: 'Verify', detail: null };
  }
  return { kind: 'agent', label: 'Attempt', detail: null };
}
