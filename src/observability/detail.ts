import { open } from '../state/schema.ts';
import type { AttemptDetail } from './model.ts';

const maxText = 32 * 1024;
const maxItems = 200;

// Long fields stay valid JSON: strings and arrays are shortened in place.
function cap(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > maxText ? `${value.slice(0, maxText)}\n… ${value.length - maxText} more characters` : value;
  }
  if (Array.isArray(value)) return value.slice(0, maxItems).map(cap);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cap(item)]));
  }
  return value;
}

function parse(text: string | null): unknown {
  if (text === null) return null;
  try {
    return cap(JSON.parse(text));
  } catch {
    return cap(text);
  }
}

function brief(text: string): unknown {
  const input = parse(text);
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'context'));
  }
  return input;
}

type Row = { [key: string]: string | number | null };

export function details(file: string, ids: readonly number[]): AttemptDetail[] {
  if (!ids.length) return [];
  const db = open(file, true);
  try {
    db.exec('BEGIN');
    const marks = ids.map(() => '?').join(',');
    const all = (sql: string) => db.prepare(sql).all(...ids) as Row[];
    const attempts = all(`SELECT id,feedback FROM attempts WHERE id IN (${marks}) ORDER BY id`);
    const assignments = all(`SELECT id,attempt,role,input,result FROM assignments WHERE attempt IN (${marks}) ORDER BY id`);
    const invocations = all(`SELECT i.id,i.assignment,i.model,i.started,i.ended,i.error,i.metadata,i.usage
      FROM invocations i JOIN assignments a ON a.id=i.assignment WHERE a.attempt IN (${marks}) ORDER BY i.rowid`);
    const gates = all(`SELECT v.attempt,g.verification,g.name,g.passed,g.exitCode,g.diagnostics
      FROM gates g JOIN verifications v ON v.id=g.verification WHERE v.attempt IN (${marks}) ORDER BY g.verification,g.name`);
    const findings = all(`SELECT id,attempt,code,severity,category,message,paths FROM findings
      WHERE attempt IN (${marks}) ORDER BY id`);
    const text = (value: unknown) => (typeof value === 'string' ? cap(value) as string : null);
    return attempts.map(a => ({
      id: Number(a.id),
      feedback: text(a.feedback),
      assignments: assignments.filter(s => s.attempt === a.id).map(s => ({
        id: Number(s.id),
        role: String(s.role),
        input: brief(String(s.input)),
        result: parse(s.result === null ? null : String(s.result)),
        invocations: invocations.filter(i => i.assignment === s.id).map(i => ({
          id: String(i.id),
          model: i.model === null ? null : String(i.model),
          started: i.started === null ? null : Number(i.started),
          ended: i.ended === null ? null : Number(i.ended),
          error: text(i.error),
          metadata: parse(i.metadata === null ? null : String(i.metadata)),
          usage: parse(i.usage === null ? null : String(i.usage)),
        })),
      })),
      gates: gates.filter(g => g.attempt === a.id).map(g => ({
        verification: Number(g.verification),
        name: String(g.name),
        passed: Boolean(g.passed),
        exitCode: g.exitCode === null ? null : Number(g.exitCode),
        diagnostics: text(g.diagnostics),
      })),
      findings: findings.filter(f => f.attempt === a.id).map(f => ({
        id: Number(f.id),
        code: String(f.code),
        severity: f.severity === null ? null : String(f.severity),
        category: f.category === null ? null : String(f.category),
        message: text(f.message) ?? '',
        paths: parse(f.paths === null ? null : String(f.paths)),
      })),
    }));
  } finally {
    db.close();
  }
}
