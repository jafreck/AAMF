/**
 * SQLite operational ledger backed by Node 24's built-in `node:sqlite`.
 *
 * Uses WAL mode with `synchronous = FULL` and strict generation fencing inside
 * `BEGIN IMMEDIATE` transactions so stale-generation workers can never mutate
 * state after a rewind.
 *
 * @module workspace/run-ledger
 */

import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { CompilationUnitSpecSchema, FrozenPlanSchema, type CompilationUnitSpec, type FrozenPlan } from '../spec/contracts.js';
import type {
  ObligationRecord,
  ObligationStatus,
  PromotionReceipt,
  SafePointRecord,
  Stage4PendingSerialHandoff,
  UnitCertificate,
} from '../spec/contracts.js';
import { asTaskId, asTreeOid, type RunId } from '../spec/ids.js';
import { LedgerValidationError, parseJsonWithSchema } from './ledger-schemas.js';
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
import { decodeInvocationMetering, mapGateResult, mapInvocation, mapSafePoint, mapSession, mapVerification, type RawRow } from './ledger/mappers.js';
import {  } from './ledger/mappers.js';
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
  getVerificationSourceGenerationsOp,
  listGenerationChangesOp,
  listPromotionCutRows,
  listRecoveryRows,
  recordPendingIntentOp,
  replayCommittedReceiptOp,
  reservePromotionCutOp,
  reuseVerifiedSafePointOp,
  updateRecoveryOp,
} from './ledger/projections.js';
import {
  RUN_LEDGER_SCHEMA_VERSION,
  UninitializedLedgerSchemaError,
  UnsupportedLedgerSchemaError,
  openLedgerDatabase,
} from './ledger/schema.js';
import {
  endSessionOp,
  endSpanOp,
  getCumulativeMergeMetricsRow,
  getFailureSummary,
  getTokenBudgetUsageRow,
  recordSessionMergeMetricsOp,
  listInvocationRows,
  listSessionRows,
  listSpanRows,
  claimSessionOp,
  startSpanOp,
  writeInvocationOp,
} from './ledger/telemetry.js';
import {
  StaleGenerationError,
  LedgerFactError,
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
  type GenerationChange,
  type GateResultRow,
  type GateResultSummaryRow,
  type IntentRow,
  type IntentState,
  type InvocationLedgerRow,
  type InvocationMetering,
  type ListSafePointsFilter,
  type ListSpansFilter,
  type ListInvocationsFilter,
  type ListAttemptsFilter,
  type ListGateResultsFilter,
  type MergeMetricsSnapshot,
  type PendingIntentInput,
  type PromotionCut,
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
  type VerificationExecution,
} from './ledger/types.js';

export {
  LedgerValidationError,
  RUN_LEDGER_SCHEMA_VERSION,
  StaleGenerationError,
  UninitializedLedgerSchemaError,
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
  IntentRow,
  IntentState,
  InvocationLedgerRow,
  InvocationMetering,
  ListSafePointsFilter,
  ListSpansFilter,
  ListInvocationsFilter,
  ListAttemptsFilter,
  ListGateResultsFilter,
  MergeMetricsSnapshot,
  PendingIntentInput,
  PromotionCut,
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
  VerificationExecution,
};

