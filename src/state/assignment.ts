import { z } from 'zod';
import { apiRequestJson, convergenceStateJson, lineageJson, parseJson, sourceJson, workDeltaJson, workDepJson } from './json-types.ts';
import { revision } from './identity.ts';
import { hash } from './schema.ts';
import type { Statements } from './transaction.ts';

function slot(db: Statements, name: string) {
  const round = /^(discovery|verdict|resolver|progress):(\d+):(.+)$/.exec(name);
  if (round) {
    const row = db.prepare('SELECT boundary,subject_tree,pass,state_json FROM convergence_rounds WHERE id=?').get(Number(round[2]));
    if (!row) throw new Error('Missing assignment round');
    const state = parseJson(row.state_json, convergenceStateJson);
    const binding = {
      boundary: String(row.boundary),
      tree: String(row.subject_tree),
      signature: state.failure?.signature ?? null,
      pass: row.boundary !== 'oracle' ? Number(row.pass) : null,
    };
    return [round[1], binding, round[3]];
  }
  const api = /^api:([^:]+):(\d+)$/.exec(name);
  if (api) {
    const reqId = Number(api[2]);
    for (const row of db.prepare('SELECT api_requests_json FROM unit_state WHERE unit=?').all(api[1])) {
      const match = parseJson(row.api_requests_json, z.array(apiRequestJson)).find(item => item.id === reqId);
      if (match) return ['api', { requester: api[1], upstream: match.upstream, reason: match.reason }];
    }
    throw new Error('Missing assignment API request');
  }
  return name.replace(/^(inputs:[^:]+):\d+$/, '$1').replace(/^adopt:.+$/, 'adopt');
}

export function assignmentBinding(db: Statements, job: { work: string }, target: string) {
  const row = db.prepare('SELECT * FROM work_items WHERE id=?').get(job.work);
  if (!row) throw new Error('Missing assignment work');
  const runRow = db.prepare('SELECT source_json FROM run').get();
  const source = runRow?.source_json ? parseJson(runRow.source_json, sourceJson).fingerprint : null;
  let plan: string | null = null;
  if (row.plan !== null) {
    const planRow = db.prepare('SELECT plan_json FROM plan_revisions WHERE plan_id=?').get(String(row.plan));
    if (!planRow) throw new Error('Missing assignment plan');
    plan = hash(['assignment-plan', source, JSON.parse(z.string().parse(planRow.plan_json))]);
  }
  const deps = parseJson(row.deps_json, z.array(workDepJson));
  const deltas = parseJson(row.deltas_json, z.array(workDeltaJson));
  const rawInputs: { kind: string; stream: string; ordinal: number; version: number }[] = [];
  if (row.base !== null) rawInputs.push({ kind: 'base', stream: '', ordinal: 0, version: Number(row.base) });
  for (const [stream, version] of deps) rawInputs.push({ kind: 'dependency', stream, ordinal: 0, version });
  for (const delta of deltas) {
    rawInputs.push({ kind: 'from', stream: '', ordinal: delta.ordinal, version: delta.preimage });
    rawInputs.push({ kind: 'to', stream: '', ordinal: delta.ordinal, version: delta.delta });
  }
  rawInputs.sort((a, b) => a.kind.localeCompare(b.kind) || a.stream.localeCompare(b.stream) || a.ordinal - b.ordinal);
  const inputs = rawInputs.map(input => {
    const d = revision(db, input.version);
    let publication: string | null = null;
    let versionTree: string | null = null;
    let status: string | null = null;
    if (input.stream.startsWith('unit:')) {
      const unitId = input.stream.slice(5);
      const decRow = db.prepare('SELECT lineage_json FROM decisions WHERE id=?').get(input.version);
      const lineage = decRow ? parseJson(decRow.lineage_json, lineageJson) : undefined;
      const cert = lineage?.certificates.find(c => c.unit === unitId);
      if (cert) {
        const code = revision(db, cert.version);
        publication = code.name;
        versionTree = code.tree;
        const vRow = db.prepare('SELECT assessment FROM verifications WHERE id=?').get(cert.verification);
        status = vRow?.assessment ? String(vRow.assessment) : null;
      }
    }
    return {
      kind: input.kind, stream: input.stream, ordinal: input.ordinal,
      name: slot(db, d.name), tree: d.tree, publication, version: versionTree, status,
    };
  });
  const stage = Number(row.stage);
  const policy = String(row.policy);
  const profile = String(row.profile);
  const continued = row.expected !== null ? 1 : 0;
  const name = slot(db, String(row.name));
  const stream = row.stream === `private:${String(row.name)}` ? 'private' : String(row.stream);
  const scope = z.array(z.string()).parse(JSON.parse(z.string().parse(row.scope))).sort();
  const workId = hash(['assignment-v1', { stage, name, stream, policy, profile, source, scope, continued, plan, inputs, target }]);
  return { workId, plan };
}
