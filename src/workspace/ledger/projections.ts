import { stringifyStructuredFacts } from './structured-json.js';
/**
 * Intent projections, receipt replay, recovery intents, promotion cuts,
 * and generation rewind logic for `run.db`.
 *
 * @module workspace/ledger/projections
 */

import { isDeepStrictEqual } from 'node:util';
import { getTaskRow, getUnitRow, recordUnitCertificateOp, upsertTaskOp, upsertUnitOp } from './entities.js';
import type { LedgerSql } from './sql.js';
import {
  PromotionReceiptSchema,
  UnitCertificateSchema,
  type ObligationWitness,
  type PromotionReceipt,
  type UnitCertificate,
} from '../../spec/contracts.js';
import { RecoveryIntentSchema, parseJsonWithSchema } from '../ledger-schemas.js';
import {
  mapIntent,
  mapPromotionCut,
  mapUnit,
  optStr,
  num,
  serializeObligationEvidence,
  str,
  type RawRow,
} from './mappers.js';
import { interruptExecutionOp } from './telemetry.js';
import type {
  BumpGenerationOptions,
  CommitPublicationInput,
  IntentRow,
  PendingIntentInput,
  PromotionCut,
  RecoveryIntent,
  RunMetaRow,
} from './types.js';

export function getIntentRow(db: LedgerSql, opId: string): IntentRow | undefined {
  const row = db
    .prepare(
      `SELECT op_id, generation, kind, task_id, unit_id, expected_parent,
              candidate_tree, result_tree, receipt_json, state, commit_oid, created_at, committed_at
       FROM intents WHERE op_id = ?`,
    )
    .get(opId) as RawRow | undefined;
  return row ? mapIntent(row) : undefined;
}

export function getPendingIntentRows(db: LedgerSql): IntentRow[] {
  const rows = db
    .prepare(
      `SELECT op_id, generation, kind, task_id, unit_id, expected_parent,
              candidate_tree, result_tree, receipt_json, state, commit_oid,
              created_at, committed_at
       FROM intents WHERE state = 'pending' ORDER BY created_at ASC`,
    )
    .all() as RawRow[];
  return rows.map((row) => mapIntent(row));
}

export function getCommittedReceiptRows(
  db: LedgerSql,
  generation?: number,
): Array<{ readonly commitOid: string; readonly receipt: PromotionReceipt }> {
  const rows = (
    generation !== undefined
      ? db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             WHERE state = 'committed' AND generation = ? ORDER BY committed_at ASC, rowid ASC`,
          )
          .all(generation)
      : db
          .prepare(
            `SELECT commit_oid, receipt_json FROM intents
             WHERE state = 'committed' ORDER BY committed_at ASC, rowid ASC`,
          )
          .all()
  ) as RawRow[];
  return rows.map((row) => ({
    commitOid: str(row['commit_oid']),
    receipt: parseJsonWithSchema(
      str(row['receipt_json']),
      PromotionReceiptSchema,
      `intents.receipt_json (${str(row['commit_oid'])})`,
    ),
  }));
}

export function recordPendingIntentOp(
  db: LedgerSql,
  meta: RunMetaRow,
  input: PendingIntentInput,
): void {
  const receipt = PromotionReceiptSchema.parse(input.receipt);
  if (receipt.runId !== meta.runId || receipt.generation !== meta.generation || receipt.opId !== input.opId
    || receipt.kind !== input.kind || receipt.taskId !== input.taskId || receipt.unitId !== input.unitId
    || receipt.expectedParentCommit !== input.expectedParent || receipt.resultTreeOid !== input.resultTree
    || receipt.candidateTreeOid !== input.candidateTree) {
    throw new LedgerFactError(`Intent ${input.opId} does not match its publication receipt`);
  }
  const existing = getIntentRow(db, input.opId);
  if (
    existing
    && (existing.state === 'committed'
      || existing.generation !== meta.generation
      || existing.kind !== input.kind
      || existing.taskId !== input.taskId
      || existing.unitId !== input.unitId)
  ) {
    throw new Error(`Intent ${input.opId} already exists (${existing.state}) with a different identity`);
  }
  const receiptJson = stringifyStructuredFacts(receipt);
  if (existing?.state === 'pending' && matchesRecordedReceipt(existing, receiptJson)) return;
  const createdAt = existing?.createdAt ?? input.createdAt ?? new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO intents (
         op_id, generation, kind, task_id, unit_id, expected_parent,
         candidate_tree, result_tree, receipt_json, state, commit_oid,
         created_at, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)
      ON CONFLICT(op_id) DO UPDATE SET
        generation = excluded.generation, kind = excluded.kind, task_id = excluded.task_id, unit_id = excluded.unit_id,
        expected_parent = excluded.expected_parent, candidate_tree = excluded.candidate_tree, result_tree = excluded.result_tree,
        receipt_json = excluded.receipt_json, state = 'pending', commit_oid = NULL, created_at = excluded.created_at, committed_at = NULL
      WHERE intents.state IN ('aborted', 'pending')`,
    )
    .run(
      input.opId,
      meta.generation,
      input.kind,
      input.taskId ?? null,
      input.unitId ?? null,
      input.expectedParent,
      input.candidateTree ?? null,
      input.resultTree,
      receiptJson,
      createdAt,
    );
  if (result.changes === 0) throw new Error(`Intent ${input.opId} could not be reopened`);
}

