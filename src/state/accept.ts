import { createHash } from 'node:crypto';
import { z } from 'zod';
import { proposal, result } from '../contracts.ts';
import { requirements } from '../migration/policy.ts';
import { auditWitnesses } from './audits.ts';
import { accepted, frozen, proposed, revision, tip, type Decision } from './identity.ts';
import { adoptionPayload, attemptRepairJson, convergenceStateJson, invalidationPayload, lineageJson, packageJson, parseJson,
  recordedGateJson, sourceJson, workDepJson, type LineageJson } from './json-types.ts';
import { unresolved } from './repair.ts';
import { workId, type Attempt } from './work.ts';
import { certify, consume, cut, type Effects } from './lineage.ts';
import { restoreBoundary } from './recovery.ts';
import { hash } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';

export { invalidate, previewInvalidation, prepareInvalidation, pendingInvalidation,
  installInvalidation, rejectInvalidation } from './recovery.ts';

export class Conflict extends Error {}

export type { Effects };

type Subject = { tree: string; actual: string };

function verifyAdministration(writer: Writer, { policy, attempt }: Attempt, { tree, actual }: Subject, effects: Effects) {
  const { db, profile } = writer;
  if (effects.disposition !== 'administrative' || effects.units?.length || tree !== actual) throw new Error('Unverified administration');
  if (policy === 'progress') {
    if (effects.boundary) throw new Error('Missing workspace admission');
    const rounds = db.prepare('SELECT subject_oid,state_json FROM convergence_rounds WHERE generation=?').all(writer.generation);
    let admitted = false;
    for (const roundRow of rounds) {
      const state = parseJson(roundRow.state_json, convergenceStateJson);
      const entry = state.admissions.find(a => a.attempt === attempt && a.admitted);
      if (!entry) continue;
      const pkgRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(entry.assignment);
      const pkg = pkgRow?.package_json ? parseJson(pkgRow.package_json, packageJson) : undefined;
      if (!pkg || pkg.outcome !== 'edited' || pkg.base.commit !== roundRow.subject_oid) continue;
      const verRow = db.prepare('SELECT kind,subject,actual,profile,ended,gates_json FROM verifications WHERE id=? AND attempt=?')
        .get(entry.verification, attempt);
      if (!verRow || verRow.ended === null || verRow.subject !== tree || verRow.actual !== actual || verRow.profile !== profile) continue;
      if (verRow.kind !== 'workspace' && verRow.kind !== 'cold') continue;
      const gates = parseJson(verRow.gates_json, z.array(recordedGateJson));
      if (!gates.length) continue;
      const alreadyDecided = db.prepare('SELECT id FROM decisions WHERE attempt=?').get(attempt);
      if (!alreadyDecided) {
        admitted = true;
        break;
      }
    }
    if (!admitted) throw new Error('Missing workspace admission');
  }
  return { certificates: new Map<string, number>(), witness: undefined };
}

function passingChecks({ db, profile }: Writer, attempt: number, { tree, actual }: Subject) {
  const attemptRow = db.prepare('SELECT work,candidate_oid,wired_oid,prior_attempt,repair_json FROM attempts WHERE id=?').get(attempt);
  const ids = new Set<number>();
  const rows: { id: number; kind: string; unit: string | null; gates: z.infer<typeof recordedGateJson>[] }[] = [];
  const collect = (row: Record<string, unknown>) => {
    const id = Number(row.id);
    if (ids.has(id)) return;
    const expectedActual = row.kind === 'audit' ? tree : actual;
    if (row.ended === null || row.profile !== profile || row.subject !== tree || row.actual !== expectedActual) return;
    const gates = parseJson(row.gates_json, z.array(recordedGateJson));
    if (!gates.length || gates.some(g => !g.passed)) return;
    ids.add(id);
    rows.push({ id, kind: String(row.kind), unit: typeof row.unit === 'string' ? row.unit : null, gates });
  };
  for (const row of db.prepare('SELECT * FROM verifications WHERE attempt=? ORDER BY id DESC').all(attempt)) collect(row);
  if (attemptRow?.repair_json) {
    const repair = parseJson(attemptRow.repair_json, attemptRepairJson);
    for (const verId of repair.proofInputs) {
      const row = db.prepare('SELECT * FROM verifications WHERE id=?').get(verId);
      if (row && row.kind !== 'cold' && row.kind !== 'audit' && row.audit === null) collect(row);
    }
  }
  return rows;
}

