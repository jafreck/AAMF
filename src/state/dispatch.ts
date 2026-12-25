import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { result, usageCoverage, type Accounting, type Assignment, type InvocationDiagnostics } from '../contracts.ts';
import { assignmentBinding } from './assignment.ts';
import { encodeInvocationMetadata, modelUsage } from './invocation.ts';
import { integer } from './schema.ts';
import { write, type Writer } from './transaction.ts';
import { storeApiRequest } from './unit-schema.ts';
import { assertOpen, type Attempt } from './work.ts';
import { INCOMPLETE_INVOCATIONS } from './sql.generated.ts';

const count = z.int().nonnegative().optional();
const rate = z.number().nonnegative().optional();
const meter = z.object({
  input: count, output: count, cacheRead: count, cacheWrite: count, cost: rate, durationMs: rate, queueMs: rate,
  observedModel: z.string().optional(), simulated: z.boolean().optional(), costSource: z.string().optional(),
  coverage: usageCoverage.optional(),
  byModel: z.record(z.string(), modelUsage).optional(),
  pricing: z.record(z.string(), z.object({ input: rate, output: rate, cacheRead: rate, cacheWrite: rate })).optional(),
});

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
          if (db.prepare(INCOMPLETE_INVOCATIONS).get()) {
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
    finish(key, usage, error, diagnostics?: InvocationDiagnostics) {
      write(writer, db => {
        const change = db.prepare(`UPDATE invocations SET ended=?,input=?,output=?,cacheRead=?,cacheWrite=?,cost=?,error=?,usage=?
          WHERE id=? AND assignment=? AND ended IS NULL`).run(Date.now(), usage.input ?? null, usage.output ?? null,
            usage.cacheRead ?? null, usage.cacheWrite ?? null, usage.cost ?? null, error ?? null, JSON.stringify(meter.parse(usage)), key, id);
        if (!change.changes) throw new Error('Invalid invocation receipt');
        if (diagnostics && Object.values(diagnostics).some(value => value !== undefined)) {
          db.prepare(`INSERT INTO invocation_diagnostics(invocation,rawResponseBytes,exitCode,failureKind,retryAfterMs,
            reasoningTokens,premiumRequests,logRef) VALUES(?,?,?,?,?,?,?,?)`)
            .run(key, diagnostics.rawResponseBytes ?? null, diagnostics.exitCode ?? null, diagnostics.failureKind ?? null,
              diagnostics.retryAfterMs ?? null, diagnostics.reasoningTokens ?? null, diagnostics.premiumRequests ?? null,
              diagnostics.logRef ?? null);
        }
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
