import { createHash } from 'node:crypto';
import { z } from 'zod';
import { proposal, type Plan, type Revision } from '../contracts.ts';
import { hash } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export interface SourceInput {
  fingerprint: string;
  baseline?: string | null;
  manifest?: string | null;
  overview?: string | null;
}

export interface SourceRecord {
  fingerprint: string;
  baseline: string | null;
  digest: string;
  manifest: string | null;
  overview: string | null;
}

export interface CheckpointInput {
  name: string;
  stage: number;
  revision: Revision;
  parent?: number | null;
  stepId?: number | null;
}

export interface CheckpointRecord {
  id: number;
  generation: number;
  name: string;
  stage: number;
  commit: string;
  tree: string;
  parent: number | null;
  stepId: number | null;
  createdAt: number;
}

export interface PlanProposalInput {
  planId?: string;
  plan: Plan;
  requirements?: unknown;
  guidance?: unknown;
  parentRevision?: number | null;
  reason?: string | null;
  triggerUnit?: string | null;
}

export interface PlanRecord {
  revision: number;
  generation: number;
  planId: string;
  parentRevision: number | null;
  status: 'proposed' | 'active';
  plan: Plan;
  requirements: unknown;
  guidance: unknown;
  reason: string | null;
  triggerUnit: string | null;
  createdAt: number;
}

const generationRow = z.object({ generation: z.number() });
const objectRow = z.object({ commit: z.string(), tree: z.string() });
const sourceRow = z.object({
  fingerprint: z.string(),
  baseline: z.string().nullable(),
  digest: z.string(),
  manifest: z.string().nullable(),
  overview: z.string().nullable(),
});
const checkpointRow = z.object({
  id: z.number(),
  generation: z.number(),
  name: z.string(),
  stage: z.number(),
  oid: z.string(),
  tree: z.string(),
  parent: z.number().nullable(),
  step_id: z.number().nullable(),
  created_at: z.number(),
});
const planRow = z.object({
  revision: z.number(),
  generation: z.number(),
  plan_id: z.string(),
  parent_revision: z.number().nullable(),
  status: z.enum(['proposed', 'active']),
  plan_json: z.string(),
  requirements_json: z.string(),
  guidance_json: z.string(),
  reason: z.string().nullable(),
  trigger_unit: z.string().nullable(),
  created_at: z.number(),
});

export function currentGeneration(db: Statements): number | undefined {
  const row = db.prepare('SELECT generation FROM runs LIMIT 1').get();
  return row ? generationRow.parse(row).generation : undefined;
}

export function ensureObject(db: Statements, rev: Revision): void {
  const existing = db.prepare('SELECT oid AS "commit", tree FROM git_objects WHERE oid=?').get(rev.commit);
  if (existing) {
    const parsed = objectRow.parse(existing);
    if (parsed.tree !== rev.tree) throw new Error(`Conflicting tree for object ${rev.commit}`);
    return;
  }
  db.prepare('INSERT INTO git_objects(oid,tree) VALUES(?,?)').run(rev.commit, rev.tree);
}

export function recordObject(writer: Writer, rev: Revision): void {
  write(writer, db => ensureObject(db, rev));
}

export function getObject(db: Statements, oid: string): Revision | undefined {
  const row = db.prepare('SELECT oid AS "commit", tree FROM git_objects WHERE oid=?').get(oid);
  return row ? objectRow.parse(row) : undefined;
}

export function allObjects(db: Statements): Revision[] {
  return z.array(objectRow).parse(db.prepare('SELECT oid AS "commit", tree FROM git_objects ORDER BY oid').all());
}

function validateSourceRow(row: SourceRecord): SourceRecord {
  if (row.digest !== hash({ fingerprint: row.fingerprint, baseline: row.baseline })) {
    throw new Error('Invalid source binding digest');
  }
  if (row.manifest !== null && createHash('sha256').update(row.manifest).digest('hex') !== row.fingerprint) {
    throw new Error('Invalid source manifest');
  }
  return row;
}

export function recordSource(writer: Writer, input: SourceInput): SourceRecord {
  const baseline = input.baseline ?? null;
  const manifest = input.manifest ?? null;
  const overview = input.overview ?? null;
  if (manifest !== null && createHash('sha256').update(manifest).digest('hex') !== input.fingerprint) {
    throw new Error('Invalid source manifest');
  }
  const sourceDigest = hash({ fingerprint: input.fingerprint, baseline });
  return write(writer, db => {
    const existing = db.prepare('SELECT fingerprint,baseline,digest,manifest,overview FROM sources LIMIT 1').get();
    if (existing) {
      const parsed = validateSourceRow(sourceRow.parse(existing));
      if (parsed.fingerprint !== input.fingerprint) throw new Error('Source identity changed');
      if (parsed.digest !== sourceDigest) throw new Error('Source baseline changed');
      return parsed;
    }
    db.prepare('INSERT INTO sources(fingerprint,baseline,digest,manifest,overview) VALUES(?,?,?,?,?)')
      .run(input.fingerprint, baseline, sourceDigest, manifest, overview);
    return { fingerprint: input.fingerprint, baseline, digest: sourceDigest, manifest, overview };
  });
}

export function boundSource(db: Statements): SourceRecord | undefined {
  const row = db.prepare('SELECT fingerprint,baseline,digest,manifest,overview FROM sources LIMIT 1').get();
  if (!row) return undefined;
  return validateSourceRow(sourceRow.parse(row));
}

export function sourceBinding(db: Statements, fingerprint: string): SourceRecord | undefined {
  const row = boundSource(db);
  if (!row) return undefined;
  if (row.fingerprint !== fingerprint) throw new Error('Source identity changed');
  return row;
}

