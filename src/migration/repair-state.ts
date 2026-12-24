import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { issue, testIdentity, type Gate, type Issue, type RepairFinding, type Revision } from '../contracts.ts';
import { attemptRepairJson, auditMetaJson, limitPayload, packageJson, parseJson, protectedPathJson, recordedGateJson } from '../state/json-types.ts';
import { confirmedFindings } from '../state/repair.ts';
import type { Statements } from '../state/transaction.ts';
import { recordFindings } from '../state/work.ts';

type Job = { attempt: number; work: string };
const parsed = (value: unknown) => JSON.parse(z.string().parse(value)) as unknown;

function readRepair(db: Statements, attempt: number) {
  const row = db.prepare('SELECT repair_json FROM attempts WHERE id=?').get(attempt);
  return parseJson(row?.repair_json ?? '{}', attemptRepairJson);
}

function writeRepair(db: Statements, attempt: number, value: z.infer<typeof attemptRepairJson>) {
  db.prepare('UPDATE attempts SET repair_json=? WHERE id=?').run(JSON.stringify(value), attempt);
}

export function seed(db: Statements, job: Job, issues: readonly RepairFinding[], aliases?: readonly string[]) {
  const definition = JSON.stringify(issues.map(({ evidence, ...finding }) => ({ ...issue.parse(finding), evidence })));
  const prior = db.prepare('SELECT seed_json FROM work_items WHERE id=?').get(job.work);
  if (prior?.seed_json) {
    if (prior.seed_json !== definition) throw new Error('Changed repair manifest');
    return;
  }
  db.prepare('UPDATE work_items SET seed_json=?,seed_attempt=? WHERE id=?').run(definition, job.attempt, job.work);
  recordFindings(db, job, issues, aliases);
}

export function active(db: DatabaseSync, job: Job) {
  return !!db.prepare('SELECT 1 FROM attempts WHERE id=? AND work=? AND outcome IS NULL').get(job.attempt, job.work);
}

export function protectedPaths(db: DatabaseSync, work: string) {
  const row = db.prepare('SELECT protected_json FROM work_items WHERE id=?').get(work);
  if (!row) return [];
  return parseJson(row.protected_json, z.array(protectedPathJson)).map(item => item.path);
}

export function protectedTests(db: DatabaseSync, job: Job) {
  const activeWorks = new Set<string>([job.work]);
  for (const row of db.prepare('SELECT work FROM decisions WHERE active=1').all()) activeWorks.add(String(row.work));
  const tests = new Map<string, z.infer<typeof testIdentity>>();
  for (const work of activeWorks) {
    const paths = new Set(protectedPaths(db, work));
    if (!paths.size) continue;
    for (const row of db.prepare('SELECT test FROM findings WHERE work=? AND test IS NOT NULL').all(work)) {
      const item = testIdentity.parse(parsed(row.test));
      if (paths.has(item.path)) tests.set(JSON.stringify(item), item);
    }
  }
  return [...tests.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);
}

export function priorCandidate(db: DatabaseSync, work: string) {
  const row = db.prepare(`SELECT id,candidate_oid,candidate_tree,outcome,repair_json FROM attempts
    WHERE work=? AND candidate_oid IS NOT NULL AND outcome IN ('interrupted','error','failed')
    ORDER BY id DESC LIMIT 1`).get(work);
  if (!row) return;
  const repair = parseJson(row.repair_json, attemptRepairJson);
  const revision = repair.rebuild?.subject ?? { commit: String(row.candidate_oid), tree: String(row.candidate_tree) };
  return { attempt: Number(row.id), revision, resume: row.outcome !== 'failed' && !repair.rebuild };
}

export function grant(db: DatabaseSync, assignment: number, id: string, paths: string[], reason: string, approved: boolean) {
  const row = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(assignment);
  const pkg = row?.package_json ? parseJson(row.package_json, packageJson) : undefined;
  if (!pkg) throw new Error(`Unassigned scope request: ${id}`);
  let findingId: number | undefined;
  for (const fid of pkg.findings) {
    const f = db.prepare('SELECT id FROM findings WHERE id=? AND alias=?').get(fid, id);
    if (f) {
      findingId = Number(f.id);
      break;
    }
  }
  if (findingId === undefined) throw new Error(`Unassigned scope request: ${id}`);
  pkg.scopes.push({ finding: findingId, paths, reason, approved });
  db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), assignment);
}

export function expanded(db: DatabaseSync, key: number, finding: Issue): Issue {
  const extra: string[] = [];
  for (const row of db.prepare('SELECT package_json FROM assignments WHERE package_json IS NOT NULL').all()) {
    const pkg = parseJson(row.package_json, packageJson);
    for (const s of pkg.scopes) {
      if (s.finding === key && s.approved) extra.push(...s.paths);
    }
  }
  return { ...finding, paths: [...new Set([...finding.paths, ...extra])] };
}

