import { z } from 'zod';
import type { Gate, Revision } from '../contracts.ts';
import type { RecordedGateJson } from './json-types.ts';
import { write, type Writer } from './transaction.ts';
import { assertOpen, type Attempt } from './work.ts';
import * as sql from './sql.generated.ts';

export function verifyStart(writer: Writer, attempt: Attempt, kind: string, pure: Revision, actual: Revision,
  profile = writer.profile, unit?: string) {
  return write(writer, db => {
    assertOpen(writer, attempt);
    return Number(db.prepare(`INSERT INTO verifications(attempt,kind,subject,actual,started,profile,unit)
      VALUES(?,?,?,?,?,?,?)`).run(attempt.attempt, kind, pure.tree, actual.tree, Date.now(), profile, unit ?? null).lastInsertRowid);
  });
}

export function verifyEnd(writer: Writer, id: number, gates: Gate[], audit?: number, status?: 'certified' | 'provisional' | 'blocked') {
  write(writer, db => {
    const encoded: RecordedGateJson[] = gates.map(g => ({
      name: g.name,
      passed: g.passed,
      diagnostics: g.diagnostics,
      durationMs: g.durationMs,
      ...(g.findings ? { findings: g.findings } : {}),
      ...(g.waiver !== undefined ? { waiver: g.waiver } : {}),
      ...(g.exitCode !== undefined ? { exitCode: g.exitCode } : {}),
      ...('binding' in g && g.binding !== undefined ? { binding: z.string().parse(g.binding) } : {}),
    }));
    const changed = db.prepare(sql.END_VERIFICATION)
      .run(Date.now(), audit ?? null, JSON.stringify(encoded), status ?? null, id, writer.session, writer.generation).changes;
    if (!changed) throw new Error('Verification not owned or already finished');
  });
}
