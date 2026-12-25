import { createHash } from 'node:crypto';
import { z } from 'zod';
import { proposal, result } from '../contracts.ts';
import { requirements } from '../migration/policy.ts';
import { auditWitnesses } from './audits.ts';
import { accepted, frozen, proposed, revision, tip, type Decision } from './identity.ts';
import { carryForwardPlanRevision } from './plan-revisions.ts';
import { allConfirmedByGates, deterministicGateNames, unresolved } from './repair.ts';
import { workId, type Attempt } from './work.ts';
import { certify, consume, cut, type Effects } from './lineage.ts';
import { restoreBoundary } from './recovery.ts';
import { hash } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import * as sql from './sql.generated.ts';

export { invalidate, previewInvalidation, prepareInvalidation, pendingInvalidation,
  installInvalidation, rejectInvalidation } from './recovery.ts';

export class Conflict extends Error {}

export type { Effects };

type Subject = { tree: string; actual: string };

function verifyAdministration(writer: Writer, { policy, attempt }: Attempt, { tree, actual }: Subject, effects: Effects) {
  const { db, profile } = writer;
  if (effects.disposition !== 'administrative' || effects.units?.length || tree !== actual) throw new Error('Unverified administration');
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
  return { certificates: new Map<string, number>(), witness: undefined, gateConfirmations: undefined };
}

function passingChecks({ db, profile }: Writer, attempt: number, { tree, actual }: Subject) {
  return db.prepare(sql.PASSING_CHECKS).all(attempt, profile, tree, actual);
}

export function workspaceChecks(writer: Writer, { attempt, tree }: Decision) {
  const check = passingChecks(writer, attempt, { tree, actual: tree }).find(row => row.kind === 'workspace');
  if (!check) return [];
  const gate = z.object({ name: z.string(), waiver: z.string().nullable() });
  return writer.db.prepare('SELECT name,waiver FROM gates WHERE verification=? ORDER BY name')
    .all(check.id).map(row => gate.parse(row));
}

function certificatesFor(job: Attempt, effects: Effects, checks: ReturnType<typeof passingChecks>) {
  const certificates = new Map<string, number>();
  if (job.policy === 'oracle' && !checks.some(row => row.kind === 'workspace')) throw new Error('Missing workspace evidence');
  if (effects.boundary === 'adopted' && !checks.some(row => row.kind === 'cold')) throw new Error('Missing cold adoption evidence');
  for (const unit of effects.units ?? []) {
    const check = checks.find(row => row.unit === unit &&
      (row.kind === `unit:${unit}` || job.name === `publish:${unit}` && row.kind === 'unit'));
    if (!check) throw new Error(`Missing certificate for ${unit}`);
    certificates.set(unit, Number(check.id));
  }
  return certificates;
}

function passedGateMap(writer: Writer, checks: ReturnType<typeof passingChecks>, primaryId?: number) {
  const ordered = primaryId === undefined ? checks
    : [...checks.filter(row => Number(row.id) === primaryId), ...checks.filter(row => Number(row.id) !== primaryId)];
  const map = new Map<string, number>();
  for (const check of ordered) {
    const id = Number(check.id);
    for (const gate of writer.db.prepare('SELECT name FROM gates WHERE verification=? AND passed=1').all(id)) {
      const name = String(gate.name);
      if (!map.has(name)) map.set(name, id);
    }
  }
  return map;
}

function verifyAcceptance(writer: Writer, job: Attempt, subject: Subject, effects: Effects) {
  const confirmations = unresolved(writer.db, job.work);
  const checks = passingChecks(writer, job.attempt, subject);
  const initialScope = requirements(job.policy, false)?.scope;
  const primary = initialScope ? checks.find(row => row.kind === initialScope) : undefined;
  const gateMap = confirmations.length && checks.length ? passedGateMap(writer, checks, primary ? Number(primary.id) : undefined) : new Map<string, number>();
  const gateConfirmed = allConfirmedByGates(confirmations, new Set(gateMap.keys()));
  const needsAuditConfirm = confirmations.length > 0 && !gateConfirmed;
  const required = requirements(job.policy, needsAuditConfirm);
  if (!required) return verifyAdministration(writer, job, subject, effects);
  if (effects.disposition === 'administrative') throw new Error('Cannot bypass verification');
  const temporary = required.scope === 'task' && effects.disposition === 'retain';
  if (subject.tree !== subject.actual && !temporary) throw new Error('Temporary wiring cannot publish');
  const certificates = certificatesFor(job, effects, checks);
  if (!primary) throw new Error(`Missing passing ${required.scope} evidence`);
  const gateConfirmations = gateConfirmed ? confirmations.map(row => {
    const names = deterministicGateNames(row.evidence) ?? [];
    return { key: row.key, verification: gateMap.get(names[0]) ?? Number(primary.id) };
  }) : undefined;
  if (!required.audit) return { certificates, witness: undefined, gateConfirmations };
  const audit = checks.find(row => row.kind === 'audit');
  if (!audit) throw new Error('Missing independent audit');
  const verification = Number(audit.id);
  const ids = auditWitnesses(writer, job, verification, {
    settle: required.settle, cold: Number(primary.id), tree: subject.tree, repairing: needsAuditConfirm,
  });
  return { certificates, witness: { verification, ids, confirmations: needsAuditConfirm ? confirmations : [] }, gateConfirmations };
}

