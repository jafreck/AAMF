import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { proposal, result } from '../contracts.ts';
import { requirements } from '../migration/policy.ts';
import { assertRepairs } from '../migration/repair-state.ts';
import { hash, write, type Writer } from './schema.ts';
import { accepted, frozen, proposed, revision, tip, unresolved, workId, type Attempt } from './facts.ts';
import { certify, consume, cut, type Effects } from './lineage.ts';
import { restoreBoundary } from './recovery.ts';

export { invalidate, previewInvalidation, prepareInvalidation, pendingInvalidation,
  installInvalidation, rejectInvalidation } from './recovery.ts';

export class Conflict extends Error {}

export type { Effects };

function evidence(writer: Writer, job: Attempt, tree: string, actual: string, effects: Effects) {
  const { db, profile } = writer;
  const { policy, attempt } = job;
  const confirmations = unresolved(db, job.work);
  const required = requirements(policy, confirmations.length > 0);
  const certificates = new Map<string, number>();
  if (!required) {
    if (effects.disposition !== 'administrative' || effects.units?.length || tree !== actual) {
      throw new Error('Unverified administration');
    }
    if (policy === 'progress' && (effects.boundary || !db.prepare(`SELECT 1 FROM workspace_admissions w
      JOIN verifications v ON v.id=w.verification AND v.attempt=w.attempt
      JOIN repair_packages p ON p.assignment=w.assignment
      JOIN workspace_packages k ON k.assignment=w.assignment
      JOIN convergence_rounds r ON r.id=k.round AND r.subject=p.base
      WHERE w.attempt=? AND w.admitted=1 AND p.outcome='edited' AND v.kind IN ('workspace','cold')
        AND v.subject=? AND v.actual=? AND v.profile=? AND v.ended IS NOT NULL
        AND EXISTS(SELECT 1 FROM gates g WHERE g.verification=v.id) AND r.generation=?
        AND NOT EXISTS(SELECT 1 FROM package_decisions d WHERE d.assignment=p.assignment)`)
      .get(attempt, tree, actual, profile, writer.generation))) {
      throw new Error('Missing workspace admission');
    }
    return { certificates };
  }
  if (effects.disposition === 'administrative') throw new Error('Cannot bypass verification');
  if (tree !== actual && (required.scope !== 'task' || effects.disposition !== 'retain')) throw new Error('Temporary wiring cannot publish');
  const checks = db.prepare(`SELECT v.id,v.kind,v.unit,a.result,a.input FROM applicable_verifications v
    LEFT JOIN assignments a ON v.audit=a.id AND a.role='auditor' AND a.attempt=v.attempt AND a.target=v.subject
    WHERE v.consumer=? AND v.profile=? AND v.subject=? AND v.actual=CASE WHEN v.kind='audit' THEN v.subject ELSE ? END
    AND v.ended IS NOT NULL AND (v.kind='audit' OR v.audit IS NULL)
    AND NOT EXISTS(SELECT 1 FROM assessments WHERE verification=v.id AND status='blocked')
    AND NOT EXISTS(SELECT 1 FROM verifications later WHERE later.attempt=v.attempt AND later.kind=v.kind AND later.id>v.id)
    AND EXISTS(SELECT 1 FROM gates WHERE verification=v.id)
    AND NOT EXISTS(SELECT 1 FROM gates WHERE verification=v.id AND (passed<>1 OR json_array_length(findings)>0))`)
    .all(attempt, profile, tree, actual);
  if (!checks.some(row => row.kind === required.scope)) throw new Error(`Missing passing ${required.scope} evidence`);
  if (policy === 'oracle' && !checks.some(row => row.kind === 'workspace')) throw new Error('Missing workspace evidence');
  if (effects.boundary === 'adopted' && !checks.some(row => row.kind === 'cold')) throw new Error('Missing cold adoption evidence');
  for (const unit of effects.units ?? []) {
    const check = checks.find(row => row.unit === unit &&
      (row.kind === `unit:${unit}` || job.name === `publish:${unit}` && row.kind === 'unit'));
    if (!check) throw new Error(`Missing certificate for ${unit}`);
    certificates.set(unit, Number(check.id));
  }
  if (!required.audit) return { certificates };
  const audit = checks.find(row => row.kind === 'audit');
  if (!audit?.result) throw new Error('Missing independent audit');
  const verdict = result.parse(JSON.parse(z.string().parse(audit.result)));
  if (verdict.status !== 'pass' || verdict.findings.length) throw new Error('Unresolved audit findings');
  const ids = new Set(verdict.witnessed);
  const assigned = z.object({ obligations: z.array(z.string()) }).parse(JSON.parse(z.string().parse(audit.input)));
  const obligations = required.settle ? db.prepare('SELECT name FROM obligations WHERE plan=?').all(job.plan ?? null)
    .map(o => String(o.name)) : assigned.obligations;
  if (ids.size !== verdict.witnessed.length || obligations.some(name => !ids.has(name))) throw new Error('Outstanding obligations');
  if (required.settle) {
    const settlements = db.prepare(`SELECT s.obligation,s.status,s.waiver,s.kind FROM shard_settlements s
      JOIN convergence_rounds r ON r.id=s.round JOIN candidates c ON c.attempt=s.attempt AND c.oid=r.subject
      JOIN shard_reviews h ON h.round=s.round AND h.shard=s.shard JOIN assignments a ON a.id=h.assignment
      WHERE s.attempt=? AND r.generation=? AND r.boundary=? AND a.target=? AND a.role='auditor'
        AND EXISTS(SELECT 1 FROM json_each(a.result,'$.witnessed') WHERE value=s.obligation)`)
      .all(attempt, writer.generation, policy, tree);
    const settled = new Set(settlements.map(s => s.obligation));
    if (!obligations.length || obligations.some(name => !settled.has(name)) ||
      settlements.some(s => s.status !== 'satisfied' && !(s.status === 'waived' && s.kind === 'provisional' && s.waiver))) {
      throw new Error('Missing shard settlement');
    }
    if (settlements.some(s => s.kind === 'provisional' && s.status === 'satisfied') &&
      !db.prepare(`SELECT 1 FROM gates WHERE verification=? AND name='oracle-verify' AND passed=1 AND binding IS NOT NULL`)
        .get(checks.find(c => c.kind === 'cold')!.id)) throw new Error('Missing provisional behavioral proof');
  }
  const verification = Number(audit.id);
  if (confirmations.length) assertRepairs(db, attempt, verification);
  return { certificates, witness: { verification, ids, confirmations } };
}

