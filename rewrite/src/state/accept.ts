import type { DatabaseSync } from 'node:sqlite';
import { planDag } from '@cadre-dev/framework/flow';
import { z } from 'zod';
import { result, type Plan } from '../contracts.ts';
import { requirements } from '../migration/policy.ts';
import { hash, write, type Writer } from './schema.ts';
import { accepted, frozen, required, revision, tip, unresolved, type Attempt } from './facts.ts';

export class Conflict extends Error {}

export interface Effects {
  disposition: 'retain' | 'publish' | 'certify' | 'administrative';
  boundary?: string;
  units?: readonly string[];
  source?: { fingerprint: string; baseline: string | null };
  plan?: Plan;
}

function evidence(db: DatabaseSync, job: Attempt, tree: string, actual: string, effects: Effects) {
  const { policy, attempt } = job;
  const confirmations = unresolved(db, job.work);
  const required = requirements(policy, confirmations.length > 0);
  if (!required) {
    if (effects.disposition !== 'administrative' || effects.units?.length) throw new Error('Unverified administration');
    return;
  }
  if (effects.disposition === 'administrative') throw new Error('Cannot bypass verification');
  if (tree !== actual && (required.scope !== 'task' || effects.disposition !== 'retain')) throw new Error('Temporary wiring cannot publish');
  const checks = db.prepare(`SELECT v.id,v.kind,a.result FROM verifications v
    LEFT JOIN assignments a ON v.audit=a.id AND a.role='auditor' AND a.attempt=v.attempt AND a.target=v.subject
    WHERE v.attempt=? AND subject=? AND actual=CASE WHEN v.kind='audit' THEN subject ELSE ? END AND ended IS NOT NULL
    AND EXISTS(SELECT 1 FROM gates WHERE verification=v.id)
    AND NOT EXISTS(SELECT 1 FROM gates WHERE verification=v.id AND passed<>1)`).all(attempt, tree, actual);
  const kind = required.scope;
  if (!checks.some(row => row.kind === kind && row.result === null)) throw new Error(`Missing passing ${kind} evidence`);
  for (const unit of effects.units ?? []) {
    if (job.name === `publish:${unit}`) continue;
    if (!checks.some(row => row.kind === `unit:${unit}`)) throw new Error(`Missing certificate for ${unit}`);
  }
  if (!required.audit) return;
  const audit = checks.find(row => row.kind === 'audit');
  if (!audit?.result) throw new Error('Missing independent audit');
  const verdict = result.parse(JSON.parse(z.string().parse(audit.result)));
  if (verdict.status !== 'pass' || verdict.findings.length) throw new Error('Unresolved audit findings');
  const ids = new Set(verdict.witnessed);
  const obligations = db.prepare('SELECT name FROM obligations WHERE plan=?').all(job.plan ?? null);
  if (required.settle && obligations.some(o => !ids.has(String(o.name)))) {
    throw new Error('Outstanding obligations');
  }
  if (confirmations.some(row => !verdict.confirmed?.includes(row.finding.id))) throw new Error('Unconfirmed repair');
  return { verification: z.number().parse(audit.id), ids, confirmations };
}

