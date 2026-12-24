import { z } from 'zod';
import { latestPlanRevision } from './plan-revisions.ts';
import { hash } from './schema.ts';
import type { Statements } from './transaction.ts';

// Some durable slot names embed a row key. Resolve those keys before building
// a prompt: unrelated workers can reserve or finish their rows in either order.
function slot(db: Statements, name: string) {
  const round = /^(discovery|verdict|resolver|progress):(\d+):(.+)$/.exec(name);
  if (round) {
    const binding = db.prepare(`SELECT r.boundary,o.tree,f.signature,
      CASE WHEN r.boundary<>'oracle' THEN r.pass END pass
      FROM convergence_rounds r JOIN objects o ON o.oid=r.subject
      LEFT JOIN workspace_failures f ON f.round=r.id WHERE r.id=?`).get(Number(round[2]));
    if (!binding) throw new Error('Missing assignment round');
    return [round[1], binding, round[3]];
  }
  const api = /^api:([^:]+):(\d+)$/.exec(name);
  if (api) {
    const request = db.prepare('SELECT requester,upstream,reason FROM api_requests WHERE requester=? AND id=?')
      .get(api[1], Number(api[2]));
    if (!request) throw new Error('Missing assignment API request');
    return ['api', request];
  }
  return name.replace(/^(inputs:[^:]+):\d+$/, '$1').replace(/^adopt:.+$/, 'adopt');
}

export function assignmentBinding(db: Statements, job: { work: string }, target: string) {
  const row = db.prepare(`SELECT w.stage,w.name,w.stream,w.policy,w.scope,w.profile,w.expected IS NOT NULL continued,
    w.plan IS NOT NULL planned,coalesce(p.definition,q.definition) definition,
    (SELECT fingerprint FROM sources) source FROM work w
    LEFT JOIN plans p ON p.id=w.plan LEFT JOIN proposals q ON q.id=w.plan WHERE w.id=?`).get(job.work);
  if (!row) throw new Error('Missing assignment work');
  const latest = Number(row.stage) >= 3 && row.planned ? latestPlanRevision(db, undefined, String(row.planned))?.plan : undefined;
  const plan = row.planned
    ? hash(['assignment-plan', row.source, latest ?? JSON.parse(z.string().parse(row.definition))])
    : null;
  const inputs = db.prepare(`WITH inputs(kind,stream,ordinal,version) AS (
      SELECT 'base','',0,base FROM work WHERE id=?
      UNION ALL SELECT 'dependency',stream,0,version FROM dependencies WHERE work=?
      UNION ALL SELECT 'from','',ordinal,preimage FROM composition_inputs WHERE work=?
      UNION ALL SELECT 'to','',ordinal,delta FROM composition_inputs WHERE work=?
    )
    SELECT i.kind,i.stream,i.ordinal,d.name,d.tree,code.name publication,code.tree version,v.assessment status
    FROM inputs i JOIN decisions d ON d.id=i.version
    LEFT JOIN certificates c ON c.acceptance=i.version AND i.stream='unit:'||c.unit
    LEFT JOIN decisions code ON code.id=c.version LEFT JOIN verifications v ON v.id=c.verification
    ORDER BY i.kind,i.stream,i.ordinal`).all(job.work, job.work, job.work, job.work)
    .map(input => ({ ...input, name: slot(db, String(input.name)) }));
  const { stage, policy, profile, source, continued } = row;
  const name = slot(db, String(row.name));
  const stream = row.stream === `private:${String(row.name)}` ? 'private' : row.stream;
  const scope = z.array(z.string()).parse(JSON.parse(z.string().parse(row.scope))).sort();
  const workId = hash(['assignment-v1', { stage, name, stream, policy, profile, source, scope, continued, plan, inputs, target }]);
  return { workId, plan };
}