function define(db: DatabaseSync, job: Attempt, effects: Effects, tree: string) {
  if (job.policy === 'init') {
    if (!effects.source || db.prepare('SELECT 1 FROM sources').get()) throw new Error('Invalid source initialization');
    const { fingerprint, baseline, manifest } = effects.source;
    if (manifest !== undefined && createHash('sha256').update(manifest).digest('hex') !== fingerprint) {
      throw new Error('Invalid source manifest');
    }
    db.prepare('INSERT INTO sources VALUES(?,?,?,?)').run(fingerprint, baseline, hash({ fingerprint, baseline }), manifest ?? null);
  }
  if (job.policy !== 'plan' && job.policy !== 'scaffold') return;
  const source = z.string().parse(db.prepare('SELECT fingerprint FROM sources').get()?.fingerprint);
  if (job.policy === 'plan') {
    const assignment = db.prepare(`SELECT id,result FROM assignments WHERE attempt=? AND role='architect' AND target=?
      ORDER BY id DESC LIMIT 1`).get(job.attempt, tree);
    const output = result.parse(JSON.parse(z.string().parse(assignment?.result)));
    if (!assignment || !effects.proposal || output.status !== 'pass' || !output.plan || tree !== job.base?.tree ||
      hash(output.plan) !== hash(effects.proposal)) throw new Error('Invalid proposal');
    const id = hash(['proposal', source, null, job.attempt, output.plan]);
    db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?)').run(id, source, JSON.stringify(output.plan), job.attempt, assignment.id);
  } else {
    const plan = proposal.parse(effects.plan);
    const id = hash(['plan', source, job.plan, job.attempt, plan]);
    db.prepare('INSERT INTO plans VALUES(?,?,?,?)').run(id, source, JSON.stringify(plan), job.attempt);
    for (const o of plan.obligations) db.prepare('INSERT INTO obligations VALUES(?,?,?)').run(id, o.id, o.description);
  }
}

