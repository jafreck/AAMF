import { z } from 'zod';
import { proposal } from '../contracts.ts';
import type { Statements } from './transaction.ts';

export const unitSchema = `
CREATE TABLE unit_forks(generation INTEGER, unit TEXT, plan TEXT NOT NULL REFERENCES plans,
  base INTEGER NOT NULL REFERENCES acceptances, PRIMARY KEY(generation,unit)) STRICT;
CREATE TABLE fork_dependencies(generation INTEGER, unit TEXT, dependency TEXT, certificate INTEGER NOT NULL,
  PRIMARY KEY(generation,unit,dependency), FOREIGN KEY(generation,unit) REFERENCES unit_forks,
  FOREIGN KEY(certificate,dependency) REFERENCES certificates) STRICT;
CREATE TABLE api_requests(id INTEGER PRIMARY KEY, generation INTEGER NOT NULL, requester TEXT NOT NULL,
  upstream TEXT NOT NULL, reason TEXT NOT NULL, origin INTEGER UNIQUE REFERENCES attempts,
  FOREIGN KEY(generation,requester) REFERENCES unit_forks) STRICT;
CREATE UNIQUE INDEX planned_api ON api_requests(generation,requester,upstream) WHERE origin IS NULL;
CREATE INDEX api_by_unit ON api_requests(generation,requester,id);
CREATE INDEX api_by_upstream ON api_requests(generation,upstream);
CREATE TABLE api_reservations(request INTEGER PRIMARY KEY REFERENCES api_requests,
  base INTEGER NOT NULL REFERENCES acceptances, certificate INTEGER NOT NULL REFERENCES acceptances) STRICT;
`;

// Store the request in the same transaction as the response. A crash immediately
// afterwards must not turn a blocked upstream change into another local edit.
export function storeApiRequest(db: Statements, job: { attempt: number; name: string; plan?: string },
  request: { unit: string; reason: string }) {
  const row = db.prepare(`SELECT p.definition,w.generation FROM plans p JOIN work w ON p.id=w.plan
    JOIN attempts a ON a.work=w.id WHERE a.id=? AND w.name=? AND w.stage=3 AND w.plan=?`)
    .get(job.attempt, job.name, job.plan ?? null);
  if (!row) throw new Error('API requests require a Stage 3 work binding');
  const plan = proposal.parse(JSON.parse(z.string().parse(row.definition)));
  const [kind, id] = job.name.split(':');
  const owner = plan.units.find(u => kind === 'task' || kind === 'inputs' ? u.tasks.some(t => t.id === id) : u.id === id);
  if (!owner) throw new Error(`Unknown API requester: ${job.name}`);
  db.prepare(`INSERT INTO api_requests(generation,requester,upstream,reason,origin)
    VALUES(?,?,?,?,?) ON CONFLICT(origin) DO NOTHING`).run(row.generation, owner.id, request.unit, request.reason, job.attempt);
}
