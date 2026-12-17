/**
 * SQLite operational ledger backed by Node 24's built-in `node:sqlite`.
 *
 * Uses WAL mode with `synchronous = FULL` and strict generation fencing inside
 * `BEGIN IMMEDIATE` transactions so stale-generation workers can never mutate
 * state after a rewind.
 *
 * @module workspace/run-ledger
 */

import type { DatabaseSync } from 'node:sqlite';
import type {
  ObligationRecord,
  ObligationStatus,
  PromotionReceipt,
  SafePointRecord,
  Stage4PendingSerialHandoff,
  UnitCertificate,
} from '../spec/contracts.js';
import type { RunId } from '../spec/ids.js';
import { LedgerValidationError } from './ledger-schemas.js';
import {
  clearPlanProjectionsOp,
  deleteObligationOp,
  getLatestAttemptRow,
  getSafePointRow,
  getTaskRow,
  getUnitRow,
  initRunOp,
  listAttemptRows,
  listObligationRows,
  listSafePointRows,
  listTaskRows,
  listUnitRows,
  markTaskWipCompletedOp,
  readRunMetaRow,
  recordAttemptOp,
  recordSafePointOp,
  recordUnitCertificateOp,
  updateRunStatusOp,
  upgradeUnitCertificateOp,
  upsertObligationOp,
  upsertTaskOp,
  upsertUnitOp,
} from './ledger/entities.js';
import {
  clearStage4PendingHandoffOp,
  deleteFlowSnapshotOp,
  getFlowSnapshotRow,
  getLatestFlowStatusRow,
  getStageOutputsMap,
  listFlowSnapshotRows,
  listGateResultRows,
  listGateResultSummaryRows,
  loadStage4PendingHandoffRow,
  recordGateResultOp,
  saveFlowSnapshotOp,
  saveStage4PendingHandoffOp,
} from './ledger/gates-and-flows.js';
import { decodeInvocationMetering, type RawRow } from './ledger/mappers.js';
import {
  abortIntentOp,
  beginRecoveryOp,
  bumpGenerationOp,
  commitIntentOp,
  discardPromotionCutOp,
  fenceRecoveryOp,
  finishPromotionCutOp,
  getCommittedReceiptRows,
  getIntentRow,
  getPendingIntentRows,
  getRecoveryRow,
  listPromotionCutRows,
  recordPendingIntentOp,
  replayCommittedReceiptOp,
  reservePromotionCutOp,
  updateRecoveryOp,
} from './ledger/projections.js';
import {
  RUN_LEDGER_SCHEMA_VERSION,
  UnsupportedLedgerSchemaError,
  openLedgerDatabase,
} from './ledger/schema.js';
import {
  endSessionOp,
  endSpanOp,
  getCumulativeMergeMetricsRow,
  getFailureSummary,
  getTokenBudgetUsageRow,
  heartbeatSessionOp,
  listInvocationRows,
  listSessionRows,
  listSpanRows,
  reconcileDeadSessionsOp,
  startSessionOp,
  startSpanOp,
  writeInvocationOp,
} from './ledger/telemetry.js';
import {
  StaleGenerationError,
  emptyUsageCoverage,
  summarizeInvocationCosts,
  type ActivitySpanRow,
  type AttemptRow,
  type BumpGenerationOptions,
  type CommitIntentInput,
  type CostBreakdown,
  type CostSummary,
  type EndSessionInput,
  type EndSpanInput,
  type FailureSummary,
  type FlowSnapshotRow,
  type FlowStatusSummary,
  type GateResultRow,
  type GateResultSummaryRow,
  type HeartbeatSessionOptions,
  type IntentRow,
  type IntentState,
  type InvocationLedgerRow,
  type InvocationMetering,
  type ListSafePointsFilter,
  type ListSpansFilter,
  type MergeMetricsSnapshot,
  type PendingIntentInput,
  type PromotionCut,
  type ReconcileDeadSessionsOptions,
  type RecordAttemptInput,
  type RecordGateResultInput,
  type RecordInvocationInput,
  type RecoveryIntent,
  type RunMetaRow,
  type RunSessionRow,
  type SessionCommand,
  type SessionExitStatus,
  type SpanStatus,
  type StartSessionInput,
  type StartSpanInput,
  type TaskRow,
  type UnitRow,
  type UpsertTaskInput,
  type UpsertUnitInput,
  type UsageCoverage,
} from './ledger/types.js';