export function accept(writer: Writer, job: Attempt, effects: Effects) {
  return write(writer, db => {
    const row = db.prepare(`SELECT w.*,t.outcome,t.session,c.oid,o.tree,v.tree actual FROM attempts t
      JOIN work w ON w.id=t.work JOIN candidates c ON c.attempt=t.id JOIN objects o ON o.oid=c.oid
      JOIN objects v ON v.oid=c.wired WHERE t.id=? AND w.id=?`).get(job.attempt, job.work);
    if (!row || row.name !== job.name || row.policy !== job.policy || row.stream !== job.stream ||
        row.generation !== writer.generation || row.plan !== (job.plan ?? null) || row.base !== (job.base?.id ?? null)) {
      throw new Error('Invalid acceptance inputs');
    }
    const prior = accepted(db, job.name);
    if (prior) {
      if (prior.attempt !== job.attempt || prior.commit !== row.oid ||
          !db.prepare('SELECT 1 FROM receipts WHERE acceptance=? AND command=?').get(prior.id, hash(effects))) {
        throw new Conflict('Conflicting acceptance');
      }
      return prior;
    }
    if (row.session !== writer.session || row.outcome !== null) throw new Error('Attempt not owned or already closed');
    if ((tip(db, job.stream)?.id ?? null) !== row.expected ||
        db.prepare(`SELECT 1 FROM dependencies d LEFT JOIN tips t USING(stream)
          WHERE d.work=? AND d.version IS NOT t.id`).get(job.work)) throw new Conflict('Base or dependency changed');
    if (job.plan && !db.prepare(`SELECT 1 FROM current c JOIN plans p ON c.attempt=p.attempt
      WHERE c.name='plan' AND p.id=?`).get(job.plan)) throw new Conflict('Plan changed');
    if (job.stream === 'head' && (row.base !== row.expected || effects.disposition === 'retain')) {
      throw new Conflict('Invalid integration base');
    }
    if (job.stream !== 'head' && effects.disposition !== 'retain') throw new Error('Private revision cannot publish');
    if (effects.disposition === 'certify' && row.tree !== job.base?.tree) throw new Error('Certification cannot edit');
    if (effects.units?.length && (job.policy !== 'unit' || effects.disposition !== 'publish')) throw new Error('Invalid unit publication');
    if (db.prepare(`SELECT 1 FROM assignments s LEFT JOIN repair_packages p ON p.assignment=s.id
      WHERE s.attempt=? AND s.role='resolver' AND p.outcome IS NOT 'edited'`).get(job.attempt)) {
      throw new Error('Incomplete repair package');
    }
    const witness = evidence(db, job, String(row.tree), String(row.actual), effects);
    if (job.policy === 'init') {
      if (!effects.source || db.prepare('SELECT 1 FROM sources').get()) throw new Error('Invalid source initialization');
      db.prepare('INSERT INTO sources VALUES(?,?,?)').run(effects.source.fingerprint, effects.source.baseline, hash(effects.source));
    }
    if (job.policy === 'plan') {
      const assignment = db.prepare("SELECT result FROM assignments WHERE attempt=? AND role='architect'").get(job.attempt);
      const output = result.parse(JSON.parse(z.string().parse(assignment?.result)));
      if (!effects.plan || output.status !== 'pass' || !output.plan || row.tree !== job.base?.tree) throw new Error('Invalid proposal');
      const source = z.string().parse(db.prepare('SELECT fingerprint FROM sources').get()?.fingerprint);
      const planId = hash([source, job.attempt, effects.plan]);
      db.prepare('INSERT INTO plans VALUES(?,?,?,?)').run(planId, source, JSON.stringify(effects.plan), job.attempt);
      for (const o of effects.plan.obligations) db.prepare('INSERT INTO obligations VALUES(?,?,?)').run(planId, o.id, o.description);
    }
    const id = Number(db.prepare('INSERT INTO acceptances(attempt,disposition,oid,decided) VALUES(?,?,?,?)')
      .run(job.attempt, effects.disposition, row.oid, Date.now()).lastInsertRowid);
    db.prepare('INSERT INTO applicable VALUES(?)').run(id);
    db.prepare('INSERT INTO receipts VALUES(?,?)').run(id, hash(effects));
    for (const stream of [job.stream, ...(effects.units ?? []).map(unit => `unit:${unit}`)]) {
      db.prepare('INSERT INTO effects VALUES(?,?)').run(id, stream);
    }
    if (witness && job.plan) {
      for (const name of witness.ids) db.prepare('INSERT INTO witnesses VALUES(?,?,?,?)')
        .run(id, job.plan, name, witness.verification);
      for (const row of witness.confirmations) db.prepare('INSERT INTO confirmations VALUES(?,?,?)')
        .run(id, row.key, witness.verification);
    }
    if (effects.boundary) {
      db.prepare('INSERT INTO boundaries VALUES(?,?)').run(id, effects.boundary);
      db.prepare('INSERT INTO members SELECT ?,acceptance FROM applicable').run(id);
    }
    db.prepare("UPDATE attempts SET outcome='accepted',ended=? WHERE id=?").run(Date.now(), job.attempt);
    return revision(db, id);
  });
}

export function invalidate(writer: Writer, action: { rewind: string } | { retry: string }): Writer {
  return write(writer, db => {
    const target = 'retry' in action ? 'skeleton' : action.rewind;
    const boundary = db.prepare(`SELECT b.acceptance FROM boundaries b JOIN applicable USING(acceptance)
      WHERE b.name=? ORDER BY b.acceptance DESC LIMIT 1`).get(target);
    if (!boundary) throw new Error(`Unknown active boundary: ${target}`);
    const generation = writer.generation + 1;
    if ('retry' in action) {
      const { plan } = frozen(db);
      const taskId = action.retry.startsWith('task:') ? action.retry.slice(5) : undefined;
      const owner = plan.units.find(u => taskId === undefined ? u.id === action.retry : u.tasks.some(t => t.id === taskId));
      if (!owner) throw new Error(`Unknown retry target: ${action.retry}`);
      const selected = planDag({ nodes: plan.units }).nodes.get(owner.id)!;
      const affected = new Set([owner.id, ...selected.downstreamIds]);
      if (taskId) {
        const task = planDag({ nodes: owner.tasks }).nodes.get(taskId)!;
        const discard = new Set([taskId, ...task.downstreamIds]);
        for (const independent of owner.tasks) {
          if (discard.has(independent.id)) continue;
          const prior = accepted(db, `task:${independent.id}`);
          if (prior) db.prepare('INSERT INTO retained_tasks VALUES(?,?,?,?)')
            .run(generation, owner.id, independent.id, prior.id);
        }
      }
      for (const unit of plan.units) {
        const prior = accepted(db, `publish:${unit.id}`);
        if (affected.has(unit.id)) continue;
        if (prior) db.prepare('INSERT INTO retained VALUES(?,?,?)').run(generation, unit.id, prior.id);
        else for (const independent of unit.tasks) {
          const task = accepted(db, `task:${independent.id}`);
          if (task) db.prepare('INSERT INTO retained_tasks VALUES(?,?,?,?)').run(generation, unit.id, independent.id, task.id);
        }
      }
    }
    db.prepare('INSERT INTO invalidations VALUES(?,?,?,?)')
      .run(generation, boundary.acceptance, 'retry' in action ? action.retry : null, writer.session);
    db.prepare('DELETE FROM applicable WHERE acceptance NOT IN (SELECT acceptance FROM members WHERE boundary=?)')
      .run(boundary.acceptance);
    db.prepare('UPDATE run SET generation=?').run(generation);
    required(db);
    return { ...writer, generation };
  });
}
