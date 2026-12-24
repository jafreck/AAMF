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
    const latest = db.prepare("SELECT revision FROM plan_revisions WHERE kind='revision' ORDER BY revision DESC LIMIT 1").get();
    const maxRow = db.prepare('SELECT max(revision) r FROM plan_revisions').get();
    const parentRevision = latest ? z.number().parse(latest.revision) : null;
    const revision = (maxRow?.r ? z.number().parse(maxRow.r) : 0) + 1;
    const createdAt = input.now ?? Date.now();
    const triggerUnit = input.triggerUnit ?? null;
    db.prepare(`INSERT INTO plan_revisions(revision,parent_revision,kind,plan_json,reason,trigger_unit,created_at)
      VALUES(?,?,'revision',?,?,?,?)`)
      .run(revision, parentRevision, JSON.stringify(input.plan), input.reason, triggerUnit, createdAt);
    return { revision, parentRevision, plan: input.plan, reason: input.reason, triggerUnit, createdAt };
  });
}

export function latestPlanRevision(db: Statements): PlanRevisionRecord | undefined {
  const row = db.prepare("SELECT * FROM plan_revisions WHERE kind='revision' ORDER BY revision DESC LIMIT 1").get();
  return row ? parseRow(row) : undefined;
}

export function listPlanRevisions(db: Statements): PlanRevisionRecord[] {
  return db.prepare("SELECT * FROM plan_revisions WHERE kind='revision' ORDER BY revision ASC").all().map(parseRow);
}
