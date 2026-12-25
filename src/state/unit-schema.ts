import { z } from 'zod';
import { proposal } from '../contracts.ts';
import { latestPlanRevision } from './plan-revisions.ts';
import * as sql from './sql.generated.ts';
import type { Statements } from './transaction.ts';

export const unitSchema = sql.UNIT_SCHEMA;

export function existingUnitForkRevision(db: Statements, generation: number, unit: string): number | undefined {
  const row = db.prepare('SELECT max(plan_revision) rev FROM unit_forks WHERE generation=? AND unit=?').get(generation, unit);
  return row?.rev != null ? z.number().parse(row.rev) : undefined;
}

export function activeUnitForkRevision(db: Statements, generation: number, unit: string): number {
  return existingUnitForkRevision(db, generation, unit) ?? 1;
}

export function storeApiRequest(db: Statements, job: { attempt: number; name: string; plan?: string },
  request: { unit: string; reason: string }) {
  const row = db.prepare(`SELECT p.id,p.definition,w.generation FROM plans p JOIN work w ON p.id=w.plan
    JOIN attempts a ON a.work=w.id WHERE a.id=? AND w.name=? AND w.stage=3 AND w.plan=?`)
    .get(job.attempt, job.name, job.plan ?? null);
  if (!row) throw new Error('API requests require a Stage 3 work binding');
  const generation = z.number().parse(row.generation);
  const plan = latestPlanRevision(db, generation, String(row.id))?.plan ?? proposal.parse(JSON.parse(z.string().parse(row.definition)));
  const [kind, id] = job.name.split(':');
  const owner = plan.units.find(u => kind === 'task' || kind === 'inputs' ? u.tasks.some(t => t.id === id) : u.id === id);
  if (!owner) throw new Error(`Unknown API requester: ${job.name}`);
  const forkRevision = activeUnitForkRevision(db, generation, owner.id);
  db.prepare(`INSERT INTO api_requests(generation,requester,plan_revision,upstream,reason,origin)
    VALUES(?,?,?,?,?,?) ON CONFLICT(origin) DO NOTHING`).run(generation, owner.id, forkRevision, request.unit, request.reason, job.attempt);
}
