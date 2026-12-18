/**
 * Public types, errors, and cost-summary helpers for the SQLite operational ledger.
 *
 * @module workspace/ledger/types
 */

import type {
  GateFinding,
  InvocationRecord,
  PromotionKind,
  PromotionReceipt,
  UnitCertificate,
} from '../../spec/contracts.js';
import type { RunId, TaskId, TreeOid, UnitId } from '../../spec/ids.js';
import type { FinalizationRevision } from '../ledger-schemas.js';

export class StaleGenerationError extends Error {
  readonly expectedGeneration: number;
  readonly actualGeneration: number;

  constructor(expectedGeneration: number, actualGeneration: number, context?: string) {
    const suffix = context ? ` (${context})` : '';
    super(`Stale generation${suffix}: expected ${expectedGeneration}, current is ${actualGeneration}`);
    this.name = 'StaleGenerationError';
    this.expectedGeneration = expectedGeneration;
    this.actualGeneration = actualGeneration;
  }
}

export interface RunMetaRow {
  readonly runId: RunId;
  readonly generation: number;
  readonly planHash: string;
  readonly status: string;
  readonly statusReason?: string;
  readonly activeCommit: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IntentRow {
  readonly opId: string;
  readonly generation: number;
  readonly kind: PromotionKind;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly expectedParent: string;
  readonly candidateTree?: string;
  readonly resultTree: string;
  readonly receipt: PromotionReceipt;
  readonly commitOid: string;
  readonly createdAt: string;
  readonly committedAt: string;
}

export interface UnitRow {
  readonly unitId: UnitId;
  readonly generation: number;
  readonly packageName?: string;
  readonly targetPath: string;
  readonly status: string;
  readonly unitVersion: number;
  readonly unitCommit?: string;
  readonly certCommit?: string;
  readonly certTree?: string;
  readonly cert?: UnitCertificate;
  readonly execution?: UnitExecutionRecord;
}

/** Stage 3 execution mode selected by the scheduler for the unit's current execution. */
export interface UnitExecutionRecord {
  readonly mode: 'stateful-unit-branch' | 'wide-unit';
  readonly maxParallelWidth: number;
  readonly zeroSpine: boolean;
}

export type SessionExitStatus = 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export type SessionCommand = 'run' | 'resume' | 'retry' | 'adopt';
export type SpanStatus = 'running' | 'ok' | 'failed' | 'cancelled' | 'interrupted';

export interface MergeMetricsSnapshot {
  readonly mergeQueueWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
}

export interface RunSessionRow {
  readonly sessionId: string;
  readonly generation: number;
  readonly pid: number;
  readonly hostname: string;
  readonly command: SessionCommand;
  readonly fromSafePoint?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly pauseBeforeMs?: number;
  readonly interruptedAt?: string;
  readonly previousSessionId?: string;
  readonly configuration?: RecordedRunConfiguration;
  readonly exitStatus: SessionExitStatus;
  readonly exitReason?: string;
  readonly mergeWaitMs: number;
  readonly rebaseRetries: number;
  readonly discardedCandidates: number;
}

export interface ActivitySpanRow {
  readonly spanId: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly planId?: string;
  readonly parentSpanId?: string;
  readonly previousSpanId?: string;
  readonly roundSpanId?: string;
  readonly stage: number;
  readonly kind: string;
  readonly label?: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly status: SpanStatus;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly interruptedAt?: string;
  readonly durationMs?: number;
  readonly meta?: Record<string, unknown>;
}

export interface StartSessionInput {
  readonly sessionId: string;
  readonly generation: number;
  readonly pid: number;
  readonly hostname: string;
  readonly command: SessionCommand;
  readonly fromSafePoint?: string;
  readonly startedAt?: string;
  readonly configuration?: RecordedRunConfiguration;
}

export interface RecordedRunConfiguration {
  readonly projectName: string;
  readonly maxWorkers: number;
  readonly maxConvergenceRounds: number;
  readonly wideUnit: { readonly minParallelWidth: number; readonly minEstimatedLines: number };
  readonly agentRuntime?: string;
  readonly until?: string;
  readonly verificationProfileId?: string;
}

export interface EndSessionInput {
  readonly status: Exclude<SessionExitStatus, 'running' | 'interrupted'>;
  readonly reason?: string;
  readonly endedAt?: string;
  readonly mergeMetrics?: MergeMetricsSnapshot;
  readonly runStatus?: 'completed' | 'failed' | 'cancelled' | 'stopped';
}

export interface StartSpanInput {
  readonly spanId?: string;
  readonly sessionId?: string;
  readonly generation: number;
  readonly parentSpanId?: string;
  readonly previousSpanId?: string;
  readonly stage: number;
  readonly kind: string;
  readonly label?: string;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly startedAt?: string;
  readonly meta?: Record<string, unknown>;
  readonly taskAttemptBaseTree?: string;
}

export interface EndSpanInput {
  readonly status: Exclude<SpanStatus, 'running'>;
  readonly endedAt?: string;
  readonly meta?: Record<string, unknown>;
}

export interface ListSpansFilter {
  readonly spanId?: string;
  readonly kind?: string;
  readonly generation?: number;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly status?: SpanStatus;
  readonly sessionId?: string;
  readonly page?: LedgerPage;
  readonly ascending?: boolean;
}

export interface LedgerPage {
  readonly limit: number;
  readonly offset: number;
}

export interface ListInvocationsFilter {
  readonly id?: string;
  readonly generation?: number;
  readonly stage?: number;
  readonly unitId?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly page?: LedgerPage;
  readonly chronological?: boolean;
  readonly lifecycle?: { readonly kind: string; readonly unitId: string };
}

export interface ListSafePointsFilter {
  readonly generation?: number;
  readonly maxGeneration?: number;
}

export interface TaskRow {
  readonly taskId: string;
  readonly unitId: string;
  readonly generation: number;
  readonly ownedPaths: string[];
  readonly dependsOn: string[];
  readonly status: string;
  readonly integratedCommit?: string;
  readonly authoredTree?: string;
  readonly lastAttemptId?: string;
  readonly wipCompleted?: boolean;
}

export interface AttemptRow {
  readonly attemptId: string;
  readonly taskId: TaskId;
  readonly generation: number;
  readonly planId?: string;
  /** Base Git tree OID from which the attempt delta was authored (persisted in schema v2 column `attempts.base_commit`). */
  readonly baseTreeOid: TreeOid;
  readonly authoredTree?: TreeOid;
  readonly status: string;
  readonly diagnostic?: Record<string, unknown>;
  readonly diagnosticPath?: string;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly unitId?: string;
  readonly endedAt?: string;
  readonly interruptedAt?: string;
}

export interface ListGateResultsFilter {
  readonly verificationId?: string;
  readonly scopeKind?: string;
  readonly scopeId?: string;
  readonly generation?: number;
  readonly treeOid?: string;
  readonly stage?: number;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly unitId?: string;
  readonly page?: LedgerPage;
  readonly passed?: boolean;
}

export interface ListAttemptsFilter {
  readonly taskId?: string;
  readonly unitId?: string;
  readonly generation?: number;
  readonly sessionId?: string;
  readonly page?: LedgerPage;
}

export interface GateResultRow {
  readonly id: string;
  readonly stage?: number;
  readonly spanId?: string;
  readonly verificationId?: string;
  readonly verificationTreeOid?: string;
  readonly roundSpanId?: string;
  readonly sourceGateId?: string;
  readonly decisionKind?: 'deferral' | 'assurance';
  readonly generation: number;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findings: GateFinding[];
  readonly evidence?: Record<string, unknown>;
  readonly deferred: boolean;
  readonly deferralReason?: string;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly createdAt: string;
}

export interface GateResultSummaryRow {
  readonly id: string;
  readonly stage?: number;
  readonly spanId?: string;
  readonly verificationId?: string;
  readonly roundSpanId?: string;
  readonly sourceGateId?: string;
  readonly decisionKind?: 'deferral' | 'assurance';
  readonly generation: number;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findingCount: number;
  readonly firstFindingMessage?: string;
  readonly deferred: boolean;
  readonly deferralReason?: string;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly createdAt: string;
}

export interface VerificationExecution {
  readonly id: string;
  readonly generation: number;
  readonly sessionId?: string;
  readonly spanId?: string;
  readonly roundSpanId?: string;
  readonly stage?: number;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly treeOid: string;
  readonly verificationTreeOid: string;
  readonly profileId?: string;
  readonly cold: boolean;
  readonly status: 'started' | 'passed' | 'failed' | 'interrupted';
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly interruptedAt?: string;
}

export type InvocationLedgerRow = Readonly<Omit<InvocationRecord, 'status' | 'durationMs'> & {
  status: InvocationRecord['status'] | 'pending' | 'interrupted';
  durationMs?: number;
  pending?: true;
  sessionId?: string;
  registeredAt: string;
  dispatchedAt?: string;
  startedAt?: string;
  interruptedAt?: string;
  transcriptPath?: string;
  spanId?: string;
  attemptId?: string;
}>;

export type InvocationMetering = Pick<
  InvocationLedgerRow,
  'requestedModel' | 'cacheWriteTokens' | 'usageStatus' | 'usageByModel' | 'pending' | 'dispatch' | 'measurement'
>;

export interface FlowSnapshotRow {
  readonly flowId: string;
  readonly generation: number;
  readonly snapshot: unknown;
  readonly updatedAt: string;
}

export interface FlowStatusSummary {
  readonly status?: string;
  readonly error?: string;
  readonly updatedAt: string;
}

export interface CostBreakdown {
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
  readonly invocations: number;
}

export type UsageCoverage = Record<NonNullable<InvocationRecord['usageStatus']> | 'unknown', number> & { pending?: number };

export function emptyUsageCoverage(): UsageCoverage {
  return { complete: 0, partial: 0, unavailable: 0, unknown: 0 };
}

export interface CostSummary extends CostBreakdown {
  readonly costBasis: 'estimated';
  readonly usageCoverage: UsageCoverage;
  readonly providerCache: {
    readonly readReceipts: number;
    readonly inputTokens: number;
    readonly readTokens: number;
    readonly readFraction: number | null;
    readonly readWriteReceipts: number;
    readonly freshInputTokens: number;
    readonly cacheWriteCostUsd: number;
  };
  /** Model invocation counts indicate participation; a mixed invocation appears under each contributing model. */
  readonly byModel: Record<string, CostBreakdown>;
  readonly byRole: Record<string, CostBreakdown>;
  readonly byStage: Record<number, CostBreakdown>;
}

export function summarizeInvocationCosts(invocations: readonly InvocationLedgerRow[]): CostSummary {
  const empty = () => ({
    costUsd: 0,
    inputTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    durationMs: 0,
    invocations: 0,
  });
  const total = empty();
  const cache = { readReceipts: 0, inputTokens: 0, readTokens: 0, readWriteReceipts: 0, freshInputTokens: 0, cacheWriteCostUsd: 0 };
  const usageCoverage = emptyUsageCoverage();
  const byModel: Record<string, ReturnType<typeof empty>> = Object.create(null) as Record<string, ReturnType<typeof empty>>;
  const byRole: Record<string, ReturnType<typeof empty>> = {};
  const byStage: Record<number, ReturnType<typeof empty>> = {};

  const add = (
    bucket: ReturnType<typeof empty>,
    inv: Pick<
      InvocationLedgerRow,
      'costUsd' | 'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens' | 'durationMs'
    >,
  ): void => {
    bucket.costUsd += inv.costUsd;
    bucket.inputTokens += inv.inputTokens;
    bucket.cachedTokens += inv.cachedTokens;
    bucket.cacheWriteTokens += inv.cacheWriteTokens ?? 0;
    bucket.outputTokens += inv.outputTokens;
    bucket.durationMs += inv.durationMs ?? 0;
    bucket.invocations += 1;
  };

  for (const inv of invocations) {
    add(total, inv);
    if (inv.dispatch && inv.dispatch.backend !== 'replay' && inv.usageStatus === 'complete'
      && inv.measurement?.counters.input && inv.measurement.counters.read && !inv.pending) {
      cache.readReceipts++;
      cache.inputTokens += inv.inputTokens;
      cache.readTokens += inv.cachedTokens;
      if (inv.measurement.counters.write) {
        cache.readWriteReceipts++;
        cache.freshInputTokens += inv.inputTokens - inv.cachedTokens - (inv.cacheWriteTokens ?? 0);
        cache.cacheWriteCostUsd += inv.measurement.cacheWriteCostUsd ?? 0;
      }
    }
    if (inv.pending) usageCoverage.pending = (usageCoverage.pending ?? 0) + 1;
    else usageCoverage[inv.usageStatus ?? 'unknown']++;
    const models = Object.entries(inv.usageByModel ?? {});
    if (models.length === 0) {
      add(byModel[inv.model] ??= empty(), inv);
    } else {
      for (const [model, usage] of models) {
        add(byModel[model] ??= empty(), {
          inputTokens: usage.input,
          cachedTokens: usage.cachedInput ?? 0,
          cacheWriteTokens: usage.cacheWriteInput,
          outputTokens: usage.output,
          costUsd: usage.costUsd,
          // Wall time cannot be attributed to individual models in a mixed-model invocation.
          durationMs: models.length === 1 ? inv.durationMs : 0,
        });
      }
    }
    add(byRole[inv.role] ??= empty(), inv);
    add(byStage[inv.stage] ??= empty(), inv);
  }

  const providerCache = { ...cache, readFraction: cache.inputTokens ? cache.readTokens / cache.inputTokens : null };
  return { ...total, costBasis: 'estimated', usageCoverage, providerCache, byModel, byRole, byStage };
}

export interface FailureSummary {
  readonly failedTasks: TaskRow[];
  readonly failedAttempts: AttemptRow[];
  readonly failedGates: GateResultRow[];
  readonly failedInvocations: InvocationLedgerRow[];
  /** Pending receipts may be in flight or interrupted; a terminal outcome is not known. */
  readonly unsettledInvocations: (Omit<InvocationLedgerRow, 'status' | 'error'> & { readonly status: 'unsettled' })[];
}

export interface UnitVersionBinding {
  readonly unitId: string;
  readonly version: number;
  readonly commitOid: string;
}

export interface FinalizationAcceptance {
  readonly revision: FinalizationRevision;
  readonly flowIds: readonly string[];
  readonly signal?: AbortSignal;
}

/**
 * One accepted publication. The ledger compares the head and dependency tips
 * and applies every effect in a single transaction.
 */
export interface CommitPublicationInput {
  readonly finalization?: { readonly kind: 'private'; readonly id: string; readonly phase: FinalizationRevision['phase'] }
    | ({ readonly kind: 'accept' } & FinalizationAcceptance);
  readonly commitOid: string;
  readonly receipt: PromotionReceipt;
  /** Dependency vector the candidate was verified against (unit id to unit tip). */
  readonly expectedUnitTips?: Readonly<Record<string, string>>;
  readonly unitVersions?: readonly UnitVersionBinding[];
  readonly safePoint?: { readonly name: string; readonly kind: 'cut' | 'adopted' };
}

/** A ledger fact that keeps a Git object reachable through its pin ref. */
export interface ObjectPin {
  readonly holder: string;
  readonly oid: string;
  /** Generation-scoped pins are released when the generation changes. */
  readonly generation?: number;
}

export interface UpsertUnitInput {
  readonly unitId: UnitId | string;
  readonly packageName?: string;
  readonly targetPath: string;
  readonly status: string;
  readonly unitVersion?: number;
  readonly unitCommit?: string;
  /** Records the selected Stage 3 execution; omitted upserts keep the recorded selection. */
  readonly execution?: UnitExecutionRecord;
}

export interface UpsertTaskInput {
  readonly taskId: string;
  readonly unitId: string;
  readonly ownedPaths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly status: string;
  readonly integratedCommit?: string;
  readonly authoredTree?: string;
  readonly lastAttemptId?: string;
}

export interface RecordAttemptInput {
  readonly attemptId: string;
  readonly taskId: TaskId;
  readonly baseTreeOid: TreeOid;
  readonly authoredTree?: TreeOid;
  readonly status: string;
  readonly diagnostic?: Record<string, unknown>;
  readonly diagnosticPath?: string;
  readonly createdAt?: string;
}

export interface RecordGateResultInput {
  readonly id: string;
  readonly stage?: number;
  readonly spanId?: string;
  readonly unitId?: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly gateName: string;
  readonly treeOid: string;
  readonly passed: boolean;
  readonly findings: readonly GateFinding[];
  readonly evidence?: Record<string, unknown>;
  readonly deferred?: boolean;
  readonly deferralReason?: string;
  readonly durationMs?: number;
  readonly sessionId?: string;
  readonly createdAt?: string;
}

export type RecordGateDispositionInput = RecordGateResultInput & {
  readonly decisionKind: 'deferral' | 'assurance';
  readonly sourceGateId: string | null;
};

export interface RecordInvocationInput extends Omit<InvocationRecord, 'createdAt'> {
  readonly createdAt?: string;
  readonly sessionId?: string;
  readonly dispatchedAt?: string;
  readonly startedAt?: string;
  readonly transcriptPath?: string;
  readonly spanId?: string;
  readonly attemptId?: string;
}

export interface BumpGenerationOptions {
  readonly preservedUnitCerts?: readonly UnitCertificate[];
  readonly preservedTaskIds?: ReadonlySet<string>;
  readonly preservedStages?: readonly string[];
  readonly retainedSafePointIds?: readonly string[];
}

export interface GenerationChange {
  readonly generation: number;
  readonly previousGeneration: number;
  readonly sessionId?: string;
  readonly recoveryId?: string;
  readonly reason?: string;
  readonly targetCommit: string;
  readonly recordedAt: string;
}

export interface RecoveryIntent {
  readonly id: string;
  readonly kind: 'rewind' | 'retry';
  readonly target: string;
  readonly reason: string;
  readonly oldTip: string;
  readonly oldGeneration: number;
  readonly targetCommit: string;
  readonly treeOid: string;
  readonly targetSafePointId?: string;
  readonly retainedSafePointIds?: readonly string[];
  readonly preservedUnitCerts: readonly UnitCertificate[];
  readonly preservedTasks: readonly {
    readonly taskId: string;
    readonly unitId: string;
    readonly ownedPaths: readonly string[];
    readonly dependsOn: readonly string[];
  }[];
  readonly invalidatedUnits?: readonly string[];
  readonly retryObligationsCleaned?: true;
  readonly state: 'pending' | 'fenced' | 'promoted' | 'done';
  readonly generation?: number;
  readonly commitOid?: string;
}

export class LedgerFactError extends Error {}

/** A compare-and-swap precondition no longer holds; the caller may recompose and retry. */
export class CasConflictError extends Error {
  readonly subject: string;
  readonly expected: string;
  readonly actual?: string;

  constructor(subject: string, expected: string, actual?: string) {
    super(`CAS conflict on ${subject}: expected ${expected || '(none)'}${actual ? `, actual is ${actual}` : ''}`);
    this.name = 'CasConflictError';
    this.subject = subject;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Unit versions are immutable: a version can name only one commit. */
export class UnitVersionConflictError extends Error {
  constructor(unitId: string, version: number, expected: string, actual: string) {
    super(`Unit version ${unitId}@v${version} is already ${actual}, cannot rebind it to ${expected}`);
    this.name = 'UnitVersionConflictError';
  }
}

/** The requested commit is not on the publication line recorded in the ledger. */
export class UnrecordedPublicationError extends Error {
  readonly commitOid: string;

  constructor(commitOid: string, message: string) {
    super(message);
    this.name = 'UnrecordedPublicationError';
    this.commitOid = commitOid;
  }
}