function matchesRecordedReceipt(intent: IntentRow, receiptJson: string): boolean {
  return isDeepStrictEqual(intent.receipt, parseJsonWithSchema(receiptJson, PromotionReceiptSchema, 'publication receipt'));
}

export function commitPublicationOp(db: LedgerSql, meta: RunMetaRow, input: CommitPublicationInput): void {
  const existing = getIntentRow(db, input.opId);
  const receipt = input.receipt ?? existing?.receipt;
  if (!receipt || receipt.opId !== input.opId) {
    throw new LedgerFactError(`No matching publication receipt for ${input.opId}`);
  }
  applyPublication(db, meta, receipt, input.commitOid, existing);
}

export function abortIntentOp(db: LedgerSql, opId: string): void {
  db.prepare(`UPDATE intents SET state = 'aborted' WHERE op_id = ? AND state = 'pending'`).run(opId);
}

export function getRecoveryRow(db: LedgerSql): RecoveryIntent | undefined {
  const row = db
    .prepare(`SELECT r.data_json FROM run_control c JOIN recovery_intents r ON r.id = c.active_recovery_id
      WHERE c.singleton = 1`)
    .get() as RawRow | undefined;
  return row
    ? parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json')
    : undefined;
}

export function listRecoveryRows(db: LedgerSql, page?: import('./types.js').LedgerPage): RecoveryIntent[] {
  return db.prepare(`SELECT data_json FROM recovery_intents ORDER BY rowid ${page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`)
    .all(...(page ? [page.limit, page.offset] : [])).map(row =>
    parseJsonWithSchema(str(row['data_json']), RecoveryIntentSchema, 'recovery_intents.data_json'));
}

export function listGenerationChangesOp(db: LedgerSql, page?: import('./types.js').LedgerPage): GenerationChange[] {
  return db.prepare(`SELECT * FROM generation_changes ORDER BY generation ${page ? 'DESC LIMIT ? OFFSET ?' : 'ASC'}`)
    .all(...(page ? [page.limit, page.offset] : [])).map(row => ({
    generation: num(row['generation']), previousGeneration: num(row['previous_generation']),
    sessionId: optStr(row['session_id']), recoveryId: optStr(row['recovery_id']), reason: optStr(row['reason']),
    targetCommit: str(row['target_commit']), recordedAt: str(row['recorded_at']),
  }));
}

