import { maxAttemptDetailRows, readAttemptDetails } from '../state/read-model.ts';
import type { AttemptDetail } from './model.ts';

const maxText = 32 * 1024;
const maxDetail = 128 * 1024;

function budget() {
  let left = maxDetail;
  const cap = (value: unknown): unknown => {
    if (typeof value === 'string') {
      const keep = Math.min(value.length, maxText, left);
      left -= keep;
      return keep === value.length ? value : `${value.slice(0, keep)}\n… ${value.length - keep} more characters`;
    }
    if (Array.isArray(value)) return value.slice(0, maxAttemptDetailRows).map(cap);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cap(item)]));
    }
    return value;
  };
  const parse = (text: string | number | null): unknown => {
    if (text === null) return null;
    try {
      return cap(JSON.parse(String(text)));
    } catch {
      return cap(String(text));
    }
  };
  const text = (value: string | number | null) => (typeof value === 'string' ? cap(value) as string : null);
  return { parse, text };
}

export function details(file: string, ids: readonly number[]): AttemptDetail[] {
  if (!ids.length) return [];
  const rows = readAttemptDetails(file, ids);
  const assignments = Map.groupBy(rows.assignments, s => Number(s.attempt));
  const invocations = Map.groupBy(rows.invocations, i => Number(i.assignment));
  const gates = Map.groupBy(rows.gates, g => Number(g.attempt));
  const findings = Map.groupBy(rows.findings, f => Number(f.attempt));
  return rows.attempts.map(a => {
    const id = Number(a.id);
    const { parse, text } = budget();
    const feedback = text(a.feedback);
    const checks = (gates.get(id) ?? []).map(g => ({
      verification: Number(g.verification), name: String(g.name), passed: Boolean(g.passed),
      exitCode: g.exitCode === null ? null : Number(g.exitCode), diagnostics: text(g.diagnostics),
    }));
    const found = (findings.get(id) ?? []).map(f => ({
      id: Number(f.id), code: String(f.code), severity: f.severity === null ? null : String(f.severity),
      category: f.category === null ? null : String(f.category), message: text(f.message) ?? '', paths: parse(f.paths),
    }));
    const calls = (assignments.get(id) ?? []).map(s => (invocations.get(Number(s.id)) ?? []).map(i => ({
      id: String(i.id), model: i.model === null ? null : String(i.model),
      started: i.started === null ? null : Number(i.started), ended: i.ended === null ? null : Number(i.ended),
      error: text(i.error), metadata: parse(i.metadata), usage: parse(i.usage),
    })));
    const results = (assignments.get(id) ?? []).map(s => parse(s.result));
    return {
      id, feedback,
      assignments: (assignments.get(id) ?? []).map((s, k) => ({
        id: Number(s.id), role: String(s.role), input: parse(s.input), result: results[k], invocations: calls[k],
      })),
      gates: checks,
      findings: found,
    };
  });
}
