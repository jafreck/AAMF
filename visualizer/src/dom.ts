/**
 * DOM lookup helpers, safe escaping, and telemetry formatters for the browser app.
 *
 * @module visualizer/dom
 */

import {
  escapeHtml,
  formatCompactDuration,
  formatCostUsd,
  formatDuration,
  truncateText,
} from '../../src/observability/visualizer-ui/format.js';
import type { VisualizerConfig } from './types.js';

export const PALETTE: readonly string[] = [
  '#38bdf8',
  '#10b981',
  '#a78bfa',
  '#f59e0b',
  '#fb7185',
  '#2dd4bf',
  '#818cf8',
  '#f97316',
];

export const STORAGE_KEY_INSPECTOR_W = 'aamf.vis.inspectorWidth';

export function byId(id: string): HTMLElement | null {
  return document.getElementById(id);
}

export function esc(value: string | number | boolean | null | undefined): string {
  return escapeHtml(String(value ?? ''));
}

export function trunc(text: string | number | null | undefined, max: number): string {
  return truncateText(String(text ?? ''), max);
}

export const fmtDuration = formatDuration;
export const fmtCompact = formatCompactDuration;
export const fmtCost = formatCostUsd;

export async function ledgerRequestError(res: Response): Promise<string> {
  if (res.status !== 503) return '';
  const payload = (await res.json()) as { error?: unknown };
  return typeof payload.error === 'string' ? payload.error : 'Run ledger is unavailable.';
}

export function renderLedgerDetailError(message: string): string {
  return (
    '<div class="panel-card" role="alert"><div class="panel-card-head"><span>Run ledger unavailable</span></div>'
    + `<div class="card-meta">${esc(message)}</div></div>`
  );
}

export interface InvocationCostInput {
  readonly pending?: boolean;
  readonly status?: string;
  readonly usageStatus?: string;
  readonly costUsd?: number;
}

export function fmtInvocationCost(inv: InvocationCostInput): string {
  return inv.pending
    || inv.status === 'running'
    || inv.status === 'unsettled'
    || inv.status === 'interrupted'
    || inv.usageStatus === 'unavailable'
    ? '—'
    : fmtCost(inv.costUsd ?? 0);
}

export interface InvocationUsageInput {
  readonly status?: string;
  readonly usageStatus?: string;
  readonly inputTokens?: number;
  readonly cachedTokens?: number;
  readonly cacheWriteTokens?: number | null;
  readonly outputTokens?: number;
}

export function fmtInvocationUsage(inv: InvocationUsageInput): string {
  if (inv.status === 'running') return 'Usage pending';
  if (inv.status === 'unsettled') return 'Unsettled · usage pending; liveness unknown';
  if (inv.status === 'interrupted') return 'Interrupted · usage unavailable';
  if (inv.usageStatus === 'unavailable') return 'Usage unavailable';
  const inputTokens = inv.inputTokens ?? 0;
  const cachedTokens = inv.cachedTokens ?? 0;
  const outputTokens = inv.outputTokens ?? 0;
  return (
    `Usage: ${inv.usageStatus || 'unknown'} · ${inputTokens.toLocaleString()}`
    + ` recorded input (${cachedTokens.toLocaleString()} cache reads`
    + (inv.cacheWriteTokens != null
      ? `, ${inv.cacheWriteTokens.toLocaleString()} cache writes`
      : '')
    + `) / ${outputTokens.toLocaleString()} output`
  );
}

export function fmtTimeShort(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso);
  return `${d.toISOString().replace('T', ' ').slice(0, 19)}Z`;
}

export function fmtTimeCompact(iso?: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return String(iso);
  const s = d.toISOString();
  return `${s.slice(5, 10)} ${s.slice(11, 16)}Z`;
}

export function isOnline(config: Pick<VisualizerConfig, 'liveEndpoint' | 'pollEndpoint'>): boolean {
  return Boolean(config.liveEndpoint || config.pollEndpoint);
}

export function statusBadgeClass(st?: string): string {
  if (
    st === 'ok'
    || st === 'done'
    || st === 'certified'
    || st === 'integrated'
    || st === 'completed'
    || st === 'passed'
  ) {
    return 'mini-ok';
  }
  if (st === 'failed' || st === 'blocked' || st === 'crashed') return 'mini-fail';
  if (st === 'running' || st === 'active' || st === 'in-progress') return 'mini-run';
  if (st === 'provisional' || st === 'stopped' || st === 'warn') return 'mini-warn';
  return 'mini-neutral';
}