function validateEffects(db: DatabaseSync, job: Attempt, effects: Effects, tree: string) {
  const { policy, name, stream, plan } = job;
  const { disposition, boundary } = effects;
  if (stream === 'head' && disposition === 'retain') throw new Conflict('Invalid integration base');
  if (stream !== 'head' && (disposition !== 'retain' || boundary || stream.startsWith('unit:'))) {
    throw new Error('Private revision cannot publish');
  }
  if (disposition === 'certify' && tree !== job.base?.tree) throw new Error('Certification cannot edit');
  if (name.startsWith('publish:') && !effects.units?.length || name.startsWith('adopt:') && boundary !== 'adopted' ||
      name === 'skeleton' && policy !== 'scaffold' || (name === 'plan' || name === 'init') && name !== policy) {
    throw new Error('Invalid effect slot');
  }
  if (effects.proposal && policy !== 'plan' || effects.plan && policy !== 'scaffold' || effects.source && policy !== 'init') {
    throw new Error('Invalid definition effect');
  }
  if (effects.units?.length || effects.changedUnits?.length) {
    if (policy !== 'unit' || disposition !== 'publish') throw new Error('Invalid unit publication');
  } else if (policy === 'unit' && stream === 'head') throw new Error('Missing unit certificates');
  if (policy === 'init' || policy === 'plan') {
    if (name !== policy || boundary !== policy || plan || (policy === 'init' ? !!job.base : job.base?.name !== 'init')) {
      throw new Error('Invalid administrative predecessor');
    }
  } else if (policy === 'scaffold') {
    if (name !== 'skeleton' || boundary !== name || plan !== proposed(db).id || job.base?.name !== 'plan') {
      throw new Error('Invalid scaffold binding');
    }
  } else if ((plan || accepted(db, 'skeleton')) && frozen(db).id !== plan) throw new Conflict('Plan changed');
  if (['oracle', 'verified', 'final'].includes(name) || ['oracle', 'verified', 'final'].includes(policy)) {
    if (!plan || name !== policy || name !== boundary || !['publish', 'certify'].includes(disposition)) {
      throw new Error('Incorrect boundary verification policy');
    }
    if (policy !== 'final' && frozen(db).plan.units.some(unit => !job.dependencies.includes(`unit:${unit.id}`))) {
      throw new Error('Missing certificate vector');
    }
  }
  if (plan && boundary && ['oracle', 'verified', 'final'].includes(boundary) && name !== boundary) {
    throw new Error('Incorrect boundary verification policy');
  }
  if (policy === 'verified' && !accepted(db, 'oracle') || policy === 'final' && !accepted(db, 'verified')) {
    throw new Error('Missing predecessor boundary');
  }
  if (db.prepare(`SELECT 1 FROM assignments s LEFT JOIN repair_packages p ON p.assignment=s.id
    WHERE s.attempt=? AND s.role='resolver' AND p.outcome IS NOT 'edited'`).get(job.attempt)) {
    throw new Error('Incomplete repair package');
  }
}

function adopt(writer: Writer, job: Attempt, oid: string, effects: Effects) {
  const { db, generation } = writer;
  const boundary = db.prepare(`SELECT b.acceptance FROM boundaries b JOIN applicable USING(acceptance)
    WHERE b.name LIKE 'cut:%' OR b.name='adopted' ORDER BY b.acceptance DESC LIMIT 1`).get();
  if (!boundary || job.policy !== 'workspace' || job.stage !== 4 || effects.disposition !== 'publish' ||
    !db.prepare(`SELECT 1 FROM adoptions WHERE name=? AND base=? AND generation=? AND oid=? AND acceptance IS NULL
      AND error IS NULL`).get(job.name, job.base?.id ?? null, generation, oid)) throw new Error('Invalid adoption intent');
  restoreBoundary(db, Number(boundary.acceptance));
  db.prepare("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL AND id<>?").run(job.attempt);
  db.prepare('INSERT INTO invalidations VALUES(?,?,?,?)').run(generation + 1, boundary.acceptance, job.name, writer.session);
  db.prepare('UPDATE run SET generation=?').run(generation + 1);
}