export function reuseVerifiedSafePointOp(db: LedgerSql, generation: number, treeOid: string): void {
  const recovery = getRecoveryRow(db);
  if (recovery?.kind !== 'rewind' || recovery.target !== 'verified' || recovery.state !== 'done'
    || recovery.generation !== generation || recovery.targetSafePointId === undefined
    || recovery.treeOid !== treeOid) throw new LedgerFactError('Verification reuse requires an exact completed rewind to verified');
  if (!db.prepare('SELECT 1 FROM safe_points WHERE id = ? AND tree_oid = ? AND generation < ?')
    .get(recovery.targetSafePointId, treeOid, generation)) throw new LedgerFactError('Invalid source safe point for verification reuse');
  db.prepare(`INSERT INTO verification_reuses (generation, tree_oid, source_safe_point_id, recovery_id)
    VALUES (?, ?, ?, ?) ON CONFLICT(generation, tree_oid) DO NOTHING`)
    .run(generation, treeOid, recovery.targetSafePointId, recovery.id);
}

export function getVerificationSourceGenerationsOp(db: LedgerSql, generation: number, treeOid: string): number[] {
  return db.prepare(`WITH RECURSIVE sources(generation) AS (
      SELECT ? UNION ALL
      SELECT sp.generation FROM sources s JOIN verification_reuses r ON r.generation = s.generation
      JOIN safe_points sp ON sp.id = r.source_safe_point_id WHERE r.tree_oid = ? AND sp.generation < s.generation
    ) SELECT generation FROM sources ORDER BY generation`)
    .all(generation, treeOid).map(row => num(row['generation']));
}
export function beginRecoveryOp(
  db: LedgerSql,
  input: Omit<RecoveryIntent, 'state' | 'generation' | 'commitOid'>,
): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (existing && existing.state !== 'done') {
    if (existing.kind !== input.kind || existing.target !== input.target) {
      throw new Error(`Another recovery is already pending: ${existing.id}`);
    }
    return existing;
  }
  if (existing?.id === input.id && existing.state === 'done') return existing;
  const value: RecoveryIntent = { ...input, state: 'pending' };
  db.prepare('INSERT INTO recovery_intents (id, data_json) VALUES (?, ?)').run(
    input.id,
    stringifyStructuredFacts(value),
  );
  db.prepare('UPDATE run_control SET active_recovery_id = ? WHERE singleton = 1').run(input.id);
  return value;
}

export function fenceRecoveryOp(db: LedgerSql, meta: RunMetaRow, id: string): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (!existing || existing.id !== id) throw new Error(`Recovery intent not found: ${id}`);
  if (existing.state !== 'pending') return existing;
  const preservedStages = existing.kind === 'retry'
    ? ['stage0', 'stage1', 'stage2']
    : existing.target === 'init'
      ? ['stage0']
      : existing.target === 'plan'
        ? ['stage0', 'stage1']
        : existing.target === 'skeleton' || existing.target.startsWith('cut-')
          ? ['stage0', 'stage1', 'stage2']
          : existing.target === 'oracle' || existing.target === 'verified'
            ? ['stage0', 'stage1', 'stage2', 'stage3', 'stage4']
            : existing.target === 'final'
              ? ['stage0', 'stage1', 'stage2', 'stage3', 'stage4', 'stage5']
              : ['stage0', 'stage1', 'stage2'];
  const generation = bumpGenerationOp(db, meta, existing.oldTip, {
    preservedUnitCerts: existing.preservedUnitCerts,
    preservedTaskIds: new Set(existing.preservedTasks.map((t) => t.taskId)),
    preservedStages,
    retainedSafePointIds: existing.retainedSafePointIds,
  }, { recoveryId: existing.id, targetCommit: existing.targetCommit });
  const value: RecoveryIntent = { ...existing, state: 'fenced', generation };
  db.prepare('UPDATE recovery_intents SET data_json = ? WHERE id = ?').run(stringifyStructuredFacts(value), id);
  return value;
}

