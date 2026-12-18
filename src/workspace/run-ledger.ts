/**
 * SQLite operational ledger backed by Node's built-in `node:sqlite`.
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
import type { ObligationLedger, ObligationStore } from '../verification/obligation-ledger.js';
import { CompilationUnitSpecSchema, FrozenPlanSchema, type CompilationUnitSpec, type FrozenPlan } from '../spec/contracts.js';
import type {
  ObligationRecord,
  ObligationStatus,
  PromotionReceipt,
  RemediationBatch,
  RemediationDecision,
  SafePointRecord,
  UnitCertificate,
  UnitRevision,
} from '../spec/contracts.js';
import { asTaskId, asTreeOid, type RunId } from '../spec/ids.js';
import { LedgerValidationError, parseJsonWithSchema, type FinalizationRevision } from './ledger-schemas.js';
import {
  clearPlanProjectionsOp,
  deleteObligationOp,
  getLatestAttemptRow,
  getObligationRow,
  getSafePointRow,
  getTaskRow,
  getUnitRow,
  initRunOp,
  listAttemptRows,
  listObligationRows,
  listSafePointRows,
  listTaskRows,
  listUnitRows,
  readRunMetaRow,
  recordAttemptOp,
  recordSafePointOp,
  recordUnitCertificateOp,
  updateRunStatusOp,
  upsertObligationOp,
  upsertTaskOp,
  upsertUnitOp,
} from './ledger/entities.js';
import {
  beginVerificationOp,
  deleteFlowSnapshotOp,
  endVerificationOp,
  getGateResultRow,
  getFlowSnapshotRow,
  getLatestFlowStatusRow,
  getStageOutputsMap,
  listFlowSnapshotRows,
  listGateResultRows,
  listGateResultSummaryRows,
  recordGateDispositionOp,
  saveFlowSnapshotOp,
} from './ledger/gates-and-flows.js';
import { decodeInvocationMetering, mapInvocation, mapSafePoint, mapSession, mapVerification } from './ledger/mappers.js';
import { readCostRollup } from './ledger/view-queries.js';
import { decideRemediation, openRemediation, priorRemediationDecisions, readRemediation } from './ledger/remediation.js';
import { createObligationStore } from './ledger/obligation-store.js';
import {
  acceptFinalizationOp, advanceFinalizationOp, checkpointFinalizationRoleOp, closeFinalizationOp,
  getFinalizationRow, openFinalizationOp, prepareFinalizationOp,
  type FinalizationBase,
} from './ledger/finalization.js';
import { confirmExport, listExports, recordExportRequest, type ExportConfirmation, type ExportRequestFact } from './ledger/exports.js';
import { clearUnitWipOp, getUnitWipRow, listUnretainedUnitWipCommits, saveUnitWipOp, type UnitRevisionInput } from './ledger/unit-wip.js';
import {
  beginRecoveryOp,
  bumpGenerationOp,
  commitPublicationOp,
  fenceRecoveryOp,
  getCommittedReceiptRows,
  getIntentByCommitRow,
  getIntentRow,
  getRecoveryRow,
  getVerificationSourceGenerationsOp,
  listGenerationChangesOp,
  listActiveLineReceiptRows,
  listReceiptsSinceRows,
  listRecoveryRows,
  reuseVerifiedSafePointOp,
  updateRecoveryOp,
} from './ledger/projections.js';
import { getUnitVersionRow, listObjectPinRows, listUnitVersionRows, nextUnitVersionRow, releaseObjectsOp, retainObjectsOp } from './ledger/objects.js';
import { RUN_LEDGER_SCHEMA_VERSION, UninitializedLedgerSchemaError, UnsupportedLedgerSchemaError, openLedgerDatabase } from './ledger/schema.js';
import { assertSynchronousLedgerOperation, LedgerStatements } from './ledger/sql.js';
import { flowCheckpointTarget, type LedgerWritePoint, type RunLedgerOptions } from './ledger/connection-options.js';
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
  CasConflictError,
  UnitVersionConflictError,
  UnrecordedPublicationError,
  StaleGenerationError,
  LedgerFactError,
  emptyUsageCoverage,
  summarizeInvocationCosts,
  type ActivitySpanRow,
  type AttemptRow,
  type BumpGenerationOptions,
  type CommitPublicationInput,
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
  type InvocationLedgerRow,
  type InvocationMetering,
  type ListSafePointsFilter,
  type ListSpansFilter,
  type ListInvocationsFilter,
  type FinalizationAcceptance,
  type ListAttemptsFilter,
  type ListGateResultsFilter,
  type LedgerPage,
  type MergeMetricsSnapshot,
  type ObjectPin,
  type UnitVersionBinding,
  type RecordAttemptInput,
  type RecordGateDispositionInput,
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
  CasConflictError, UnitVersionConflictError, UnrecordedPublicationError, LedgerValidationError,
  RUN_LEDGER_SCHEMA_VERSION, StaleGenerationError, UninitializedLedgerSchemaError, UnsupportedLedgerSchemaError,
  decodeInvocationMetering, emptyUsageCoverage, summarizeInvocationCosts,
};
export type {
  ActivitySpanRow, AttemptRow, BumpGenerationOptions, CommitPublicationInput, CostBreakdown, CostSummary,
  EndSessionInput, EndSpanInput, FailureSummary, FlowSnapshotRow, FlowStatusSummary, GateResultRow,
  GateResultSummaryRow, IntentRow, InvocationLedgerRow, InvocationMetering, ListSafePointsFilter, ListSpansFilter,
  ListInvocationsFilter, ListAttemptsFilter, ListGateResultsFilter, MergeMetricsSnapshot, ObjectPin,
  UnitVersionBinding, RecordAttemptInput, RecordGateDispositionInput, RecordGateResultInput, RecordInvocationInput,
  RecoveryIntent, RunMetaRow, RunSessionRow, SessionCommand, SessionExitStatus, SpanStatus, StartSessionInput,
  StartSpanInput, TaskRow, UnitRow, UpsertTaskInput, UpsertUnitInput, UsageCoverage, VerificationExecution,
};

/** A durable frozen-plan binding and the source fingerprint it was planned against. */
export interface ActivePlanBinding {
  readonly planId: string;
  readonly plan: FrozenPlan;
  readonly sourceFingerprint: string;
}

