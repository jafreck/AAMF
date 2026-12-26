import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const countRow = z.object({ n: z.number() });
const nameRow = z.object({ name: z.string() });
const phaseRow = z.object({ phase: z.string() });
const statusRow = z.object({ status: z.string() });

export function foreignKeyViolations(db: DatabaseSync) {
  return db.prepare('PRAGMA foreign_key_check').all();
}

export function openFindingsCount(db: DatabaseSync): number {
  return countRow.parse(db.prepare("SELECT count(*) n FROM findings WHERE status='open'").get()).n;
}

export function spilloverCount(db: DatabaseSync): number {
  return countRow.parse(db.prepare('SELECT count(*) n FROM out_of_scope_edits').get()).n;
}

export function checkpointNames(db: DatabaseSync): string[] {
  return z.array(nameRow).parse(
    db.prepare('SELECT c.name FROM checkpoints c JOIN runs r ON r.generation=c.generation ORDER BY c.id').all(),
  ).map(row => row.name);
}

export function unitPhaseOf(db: DatabaseSync, unitId: string): string | undefined {
  const row = db.prepare(
    'SELECT u.phase FROM unit_states u JOIN runs r ON r.generation=u.generation WHERE u.unit_id=?',
  ).get(unitId);
  return row ? phaseRow.parse(row).phase : undefined;
}

export function taskStatusOf(db: DatabaseSync, unitId: string, taskId: string): string | undefined {
  const row = db.prepare(
    'SELECT t.status FROM task_states t JOIN runs r ON r.generation=t.generation WHERE t.unit_id=? AND t.task_id=?',
  ).get(unitId, taskId);
  return row ? statusRow.parse(row).status : undefined;
}