export function updateRecoveryOp(
  db: LedgerSql,
  id: string,
  patch: Pick<Partial<RecoveryIntent>, 'state' | 'commitOid' | 'retryObligationsCleaned'>,
): RecoveryIntent {
  const existing = getRecoveryRow(db);
  if (!existing || existing.id !== id) throw new Error(`Recovery intent not found: ${id}`);
  const value = { ...existing, ...patch };
  db.prepare('UPDATE recovery_intents SET data_json = ?1 WHERE id = ?2 AND data_json IS NOT ?1').run(stringifyStructuredFacts(value), id);
  return value;
}

export function reservePromotionCutOp(
  db: LedgerSql,
  expectedGeneration: number,
  opId: string,
  name: string,
  unitCerts: readonly UnitCertificate[],
): PromotionCut {
  const existing = db
    .prepare('SELECT op_id, generation, name, certs_json, state FROM promotion_cuts WHERE op_id = ?')
    .get(opId) as RawRow | undefined;
  if (existing) return mapPromotionCut(existing);
  const reserved = db
    .prepare('SELECT name FROM promotion_cuts WHERE name = ? UNION SELECT name FROM safe_points WHERE name = ?')
    .get(name, name);
  if (reserved) throw new Error(`Safe cut is already reserved: ${name}`);
  db.prepare(`INSERT INTO promotion_cuts (op_id, generation, name, certs_json, state) VALUES (?, ?, ?, ?, 'pending')`)
    .run(opId, expectedGeneration, name, stringifyStructuredFacts(unitCerts));
  return { opId, generation: expectedGeneration, name, unitCerts, state: 'pending' };
}

export function listPromotionCutRows(db: LedgerSql, generation: number): PromotionCut[] {
  const rows = db
    .prepare('SELECT op_id, generation, name, certs_json, state FROM promotion_cuts WHERE generation = ? ORDER BY rowid')
    .all(generation) as RawRow[];
  return rows.map((row) => mapPromotionCut(row));
}

export function finishPromotionCutOp(db: LedgerSql, opId: string): void {
  db.prepare(`UPDATE promotion_cuts SET state = 'done' WHERE op_id = ? AND state = 'pending'`).run(opId);
}

export function discardPromotionCutOp(db: LedgerSql, opId: string): void {
  db.prepare(`DELETE FROM promotion_cuts WHERE op_id = ? AND state = 'pending'`).run(opId);
}

function replayUnitPublishReceipt(
  db: LedgerSql,
  parsed: PromotionReceipt,
  commitOid: string,
  now: string,
): void {
  const unitId = parsed.unitId!;
  db.prepare(
    `UPDATE tasks
     SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0,
         authored_tree = COALESCE(?, authored_tree)
     WHERE unit_id = ?`,
  ).run(commitOid, parsed.generation, parsed.unitMeta?.taskAuthoredTreeOid ?? parsed.candidateTreeOid ?? null, unitId);

  const metaInfo = parsed.unitMeta;
  if (metaInfo) {
    const recoveredCert: UnitCertificate = UnitCertificateSchema.parse({
      unitId,
      generation: parsed.generation,
      planHash: metaInfo.certificatePlanHash ?? parsed.planHash,
      treeOid: parsed.resultTreeOid,
      commitOid,
      status: metaInfo.status,
      unitVersion: metaInfo.unitVersion,
      dependencyVersions: metaInfo.dependencyVersions,
      ...(metaInfo.profileFingerprint !== undefined ? { profileFingerprint: metaInfo.profileFingerprint } : {}),
      evidenceClass: metaInfo.evidenceClass,
      ...(metaInfo.openAuditDebt && metaInfo.openAuditDebt.length > 0
        ? { openAuditDebt: metaInfo.openAuditDebt }
        : {}),
      prerequisiteContracts: metaInfo.prerequisiteContracts,
      checks: parsed.gateEvidence,
      certifiedAt: parsed.timestamp,
    });
    if (!getUnitRow(db, unitId) && metaInfo.targetPath !== undefined) {
      upsertUnitOp(db, parsed.generation, {
        unitId, targetPath: metaInfo.targetPath, packageName: metaInfo.packageName, status: recoveredCert.status,
      });
    }
    recordUnitCertificateOp(db, parsed.generation, recoveredCert);

    for (const debt of metaInfo.openAuditDebt ?? []) {
      const obId = `audit-debt:${unitId}:${debt.id}`;
      db.prepare(
        `INSERT INTO obligations (
           obligation_id, kind, subject, owner_task_id, unit_id,
           status, evidence_tree, evidence_json, waiver_reason, generation, updated_at
         ) VALUES (?, 'audit-debt', ?, NULL, ?, 'open', NULL, NULL, NULL, ?, ?)
         ON CONFLICT(obligation_id) DO NOTHING`,
      ).run(obId, `[${debt.category}] ${debt.filePath ?? metaInfo.targetPath ?? unitId}: ${debt.message}`, unitId, parsed.generation, now);
    }
    dischargePublicationObligations(db, recoveredCert, metaInfo.obligationEffects ?? [], now);
  } else {
    db.prepare(`UPDATE units SET unit_commit = ?, generation = ? WHERE unit_id = ?`).run(
      commitOid,
      parsed.generation,
      unitId,
    );
  }
}