export function workspaceChecks(writer: Writer, { attempt, tree }: Decision) {
  const check = passingChecks(writer, attempt, { tree, actual: tree }).find(row => row.kind === 'workspace');
  if (!check) return [];
  return [...check.gates].sort((a, b) => a.name.localeCompare(b.name)).map(g => ({ name: g.name, waiver: g.waiver ?? null }));
}

function certificatesFor(job: Attempt, effects: Effects, checks: ReturnType<typeof passingChecks>) {
  const certificates = new Map<string, number>();
  if (job.policy === 'oracle' && !checks.some(row => row.kind === 'workspace')) throw new Error('Missing workspace evidence');
  if (effects.boundary === 'adopted' && !checks.some(row => row.kind === 'cold')) throw new Error('Missing cold adoption evidence');
  for (const unit of effects.units ?? []) {
    const check = checks.find(row => row.unit === unit &&
      (row.kind === `unit:${unit}` || job.name === `publish:${unit}` && row.kind === 'unit'));
    if (!check) throw new Error(`Missing certificate for ${unit}`);
    certificates.set(unit, check.id);
  }
  return certificates;
}

function verifyAcceptance(writer: Writer, job: Attempt, subject: Subject, effects: Effects) {
  const confirmations = unresolved(writer.db, job.work);
  const required = requirements(job.policy, confirmations.length > 0);
  if (!required) return verifyAdministration(writer, job, subject, effects);
  if (effects.disposition === 'administrative') throw new Error('Cannot bypass verification');
  const temporary = required.scope === 'task' && effects.disposition === 'retain';
  if (subject.tree !== subject.actual && !temporary) throw new Error('Temporary wiring cannot publish');
  const checks = passingChecks(writer, job.attempt, subject);
  const certificates = certificatesFor(job, effects, checks);
  const primary = checks.find(row => row.kind === required.scope);
  if (!primary) throw new Error(`Missing passing ${required.scope} evidence`);
  if (!required.audit) return { certificates, witness: undefined };
  const audit = checks.find(row => row.kind === 'audit');
  if (!audit) throw new Error('Missing independent audit');
  const ids = auditWitnesses(writer, job, audit.id, {
    settle: required.settle, cold: primary.id, tree: subject.tree, repairing: confirmations.length > 0,
  });
  return { certificates, witness: { verification: audit.id, ids, confirmations } };
}

