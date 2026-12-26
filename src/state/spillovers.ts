import { z } from 'zod';
import { write, type Statements, type Writer } from './transaction.ts';
import * as sql from './sql.generated.ts';

export interface ScopeSpillover {
  role: 'implementer' | 'resolver';
  assigned: string[];
  paths: string[];
}

const strings = z.array(z.string());
const spilloverRow = z.object({
  role: z.enum(['implementer', 'resolver']),
  assigned: z.string(),
  paths: z.string(),
});

function parseRows(rows: readonly unknown[]): ScopeSpillover[] {
  return rows.map(row => {
    const parsed = spilloverRow.parse(row);
    return {
      role: parsed.role,
      assigned: strings.parse(JSON.parse(parsed.assigned)),
      paths: strings.parse(JSON.parse(parsed.paths)),
    };
  });
}

function dedupeSpillovers(items: readonly ScopeSpillover[]): ScopeSpillover[] {
  const merged = new Map<string, { role: ScopeSpillover['role']; assigned: string[]; paths: Set<string> }>();
  for (const item of items) {
    const key = JSON.stringify([item.role, [...item.assigned].sort()]);
    const existing = merged.get(key) ?? { role: item.role, assigned: [...item.assigned], paths: new Set<string>() };
    for (const file of item.paths) existing.paths.add(file);
    merged.set(key, existing);
  }
  return [...merged.values()]
    .map(entry => ({ role: entry.role, assigned: entry.assigned, paths: [...entry.paths].sort() }))
    .filter(entry => entry.paths.length > 0);
}

export function recordSpillovers(
  writer: Writer,
  attempt: number,
  spillovers: readonly ScopeSpillover[],
  affectedUnits: readonly string[],
) {
  const uniqueSpillovers = dedupeSpillovers(spillovers);
  const uniqueUnits = [...new Set(affectedUnits)].sort();
  if (!uniqueSpillovers.length && !uniqueUnits.length) return;
  write(writer, db => {
    for (const item of uniqueSpillovers) {
      db.prepare('INSERT INTO attempt_spillovers(attempt,role,assigned,paths) VALUES(?,?,?,?)')
        .run(attempt, item.role, JSON.stringify(item.assigned), JSON.stringify(item.paths));
    }
    for (const unit of uniqueUnits) {
      db.prepare('INSERT OR IGNORE INTO attempt_spillover_units(attempt,unit) VALUES(?,?)').run(attempt, unit);
    }
  });
}

export function readSpillovers(db: Statements, attempt: number): { spillovers: ScopeSpillover[]; affectedUnits: string[] } {
  const rows = db.prepare('SELECT role,assigned,paths FROM attempt_spillovers WHERE attempt=? ORDER BY id').all(attempt);
  const units = db.prepare('SELECT unit FROM attempt_spillover_units WHERE attempt=? ORDER BY unit').all(attempt);
  return {
    spillovers: parseRows(rows),
    affectedUnits: units.map(row => z.string().parse(row.unit)),
  };
}

export function readPriorSpillovers(db: Statements, attempt: number): ScopeSpillover[] {
  const collected: ScopeSpillover[] = [];
  let cursor: number | null = attempt;
  const seen = new Set<number>();
  while (cursor !== null && !seen.has(cursor)) {
    seen.add(cursor);
    collected.push(...parseRows(db.prepare('SELECT role,assigned,paths FROM attempt_spillovers WHERE attempt=? ORDER BY id').all(cursor)));
    const row: { prior?: unknown } | undefined = db.prepare('SELECT prior FROM candidates WHERE attempt=?').get(cursor);
    cursor = row?.prior != null ? z.number().parse(row.prior) : null;
  }
  return dedupeSpillovers(collected);
}

export function verifiedSpilloverUnits(
  db: Statements,
  attempt: number,
  subject: string,
  actual: string,
  profile: string,
): Set<string> {
  const rows = db.prepare(sql.SPILLOVER_UNITS).all(attempt, attempt, subject, actual, profile);
  return new Set(rows.map(row => z.string().parse(row.unit)));
}

export function hasVerifiedRootSpillover(
  db: Statements,
  attempt: number,
  path: string,
  subject: string,
  actual: string,
  profile: string,
): boolean {
  return Boolean(db.prepare(sql.VERIFIED_ROOT_SPILLOVER).get(attempt, attempt, path, subject, actual, profile));
}

export function readStreamSpillovers(db: Statements, generation: number, stream: string): ScopeSpillover[] {
  return dedupeSpillovers(parseRows(db.prepare(sql.STREAM_SPILLOVERS).all(generation, stream)));
}
