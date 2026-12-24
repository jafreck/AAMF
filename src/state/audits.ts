import { z } from 'zod';
import { issue, proposal, result, type Gate } from '../contracts.ts';
import { attemptRepairJson, auditMetaJson, convergenceStateJson, lineageJson, parseJson, recordedGateJson, workDeltaJson, workDepJson } from './json-types.ts';
import type { Attempt } from './work.ts';
import { hash } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';

const strings = z.array(z.string());
const parsed = (value: unknown) => JSON.parse(z.string().parse(value)) as unknown;

export function assertRepairs(db: Statements, attempt: number, verification: number) {
  const ver = db.prepare('SELECT attempt,subject,audit,audit_json FROM verifications WHERE id=? AND attempt=?').get(verification, attempt);
  const att = db.prepare('SELECT work,candidate_tree,repair_json FROM attempts WHERE id=?').get(attempt);
  const assign = ver?.audit ? db.prepare("SELECT input,result,target FROM assignments WHERE id=? AND attempt=? AND role='auditor'")
    .get(Number(ver.audit), attempt) : undefined;
  if (!ver || !att || !assign || !assign.result || ver.subject !== att.candidate_tree || assign.target !== att.candidate_tree) {
    throw new Error('Missing independent confirmation');
  }
  const assignment = z.object({ job: z.string().optional(), scope: strings, findings: z.array(issue) }).parse(parsed(assign.input));
  if (assignment.job !== 'confirmation') throw new Error('Missing independent confirmation');
  const verdict = result.parse(parsed(assign.result));
  const checked = new Set(verdict.checkedFiles);
  const meta = ver.audit_json ? parseJson(ver.audit_json, auditMetaJson) : {};
  const measured = new Map(meta.files ?? []);
  if (verdict.status !== 'pass' || verdict.findings.length || checked.size !== verdict.checkedFiles?.length ||
    checked.size !== assignment.scope.length || checked.size !== measured.size ||
    assignment.scope.some(path => !checked.has(path)) || [...measured.keys()].some(path => !checked.has(path))) {
    throw new Error('Incomplete confirmation coverage');
  }
  const repair = parseJson(att.repair_json, attemptRepairJson);
  const confirmed = new Set<number>();
  for (const row of db.prepare('SELECT lineage_json FROM decisions WHERE active=1 AND attempt<>?').all(attempt)) {
    for (const item of parseJson(row.lineage_json, lineageJson).confirmations) confirmed.add(item.finding);
  }
  const findingAliases = new Map<number, string>();
  for (const f of db.prepare('SELECT id,alias FROM findings WHERE work=?').all(String(att.work))) {
    findingAliases.set(Number(f.id), String(f.alias));
  }
  const causes: { alias: string; path: string }[] = [];
  for (const cause of repair.retention?.causes ?? []) {
    if (confirmed.has(cause.key)) continue;
    if (measured.get(cause.path) !== cause.after) continue;
    const alias = findingAliases.get(cause.key);
    if (alias) causes.push({ alias, path: cause.path });
  }
  const aliases = new Set(causes.map(c => c.alias));
  if (aliases.size !== verdict.confirmed?.length || aliases.size !== assignment.findings.length) throw new Error('Incorrect confirmation set');
  for (const id of aliases) {
    if (!assignment.findings.some(f => f.id === id) || !verdict.confirmed.includes(id) || !verdict.citations?.some(c => c.id === id &&
      verdict.checkedFiles?.includes(c.path) && causes.some(p => p.alias === id && p.path === c.path))) {
      throw new Error(`Missing causal confirmation for ${id}`);
    }
  }
}

export function gateFingerprint(checks: Gate[]) {
  return hash(checks.map(gate => ({
    name: gate.name, passed: gate.passed, exitCode: gate.exitCode, waiver: gate.waiver,
    binding: 'binding' in gate ? gate.binding : undefined,
  })));
}

