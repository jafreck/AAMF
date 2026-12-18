import { UnitWipStateSchema, type UnitWipState } from '../../spec/contracts.js';
import { parseJsonWithSchema } from '../ledger-schemas.js';
import { markTaskWipCompletedOp } from './entities.js';
import { releaseObjectsOp, retainObjectsOp } from './objects.js';
import type { LedgerSql } from './sql.js';
import type { RunMetaRow } from './types.js';

export interface UnitWipCheckpoint { readonly commitOid: string; readonly treeOid: string; readonly state: UnitWipState }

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

export function getUnitWipRow(db: LedgerSql, unitId: string, generation: number): UnitWipCheckpoint | undefined {
  const row = db.prepare('SELECT commit_oid, tree_oid, state_json FROM unit_wip WHERE unit_id = ? AND generation = ?')
    .get(unitId, generation);
  if (!row) return undefined;
  const state = parseJsonWithSchema(String(row['state_json']), UnitWipStateSchema, `unit_wip.state_json (${unitId})`);
  if (state.unitId !== unitId || state.generation !== generation) throw new Error(`Unit WIP row identity mismatch for ${unitId}`);
  return { commitOid: String(row['commit_oid']), treeOid: String(row['tree_oid']), state };
}

export function saveUnitWipOp(db: LedgerSql, meta: RunMetaRow, checkpoint: UnitWipCheckpoint, expectedOldCommit: string): void {
  const { state, commitOid, treeOid } = checkpoint;
  if (state.runId !== meta.runId || state.planHash !== meta.planHash) throw new Error(`Unit WIP run binding mismatch for ${state.unitId}`);
  const current = getUnitWipRow(db, state.unitId, state.generation);
  if ((current?.commitOid ?? '') !== expectedOldCommit) throw new Error(`Stale unit WIP writer for ${state.unitId}`);
  db.prepare(`INSERT INTO unit_wip (unit_id, generation, commit_oid, tree_oid, state_json) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(unit_id) DO UPDATE SET generation = excluded.generation, commit_oid = excluded.commit_oid,
      tree_oid = excluded.tree_oid, state_json = excluded.state_json`)
    .run(state.unitId, state.generation, commitOid, treeOid, JSON.stringify(UnitWipStateSchema.parse(state)));
  retainObjectsOp(db, unitWipPinHolder(state.unitId), [commitOid], state.generation);
  const completed = new Set(state.completedTaskIds);
  for (const id of current?.state.completedTaskIds ?? []) {
    if (!completed.has(id)) markTaskWipCompletedOp(db, id, state.unitId, false);
  }
  for (const id of completed) markTaskWipCompletedOp(db, id, state.unitId);
}

export function clearUnitWipOp(db: LedgerSql, unitId: string, generation: number, expectedOldCommit?: string): void {
  const current = getUnitWipRow(db, unitId, generation);
  if (!current || (expectedOldCommit !== undefined && current.commitOid !== expectedOldCommit)) return;
  db.prepare('DELETE FROM unit_wip WHERE unit_id = ? AND generation = ?').run(unitId, generation);
  releaseObjectsOp(db, unitWipPinHolder(unitId));
  for (const id of current.state.completedTaskIds) markTaskWipCompletedOp(db, id, unitId, false);
}