export interface Package { paths: string[]; findings: Issue[] }
export interface Contribution { assignment: number; revision: Revision }

export function manifest(db: DatabaseSync, job: Job, base: Revision, groups: Package[]) {
  const repair = readRepair(db, job.attempt);
  groups.forEach((group, ordinal) => {
    repair.manifest.push({ ordinal, base, definition: JSON.stringify(group), assignment: null });
  });
  writeRepair(db, job.attempt, repair);
}

export function recovered(db: DatabaseSync, job: Job, ordinal: number): Contribution | undefined {
  const current = readRepair(db, job.attempt).manifest.find(m => m.ordinal === ordinal);
  if (!current) return;
  const excluded = new Set<number>();
  for (const row of db.prepare('SELECT repair_json FROM attempts WHERE work=?').all(job.work)) {
    for (const id of parseJson(row.repair_json, attemptRepairJson).rebuild?.exclusions ?? []) excluded.add(id);
  }
  const targetDef = JSON.parse(current.definition) as Package;
  const rows = db.prepare(`SELECT id,repair_json FROM attempts WHERE work=? AND id<?
    AND outcome IN ('interrupted','error','failed','no-edit') ORDER BY id DESC`).all(job.work, job.attempt);
  for (const row of rows) {
    const oldManifest = parseJson(row.repair_json, attemptRepairJson).manifest;
    const match = oldManifest.find(m => m.base.commit === current.base.commit && m.definition === current.definition);
    if (!match) continue;
    const assigns = db.prepare("SELECT id,input,package_json FROM assignments WHERE attempt=? AND role='resolver' AND package_json IS NOT NULL")
      .all(Number(row.id));
    for (const a of assigns) {
      const assignId = Number(a.id);
      if (excluded.has(assignId)) continue;
      const pkg = parseJson(a.package_json, packageJson);
      if (pkg.base.commit !== current.base.commit || pkg.outcome !== 'edited' || !pkg.authored) continue;
      const input = JSON.parse(String(a.input)) as { scope?: string[]; findings?: Issue[] };
      if (JSON.stringify(input.scope) === JSON.stringify(targetDef.paths)
        && JSON.stringify(input.findings) === JSON.stringify(targetDef.findings)) {
        return { assignment: assignId, revision: pkg.authored };
      }
    }
  }
}

export function attach(db: DatabaseSync, job: Job, prior?: number, edits: Contribution[] = []) {
  const repair = readRepair(db, job.attempt);
  if (prior !== undefined) {
    const priorRow = db.prepare('SELECT repair_json FROM attempts WHERE id=? AND work=?').get(prior, job.work);
    if (priorRow) {
      const priorRepair = parseJson(priorRow.repair_json, attemptRepairJson);
      const excluded = new Set(priorRepair.rebuild?.exclusions ?? []);
      for (const id of priorRepair.inputs) {
        if (!excluded.has(id) && !repair.inputs.includes(id)) repair.inputs.push(id);
      }
    }
  }
  edits.forEach(({ assignment }, ordinal) => {
    const entry = repair.manifest.find(m => m.ordinal === ordinal);
    if (entry) entry.assignment = assignment;
    if (!repair.inputs.includes(assignment)) repair.inputs.push(assignment);
  });
  writeRepair(db, job.attempt, repair);
}

export function resumeBatch(db: DatabaseSync, prior: number) {
  const chain: number[] = [];
  let cursor: number | null = prior;
  while (cursor !== null) {
    const id: number = cursor;
    chain.push(id);
    const row = db.prepare('SELECT prior_attempt FROM attempts WHERE id=?').get(id);
    cursor = row?.prior_attempt !== null && row?.prior_attempt !== undefined ? Number(row.prior_attempt) : null;
  }
  const items: { ordinal: number; base: Revision; assignment: number; authored: Revision }[] = [];
  for (const attemptId of chain) {
    const repair = readRepair(db, attemptId);
    for (const entry of repair.manifest) {
      if (entry.assignment === null || entry.assignment === undefined) continue;
      const assignRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(entry.assignment);
      const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
      if (pkg?.authored) items.push({ ordinal: entry.ordinal, base: entry.base, assignment: entry.assignment, authored: pkg.authored });
    }
  }
  if (!items.length) return;
  items.sort((a, b) => a.ordinal - b.ordinal);
  return {
    before: items[0].base,
    edits: items.map(item => ({ assignment: item.assignment, revision: item.authored })),
  };
}

