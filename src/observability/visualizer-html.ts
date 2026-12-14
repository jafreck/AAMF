/**
 * Self-contained HTML + inline SVG renderer for the AAMF migration
 * visualization dashboard.
 *
 * Produces a zero-external-dependency HTML document that works identically as
 * an offline static snapshot (`<stateDir>/progress.html`) and as a live
 * SSE-updated web dashboard served by `MigrationVisualizerServer`.
 *
 * @module observability/visualizer-html
 */

import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  type EdgeVisualState,
  type GraphEdge,
  type StateVisualStyle,
  type TaskGraphLayout,
  type TaskGraphNode,
  type UnitGraphLayout,
  type UnitGraphNode,
} from './graph-layout.js';
import { formatCostUsd } from './node-inspector.js';
import type { ProgressSnapshot, RunProcessStatus } from './progress.js';

export interface VisualizerRenderOptions {
  /** SSE endpoint path for live updates (omitted for static offline snapshots). */
  readonly liveEndpoint?: string;
  /** JSON snapshot fallback polling endpoint path. */
  readonly pollEndpoint?: string;
}

export interface VisualizerPayload {
  readonly snapshot: ProgressSnapshot;
  readonly taskLayout: TaskGraphLayout;
  readonly unitLayout: UnitGraphLayout;
}

