import { openRunReader, type StepDetail } from '../state/read-model.ts';
import type { BoundedStepDetail } from './model.ts';

const maxFieldChars = 32_768;
const maxFindingsBudget = 131_072;

function tailClip(text: string): { text: string; truncated: boolean } {
  if (text.length <= maxFieldChars) return { text, truncated: false };
  const dropped = text.length - maxFieldChars;
  return { text: `… ${dropped} earlier characters\n${text.slice(-maxFieldChars)}`, truncated: true };
}

function headClip(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  const dropped = text.length - limit;
  return { text: `${text.slice(0, limit)}\n… ${dropped} more characters`, truncated: true };
}

export function boundStepDetail(detail: StepDetail): BoundedStepDetail {
  let truncated = false;
  const gateRuns = detail.gateRuns.map(g => {
    const clipped = tailClip(g.diagnostics);
    if (clipped.truncated) truncated = true;
    return clipped.truncated ? { ...g, diagnostics: clipped.text } : g;
  });
  let remaining = maxFindingsBudget;
  const findings = detail.findings.map(f => {
    const allowance = Math.min(maxFieldChars, remaining);
    const clipped = headClip(f.message, allowance);
    remaining = Math.max(0, remaining - Math.min(f.message.length, allowance));
    if (clipped.truncated) truncated = true;
    return clipped.truncated ? { ...f, message: clipped.text } : f;
  });
  return truncated ? { ...detail, gateRuns, findings, truncated: true } : { ...detail, gateRuns, findings };
}

export function details(file: string, ids: readonly number[]): BoundedStepDetail[] {
  if (!ids.length) return [];
  return openRunReader(file).snapshot(queries => queries.steps(ids).map(boundStepDetail));
}