export function accept(writer: Writer, job: Attempt, effects: Effects) {
  return write(writer, db => {
    const row = db.prepare(`SELECT w.*,t.outcome,t.session,c.oid,o.tree,v.tree actual FROM attempts t
      JOIN work w ON w.id=t.work JOIN candidates c ON c.attempt=t.id JOIN objects o ON o.oid=c.oid
      JOIN objects v ON v.oid=c.wired WHERE t.id=? AND w.id=?`).get(job.attempt, job.work);
    const dependencies = db.prepare('SELECT stream,version FROM dependencies WHERE work=?').all(job.work)
      .map(d => [String(d.stream), Number(d.version)] as const).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (!row || row.generation !== writer.generation || row.profile !== writer.profile ||
        workId(writer, job, z.number().nullable().parse(row.expected), dependencies) !== job.work ||
        hash([...new Set(job.dependencies)].sort()) !== hash(dependencies.map(([key]) => key)) ||
        job.base && !db.prepare('SELECT 1 FROM current WHERE id=? AND oid=? AND tree=? AND name=?')
          .get(job.base.id, job.base.commit, job.base.tree, job.base.name)) throw new Error('Invalid acceptance inputs');
    const request = effects.commandId ?? `accept:${job.attempt}`;
    const command = hash({ work: job.work, attempt: job.attempt, oid: row.oid, effects: {
      ...effects, units: effects.units?.toSorted(), changedUnits: effects.changedUnits?.toSorted(),
    } });
    const prior = db.prepare('SELECT * FROM receipts WHERE request=?').get(request);
    if (prior) {
      if (prior.command !== command) throw new Conflict('Conflicting acceptance');
      return revision(db, Number(prior.acceptance));
    }
    if (accepted(db, job.name)) throw new Conflict('Conflicting acceptance');
    if (row.session !== writer.session || row.outcome !== null) throw new Error('Attempt not owned or already closed');
    if ((tip(db, job.stream)?.id ?? null) !== row.expected || job.stream === 'head' && row.base !== row.expected ||
        db.prepare(`SELECT 1 FROM dependencies d LEFT JOIN tips t USING(stream)
          WHERE d.work=? AND d.version IS NOT t.id`).get(job.work)) throw new Conflict('Base or dependency changed');
    validateEffects(db, job, effects, String(row.tree));
    const { certificates, witness } = evidence(writer, job, String(row.tree), String(row.actual), effects);
    define(db, job, effects, String(row.tree));
    if (effects.boundary === 'adopted') adopt(writer, job, String(row.oid), effects);
    const id = Number(db.prepare('INSERT INTO acceptances(attempt,disposition,oid,decided) VALUES(?,?,?,?)')
      .run(job.attempt, effects.disposition, row.oid, Date.now()).lastInsertRowid);
    if (effects.units?.length) certify(db, job, effects, id, certificates);
    if (effects.units?.length || job.policy === 'final') consume(db, job, id);
    db.prepare('INSERT INTO receipts VALUES(?,?,?)').run(id, command, request);
    for (const stream of [job.stream, ...(effects.units ?? []).map(unit => `unit:${unit}`)]) {
      db.prepare('INSERT INTO effects VALUES(?,?)').run(id, stream);
    }
    db.prepare('INSERT INTO applicable VALUES(?)').run(id);
    if (witness) {
      if (job.plan) for (const name of witness.ids) db.prepare('INSERT INTO witnesses VALUES(?,?,?,?)')
        .run(id, job.plan, name, witness.verification);
      for (const row of witness.confirmations) db.prepare('INSERT INTO confirmations VALUES(?,?,?)')
        .run(id, row.key, witness.verification);
    }
    if (effects.boundary) cut(db, id, effects.boundary);
    db.prepare("UPDATE attempts SET outcome='accepted',ended=? WHERE id=?").run(Date.now(), job.attempt);
    return revision(db, id);
  });
}