const PIPELINE_STAGES: readonly { readonly stage: number; readonly shortLabel: string; readonly title: string }[] = Object.freeze([
  { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline' },
  { stage: 1, shortLabel: 'Stage 1', title: 'Architect & Propose' },
  { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze DAG' },
  { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify' },
  { stage: 4, shortLabel: 'Stage 4', title: 'Finalize & Certify' },
]);

const EDGE_COLORS: Readonly<Record<EdgeVisualState, string>> = Object.freeze({
  satisfied: '#10b981',
  active: '#60a5fa',
  blocked: '#a855f7',
  pending: '#475569',
});

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Safely serialize JSON for embedding inside an inline `<script>` tag without
 * risking `</script>` breakout or HTML injection.
 */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

function renderSvgDefs(prefix: string): string {
  const markers = (Object.entries(EDGE_COLORS) as [EdgeVisualState, string][])
    .map(
      ([state, color]) =>
        `<marker id="${prefix}-arrow-${state}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">`
        + `<path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="${color}" />`
        + '</marker>',
    )
    .join('');
  return `<defs>${markers}</defs>`;
}

function resolveRunStatus(snapshot: ProgressSnapshot): RunProcessStatus {
  if (snapshot.runStatus) return snapshot.runStatus;
  if (snapshot.runId === 'waiting') return 'waiting';
  if (snapshot.runId === 'plan-preview') return 'plan-preview';
  if (snapshot.safePoints.some((sp) => sp.name === 'final')) return 'completed';
  return 'running';
}

function getRunStatusPresentation(
  status: RunProcessStatus,
  runPid?: number,
): {
  readonly pillClass: string;
  readonly icon: string;
  readonly label: string;
  readonly titlePrefix: string;
  readonly showBanner: boolean;
  readonly bannerClass: string;
  readonly bannerHeadline: string;
} {
  switch (status) {
    case 'running':
      return {
        pillClass: 'pill-run-running',
        icon: '●',
        label: runPid !== undefined ? `RUNNING · PID ${runPid}` : 'RUNNING',
        titlePrefix: '',
        showBanner: false,
        bannerClass: '',
        bannerHeadline: '',
      };
    case 'completed':
      return {
        pillClass: 'pill-run-completed',
        icon: '✓',
        label: 'COMPLETED',
        titlePrefix: '[DONE] ',
        showBanner: true,
        bannerClass: 'run-banner-completed',
        bannerHeadline: '✓ Migration completed',
      };
    case 'failed':
      return {
        pillClass: 'pill-run-failed',
        icon: '✕',
        label: 'EXITED · FAILED',
        titlePrefix: '[FAILED] ',
        showBanner: true,
        bannerClass: 'run-banner-failed',
        bannerHeadline: '✕ Migration exited with failure',
      };
    case 'stopped':
      return {
        pillClass: 'pill-run-stopped',
        icon: '■',
        label: 'EXITED',
        titlePrefix: '[EXITED] ',
        showBanner: true,
        bannerClass: 'run-banner-stopped',
        bannerHeadline: '■ Migration process exited',
      };
    case 'plan-preview':
      return {
        pillClass: 'pill-run-preview',
        icon: '◎',
        label: 'PLAN PREVIEW',
        titlePrefix: '',
        showBanner: false,
        bannerClass: '',
        bannerHeadline: '',
      };
    case 'waiting':
    default:
      return {
        pillClass: 'pill-run-waiting',
        icon: '○',
        label: 'WAITING',
        titlePrefix: '',
        showBanner: false,
        bannerClass: '',
        bannerHeadline: '',
      };
  }
}

function renderEdgesSvg(
  edges: readonly GraphEdge[],
  prefix: string,
  animateActive = true,
): string {
  return edges
    .map((edge) => {
      const color = EDGE_COLORS[edge.state];
      const dash =
        edge.state === 'active'
          ? ' stroke-dasharray="6 4"'
          : edge.state === 'blocked'
            ? ' stroke-dasharray="4 4"'
            : '';
      const cls = animateActive && edge.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
      return (
        `<path class="${cls}" data-edge-from="${escapeHtml(edge.from)}" data-edge-to="${escapeHtml(edge.to)}" `
        + `data-edge-state="${edge.state}" d="${edge.path}" fill="none" stroke="${color}" `
        + `stroke-width="${edge.state === 'active' ? '2.2' : '1.75'}"${dash} `
        + `marker-end="url(#${prefix}-arrow-${edge.state})" />`
      );
    })
    .join('\n');
}

function renderTaskNodeSvg(node: TaskGraphNode, animateActive = true): string {
  const style = TASK_STATE_STYLES[node.state];
  const title = escapeHtml(truncateText(node.name, 19));
  const idSub = escapeHtml(truncateText(node.taskId, 26));
  const unitTag = escapeHtml(truncateText(node.unitId, 16));
  const metaParts: string[] = [unitTag];
  if (node.estimatedLines !== undefined) metaParts.push(`~${node.estimatedLines}L`);
  if (node.difficulty !== undefined) metaParts.push(node.difficulty);
  const metaLine = metaParts.join(' · ');
  const pulseClass = animateActive && node.state === 'running' ? ' dag-node-running' : '';
  const dashedStroke = node.state === 'blocked' ? ' stroke-dasharray="5 3"' : '';

  return [
    `<g class="dag-node${pulseClass}" data-node-id="${escapeHtml(node.id)}" data-unit-id="${escapeHtml(node.unitId)}" data-state="${node.state}" transform="translate(${node.x},${node.y})" role="button" tabindex="0" aria-label="${escapeHtml(node.taskId)} (${style.label})">`,
    `  <rect class="dag-node-bg" x="0" y="0" width="${node.width}" height="${node.height}" rx="10" ry="10" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"${dashedStroke} />`,
    `  <rect x="0" y="0" width="6" height="${node.height}" rx="3" fill="${style.accent}" />`,
    `  <rect x="${node.width - 84}" y="9" width="74" height="20" rx="10" fill="${style.badgeBg}" />`,
    `  <text x="${node.width - 47}" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">${title}</text>`,
    `  <text x="15" y="43" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${idSub}</text>`,
    `  <text x="15" y="61" font-size="10.5" fill="#cbd5e1">${metaLine}</text>`,
    '</g>',
  ].join('\n');
}

function renderUnitNodeSvg(node: UnitGraphNode, animateActive = true): string {
  const style = UNIT_STATE_STYLES[node.state];
  const title = escapeHtml(truncateText(node.name, 18));
  const sub = escapeHtml(truncateText(node.targetPath ?? node.unitId, 28));
  const pct = node.totalTasks > 0 ? Math.round((node.completedTasks / node.totalTasks) * 100) : 0;
  const barWidth = node.width - 30;
  const fillWidth = Math.round((barWidth * pct) / 100);
  const pulseClass = animateActive && node.state === 'in-progress' ? ' dag-node-running' : '';

  const modeTag = node.executionMode === 'wide-unit' ? 'wide' : 'serial';

  return [
    `<g class="dag-node${pulseClass}" data-node-id="${escapeHtml(node.id)}" data-unit-id="${escapeHtml(node.unitId)}" data-state="${node.state}" transform="translate(${node.x},${node.y})" role="button" tabindex="0" aria-label="${escapeHtml(node.unitId)} (${style.label})">`,
    `  <rect class="dag-node-bg" x="0" y="0" width="${node.width}" height="${node.height}" rx="10" ry="10" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6" />`,
    `  <rect x="0" y="0" width="6" height="${node.height}" rx="3" fill="${style.accent}" />`,
    `  <rect x="${node.width - 92}" y="9" width="82" height="20" rx="10" fill="${style.badgeBg}" />`,
    `  <text x="${node.width - 51}" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">${title}</text>`,
    `  <text x="15" y="42" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${sub}</text>`,
    `  <rect x="15" y="54" width="${barWidth}" height="7" rx="3.5" fill="#0f172a" stroke="#334155" stroke-width="0.7" />`,
    `  <rect x="15" y="54" width="${fillWidth}" height="7" rx="3.5" fill="${style.accent}" />`,
    `  <text x="15" y="74" font-size="10.5" fill="#cbd5e1">${node.completedTasks}/${node.totalTasks} tasks (${pct}%) · ${modeTag}</text>`,
    '</g>',
  ].join('\n');
}

/**
 * Render a left-to-right task or unit dependency graph as an inline `<svg>`.
 */
export function renderGraphSvg(
  layout: TaskGraphLayout | UnitGraphLayout,
  mode: 'tasks' | 'units',
  animateActive = true,
): string {
  const prefix = `aamf-${mode}`;
  const nodesSvg =
    mode === 'tasks'
      ? (layout as TaskGraphLayout).nodes.map((n) => renderTaskNodeSvg(n, animateActive)).join('\n')
      : (layout as UnitGraphLayout).nodes.map((n) => renderUnitNodeSvg(n, animateActive)).join('\n');

  return [
    `<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" role="img" aria-label="Migration ${mode} dependency graph flowing left to right">`,
    renderSvgDefs(prefix),
    `<g class="dag-edges">${renderEdgesSvg(layout.edges, prefix, animateActive)}</g>`,
    `<g class="dag-nodes">${nodesSvg}</g>`,
    '</svg>',
  ].join('\n');
}

function renderLegendHtml(
  order: readonly string[],
  styles: Readonly<Record<string, StateVisualStyle>>,
  counts: Readonly<Record<string, number>>,
): string {
  return order
    .map((state) => {
      const s = styles[state]!;
      const count = counts[state] ?? 0;
      return (
        `<button type="button" class="legend-chip" data-legend-state="${escapeHtml(state)}" title="${escapeHtml(s.description)}">`
        + `<span class="legend-swatch" style="background:${s.accent};border-color:${s.stroke}">${s.symbol}</span>`
        + `<span class="legend-label">${escapeHtml(s.label)}</span>`
        + `<span class="legend-count">${count}</span>`
        + '</button>'
      );
    })
    .join('');
}

function renderStagesStrip(currentStage: number, runStatus: RunProcessStatus = 'running'): string {
  return PIPELINE_STAGES.map((st, idx) => {
    let cls: string;
    let icon: string;
    if (st.stage < currentStage || (runStatus === 'completed' && st.stage <= currentStage)) {
      cls = 'stage-step stage-done';
      icon = '✓';
    } else if (st.stage === currentStage) {
      if (runStatus === 'failed') {
        cls = 'stage-step stage-failed';
        icon = '✕';
      } else if (runStatus === 'stopped') {
        cls = 'stage-step stage-stopped';
        icon = '■';
      } else {
        cls = 'stage-step stage-active';
        icon = '●';
      }
    } else {
      cls = 'stage-step stage-pending';
      icon = `${st.stage}`;
    }
    const arrow = idx < PIPELINE_STAGES.length - 1 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : '';
    return (
      `<div class="${cls}" data-stage="${st.stage}">`
      + `<span class="stage-dot">${icon}</span>`
      + `<span class="stage-meta"><strong>${st.shortLabel}</strong><span>${escapeHtml(st.title)}</span></span>`
      + '</div>'
      + arrow
    );
  }).join('');
}

/**
 * Build the structured visualizer payload containing the snapshot and both
 * precomputed left-to-right layouts.
 */
export function buildVisualizerPayload(snapshot: ProgressSnapshot): VisualizerPayload {
  return {
    snapshot,
    taskLayout: computeTaskGraphLayout(snapshot),
    unitLayout: computeUnitGraphLayout(snapshot),
  };
}

/**
 * Render the complete, self-contained HTML migration visualization dashboard.
 */
export function renderMigrationVisualizerHtml(
  snapshot: ProgressSnapshot,
  options: VisualizerRenderOptions = {},
): string {
  const payload = buildVisualizerPayload(snapshot);
  const { taskLayout, unitLayout } = payload;

  const pct =
    snapshot.tasksTotal > 0
      ? Math.round((snapshot.tasksCompleted / snapshot.tasksTotal) * 100)
      : 0;
  const cachePct = (snapshot.cacheHitRate * 100).toFixed(1);
  const liveMode = Boolean(options.liveEndpoint);
  const runStatus = resolveRunStatus(snapshot);
  const runMeta = getRunStatusPresentation(runStatus, snapshot.runPid);
  const isRunActive = runStatus === 'running';
  const showLiveDot = liveMode && (runStatus === 'running' || runStatus === 'waiting');
  const initialMode: 'tasks' | 'units' =
    taskLayout.nodes.length === 0 && unitLayout.nodes.length > 0 ? 'units' : 'tasks';
  const initialSvg =
    initialMode === 'units'
      ? renderGraphSvg(unitLayout, 'units', isRunActive)
      : taskLayout.nodes.length > 0
        ? renderGraphSvg(taskLayout, 'tasks', isRunActive)
        : `<div class="empty-graph"><h3>Waiting for Migration Plan</h3><p>${escapeHtml(snapshot.stageLabel)} — the left-to-right plan and task graph will appear automatically as soon as Stage 1 proposes units or Stage 2 freezes the executable plan.</p></div>`;

  const unitOptions = snapshot.units
    .map((u) => `<option value="${escapeHtml(u.unitId)}">${escapeHtml(u.name)} (${escapeHtml(u.unitId)})</option>`)
    .join('');

  const safePointsHtml =
    snapshot.safePoints.length > 0
      ? snapshot.safePoints
        .map(
          (sp) =>
            `<span class="safepoint-chip" title="${escapeHtml(sp.recordedAt)}">${escapeHtml(sp.name)} <em>${escapeHtml(sp.kind)}</em></span>`,
        )
        .join('')
      : '<span class="muted">No safe points recorded yet</span>';

  const embeddedConfig = safeJsonForScript({
    ...payload,
    liveEndpoint: options.liveEndpoint ?? null,
    pollEndpoint: options.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(runMeta.titlePrefix)}AAMF Migration Visualizer — ${escapeHtml(snapshot.projectName)}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b1120;
      --panel: #111827;
      --panel-2: #162033;
      --border: #1f2937;
      --border-strong: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
      flex-direction: column;
    }
    header {
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 14px 20px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
    .brand h1 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.01em; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      color: #e2e8f0;
    }
    .pill-mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-weight: 500; }
    .pill-live { background: #064e3b; border-color: #10b981; color: #d1fae5; }
    .pill-watching { background: #1e293b; border-color: #475569; color: #94a3b8; }
    .pill-reconnecting { background: #78350f; border-color: #f59e0b; color: #fef3c7; }
    .pill-static { background: #1e293b; border-color: #475569; color: #cbd5e1; }
    .pill-run-running { background: #064e3b; border-color: #10b981; color: #d1fae5; }
    .pill-run-completed { background: #065f46; border-color: #34d399; color: #ecfdf5; }
    .pill-run-failed { background: #7f1d1d; border-color: #ef4444; color: #fee2e2; }
    .pill-run-stopped { background: #78350f; border-color: #f59e0b; color: #fef3c7; }
    .pill-run-waiting { background: #1e293b; border-color: #475569; color: #cbd5e1; }
    .pill-run-preview { background: #164e63; border-color: #22d3ee; color: #cffafe; }
    .run-status-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 10px 20px;
      font-size: 13px;
      border-bottom: 1px solid var(--border);
    }
    .run-status-banner.visible { display: flex; }
    .run-status-banner.run-banner-failed {
      background: #2f1014;
      border-bottom-color: #dc2626;
      color: #fecaca;
    }
    .run-status-banner.run-banner-stopped {
      background: #2b1d0b;
      border-bottom-color: #d97706;
      color: #fde68a;
    }
    .run-status-banner.run-banner-completed {
      background: #07271f;
      border-bottom-color: #10b981;
      color: #d1fae5;
    }
    .run-banner-main { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
    .run-banner-headline { font-weight: 700; white-space: nowrap; }
    .run-banner-reason {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      opacity: 0.95;
      word-break: break-word;
    }
    .run-banner-time { font-size: 11.5px; opacity: 0.8; white-space: nowrap; }
    .live-dot {
      width: 8px; height: 8px; border-radius: 50%; background: #34d399;
      box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.7);
      animation: pulse-dot 1.8s infinite;
    }
    @keyframes pulse-dot {
      0% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0.7); }
      70% { box-shadow: 0 0 0 7px rgba(52, 211, 153, 0); }
      100% { box-shadow: 0 0 0 0 rgba(52, 211, 153, 0); }
    }
    .header-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }
    .stages-strip {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 10px 20px;
      background: #0e1627;
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
    }
    .stage-step {
      display: flex; align-items: center; gap: 8px;
      padding: 6px 10px; border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--panel);
      white-space: nowrap;
      font-size: 12px;
    }
    .stage-step.stage-done { border-color: #065f46; background: #07271f; }
    .stage-step.stage-active { border-color: #3b82f6; background: #0d2240; box-shadow: 0 0 0 1px rgba(59,130,246,0.35); }
    .stage-step.stage-failed { border-color: #ef4444; background: #381216; box-shadow: 0 0 0 1px rgba(239,68,68,0.35); }
    .stage-step.stage-stopped { border-color: #f59e0b; background: #33220a; box-shadow: 0 0 0 1px rgba(245,158,11,0.35); }
    .stage-dot {
      width: 20px; height: 20px; border-radius: 50%;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 11px; font-weight: 700;
      background: #1e293b; color: #94a3b8;
    }
    .stage-done .stage-dot { background: #065f46; color: #d1fae5; }
    .stage-active .stage-dot { background: #2563eb; color: #eff6ff; }
    .stage-failed .stage-dot { background: #b91c1c; color: #fee2e2; }
    .stage-stopped .stage-dot { background: #b45309; color: #fef3c7; }
    .stage-meta { display: flex; flex-direction: column; line-height: 1.2; }
    .stage-meta strong { font-size: 11px; color: #e2e8f0; }
    .stage-meta span { font-size: 11px; color: var(--muted); }
    .stage-arrow { color: #475569; font-size: 13px; flex-shrink: 0; }
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 12px;
      padding: 12px 20px;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
    }
    .kpi-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 14px;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .kpi-value { font-size: 20px; font-weight: 700; margin-top: 4px; display: flex; align-items: baseline; gap: 8px; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }
    .progress-track {
      height: 6px; background: #1e293b; border-radius: 999px; overflow: hidden; margin-top: 7px;
      display: flex;
    }
    .progress-seg-ok { background: #10b981; transition: width 0.25s ease; }
    .progress-seg-run { background: #3b82f6; transition: width 0.25s ease; }
    .progress-seg-fail { background: #ef4444; transition: width 0.25s ease; }
    .safepoints-bar {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 8px 20px; background: #0d1424; border-bottom: 1px solid var(--border);
      font-size: 12px;
    }
    .safepoints-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 600; }
    .safepoint-chip {
      padding: 2px 8px; border-radius: 6px; background: #172554; border: 1px solid #1e40af;
      color: #dbeafe; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
    }
    .safepoint-chip em { font-style: normal; color: #93c5fd; margin-left: 3px; font-family: inherit; }
    .legend-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 10px 20px;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
    }
    .legend-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .legend-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); font-weight: 700; margin-right: 4px; }
    .legend-chip {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 4px 10px; border-radius: 999px;
      background: var(--panel-2); border: 1px solid var(--border-strong);
      color: #e2e8f0; font-size: 12px; cursor: pointer;
      transition: border-color 0.15s ease, transform 0.1s ease, opacity 0.15s ease;
    }
    .legend-chip:hover { border-color: var(--accent); }
    .legend-chip.active { border-color: #f8fafc; box-shadow: 0 0 0 1px #f8fafc; }
    .legend-chip.dimmed { opacity: 0.45; }
    .legend-swatch {
      width: 18px; height: 18px; border-radius: 50%;
      display: inline-flex; align-items: center; justify-content: center;
      font-size: 10px; font-weight: 700; color: #0b1120; border: 1px solid transparent;
    }
    .legend-count {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px; padding: 1px 6px; border-radius: 999px;
      background: #0f172a; color: #cbd5e1;
    }
    .controls-bar {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      padding: 8px 20px; background: #0e1627; border-bottom: 1px solid var(--border);
    }
    .controls-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tab-btn, .ctrl-btn {
      background: var(--panel-2); color: #e2e8f0;
      border: 1px solid var(--border-strong); border-radius: 7px;
      padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .tab-btn.active { background: #1d4ed8; border-color: #60a5fa; color: #ffffff; }
    .ctrl-btn:hover, .tab-btn:hover { border-color: var(--accent); }
    .ctrl-input, .ctrl-select {
      background: var(--panel); color: #f8fafc;
      border: 1px solid var(--border-strong); border-radius: 7px;
      padding: 5px 10px; font-size: 12px;
    }
    .flow-hint { font-size: 11px; color: var(--muted); font-weight: 600; letter-spacing: 0.02em; }
    main {
      flex: 1;
      display: grid;
      grid-template-columns: 1fr 420px;
      min-height: 480px;
    }
    main.inspector-expanded {
      grid-template-columns: 1fr 680px;
    }
    @media (max-width: 1080px) {
      main, main.inspector-expanded { grid-template-columns: 1fr; }
      aside.inspector { border-left: none; border-top: 1px solid var(--border); }
    }
    .canvas-wrap {
      position: relative;
      min-width: 0;
      overflow: hidden;
      background-color: #09101f;
      background-image: radial-gradient(#1e293b 1px, transparent 1px);
      background-size: 22px 22px;
      cursor: grab;
      min-height: 520px;
    }
    .canvas-wrap.dragging { cursor: grabbing; }
    .canvas-stage {
      width: 100%;
      height: 100%;
      position: relative;
    }
    .dag-svg { display: block; width: 100%; height: 100%; user-select: none; }
    .dag-edge-hidden { display: none; }
    .dag-node { cursor: pointer; transition: opacity 0.15s ease; }
    .dag-node:hover .dag-node-bg { filter: brightness(1.18); stroke-width: 2.3; }
    .dag-node.selected .dag-node-bg { stroke: #f8fafc; stroke-width: 2.6; filter: drop-shadow(0 0 8px rgba(248,250,252,0.28)); }
    .dag-node.dimmed { opacity: 0.22; }
    .dag-edge { transition: opacity 0.15s ease; }
    .dag-edge.dimmed { opacity: 0.12; }
    .dag-edge.highlighted { stroke-width: 2.8; opacity: 1; }
    @keyframes dash-flow {
      to { stroke-dashoffset: -20; }
    }
    .dag-edge-active { animation: dash-flow 0.9s linear infinite; }
    @keyframes running-glow {
      0%, 100% { filter: drop-shadow(0 0 2px rgba(96, 165, 250, 0.35)); }
      50% { filter: drop-shadow(0 0 9px rgba(96, 165, 250, 0.8)); }
    }
    .dag-node-running .dag-node-bg { animation: running-glow 2s ease-in-out infinite; }
    .empty-graph {
      max-width: 480px; margin: 90px auto; text-align: center;
      padding: 24px; border-radius: 12px;
      background: var(--panel); border: 1px dashed var(--border-strong);
    }
    .empty-graph h3 { margin: 0 0 8px 0; font-size: 16px; }
    .empty-graph p { margin: 0; font-size: 13px; color: var(--muted); line-height: 1.5; }
    aside.inspector {
      background: var(--panel);
      border-left: 1px solid var(--border);
      padding: 16px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .inspector h2 { margin: 0; font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .inspector-empty { font-size: 13px; color: var(--muted); line-height: 1.5; }
    .detail-title { font-size: 16px; font-weight: 700; margin: 0 0 4px 0; word-break: break-word; }
    .detail-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); word-break: break-all; }
    .detail-badge {
      display: inline-flex; align-items: center; gap: 5px;
      margin-top: 8px; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
    }
    .detail-kv { display: grid; grid-template-columns: auto 1fr; gap: 6px 12px; font-size: 12px; margin-top: 10px; }
    .detail-kv dt { color: var(--muted); }
    .detail-kv dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-word; }
    .dep-section h3 { margin: 0 0 6px 0; font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .dep-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .dep-chip {
      background: var(--panel-2); border: 1px solid var(--border-strong); color: #e2e8f0;
      border-radius: 6px; padding: 3px 8px; font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer;
    }
    .dep-chip:hover { border-color: var(--accent); }
    .error-box {
      background: #381216; border: 1px solid #ef4444; color: #fecaca;
      border-radius: 8px; padding: 10px; font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: pre-wrap; word-break: break-word;
    }
    .inspector-head {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
    }
    .inspector-tabs {
      display: flex; gap: 6px; border-bottom: 1px solid var(--border); padding-bottom: 8px;
    }
    .itab-btn {
      background: var(--panel-2); color: var(--muted);
      border: 1px solid var(--border); border-radius: 6px;
      padding: 4px 10px; font-size: 11.5px; font-weight: 600; cursor: pointer;
    }
    .itab-btn.active { background: #1d4ed8; border-color: #60a5fa; color: #ffffff; }
    .log-controls {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 8px;
    }
    .log-console {
      margin: 0; padding: 10px; border-radius: 8px;
      background: #060b16; border: 1px solid var(--border-strong);
      color: #e2e8f0; font-size: 11.5px; line-height: 1.45;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      max-height: 360px; overflow: auto;
      white-space: pre-wrap; word-break: break-word;
    }
    .timeline-list {
      display: flex; flex-direction: column; gap: 4px;
      max-height: 220px; overflow-y: auto;
      background: #060b16; border: 1px solid var(--border); border-radius: 8px; padding: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
    }
    .log-row { display: flex; gap: 6px; line-height: 1.35; }
    .log-ts { color: #64748b; flex-shrink: 0; }
    .log-lvl-info { color: #60a5fa; flex-shrink: 0; }
    .log-lvl-warn { color: #fbbf24; flex-shrink: 0; }
    .log-lvl-error { color: #f87171; flex-shrink: 0; }
    .log-lvl-debug { color: #94a3b8; flex-shrink: 0; }
    .log-msg { color: #e2e8f0; word-break: break-word; }
    .card-item {
      background: var(--panel-2); border: 1px solid var(--border-strong);
      border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 5px;
      font-size: 12px;
    }
    .card-item-head {
      display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
    }
    .card-meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .mini-badge {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600;
    }
    .mini-ok { background: #065f46; color: #d1fae5; }
    .mini-run { background: #1d4ed8; color: #dbeafe; }
    .mini-fail { background: #991b1b; color: #fee2e2; }
    .finding-row {
      background: #0c1424; border-left: 3px solid #f59e0b; padding: 6px 8px; border-radius: 4px;
      font-size: 11.5px; line-height: 1.4;
    }
    .finding-row.sev-critical { border-left-color: #ef4444; }
    .path-list {
      margin: 4px 0 0 0; padding-left: 16px; font-size: 11.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd5e1;
    }
    .activity-drawer {
      display: none; background: #0a101d; border-top: 1px solid var(--border-strong);
      padding: 10px 20px;
    }
    .activity-drawer.open { display: block; }
    .activity-head {
      display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px;
    }
    .muted { color: var(--muted); }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <h1 id="project-name">${escapeHtml(snapshot.projectName)}</h1>
      <span class="pill pill-mono" id="run-id">run: ${escapeHtml(snapshot.runId)}</span>
      <span class="pill" id="stage-label">${escapeHtml(snapshot.stageLabel)}</span>
      <span class="pill ${runMeta.pillClass}" id="run-status-pill" data-run-status="${escapeHtml(runStatus)}">
        ${isRunActive ? '<span class="live-dot" id="run-status-dot"></span>' : `<span id="run-status-icon">${runMeta.icon}</span>`}<span id="run-status-text">${escapeHtml(runMeta.label)}</span>
      </span>
      <span class="pill ${liveMode ? (showLiveDot ? 'pill-live' : 'pill-watching') : 'pill-static'}" id="connection-pill">
        ${showLiveDot ? '<span class="live-dot" id="live-dot"></span>' : ''}<span id="connection-text">${liveMode ? 'LIVE' : 'STATIC SNAPSHOT'}</span>
      </span>
    </div>
    <div class="header-meta">
      <span id="wall-time">Wall time: ${escapeHtml(formatDuration(snapshot.wallTimeMs))}</span>
      <span>·</span>
      <span id="updated-at">Updated: ${escapeHtml(snapshot.updatedAt)}</span>
    </div>
  </header>

  <section class="run-status-banner${runMeta.showBanner ? ` visible ${runMeta.bannerClass}` : ''}" id="run-status-banner" role="status" aria-live="polite">
    <div class="run-banner-main">
      <span class="run-banner-headline" id="run-banner-headline">${escapeHtml(runMeta.bannerHeadline)}</span>
      <span class="run-banner-reason" id="run-banner-reason">${escapeHtml(snapshot.runStatusReason ?? '')}</span>
    </div>
    <span class="run-banner-time" id="run-banner-time">${runMeta.showBanner ? `Last activity: ${escapeHtml(snapshot.updatedAt)}` : ''}</span>
  </section>

  <section class="stages-strip" id="stages-strip" aria-label="Migration pipeline stages">
    ${renderStagesStrip(snapshot.currentStage, runStatus)}
  </section>

  <section class="kpi-grid" aria-label="Migration telemetry">
    <div class="kpi-card">
      <div class="kpi-label">Tasks Progress</div>
      <div class="kpi-value"><span id="kpi-tasks">${snapshot.tasksCompleted} / ${snapshot.tasksTotal}</span> <span class="kpi-sub" id="kpi-tasks-pct">(${pct}%)</span></div>
      <div class="progress-track" aria-hidden="true">
        <div class="progress-seg-ok" id="bar-ok" style="width:${snapshot.tasksTotal > 0 ? (snapshot.tasksCompleted / snapshot.tasksTotal) * 100 : 0}%"></div>
        <div class="progress-seg-run" id="bar-run" style="width:${snapshot.tasksTotal > 0 ? (snapshot.tasksRunning / snapshot.tasksTotal) * 100 : 0}%"></div>
        <div class="progress-seg-fail" id="bar-fail" style="width:${snapshot.tasksTotal > 0 ? (snapshot.tasksFailed / snapshot.tasksTotal) * 100 : 0}%"></div>
      </div>
      <div class="kpi-sub" id="kpi-tasks-detail">running: ${snapshot.tasksRunning} · failed: ${snapshot.tasksFailed} · ready: ${taskLayout.stateCounts.ready}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Compilation Units</div>
      <div class="kpi-value"><span id="kpi-units">${snapshot.unitsCertified} / ${snapshot.unitsTotal}</span> <span class="kpi-sub">certified</span></div>
      <div class="kpi-sub" id="kpi-units-detail">provisional: ${snapshot.unitsProvisional} · in-progress: ${unitLayout.stateCounts['in-progress']} · failed: ${unitLayout.stateCounts.failed}</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Cost &amp; Prompt Cache</div>
      <div class="kpi-value"><span id="kpi-cost">${escapeHtml(formatCostUsd(snapshot.costUsd))}</span></div>
      <div class="kpi-sub" id="kpi-tokens">${snapshot.invocations} calls · ${cachePct}% cache hit · ${snapshot.inputTokens.toLocaleString()} in / ${snapshot.outputTokens.toLocaleString()} out</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Workers &amp; Merge Queue</div>
      <div class="kpi-value"><span id="kpi-workers">${snapshot.maxWorkers !== undefined ? `${snapshot.activeWorkers} / ${snapshot.maxWorkers}` : snapshot.activeWorkers}</span> <span class="kpi-sub">active workers</span></div>
      <div class="kpi-sub" id="kpi-merge">width: ${snapshot.effectiveParallelWidth} · wait: ${snapshot.mergeQueueWaitMs}ms · rebases: ${snapshot.rebaseRetries}</div>
    </div>
  </section>

  <section class="safepoints-bar" aria-label="Safe points">
    <span class="safepoints-title">Safe Points</span>
    <div id="safepoints-list" style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">${safePointsHtml}</div>
  </section>

  <section class="legend-toolbar" aria-label="State color legend">
    <div class="legend-group" id="legend-container">
      <span class="legend-title">State Legend</span>
      ${renderLegendHtml(TASK_STATE_ORDER, TASK_STATE_STYLES, taskLayout.stateCounts)}
    </div>
    <span class="flow-hint">Flow: Left → Right (Dependencies → Dependents) · Click legend to filter · Click node to inspect</span>
  </section>

  <section class="controls-bar" aria-label="Graph controls">
    <div class="controls-group">
      <button type="button" class="tab-btn active" id="tab-tasks">Task Graph (${taskLayout.nodes.length})</button>
      <button type="button" class="tab-btn" id="tab-units">Unit Graph (${unitLayout.nodes.length})</button>
      <select class="ctrl-select" id="unit-filter" aria-label="Filter by compilation unit">
        <option value="">All compilation units</option>
        ${unitOptions}
      </select>
      <input class="ctrl-input" id="search-input" type="search" placeholder="Search task or unit…" aria-label="Search tasks or units" />
    </div>
    <div class="controls-group">
      <button type="button" class="ctrl-btn" id="toggle-activity" title="Toggle live migration activity log">Activity Log</button>
      <button type="button" class="ctrl-btn active" id="toggle-transitive" title="Hide redundant transitive dependency edges for readability">Direct edges</button>
      <button type="button" class="ctrl-btn" id="zoom-active" title="Center on running, ready, or failed nodes">Focus Active</button>
      <button type="button" class="ctrl-btn" id="zoom-out" title="Zoom out">−</button>
      <span class="pill pill-mono" id="zoom-readout">100%</span>
      <button type="button" class="ctrl-btn" id="zoom-in" title="Zoom in">+</button>
      <button type="button" class="ctrl-btn" id="zoom-fit" title="Fit entire graph in view">Fit All</button>
      <button type="button" class="ctrl-btn" id="zoom-reset">100%</button>
    </div>
  </section>

  <main id="main-grid">
    <div class="canvas-wrap" id="canvas-wrap">
      <div class="canvas-stage" id="canvas-stage">${initialSvg}</div>
    </div>
    <aside class="inspector" id="inspector" aria-label="Node inspector">
      <div class="inspector-head">
        <h2>Node Inspector</h2>
        <button type="button" class="ctrl-btn" id="inspector-expand" title="Widen inspector for reading logs">Expand</button>
      </div>
      <div id="inspector-body" class="inspector-empty">
        Select any task or compilation unit node in the graph to inspect its state, live running agent output, historical logs, gate findings, and dependencies.
      </div>
    </aside>
  </main>

  <section class="activity-drawer" id="activity-drawer" aria-label="Live migration activity log">
    <div class="activity-head">
      <span class="safepoints-title">Live Migration Activity Log (migration.log)</span>
      <button type="button" class="ctrl-btn" id="activity-close">Close</button>
    </div>
    <div class="timeline-list" id="activity-list"><span class="muted">Loading migration log…</span></div>
  </section>

  <script>
  (function () {
    const CONFIG = ${embeddedConfig};
    let current = {
      snapshot: CONFIG.snapshot,
      taskLayout: CONFIG.taskLayout,
      unitLayout: CONFIG.unitLayout,
    };
    let mode = (CONFIG.taskLayout.nodes.length === 0 && CONFIG.unitLayout.nodes.length > 0) ? 'units' : 'tasks';
    let stateFilter = null;
    let unitFilter = '';
    let searchQuery = '';
    let selectedId = null;
    let inspectorTab = 'details';
    let selectedInvocationId = null;
    let rawOutputMode = false;
    let followLiveOutput = true;
    let nodeDetail = null;
    let nodeDetailKey = '';
    let lastNodeDetailJson = '';
    let nodeDetailTimer = null;
    let activityOpen = false;
    let activityTimer = null;
    let hideTransitive = true;
    let scale = 1;
    let panX = 0;
    let panY = 0;
    let hasFittedOnce = false;
    let connectionState = CONFIG.liveEndpoint ? 'live' : 'static';

    function resolveClientRunStatus(s) {
      if (s && s.runStatus) return s.runStatus;
      if (s && s.runId === 'waiting') return 'waiting';
      if (s && s.runId === 'plan-preview') return 'plan-preview';
      if (s && Array.isArray(s.safePoints) && s.safePoints.some((sp) => sp.name === 'final')) return 'completed';
      return 'running';
    }

    function clientRunMeta(status, runPid) {
      if (status === 'running') {
        return {
          pillClass: 'pill-run-running',
          icon: '●',
          label: runPid !== undefined && runPid !== null ? 'RUNNING · PID ' + runPid : 'RUNNING',
          titlePrefix: '',
          showBanner: false,
          bannerClass: '',
          bannerHeadline: '',
        };
      }
      if (status === 'completed') {
        return {
          pillClass: 'pill-run-completed',
          icon: '✓',
          label: 'COMPLETED',
          titlePrefix: '[DONE] ',
          showBanner: true,
          bannerClass: 'run-banner-completed',
          bannerHeadline: '✓ Migration completed',
        };
      }
      if (status === 'failed') {
        return {
          pillClass: 'pill-run-failed',
          icon: '✕',
          label: 'EXITED · FAILED',
          titlePrefix: '[FAILED] ',
          showBanner: true,
          bannerClass: 'run-banner-failed',
          bannerHeadline: '✕ Migration exited with failure',
        };
      }
      if (status === 'stopped') {
        return {
          pillClass: 'pill-run-stopped',
          icon: '■',
          label: 'EXITED',
          titlePrefix: '[EXITED] ',
          showBanner: true,
          bannerClass: 'run-banner-stopped',
          bannerHeadline: '■ Migration process exited',
        };
      }
      if (status === 'plan-preview') {
        return {
          pillClass: 'pill-run-preview',
          icon: '◎',
          label: 'PLAN PREVIEW',
          titlePrefix: '',
          showBanner: false,
          bannerClass: '',
          bannerHeadline: '',
        };
      }
      return {
        pillClass: 'pill-run-waiting',
        icon: '○',
        label: 'WAITING',
        titlePrefix: '',
        showBanner: false,
        bannerClass: '',
        bannerHeadline: '',
      };
    }

    const $ = (id) => document.getElementById(id);
    const canvasWrap = $('canvas-wrap');
    const canvasStage = $('canvas-stage');

    function fmtCost(v) {
      const safe = Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0;
      const truncated = Math.floor((safe + 1e-9) * 100) / 100;
      return '$' + truncated.toFixed(2);
    }

    function esc(str) {
      return String(str)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
    }

    function trunc(str, n) {
      const s = String(str);
      return s.length <= n ? s : s.slice(0, Math.max(1, n - 1)) + '…';
    }

    function fmtDuration(ms) {
      const total = Math.max(0, Math.floor(ms / 1000));
      const h = Math.floor(total / 3600);
      const m = Math.floor((total % 3600) / 60);
      const s = total % 60;
      if (h > 0) return h + 'h ' + m + 'm ' + s + 's';
      if (m > 0) return m + 'm ' + s + 's';
      return (Math.max(0, ms) / 1000).toFixed(1) + 's';
    }

    function activeLayout() {
      return mode === 'tasks' ? current.taskLayout : current.unitLayout;
    }

    function activeStyles() {
      return mode === 'tasks' ? CONFIG.taskStyles : CONFIG.unitStyles;
    }

    function activeOrder() {
      return mode === 'tasks' ? CONFIG.taskOrder : CONFIG.unitOrder;
    }

    function applyTransform() {
      const vp = $('dag-viewport');
      if (vp) {
        vp.setAttribute('transform', 'translate(' + panX + ',' + panY + ') scale(' + scale + ')');
      }
      $('zoom-readout').textContent = Math.round(scale * 100) + '%';
    }

    function fitNodes(nodes, minScale, maxScale) {
      if (!nodes || nodes.length === 0) return;
      const rect = canvasWrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        if (n.x < minX) minX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.x + n.width > maxX) maxX = n.x + n.width;
        if (n.y + n.height > maxY) maxY = n.y + n.height;
      }
      const bw = Math.max(1, maxX - minX);
      const bh = Math.max(1, maxY - minY);
      const pad = 32;
      const s = Math.min(maxScale, (rect.width - pad * 2) / bw, (rect.height - pad * 2) / bh);
      scale = Math.max(minScale, Math.min(maxScale, s));
      panX = Math.round((rect.width - bw * scale) / 2 - minX * scale);
      panY = Math.round((rect.height - bh * scale) / 2 - minY * scale);
      applyTransform();
    }

    function fitToView() {
      const layout = activeLayout();
      if (!layout || layout.nodes.length === 0) return;
      fitNodes(layout.nodes, 0.03, 1.1);
    }

    function focusActive() {
      const layout = activeLayout();
      if (!layout || layout.nodes.length === 0) return;
      const activeStates = new Set(['running', 'in-progress', 'failed', 'ready']);
      let targets = layout.nodes.filter((n) => activeStates.has(n.state));
      if (targets.length === 0) {
        targets = layout.nodes.filter((n) => n.column <= 2);
      }
      if (targets.length === 0) targets = layout.nodes;
      // Include immediate neighbors of active targets for left-to-right context
      const byId = new Map(layout.nodes.map((n) => [n.id, n]));
      const expanded = new Map(targets.map((n) => [n.id, n]));
      for (const n of targets) {
        for (const d of n.dependsOn) {
          const dep = byId.get(d);
          if (dep && n.column - dep.column <= 2) expanded.set(dep.id, dep);
        }
        for (const d of n.dependents) {
          const dep = byId.get(d);
          if (dep && dep.column - n.column <= 2) expanded.set(dep.id, dep);
        }
      }
      fitNodes(Array.from(expanded.values()), 0.32, 1.0);
    }

    function initialFit() {
      const layout = activeLayout();
      if (!layout || layout.nodes.length === 0) return;
      const rect = canvasWrap.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const fullScale = Math.min((rect.width - 48) / layout.width, (rect.height - 48) / layout.height);
      if (fullScale < 0.25) {
        focusActive();
      } else {
        fitToView();
      }
    }

    function collectChain(layout, rootId) {
      const byId = new Map(layout.nodes.map((n) => [n.id, n]));
      const related = new Set([rootId]);
      const walkUp = (id) => {
        const n = byId.get(id);
        if (!n) return;
        for (const d of n.dependsOn) {
          if (!related.has(d)) { related.add(d); walkUp(d); }
        }
      };
      const walkDown = (id) => {
        const n = byId.get(id);
        if (!n) return;
        for (const d of n.dependents) {
          if (!related.has(d)) { related.add(d); walkDown(d); }
        }
      };
      walkUp(rootId);
      walkDown(rootId);
      return related;
    }

    function renderSvgClient(layout) {
      if (!layout || layout.nodes.length === 0) {
        return '<div class="empty-graph"><h3>Waiting for ' + (mode === 'tasks' ? 'Task' : 'Unit') + ' DAG</h3><p>' + esc(current.snapshot.stageLabel) + ' — the left-to-right graph will appear automatically once Stage 2 freezes the plan.</p></div>';
      }
      const prefix = 'aamf-' + mode;
      const markers = Object.entries(CONFIG.edgeColors).map(([st, col]) =>
        '<marker id="' + prefix + '-arrow-' + st + '" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 1 1.5 L 8.5 5 L 1 8.5 z" fill="' + col + '" /></marker>'
      ).join('');
      const isRunActive = resolveClientRunStatus(current.snapshot) === 'running';
      const edges = layout.edges.map((e) => {
        const col = CONFIG.edgeColors[e.state] || '#475569';
        const dash = e.state === 'active' ? ' stroke-dasharray="6 4"' : e.state === 'blocked' ? ' stroke-dasharray="4 4"' : '';
        const hiddenCls = hideTransitive && e.transitive ? ' dag-edge-hidden' : '';
        const cls = (isRunActive && e.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge') + hiddenCls;
        return '<path class="' + cls + '" data-edge-from="' + esc(e.from) + '" data-edge-to="' + esc(e.to) + '" data-edge-state="' + e.state + '" data-transitive="' + (e.transitive ? '1' : '0') + '" d="' + e.path + '" fill="none" stroke="' + col + '" stroke-width="' + (e.state === 'active' ? '2.2' : '1.75') + '"' + dash + ' marker-end="url(#' + prefix + '-arrow-' + e.state + ')" />';
      }).join('');
      const styles = activeStyles();
      const nodes = layout.nodes.map((n) => {
        const st = styles[n.state];
        if (mode === 'tasks') {
          const meta = [trunc(n.unitId, 16)];
          if (n.estimatedLines !== undefined) meta.push('~' + n.estimatedLines + 'L');
          if (n.difficulty !== undefined) meta.push(n.difficulty);
          const pulse = isRunActive && n.state === 'running' ? ' dag-node-running' : '';
          const dash = n.state === 'blocked' ? ' stroke-dasharray="5 3"' : '';
          return '<g class="dag-node' + pulse + '" data-node-id="' + esc(n.id) + '" data-unit-id="' + esc(n.unitId) + '" data-state="' + n.state + '" transform="translate(' + n.x + ',' + n.y + ')" role="button" tabindex="0">'
            + '<rect class="dag-node-bg" x="0" y="0" width="' + n.width + '" height="' + n.height + '" rx="10" ry="10" fill="' + st.fill + '" stroke="' + st.stroke + '" stroke-width="1.6"' + dash + ' />'
            + '<rect x="0" y="0" width="6" height="' + n.height + '" rx="3" fill="' + st.accent + '" />'
            + '<rect x="' + (n.width - 84) + '" y="9" width="74" height="20" rx="10" fill="' + st.badgeBg + '" />'
            + '<text x="' + (n.width - 47) + '" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + st.badgeText + '">' + st.symbol + ' ' + esc(st.label) + '</text>'
            + '<text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">' + esc(trunc(n.name, 19)) + '</text>'
            + '<text x="15" y="43" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(trunc(n.taskId, 26)) + '</text>'
            + '<text x="15" y="61" font-size="10.5" fill="#cbd5e1">' + esc(meta.join(' · ')) + '</text>'
            + '</g>';
        }
        const pct = n.totalTasks > 0 ? Math.round((n.completedTasks / n.totalTasks) * 100) : 0;
        const barW = n.width - 30;
        const fillW = Math.round((barW * pct) / 100);
        const pulse = isRunActive && n.state === 'in-progress' ? ' dag-node-running' : '';
        return '<g class="dag-node' + pulse + '" data-node-id="' + esc(n.id) + '" data-unit-id="' + esc(n.unitId) + '" data-state="' + n.state + '" transform="translate(' + n.x + ',' + n.y + ')" role="button" tabindex="0">'
          + '<rect class="dag-node-bg" x="0" y="0" width="' + n.width + '" height="' + n.height + '" rx="10" ry="10" fill="' + st.fill + '" stroke="' + st.stroke + '" stroke-width="1.6" />'
          + '<rect x="0" y="0" width="6" height="' + n.height + '" rx="3" fill="' + st.accent + '" />'
          + '<rect x="' + (n.width - 92) + '" y="9" width="82" height="20" rx="10" fill="' + st.badgeBg + '" />'
          + '<text x="' + (n.width - 51) + '" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + st.badgeText + '">' + st.symbol + ' ' + esc(st.label) + '</text>'
          + '<text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">' + esc(trunc(n.name, 18)) + '</text>'
          + '<text x="15" y="42" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(trunc(n.targetPath || n.unitId, 28)) + '</text>'
          + '<rect x="15" y="54" width="' + barW + '" height="7" rx="3.5" fill="#0f172a" stroke="#334155" stroke-width="0.7" />'
          + '<rect x="15" y="54" width="' + fillW + '" height="7" rx="3.5" fill="' + st.accent + '" />'
          + '<text x="15" y="74" font-size="10.5" fill="#cbd5e1">' + n.completedTasks + '/' + n.totalTasks + ' tasks (' + pct + '%) · ' + (n.executionMode === 'wide-unit' ? 'wide' : 'serial') + '</text>'
          + '</g>';
      }).join('');
      return '<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">'
        + '<defs>' + markers + '</defs>'
        + '<g id="dag-viewport" transform="translate(' + panX + ',' + panY + ') scale(' + scale + ')">'
        + '<g class="dag-edges">' + edges + '</g>'
        + '<g class="dag-nodes">' + nodes + '</g>'
        + '</g>'
        + '</svg>';
    }

    function applyHighlights() {
      const layout = activeLayout();
      const q = searchQuery.trim().toLowerCase();
      const chain = selectedId ? collectChain(layout, selectedId) : null;
      const visible = new Set();

      for (const n of layout.nodes) {
        const matchesState = !stateFilter || n.state === stateFilter;
        const matchesUnit = !unitFilter || n.unitId === unitFilter;
        const matchesSearch = !q || n.id.toLowerCase().includes(q) || n.name.toLowerCase().includes(q) || n.unitId.toLowerCase().includes(q);
        const matchesChain = !chain || chain.has(n.id);
        if (matchesState && matchesUnit && matchesSearch && matchesChain) {
          visible.add(n.id);
        }
      }

      const filtering = Boolean(stateFilter || unitFilter || q || chain);
      canvasStage.querySelectorAll('.dag-node').forEach((el) => {
        const id = el.getAttribute('data-node-id');
        el.classList.toggle('selected', id === selectedId);
        el.classList.toggle('dimmed', filtering && !visible.has(id));
      });
      canvasStage.querySelectorAll('.dag-edge').forEach((el) => {
        const from = el.getAttribute('data-edge-from');
        const to = el.getAttribute('data-edge-to');
        const isTrans = el.getAttribute('data-transitive') === '1';
        const both = visible.has(from) && visible.has(to);
        const directSelected = selectedId && (from === selectedId || to === selectedId);
        el.classList.toggle('dag-edge-hidden', hideTransitive && isTrans && !directSelected);
        el.classList.toggle('dimmed', filtering && !both);
        el.classList.toggle('highlighted', Boolean(chain && both));
      });
    }

    function stopNodeDetailPoll() {
      if (nodeDetailTimer) {
        clearInterval(nodeDetailTimer);
        nodeDetailTimer = null;
      }
    }

    async function fetchNodeDetail(forMode, forId, invId) {
      if (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint) return;
      const key = forMode + ':' + forId;
      const qs = invId ? '?invocation=' + encodeURIComponent(invId) : '';
      try {
        const res = await fetch('/api/node/' + forMode + '/' + encodeURIComponent(forId) + qs, { cache: 'no-store' });
        if (!res.ok) return;
        const rawJson = await res.text();
        if (selectedId !== forId || mode !== forMode) return;
        if (rawJson === lastNodeDetailJson && nodeDetailKey === key) return;
        lastNodeDetailJson = rawJson;
        const data = JSON.parse(rawJson);
        nodeDetail = data;
        nodeDetailKey = key;
        if (!selectedInvocationId && data.selectedInvocationId) {
          selectedInvocationId = data.selectedInvocationId;
        }
        renderInspector();
      } catch {
        // Ignore transient fetch errors
      }
    }

    function ensureNodeDetailLoaded() {
      stopNodeDetailPoll();
      if (!selectedId) {
        nodeDetail = null;
        nodeDetailKey = '';
        lastNodeDetailJson = '';
        selectedInvocationId = null;
        return;
      }
      const key = mode + ':' + selectedId;
      if (nodeDetailKey !== key) {
        nodeDetail = null;
        nodeDetailKey = key;
        lastNodeDetailJson = '';
        selectedInvocationId = null;
      }
      const forMode = mode;
      const forId = selectedId;
      void fetchNodeDetail(forMode, forId, selectedInvocationId);
      if (CONFIG.liveEndpoint || CONFIG.pollEndpoint) {
        nodeDetailTimer = setInterval(() => {
          if (selectedId !== forId || mode !== forMode) {
            stopNodeDetailPoll();
            return;
          }
          if (resolveClientRunStatus(current.snapshot) !== 'running') {
            return;
          }
          const node = activeLayout().nodes.find((n) => n.id === forId);
          const hasLiveInv = Boolean(nodeDetail && nodeDetail.invocations && nodeDetail.invocations.some((i) => i.status === 'running'));
          if (hasLiveInv || (node && (node.state === 'running' || node.state === 'in-progress'))) {
            void fetchNodeDetail(forMode, forId, selectedInvocationId);
          }
        }, 1500);
      }
    }

    function renderLogRows(items) {
      if (!items || items.length === 0) {
        return '<span class="muted">No matching runtime log entries yet.</span>';
      }
      return items.map((item) => {
        const ts = item.timestamp ? item.timestamp.slice(11, 19) : '';
        const lvl = (item.level || 'info').toLowerCase();
        return '<div class="log-row">'
          + '<span class="log-ts">' + esc(ts) + '</span>'
          + '<span class="log-lvl-' + esc(lvl) + '">' + esc(lvl.toUpperCase().padEnd(5)) + '</span>'
          + '<span class="log-msg">' + esc(item.message) + '</span>'
          + '</div>';
      }).join('');
    }

    function renderInspector() {
      const body = $('inspector-body');
      const layout = activeLayout();
      const node = selectedId ? layout.nodes.find((n) => n.id === selectedId) : null;
      if (!node) {
        body.className = 'inspector-empty';
        body.textContent = 'Select any task or compilation unit node in the graph to inspect its state, live running agent output, historical logs, gate findings, and dependencies.';
        return;
      }
      const prevConsole = $('agent-output-console');
      const prevScrollTop = prevConsole ? prevConsole.scrollTop : 0;

      body.className = '';
      const st = activeStyles()[node.state];
      const detail = nodeDetail && nodeDetail.nodeId === node.id && nodeDetail.mode === mode ? nodeDetail : null;
      const invCount = detail ? detail.invocations.length : 0;
      const gateCount = detail ? detail.gates.length + detail.attempts.length : 0;
      const runIsLive = resolveClientRunStatus(current.snapshot) === 'running';
      const hasLiveInv = Boolean(runIsLive && detail && detail.invocations.some((i) => i.status === 'running'));

      const headerHtml = '<div>'
        + '<h3 class="detail-title">' + esc(node.name) + '</h3>'
        + '<div class="detail-id">' + esc(node.id) + '</div>'
        + '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
        + '<div class="detail-badge" style="background:' + st.badgeBg + ';color:' + st.badgeText + '">' + st.symbol + ' ' + esc(st.label) + '</div>'
        + (hasLiveInv ? '<span class="mini-badge mini-run">● AGENT STREAMING</span>' : '')
        + '</div>'
        + '</div>'
        + '<div class="inspector-tabs">'
        + '<button type="button" class="itab-btn' + (inspectorTab === 'details' ? ' active' : '') + '" data-itab="details">Details</button>'
        + '<button type="button" class="itab-btn' + (inspectorTab === 'output' ? ' active' : '') + '" data-itab="output">Output &amp; Logs' + (invCount > 0 ? ' (' + invCount + ')' : '') + '</button>'
        + '<button type="button" class="itab-btn' + (inspectorTab === 'gates' ? ' active' : '') + '" data-itab="gates">Attempts &amp; Gates' + (gateCount > 0 ? ' (' + gateCount + ')' : '') + '</button>'
        + '</div>';

      let tabBodyHtml = '';
      if (inspectorTab === 'details') {
        const depsHtml = node.dependsOn.length > 0
          ? node.dependsOn.map((d) => '<button type="button" class="dep-chip" data-jump-id="' + esc(d) + '">' + esc(d) + '</button>').join('')
          : '<span class="muted">None (root)</span>';
        const dependentsHtml = node.dependents.length > 0
          ? node.dependents.map((d) => '<button type="button" class="dep-chip" data-jump-id="' + esc(d) + '">' + esc(d) + '</button>').join('')
          : '<span class="muted">None (leaf)</span>';

        const modeLabel = (m) => m === 'wide-unit' ? 'Wide-Unit (parallel leaves)' : 'Sequential (1 worker/unit)';
        const kvRows = mode === 'tasks'
          ? '<dt>Unit</dt><dd>' + esc(node.unitName) + ' (' + esc(node.unitId) + ')</dd>'
            + '<dt>Unit Mode</dt><dd>' + esc(modeLabel(node.unitExecutionMode)) + '</dd>'
            + '<dt>Column</dt><dd>Layer ' + (node.column + 1) + ' of ' + layout.columnCount + '</dd>'
            + (node.difficulty ? '<dt>Difficulty</dt><dd>' + esc(node.difficulty) + '</dd>' : '')
            + (node.estimatedLines !== undefined ? '<dt>Est. Lines</dt><dd>' + node.estimatedLines + '</dd>' : '')
            + (node.waitReason ? '<dt>Schedule</dt><dd>' + esc(node.waitReason) + '</dd>' : '')
          : '<dt>Target Path</dt><dd>' + esc(node.targetPath || node.unitId) + '</dd>'
            + '<dt>Mode</dt><dd>' + esc(modeLabel(node.executionMode)) + '</dd>'
            + '<dt>Column</dt><dd>Layer ' + (node.column + 1) + ' of ' + layout.columnCount + '</dd>'
            + '<dt>Tasks</dt><dd>' + node.completedTasks + ' / ' + node.totalTasks + '</dd>';

        const planMeta = detail && detail.plan ? detail.plan : null;
        const planHtml = planMeta
          ? (planMeta.description ? '<div class="dep-section"><h3>Description</h3><div style="font-size:12px;line-height:1.45;color:#cbd5e1">' + esc(planMeta.description) + '</div></div>' : '')
            + (planMeta.sourceFiles && planMeta.sourceFiles.length > 0
              ? '<div class="dep-section"><h3>Source Files (' + planMeta.sourceFiles.length + ')</h3><ul class="path-list">' + planMeta.sourceFiles.slice(0, 12).map((p) => '<li>' + esc(p) + '</li>').join('') + (planMeta.sourceFiles.length > 12 ? '<li class="muted">+' + (planMeta.sourceFiles.length - 12) + ' more</li>' : '') + '</ul></div>'
              : '')
            + (planMeta.ownedPaths && planMeta.ownedPaths.length > 0
              ? '<div class="dep-section"><h3>Target Owned Paths</h3><ul class="path-list">' + planMeta.ownedPaths.map((p) => '<li>' + esc(p) + '</li>').join('') + '</ul></div>'
              : '')
          : '';

        const errHtml = node.lastError
          ? '<div class="dep-section"><h3>Last Error</h3><div class="error-box">' + esc(node.lastError) + '</div></div>'
          : '';

        tabBodyHtml = '<dl class="detail-kv">' + kvRows + '</dl>'
          + planHtml
          + '<div class="dep-section"><h3>Depends On (' + node.dependsOn.length + ')</h3><div class="dep-list">' + depsHtml + '</div></div>'
          + '<div class="dep-section"><h3>Dependents (' + node.dependents.length + ')</h3><div class="dep-list">' + dependentsHtml + '</div></div>'
          + errHtml;
      } else if (inspectorTab === 'output') {
        if (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint) {
          tabBodyHtml = '<div class="inspector-empty">Live &amp; historical agent logs require the visualization server (<code>aamf visualize</code> or <code>aamf run --visualize</code>).</div>';
        } else if (!detail) {
          tabBodyHtml = '<div class="inspector-empty">Loading agent output and logs…</div>';
        } else {
          const invOpts = detail.invocations.map((inv) => {
            const sym = inv.status === 'running' ? '● LIVE' : inv.status === 'ok' ? '✓' : '✕';
            const dur = inv.durationMs ? ' · ' + fmtDuration(inv.durationMs) : '';
            const cost = inv.costUsd > 0 ? ' · ' + fmtCost(inv.costUsd) : '';
            const logMark = inv.hasLogFile ? '' : ' (metadata only)';
            return '<option value="' + esc(inv.id) + '"' + (inv.id === (selectedInvocationId || detail.selectedInvocationId) ? ' selected' : '') + '>'
              + esc(sym + ' ' + inv.role + ' #' + inv.attempt + ' [' + inv.model + ']' + dur + cost + logMark)
              + '</option>';
          }).join('');

          const chosenInv = detail.invocations.find((i) => i.id === (selectedInvocationId || detail.selectedInvocationId));
          const outputText = rawOutputMode ? detail.outputRaw : detail.outputFormatted;
          let consoleContent = outputText;
          if (!consoleContent) {
            const latestCmdOut = [...detail.attempts].reverse().find((a) => a.commandOutput);
            if (chosenInv && !chosenInv.hasLogFile) {
              consoleContent = 'No raw stdout log file recorded for this invocation (run started before live agent log streaming was enabled).\\n'
                + (chosenInv.error ? '\\nInvocation error: ' + chosenInv.error + '\\n' : '')
                + (latestCmdOut ? '\\n--- Latest Gate Command Output ---\\n' + latestCmdOut.commandOutput : '');
            } else if (chosenInv && chosenInv.status === 'running') {
              consoleContent = 'Agent is running — waiting for output chunks…';
            } else {
              consoleContent = 'No agent invocations have started for this node yet.';
            }
          }

          tabBodyHtml = '<div class="dep-section"><h3>Agent Output</h3>'
            + (detail.invocations.length > 0
              ? '<div class="log-controls">'
                + '<select class="ctrl-select" id="inv-select" style="flex:1;min-width:160px">' + invOpts + '</select>'
                + '<button type="button" class="ctrl-btn" id="toggle-raw">' + (rawOutputMode ? 'Formatted' : 'Raw') + '</button>'
                + '<label style="font-size:11px;color:var(--muted);display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="toggle-follow"' + (followLiveOutput ? ' checked' : '') + ' /> Follow</label>'
                + '</div>'
              : '')
            + '<pre class="log-console" id="agent-output-console">' + esc(consoleContent) + '</pre>'
            + (detail.outputTruncated ? '<div class="card-meta" style="margin-top:4px">Showing latest 64 KB of output.</div>' : '')
            + '</div>'
            + '<div class="dep-section"><h3>Task Timeline (migration.log)</h3><div class="timeline-list">' + renderLogRows(detail.logs) + '</div></div>';
        }
      } else {
        if (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint) {
          tabBodyHtml = '<div class="inspector-empty">Historical attempts and gate results require the visualization server.</div>';
        } else if (!detail) {
          tabBodyHtml = '<div class="inspector-empty">Loading invocations, attempts, and gates…</div>';
        } else {
          const invCards = detail.invocations.length > 0
            ? detail.invocations.map((inv) => {
                const badgeCls = inv.status === 'ok' ? 'mini-ok' : inv.status === 'running' ? 'mini-run' : 'mini-fail';
                return '<div class="card-item">'
                  + '<div class="card-item-head"><strong>' + esc(inv.role) + ' #' + inv.attempt + '</strong><span class="mini-badge ' + badgeCls + '">' + esc(inv.status) + '</span></div>'
                  + '<div class="card-meta">' + esc(inv.model) + (inv.durationMs ? ' · ' + fmtDuration(inv.durationMs) : '') + ' · ' + fmtCost(inv.costUsd) + '</div>'
                  + '<div class="card-meta">' + inv.inputTokens.toLocaleString() + ' in (' + inv.cachedTokens.toLocaleString() + ' cached) / ' + inv.outputTokens.toLocaleString() + ' out</div>'
                  + (inv.error ? '<div class="error-box" style="padding:6px;font-size:11px">' + esc(inv.error) + '</div>' : '')
                  + (inv.hasLogFile ? '<div><button type="button" class="dep-chip" data-view-inv="' + esc(inv.id) + '">View Agent Output →</button></div>' : '')
                  + '</div>';
              }).join('')
            : '<div class="muted" style="font-size:12px">No agent invocations recorded yet.</div>';

          const gateCards = detail.gates.length > 0
            ? detail.gates.map((g) => {
                const findingsHtml = g.findings.map((f) =>
                  '<div class="finding-row sev-' + esc(f.severity) + '">'
                  + '<strong>[' + esc(f.severity) + '/' + esc(f.category) + ']</strong> '
                  + (f.filePath ? '<code>' + esc(f.filePath) + (f.line ? ':' + f.line : '') + '</code> — ' : '')
                  + esc(f.message)
                  + (f.suggestedFix ? '<div class="muted" style="margin-top:3px">Fix: ' + esc(f.suggestedFix) + '</div>' : '')
                  + '</div>',
                ).join('');
                return '<div class="card-item">'
                  + '<div class="card-item-head"><strong>' + esc(g.gateName) + '</strong><span class="mini-badge ' + (g.passed ? 'mini-ok' : 'mini-fail') + '">' + (g.passed ? 'PASS' : 'FAIL') + '</span></div>'
                  + '<div class="card-meta">' + esc(g.createdAt) + '</div>'
                  + findingsHtml
                  + '</div>';
              }).join('')
            : '<div class="muted" style="font-size:12px">No verification gate results recorded yet.</div>';

          const attemptCards = detail.attempts.length > 0
            ? detail.attempts.map((a) =>
                '<div class="card-item">'
                + '<div class="card-item-head"><strong>' + esc(a.attemptId) + '</strong><span class="mini-badge ' + (a.status === 'failed' ? 'mini-fail' : 'mini-ok') + '">' + esc(a.status) + '</span></div>'
                + (a.summary ? '<div class="card-meta">' + esc(a.summary) + '</div>' : '')
                + (a.commandOutput ? '<details><summary style="cursor:pointer;font-size:11px;color:var(--accent)">Build/Test Output</summary><pre class="log-console" style="max-height:180px;margin-top:6px">' + esc(a.commandOutput) + '</pre></details>' : '')
                + '</div>',
              ).join('')
            : '';

          tabBodyHtml = '<div class="dep-section"><h3>Invocations (' + detail.invocations.length + ')</h3><div style="display:flex;flex-direction:column;gap:8px">' + invCards + '</div></div>'
            + '<div class="dep-section"><h3>Verification Gates (' + detail.gates.length + ')</h3><div style="display:flex;flex-direction:column;gap:8px">' + gateCards + '</div></div>'
            + (attemptCards ? '<div class="dep-section"><h3>Recorded Attempts (' + detail.attempts.length + ')</h3><div style="display:flex;flex-direction:column;gap:8px">' + attemptCards + '</div></div>' : '');
        }
      }

      body.innerHTML = headerHtml + tabBodyHtml;

      body.querySelectorAll('[data-itab]').forEach((btn) => {
        btn.addEventListener('click', () => {
          inspectorTab = btn.getAttribute('data-itab');
          renderInspector();
        });
      });
      body.querySelectorAll('[data-jump-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          selectedId = btn.getAttribute('data-jump-id');
          applyHighlights();
          ensureNodeDetailLoaded();
          renderInspector();
        });
      });
      body.querySelectorAll('[data-view-inv]').forEach((btn) => {
        btn.addEventListener('click', () => {
          selectedInvocationId = btn.getAttribute('data-view-inv');
          inspectorTab = 'output';
          void fetchNodeDetail(mode, node.id, selectedInvocationId);
          renderInspector();
        });
      });
      const invSel = $('inv-select');
      if (invSel) {
        invSel.addEventListener('change', (ev) => {
          selectedInvocationId = ev.target.value;
          void fetchNodeDetail(mode, node.id, selectedInvocationId);
        });
      }
      const rawBtn = $('toggle-raw');
      if (rawBtn) {
        rawBtn.addEventListener('click', () => {
          rawOutputMode = !rawOutputMode;
          renderInspector();
        });
      }
      const followChk = $('toggle-follow');
      if (followChk) {
        followChk.addEventListener('change', (ev) => {
          followLiveOutput = ev.target.checked;
        });
      }
      const newConsole = $('agent-output-console');
      if (newConsole) {
        newConsole.scrollTop = followLiveOutput ? newConsole.scrollHeight : prevScrollTop;
      }
    }

    function renderLegend() {
      const container = $('legend-container');
      const layout = activeLayout();
      const styles = activeStyles();
      const order = activeOrder();
      container.innerHTML = '<span class="legend-title">State Legend</span>' + order.map((state) => {
        const s = styles[state];
        const count = layout.stateCounts[state] || 0;
        const cls = 'legend-chip' + (stateFilter === state ? ' active' : stateFilter ? ' dimmed' : '');
        return '<button type="button" class="' + cls + '" data-legend-state="' + esc(state) + '" title="' + esc(s.description) + '">'
          + '<span class="legend-swatch" style="background:' + s.accent + ';border-color:' + s.stroke + '">' + s.symbol + '</span>'
          + '<span class="legend-label">' + esc(s.label) + '</span>'
          + '<span class="legend-count">' + count + '</span>'
          + '</button>';
      }).join('');
      container.querySelectorAll('[data-legend-state]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const st = btn.getAttribute('data-legend-state');
          stateFilter = stateFilter === st ? null : st;
          renderLegend();
          applyHighlights();
        });
      });
    }

    function renderAll(isFirst) {
      const s = current.snapshot;
      const runStatus = resolveClientRunStatus(s);
      const rm = clientRunMeta(runStatus, s.runPid);

      document.title = rm.titlePrefix + 'AAMF Migration Visualizer — ' + s.projectName;
      $('project-name').textContent = s.projectName;
      $('run-id').textContent = 'run: ' + s.runId;
      $('stage-label').textContent = s.stageLabel;
      $('wall-time').textContent = 'Wall time: ' + fmtDuration(s.wallTimeMs);
      $('updated-at').textContent = 'Updated: ' + s.updatedAt;

      const statusPill = $('run-status-pill');
      if (statusPill) {
        statusPill.className = 'pill ' + rm.pillClass;
        statusPill.setAttribute('data-run-status', runStatus);
        statusPill.innerHTML =
          (runStatus === 'running' ? '<span class="live-dot" id="run-status-dot"></span>' : '<span id="run-status-icon">' + rm.icon + '</span>')
          + '<span id="run-status-text">' + esc(rm.label) + '</span>';
      }

      const banner = $('run-status-banner');
      if (banner) {
        banner.className = 'run-status-banner' + (rm.showBanner ? ' visible ' + rm.bannerClass : '');
        const headEl = $('run-banner-headline');
        const reasonEl = $('run-banner-reason');
        const timeEl = $('run-banner-time');
        if (headEl) headEl.textContent = rm.bannerHeadline;
        if (reasonEl) reasonEl.textContent = s.runStatusReason || '';
        if (timeEl) timeEl.textContent = rm.showBanner ? 'Last activity: ' + s.updatedAt : '';
      }

      setConnectionStatus(connectionState);

      $('stages-strip').querySelectorAll('.stage-step').forEach((el) => {
        const st = Number(el.getAttribute('data-stage'));
        el.classList.remove('stage-done', 'stage-active', 'stage-failed', 'stage-stopped', 'stage-pending');
        const dot = el.querySelector('.stage-dot');
        if (st < s.currentStage || (runStatus === 'completed' && st <= s.currentStage)) {
          el.classList.add('stage-done');
          if (dot) dot.textContent = '✓';
        } else if (st === s.currentStage) {
          if (runStatus === 'failed') {
            el.classList.add('stage-failed');
            if (dot) dot.textContent = '✕';
          } else if (runStatus === 'stopped') {
            el.classList.add('stage-stopped');
            if (dot) dot.textContent = '■';
          } else {
            el.classList.add('stage-active');
            if (dot) dot.textContent = '●';
          }
        } else {
          el.classList.add('stage-pending');
          if (dot) dot.textContent = String(st);
        }
      });

      const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
      $('kpi-tasks').textContent = s.tasksCompleted + ' / ' + s.tasksTotal;
      $('kpi-tasks-pct').textContent = '(' + pct + '%)';
      $('bar-ok').style.width = (s.tasksTotal > 0 ? (s.tasksCompleted / s.tasksTotal) * 100 : 0) + '%';
      $('bar-run').style.width = (s.tasksTotal > 0 ? (s.tasksRunning / s.tasksTotal) * 100 : 0) + '%';
      $('bar-fail').style.width = (s.tasksTotal > 0 ? (s.tasksFailed / s.tasksTotal) * 100 : 0) + '%';
      $('kpi-tasks-detail').textContent = 'running: ' + s.tasksRunning + ' · failed: ' + s.tasksFailed + ' · ready: ' + current.taskLayout.stateCounts.ready;

      $('kpi-units').textContent = s.unitsCertified + ' / ' + s.unitsTotal;
      $('kpi-units-detail').textContent = 'provisional: ' + (s.unitsProvisional || 0) + ' · in-progress: ' + current.unitLayout.stateCounts['in-progress'] + ' · failed: ' + current.unitLayout.stateCounts.failed;

      $('kpi-cost').textContent = fmtCost(s.costUsd);
      $('kpi-tokens').textContent = s.invocations + ' calls · ' + (s.cacheHitRate * 100).toFixed(1) + '% cache hit · ' + s.inputTokens.toLocaleString() + ' in / ' + s.outputTokens.toLocaleString() + ' out';

      $('kpi-workers').textContent = s.maxWorkers !== undefined ? s.activeWorkers + ' / ' + s.maxWorkers : String(s.activeWorkers);
      $('kpi-merge').textContent = 'width: ' + s.effectiveParallelWidth + ' · wait: ' + s.mergeQueueWaitMs + 'ms · rebases: ' + s.rebaseRetries;

      $('safepoints-list').innerHTML = s.safePoints.length > 0
        ? s.safePoints.map((sp) => '<span class="safepoint-chip" title="' + esc(sp.recordedAt) + '">' + esc(sp.name) + ' <em>' + esc(sp.kind) + '</em></span>').join('')
        : '<span class="muted">No safe points recorded yet</span>';

      $('tab-tasks').textContent = 'Task Graph (' + current.taskLayout.nodes.length + ')';
      $('tab-units').textContent = 'Unit Graph (' + current.unitLayout.nodes.length + ')';
      $('tab-tasks').classList.toggle('active', mode === 'tasks');
      $('tab-units').classList.toggle('active', mode === 'units');

      const uf = $('unit-filter');
      const prevUnit = unitFilter;
      uf.innerHTML = '<option value="">All compilation units</option>'
        + s.units.map((u) => '<option value="' + esc(u.unitId) + '">' + esc(u.name) + ' (' + esc(u.unitId) + ')</option>').join('');
      uf.value = prevUnit;
      uf.style.display = mode === 'tasks' ? '' : 'none';

      renderLegend();
      const transBtn = $('toggle-transitive');
      if (transBtn) {
        const transCount = activeLayout().edges.filter((e) => e.transitive).length;
        transBtn.style.display = transCount > 0 ? '' : 'none';
        transBtn.classList.toggle('tab-btn', true);
        transBtn.classList.toggle('active', hideTransitive);
        transBtn.textContent = hideTransitive
          ? 'Direct edges (' + (activeLayout().edges.length - transCount) + ')'
          : 'All edges (' + activeLayout().edges.length + ')';
      }
      canvasStage.innerHTML = renderSvgClient(activeLayout());
      bindNodeEvents();
      if (isFirst || (!hasFittedOnce && activeLayout().nodes.length > 0)) {
        hasFittedOnce = activeLayout().nodes.length > 0;
        initialFit();
      } else {
        applyTransform();
      }
      applyHighlights();
      renderInspector();
    }

    function bindNodeEvents() {
      canvasStage.querySelectorAll('.dag-node').forEach((el) => {
        const select = () => {
          const id = el.getAttribute('data-node-id');
          selectedId = selectedId === id ? null : id;
          applyHighlights();
          ensureNodeDetailLoaded();
          renderInspector();
        };
        el.addEventListener('click', (ev) => { ev.stopPropagation(); select(); });
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(); }
        });
      });
    }

    async function refreshActivityLog() {
      if (!activityOpen || (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint)) return;
      try {
        const res = await fetch('/api/logs', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        const el = $('activity-list');
        if (el) {
          el.innerHTML = renderLogRows(data.logs || []);
          el.scrollTop = el.scrollHeight;
        }
      } catch {
        // Ignore transient log poll errors
      }
    }

    function setActivityOpen(open) {
      activityOpen = open;
      $('activity-drawer').classList.toggle('open', open);
      $('toggle-activity').classList.toggle('tab-btn', true);
      $('toggle-activity').classList.toggle('active', open);
      if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
      if (open) {
        void refreshActivityLog();
        activityTimer = setInterval(() => { void refreshActivityLog(); }, 2000);
      }
    }

    $('toggle-activity').addEventListener('click', () => { setActivityOpen(!activityOpen); });
    $('activity-close').addEventListener('click', () => { setActivityOpen(false); });
    $('inspector-expand').addEventListener('click', () => {
      const grid = $('main-grid');
      const expanded = grid.classList.toggle('inspector-expanded');
      $('inspector-expand').textContent = expanded ? 'Collapse' : 'Expand';
    });

    $('tab-tasks').addEventListener('click', () => {
      if (mode === 'tasks') return;
      mode = 'tasks'; stateFilter = null; selectedId = null; ensureNodeDetailLoaded(); hasFittedOnce = false; renderAll(true);
    });
    $('tab-units').addEventListener('click', () => {
      if (mode === 'units') return;
      mode = 'units'; stateFilter = null; selectedId = null; ensureNodeDetailLoaded(); hasFittedOnce = false; renderAll(true);
    });
    $('unit-filter').addEventListener('change', (ev) => {
      unitFilter = ev.target.value;
      applyHighlights();
      if (unitFilter) {
        const matching = activeLayout().nodes.filter((n) => n.unitId === unitFilter);
        if (matching.length > 0) fitNodes(matching, 0.25, 1.0);
      }
    });
    $('search-input').addEventListener('input', (ev) => { searchQuery = ev.target.value; applyHighlights(); });
    $('toggle-transitive').addEventListener('click', () => { hideTransitive = !hideTransitive; renderAll(false); });
    $('zoom-active').addEventListener('click', () => { focusActive(); });
    $('zoom-in').addEventListener('click', () => { scale = Math.min(2.5, scale * 1.15); applyTransform(); });
    $('zoom-out').addEventListener('click', () => { scale = Math.max(0.03, scale / 1.15); applyTransform(); });
    $('zoom-fit').addEventListener('click', () => { fitToView(); });
    $('zoom-reset').addEventListener('click', () => { scale = 1; panX = 16; panY = 16; applyTransform(); });

    let dragging = false;
    let startX = 0;
    let startY = 0;
    canvasWrap.addEventListener('mousedown', (ev) => {
      if (ev.target.closest && ev.target.closest('.dag-node')) return;
      dragging = true;
      startX = ev.clientX - panX;
      startY = ev.clientY - panY;
      canvasWrap.classList.add('dragging');
    });
    window.addEventListener('mousemove', (ev) => {
      if (!dragging) return;
      panX = ev.clientX - startX;
      panY = ev.clientY - startY;
      applyTransform();
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      canvasWrap.classList.remove('dragging');
    });
    canvasWrap.addEventListener('click', (ev) => {
      if (!ev.target.closest || !ev.target.closest('.dag-node')) {
        if (selectedId !== null) { selectedId = null; ensureNodeDetailLoaded(); applyHighlights(); renderInspector(); }
      }
    });
    canvasWrap.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 120 : 1;
      const dx = ev.deltaX * unit;
      const dy = ev.deltaY * unit;

      if (!ev.ctrlKey && (ev.shiftKey || Math.abs(dx) > Math.abs(dy))) {
        const panDx = ev.shiftKey && dx === 0 ? dy : dx;
        const panDy = ev.shiftKey ? 0 : dy;
        panX -= Math.max(-80, Math.min(80, panDx)) * 0.75;
        panY -= Math.max(-80, Math.min(80, panDy)) * 0.75;
        applyTransform();
        return;
      }

      const clampedDy = Math.max(-50, Math.min(50, dy));
      if (clampedDy === 0) return;
      const sensitivity = ev.ctrlKey ? 0.0045 : 0.0015;
      const factor = Math.exp(-clampedDy * sensitivity);
      const next = Math.max(0.03, Math.min(2.5, scale * factor));
      const rect = canvasWrap.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      panX = mx - ((mx - panX) * next) / scale;
      panY = my - ((my - panY) * next) / scale;
      scale = next;
      applyTransform();
    }, { passive: false });

    function setConnectionStatus(status) {
      connectionState = status;
      const pill = $('connection-pill');
      if (!pill) return;
      const runStatus = resolveClientRunStatus(current.snapshot);
      pill.classList.remove('pill-live', 'pill-watching', 'pill-reconnecting', 'pill-static');
      if (status === 'live') {
        const activeWatch = runStatus === 'running' || runStatus === 'waiting';
        pill.classList.add(activeWatch ? 'pill-live' : 'pill-watching');
        pill.innerHTML =
          (activeWatch ? '<span class="live-dot" id="live-dot"></span>' : '')
          + '<span id="connection-text">LIVE</span>';
      } else if (status === 'reconnecting') {
        pill.classList.add('pill-reconnecting');
        pill.innerHTML = '<span id="connection-text">RECONNECTING…</span>';
      } else {
        pill.classList.add('pill-static');
        pill.innerHTML = '<span id="connection-text">STATIC SNAPSHOT</span>';
      }
    }

    if (CONFIG.liveEndpoint && typeof EventSource !== 'undefined') {
      const es = new EventSource(CONFIG.liveEndpoint);
      es.addEventListener('snapshot', (ev) => {
        try {
          const next = JSON.parse(ev.data);
          const hadTasks = current.taskLayout.nodes.length > 0;
          current = next;
          if (!hadTasks && next.taskLayout.nodes.length > 0 && mode === 'units' && !selectedId) {
            mode = 'tasks';
            hasFittedOnce = false;
          } else if (next.taskLayout.nodes.length === 0 && next.unitLayout.nodes.length > 0 && mode === 'tasks' && !selectedId) {
            mode = 'units';
            hasFittedOnce = false;
          }
          setConnectionStatus('live');
          renderAll(false);
          if (selectedId) {
            void fetchNodeDetail(mode, selectedId, selectedInvocationId);
          }
        } catch {
          // Ignore malformed event frames
        }
      });
      es.onopen = () => setConnectionStatus('live');
      es.onerror = () => setConnectionStatus('reconnecting');
    }

    renderAll(true);
  })();
  </script>
</body>
</html>
`;
}