export function contributions(db: DatabaseSync, attempt: number) {
  const repair = readRepair(db, attempt);
  const rows: { assignment: number; base: Revision; key: number; edited: Revision }[] = [];
  for (const assignId of repair.inputs) {
    const assignRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(assignId);
    const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
    if (!pkg || pkg.outcome !== 'edited' || !pkg.authored) continue;
    for (const fid of pkg.findings) {
      if (pkg.recurrences.includes(fid)) continue;
      rows.push({ assignment: assignId, base: pkg.base, key: fid, edited: pkg.authored });
    }
  }
  return rows.sort((a, b) => a.assignment - b.assignment || a.key - b.key);
}

export function reopenAssertions(db: DatabaseSync, attempt: number, failures: Gate[]) {
  const key = (t: { path: string; name: string }) => `${t.path}\0${t.name}`;
  const failedTests = new Set(failures.flatMap(({ attribution }) =>
    attribution?.kind === 'attributed' ? attribution.tests.map(key) : []));
  if (!failedTests.size) return false;
  const repair = readRepair(db, attempt);
  let reopened = false;
  for (const assignId of repair.inputs) {
    const assignRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(assignId);
    const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
    if (!pkg) continue;
    let changed = false;
    for (const fid of pkg.findings) {
      if (pkg.recurrences.includes(fid)) continue;
      const fRow = db.prepare('SELECT test FROM findings WHERE id=? AND test IS NOT NULL').get(fid);
      if (!fRow?.test) continue;
      const normalized = key(testIdentity.parse(parsed(fRow.test)));
      if (failedTests.has(normalized)) {
        pkg.recurrences.push(fid);
        changed = true;
        reopened = true;
      }
    }
    if (changed) db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), assignId);
  }
  return reopened;
}

export function startProbe(db: DatabaseSync, attempt: number, kind: string, subject: Revision, profile: string) {
  const repair = readRepair(db, attempt);
  const id = repair.probes.reduce((max, p) => Math.max(max, p.id), 0) + 1;
  repair.probes.push({ id, kind, subject, profile, started: Date.now() });
  writeRepair(db, attempt, repair);
  return attempt * 100_000 + id;
}

export function endProbe(db: DatabaseSync, id: number, gates: Gate[]) {
  const attempt = Math.floor(id / 100_000);
  const localId = id % 100_000;
  const repair = readRepair(db, attempt);
  const probe = repair.probes.find(p => p.id === localId);
  if (!probe) return;
  probe.ended = Date.now();
  probe.gates = gates.map(g => ({
    name: g.name, passed: g.passed, diagnostics: g.diagnostics, durationMs: g.durationMs,
    ...(g.findings ? { findings: g.findings } : {}),
    ...(g.waiver !== undefined ? { waiver: g.waiver } : {}),
    ...(g.exitCode !== undefined ? { exitCode: g.exitCode } : {}),
  }));
  writeRepair(db, attempt, repair);
}

export function rebuild(db: DatabaseSync, attempt: number, subject: Revision, excluded: number[]) {
  const repair = readRepair(db, attempt);
  repair.rebuild = { subject, exclusions: [...excluded] };
  writeRepair(db, attempt, repair);
}

export interface Cause { assignment: number; key: number; path: string; before: string | null; after: string | null }
export function retain(db: DatabaseSync, job: Job, causes: Cause[], checks: Gate[]) {
  if (!active(db, job)) throw new Error('Cannot retain a closed repair');
  const repair = readRepair(db, job.attempt);
  repair.retention = {
    retained: Date.now(),
    checks: checks.map(g => ({
      name: g.name, passed: g.passed, diagnostics: g.diagnostics, durationMs: g.durationMs,
      ...(g.findings ? { findings: g.findings } : {}),
      ...(g.waiver !== undefined ? { waiver: g.waiver } : {}),
      ...(g.exitCode !== undefined ? { exitCode: g.exitCode } : {}),
      ...('binding' in g && g.binding !== undefined ? { binding: z.string().parse(g.binding) } : {}),
    })),
    causes: [...causes],
  };
  writeRepair(db, job.attempt, repair);
}