export class RunLedger {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly ownerStatement: StatementSync;
  private readonly changeCountStatement: StatementSync;
  private readonly advanceRevisionStatement: StatementSync;
  private readonly onWarn?: (message: string) => void;
  private closed = false;
  private txDepth = 0;
  private sessionId?: string;
  private rolledBackChanges = 0;
  private writeFailure?: Error;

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
    this.ownerStatement = this.db.prepare(`SELECT c.owner_session_id, s.exit_status
      FROM run_control c LEFT JOIN run_sessions s ON s.session_id = c.owner_session_id WHERE c.singleton = 1`);
    this.changeCountStatement = this.db.prepare('SELECT total_changes() AS n');
    this.advanceRevisionStatement = this.db.prepare('UPDATE run_control SET revision = revision + 1 WHERE singleton = 1');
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
    return this.withImmediateTx(undefined, () => {
      const runId = this.getRunIdentity();
      if (runId !== undefined && runId !== input.runId) {
        throw new Error(`Ledger belongs to run ${runId}, not ${input.runId}`);
      }
      if (runId === undefined) {
        this.db.prepare('UPDATE run_control SET run_id = ? WHERE singleton = 1').run(input.runId);
      }
      return initRunOp(this.db, input);
    });
  }

  getRunMeta(): RunMetaRow | undefined {
    return readRunMetaRow(this.db);
  }

  getRunIdentity(): string | undefined {
    const id = this.db.prepare('SELECT run_id FROM run_control WHERE singleton = 1').get()?.['run_id'];
    return typeof id === 'string' ? id : undefined;
  }

  getRevision(): { readonly runId: string; readonly revision: number } | undefined {
    const row = this.db.prepare('SELECT run_id, revision FROM run_control WHERE singleton = 1').get();
    return typeof row?.['run_id'] === 'string' && typeof row['revision'] === 'number'
      ? { runId: row['run_id'], revision: row['revision'] }
      : undefined;
  }

  getCurrentStage(): number | undefined {
    const stage = this.db.prepare('SELECT current_stage FROM run_control WHERE singleton = 1').get()?.['current_stage'];
    return typeof stage === 'number' ? stage : undefined;
  }

  getOwnerSessionId(): string | undefined {
    const owner = this.ownerStatement.get()?.['owner_session_id'];
    return typeof owner === 'string' ? owner : undefined;
  }

  getActivePlan(): FrozenPlan | undefined {
    const row = this.db.prepare(`SELECT p.plan_json FROM run_control c JOIN plan_bindings p
      ON p.plan_id = c.active_plan_id WHERE c.singleton = 1`).get();
    return typeof row?.['plan_json'] === 'string'
      ? parseJsonWithSchema(row['plan_json'], FrozenPlanSchema, 'plan_bindings.plan_json')
      : undefined;
  }

  recordProposedUnits(generation: number, units: readonly CompilationUnitSpec[]): void {
    this.withImmediateTx(generation, () => {
      this.db.prepare('UPDATE run_control SET proposal_json = ? WHERE singleton = 1')
        .run(JSON.stringify(z.array(CompilationUnitSpecSchema).parse(units)));
    });
  }

  getProposedUnits(): CompilationUnitSpec[] | undefined {
    const value = this.db.prepare('SELECT proposal_json FROM run_control WHERE singleton = 1').get()?.['proposal_json'];
    return typeof value === 'string'
      ? parseJsonWithSchema(value, z.array(CompilationUnitSpecSchema), 'run_control.proposal_json')
      : undefined;
  }

  readSnapshot<T>(read: () => T): T {
    if (this.db.isTransaction) throw new Error('Ledger snapshot requires an independent read transaction');
    this.db.exec('BEGIN');
    try {
      const result = read();
      if (result instanceof Promise) throw new Error('Ledger snapshot reads must be synchronous');
      this.db.exec('COMMIT');
      return result;
    } finally {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
    }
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

  listRecoveries(): RecoveryIntent[] {
    return listRecoveryRows(this.db);
  }

  listGenerationChanges(): GenerationChange[] {
    return listGenerationChangesOp(this.db);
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

  bumpGeneration(newActiveCommit: string, reason: string, options?: BumpGenerationOptions): number {
    return this.withImmediateTx(undefined, (meta) => bumpGenerationOp(this.db, meta, newActiveCommit, options, { reason }));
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
    this.withImmediateTx(expectedGeneration, () => recordAttemptOp(this.db, expectedGeneration, input, this.sessionId));
  }

  recordSafePoint(expectedGeneration: number, safePoint: SafePointRecord): void {
    this.withImmediateTx(expectedGeneration, () => recordSafePointOp(this.db, expectedGeneration, safePoint));
  }

  clearPlanProjections(expectedGeneration: number): void {
    this.withImmediateTx(expectedGeneration, () => {
      clearPlanProjectionsOp(this.db);
      this.db.exec('UPDATE run_control SET active_plan_id = NULL WHERE singleton = 1');
    });
  }

  bindFrozenPlan(expectedGeneration: number, plan: FrozenPlan): void {
    this.withImmediateTx(expectedGeneration, () => {
      const planId = randomUUID();
      const verified = FrozenPlanSchema.parse(plan);
      this.db.prepare('INSERT INTO plan_bindings (plan_id, generation, plan_json) VALUES (?, ?, ?)')
        .run(planId, expectedGeneration, JSON.stringify(verified));
      clearPlanProjectionsOp(this.db);
      for (const unit of verified.units) upsertUnitOp(this.db, expectedGeneration, {
        unitId: unit.id, packageName: unit.packageName, targetPath: unit.targetPath, status: 'pending',
      });
      for (const task of verified.tasks) upsertTaskOp(this.db, expectedGeneration, {
        taskId: task.id, unitId: task.unitId, ownedPaths: task.ownedPaths, dependsOn: task.dependsOn, status: 'pending',
      });
      this.db.prepare('UPDATE run_control SET active_plan_id = ? WHERE singleton = 1').run(planId);
    });
  }

  upsertObligation(expectedGeneration: number, obligation: ObligationRecord): void {
    this.withImmediateTx(expectedGeneration, () => upsertObligationOp(this.db, expectedGeneration, obligation));
  }

  deleteObligation(expectedGeneration: number, obligationId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteObligationOp(this.db, obligationId));
  }

  recordGateResult(expectedGeneration: number, input: RecordGateResultInput): void {
    this.withImmediateTx(expectedGeneration, () => this.writeGateResult(expectedGeneration, input));
  }

  getGateResult(id: string): GateResultRow | undefined {
    const row = this.db.prepare(`SELECT g.*, v.profile_id AS execution_profile_id, v.status AS execution_status
      FROM gate_results g LEFT JOIN verification_runs v ON g.verification_id = v.id WHERE g.id = ?`).get(id);
    return row && mapGateResult(row);
  }

  beginVerification(generation: number, input: {
    readonly stage?: number;
    readonly scopeKind: string;
    readonly scopeId: string;
    readonly treeOid: string;
    readonly spanId?: string;
    readonly profileId?: string;
    readonly cold?: boolean;
  }): string {
    return this.withImmediateTx(generation, () => {
      if (this.sessionId !== undefined && input.stage !== undefined && input.spanId === undefined) {
        throw new LedgerFactError('Verification execution requires an activity span');
      }
      this.assertScopedSpan(generation, input.stage, input.spanId);
      const id = randomUUID();
      this.db.prepare(`INSERT INTO verification_runs
        (id, generation, session_id, span_id, stage, scope_kind, scope_id, tree_oid, profile_id, cold, status, started_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'started', ?)`)
        .run(id, generation, this.sessionId ?? null, input.spanId ?? null, input.stage ?? null, input.scopeKind, input.scopeId,
          input.treeOid, input.profileId ?? null, input.cold === true ? 1 : 0, new Date().toISOString());
      return id;
    });
  }

  endVerification(generation: number, id: string, passed: boolean, gates: readonly RecordGateResultInput[]): void {
    this.withImmediateTx(generation, () => {
      const result = this.db.prepare(`UPDATE verification_runs SET status = ?, ended_at = ?
        WHERE id = ? AND session_id IS ? AND generation = ? AND status = 'started'`)
        .run(passed ? 'passed' : 'failed', new Date().toISOString(), id, this.sessionId ?? null, generation);
      if (result.changes !== 1) throw new LedgerFactError(`No matching open verification execution: ${id}`);
      for (const gate of gates) this.writeGateResult(generation, { ...gate, verificationId: id });
    });
  }

  listVerifications(generation?: number, treeOid?: string): VerificationExecution[] {
    return this.db.prepare('SELECT * FROM verification_runs WHERE (? IS NULL OR generation = ?) AND (? IS NULL OR tree_oid = ?) ORDER BY rowid')
      .all(generation ?? null, generation ?? null, treeOid ?? null, treeOid ?? null).map(mapVerification);
  }

  private writeGateResult(generation: number, input: RecordGateResultInput): void {
    if (this.sessionId !== undefined) this.requireExecutionSession(input.sessionId);
    this.assertScopedSpan(generation, input.stage, input.spanId);
    if (input.verificationId !== undefined && !this.db.prepare(`SELECT 1 FROM verification_runs
      WHERE id = ? AND generation = ? AND session_id IS ? AND stage IS ? AND scope_kind = ? AND scope_id = ? AND tree_oid = ?
        AND status IN ('passed','failed')`).get(input.verificationId, generation, input.sessionId ?? null,
      input.stage ?? null, input.scopeKind, input.scopeId, input.treeOid)) {
      throw new LedgerFactError(`Gate ${input.id} has a mismatched verification execution: ${input.verificationId}`);
    }
    const unitId = input.scopeKind === 'unit' ? input.scopeId
      : input.scopeKind === 'task' ? this.getTask(input.scopeId)?.unitId : input.unitId;
    recordGateResultOp(this.db, generation, { ...input, unitId });
  }

  private assertScopedSpan(generation: number, stage?: number, spanId?: string): void {
    if (spanId !== undefined && !this.db.prepare(`SELECT 1 FROM activity_spans
      WHERE span_id = ? AND generation = ? AND stage IS ? AND session_id IS ?`)
      .get(spanId, generation, stage ?? null, this.sessionId ?? null)) {
      throw new LedgerFactError(`Mismatched activity span: ${spanId}`);
    }
  }

  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void {
    this.withImmediateTx(expectedGeneration, () => saveFlowSnapshotOp(this.db, expectedGeneration, flowId, snapshot), { projected: false });
  }

  deleteFlowSnapshot(expectedGeneration: number, flowId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteFlowSnapshotOp(this.db, flowId), { projected: false });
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

  listSafePointHistory(): { readonly id: string; readonly activeLine: boolean; readonly point: SafePointRecord }[] {
    return this.db.prepare('SELECT rowid AS id, * FROM safe_points ORDER BY rowid').all().map(row => ({
      id: String(row['id']), activeLine: row['active_line'] === 1, point: mapSafePoint(row),
    }));
  }

  getHistoricalSafePoint(id: string): SafePointRecord | undefined {
    const row = this.db.prepare('SELECT * FROM safe_points WHERE rowid = ?').get(id);
    return row && mapSafePoint(row);
  }

  reuseVerifiedSafePoint(expectedGeneration: number, treeOid: string): void {
    this.withImmediateTx(expectedGeneration, () => reuseVerifiedSafePointOp(this.db, expectedGeneration, treeOid));
  }

  getVerificationSourceGenerations(generation: number, treeOid: string): number[] {
    return getVerificationSourceGenerationsOp(this.db, generation, treeOid);
  }

  listEffectiveGateResults(generation: number, treeOid: string): GateResultRow[] {
    return this.getVerificationSourceGenerations(generation, treeOid).flatMap(source =>
      this.listGateResults({ generation: source, treeOid }).filter(gate => source === generation || gate.passed));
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

  listAttempts(taskOrFilter?: string | ListAttemptsFilter): AttemptRow[] {
    return listAttemptRows(this.db, typeof taskOrFilter === 'string' ? { taskId: taskOrFilter } : taskOrFilter);
  }

  getLatestAttempt(taskId: string, generation: number): AttemptRow | undefined {
    return getLatestAttemptRow(this.db, taskId, generation);
  }

  listObligations(filter?: { readonly status?: ObligationStatus; readonly unitId?: string }): ObligationRecord[] {
    return listObligationRows(this.db, filter);
  }

  listGateResults(filter?: ListGateResultsFilter): GateResultRow[] {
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
    this.withImmediateTx(input.generation, () => {
      this.requireExecutionSession(input.sessionId);
      if (this.sessionId !== undefined && (input.spanId === undefined || !this.db.prepare(
        `SELECT 1 FROM activity_spans
         WHERE span_id = ? AND session_id = ? AND generation = ? AND stage = ? AND status = 'running'
           AND (task_id IS NULL OR task_id IS ?) AND (unit_id IS NULL OR unit_id IS ?)`,
      ).get(input.spanId, this.sessionId, input.generation, input.stage, input.taskId ?? null, input.unitId ?? null))) {
        throw new LedgerFactError(`Invocation ${input.id} requires a matching open activity span`);
      }
      if (input.attemptId !== undefined && !this.db.prepare(`SELECT 1 FROM attempts
        WHERE attempt_id = ? AND session_id IS ? AND generation = ? AND task_id IS ? AND status = 'started'`)
        .get(input.attemptId, this.sessionId ?? null, input.generation, input.taskId ?? null)) {
        throw new LedgerFactError(`Invocation ${input.id} does not match open attempt ${input.attemptId}`);
      }
      writeInvocationOp(this.db, { ...input, usageStatus: undefined, usageByModel: undefined }, true);
    });
  }

  recordInvocation(input: RecordInvocationInput): void {
    this.withImmediateTx(input.generation, () => {
      this.requireExecutionSession(input.sessionId);
      if (this.sessionId !== undefined && !this.db.prepare(
        "SELECT 1 FROM invocations WHERE id = ? AND status = 'pending'",
      ).get(input.id)) {
        throw new LedgerFactError(`No reserved invocation: ${input.id}`);
      }
      writeInvocationOp(this.db, input, false);
    });
  }

  listInvocations(filter?: ListInvocationsFilter): InvocationLedgerRow[] {
    return listInvocationRows(this.db, filter);
  }

  getInvocation(id: string): InvocationLedgerRow | undefined {
    const row = this.db.prepare('SELECT * FROM invocations WHERE id = ?').get(id);
    return row && mapInvocation(row);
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

  /** Runtime calls this only while holding both run and target exclusion. */
  startSession(input: StartSessionInput, runId = this.getRunIdentity()): RunSessionRow {
    if (!runId) throw new Error('Run identity is required to acquire ledger ownership');
    if (this.txDepth !== 0) throw new Error('Ledger ownership requires an outer transaction');
    const session = this.withImmediateTx(undefined, meta => claimSessionOp(this.db, runId, meta, input), { acquiringOwnership: true });
    this.sessionId = input.sessionId;
    return session;
  }

  recordSessionMergeMetrics(sessionId: string, metrics: MergeMetricsSnapshot): void {
    this.withImmediateTx(undefined, () => {
      this.requireExecutionSession(sessionId);
      recordSessionMergeMetricsOp(this.db, sessionId, metrics);
    });
  }

  endSession(sessionId: string, input: EndSessionInput): void {
    this.withImmediateTx(undefined, (meta) => {
      this.requireExecutionSession(sessionId);
      endSessionOp(this.db, sessionId, input);
      if (meta && input.runStatus !== undefined) updateRunStatusOp(this.db, meta.runId, input.runStatus, input.reason);
    });
  }

  listSessions(): RunSessionRow[] {
    return listSessionRows(this.db);
  }

  getSession(id: string): RunSessionRow | undefined {
    const row = this.db.prepare('SELECT * FROM run_sessions WHERE session_id = ?').get(id);
    return row && mapSession(row);
  }

  getCumulativeMergeMetrics(): MergeMetricsSnapshot {
    return getCumulativeMergeMetricsRow(this.db);
  }

  startSpan(input: StartSpanInput): string {
    return this.withImmediateTx(input.generation, () => {
      this.requireExecutionSession(input.sessionId);
      const id = startSpanOp(this.db, input);
      if (input.kind === 'task-attempt') {
        if (input.taskId === undefined || input.taskAttemptBaseTree === undefined || input.unitId === undefined
          || this.getTask(input.taskId)?.unitId !== input.unitId) {
          throw new LedgerFactError('Task attempt must reference its bound task, unit and base tree');
        }
        recordAttemptOp(this.db, input.generation, {
          attemptId: id, taskId: asTaskId(input.taskId), baseTreeOid: asTreeOid(input.taskAttemptBaseTree),
          status: 'started', createdAt: input.startedAt,
        }, this.sessionId);
      }
      if (input.kind === 'stage') {
        this.db.prepare('UPDATE run_control SET current_stage = ? WHERE singleton = 1').run(input.stage);
      }
      return id;
    });
  }

  endSpan(spanId: string, input: EndSpanInput): void {
    this.withImmediateTx(undefined, (meta) =>
      endSpanOp(this.db, spanId, input, this.sessionId, meta.generation));
  }

  listSpans(filter?: ListSpansFilter): ActivitySpanRow[] {
    return listSpanRows(this.db, filter);
  }

  // ─── Internal Transaction Guard ──────────────────────────────────────────

  private requireExecutionSession(sessionId?: string): void {
    if (sessionId !== this.sessionId) throw new Error(`Execution does not belong to ledger owner: ${sessionId}`);
  }

  private assertOwner(): void {
    const owner = this.ownerStatement.get();
    if (!owner || (owner['owner_session_id'] !== null
      && (owner['owner_session_id'] !== this.sessionId || owner['exit_status'] !== 'running'))) {
      throw new Error(`Stale run ledger owner: ${this.sessionId ?? 'no session'}`);
    }
  }

  private totalChanges(): number {
    return Number(this.changeCountStatement.get()?.['n']);
  }

  private withImmediateTx<T>(
    expectedGeneration: number | undefined,
    fn: (meta: RunMetaRow) => T,
    options: { readonly acquiringOwnership?: boolean; readonly projected?: boolean } = {},
  ): T {
    if (this.writeFailure) throw this.writeFailure;
    const isOuter = this.txDepth === 0;
    const savepoint = `aamf_sp_${this.txDepth}`;
    try {
      if (isOuter) {
        this.db.exec('BEGIN IMMEDIATE');
        this.rolledBackChanges = 0;
      } else {
        this.db.exec(`SAVEPOINT ${savepoint}`);
      }
    } catch (error) {
      throw this.noteWriteFailure(error);
    }
    this.txDepth += 1;
    let before = 0;
    const rollbackBefore = this.rolledBackChanges;
    try {
      before = this.totalChanges();
      if (!options.acquiringOwnership) this.assertOwner();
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
      if (this.writeFailure) throw this.writeFailure;
      if (isOuter) {
        if (options.projected !== false && this.totalChanges() - before > this.rolledBackChanges) {
          this.advanceRevisionStatement.run();
        }
        this.db.exec('COMMIT');
      } else {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
      }
      return result;
    } catch (err) {
      const failure = this.noteWriteFailure(err);
      if (this.db.isTransaction) {
        if (isOuter) {
          this.db.exec('ROLLBACK');
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
          this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          this.rolledBackChanges = rollbackBefore + this.totalChanges() - before;
        }
      }
      throw failure;
    } finally {
      this.txDepth -= 1;
    }
  }

  private noteWriteFailure(error: unknown): unknown {
    if (this.sessionId === undefined || !(error instanceof Error)
      || !(error instanceof LedgerFactError || error instanceof LedgerValidationError || error instanceof z.ZodError
        || ('code' in error && String(error.code).includes('SQLITE')))) return error;
    this.writeFailure ??= new Error(`Required run ledger write failed: ${error.message}`, { cause: error });
    return this.writeFailure;
  }
}