function dischargePublicationObligations(
  db: LedgerSql,
  cert: UnitCertificate,
  effects: NonNullable<NonNullable<PromotionReceipt['unitMeta']>['obligationEffects']>,
  timestamp: string,
): void {
  const update = db.prepare(`UPDATE obligations
    SET status = 'discharged', evidence_tree = ?, evidence_json = ?, waiver_reason = NULL, generation = ?, updated_at = ?
    WHERE obligation_id = ? AND kind = ? AND status = ?`);
  for (const effect of effects) {
    const { unitId, unitVersion, commitOid, treeOid, status, evidenceClass } = cert;
    const placeholder = effect.kind === 'skeleton-placeholder';
    const summary = effect.kind === 'audit-debt' ? `Superseded by Unit Gate audit (${status}) for unit "${unitId}"`
      : placeholder ? `Placeholder certified in unit "${unitId}@v${unitVersion}" (${status})`
        : `Unit "${unitId}@v${unitVersion}" reached ${status} (${evidenceClass})`;
    const witness: ObligationWitness = {
      kind: 'unit-certificate', unitId, unitVersion, certCommitOid: commitOid, treeOid, status, evidenceClass, summary,
      ...(placeholder && effect.originTask ? { provenance: `task:${effect.originTask}` } : {}),
    };
    if (update.run(treeOid, serializeObligationEvidence(summary, witness), cert.generation, timestamp,
      effect.id, effect.kind, placeholder ? 'discharged' : 'open').changes !== 1) {
      throw new LedgerFactError(`Publication cannot discharge unmatched obligation ${effect.id}`);
    }
  }
}