export class RunLedger {
  readonly dbPath: string;
  private readonly connection: DatabaseSync;
  private readonly db: LedgerStatements;
  private readonly ownerStatement: StatementSync;
  private readonly advanceRevisionStatement: StatementSync;
  private readonly onWrite?: RunLedgerOptions['onWrite'];
  private closed = false;
  private sessionId?: string;
  private writeFailure?: Error;

  constructor(
    dbPath: string,
    options?: RunLedgerOptions,
  ) {
    this.dbPath = dbPath;
    this.onWrite = options?.onWrite;
    this.connection = openLedgerDatabase(dbPath, options?.readOnly ?? false, options?.openConnection);
    this.db = new LedgerStatements(this.connection);
    this.ownerStatement = this.connection.prepare(`SELECT c.owner_session_id, s.exit_status
      FROM run_control c LEFT JOIN run_sessions s ON s.session_id = c.owner_session_id WHERE c.singleton = 1`);
    this.advanceRevisionStatement = this.connection.prepare('UPDATE run_control SET revision = revision + 1 WHERE singleton = 1');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connection.close();
  }

  getPragma(name: string): unknown {
    const row = this.connection.prepare(`PRAGMA ${name}`).get();
    return row ? Object.values(row)[0] : undefined;
  }

  initRun(input: {
    readonly runId: RunId | string;
    readonly planHash: string;
    readonly activeCommit: string;
    readonly status?: string;
    readonly generation?: number;
  }): RunMetaRow {
    return this.writeCommand('owner', 'facts', () => {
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

  getActivePlan(): FrozenPlan | undefined { return this.getActivePlanBinding()?.plan; }

  getActivePlanBinding(): ActivePlanBinding | undefined {
    const row = this.db.prepare(`SELECT p.plan_id, p.plan_json, p.source_fingerprint FROM run_control c JOIN plan_bindings p
      ON p.plan_id = c.active_plan_id WHERE c.singleton = 1`).get();
    return typeof row?.['plan_id'] === 'string' && typeof row['plan_json'] === 'string' && typeof row['source_fingerprint'] === 'string' ? {
      planId: row['plan_id'],
      plan: parseJsonWithSchema(row['plan_json'], FrozenPlanSchema, 'plan_bindings.plan_json'),
      sourceFingerprint: row['source_fingerprint'],
    } : undefined;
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
    if (this.connection.isTransaction) throw new Error('Ledger snapshot requires an independent read transaction');
    this.connection.exec('BEGIN');
    try {
      const result = read();
      assertSynchronousLedgerOperation(result);
      this.connection.exec('COMMIT');
      return result;
    } finally {
      if (this.connection.isTransaction) this.connection.exec('ROLLBACK');
    }
  }

  updateRunStatus(expectedGeneration: number, status: string): void {
    this.withImmediateTx(expectedGeneration, (meta) => updateRunStatusOp(this.db, meta.runId, status));
  }

  // ─── Run Head, Publications & Receipts ───────────────────────────────────

  /** The accepted run head. Git branches never decide where the run is. */
  getHead(): string {
    const meta = readRunMetaRow(this.db);
    if (!meta) throw new Error('Run ledger is not initialized');
    return meta.activeCommit;
  }

  /** Accept a prepared, pinned publication with one compare-and-swap transaction. */
  commitPublication(expectedGeneration: number, input: CommitPublicationInput): { readonly safePoint?: SafePointRecord } {
    return this.withImmediateTx(expectedGeneration, meta => {
      if (input.finalization?.kind === 'private') {
        advanceFinalizationOp(this.db, meta, input.finalization, input.commitOid, input.receipt);
        return {};
      }
      if (input.finalization) return { safePoint: acceptFinalizationOp(this.db, meta, input.finalization, input) };
      if ((input.receipt.kind === 'stage' || input.receipt.kind === 'repair') && getFinalizationRow(this.db, expectedGeneration)) {
        throw new Error('Stage 5 finalization requires an explicit private publication scope');
      }
      return commitPublicationOp(this.db, meta, input);
    });
  }

  openFinalization(generation: number, base: FinalizationBase): FinalizationRevision {
    return this.withImmediateTx(generation, meta => openFinalizationOp(this.db, meta, base));
  }

  getFinalization(generation: number): FinalizationRevision | undefined {
    return getFinalizationRow(this.db, generation);
  }

  listFinalizationReceipts(id: string) {
    return getCommittedReceiptRows(this.db, undefined, id);
  }

  checkpointFinalizationRole(revision: FinalizationRevision, failingTest?: FinalizationRevision['failingTest']): void {
    this.withImmediateTx(revision.generation, meta => checkpointFinalizationRoleOp(this.db, meta, revision, failingTest));
  }

  discardFinalization(generation: number, id: string, flowIds: readonly string[]): void {
    this.withImmediateTx(generation, () => closeFinalizationOp(this.db, generation, id, flowIds));
  }

  prepareFinalization(revision: FinalizationRevision, prepared: NonNullable<FinalizationRevision['prepared']>): void {
    this.withImmediateTx(revision.generation, meta => prepareFinalizationOp(this.db, meta, revision, prepared));
  }

  acceptUnchangedFinalization(acceptance: FinalizationAcceptance): SafePointRecord {
    return this.withImmediateTx(acceptance.revision.generation, meta => acceptFinalizationOp(this.db, meta, acceptance));
  }

  private repairRevision(generation: number, expectedId?: string) {
    const revision = getFinalizationRow(this.db, generation);
    if (revision?.id !== expectedId) throw new Error('Stale finalization repair scope');
    return revision;
  }

  openRemediationBatch(generation: number, stage: 4 | 5, scope: string, batch: RemediationBatch, finalizationId?: string): void {
    this.withImmediateTx(generation, meta => openRemediation(this.db, meta, stage, scope, batch, this.repairRevision(generation, finalizationId)));
  }

  rejectRemediationPackages(generation: number, batchId: string, decisions: readonly RemediationDecision[],
    combined?: RemediationBatch['combinedVerificationFailure'], finalizationId?: string): void {
    this.withImmediateTx(generation, meta => decideRemediation(this.db, meta, batchId, decisions, combined, undefined,
      this.repairRevision(generation, finalizationId)));
  }

  getRemediationBatch(generation: number, batchId: string) {
    const read = () => readRemediation(this.db, generation, batchId);
    return this.connection.isTransaction ? read() : this.readSnapshot(read);
  }

  priorRemediationDecisions(generation: number, stage: 4 | 5, scope: string, batchId: string) {
    return priorRemediationDecisions(this.db, generation, stage, scope, batchId);
  }

  getIntent(opId: string): IntentRow | undefined {
    return getIntentRow(this.db, opId);
  }

  getReceipt(commitOid: string): PromotionReceipt | undefined {
    return getIntentByCommitRow(this.db, commitOid)?.receipt;
  }

  listReceiptsSince(fromCommit: string, toCommit: string): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
    return listReceiptsSinceRows(this.db, fromCommit, toCommit);
  }

  /** Receipts on the active line, oldest first, back to the latest rewind or the run root. */
  listActiveLineReceipts(): ReturnType<typeof listActiveLineReceiptRows> {
    return listActiveLineReceiptRows(this.db);
  }

  getCommittedReceipts(generation?: number): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
    return getCommittedReceiptRows(this.db, generation);
  }

  getUnitTip(unitId: string): string | undefined {
    return getUnitRow(this.db, unitId)?.unitCommit;
  }

  getUnitTips(unitIds: readonly string[]): Record<string, string> {
    const tips: Record<string, string> = {};
    for (const unitId of unitIds) {
      const tip = getUnitRow(this.db, unitId)?.unitCommit;
      if (tip) tips[unitId] = tip;
    }
    return tips;
  }

  nextUnitVersion(unitId: string): number {
    return nextUnitVersionRow(this.db, unitId);
  }

  getUnitVersion(unitId: string, version: number): string | undefined {
    return getUnitVersionRow(this.db, unitId, version);
  }

  listUnitVersions(unitId?: string): UnitVersionBinding[] {
    return listUnitVersionRows(this.db, unitId);
  }

  // ─── Object Retention ────────────────────────────────────────────────────

  /** Record that `holder` keeps `oid` reachable. Generation-scoped holders are released on fence. */
  retainObject(expectedGeneration: number | undefined, holder: string, oid: string, scope: 'run' | 'generation'): void {
    this.withImmediateTx(expectedGeneration, meta =>
      retainObjectsOp(this.db, holder, [oid], scope === 'generation' ? meta.generation : undefined));
  }

  releaseObject(expectedGeneration: number | undefined, holder: string): void {
    this.withImmediateTx(expectedGeneration, () => releaseObjectsOp(this.db, holder));
  }

  listObjectPins(): ObjectPin[] {
    return listObjectPinRows(this.db);
  }

  recordExportRequest(input: ExportRequestFact): number {
    return this.writeCommand('export', 'facts', () => recordExportRequest(this.db, input));
  }

  confirmExport(id: number, input: ExportConfirmation): void {
    this.writeCommand('export', 'facts', () => confirmExport(this.db, id, input));
  }

  listExports(): ReturnType<typeof listExports> {
    return listExports(this.db);
  }

  // ─── Recovery ────────────────────────────────────────────────────────────

  getRecovery(): RecoveryIntent | undefined {
    return getRecoveryRow(this.db);
  }

  listRecoveries(page?: LedgerPage): RecoveryIntent[] {
    return listRecoveryRows(this.db, page);
  }

  listGenerationChanges(page?: LedgerPage): GenerationChange[] {
    return listGenerationChangesOp(this.db, page);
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

  upsertTask(expectedGeneration: number, input: UpsertTaskInput): void {
    this.withImmediateTx(expectedGeneration, () => upsertTaskOp(this.db, expectedGeneration, input));
  }

  getUnitWip(unitId: string, generation: number): UnitRevision | undefined {
    return getUnitWipRow(this.db, unitId, generation);
  }

  listUnretainedUnitWipCommits(): string[] {
    return listUnretainedUnitWipCommits(this.db);
  }

  saveUnitWip(input: UnitRevisionInput, expectedOldCommit: string): UnitRevision {
    return this.withImmediateTx(input.state.generation, meta => saveUnitWipOp(this.db, meta, input, expectedOldCommit));
  }

  clearUnitWip(unitId: string, generation: number, expectedOldCommit?: string): void {
    this.withImmediateTx(generation, () => clearUnitWipOp(this.db, unitId, generation, expectedOldCommit));
  }

  recordAttempt(expectedGeneration: number, input: RecordAttemptInput): void {
    this.withImmediateTx(expectedGeneration, () => recordAttemptOp(this.db, expectedGeneration, input, this.sessionId));
  }

  recordSafePoint(expectedGeneration: number, safePoint: SafePointRecord): void {
    this.withImmediateTx(expectedGeneration, () => recordSafePointOp(this.db, expectedGeneration, safePoint),
      { target: { kind: 'safe-point', name: safePoint.name } });
  }

  clearPlanProjections(expectedGeneration: number): void {
    this.withImmediateTx(expectedGeneration, () => {
      clearPlanProjectionsOp(this.db);
      this.db.prepare('UPDATE run_control SET active_plan_id = NULL WHERE singleton = 1 AND active_plan_id IS NOT NULL').run();
    });
  }

  bindFrozenPlan(expectedGeneration: number, plan: FrozenPlan, sourceFingerprint: string): ActivePlanBinding {
    return this.withImmediateTx(expectedGeneration, () => {
      const planId = randomUUID();
      const verified = FrozenPlanSchema.parse(plan);
      this.db.prepare('INSERT INTO plan_bindings (plan_id, generation, plan_json, source_fingerprint) VALUES (?, ?, ?, ?)')
        .run(planId, expectedGeneration, JSON.stringify(verified), sourceFingerprint);
      clearPlanProjectionsOp(this.db);
      for (const unit of verified.units) upsertUnitOp(this.db, expectedGeneration, {
        unitId: unit.id, packageName: unit.packageName, targetPath: unit.targetPath, status: 'pending',
      });
      for (const task of verified.tasks) upsertTaskOp(this.db, expectedGeneration, {
        taskId: task.id, unitId: task.unitId, ownedPaths: task.ownedPaths, dependsOn: task.dependsOn, status: 'pending',
      });
      this.db.prepare('UPDATE run_control SET active_plan_id = ? WHERE singleton = 1').run(planId);
      return { planId, plan: verified, sourceFingerprint };
    });
  }

  upsertObligation(expectedGeneration: number, obligation: ObligationRecord): void {
    this.withImmediateTx(expectedGeneration, () => upsertObligationOp(this.db, expectedGeneration, obligation));
  }

  obligationStore(waivers: ConstructorParameters<typeof ObligationLedger>[0] = {}): ObligationStore {
    return createObligationStore(this.db, (generation, edit) => this.withImmediateTx(generation, edit), waivers);
  }

  deleteObligation(expectedGeneration: number, obligationId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteObligationOp(this.db, obligationId));
  }

  recordGateDisposition(expectedGeneration: number, input: RecordGateDispositionInput): void {
    this.withImmediateTx(expectedGeneration, () => {
      this.requireExecutionSession(input.sessionId);
      recordGateDispositionOp(this.db, expectedGeneration, input);
    });
  }

  getGateResult(id: string): GateResultRow | undefined {
    return getGateResultRow(this.db, id);
  }

  beginVerification(generation: number, input: Parameters<typeof beginVerificationOp>[3]): string {
    return this.withImmediateTx(generation, () => beginVerificationOp(this.db, generation, this.sessionId, input));
  }

  endVerification(generation: number, id: string, passed: boolean, gates: readonly RecordGateResultInput[]): void {
    this.withImmediateTx(generation, () => endVerificationOp(this.db, generation, this.sessionId, id, passed, gates));
  }

  listVerifications(generation?: number, treeOid?: string): VerificationExecution[] {
    return this.db.prepare('SELECT * FROM verification_runs WHERE (? IS NULL OR generation = ?) AND (? IS NULL OR tree_oid = ?) ORDER BY rowid')
      .all(generation ?? null, generation ?? null, treeOid ?? null, treeOid ?? null).map(mapVerification);
  }

  saveFlowSnapshot(expectedGeneration: number, flowId: string, snapshot: unknown): void {
    this.withImmediateTx(expectedGeneration, () => saveFlowSnapshotOp(this.db, expectedGeneration, flowId, snapshot),
      { projected: false, target: this.onWrite && flowCheckpointTarget(flowId, snapshot) });
  }

  deleteFlowSnapshot(expectedGeneration: number, flowId: string): void {
    this.withImmediateTx(expectedGeneration, () => deleteFlowSnapshotOp(this.db, flowId), { projected: false });
  }

  getStageOutputs(flowId: string, generation: number): Record<string, unknown> {
    return getStageOutputsMap(this.db, flowId, generation);
  }

  listSafePoints(filter?: ListSafePointsFilter): SafePointRecord[] {
    return listSafePointRows(this.db, filter);
  }

  listSafeCutNames(): string[] {
    return this.db.prepare(`SELECT name FROM safe_points WHERE current_record = 1 AND kind = 'cut'
      AND name GLOB 'cut-*' ORDER BY id`).all().map(row => String(row['name']));
  }

  nextSafeCutName(): string {
    const row = this.db.prepare(`SELECT COALESCE(MAX(CAST(substr(name, 5) AS INTEGER)), 0) + 1 AS next
      FROM safe_points WHERE name GLOB 'cut-[0-9]*' AND substr(name, 5) NOT GLOB '*[^0-9]*'`).get();
    return `cut-${Number(row!['next'])}`;
  }

  listSafePointHistory(options?: { page?: LedgerPage; newest?: boolean; activeLine?: boolean }): { readonly id: string; readonly activeLine: boolean; readonly point: SafePointRecord }[] {
    const { page, newest, activeLine } = options ?? {};
    return this.db.prepare(`SELECT rowid AS id, * FROM safe_points ${activeLine ? 'WHERE active_line = 1' : ''}
      ORDER BY rowid ${newest ? 'DESC' : 'ASC'} ${page ? 'LIMIT ? OFFSET ?' : ''}`).all(...(page ? [page.limit, page.offset] : [])).map(row => ({
      id: String(row['id']), activeLine: row['active_line'] === 1, point: mapSafePoint(this.db, row),
    }));
  }

  getHistoricalSafePoint(id: string): SafePointRecord | undefined {
    const row = this.db.prepare('SELECT * FROM safe_points WHERE rowid = ?').get(id);
    return row && mapSafePoint(this.db, row);
  }

  reuseVerifiedSafePoint(expectedGeneration: number, treeOid: string): void {
    this.withImmediateTx(expectedGeneration, () => reuseVerifiedSafePointOp(this.db, expectedGeneration, treeOid));
  }

  getVerificationSourceGenerations(generation: number, treeOid: string): number[] {
    return getVerificationSourceGenerationsOp(this.db, generation, treeOid);
  }

  listEffectiveGateResults(generation: number, treeOid: string): GateResultRow[] {
    return this.getVerificationSourceGenerations(generation, treeOid).flatMap(source =>
      this.listGateResults({ generation: source, treeOid, passed: source === generation ? undefined : true }));
  }

  getSafePoint(name: string): SafePointRecord | undefined {
    return getSafePointRow(this.db, name);
  }

  listUnits(page?: LedgerPage): UnitRow[] {
    return listUnitRows(this.db, page);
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

  listObligations(filter?: { readonly status?: ObligationStatus; readonly unitId?: string; readonly page?: LedgerPage }): ObligationRecord[] {
    return listObligationRows(this.db, filter);
  }

  getObligation(id: string): ObligationRecord | undefined {
    return getObligationRow(this.db, id);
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
    return getFlowSnapshotRow(this.db, flowId);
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

  getCostSummary(breakdowns = true): CostSummary {
    return readCostRollup(this.connection, breakdowns);
  }

  getActiveLineSafePoint(name: string) {
    const row = this.db.prepare('SELECT * FROM safe_points WHERE name = ? AND active_line = 1 ORDER BY rowid LIMIT 1').get(name);
    return row && mapSafePoint(this.db, row);
  }

  readReportFacts(requestedTreeOid?: string) {
    return this.readSnapshot(() => {
      const meta = this.getRunMeta();
      const final = this.getActiveLineSafePoint('final') ?? this.getActiveLineSafePoint('verified');
      const finalTreeOid = requestedTreeOid ?? final?.treeOid ?? '';
      const failedAttempts = this.db.prepare(`SELECT COUNT(*) AS count FROM attempts
        WHERE status = 'failed' AND (?1 IS NULL OR generation = ?1)`).get(meta?.generation ?? null)?.['count'];
      if (typeof failedAttempts !== 'number') throw new LedgerFactError('Could not read the recorded failed-attempt count');
      return {
        meta,
        revision: this.getRevision()?.revision,
        safePoints: this.listSafePoints(),
        units: this.listUnits(),
        tasks: this.listTasks(),
        obligations: this.listObligations(),
        gateRows: meta && finalTreeOid ? this.listEffectiveGateResults(meta.generation, finalTreeOid) : [],
        finalTreeOid,
        cost: this.getCostSummary(),
        merge: this.getCumulativeMergeMetrics(),
        sessions: this.listSessions(),
        plan: this.getActivePlan(),
        failedTaskAttempts: failedAttempts,
      };
    });
  }

  getFailures(generation?: number): FailureSummary {
    return getFailureSummary(this.db, generation);
  }

  /** Runtime calls this only while holding both run and target exclusion. */
  startSession(input: StartSessionInput, runId = this.getRunIdentity()): RunSessionRow {
    if (!runId) throw new Error('Run identity is required to acquire ledger ownership');
    const session = this.writeCommand('claim', 'facts', () => claimSessionOp(this.db, runId, readRunMetaRow(this.db), input));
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
    this.writeCommand('owner', 'facts', () => {
      this.requireExecutionSession(sessionId);
      endSessionOp(this.db, sessionId, input);
      const meta = readRunMetaRow(this.db);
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

  private withImmediateTx<T>(
    expectedGeneration: number | undefined,
    fn: (meta: RunMetaRow) => T,
    options: { readonly projected?: false; readonly target?: LedgerWritePoint['target'] } = {},
  ): T {
    return this.writeCommand('owner', options.projected === false ? 'checkpoint' : 'facts', () => {
      const meta = readRunMetaRow(this.db);
      if (!meta) throw new Error('RunLedger has not been initialized (run_meta is empty)');
      if (expectedGeneration !== undefined && meta.generation !== expectedGeneration) {
        throw new StaleGenerationError(expectedGeneration, meta.generation);
      }
      return fn(meta);
    }, options.target);
  }

  private writeCommand<T>(authority: LedgerWritePoint['authority'], visibility: 'facts' | 'checkpoint', perform: () => T, target?: LedgerWritePoint['target']): T {
    if (this.writeFailure) throw this.writeFailure;
    if (this.connection.isTransaction) throw new Error('Ledger commands require an independent write transaction');
    this.db.beginCommand();
    const notify = (phase: LedgerWritePoint['phase']) => {
      assertSynchronousLedgerOperation(this.onWrite?.({ phase, authority, visibility, sessionId: this.sessionId, target }));
    };
    let result: T;
    try {
      notify('beforeBegin');
      this.connection.exec('BEGIN IMMEDIATE');
      if (authority === 'owner') this.assertOwner();
      result = perform();
      assertSynchronousLedgerOperation(result);
      if (this.writeFailure) throw this.writeFailure;
      if (visibility === 'facts' && this.db.changed && this.advanceRevisionStatement.run().changes !== 1) {
        throw new LedgerFactError('Cannot advance ledger revision: run control row missing');
      }
      notify('beforeCommit');
      this.connection.exec('COMMIT');
    } catch (err) {
      const failure = this.noteWriteFailure(err);
      if (this.connection.isTransaction) {
        try {
          this.connection.exec('ROLLBACK');
        } catch (rollbackError) {
          this.writeFailure = new AggregateError([failure, rollbackError], 'Ledger transaction and rollback failed');
          throw this.writeFailure;
        }
        try {
          notify('afterRollback');
        } catch (observerError) {
          throw new AggregateError([failure, observerError], 'Ledger rollback observer failed');
        }
      }
      throw failure;
    } finally {
      this.db.endCommand();
    }
    notify('afterCommit');
    return result;
  }

  private noteWriteFailure(error: unknown): unknown {
    if (this.sessionId === undefined || !(error instanceof Error)
      || !(error instanceof LedgerFactError || error instanceof LedgerValidationError || error instanceof z.ZodError
        || ('code' in error && String(error.code).includes('SQLITE')))) return error;
    this.writeFailure ??= new Error(`Required run ledger write failed: ${error.message}`, { cause: error });
    return this.writeFailure;
  }
}