export function reuse(db: DatabaseSync, job: Job, kinds: readonly string[]) {
  const current = db.prepare('SELECT prior_attempt,candidate_oid,candidate_tree,wired_oid,wired_tree,repair_json FROM attempts WHERE id=?')
    .get(job.attempt);
  if (!current?.prior_attempt) return;
  const priorId = Number(current.prior_attempt);
  const priorRow = db.prepare(`SELECT work,candidate_oid,wired_oid,outcome,repair_json FROM attempts
    WHERE id=? AND work=? AND outcome IN ('interrupted','error')`).get(priorId, job.work);
  if (!priorRow) return;
  const priorRepair = parseJson(priorRow.repair_json, attemptRepairJson);
  if (!priorRepair.retention || priorRow.candidate_oid !== current.candidate_oid || priorRow.wired_oid !== current.wired_oid) return;
  const workProfile = String(db.prepare('SELECT profile FROM work_items WHERE id=?').get(job.work)?.profile ?? '');
  const candidateVerIds = new Set<number>(priorRepair.proofInputs);
  for (const v of db.prepare('SELECT id FROM verifications WHERE attempt=?').all(priorId)) candidateVerIds.add(Number(v.id));
  const reusable: { id: number; kind: string }[] = [];
  for (const vid of candidateVerIds) {
    const v = db.prepare('SELECT id,kind,subject,actual,profile,ended,audit,gates_json FROM verifications WHERE id=?').get(vid);
    if (!v || v.kind === 'cold' || v.kind === 'audit' || v.audit !== null || v.ended === null) continue;
    if (v.profile !== workProfile || v.subject !== current.candidate_tree || v.actual !== current.wired_tree) continue;
    const gates = parseJson(v.gates_json, z.array(recordedGateJson));
    if (!gates.length || gates.some(g => !g.passed)) continue;
    reusable.push({ id: Number(v.id), kind: String(v.kind) });
  }
  if (!kinds.every(kind => reusable.some(p => p.kind === kind))) return;
  const repair = parseJson(current.repair_json, attemptRepairJson);
  repair.proofInputs = [...new Set([...repair.proofInputs, ...reusable.map(p => p.id)])];
  writeRepair(db, job.attempt, repair);
  return priorRepair.retention.checks;
}

export function recordCoverage(db: DatabaseSync, verification: number, files: Map<string, string | null>) {
  const row = db.prepare('SELECT audit_json FROM verifications WHERE id=?').get(verification);
  const meta = row?.audit_json ? parseJson(row.audit_json, auditMetaJson) : {};
  meta.files = [...files.entries()];
  db.prepare('UPDATE verifications SET audit_json=? WHERE id=?').run(JSON.stringify(meta), verification);
}

export function limitReason(db: DatabaseSync, name: string, generation: number, session: string | undefined,
  limit: number, maxAudits: number | undefined, initial?: readonly Issue[]) {
  const attempts = db.prepare(`SELECT t.id,w.seed_json,w.seed_attempt FROM attempts t JOIN work_items w ON w.id=t.work
    WHERE w.name=? AND w.generation=? AND t.outcome IN ('failed','no-edit') AND (? IS NULL OR t.session=?)
    ORDER BY t.id`).all(name, generation, session ?? null, session ?? null);
  if (attempts.length >= limit) return 'round limit';
  const rows = attempts.map(row => {
    const attemptId = Number(row.id);
    const audited = !!db.prepare("SELECT 1 FROM verifications WHERE attempt=? AND kind='audit' LIMIT 1").get(attemptId);
    const seededCodes = new Set<string>();
    if (row.seed_attempt === attemptId && row.seed_json) {
      for (const item of z.array(z.object({ id: z.string() })).parse(JSON.parse(String(row.seed_json)))) seededCodes.add(item.id);
    }
    const fRows = db.prepare('SELECT code,severity FROM findings WHERE attempt=?').all(attemptId);
    let blockers = 0;
    let critical = 0;
    for (const f of fRows) {
      if (seededCodes.has(String(f.code))) continue;
      const sev = f.severity ? String(f.severity) : 'major';
      if (sev === 'critical' || sev === 'major') blockers++;
      if (sev === 'critical') critical++;
    }
    return { audited, blockers, critical };
  });
  if (maxAudits && rows.filter(r => r.audited).length >= maxAudits) return 'audit limit';
  if (!initial) return;
  let best = initial.filter(f => f.severity !== 'minor' && f.severity !== 'info').length || Infinity;
  let critical = initial.filter(f => f.severity === 'critical').length;
  let stalled = 0;
  for (const row of rows) {
    const n = row.blockers;
    const severe = row.critical;
    if (!n && best === Infinity) continue;
    if (n && (n < best || (n === best && severe < critical))) {
      best = n;
      critical = severe;
      stalled = 0;
    } else if (++stalled >= 3) return 'no improvement in blockers';
  }
}

export function exhausted(db: DatabaseSync, session: string, name: string, generation: number, reason: string) {
  const confirmed = confirmedFindings(db);
  const remaining = db.prepare(`SELECT f.id,f.code FROM findings f JOIN work_items w ON w.id=f.work
    WHERE w.name=? AND w.generation=? ORDER BY f.id`).all(name, generation)
    .filter(r => !confirmed.has(Number(r.id)))
    .map(r => ({ id: Number(r.id), code: String(r.code) }));
  const payload = limitPayload.parse({ name, reason, remaining });
  db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
    VALUES('limit',?,?,?,'exhausted',?,?)`).run(session, generation, name, JSON.stringify(payload), Date.now());
}