function replayApiEvolutionReceipt(
  db: LedgerSql,
  parsed: PromotionReceipt,
  commitOid: string,
): void {
  const unitId = parsed.unitId!;
  const metaInfo = parsed.unitMeta;
  const existingTargetRow = db
    .prepare(
      'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
    )
    .get(unitId) as RawRow | undefined;
  if (existingTargetRow) {
    const existingTarget = mapUnit(existingTargetRow);
    const nextVer = metaInfo?.unitVersion ?? Math.max(1, existingTarget.unitVersion + 1);
    if (existingTarget.cert) {
      const nextCert = UnitCertificateSchema.parse({
        ...existingTarget.cert,
        generation: parsed.generation,
        unitVersion: nextVer,
        commitOid,
        treeOid: parsed.resultTreeOid,
        ...(metaInfo ? { status: metaInfo.status, dependencyVersions: metaInfo.dependencyVersions } : {}),
        checks: [...existingTarget.cert.checks, ...parsed.gateEvidence.slice(0, metaInfo?.certificationGateCount)],
        certifiedAt: parsed.timestamp,
      });
      db.prepare(
        `UPDATE units
         SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
         WHERE unit_id = ?`,
      ).run(
        parsed.generation,
        nextCert.status,
        nextCert.unitVersion,
        commitOid,
        commitOid,
        parsed.resultTreeOid,
        stringifyStructuredFacts(nextCert),
        unitId,
      );
    } else {
      db.prepare(`UPDATE units SET generation = ?, unit_version = ?, unit_commit = ? WHERE unit_id = ?`).run(
        parsed.generation,
        nextVer,
        commitOid,
        unitId,
      );
    }
  } else if (metaInfo?.targetPath) {
    upsertUnitOp(db, parsed.generation, {
      unitId, targetPath: metaInfo.targetPath, packageName: metaInfo.packageName,
      status: metaInfo.status, unitVersion: metaInfo.unitVersion, unitCommit: commitOid,
    });
  }

  for (const dep of metaInfo?.upgradedDependents ?? []) {
    const depRow = db
      .prepare(
        'SELECT unit_id, generation, package_name, target_path, status, unit_version, unit_commit, cert_commit, cert_tree, cert_json FROM units WHERE unit_id = ?',
      )
      .get(dep.unitId) as RawRow | undefined;
    if (!depRow) continue;
    const mapped = mapUnit(depRow);
    if (!mapped.cert) continue;
    const nextDepCert = UnitCertificateSchema.parse({
      ...mapped.cert,
      generation: parsed.generation,
      ...(dep.coEvolved
        ? {
            unitVersion: dep.unitVersion ?? mapped.cert.unitVersion + 1,
            commitOid,
            treeOid: parsed.resultTreeOid,
          }
        : {}),
      dependencyVersions: {
        ...mapped.cert.dependencyVersions,
        [unitId]: commitOid,
      },
      prerequisiteContracts: {
        ...mapped.cert.prerequisiteContracts,
        [unitId]: parsed.resultTreeOid,
      },
      certifiedAt: parsed.timestamp,
    });
    db.prepare(
      `UPDATE units
       SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
       WHERE unit_id = ?`,
    ).run(
      parsed.generation,
      nextDepCert.status,
      nextDepCert.unitVersion,
      nextDepCert.commitOid,
      nextDepCert.commitOid,
      nextDepCert.treeOid,
      stringifyStructuredFacts(nextDepCert),
      dep.unitId,
    );
  }
}

export function replayCommittedReceiptOp(
  db: LedgerSql,
  meta: RunMetaRow,
  receipt: PromotionReceipt,
  commitOid: string,
): void {
  applyPublication(db, meta, receipt, commitOid, getIntentRow(db, receipt.opId));
}