export {
  LedgerValidationError,
  RUN_LEDGER_SCHEMA_VERSION,
  StaleGenerationError,
  UnsupportedLedgerSchemaError,
  decodeInvocationMetering,
  emptyUsageCoverage,
  openLedgerDatabase,
  summarizeInvocationCosts,
};
export type {
  ActivitySpanRow,
  AttemptRow,
  BumpGenerationOptions,
  CommitIntentInput,
  CostBreakdown,
  CostSummary,
  EndSessionInput,
  EndSpanInput,
  FailureSummary,
  FlowSnapshotRow,
  FlowStatusSummary,
  GateResultRow,
  GateResultSummaryRow,
  HeartbeatSessionOptions,
  IntentRow,
  IntentState,
  InvocationLedgerRow,
  InvocationMetering,
  ListSafePointsFilter,
  ListSpansFilter,
  MergeMetricsSnapshot,
  PendingIntentInput,
  PromotionCut,
  ReconcileDeadSessionsOptions,
  RecordAttemptInput,
  RecordGateResultInput,
  RecordInvocationInput,
  RecoveryIntent,
  RunMetaRow,
  RunSessionRow,
  SessionCommand,
  SessionExitStatus,
  SpanStatus,
  StartSessionInput,
  StartSpanInput,
  TaskRow,
  UnitRow,
  UpsertTaskInput,
  UpsertUnitInput,
  UsageCoverage,
};

