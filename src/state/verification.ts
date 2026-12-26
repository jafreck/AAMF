import { z } from 'zod';
import type { Gate, Revision } from '../contracts.ts';
import { write, type Writer } from './transaction.ts';
import { assertOpen, type Attempt } from './work.ts';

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
    if (!db.prepare(`UPDATE verifications SET ended=?,audit=?,assessment=? WHERE id=? AND ended IS NULL
      AND attempt IN (SELECT a.id FROM attempts a JOIN work w ON w.id=a.work
        WHERE a.session=? AND a.outcome IS NULL AND w.generation=?)`)
      .run(Date.now(), audit ?? null, status ?? null, id, writer.session, writer.generation).changes) throw new Error('Verification not owned or already finished');
    for (const g of gates) db.prepare(`INSERT INTO gates(verification,name,passed,skipped,diagnostics,duration,findings,waiver,exitCode,binding,attribution)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, g.name, Number(g.passed), Number(Boolean(g.skipped)), g.diagnostics, g.durationMs, JSON.stringify(g.findings) ?? null, g.waiver ?? null,
        g.exitCode ?? null, 'binding' in g ? z.string().parse(g.binding) : null, g.attribution ? JSON.stringify(g.attribution) : null);
  });
}