function applyPublication(
  db: LedgerSql,
  meta: RunMetaRow,
  receipt: PromotionReceipt,
  commitOid: string,
  existing: IntentRow | undefined,
): void {
  const parsed = PromotionReceiptSchema.parse(receipt);
  if (parsed.runId !== meta.runId || parsed.generation !== meta.generation) {
    throw new LedgerFactError(`Publication ${parsed.opId} does not match the active run and generation`);
  }
  const receiptJson = stringifyStructuredFacts(parsed);
  const now = parsed.timestamp;
  if (existing && !matchesRecordedReceipt(existing, receiptJson)) {
    throw new LedgerFactError(`Publication receipt differs from intent ${parsed.opId}`);
  }
  if (existing?.state === 'committed') {
    if (existing.commitOid !== commitOid) {
      throw new LedgerFactError(`Intent ${parsed.opId} already committed to ${existing.commitOid}, cannot re-commit to ${commitOid}`);
    }
    return;
  }
  if (existing) {
    db.prepare(
      `UPDATE intents
       SET state = 'committed', commit_oid = ?, committed_at = ?
       WHERE op_id = ?`,
    ).run(commitOid, now, parsed.opId);
  } else {
    db.prepare(
      `INSERT INTO intents (
         op_id, generation, kind, task_id, unit_id, expected_parent,
         candidate_tree, result_tree, receipt_json, state, commit_oid,
         created_at, committed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?)`,
    ).run(
      parsed.opId,
      parsed.generation,
      parsed.kind,
      parsed.taskId ?? null,
      parsed.unitId ?? null,
      parsed.expectedParentCommit,
      parsed.candidateTreeOid ?? null,
      parsed.resultTreeOid,
      receiptJson,
      commitOid,
      parsed.timestamp,
      now,
    );
  }

  if (parsed.kind === 'task' && parsed.taskId) {
    const candidateTree = parsed.candidateTreeOid ?? existing?.candidateTree;
    if (parsed.taskBinding && parsed.unitId) {
      upsertTaskOp(db, parsed.generation, {
        ...parsed.taskBinding, taskId: parsed.taskId, unitId: parsed.unitId, status: 'integrated',
        integratedCommit: commitOid, authoredTree: candidateTree,
        lastAttemptId: getTaskRow(db, parsed.taskId)?.lastAttemptId,
      });
    } else {
      db.prepare(
        `UPDATE tasks
         SET status = 'integrated', integrated_commit = ?, generation = ?, wip_completed = 0,
             authored_tree = COALESCE(?, authored_tree)
         WHERE task_id = ?`,
      ).run(commitOid, parsed.generation, candidateTree ?? null, parsed.taskId);
    }
  } else if (parsed.kind === 'unit-publish' && parsed.unitId) {
    replayUnitPublishReceipt(db, parsed, commitOid, now);
  } else if (parsed.kind === 'api-evolution' && parsed.unitId) {
    replayApiEvolutionReceipt(db, parsed, commitOid);
  }

  db.prepare('UPDATE run_meta SET active_commit = ?, updated_at = ? WHERE run_id = ?').run(
    commitOid,
    now,
    meta.runId,
  );
}

