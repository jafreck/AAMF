import { z } from 'zod';
import { UnitWipStateSchema, UnitWorkSchema, type UnitRevision, type UnitWork } from '../../spec/contracts.js';
import { parseJsonWithSchema } from '../ledger-schemas.js';
import { attemptPinHolder } from '../git/promote.js';
import { serializeObligationEvidence } from './mappers.js';
import { releaseObjectsOp, retainObjectsOp } from './objects.js';
import type { LedgerSql } from './sql.js';
import type { RunMetaRow } from './types.js';

export type UnitRevisionInput = Omit<UnitRevision, 'work'> & { readonly accepted?: UnitWork };
const retainedWorkSchema = UnitWorkSchema.extend({ commitOid: z.string().min(1) }).array();

const WIP_PIN_PREFIX = 'wip:';

export function unitWipPinHolder(unitId: string): string {
  return `${WIP_PIN_PREFIX}${unitId}`;
}

export function listUnretainedUnitWipCommits(db: LedgerSql): string[] {
  return db.prepare(`SELECT DISTINCT w.commit_oid FROM unit_wip w
    WHERE NOT EXISTS (
      SELECT 1 FROM object_pins p
      WHERE p.holder = (? || w.unit_id) AND p.oid = w.commit_oid AND p.generation = w.generation
    ) ORDER BY w.commit_oid`).all(WIP_PIN_PREFIX).map(row => String(row['commit_oid']));
}

export function getUnitWipRow(db: LedgerSql, unitId: string, generation: number): UnitRevision | undefined {
  // Read the pointer and its ordered contributions from the same SQLite snapshot.
  const row = db.prepare(`SELECT commit_oid, tree_oid, state_json, (
    SELECT json_group_array(json_set(evidence_json, '$.kind', kind, '$.taskId', task_id, '$.commitOid', commit_oid) ORDER BY id)
    FROM unit_wip_work WHERE unit_id = unit_wip.unit_id
  ) AS work FROM unit_wip WHERE unit_id = ? AND generation = ?`)
    .get(unitId, generation);
  if (!row) return undefined;
  const state = parseJsonWithSchema(String(row['state_json']), UnitWipStateSchema, `unit_wip.state_json (${unitId})`);
  if (state.unitId !== unitId || state.generation !== generation) throw new Error(`Unit WIP row identity mismatch for ${unitId}`);
  const work = parseJsonWithSchema(String(row['work']), retainedWorkSchema, `unit_wip_work (${unitId})`);
  return { commitOid: String(row['commit_oid']), treeOid: String(row['tree_oid']), state, work };
}

export function saveUnitWipOp(db: LedgerSql, meta: RunMetaRow, input: UnitRevisionInput, expectedOldCommit: string): UnitRevision {
  const { state, commitOid, treeOid, accepted } = input;
  if (state.runId !== meta.runId || state.planHash !== meta.planHash) throw new Error(`Unit WIP run binding mismatch for ${state.unitId}`);
  const current = db.prepare('SELECT commit_oid FROM unit_wip WHERE unit_id = ? AND generation = ?').get(state.unitId, state.generation);
  if ((current?.['commit_oid'] ?? '') !== expectedOldCommit) throw new Error(`Stale unit WIP writer for ${state.unitId}`);
  db.prepare(`INSERT INTO unit_wip (unit_id, generation, commit_oid, tree_oid, state_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(unit_id) DO UPDATE SET generation = excluded.generation, commit_oid = excluded.commit_oid,
      tree_oid = excluded.tree_oid, state_json = excluded.state_json`)
    .run(state.unitId, state.generation, commitOid, treeOid, JSON.stringify(UnitWipStateSchema.parse(state)));
  retainObjectsOp(db, unitWipPinHolder(state.unitId), [commitOid], state.generation);
  if (accepted) {
    const { kind, taskId, ...evidence } = UnitWorkSchema.parse(accepted);
    if (kind === 'task') {
      const task = db.prepare('SELECT unit_id, generation FROM tasks WHERE task_id = ?').get(taskId);
      if (task && (task['unit_id'] !== state.unitId || task['generation'] !== state.generation)) {
        throw new Error(`Unit WIP task binding mismatch for ${taskId}`);
      }
    } else if (state.mode !== 'wide-unit' || taskId !== `${kind}:${state.unitId}`) {
      throw new Error(`Unit WIP phase binding mismatch for ${taskId}`);
    }
    db.prepare(`INSERT INTO unit_wip_work (unit_id, kind, task_id, commit_oid, evidence_json)
      VALUES (?, ?, ?, ?, ?)`).run(state.unitId, kind, taskId, commitOid, JSON.stringify(evidence));
    releaseObjectsOp(db, attemptPinHolder(taskId));
    for (const id of evidence.dischargedObligationIds ?? []) {
      const summary = `Discharged by verified task ${taskId} in unit "${state.unitId}"`;
      const witness = serializeObligationEvidence(summary, {
        kind: 'task-completion', taskId, unitId: state.unitId, treeOid, provenance: `unit-wip:${commitOid}`, summary,
      });
      db.prepare(`UPDATE obligations SET status = 'discharged', evidence_tree = ?, evidence_json = ?,
        waiver_reason = NULL, generation = ?, updated_at = ? WHERE obligation_id = ? AND status = 'open'`)
        .run(treeOid, witness, state.generation, state.updatedAt, id);
    }
  }
  return getUnitWipRow(db, state.unitId, state.generation)!;
}

export function clearUnitWipOp(db: LedgerSql, unitId: string, generation: number, expectedOldCommit?: string, expectedTree?: string): void {
  const result = db.prepare(`DELETE FROM unit_wip WHERE unit_id = ? AND generation = ?
    AND commit_oid = COALESCE(?, commit_oid) AND tree_oid = COALESCE(?, tree_oid)`)
    .run(unitId, generation, expectedOldCommit ?? null, expectedTree ?? null);
  if (result.changes) releaseObjectsOp(db, unitWipPinHolder(unitId));
}