function define(db: Statements, job: Attempt, effects: Effects, tree: string) {
  if (job.policy === 'init') {
    if (!effects.source || db.prepare('SELECT 1 FROM sources').get()) throw new Error('Invalid source initialization');
    const { fingerprint, baseline, manifest, overview } = effects.source;
    if (manifest !== undefined && createHash('sha256').update(manifest).digest('hex') !== fingerprint) {
      throw new Error('Invalid source manifest');
    }
    db.prepare('INSERT INTO sources(fingerprint,baseline,digest,manifest,overview) VALUES(?,?,?,?,?)')
      .run(fingerprint, baseline, hash({ fingerprint, baseline }), manifest ?? null, overview ?? null);
  }
  if (job.policy !== 'plan' && job.policy !== 'scaffold') return;
  const source = z.string().parse(db.prepare('SELECT fingerprint FROM sources').get()?.fingerprint);
  if (job.policy === 'plan') {
    const assignment = db.prepare(`SELECT id,result FROM assignments WHERE attempt=? AND role='planner' AND target=?
      ORDER BY id DESC LIMIT 1`).get(job.attempt, tree);
    const output = result.parse(JSON.parse(z.string().parse(assignment?.result)));
    if (!assignment || !effects.proposal || output.status !== 'pass' || !output.plan || tree !== job.base?.tree ||
      hash(output.plan) !== hash(effects.proposal)) throw new Error('Invalid proposal');
    const id = hash(['proposal', source, null, job.attempt, output.plan]);
    db.prepare('INSERT INTO proposals VALUES(?,?,?,?,?,?,?)').run(id, source, JSON.stringify(output.plan), job.attempt,
      assignment.id, JSON.stringify(effects.requirements), JSON.stringify(effects.guidance));
  } else {
    const plan = proposal.parse(effects.plan);
    const id = hash(['plan', source, job.plan, job.attempt, plan]);
    db.prepare('INSERT INTO plans VALUES(?,?,?,?)').run(id, source, JSON.stringify(plan), job.attempt);
    for (const o of plan.obligations) db.prepare('INSERT INTO obligations VALUES(?,?,?)').run(id, o.id, o.description);
  }
}

function validateEffects(db: Statements, job: Attempt, effects: Effects, tree: string) {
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
  if (policy === 'plan' && (!effects.requirements || !effects.guidance) ||
      policy !== 'plan' && (effects.requirements || effects.guidance)) {
    throw new Error('Invalid planning inputs snapshot');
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
  } else if (policy === 'sync') {
    if (job.stage !== 3 || !name.startsWith('sync:') || stream !== 'head' || boundary
      || !['publish', 'certify'].includes(disposition) || frozen(db).id !== plan) {
      throw new Error('Invalid workspace sync binding');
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
  carryForwardPlanRevision(db, generation, generation + 1);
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
    const prior = db.prepare('SELECT id acceptance,command FROM acceptances WHERE request=?').get(request);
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
    const { certificates, witness, gateConfirmations } = verifyAcceptance(writer, job, { tree: String(row.tree), actual: String(row.actual) }, effects);
    define(db, job, effects, String(row.tree));
    if (effects.boundary === 'adopted') adopt(writer, job, String(row.oid), effects);
    const id = Number(db.prepare('INSERT INTO acceptances(attempt,disposition,oid,decided,command,request) VALUES(?,?,?,?,?,?)')
      .run(job.attempt, effects.disposition, row.oid, Date.now(), command, request).lastInsertRowid);
    if (effects.units?.length) certify(db, job, effects, id, certificates);
    if (effects.units?.length || job.policy === 'final') consume(db, job, id);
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
    if (gateConfirmations) {
      for (const row of gateConfirmations) db.prepare('INSERT INTO confirmations VALUES(?,?,?)')
        .run(id, row.key, row.verification);
    }
    if (effects.boundary) cut(db, id, effects.boundary);
    db.prepare("UPDATE attempts SET outcome='accepted',ended=? WHERE id=?").run(Date.now(), job.attempt);
    return revision(db, id);
  });
}
