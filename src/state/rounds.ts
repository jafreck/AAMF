import { z } from 'zod';
import { result, type Gate, type Issue, type Result, type Revision } from '../contracts.ts';
import { grant } from '../migration/repair-state.ts';
import { required, revision, type Decision } from './identity.ts';
import { convergenceStateJson, limitPayload, lineageJson, packageJson, parseJson, recordedGateJson } from './json-types.ts';
import { hash, integer } from './schema.ts';
import { write, type Writer } from './transaction.ts';

type Boundary = 'oracle' | 'verified' | 'final';

export function exhausted(writer: Writer, boundary: Boundary, reason: string): never {
  write(writer, db => {
    const payload = limitPayload.parse({ name: boundary, reason, subject: required(db).id });
    db.prepare("DELETE FROM operator_log WHERE kind='limit' AND session=? AND key=?").run(writer.session, boundary);
    db.prepare(`INSERT INTO operator_log(kind,session,generation,key,status,payload_json,created_at)
      VALUES('limit',?,?,?,'exhausted',?,?)`)
      .run(writer.session, writer.generation, boundary, JSON.stringify(payload), Date.now());
  });
  throw new Error(`${boundary} exhausted: ${reason}`);
}

export function round(writer: Writer, boundary: Boundary, base: Decision, subject: Revision, pass: number, manifest: unknown) {
  const { generation, session } = writer;
  const json = JSON.stringify(manifest);
  return write(writer, db => {
    db.prepare(`INSERT INTO convergence_rounds(generation,session,boundary,base,pass,subject_oid,subject_tree,manifest,fingerprint)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(generation, session, boundary, base.id, pass, subject.commit, subject.tree, json, hash([generation, subject.tree, manifest]));
    return z.number().parse(db.prepare(`SELECT id FROM convergence_rounds WHERE generation=? AND boundary=?
      AND base=? AND pass=? AND subject_oid=? AND manifest=?`).get(generation, boundary, base.id, pass, subject.commit, json)?.id);
  });
}

export function rounds(writer: Writer, boundary: Boundary) {
  return integer(writer.db, 'SELECT count(*) n FROM convergence_rounds WHERE boundary=? AND session=?',
    boundary, writer.session);
}

export function failuresInSession(writer: Writer, name: string) {
  return integer(writer.db, `SELECT count(*) n FROM attempts a JOIN work_items w ON w.id=a.work
    WHERE w.name=? AND a.session=? AND a.outcome IN ('failed','no-edit')`, name, writer.session);
}

export function blocked(writer: Writer, roundId: number, verification: number, signature: string, scoped: boolean) {
  write(writer, db => {
    const row = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(roundId);
    if (!row) throw new Error(`Missing convergence round: ${roundId}`);
    const state = parseJson(row.state_json, convergenceStateJson);
    state.failure = { verification, signature, conclusion: scoped ? null : 'blocked' };
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), roundId);
  });
}

export interface Batch {
  id: number;
  base: Decision;
  gates: Gate[];
  scope: 'workspace' | 'cold';
}

function checks(writer: Writer, verification: number): Gate[] {
  const row = writer.db.prepare('SELECT gates_json FROM verifications WHERE id=?').get(verification);
  return parseJson(row?.gates_json, z.array(recordedGateJson).min(1));
}

export function currentChecks(writer: Writer, batch: Batch, base: Decision) {
  if (base.id === batch.base.id) return batch.gates;
  const row = writer.db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(batch.id);
  const state = row ? parseJson(row.state_json, convergenceStateJson) : undefined;
  const admitted = state?.admissions.find(a => a.attempt === base.attempt && a.admitted);
  if (!admitted) throw new Error('Unexpected integration head during ordered admission');
  return checks(writer, admitted.verification);
}

export function pending(writer: Writer): Batch | undefined {
  const rows = writer.db.prepare('SELECT id,base,state_json FROM convergence_rounds WHERE generation=? ORDER BY id DESC')
    .all(writer.generation);
  for (const row of rows) {
    const state = parseJson(row.state_json, convergenceStateJson);
    if (state.failure && state.failure.conclusion === null) {
      const verRow = writer.db.prepare('SELECT kind FROM verifications WHERE id=?').get(state.failure.verification);
      return {
        id: Number(row.id),
        base: revision(writer.db, Number(row.base)),
        gates: checks(writer, state.failure.verification),
        scope: z.enum(['workspace', 'cold']).parse(verRow?.kind),
      };
    }
  }
}

export function conclude(writer: Writer, batch: Batch) {
  write(writer, db => {
    const row = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(batch.id);
    if (!row) throw new Error(`Missing convergence round: ${batch.id}`);
    const state = parseJson(row.state_json, convergenceStateJson);
    if (!state.failure) throw new Error(`Missing workspace failure: ${batch.id}`);
    let expanded = false;
    for (const pkgEntry of state.packages) {
      const assignRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(pkgEntry.assignment);
      const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
      if (pkg?.scopes.some(s => s.approved)) {
        expanded = true;
        break;
      }
    }
    state.failure.conclusion = required(db).id !== batch.base.id ? 'edited' : expanded ? 'expanded' : 'stalled';
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), batch.id);
  });
}

function permitted(findings: Issue[], path: string) {
  return path !== '.' && findings.some(f => f.paths.some(root => root === path || path.startsWith(`${root}/`)));
}

export function recordGrants(writer: Writer, assignment: number, scope: string[], findings: Issue[],
  requests: NonNullable<Result['scopeRequests']>) {
  write(writer, db => {
    for (const request of requests) {
      const approved = request.paths.every(path => permitted(findings, path)) &&
        request.paths.some(path => !scope.some(root => root === path || path.startsWith(`${root}/`)));
      grant(db, assignment, request.id, request.paths, request.reason, approved);
    }
  });
}

export function expandedRepairs(writer: Writer, batch: Batch, findings: Issue[]) {
  const { db } = writer;
  const findingCodes = new Map<number, string>();
  for (const f of db.prepare('SELECT id,code FROM findings').all()) findingCodes.set(Number(f.id), String(f.code));
  const additions: { code: string; paths: string[] }[] = [];
  for (const r of db.prepare('SELECT state_json FROM convergence_rounds WHERE generation=? AND id<? ORDER BY id')
    .all(writer.generation, batch.id)) {
    const state = parseJson(r.state_json, convergenceStateJson);
    for (const p of [...state.packages].sort((a, b) => a.ordinal - b.ordinal)) {
      const assignRow = db.prepare('SELECT package_json FROM assignments WHERE id=?').get(p.assignment);
      const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
      for (const s of pkg?.scopes ?? []) {
        if (!s.approved) continue;
        const code = findingCodes.get(s.finding);
        if (code) additions.push({ code, paths: s.paths });
      }
    }
  }
  return findings.map(f => {
    const extra = additions.filter(a => a.code === f.id).flatMap(a => a.paths).filter(path => permitted(findings, path));
    return { ...f, paths: [...new Set([...f.paths, ...extra])] };
  });
}

export function outcomes(writer: Writer) {
  const rows = writer.db.prepare('SELECT state_json FROM convergence_rounds WHERE session=? ORDER BY id DESC').all(writer.session);
  const resultList: { signature: string; conclusion: string | null }[] = [];
  for (const row of rows) {
    const state = parseJson(row.state_json, convergenceStateJson);
    if (state.failure) {
      resultList.push({ signature: state.failure.signature, conclusion: state.failure.conclusion });
      if (resultList.length >= 5) break;
    }
  }
  return resultList;
}

export function resolved(writer: Writer, batch: Batch, index: number) {
  const row = writer.db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(batch.id);
  const state = row ? parseJson(row.state_json, convergenceStateJson) : undefined;
  const entry = state?.packages.find(p => p.ordinal === index);
  if (!entry) return;
  const assignRow = writer.db.prepare('SELECT package_json FROM assignments WHERE id=?').get(entry.assignment);
  const pkg = assignRow?.package_json ? parseJson(assignRow.package_json, packageJson) : undefined;
  if (!pkg || pkg.outcome !== 'edited' || !pkg.authored) return null;
  return pkg.authored;
}

export function recoverResolution(writer: Writer, batch: Batch, index: number, name: string) {
  const rows = writer.db.prepare(`SELECT s.id,s.package_json,a.id attemptId FROM assignments s
    JOIN attempts a ON a.id=s.attempt JOIN work_items w ON w.id=a.work
    WHERE w.name=? AND w.base=? AND w.generation=? AND s.package_json IS NOT NULL ORDER BY a.id DESC`)
    .all(name, batch.base.id, writer.generation);
  for (const row of rows) {
    const pkg = parseJson(row.package_json, packageJson);
    if (pkg.base.commit === batch.base.commit && (pkg.outcome === 'edited' || pkg.outcome === 'no-edit')) {
      recordResolution(writer, batch, index, Number(row.id), Number(row.attemptId));
      return true;
    }
  }
  return false;
}

export function recordResolution(writer: Writer, batch: Batch, index: number, assignment: number, attempt: number) {
  write(writer, db => {
    const row = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(batch.id);
    if (!row) throw new Error(`Missing convergence round: ${batch.id}`);
    const state = parseJson(row.state_json, convergenceStateJson);
    if (state.packages.some(p => p.ordinal === index)) throw new Error('Duplicate workspace package');
    state.packages.push({ ordinal: index, assignment });
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), batch.id);
    db.prepare("UPDATE attempts SET outcome='resolved',ended=? WHERE id=? AND outcome IS NULL").run(Date.now(), attempt);
  });
}

export function admission(writer: Writer, batch: Batch, index: number, attempt: number, verification: number, passed: boolean) {
  write(writer, db => {
    const row = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(batch.id);
    if (!row) throw new Error(`Missing convergence round: ${batch.id}`);
    const state = parseJson(row.state_json, convergenceStateJson);
    const pkg = state.packages.find(p => p.ordinal === index);
    if (!pkg) throw new Error('Missing workspace package');
    state.admissions.push({ attempt, assignment: pkg.assignment, verification, admitted: passed });
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), batch.id);
  });
}

export function published(writer: Writer, unit: string) {
  const activeTip = required(writer.db, `unit:${unit}`);
  const decRow = writer.db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(activeTip.id);
  const cert = decRow ? parseJson(decRow.lineage_json, lineageJson).certificates.find(c => c.unit === unit) : undefined;
  if (!cert) throw new Error(`Missing publication for ${unit}`);
  return revision(writer.db, cert.version);
}

export function provisionalUnits(writer: Writer) {
  const { db } = writer;
  const resultSet = new Set<string>();
  const rows = db.prepare('SELECT id,active_streams_json,lineage_json FROM decisions WHERE active=1 ORDER BY id DESC').all();
  const seenUnits = new Set<string>();
  for (const row of rows) {
    const streams = parseJson(row.active_streams_json, z.array(z.string()));
    const lineage = parseJson(row.lineage_json, lineageJson);
    for (const cert of lineage.certificates) {
      if (seenUnits.has(cert.unit) || !streams.includes(`unit:${cert.unit}`)) continue;
      seenUnits.add(cert.unit);
      const ver = db.prepare('SELECT assessment FROM verifications WHERE id=?').get(cert.verification);
      if (ver?.assessment === 'provisional') resultSet.add(cert.unit);
    }
  }
  return resultSet;
}

interface Settlement {
  id: string; shard: string; kind: string; status: string; waiver?: string;
}

export function recordSettlements(writer: Writer, attempt: number, roundId: number, settlements: Settlement[]) {
  write(writer, db => {
    const row = db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(roundId);
    if (!row) throw new Error(`Missing convergence round: ${roundId}`);
    const state = parseJson(row.state_json, convergenceStateJson);
    for (const { id, shard, kind, status, waiver } of settlements) {
      state.settlements.push({ attempt, obligation: id, shard, kind, status, waiver: waiver ?? null });
    }
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), roundId);
  });
}

export function review(writer: Writer, roundId: number, shard: string) {
  const row = writer.db.prepare('SELECT state_json FROM convergence_rounds WHERE id=?').get(roundId);
  const state = row ? parseJson(row.state_json, convergenceStateJson) : undefined;
  const use = state?.uses.find(u => u.shard === shard);
  if (!use) return;
  const assignRow = writer.db.prepare('SELECT result FROM assignments WHERE id=?').get(use.assignment);
  if (assignRow?.result) return result.parse(JSON.parse(z.string().parse(assignRow.result)));
}

export function reuseMatchingShardReview(writer: Writer, roundId: number, shard: string) {
  const matched = write(writer, db => {
    const currentRow = db.prepare('SELECT fingerprint,state_json FROM convergence_rounds WHERE id=?').get(roundId);
    if (!currentRow) return false;
    const currentState = parseJson(currentRow.state_json, convergenceStateJson);
    if (currentState.uses.some(u => u.shard === shard)) return true;
    const candidates = db.prepare(`SELECT id,state_json FROM convergence_rounds
      WHERE fingerprint=? AND id<>? ORDER BY id DESC`).all(String(currentRow.fingerprint), roundId);
    for (const cand of candidates) {
      const candState = parseJson(cand.state_json, convergenceStateJson);
      const match = candState.reviews.find(r => r.shard === shard);
      if (!match) continue;
      const assignRow = db.prepare('SELECT result FROM assignments WHERE id=? AND result IS NOT NULL').get(match.assignment);
      if (!assignRow) continue;
      const parsed = result.parse(JSON.parse(String(assignRow.result)));
      if (parsed.status !== 'pass' || parsed.findings.length) continue;
      currentState.uses.push({ shard, assignment: match.assignment });
      db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(currentState), roundId);
      return true;
    }
    return false;
  });
  if (matched) return review(writer, roundId, shard);
}

export function recordReview(writer: Writer, roundId: number, shard: string, assignment: number, attempt: number, blockers: number) {
  write(writer, db => {
    const roundRow = db.prepare('SELECT subject_tree,state_json FROM convergence_rounds WHERE id=?').get(roundId);
    const assignRow = db.prepare("SELECT id FROM assignments WHERE id=? AND attempt=? AND role='auditor' AND target=? AND result IS NOT NULL")
      .get(assignment, attempt, roundRow?.subject_tree ?? null);
    if (!roundRow || !assignRow) throw new Error('Shard review binding mismatch');
    const state = parseJson(roundRow.state_json, convergenceStateJson);
    if (state.reviews.some(r => r.shard === shard) || state.uses.some(u => u.shard === shard)) {
      throw new Error('Shard review binding mismatch');
    }
    state.reviews.push({ shard, assignment, blockers });
    state.uses.push({ shard, assignment });
    db.prepare('UPDATE convergence_rounds SET state_json=? WHERE id=?').run(JSON.stringify(state), roundId);
    db.prepare("UPDATE attempts SET outcome='reviewed',ended=? WHERE id=? AND outcome IS NULL").run(Date.now(), attempt);
  });
}