export function bumpGenerationOp(
  db: LedgerSql,
  meta: RunMetaRow,
  newActiveCommit: string,
  options?: BumpGenerationOptions,
  cause?: { readonly reason: string } | { readonly recoveryId: string; readonly targetCommit: string },
): number {
  const nextGeneration = meta.generation + 1;
  const now = new Date().toISOString();
  if (!cause) throw new Error('Generation change requires a recorded cause');
  db.prepare(`INSERT INTO generation_changes
    (generation, previous_generation, session_id, recovery_id, reason, target_commit, recorded_at)
    VALUES (?, ?, (SELECT owner_session_id FROM run_control WHERE singleton = 1), ?, ?, ?, ?)`)
    .run(nextGeneration, meta.generation, 'recoveryId' in cause ? cause.recoveryId : null,
      'reason' in cause ? cause.reason : null, 'targetCommit' in cause ? cause.targetCommit : newActiveCommit, now);

  db.prepare(
    `UPDATE run_meta
     SET generation = ?,
         active_commit = ?,
         status = CASE WHEN status IN ('completed', 'failed', 'cancelled') THEN 'stopped' ELSE status END,
         updated_at = ?
     WHERE run_id = ?`,
  ).run(nextGeneration, newActiveCommit, now, meta.runId);

  db.prepare(`UPDATE intents SET state = 'aborted' WHERE state = 'pending'`).run();
  db.prepare('DELETE FROM flow_snapshots').run();
  db.prepare('DELETE FROM stage4_pending_handoffs').run();
  const stages = ['stage0', 'stage1', 'stage2', 'stage3', 'stage4', 'stage5'];
  const lastPreservedStage = stages.findLastIndex(stage => options?.preservedStages?.includes(stage));
  db.prepare(`UPDATE run_control SET current_stage = ?,
    active_plan_id = CASE WHEN ? THEN active_plan_id ELSE NULL END,
    proposal_json = CASE WHEN ? THEN proposal_json ELSE NULL END WHERE singleton = 1`)
    .run(lastPreservedStage < 0 ? null : lastPreservedStage, Number(options?.preservedStages?.includes('stage2') ?? false),
      Number(options?.preservedStages?.includes('stage1') ?? false));

  const stageSafePoints = ['init', 'plan', 'skeleton', null, 'oracle', 'verified'];
  const preservedSafePoints = stageSafePoints.slice(0, lastPreservedStage + 1).filter(name => name !== null);
  const priorPoints = db.prepare('SELECT name FROM safe_points WHERE active_line = 1 AND current_record = 1').all();
  const retire = db.prepare('UPDATE safe_points SET active_line = 0 WHERE name = ? AND active_line = 1');
  for (const point of priorPoints) {
    const name = str(point['name']);
    if (!preservedSafePoints.includes(name) && !(name === 'final' && lastPreservedStage === 5)) retire.run(name);
  }
  if (options?.retainedSafePointIds !== undefined) {
    db.prepare('UPDATE safe_points SET active_line = 0 WHERE active_line = 1').run();
    const activate = db.prepare('UPDATE safe_points SET active_line = 1 WHERE rowid = ?');
    for (const id of options.retainedSafePointIds) {
      if (activate.run(id).changes !== 1) throw new Error(`Unknown retained safe-point receipt ${id}`);
    }
  }
  if (options?.preservedStages?.length) {
    db.prepare(
      'DELETE FROM stage_outputs WHERE NOT (' + options.preservedStages.map(() => 'stage_id LIKE ?').join(' OR ') + ')',
    ).run(...options.preservedStages.map((stage) => `${stage}-%`));
    db.prepare('UPDATE stage_outputs SET generation = ?').run(nextGeneration);
  } else {
    db.prepare('DELETE FROM stage_outputs').run();
  }

  const preservedUnits = new Map<string, UnitCertificate>();
  for (const cert of options?.preservedUnitCerts ?? []) {
    preservedUnits.set(cert.unitId, cert);
  }

  const allUnits = db.prepare('SELECT unit_id FROM units').all() as RawRow[];
  const resetUnitStmt = db.prepare(
    `UPDATE units
     SET generation = ?, status = 'pending', unit_version = 0, unit_commit = NULL, cert_commit = NULL, cert_tree = NULL, cert_json = NULL
     WHERE unit_id = ?`,
  );
  const restoreUnitStmt = db.prepare(
    `UPDATE units
     SET generation = ?, status = ?, unit_version = ?, unit_commit = ?, cert_commit = ?, cert_tree = ?, cert_json = ?
     WHERE unit_id = ?`,
  );
  for (const row of allUnits) {
    const unitId = str(row['unit_id']);
    const cert = preservedUnits.get(unitId);
    if (cert) {
      restoreUnitStmt.run(
        nextGeneration,
        cert.status,
        cert.unitVersion,
        cert.commitOid,
        cert.commitOid,
        cert.treeOid,
        stringifyStructuredFacts(cert),
        unitId,
      );
    } else {
      resetUnitStmt.run(nextGeneration, unitId);
    }
  }

  const allTasks = db.prepare('SELECT task_id, unit_id FROM tasks').all() as RawRow[];
  const resetTaskStmt = db.prepare(
    `UPDATE tasks
     SET generation = ?, status = 'pending', integrated_commit = NULL, authored_tree = NULL, wip_completed = 0
     WHERE task_id = ?`,
  );
  for (const row of allTasks) {
    const taskId = str(row['task_id']);
    const unitId = str(row['unit_id']);
    const isPreserved = preservedUnits.has(unitId) || Boolean(options?.preservedTaskIds?.has(taskId));
    if (!isPreserved) {
      resetTaskStmt.run(nextGeneration, taskId);
    }
  }

  interruptExecutionOp(db, 'generation < ?', nextGeneration, now);

  return nextGeneration;
}
import { LedgerFactError, type GenerationChange } from './types.js';