function mapCheckpoint(raw: unknown): CheckpointRecord {
  const row = checkpointRow.parse(raw);
  return {
    id: row.id,
    generation: row.generation,
    name: row.name,
    stage: row.stage,
    commit: row.oid,
    tree: row.tree,
    parent: row.parent,
    stepId: row.step_id,
    createdAt: row.created_at,
  };
}

export function recordCheckpoint(writer: Writer, input: CheckpointInput): CheckpointRecord {
  return write(writer, db => {
    ensureObject(db, input.revision);
    const now = Date.now();
    const id = Number(db.prepare('INSERT INTO checkpoints(generation,name,stage,oid,parent,step_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(writer.generation, input.name, input.stage, input.revision.commit, input.parent ?? null, input.stepId ?? null, now)
      .lastInsertRowid);
    return {
      id,
      generation: writer.generation,
      name: input.name,
      stage: input.stage,
      commit: input.revision.commit,
      tree: input.revision.tree,
      parent: input.parent ?? null,
      stepId: input.stepId ?? null,
      createdAt: now,
    };
  });
}

export function checkpoint(db: Statements, name: string, generation?: number): CheckpointRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare(`SELECT c.id,c.generation,c.name,c.stage,c.oid,o.tree,c.parent,c.step_id,c.created_at
    FROM checkpoints c JOIN git_objects o ON o.oid=c.oid WHERE c.generation=? AND c.name=?`).get(gen, name);
  return row ? mapCheckpoint(row) : undefined;
}

export function hasCheckpoint(db: Statements, name: string, generation?: number): boolean {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return false;
  return !!db.prepare('SELECT 1 FROM checkpoints WHERE generation=? AND name=?').get(gen, name);
}

export function latestCheckpoint(db: Statements, generation?: number): CheckpointRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare(`SELECT c.id,c.generation,c.name,c.stage,c.oid,o.tree,c.parent,c.step_id,c.created_at
    FROM checkpoints c JOIN git_objects o ON o.oid=c.oid WHERE c.generation=? ORDER BY c.id DESC LIMIT 1`).get(gen);
  return row ? mapCheckpoint(row) : undefined;
}

export function listCheckpoints(db: Statements, generation?: number): CheckpointRecord[] {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  return db.prepare(`SELECT c.id,c.generation,c.name,c.stage,c.oid,o.tree,c.parent,c.step_id,c.created_at
    FROM checkpoints c JOIN git_objects o ON o.oid=c.oid WHERE c.generation=? ORDER BY c.id`).all(gen).map(mapCheckpoint);
}

function mapPlan(raw: unknown): PlanRecord {
  const row = planRow.parse(raw);
  return {
    revision: row.revision,
    generation: row.generation,
    planId: row.plan_id,
    parentRevision: row.parent_revision,
    status: row.status,
    plan: proposal.parse(JSON.parse(row.plan_json)),
    requirements: JSON.parse(row.requirements_json),
    guidance: JSON.parse(row.guidance_json),
    reason: row.reason,
    triggerUnit: row.trigger_unit,
    createdAt: row.created_at,
  };
}

export function recordProposal(writer: Writer, input: PlanProposalInput): PlanRecord {
  const parsedPlan = proposal.parse(input.plan);
  const planId = input.planId ?? hash(parsedPlan);
  const requirements = input.requirements ?? [];
  const guidance = input.guidance ?? [];
  return write(writer, db => {
    const now = Date.now();
    const revision = Number(db.prepare(
      'INSERT INTO plans(generation,plan_id,parent_revision,status,plan_json,requirements_json,guidance_json,reason,trigger_unit,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    ).run(
      writer.generation,
      planId,
      input.parentRevision ?? null,
      'proposed',
      JSON.stringify(parsedPlan),
      JSON.stringify(requirements),
      JSON.stringify(guidance),
      input.reason ?? null,
      input.triggerUnit ?? null,
      now,
    ).lastInsertRowid);
    return {
      revision,
      generation: writer.generation,
      planId,
      parentRevision: input.parentRevision ?? null,
      status: 'proposed',
      plan: parsedPlan,
      requirements,
      guidance,
      reason: input.reason ?? null,
      triggerUnit: input.triggerUnit ?? null,
      createdAt: now,
    };
  });
}

export function proposedPlan(db: Statements, generation?: number): PlanRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare("SELECT * FROM plans WHERE generation=? AND status='proposed' ORDER BY revision DESC LIMIT 1").get(gen);
  return row ? mapPlan(row) : undefined;
}

export function activatePlan(writer: Writer, revision: number): PlanRecord {
  return write(writer, db => {
    const existing = db.prepare('SELECT * FROM plans WHERE revision=? AND generation=?').get(revision, writer.generation);
    if (!existing) throw new Error(`Unknown plan revision ${revision} for generation ${writer.generation}`);
    db.prepare("UPDATE plans SET status='active' WHERE revision=? AND generation=?").run(revision, writer.generation);
    const updated = db.prepare('SELECT * FROM plans WHERE revision=?').get(revision);
    return mapPlan(updated);
  });
}

export function activePlan(db: Statements, generation?: number): PlanRecord | undefined {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return undefined;
  const row = db.prepare("SELECT * FROM plans WHERE generation=? AND status='active' ORDER BY revision DESC LIMIT 1").get(gen);
  return row ? mapPlan(row) : undefined;
}

export function listPlans(db: Statements, generation?: number): PlanRecord[] {
  const gen = generation ?? currentGeneration(db);
  if (gen === undefined) return [];
  return db.prepare('SELECT * FROM plans WHERE generation=? ORDER BY revision').all(gen).map(mapPlan);
}
