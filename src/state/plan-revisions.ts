import { z } from 'zod';
import { proposal, type Plan } from '../contracts.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export interface PlanRevisionRecord {
  readonly revision: number;
  readonly parentRevision: number | null;
  readonly plan: Plan;
  readonly reason: string;
  readonly triggerUnit: string | null;
  readonly createdAt: number;
}

const rowSchema = z.object({
  revision: z.number(),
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
    parentRevision: parsed.parent_revision,
    plan: proposal.parse(JSON.parse(parsed.plan_json)),
    reason: parsed.reason,
    triggerUnit: parsed.trigger_unit,
    createdAt: parsed.created_at,
  };
}

export function recordPlanRevision(
  writer: Writer,
  input: { plan: Plan; reason: string; triggerUnit?: string; now?: number },
): PlanRevisionRecord {
  return write(writer, db => {
    const latest = db.prepare('SELECT revision FROM plan_revisions ORDER BY revision DESC LIMIT 1').get();
    const parentRevision = latest ? z.number().parse(latest.revision) : null;
    const revision = (parentRevision ?? 0) + 1;
    const createdAt = input.now ?? Date.now();
    const triggerUnit = input.triggerUnit ?? null;
    db.prepare('INSERT INTO plan_revisions VALUES(?,?,?,?,?,?)')
      .run(revision, parentRevision, JSON.stringify(input.plan), input.reason, triggerUnit, createdAt);
    const activePlan = db.prepare(`SELECT p.id FROM plans p JOIN current c ON c.attempt=p.attempt
      WHERE c.name='skeleton' LIMIT 1`).get();
    if (activePlan) {
      for (const obligation of input.plan.obligations) {
        db.prepare('INSERT OR IGNORE INTO obligations(plan,name,description) VALUES(?,?,?)')
          .run(String(activePlan.id), obligation.id, obligation.description);
      }
    }
    return { revision, parentRevision, plan: input.plan, reason: input.reason, triggerUnit, createdAt };
  });
}

export function latestPlanRevision(db: Statements): PlanRevisionRecord | undefined {
  const row = db.prepare('SELECT * FROM plan_revisions ORDER BY revision DESC LIMIT 1').get();
  return row ? parseRow(row) : undefined;
}

export function listPlanRevisions(db: Statements): PlanRevisionRecord[] {
  return db.prepare('SELECT * FROM plan_revisions ORDER BY revision ASC').all().map(parseRow);
}
