import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { issue, result, testIdentity, type Gate, type Issue, type RepairFinding, type Revision } from '../contracts.ts';
import * as sql from '../state/sql.generated.ts';
import type { Statements } from '../state/transaction.ts';

type Job = { attempt: number; work: string };
const rev = z.object({ commit: z.string(), tree: z.string() });
const strings = z.array(z.string());
const parsed = (value: unknown) => JSON.parse(z.string().parse(value)) as unknown;

export function seed(db: Statements, job: Job, issues: readonly RepairFinding[], aliases?: readonly string[]) {
  const definition = JSON.stringify(issues.map(({ evidence, ...finding }) => ({ ...issue.parse(finding), evidence })));
  const prior = db.prepare('SELECT definition FROM repair_seeds WHERE work=?').get(job.work);
  if (prior) {
    if (prior.definition !== definition) throw new Error('Changed repair manifest');
    return;
  }
  db.prepare('INSERT INTO repair_seeds VALUES(?,?,?)').run(job.work, job.attempt, definition);
  recordFindings(db, job, issues, aliases);
}

export function recordFindings(db: Statements, job: Job, issues: readonly RepairFinding[], aliases?: readonly string[]) {
  for (const [index, finding] of issues.entries()) {
    const { rawId, sourceRef, filePath, line, evidence } = finding;
    const origin = rawId || sourceRef || filePath || line ? { rawId, sourceRef, filePath, line } : undefined;
    const inserted = db.prepare(`INSERT INTO findings(attempt,code,message,paths,obligations,severity,category,evidence,test)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(job.attempt, finding.id, finding.message, JSON.stringify(finding.paths),
      JSON.stringify(finding.obligations), finding.severity ?? null, finding.category ?? null,
      origin || evidence ? JSON.stringify({ origin, ...evidence }) : null, JSON.stringify(finding.test) ?? null);
    db.prepare(`INSERT INTO repairs SELECT ?,?,coalesce(?,'finding-'||(count(*)+1)) FROM repairs WHERE work=?`)
      .run(job.work, inserted.lastInsertRowid, aliases?.[index] ?? null, job.work);
  }
}

export function active(db: DatabaseSync, job: Job) {
  return !!db.prepare('SELECT 1 FROM attempts WHERE id=? AND work=? AND outcome IS NULL').get(job.attempt, job.work);
}

export function protectedPaths(db: DatabaseSync, work: string) {
  return db.prepare('SELECT path FROM protected_paths WHERE work=?').all(work).map(row => z.string().parse(row.path));
}

export function protectedTests(db: DatabaseSync, job: Job) {
  const tests = db.prepare(`SELECT DISTINCT f.test FROM repairs r JOIN findings f ON f.id=r.finding
    JOIN protected_paths p ON p.work=r.work AND p.path=f.test->>'path'
    WHERE r.work=? OR r.work IN (SELECT work FROM current)
    ORDER BY f.test`).all(job.work);
  return tests.map(row => testIdentity.parse(parsed(row.test)));
}

export function priorCandidate(db: DatabaseSync, work: string) {
  const row = db.prepare(`SELECT a.id,o.oid AS "commit",o.tree,a.outcome,b.subject rebuilt FROM attempts a
    JOIN candidates c ON c.attempt=a.id LEFT JOIN repair_rebuilds b ON b.attempt=a.id
    JOIN objects o ON o.oid=coalesce(b.subject,c.oid)
    WHERE a.work=? AND a.outcome IN ('interrupted','error','failed') ORDER BY a.id DESC LIMIT 1`).get(work);
  if (!row) return;
  return { attempt: z.number().parse(row.id), revision: rev.parse(row), resume: row.outcome !== 'failed' && !row.rebuilt };
}

export function grant(db: DatabaseSync, assignment: number, id: string, paths: string[], reason: string, approved: boolean) {
  const link = db.prepare(`SELECT r.finding id FROM package_findings p JOIN repairs r USING(finding)
    WHERE p.assignment=? AND r.alias=?`).get(assignment, id);
  if (!link) throw new Error(`Unassigned scope request: ${id}`);
  db.prepare('INSERT INTO repair_scopes VALUES(?,?,?,?,?)')
    .run(assignment, z.number().parse(link.id), JSON.stringify(paths), reason, Number(approved));
}

export function expanded(db: DatabaseSync, key: number, finding: Issue): Issue {
  const paths = db.prepare('SELECT paths FROM repair_scopes WHERE finding=? AND approved=1').all(key)
    .flatMap(row => strings.parse(parsed(row.paths)));
  return { ...finding, paths: [...new Set([...finding.paths, ...paths])] };
}

export interface Package { paths: string[]; findings: Issue[] }
export interface Contribution { assignment: number; revision: Revision }
export function manifest(db: DatabaseSync, job: Job, base: Revision, groups: Package[]) {
  groups.forEach((group, ordinal) => db.prepare('INSERT INTO repair_manifest(attempt,ordinal,base,definition) VALUES(?,?,?,?)')
    .run(job.attempt, ordinal, base.commit, JSON.stringify(group)));
}

export function recovered(db: DatabaseSync, job: Job, ordinal: number): Contribution | undefined {
  const row = db.prepare(`SELECT p.assignment,o.oid AS "commit",o.tree FROM repair_manifest m
    JOIN repair_manifest old ON old.base=m.base AND old.definition=m.definition AND old.attempt<m.attempt
    JOIN attempts a ON a.id=old.attempt AND a.work=?
    JOIN assignments s ON s.attempt=a.id AND s.role='resolver' AND json_extract(s.input,'$.scope')=json_extract(m.definition,'$.paths')
      AND json_extract(s.input,'$.findings')=json_extract(m.definition,'$.findings')
    JOIN repair_packages p ON p.assignment=s.id AND p.base=m.base AND p.outcome='edited'
    JOIN objects o ON o.oid=p.authored
    WHERE m.attempt=? AND m.ordinal=? AND a.outcome IN ('interrupted','error','failed','no-edit')
      AND NOT EXISTS(SELECT 1 FROM repair_exclusions e WHERE e.assignment=p.assignment)
    ORDER BY old.attempt DESC LIMIT 1`).get(job.work, job.attempt, ordinal);
  if (row) return { assignment: z.number().parse(row.assignment), revision: rev.parse(row) };
}

export function attach(db: DatabaseSync, job: Job, prior?: number, edits: Contribution[] = []) {
  if (prior) db.prepare(`INSERT INTO repair_inputs SELECT ?,i.assignment FROM repair_inputs i JOIN attempts a ON a.id=i.attempt
    WHERE i.attempt=? AND a.work=? AND NOT EXISTS(SELECT 1 FROM repair_exclusions e
      WHERE e.attempt=i.attempt AND e.assignment=i.assignment)`).run(job.attempt, prior, job.work);
  edits.forEach(({ assignment }, ordinal) => {
    db.prepare('UPDATE repair_manifest SET assignment=? WHERE attempt=? AND ordinal=?').run(assignment, job.attempt, ordinal);
    db.prepare('INSERT INTO repair_inputs VALUES(?,?)').run(job.attempt, assignment);
  });
}

export function resumeBatch(db: DatabaseSync, prior: number) {
  const rows = db.prepare(`WITH RECURSIVE history(id) AS (
    SELECT ? UNION ALL SELECT c.prior FROM history h JOIN candidates c ON c.attempt=h.id WHERE c.prior IS NOT NULL
  ) SELECT m.assignment,b.oid AS "commit",b.tree,o.oid authored,o.tree edited FROM history h
    JOIN repair_manifest m ON m.attempt=h.id JOIN repair_packages p ON p.assignment=m.assignment
    JOIN objects b ON b.oid=m.base JOIN objects o ON o.oid=p.authored ORDER BY m.ordinal`).all(prior);
  if (!rows.length) return;
  return {
    before: rev.parse(rows[0]),
    edits: rows.map(row => ({
      assignment: z.number().parse(row.assignment), revision: rev.parse({ commit: row.authored, tree: row.edited }),
    })),
  };
}

export function contributions(db: DatabaseSync, attempt: number) {
  return db.prepare(sql.REPAIR_CONTRIBUTIONS).all(attempt).map(row => ({
    assignment: z.number().parse(row.assignment), base: rev.parse(row), key: z.number().parse(row.finding),
    edited: rev.parse({ commit: row.authored, tree: row.edited }),
  }));
}

export function reopenAssertions(db: DatabaseSync, attempt: number, failures: Gate[]) {
  const tests = failures.flatMap(({ attribution }) => attribution?.kind === 'attributed' ? attribution.tests : []);
  return db.prepare(sql.REOPEN_ASSERTIONS).run(JSON.stringify(tests), attempt).changes > 0;
}

export function startProbe(db: DatabaseSync, attempt: number, kind: string, subject: Revision, profile: string) {
  return Number(db.prepare(`INSERT INTO repair_probes(attempt,kind,subject,profile,started) VALUES(?,?,?,?,?)`)
    .run(attempt, kind, subject.commit, profile, Date.now()).lastInsertRowid);
}

export function endProbe(db: DatabaseSync, id: number, gates: Gate[]) {
  db.prepare('UPDATE repair_probes SET ended=?,gates=? WHERE id=?').run(Date.now(), JSON.stringify(gates), id);
}

export function rebuild(db: DatabaseSync, attempt: number, subject: Revision, excluded: number[]) {
  db.prepare('INSERT INTO repair_rebuilds VALUES(?,?)').run(attempt, subject.commit);
  for (const id of excluded) db.prepare('INSERT INTO repair_exclusions VALUES(?,?)').run(attempt, id);
}

export interface Cause { assignment: number; key: number; path: string; before: string | null; after: string | null }
export function retain(db: DatabaseSync, job: Job, causes: Cause[], checks: Gate[]) {
  if (!active(db, job)) throw new Error('Cannot retain a closed repair');
  db.prepare('INSERT INTO repair_retentions VALUES(?,?,?)').run(job.attempt, Date.now(), JSON.stringify(checks));
  for (const c of causes) db.prepare('INSERT INTO repair_causes VALUES(?,?,?,?,?,?)')
    .run(job.attempt, c.key, c.assignment, c.path, c.before, c.after);
}

const checks = z.array(z.looseObject({
  name: z.string(), diagnostics: z.string(), durationMs: z.number(), passed: z.literal(true),
})).min(1);

export function reuse(db: DatabaseSync, job: Job, kinds: readonly string[]) {
  const prior = db.prepare(`SELECT r.checks,c.prior FROM candidates c JOIN repair_retentions r ON r.attempt=c.prior
    JOIN attempts a ON a.id=c.prior WHERE c.attempt=? AND a.work=? AND a.outcome IN ('interrupted','error')`)
    .get(job.attempt, job.work);
  if (!prior) return;
  db.prepare(`INSERT INTO repair_proof_inputs SELECT ?,v.id FROM applicable_verifications v
    WHERE v.consumer=? AND v.kind NOT IN ('cold','audit') AND v.ended IS NOT NULL AND v.audit IS NULL
      AND EXISTS(SELECT 1 FROM gates WHERE verification=v.id)
      AND NOT EXISTS(SELECT 1 FROM gates WHERE verification=v.id AND passed<>1)`).run(job.attempt, prior.prior);
  const proofs = db.prepare('SELECT kind FROM applicable_verifications WHERE consumer=?').all(job.attempt);
  if (!kinds.every(kind => proofs.some(p => p.kind === kind))) {
    db.prepare('DELETE FROM repair_proof_inputs WHERE attempt=?').run(job.attempt);
    return;
  }
  return checks.parse(parsed(prior.checks));
}

export function recordCoverage(db: DatabaseSync, verification: number, files: Map<string, string | null>) {
  for (const [path, entry] of files) db.prepare('INSERT INTO audit_files VALUES(?,?,?)').run(verification, path, entry);
}

export function assertRepairs(db: DatabaseSync, attempt: number, verification: number) {
  const row = db.prepare(`SELECT s.result,s.input FROM verifications v JOIN assignments s ON s.id=v.audit
    JOIN candidates c ON c.attempt=v.attempt JOIN objects o ON o.oid=c.oid
    WHERE v.id=? AND v.attempt=? AND v.subject=o.tree AND s.target=o.tree AND s.attempt=v.attempt AND s.role='auditor'
      AND json_extract(s.input,'$.job')='confirmation'`).get(verification, attempt);
  if (!row) throw new Error('Missing independent confirmation');
  const verdict = result.parse(parsed(row.result));
  const assignment = z.object({ scope: strings, findings: z.array(issue) }).parse(parsed(row.input));
  const checked = new Set(verdict.checkedFiles);
  const measured = db.prepare('SELECT path FROM audit_files WHERE verification=?').all(verification);
  if (verdict.status !== 'pass' || verdict.findings.length || checked.size !== verdict.checkedFiles?.length ||
    checked.size !== assignment.scope.length || checked.size !== measured.length ||
    assignment.scope.some(path => !checked.has(path)) || measured.some(row => !checked.has(String(row.path)))) {
    throw new Error('Incomplete confirmation coverage');
  }
  const causes = db.prepare(sql.REPAIR_CAUSES).all(verification, attempt);
  const aliases = new Set(causes.map(c => String(c.alias)));
  if (aliases.size !== verdict.confirmed?.length || aliases.size !== assignment.findings.length) throw new Error('Incorrect confirmation set');
  for (const id of aliases) {
    if (!assignment.findings.some(f => f.id === id) || !verdict.confirmed.includes(id) || !verdict.citations?.some(c => c.id === id &&
      verdict.checkedFiles?.includes(c.path) && causes.some(p => p.alias === id && p.path === c.path))) {
      throw new Error(`Missing causal confirmation for ${id}`);
    }
  }
}

export function limitReason(db: DatabaseSync, name: string, generation: number, session: string | undefined,
  limit: number, maxAudits: number | undefined, initial?: readonly Issue[]) {
  const rows = db.prepare(`SELECT t.id,EXISTS(SELECT 1 FROM verifications v WHERE v.attempt=t.id AND v.kind='audit') audited,
    count(f.id) FILTER(WHERE coalesce(f.severity,'major') IN ('critical','major')) blockers,
    count(f.id) FILTER(WHERE f.severity='critical') critical
    FROM attempts t JOIN work w ON w.id=t.work LEFT JOIN findings f ON f.attempt=t.id AND NOT EXISTS(
      SELECT 1 FROM repair_seeds s,json_each(s.definition) j WHERE s.attempt=t.id AND json_extract(j.value,'$.id')=f.code)
    WHERE w.name=? AND w.generation=? AND t.outcome IN ('failed','no-edit') AND (? IS NULL OR t.session=?)
    GROUP BY t.id ORDER BY t.id`).all(name, generation, session ?? null, session ?? null);
  if (rows.length >= limit) return 'round limit';
  if (maxAudits && rows.filter(r => r.audited).length >= maxAudits) return 'audit limit';
  if (!initial) return;
  let best = initial.filter(f => f.severity !== 'minor' && f.severity !== 'info').length || Infinity;
  let critical = initial.filter(f => f.severity === 'critical').length, stalled = 0;
  for (const row of rows) {
    const n = Number(row.blockers), severe = Number(row.critical);
    if (!n && best === Infinity) continue;
    if (n && (n < best || (n === best && severe < critical))) {
      best = n;
      critical = severe;
      stalled = 0;
    } else if (++stalled >= 3) return 'no improvement in blockers';
  }
}

export function exhausted(db: DatabaseSync, session: string, name: string, generation: number, reason: string) {
  const remaining = db.prepare(`SELECT f.id,f.code FROM findings f JOIN repairs r ON f.id=r.finding
    JOIN work w ON r.work=w.id WHERE w.name=? AND w.generation=? AND NOT EXISTS(
      SELECT 1 FROM confirmations c WHERE c.finding=f.id)`).all(name, generation);
  db.prepare('INSERT INTO repair_limits(session,name,reason,remaining) VALUES(?,?,?,?)')
    .run(session, name, reason, JSON.stringify(remaining));
}