function define(db: Statements, job: Attempt, effects: Effects, tree: string, decisionId: number) {
  if (job.policy === 'init') {
    const runRow = db.prepare('SELECT source_json FROM run').get();
    if (!effects.source || runRow?.source_json) throw new Error('Invalid source initialization');
    const { fingerprint, baseline, manifest } = effects.source;
    if (manifest !== undefined && createHash('sha256').update(manifest).digest('hex') !== fingerprint) {
      throw new Error('Invalid source manifest');
    }
    const payload = { fingerprint, baseline, digest: hash({ fingerprint, baseline }), manifest: manifest ?? null };
    db.prepare('UPDATE run SET source_json=?').run(JSON.stringify(payload));
  }
  if (job.policy !== 'plan' && job.policy !== 'scaffold') return;
  const runRow = db.prepare('SELECT source_json FROM run').get();
  const source = parseJson(runRow?.source_json, sourceJson).fingerprint;
  const maxRow = db.prepare('SELECT max(revision) r FROM plan_revisions').get();
  const nextRev = (maxRow?.r ? Number(maxRow.r) : 0) + 1;
  if (job.policy === 'plan') {
    const assignment = db.prepare(`SELECT id,result FROM assignments WHERE attempt=? AND role='planner' AND target=?
      ORDER BY id DESC LIMIT 1`).get(job.attempt, tree);
    const output = result.parse(JSON.parse(z.string().parse(assignment?.result)));
    if (!assignment || !effects.proposal || output.status !== 'pass' || !output.plan || tree !== job.base?.tree ||
      hash(output.plan) !== hash(effects.proposal)) throw new Error('Invalid proposal');
    const planId = hash(['proposal', source, null, job.attempt, output.plan]);
    const inputsJson = JSON.stringify({ requirements: effects.requirements, guidance: effects.guidance });
    db.prepare(`INSERT INTO plan_revisions(revision,plan_id,kind,source_fingerprint,attempt,assignment,acceptance,plan_json,inputs_json,reason,created_at)
      VALUES(?,?,'proposal',?,?,?,?,?,?,'proposal',?)`)
      .run(nextRev, planId, source, job.attempt, Number(assignment.id), decisionId, JSON.stringify(output.plan), inputsJson, Date.now());
  } else {
    const plan = proposal.parse(effects.plan);
    const planId = hash(['plan', source, job.plan, job.attempt, plan]);
    db.prepare(`INSERT INTO plan_revisions(revision,plan_id,kind,source_fingerprint,attempt,acceptance,plan_json,reason,created_at)
      VALUES(?,?,'plan',?,?,?,?,'scaffold',?)`)
      .run(nextRev, planId, source, job.attempt, decisionId, JSON.stringify(plan), Date.now());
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
  for (const row of db.prepare("SELECT package_json FROM assignments WHERE attempt=? AND role='resolver'").all(job.attempt)) {
    const pkg = row.package_json ? parseJson(row.package_json, packageJson) : undefined;
    if (!pkg || pkg.outcome !== 'edited') throw new Error('Incomplete repair package');
  }
}

function adopt(writer: Writer, job: Attempt, oid: string, effects: Effects) {
  const { db, generation } = writer;
  const boundaryRow = db.prepare(`SELECT id,boundary FROM decisions WHERE active=1
    AND (boundary LIKE 'cut:%' OR boundary='adopted') ORDER BY id DESC LIMIT 1`).get();
  const adoptRow = db.prepare("SELECT id,payload_json FROM operator_log WHERE kind='adoption' AND status IS NULL AND generation=?")
    .get(generation);
  const payload = adoptRow ? parseJson(adoptRow.payload_json, adoptionPayload) : undefined;
  if (!boundaryRow || job.policy !== 'workspace' || job.stage !== 4 || effects.disposition !== 'publish' ||
    !payload || payload.name !== job.name || payload.base !== (job.base?.id ?? null) || payload.oid !== oid) {
    throw new Error('Invalid adoption intent');
  }
  restoreBoundary(db, Number(boundaryRow.id));
  db.prepare("UPDATE attempts SET outcome='interrupted' WHERE outcome IS NULL AND id<>?").run(job.attempt);
  const invPayload = invalidationPayload.parse({
    boundary: Number(boundaryRow.id),
    boundaryName: String(boundaryRow.boundary),
    selected: job.name,
    kind: 'adopt',
  });
  db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
    VALUES('invalidation',?,?,?,'installed',?,?)`)
    .run(writer.session, generation + 1, job.name, JSON.stringify(invPayload), Date.now());
  db.prepare('UPDATE run SET generation=?').run(generation + 1);
  return { adoptRowId: Number(adoptRow!.id), payload };
}

export function accept(writer: Writer, job: Attempt, effects: Effects) {
  return write(writer, db => {
    const row = db.prepare(`SELECT w.*,t.outcome,t.session,t.candidate_oid oid,t.candidate_tree tree,t.wired_tree actual
      FROM attempts t JOIN work_items w ON w.id=t.work WHERE t.id=? AND w.id=? AND t.candidate_oid IS NOT NULL`)
      .get(job.attempt, job.work);
    const dependencies = row ? parseJson(row.deps_json, z.array(workDepJson)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) : [];
    if (!row || row.generation !== writer.generation || row.profile !== writer.profile ||
        workId(writer, job, z.number().nullable().parse(row.expected), dependencies) !== job.work ||
        hash([...new Set(job.dependencies)].sort()) !== hash(dependencies.map(([key]) => key)) ||
        job.base && !db.prepare(`SELECT 1 FROM decisions d JOIN work_items w ON w.id=d.work
          WHERE d.id=? AND d.oid=? AND d.tree=? AND w.name=? AND d.active=1`)
          .get(job.base.id, job.base.commit, job.base.tree, job.base.name)) throw new Error('Invalid acceptance inputs');
    const request = effects.commandId ?? `accept:${job.attempt}`;
    const command = hash({ work: job.work, attempt: job.attempt, oid: row.oid, effects: {
      ...effects, units: effects.units?.toSorted(), changedUnits: effects.changedUnits?.toSorted(),
    } });
    const prior = db.prepare('SELECT id,command FROM decisions WHERE request=?').get(request);
    if (prior) {
      if (prior.command !== command) throw new Conflict('Conflicting acceptance');
      return revision(db, Number(prior.id));
    }
    if (accepted(db, job.name)) throw new Conflict('Conflicting acceptance');
    if (row.session !== writer.session || row.outcome !== null) throw new Error('Attempt not owned or already closed');
    if ((tip(db, job.stream)?.id ?? null) !== row.expected || job.stream === 'head' && row.base !== row.expected ||
        dependencies.some(([stream, version]) => tip(db, stream)?.id !== version)) throw new Conflict('Base or dependency changed');
    validateEffects(db, job, effects, String(row.tree));
    const { certificates, witness } = verifyAcceptance(writer, job, { tree: String(row.tree), actual: String(row.actual) }, effects);
    const adopted = effects.boundary === 'adopted' ? adopt(writer, job, String(row.oid), effects) : undefined;
    const streams = [job.stream, ...(effects.units ?? []).map(unit => `unit:${unit}`)];
    const lineage: LineageJson = lineageJson.parse({});
    if (witness) {
      if (job.plan) {
        for (const obligation of witness.ids) {
          lineage.witnesses.push({ plan: job.plan, obligation, verification: witness.verification });
        }
      }
      for (const item of witness.confirmations) {
        lineage.confirmations.push({ finding: item.key, verification: witness.verification });
      }
    }
    const id = Number(db.prepare(`INSERT INTO decisions(attempt,work,disposition,oid,tree,decided,active,request,command,boundary,parent_boundary,streams_json,active_streams_json,lineage_json)
      VALUES(?,?,?,?,?,?,0,?,?,?,NULL,?,'[]',?)`)
      .run(job.attempt, job.work, effects.disposition, String(row.oid), String(row.tree), Date.now(), request, command,
        effects.boundary ?? null, JSON.stringify(streams), JSON.stringify(lineage)).lastInsertRowid);
    if (effects.units?.length) {
      certify(db, job, effects, id, certificates, lineage);
    }
    if (effects.units?.length || job.policy === 'final') {
      consume(db, job, lineage);
    }
    let parentBoundary: number | null = null;
    if (effects.boundary) {
      parentBoundary = cut(db, lineage);
      lineage.members.push(id);
    }
    db.prepare('UPDATE decisions SET active=1,parent_boundary=?,active_streams_json=?,lineage_json=? WHERE id=?')
      .run(parentBoundary, JSON.stringify(streams), JSON.stringify(lineage), id);
    define(db, job, effects, String(row.tree), id);
    if (adopted) {
      adopted.payload.acceptance = id;
      db.prepare("UPDATE operator_log SET status='accepted',payload_json=?,ended_at=? WHERE id=?")
        .run(JSON.stringify(adopted.payload), Date.now(), adopted.adoptRowId);
    }
    db.prepare("UPDATE attempts SET outcome='accepted',ended=? WHERE id=?").run(Date.now(), job.attempt);
    return revision(db, id);
  });
}
