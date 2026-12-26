import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const countRow = z.object({ n: z.number() });
const nameRow = z.object({ name: z.string() });
const genRow = z.object({ generation: z.number() });
const callRow = z.object({ role: z.string(), n: z.number(), failed: z.number() });

export function probePairedBaseline(db: DatabaseSync, ref: string, commit: string, tree: string) {
  const deliverySql = readFileSync(join(import.meta.dirname, '../sql/paired-baseline-delivery.sql'), 'utf8');
  const delivered = !!db.prepare(deliverySql).get(ref, commit, tree);
  const coldPassed = !!db.prepare(
    "SELECT 1 FROM verification_runs WHERE status='passed' AND cold=1 AND tree_oid=? AND verification_tree_oid=tree_oid",
  ).get(tree);
  const debt = z.object({ n: z.number(), unresolved: z.number().nullable() }).parse(
    db.prepare("SELECT count(*) n,sum(status<>'discharged') unresolved FROM obligations").get(),
  );
  const tasks = z.array(nameRow).parse(db.prepare("SELECT task_id name FROM tasks WHERE status='integrated'").all()).map(r => r.name);
  const units = z.array(nameRow).parse(
    db.prepare("SELECT unit_id name FROM units WHERE status='certified' AND certificate_id IS NOT NULL").all(),
  ).map(r => r.name);
  const calls = z.array(callRow).parse(db.prepare(
    "SELECT role,count(*) n,sum(status IS NOT 'ok' OR duration_ms IS NULL OR dispatch_json->>'backend' IS NOT 'replay') failed FROM invocations GROUP BY role",
  ).all());
  return { delivered, coldPassed, debt, tasks, units, calls };
}

export function probePairedCandidate(db: DatabaseSync, ref: string, commit: string, tree: string) {
  const gen = genRow.parse(db.prepare('SELECT generation FROM runs LIMIT 1').get()).generation;
  const cp = z.object({ oid: z.string(), step_id: z.number() }).safeParse(
    db.prepare("SELECT oid,step_id FROM checkpoints WHERE generation=? AND name='final'").get(gen),
  );
  const obj = cp.success ? z.object({ tree: z.string() }).safeParse(
    db.prepare('SELECT tree FROM git_objects WHERE oid=?').get(cp.data.oid),
  ) : null;
  const completedSession = !!db.prepare("SELECT 1 FROM sessions WHERE outcome='completed'").get();
  const exported = cp.success && !!db.prepare(
    "SELECT 1 FROM exports WHERE generation=? AND kind='export' AND error IS NULL AND ended_at IS NOT NULL AND ref=? AND oid=?",
  ).get(gen, ref, cp.data.oid);
  const stepEnded = cp.success && !!db.prepare('SELECT 1 FROM steps WHERE id=? AND ended_at IS NOT NULL').get(cp.data.step_id);
  const gateRows = cp.success ? z.array(z.object({ scope: z.string(), gate_name: z.string(), severity: z.string(), passed: z.number() })).parse(
    db.prepare('SELECT scope,gate_name,severity,passed FROM gate_runs WHERE step_id=?').all(cp.data.step_id),
  ) : [];
  const openFindings = countRow.parse(
    db.prepare("SELECT count(*) n FROM findings WHERE generation=? AND status='open'").get(gen),
  ).n;
  const tasks = z.array(nameRow).parse(
    db.prepare("SELECT task_id name FROM task_states WHERE generation=? AND status='done'").all(gen),
  ).map(row => row.name);
  const units = z.array(nameRow).parse(
    db.prepare("SELECT unit_id name FROM unit_states WHERE generation=? AND phase='done'").all(gen),
  ).map(row => row.name);
  const calls = z.array(callRow).parse(db.prepare(
    "SELECT role,count(*) n,sum(error IS NOT NULL OR ended_at IS NULL OR metadata_json->>'backend' IS NOT 'replay') failed FROM invocations GROUP BY role",
  ).all());
  const matchesFinal = cp.success && obj?.success && cp.data.oid === commit && obj.data.tree === tree;
  const coldGates = gateRows.filter(g => g.scope === 'cold');
  return {
    delivered: Boolean(matchesFinal && completedSession && exported),
    coldPassed: Boolean(matchesFinal && stepEnded && coldGates.some(g => g.gate_name === 'cold-test' && g.passed === 1)
      && !gateRows.some(g => g.severity === 'hard' && g.passed !== 1)),
    openFindings,
    oracleVerified: Boolean(matchesFinal && coldGates.some(g => g.gate_name === 'oracle-verify' && g.passed === 1)),
    tasks,
    units,
    calls,
  };
}
