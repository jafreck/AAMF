import { z } from 'zod';
import { proposal, type Plan } from '../contracts.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export interface PlanRevisionRecord {
  readonly revision: number;
  readonly generation: number;
  readonly planId: string;
  readonly parentRevision: number | null;
  readonly plan: Plan;
  readonly reason: string;
  readonly triggerUnit: string | null;
  readonly createdAt: number;
}

const rowSchema = z.object({
  revision: z.number(),
  generation: z.number(),
  plan_id: z.string(),
  parent_revision: z.number().nullable(),
  plan_json: z.string(),
  reason: z.string(),
  trigger_unit: z.string().nullable(),
  created_at: z.number(),
});

function parseRow(row: unknown): PlanRevisionRecord {
  const parsed = rowSchema.parse(row);
  return {
    revision: parsed.revision,
    generation: parsed.generation,
    planId: parsed.plan_id,
    parentRevision: parsed.parent_revision,
    plan: proposal.parse(JSON.parse(parsed.plan_json)),
    reason: parsed.reason,
    triggerUnit: parsed.trigger_unit,
    createdAt: parsed.created_at,
  };
}

function activeScope(db: Statements, generation?: number, planId?: string) {
  const gen = generation ?? z.number().parse(db.prepare('SELECT generation FROM run').get()?.generation ?? 1);
  if (planId !== undefined) return { generation: gen, planId };
  const activePlan = db.prepare(`SELECT p.id FROM plans p JOIN current c ON c.attempt=p.attempt
    WHERE c.name='skeleton' LIMIT 1`).get();
  return { generation: gen, planId: activePlan ? String(activePlan.id) : '' };
}

export function recordPlanRevision(
  writer: Writer,
  input: { plan: Plan; reason: string; triggerUnit?: string; now?: number; planId?: string },
): PlanRevisionRecord {
  return write(writer, db => {
    const scope = activeScope(db, writer.generation, input.planId);
    const latest = db.prepare(
      'SELECT revision FROM plan_revisions WHERE generation=? AND plan_id=? ORDER BY revision DESC LIMIT 1',
    ).get(scope.generation, scope.planId);
    const parentRevision = latest ? z.number().parse(latest.revision) : null;
    const createdAt = input.now ?? Date.now();
    const triggerUnit = input.triggerUnit ?? null;
    const revision = Number(db.prepare(
      `INSERT INTO plan_revisions(generation,plan_id,parent_revision,plan_json,reason,trigger_unit,created_at)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(scope.generation, scope.planId, parentRevision, JSON.stringify(input.plan), input.reason, triggerUnit, createdAt).lastInsertRowid);
    if (scope.planId) {
      for (const obligation of input.plan.obligations) {
        db.prepare('INSERT OR IGNORE INTO obligations(plan,name,description) VALUES(?,?,?)')
          .run(scope.planId, obligation.id, obligation.description);
      }
    }
    return { revision, generation: scope.generation, planId: scope.planId, parentRevision, plan: input.plan, reason: input.reason, triggerUnit, createdAt };
  });
}

export function latestPlanRevision(db: Statements, generation?: number, planId?: string): PlanRevisionRecord | undefined {
  const scope = activeScope(db, generation, planId);
  const row = db.prepare(
    'SELECT * FROM plan_revisions WHERE generation=? AND plan_id=? ORDER BY revision DESC LIMIT 1',
  ).get(scope.generation, scope.planId);
  return row ? parseRow(row) : undefined;
}

export function carryForwardPlanRevision(db: Statements, fromGeneration: number, toGeneration: number, now = Date.now()) {
  const latest = latestPlanRevision(db, fromGeneration);
  if (!latest) return;
  const existing = db.prepare(
    'SELECT 1 FROM plan_revisions WHERE generation=? AND plan_id=? LIMIT 1',
  ).get(toGeneration, latest.planId);
  if (existing) return;
  db.prepare(
    `INSERT INTO plan_revisions(generation,plan_id,parent_revision,plan_json,reason,trigger_unit,created_at)
     VALUES(?,?,NULL,?,?,NULL,?)`,
  ).run(toGeneration, latest.planId, JSON.stringify(latest.plan), 'carried-forward', now);
}

export function listPlanRevisions(db: Statements, generation?: number, planId?: string): PlanRevisionRecord[] {
  const scope = activeScope(db, generation, planId);
  return db.prepare(
    'SELECT * FROM plan_revisions WHERE generation=? AND plan_id=? ORDER BY revision ASC',
  ).all(scope.generation, scope.planId).map(parseRow);
}