export class RunLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly onWarn?: (message: string) => void;
  private closed = false;
  private txDepth = 0;

  constructor(
    dbPath: string,
    options?: {
      readonly readOnly?: boolean;
      readonly onWarn?: (message: string) => void;
    },
  ) {
    this.dbPath = dbPath;
    this.onWarn = options?.onWarn;
    this.db = openLedgerDatabase(dbPath, options?.readOnly ?? false);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  getPragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as RawRow | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  initRun(input: {
    readonly runId: RunId | string;
    readonly planHash: string;
    readonly activeCommit: string;
    readonly status?: string;
    readonly generation?: number;
  }): RunMetaRow {
    return this.withImmediateTx(undefined, () => initRunOp(this.db, input));
  }

  getRunMeta(): RunMetaRow | undefined {
    return readRunMetaRow(this.db);
  }

  updateRunStatus(expectedGeneration: number, status: string): void {
    this.withImmediateTx(expectedGeneration, (meta) => updateRunStatusOp(this.db, meta.runId, status));
  }

  // ─── Intents, Recovery, Promotion Cuts & Receipts ────────────────────────

  recordPendingIntent(expectedGeneration: number, input: PendingIntentInput): void {
    this.withImmediateTx(expectedGeneration, () => recordPendingIntentOp(this.db, expectedGeneration, input));
  }

  commitIntent(expectedGeneration: number, input: CommitIntentInput): void {
    this.withImmediateTx(expectedGeneration, (meta) => commitIntentOp(this.db, meta, input));
  }

  abortIntent(expectedGeneration: number, opId: string): void {
    this.withImmediateTx(expectedGeneration, () => abortIntentOp(this.db, opId));
  }

  getIntent(opId: string): IntentRow | undefined {
    return getIntentRow(this.db, opId);
  }

  getPendingIntents(): IntentRow[] {
    return getPendingIntentRows(this.db);
  }

  getCommittedReceipts(generation?: number): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
    return getCommittedReceiptRows(this.db, generation);
  }

  getRecovery(): RecoveryIntent | undefined {
    return getRecoveryRow(this.db);
  }

  beginRecovery(input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>): RecoveryIntent {
    return this.withImmediateTx(undefined, () => beginRecoveryOp(this.db, input));
  }

  fenceRecovery(id: string): RecoveryIntent {
    return this.withImmediateTx(undefined, (meta) => fenceRecoveryOp(this.db, meta, id));
  }

  updateRecovery(id: string, patch: Pick<Partial<RecoveryIntent>, 'state' | 'commitOid'>): RecoveryIntent {
    return this.withImmediateTx(undefined, () => updateRecoveryOp(this.db, id, patch));
  }

  applyRetryObligationCleanup(
    generation: number,
    reopened: readonly ObligationRecord[],
    retired: readonly string[],
    recoveryId?: string,
  ): boolean {
    return this.withImmediateTx(generation, () => {
      if (recoveryId !== undefined) {
        const recovery = getRecoveryRow(this.db);
        if (recovery?.id !== recoveryId || recovery.kind !== 'retry' || recovery.state !== 'done' || recovery.generation !== generation) {
          throw new Error(`Cannot clean obligations for inactive retry recovery: ${recoveryId}`);
        }
        if (recovery.retryObligationsCleaned) return false;
        updateRecoveryOp(this.db, recoveryId, { retryObligationsCleaned: true });
      }
      for (const obligation of reopened) upsertObligationOp(this.db, generation, obligation);
      for (const id of retired) deleteObligationOp(this.db, id);
      return true;
    });
  }

  reservePromotionCut(expectedGeneration: number, opId: string, name: string, unitCerts: readonly UnitCertificate[]): PromotionCut {
    return this.withImmediateTx(expectedGeneration, () =>
      reservePromotionCutOp(this.db, expectedGeneration, opId, name, unitCerts));
  }

  listPromotionCuts(generation: number): PromotionCut[] {
    return listPromotionCutRows(this.db, generation);
  }

  finishPromotionCut(expectedGeneration: number, opId: string): void {
    this.withImmediateTx(expectedGeneration, () => finishPromotionCutOp(this.db, opId));
  }

  discardPromotionCut(expectedGeneration: number, opId: string): void {
    this.withImmediateTx(expectedGeneration, () => discardPromotionCutOp(this.db, opId));
  }

  replayCommittedReceipt(receipt: PromotionReceipt, commitOid: string): void {
    this.withImmediateTx(undefined, (meta) => replayCommittedReceiptOp(this.db, meta, receipt, commitOid));
  }

  bumpGeneration(newActiveCommit: string, _reason: string, options?: BumpGenerationOptions): number {
    return this.withImmediateTx(undefined, (meta) => bumpGenerationOp(this.db, meta, newActiveCommit, options));
  }

  // ─── Units, Tasks, Attempts, Safe Points, Obligations, Gates, Flows ──────

  upsertUnit(expectedGeneration: number, input: UpsertUnitInput): void {
    this.withImmediateTx(expectedGeneration, () => upsertUnitOp(this.db, expectedGeneration, input));
  }

  recordUnitCertificate(expectedGeneration: number, cert: UnitCertificate): void {
    this.withImmediateTx(expectedGeneration, () => recordUnitCertificateOp(this.db, expectedGeneration, cert));
  }

  upgradeUnitCertificate(
    expectedGeneration: number,
    unitId: string,
    updater: (existing: UnitCertificate) => UnitCertificate,
  ): UnitCertificate | undefined {
    return this.withImmediateTx(expectedGeneration, () =>
      upgradeUnitCertificateOp(this.db, expectedGeneration, unitId, updater));
  }

  upsertTask(expectedGeneration: number, input: UpsertTaskInput): void {
    this.withImmediateTx(expectedGeneration, () => upsertTaskOp(this.db, expectedGeneration, input));
  }

  markTaskWipCompleted(expectedGeneration: number, taskId: string, unitId: string, completed = true): void {
    this.withImmediateTx(expectedGeneration, () => markTaskWipCompletedOp(this.db, taskId, unitId, completed));
  }

  recordAttempt(expectedGeneration: number, input: RecordAttemptInput): void {
    this.withImmediateTx(expectedGeneration, () => recordAttemptOp(this.db, expectedGeneration, input));
  }

  recordSafePoint(expectedGeneration: number, safePoint: SafePointRecord): void {
    this.withImmediateTx(expectedGeneration, () => recordSafePointOp(this.db, expectedGeneration, safePoint));
  }

  clearPlanProjections(expectedGeneration: number): void {
    this.withImmediateTx(expectedGeneration, () => clearPlanProjectionsOp(this.db));
  }

  upsertObligation(expectedGeneration: number, obligation: ObligationRecord): void {
    this.withImmediateTx(expectedGeneration, () => upsertObligationOp(this.db, expectedGeneration, obligation));
  }

  deleteObligation(expectedGeneration: number, obligationId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteObligationOp(this.db, obligationId));
  }

  recordGateResult(expectedGeneration: number, input: RecordGateResultInput): void {
    this.withImmediateTx(expectedGeneration, () => recordGateResultOp(this.db, expectedGeneration, input));
  }

  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void {
    this.withImmediateTx(expectedGeneration, () => saveFlowSnapshotOp(this.db, expectedGeneration, flowId, snapshot));
  }

  deleteFlowSnapshot(expectedGeneration: number, flowId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteFlowSnapshotOp(this.db, flowId));
  }

  saveStage4PendingHandoff(
    expectedGeneration: number,
    handoff: Omit<Stage4PendingSerialHandoff, 'generation' | 'updatedAt' | 'blockedFindings'> & {
      readonly blockedFindings: readonly Stage4PendingSerialHandoff['blockedFindings'][number][];
      readonly updatedAt?: string;
    },
  ): Stage4PendingSerialHandoff {
    return this.withImmediateTx(expectedGeneration, () =>
      saveStage4PendingHandoffOp(this.db, expectedGeneration, handoff));
  }

  clearStage4PendingHandoff(expectedGeneration: number, scopeLabel: string): void {
    this.withImmediateTx(expectedGeneration, () => clearStage4PendingHandoffOp(this.db, scopeLabel));
  }

  getStageOutputs(flowId: string, generation: number): Record<string, unknown> {
    return getStageOutputsMap(this.db, flowId, generation);
  }

  listSafePoints(filter?: ListSafePointsFilter): SafePointRecord[] {
    return listSafePointRows(this.db, filter);
  }

  getSafePoint(name: string): SafePointRecord | undefined {
    return getSafePointRow(this.db, name);
  }

  listUnits(): UnitRow[] {
    return listUnitRows(this.db);
  }

  getUnit(unitId: string): UnitRow | undefined {
    return getUnitRow(this.db, unitId);
  }

  listTasks(filter?: { readonly unitId?: string; readonly status?: string }): TaskRow[] {
    return listTaskRows(this.db, filter);
  }

  getTask(taskId: string): TaskRow | undefined {
    return getTaskRow(this.db, taskId);
  }

  listAttempts(taskId?: string): AttemptRow[] {
    return listAttemptRows(this.db, taskId);
  }

  getLatestAttempt(taskId: string, generation: number): AttemptRow | undefined {
    return getLatestAttemptRow(this.db, taskId, generation);
  }

  listObligations(filter?: { readonly status?: ObligationStatus; readonly unitId?: string }): ObligationRecord[] {
    return listObligationRows(this.db, filter);
  }

  listGateResults(filter?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly generation?: number;
    readonly treeOid?: string;
  }): GateResultRow[] {
    return listGateResultRows(this.db, filter);
  }

  listGateResultSummaries(filter?: {
    readonly scopeKind?: string;
    readonly scopeId?: string;
    readonly generation?: number;
  }): GateResultSummaryRow[] {
    return listGateResultSummaryRows(this.db, filter);
  }

  getFlowSnapshot(flowId: string): FlowSnapshotRow | undefined {
    return getFlowSnapshotRow(this.db, flowId, this.onWarn);
  }

  loadStage4PendingHandoff(generation: number, scopeLabel: string): Stage4PendingSerialHandoff | undefined {
    return loadStage4PendingHandoffRow(this.db, generation, scopeLabel, this.onWarn);
  }

  getLatestFlowStatus(generation?: number): FlowStatusSummary | undefined {
    return getLatestFlowStatusRow(this.db, generation);
  }

  listFlowSnapshots(): FlowSnapshotRow[] {
    return listFlowSnapshotRows(this.db);
  }

  // ─── Invocations, Sessions, Spans & Telemetry ────────────────────────────

  beginInvocation(input: RecordInvocationInput): void {
    this.withImmediateTx(undefined, () =>
      writeInvocationOp(this.db, { ...input, status: 'failed', usageStatus: 'unavailable' }, true));
  }

  recordInvocation(input: RecordInvocationInput): void {
    this.withImmediateTx(undefined, () => writeInvocationOp(this.db, input, false));
  }

  listInvocations(): InvocationLedgerRow[] {
    return listInvocationRows(this.db);
  }

  getTokenBudgetUsage(): { totalTokens: number; incompleteInvocations: number } {
    return getTokenBudgetUsageRow(this.db);
  }

  getCostSummary(): CostSummary {
    return summarizeInvocationCosts(this.listInvocations());
  }

  getFailures(generation?: number): FailureSummary {
    return getFailureSummary(this.db, generation);
  }

  startSession(input: StartSessionInput): RunSessionRow {
    return this.withImmediateTx(undefined, () => startSessionOp(this.db, input));
  }

  heartbeatSession(sessionId: string, opts?: HeartbeatSessionOptions): void {
    this.withImmediateTx(undefined, () => heartbeatSessionOp(this.db, sessionId, opts));
  }

  endSession(sessionId: string, input: EndSessionInput): void {
    this.withImmediateTx(undefined, () => endSessionOp(this.db, sessionId, input));
  }

  reconcileDeadSessions(opts?: ReconcileDeadSessionsOptions): number {
    return this.withImmediateTx(undefined, () => reconcileDeadSessionsOp(this.db, opts));
  }

  listSessions(): RunSessionRow[] {
    return listSessionRows(this.db);
  }

  getCumulativeMergeMetrics(): MergeMetricsSnapshot {
    return getCumulativeMergeMetricsRow(this.db);
  }

  startSpan(input: StartSpanInput): string {
    return this.withImmediateTx(undefined, () => startSpanOp(this.db, input));
  }

  endSpan(spanId: string, input: EndSpanInput): void {
    this.withImmediateTx(undefined, () => endSpanOp(this.db, spanId, input));
  }

  listSpans(filter?: ListSpansFilter): ActivitySpanRow[] {
    return listSpanRows(this.db, filter);
  }

  // ─── Internal Transaction Guard ──────────────────────────────────────────

  private withImmediateTx<T>(expectedGeneration: number | undefined, fn: (meta: RunMetaRow) => T): T {
    const isOuter = this.txDepth === 0;
    const savepoint = `aamf_sp_${this.txDepth}`;
    if (isOuter) {
      this.db.exec('BEGIN IMMEDIATE');
    } else {
      this.db.exec(`SAVEPOINT ${savepoint}`);
    }
    this.txDepth += 1;
    try {
      const meta = readRunMetaRow(this.db);
      if (expectedGeneration !== undefined) {
        if (!meta) {
          throw new Error('RunLedger has not been initialized (run_meta is empty)');
        }
        if (meta.generation !== expectedGeneration) {
          throw new StaleGenerationError(expectedGeneration, meta.generation);
        }
      }
      const result = fn(meta as RunMetaRow);
      if (isOuter) {
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      if (isOuter) {
        this.db.exec('ROLLBACK');
      } else {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      throw err;
    } finally {
      this.txDepth -= 1;
    }
  }
}