export function bindAuditProof(writer: Writer, job: Attempt, execution: number, fingerprint: string) {
  return write(writer, db => {
    const workRow = db.prepare('SELECT deps_json,deltas_json FROM work_items WHERE id=?').get(job.work);
    const deps = workRow ? parseJson(workRow.deps_json, z.array(workDepJson)) : [];
    const deltas = workRow ? parseJson(workRow.deltas_json, z.array(workDeltaJson)) : [];
    const deltaIds = new Set(deltas.map(d => d.delta));
    const independentDependencies = deps
      .filter(([, version]) => !deltaIds.has(version))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([stream, version]) => ({ stream, version }));
    const identity = hash([writer.generation, writer.profile, job.stage, job.policy, job.plan, independentDependencies, fingerprint]);
    let prior: { verification: number; audit: number } | undefined;
    const candidates = db.prepare(`SELECT v.id,v.audit,v.audit_json FROM verifications v
      JOIN decisions d ON d.attempt=v.attempt AND d.tree=v.subject
      WHERE d.active=1 AND v.kind='audit' AND v.audit IS NOT NULL AND v.audit_json IS NOT NULL ORDER BY v.id DESC`).all();
    for (const row of candidates) {
      const meta = parseJson(row.audit_json, auditMetaJson);
      if (meta.identity === identity && meta.reused === null) {
        prior = { verification: Number(row.id), audit: Number(row.audit) };
        break;
      }
    }
    const existingRow = db.prepare('SELECT audit_json FROM verifications WHERE id=?').get(execution);
    const meta = existingRow?.audit_json ? parseJson(existingRow.audit_json, auditMetaJson) : {};
    meta.identity = identity;
    meta.reused = prior?.verification ?? null;
    db.prepare('UPDATE verifications SET audit_json=? WHERE id=?').run(JSON.stringify(meta), execution);
    return prior?.audit;
  });
}

export function bindShardAudit(writer: Writer, job: Attempt, verification: number) {
  if (!job.base || !job.plan) return;
  const { db } = writer;
  const verRow = db.prepare('SELECT subject,audit_json FROM verifications WHERE id=? AND attempt=?').get(verification, job.attempt);
  if (!verRow) return;
  const meta = verRow.audit_json ? parseJson(verRow.audit_json, auditMetaJson) : {};
  const measured = (meta.files ?? []).map(([path]) => path);
  const rounds = db.prepare(`SELECT id,manifest,state_json FROM convergence_rounds
    WHERE generation=? AND boundary=? AND base=? AND subject_tree=? ORDER BY id DESC`)
    .all(writer.generation, job.policy, job.base.id, String(verRow.subject));
  for (const roundRow of rounds) {
    const manifest = z.object({
      kind: z.string().optional(),
      plan: z.string().optional(),
      profile: z.string().optional(),
      shards: z.array(z.object({ key: z.string() })).optional(),
    }).safeParse(JSON.parse(String(roundRow.manifest)));
    if (!manifest.success || manifest.data.kind !== 'verdict' || manifest.data.plan !== job.plan || manifest.data.profile !== writer.profile) {
      continue;
    }
    const expected = manifest.data.shards?.length ?? 0;
    if (!expected) continue;
    const state = parseJson(roundRow.state_json, convergenceStateJson);
    const coveredShards = new Set<string>();
    const coveredFiles = new Set<string>();
    for (const use of state.uses) {
      const assignRow = db.prepare('SELECT result FROM assignments WHERE id=?').get(use.assignment);
      if (!assignRow?.result) continue;
      const verdict = result.parse(JSON.parse(String(assignRow.result)));
      if (verdict.status !== 'pass' || verdict.findings.length) continue;
      coveredShards.add(use.shard);
      for (const file of verdict.checkedFiles ?? []) coveredFiles.add(file);
    }
    if (coveredShards.size !== expected) continue;
    if (measured.some(path => !coveredFiles.has(path))) continue;
    write(writer, tx => {
      const current = tx.prepare('SELECT audit_json FROM verifications WHERE id=?').get(verification);
      const updated = current?.audit_json ? parseJson(current.audit_json, auditMetaJson) : {};
      updated.round = Number(roundRow.id);
      tx.prepare('UPDATE verifications SET audit_json=? WHERE id=?').run(JSON.stringify(updated), verification);
    });
    return true;
  }
}

