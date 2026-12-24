import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { proposal, result, usageCoverage, type Accounting, type Assignment } from '../contracts.ts';
import { assignmentBinding } from './assignment.ts';
import { encodeInvocationMetadata, modelUsage } from './invocation.ts';
import { apiRequestJson, parseJson } from './json-types.ts';
import { integer } from './schema.ts';
import { write, type Statements, type Writer } from './transaction.ts';
import { assertOpen, type Attempt } from './work.ts';

const count = z.int().nonnegative().optional();
const rate = z.number().nonnegative().optional();
const meter = z.object({
  input: count, output: count, cacheRead: count, cacheWrite: count, cost: rate, durationMs: rate, queueMs: rate,
  observedModel: z.string().optional(), simulated: z.boolean().optional(), costSource: z.string().optional(),
  coverage: usageCoverage.optional(),
  byModel: z.record(z.string(), modelUsage).optional(),
  pricing: z.record(z.string(), z.object({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate })).optional(),
});

function nextApiRequestId(db: Statements): number {
  let maxId = 0;
  for (const row of db.prepare('SELECT api_requests_json FROM unit_state').all()) {
    for (const item of parseJson(row.api_requests_json, z.array(apiRequestJson))) {
      if (item.id > maxId) maxId = item.id;
    }
  }
  return maxId + 1;
}

function storeApiRequest(db: Statements, job: { attempt: number; name: string; plan?: string },
  request: { unit: string; reason: string }) {
  const row = db.prepare(`SELECT p.plan_json,w.generation FROM plan_revisions p JOIN work_items w ON p.plan_id=w.plan
    JOIN attempts a ON a.work=w.id WHERE a.id=? AND w.name=? AND w.stage=3 AND w.plan=?`)
    .get(job.attempt, job.name, job.plan ?? null);
  if (!row) throw new Error('API requests require a Stage 3 work binding');
  const plan = proposal.parse(JSON.parse(z.string().parse(row.plan_json)));
  const [kind, id] = job.name.split(':');
  const owner = plan.units.find(u => kind === 'task' || kind === 'inputs' ? u.tasks.some(t => t.id === id) : u.id === id);
  if (!owner) throw new Error(`Unknown API requester: ${job.name}`);
  const generation = z.number().parse(row.generation);
  const unitRow = db.prepare('SELECT api_requests_json FROM unit_state WHERE generation=? AND unit=?').get(generation, owner.id);
  if (!unitRow) throw new Error(`Missing unit fork for ${owner.id}`);
  const list = parseJson(unitRow.api_requests_json, z.array(apiRequestJson));
  if (list.some(item => item.origin === job.attempt)) return;
  list.push({ id: nextApiRequestId(db), upstream: request.unit, reason: request.reason, origin: job.attempt });
  db.prepare('UPDATE unit_state SET api_requests_json=? WHERE generation=? AND unit=?')
    .run(JSON.stringify(list), generation, owner.id);
}

export function assign(writer: Writer, attempt: Attempt, input: Assignment, budget?: number) {
  const binding = assignmentBinding(writer.db, attempt, input.target);
  const id = write(writer, db => {
    assertOpen(writer, attempt);
    if (input.workId !== binding.workId || input.plan !== binding.plan) throw new Error('Assignment binding mismatch');
    return Number(db.prepare('INSERT INTO assignments(attempt,role,target,input) VALUES(?,?,?,?)')
      .run(attempt.attempt, input.role, input.target, JSON.stringify(input)).lastInsertRowid);
  });
  const accounting: Accounting = {
    start(prefix, model, prompt, metadata) {
      return write(writer, db => {
        assertOpen(writer, attempt);
        if (budget !== undefined) {
          if (db.prepare('SELECT 1 FROM invocations WHERE ended IS NULL OR input IS NULL OR output IS NULL LIMIT 1').get()) {
            throw new Error('Token budget cannot be enforced with incomplete usage');
          }
          if (integer(db, 'SELECT coalesce(sum(input+output),0) n FROM invocations') >= budget) {
            throw new Error('Token budget exhausted');
          }
        }
        const key = randomUUID();
        db.prepare('INSERT INTO invocations(id,assignment,started,model,prefix,prompt,metadata) VALUES(?,?,?,?,?,?,?)')
          .run(key, id, Date.now(), model, prefix, prompt, encodeInvocationMetadata(metadata));
        return key;
      });
    },
    finish(key, usage, error) {
      write(writer, db => {
        const change = db.prepare(`UPDATE invocations SET ended=?,input=?,output=?,cacheRead=?,cacheWrite=?,cost=?,error=?,usage=?
          WHERE id=? AND assignment=? AND ended IS NULL`).run(Date.now(), usage.input ?? null, usage.output ?? null,
            usage.cacheRead ?? null, usage.cacheWrite ?? null, usage.cost ?? null, error ?? null, JSON.stringify(meter.parse(usage)), key, id);
        if (!change.changes) throw new Error('Invalid invocation receipt');
      });
    },
  };
  return { id, accounting, complete(value: unknown) {
    const output = result.parse(value);
    if (new Set(output.findings.map(f => f.id)).size !== output.findings.length) throw new Error('Duplicate finding identity');
    write(writer, db => {
      assertOpen(writer, attempt);
      if (!db.prepare('UPDATE assignments SET result=? WHERE id=? AND result IS NULL').run(JSON.stringify(output), id).changes) {
        throw new Error('Assignment already answered');
      }
      if (output.apiChangeRequest && attempt.stage === 3) storeApiRequest(db, attempt, output.apiChangeRequest);
    });
    return output;
  } };
}
