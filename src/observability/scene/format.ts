// Pure formatting helpers shared by the browser client and its tests.
import type { Sum } from '../model.ts';

export const dash = '—';

export function duration(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return dash;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(Math.floor(s % 60)).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

export function money(value: number | null): string {
  if (value === null) return dash;
  if (value === 0) return '$0';
  return value < 0.01 ? `$${value.toFixed(4)}` : value < 100 ? `$${value.toFixed(2)}` : `$${Math.round(value).toLocaleString('en-US')}`;
}

export function count(value: number | null): string {
  if (value === null) return dash;
  if (value < 1000) return String(Math.round(value));
  if (value < 1e6) return `${(value / 1e3).toFixed(value < 1e4 ? 1 : 0)}k`;
  return `${(value / 1e6).toFixed(value < 1e7 ? 1 : 0)}M`;
}

export function measured(sum: Sum, format: (value: number) => string): string {
  return sum.total === null ? dash : format(sum.total);
}

// Says so when some calls did not report a metric, so a partial total is not read as complete.
export function coverage(calls: number, ...sums: Sum[]): string {
  const samples = Math.min(...sums.map(sum => sum.samples));
  return samples < calls ? `${samples} of ${calls} calls reported` : '';
}

export function clock(ms: number | null): string {
  if (ms === null) return dash;
  const date = new Date(ms);
  return `${date.toISOString().slice(0, 10)} ${date.toISOString().slice(11, 19)}Z`;
}

export const plural = (n: number, word: string, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;

export type Tone = 'ok' | 'bad' | 'warn' | 'run';

// How an attempt or step outcome reads at a glance. A missing outcome is an open attempt.
export function tone(outcome: string | null): Tone {
  switch (outcome) {
    case 'accepted': case 'resolved': case 'reviewed': case 'passed': case 'admitted': case 'edited': return 'ok';
    case 'failed': case 'no-edit': case 'error': case 'regressed': case 'blocked': case 'stalled': return 'bad';
    case null: return 'run';
    default: return 'warn';
  }
}