function auditAssignments(db: Statements, verification: number): { input: string; result: string }[] {
  const ver = db.prepare('SELECT attempt,subject,audit,audit_json FROM verifications WHERE id=?').get(verification);
  if (!ver) return [];
  const meta = ver.audit_json ? parseJson(ver.audit_json, auditMetaJson) : {};
  const ids = new Set<number>();
  if (ver.audit !== null) {
    const direct = db.prepare("SELECT id FROM assignments WHERE id=? AND attempt=? AND role='auditor' AND target=?")
      .get(Number(ver.audit), Number(ver.attempt), String(ver.subject));
    if (direct) ids.add(Number(direct.id));
  }
  if (meta.reused) {
    const origin = db.prepare(`SELECT v.audit,v.audit_json FROM verifications v
      JOIN decisions d ON d.attempt=v.attempt AND d.tree=v.subject
      WHERE v.id=? AND d.active=1`).get(meta.reused);
    if (origin?.audit !== null && origin?.audit_json) {
      const originMeta = parseJson(origin.audit_json, auditMetaJson);
      if (originMeta.identity === meta.identity) ids.add(Number(origin.audit));
    }
  }
  if (meta.round) {
    const roundRow = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(meta.round);
    if (roundRow) {
      const state = parseJson(roundRow.state_json, convergenceStateJson);
      for (const use of state.uses) ids.add(use.assignment);
    }
  }
  const rows: { input: string; result: string }[] = [];
  for (const id of ids) {
    const row = db.prepare("SELECT input,result FROM assignments WHERE id=? AND role='auditor' AND target=? AND result IS NOT NULL")
      .get(id, String(ver.subject));
    if (row) rows.push({ input: String(row.input), result: String(row.result) });
  }
  return rows;
}

export function auditWitnesses(writer: Writer, job: Attempt, verification: number,
  proof: { settle: boolean; cold: number; tree: string; repairing: boolean }) {
  const { db } = writer;
  const sources = auditAssignments(db, verification);
  if (!sources.length) throw new Error('Missing independent audit');
  const witnesses = sources.flatMap(source => {
    const verdict = result.parse(JSON.parse(source.result));
    if (verdict.status !== 'pass' || verdict.findings.length) throw new Error('Unresolved audit findings');
    return verdict.witnessed;
  });
  const witnessed = new Set(witnesses);
  const assigned = z.object({ obligations: z.array(z.string()) });
  let obligations: string[];
  if (proof.settle) {
    const planRow = db.prepare('SELECT plan_json FROM plan_revisions WHERE plan_id=?').get(job.plan ?? null);
    obligations = planRow ? proposal.parse(JSON.parse(String(planRow.plan_json))).obligations.map(o => o.id) : [];
  } else {
    obligations = sources.flatMap(row => assigned.parse(JSON.parse(row.input)).obligations);
  }
  if ((!proof.settle && witnessed.size !== witnesses.length) || obligations.some(name => !witnessed.has(name))) {
    throw new Error('Outstanding obligations');
  }
  if (proof.settle) assertSettlements(writer, job, obligations, proof);
  if (proof.repairing) assertRepairs(db, job.attempt, verification);
  return obligations;
}

function assertSettlements(writer: Writer, job: Attempt, obligations: string[], { tree, cold }: { tree: string; cold: number }) {
  const { db } = writer;
  const rounds = db.prepare(`SELECT state_json FROM convergence_rounds
    WHERE generation=? AND boundary=? AND subject_tree=?`).all(writer.generation, job.policy, tree);
  const settlements = rounds.flatMap(row => parseJson(row.state_json, convergenceStateJson).settlements)
    .filter(item => item.attempt === job.attempt);
  const settled = new Set(settlements.map(row => row.obligation));
  if (!obligations.length || obligations.some(name => !settled.has(name)) ||
    settlements.some(row => row.status !== 'satisfied' && !(row.status === 'waived' && row.kind === 'provisional' && row.waiver))) {
    throw new Error('Missing shard settlement');
  }
  if (settlements.some(row => row.kind === 'provisional' && row.status === 'satisfied')) {
    const coldRow = db.prepare('SELECT gates_json FROM verifications WHERE id=?').get(cold);
    const gates = coldRow ? parseJson(coldRow.gates_json, z.array(recordedGateJson)) : [];
    if (!gates.some(gate => gate.name === 'oracle-verify' && gate.passed && gate.binding !== undefined)) {
      throw new Error('Missing provisional behavioral proof');
    }
  }
}
