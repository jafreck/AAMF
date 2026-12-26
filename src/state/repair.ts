import { z } from 'zod';
import { issue, result, type Assignment, type RepairFinding, type Revision } from '../contracts.ts';
import type { Policy } from '../migration/policy.ts';
import { object } from './identity.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { assertOpen, insertCandidate, rejectAttempt, type Attempt } from './work.ts';
import * as sql from './sql.generated.ts';

const storedEvidence = z.looseObject({
  origin: issue.pick({ rawId: true, sourceRef: true, filePath: true, line: true, repairGroup: true }).optional(),
});
const deterministicGateEvidence = z.looseObject({
  gates: z.array(z.string().min(1)).min(1),
  tests: z.never().optional(),
});

function isNonBehavioralGate(name: string): boolean {
  return !name.endsWith('-test') && !name.startsWith('oracle-');
}

export interface GateCheckSet {
  readonly id: number;
  readonly gates: ReadonlySet<string>;
}

export function resolveGateConfirmations(
  policy: Policy,
  rows: readonly { key: number; gateNames?: readonly string[] }[],
  checks: readonly GateCheckSet[],
): { key: number; verification: number }[] | undefined {
  if (!rows.length || !checks.length) return undefined;
  const resolved: { key: number; verification: number }[] = [];
  for (const row of rows) {
    const names = row.gateNames;
    if (!names?.length) return undefined;
    if (policy !== 'task' && !names.every(isNonBehavioralGate)) return undefined;
    const match = checks.find(check => names.every(name => check.gates.has(name)));
    if (!match) return undefined;
    resolved.push({ key: row.key, verification: match.id });
  }
  return resolved;
}

export function unresolved(db: Statements, work: string) {
  const rows = db.prepare(`SELECT f.*,r.alias FROM findings f JOIN repairs r ON r.finding=f.id
    WHERE r.work=? AND NOT EXISTS(SELECT 1 FROM confirmations c JOIN applicable USING(acceptance)
      WHERE c.finding=f.id) ORDER BY f.id`).all(work);
  return rows.map(row => {
    const parsed = row.evidence ? JSON.parse(z.string().parse(row.evidence)) : {};
    const { origin, ...observation } = storedEvidence.parse(parsed);
    const gateMatch = deterministicGateEvidence.safeParse(observation);
    return {
      key: z.number().parse(row.id),
      evidence: Object.keys(observation).length ? JSON.stringify(observation) : undefined,
      gateNames: gateMatch.success ? gateMatch.data.gates : undefined,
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
  const row = writer.db.prepare(sql.RETRY_FEEDBACK).get(job.attempt, role, job.work, writer.generation, JSON.stringify(ids));
  const previousSummary = writer.db.prepare(sql.PREVIOUS_ATTEMPT_SUMMARY).get(job.work, job.attempt, role) as { result?: string } | undefined;
  const fallbackSummary = previousSummary?.result ? result.parse(JSON.parse(z.string().parse(previousSummary.result))).summary : undefined;
  if (!row?.feedback) {
    if (!fallbackSummary) return;
    return { base: target, edited: undefined, previous: { summary: fallbackSummary } };
  }
  const response = row.result ? result.parse(JSON.parse(z.string().parse(row.result))) : undefined;
  const base = row.base ? { commit: z.string().parse(row.base), tree: z.string().parse(row.target) } : target;
  const edited = row.edited && base.tree === row.target && base.tree !== row.tree
    ? { commit: z.string().parse(row.edited), tree: z.string().parse(row.tree) } : undefined;
  const summary = response?.summary ?? fallbackSummary;
  const error = z.string().parse(row.feedback);
  return { base, edited, previous: {
    error,
    ...(summary && !error.includes(summary) ? { summary } : {}),
    findings: !row.forwarded && response?.findings.length ? response.findings : undefined,
    proposal: response?.plan,
  } };
}

export function packageStart(writer: Writer, job: Attempt, assignment: number, base: Revision, issues: Assignment['findings']) {
  write(writer, db => {
    assertOpen(writer, job);
    if (!db.prepare("SELECT 1 FROM assignments WHERE id=? AND attempt=? AND role='resolver' AND target=?")
      .get(assignment, job.attempt, base.tree)) throw new Error('Invalid repair assignment');
    object(db, base);
    db.prepare('INSERT INTO repair_packages(assignment,base) VALUES(?,?)').run(assignment, base.commit);
    for (const issue of issues) {
      const linked = db.prepare('INSERT INTO package_findings SELECT ?,finding FROM repairs WHERE work=? AND alias=?')
        .run(assignment, job.work, issue.id);
      if (!linked.changes) throw new Error('Repair without a recorded finding');
    }
  });
}

export function packageEnd(writer: Writer, assignment: number, authored: Revision, acceptUnchanged = false) {
  write(writer, db => {
    object(db, authored);
    const change = db.prepare(sql.END_REPAIR_PACKAGE)
      .run(authored.commit, acceptUnchanged ? 1 : 0, authored.tree, assignment, writer.session, writer.generation);
    if (!change.changes) throw new Error('Invalid repair assignment');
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
