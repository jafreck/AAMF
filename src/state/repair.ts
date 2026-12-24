import { z } from 'zod';
import { issue, result, type Assignment, type RepairFinding, type Revision } from '../contracts.ts';
import { attemptRepairJson, convergenceStateJson, lineageJson, packageJson, parseJson } from './json-types.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { assertOpen, insertCandidate, rejectAttempt, type Attempt } from './work.ts';
import * as sql from './sql.generated.ts';

const storedEvidence = z.looseObject({
  origin: issue.pick({ rawId: true, sourceRef: true, filePath: true, line: true }).optional(),
});

export function confirmedFindings(db: Statements): Set<number> {
  const confirmed = new Set<number>();
  for (const row of db.prepare('SELECT lineage_json FROM decisions WHERE active=1').all()) {
    for (const item of parseJson(row.lineage_json, lineageJson).confirmations) confirmed.add(item.finding);
  }
  return confirmed;
}

export function unresolved(db: Statements, work: string) {
  const confirmed = confirmedFindings(db);
  const rows = db.prepare('SELECT * FROM findings WHERE work=? ORDER BY id').all(work);
  return rows.filter(row => !confirmed.has(Number(row.id))).map(row => {
    const { origin, ...observation } = storedEvidence.parse(row.evidence ? JSON.parse(z.string().parse(row.evidence)) : {});
    return {
      key: z.number().parse(row.id),
      evidence: Object.keys(observation).length ? JSON.stringify(observation) : undefined,
      finding: issue.parse({
        ...origin, id: row.alias, rawId: origin?.rawId ?? row.code, message: row.message,
        severity: row.severity ?? undefined, category: row.category ?? undefined,
        test: row.test ? JSON.parse(z.string().parse(row.test)) : undefined,
        paths: JSON.parse(z.string().parse(row.paths)), obligations: JSON.parse(z.string().parse(row.obligations)),
      }),
    };
  });
}

export function retryFeedback(writer: Writer, job: Attempt, role: Assignment['role'], ids: string[], target: Revision) {
  const { db } = writer;
  const idSet = new Set(ids);
  const roundAssignments = new Set<number>();
  for (const r of db.prepare('SELECT state_json FROM convergence_rounds WHERE generation=?').all(writer.generation)) {
    for (const p of parseJson(r.state_json, convergenceStateJson).packages) roundAssignments.add(p.assignment);
  }
  const rows = db.prepare(sql.RETRY_FEEDBACK).all(job.attempt, role);
  const findingAliases = new Map<number, string>();
  for (const f of db.prepare('SELECT id,alias FROM findings').all()) findingAliases.set(Number(f.id), String(f.alias));
  let matched: {
    feedback: string;
    result: string | null;
    forwarded: boolean;
    target: string;
    base?: Revision;
    edited?: Revision;
  } | undefined;
  for (const row of rows) {
    const assignId = Number(row.id);
    const matchesScope = row.work === job.work || roundAssignments.has(assignId);
    if (!matchesScope) continue;
    const repair = parseJson(row.repair_json, attemptRepairJson);
    const rejection = repair.rejections.find(r => r.assignment === assignId);
    const isFailedOutcome = row.outcome !== 'error' && row.outcome !== 'interrupted';
    if (!rejection && !isFailedOutcome) continue;
    const pkg = row.package_json ? parseJson(row.package_json, packageJson) : undefined;
    if (pkg && pkg.findings.length && !pkg.findings.some(fid => {
      const alias = findingAliases.get(fid);
      return alias !== undefined && idSet.has(alias);
    })) continue;
    const feedback = rejection ? row.feedback : null;
    if (!feedback) continue;
    const base = pkg?.base;
    const authored = !row.candidate_oid
      ? (pkg?.authored ?? (row.authored_oid && row.authored_tree ? { commit: String(row.authored_oid), tree: String(row.authored_tree) } : undefined))
      : undefined;
    matched = {
      feedback: String(feedback),
      result: row.result ? String(row.result) : null,
      forwarded: rejection?.forwarded ?? false,
      target: String(row.target),
      base,
      edited: authored,
    };
    break;
  }
  const previousSummaryRow = db.prepare(`SELECT a.result FROM assignments a JOIN attempts t ON t.id=a.attempt
    WHERE t.work=? AND t.id<? AND a.role=? AND a.result IS NOT NULL ORDER BY a.id DESC LIMIT 1`).get(job.work, job.attempt, role);
  const fallbackSummary = previousSummaryRow?.result ? result.parse(JSON.parse(z.string().parse(previousSummaryRow.result))).summary : undefined;
  if (!matched) {
    if (!fallbackSummary) return;
    return { base: target, edited: undefined, previous: { summary: fallbackSummary } };
  }
  const response = matched.result ? result.parse(JSON.parse(matched.result)) : undefined;
  const base = matched.base ?? target;
  const edited = matched.edited && base.tree === matched.target && base.tree !== matched.edited.tree ? matched.edited : undefined;
  const summary = response?.summary ?? fallbackSummary;
  const error = matched.feedback;
  return { base, edited, previous: {
    error,
    ...(summary && !error.includes(summary) ? { summary } : {}),
    findings: !matched.forwarded && response?.findings.length ? response.findings : undefined,
    proposal: response?.plan,
  } };
}

export function packageStart(writer: Writer, job: Attempt, assignment: number, base: Revision, issues: Assignment['findings']) {
  write(writer, db => {
    assertOpen(writer, job);
    if (!db.prepare("SELECT 1 FROM assignments WHERE id=? AND attempt=? AND role='resolver' AND target=?")
      .get(assignment, job.attempt, base.tree)) throw new Error('Invalid repair assignment');
    const findingIds: number[] = [];
    for (const item of issues) {
      const row = db.prepare('SELECT id FROM findings WHERE work=? AND alias=?').get(job.work, item.id);
      if (!row) throw new Error('Repair without a recorded finding');
      findingIds.push(Number(row.id));
    }
    const pkg = packageJson.parse({ base, findings: findingIds, scopes: [], recurrences: [] });
    db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), assignment);
  });
}

export function packageEnd(writer: Writer, assignment: number, authored: Revision) {
  write(writer, db => {
    const row = db.prepare(`SELECT a.package_json FROM assignments a JOIN attempts t ON t.id=a.attempt
      JOIN work_items w ON w.id=t.work WHERE a.id=? AND t.session=? AND w.generation=? AND a.package_json IS NOT NULL`)
      .get(assignment, writer.session, writer.generation);
    if (!row) throw new Error('Invalid repair assignment');
    const pkg = parseJson(row.package_json, packageJson);
    if (pkg.outcome) throw new Error('Invalid repair assignment');
    pkg.authored = authored;
    pkg.outcome = authored.tree === pkg.base.tree ? 'no-edit' : 'edited';
    db.prepare('UPDATE assignments SET package_json=? WHERE id=?').run(JSON.stringify(pkg), assignment);
  });
}

export function retainReproducer(writer: Writer, job: Attempt, edit: { revision: Revision; protectedPaths: string[] },
  findings: readonly RepairFinding[]) {
  write(writer, db => {
    assertOpen(writer, job);
    insertCandidate(db, job, edit.revision, edit.revision, edit.protectedPaths);
    rejectAttempt(db, job, 'Independently reproduced end-to-end failure', findings);
  });
}
