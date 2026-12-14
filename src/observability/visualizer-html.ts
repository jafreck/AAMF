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
  createEmptyTaskGraphLayout,
  createEmptyUnitGraphLayout,
  type EdgeVisualState,
  type GraphEdge,
  type StateVisualStyle,
  type TaskGraphLayout,
  type TaskGraphNode,
  type UnitGraphLayout,
  type UnitGraphNode,
  type UnitGroupBox,
} from './graph-layout.js';
import { formatCostUsd } from './node-inspector.js';
import { formatUsageCoverage } from './usage.js';
import type {
  ProgressSnapshot,
  RunProcessStatus,
  Stage4GateStatus,
  Stage4PhaseStatus,
  Stage4ProgressView,
} from './progress.js';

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

interface RunStatusPresentation {
  readonly pillClass: string;
  readonly icon: string;
  readonly label: string;
  readonly titlePrefix: string;
  readonly showBanner: boolean;
  readonly bannerClass: string;
  readonly bannerHeadline: string;
}

const RUN_STATUS_META: Readonly<Record<RunProcessStatus, RunStatusPresentation>> = Object.freeze({
  running: {
    pillClass: 'pill-run-running',
    icon: '●',
    label: 'RUNNING',
    titlePrefix: '',
    showBanner: false,
    bannerClass: '',
    bannerHeadline: '',
  },
  completed: {
    pillClass: 'pill-run-completed',
    icon: '✓',
    label: 'COMPLETED',
    titlePrefix: '[DONE] ',
    showBanner: true,
    bannerClass: 'run-banner-completed',
    bannerHeadline: '✓ Migration completed',
  },
  failed: {
    pillClass: 'pill-run-failed',
    icon: '✕',
    label: 'EXITED · FAILED',
    titlePrefix: '[FAILED] ',
    showBanner: true,
    bannerClass: 'run-banner-failed',
    bannerHeadline: '✕ Migration exited with failure',
  },
  stopped: {
    pillClass: 'pill-run-stopped',
    icon: '■',
    label: 'EXITED',
    titlePrefix: '[EXITED] ',
    showBanner: true,
    bannerClass: 'run-banner-stopped',
    bannerHeadline: '■ Migration process exited',
  },
  'plan-preview': {
    pillClass: 'pill-run-preview',
    icon: '◎',
    label: 'PLAN PREVIEW',
    titlePrefix: '',
    showBanner: false,
    bannerClass: '',
    bannerHeadline: '',
  },
  waiting: {
    pillClass: 'pill-run-waiting',
    icon: '○',
    label: 'WAITING',
    titlePrefix: '',
    showBanner: false,
    bannerClass: '',
    bannerHeadline: '',
  },
});

function getRunStatusPresentation(status: RunProcessStatus, runPid?: number): RunStatusPresentation {
  const base = RUN_STATUS_META[status] ?? RUN_STATUS_META.waiting;
  return status === 'running' && runPid !== undefined
    ? { ...base, label: `RUNNING · PID ${runPid}` }
    : base;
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
      const strokeW =
        edge.kind === 'unit'
          ? (edge.state === 'active' ? '2.8' : '2.2')
          : (edge.state === 'active' ? '2.1' : '1.6');
      const cls = animateActive && edge.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
      return (
        `<path class="${cls}" data-edge-from="${escapeHtml(edge.from)}" data-edge-to="${escapeHtml(edge.to)}" `
        + `data-edge-kind="${edge.kind ?? 'task'}" data-edge-state="${edge.state}" d="${edge.path}" fill="none" stroke="${color}" `
        + `stroke-width="${strokeW}" stroke-linejoin="round" stroke-linecap="round"${dash} `
        + `marker-end="url(#${prefix}-arrow-${edge.state})" />`
      );
    })
    .join('\n');
}

function renderUnitGroupSvg(group: UnitGroupBox): string {
  const style = UNIT_STATE_STYLES[group.state];
  const modeTag = group.executionMode === 'wide-unit' ? 'wide' : 'serial';
  const maxTitleChars = Math.max(18, Math.floor((group.width - 230) / 7.2));
  const titleText = escapeHtml(truncateText(`${group.name} (${group.unitId})`, maxTitleChars));
  const rightMeta = `${group.completedTasks}/${group.totalTasks} · ${modeTag}`;

  return [
    `<g class="dag-group" data-group-unit="${escapeHtml(group.unitId)}" data-unit-state="${group.state}" transform="translate(${group.x},${group.y})">`,
    `  <rect class="dag-group-bg" x="0" y="0" width="${group.width}" height="${group.height}" rx="14" ry="14" fill="#0c1424" fill-opacity="0.82" stroke="${style.stroke}" stroke-opacity="0.45" stroke-width="1.4" />`,
    `  <path d="M 14 0 H ${group.width - 14} Q ${group.width} 0 ${group.width} 14 V ${group.headerHeight} H 0 V 14 Q 0 0 14 0 Z" fill="${style.fill}" fill-opacity="0.72" />`,
    `  <line x1="0" y1="${group.headerHeight}" x2="${group.width}" y2="${group.headerHeight}" stroke="${style.stroke}" stroke-opacity="0.28" stroke-width="1" />`,
    `  <rect x="12" y="11" width="76" height="20" rx="10" fill="${style.badgeBg}" />`,
    `  <text x="50" y="24.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text x="98" y="25" font-size="12.5" font-weight="700" fill="#f1f5f9">${titleText}</text>`,
    `  <text x="${group.width - 14}" y="25" text-anchor="end" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${escapeHtml(rightMeta)}</text>`,
    '</g>',
  ].join('\n');
}

function renderNodeCardSvg(opts: {
  readonly id: string;
  readonly unitId: string;
  readonly state: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly style: StateVisualStyle;
  readonly badgeWidth: number;
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleY: number;
  readonly ariaName: string;
  readonly extraClasses?: string;
  readonly dashedStroke?: string;
  readonly bodySvg: string;
}): string {
  const { style, width, height, badgeWidth } = opts;
  const badgeX = width - badgeWidth - 10;
  const badgeTextX = badgeX + badgeWidth / 2;
  return [
    `<g class="dag-node${opts.extraClasses ?? ''}" data-node-id="${escapeHtml(opts.id)}" data-unit-id="${escapeHtml(opts.unitId)}" data-state="${opts.state}" transform="translate(${opts.x},${opts.y})" role="button" tabindex="0" aria-label="${escapeHtml(opts.ariaName)} (${style.label})">`,
    `  <rect class="dag-node-bg" x="0" y="0" width="${width}" height="${height}" rx="10" ry="10" fill="${style.fill}" stroke="${style.stroke}" stroke-width="1.6"${opts.dashedStroke ?? ''} />`,
    `  <rect x="0" y="0" width="6" height="${height}" rx="3" fill="${style.accent}" />`,
    `  <rect x="${badgeX}" y="9" width="${badgeWidth}" height="20" rx="10" fill="${style.badgeBg}" />`,
    `  <text x="${badgeTextX}" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="${style.badgeText}">${style.symbol} ${escapeHtml(style.label)}</text>`,
    `  <text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">${escapeHtml(opts.title)}</text>`,
    `  <text x="15" y="${opts.subtitleY}" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">${escapeHtml(opts.subtitle)}</text>`,
    opts.bodySvg,
    '</g>',
  ].join('\n');
}

function renderTaskNodeSvg(node: TaskGraphNode, animateActive = true): string {
  const style = TASK_STATE_STYLES[node.state];
  const metaParts: string[] = [
    node.taskKind === 'spine'
      ? 'SPINE'
      : node.taskKind === 'integrate'
        ? 'INTEGRATE'
        : truncateText(node.unitId, 16),
  ];
  if (node.estimatedLines !== undefined) metaParts.push(`~${node.estimatedLines}L`);
  if (node.difficulty !== undefined) metaParts.push(node.difficulty);
  const pulseClass = animateActive && node.state === 'running' ? ' dag-node-running' : '';
  const kindClass = node.taskKind && node.taskKind !== 'task' ? ` dag-node-${node.taskKind}` : '';
  const dashedStroke =
    node.state === 'blocked'
      ? ' stroke-dasharray="5 3"'
      : node.taskKind === 'spine' || node.taskKind === 'integrate'
        ? ' stroke-dasharray="7 2.5"'
        : '';

  return renderNodeCardSvg({
    id: node.id,
    unitId: node.unitId,
    state: node.state,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    style,
    badgeWidth: 74,
    title: truncateText(node.name, 19),
    subtitle: truncateText(node.taskId, 26),
    subtitleY: 43,
    ariaName: node.taskId,
    extraClasses: `${kindClass}${pulseClass}`,
    dashedStroke,
    bodySvg: `  <text x="15" y="61" font-size="10.5" fill="#cbd5e1">${escapeHtml(metaParts.join(' · '))}</text>`,
  });
}

function renderUnitNodeSvg(node: UnitGraphNode, animateActive = true): string {
  const style = UNIT_STATE_STYLES[node.state];
  const pct = node.totalTasks > 0 ? Math.round((node.completedTasks / node.totalTasks) * 100) : 0;
  const barWidth = node.width - 30;
  const fillWidth = Math.round((barWidth * pct) / 100);
  const modeTag = node.executionMode === 'wide-unit' ? 'wide' : 'serial';

  return renderNodeCardSvg({
    id: node.id,
    unitId: node.unitId,
    state: node.state,
    x: node.x,
    y: node.y,
    width: node.width,
    height: node.height,
    style,
    badgeWidth: 82,
    title: truncateText(node.name, 18),
    subtitle: truncateText(node.targetPath ?? node.unitId, 28),
    subtitleY: 42,
    ariaName: node.unitId,
    extraClasses: animateActive && node.state === 'in-progress' ? ' dag-node-running' : '',
    bodySvg: [
      `  <rect x="15" y="54" width="${barWidth}" height="7" rx="3.5" fill="#0f172a" stroke="#334155" stroke-width="0.7" />`,
      `  <rect x="15" y="54" width="${fillWidth}" height="7" rx="3.5" fill="${style.accent}" />`,
      `  <text x="15" y="74" font-size="10.5" fill="#cbd5e1">${node.completedTasks}/${node.totalTasks} tasks (${pct}%) · ${modeTag}</text>`,
    ].join('\n'),
  });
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
  const groupsSvg =
    mode === 'tasks' && (layout as TaskGraphLayout).groups.length > 0
      ? `<g class="dag-groups">${(layout as TaskGraphLayout).groups.map((g) => renderUnitGroupSvg(g)).join('\n')}</g>`
      : '';
  const nodesSvg =
    mode === 'tasks'
      ? (layout as TaskGraphLayout).nodes.map((n) => renderTaskNodeSvg(n, animateActive)).join('\n')
      : (layout as UnitGraphLayout).nodes.map((n) => renderUnitNodeSvg(n, animateActive)).join('\n');

  return [
    `<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}" role="img" aria-label="Migration ${mode} dependency graph flowing left to right">`,
    renderSvgDefs(prefix),
    ...(groupsSvg ? [groupsSvg] : []),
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

interface Stage4StatusPresentation {
  readonly cls: string;
  readonly label: string;
  readonly live: boolean;
  readonly appendRound?: boolean;
}

const STAGE4_STATUS_META: Readonly<Record<Stage4PhaseStatus, Stage4StatusPresentation>> = Object.freeze({
  verifying: { cls: 'stage4-status-active', label: 'Verifying', live: true },
  resolving: { cls: 'stage4-status-resolving', label: 'Resolving', live: true, appendRound: true },
  auditing: { cls: 'stage4-status-active', label: 'Cross-Unit Audit', live: true },
  finalizing: { cls: 'stage4-status-active', label: 'Finalizing', live: true },
  passed: { cls: 'stage4-status-passed', label: 'Passed', live: false },
  failed: { cls: 'stage4-status-failed', label: 'Failed', live: false },
});

const STAGE4_GATE_LABELS: readonly {
  readonly suffix?: string;
  readonly includes?: string;
  readonly label: string;
}[] = Object.freeze([
  { suffix: '-build', label: 'build' },
  { suffix: '-lint', label: 'lint' },
  { suffix: '-test', label: 'test' },
  { includes: 'oracle', label: 'oracle' },
  { includes: 'cross-unit-audit', label: 'audit' },
]);

function shortStage4GateLabel(gateName: string): string {
  for (const rule of STAGE4_GATE_LABELS) {
    if (rule.suffix && gateName.endsWith(rule.suffix)) return rule.label;
    if (rule.includes && gateName.includes(rule.includes)) return rule.label;
  }
  return gateName;
}

function getStage4StatusPresentation(
  status: Stage4PhaseStatus,
  currentRound: number,
): { readonly cls: string; readonly label: string; readonly live: boolean } {
  const base = STAGE4_STATUS_META[status];
  const label = base.appendRound && currentRound > 0 ? `${base.label} (Round ${currentRound})` : base.label;
  return { cls: base.cls, label, live: base.live };
}

function createFallbackStage4View(runStatus: RunProcessStatus): Stage4ProgressView {
  return {
    status: runStatus === 'completed' ? 'passed' : runStatus === 'failed' || runStatus === 'stopped' ? 'failed' : 'verifying',
    currentRound: 0,
    totalCostUsd: 0,
    totalDurationMs: 0,
    elapsedMs: 0,
    latestGates: [],
    rounds: [],
    openObligations: { total: 0, byUnit: [], byKind: {} },
  };
}

function renderStage4GateCardHtml(gate: Stage4GateStatus): string {
  const statusBadge = gate.passed
    ? '<span class="mini-badge mini-ok">✓ PASS</span>'
    : '<span class="mini-badge mini-fail">✕ FAIL</span>';
  const countText = `${gate.findingCount} finding${gate.findingCount === 1 ? '' : 's'}`;
  const findingsHtml =
    !gate.passed && gate.findings.length > 0
      ? `<details class="stage4-gate-findings" data-collapse-key="s4:gate:${escapeHtml(gate.gateName)}" open>`
        + `<summary>Failure details (${gate.findingCount})</summary>`
        + '<div class="stage4-findings-list">'
        + gate.findings
          .map((f) => {
            const loc = f.filePath
              ? ` <code>${escapeHtml(f.filePath)}${f.line !== undefined ? `:${f.line}` : ''}</code>`
              : '';
            return (
              `<div class="finding-row sev-${escapeHtml(f.severity)}">`
              + `<strong>[${escapeHtml(f.severity)}/${escapeHtml(f.category)}]</strong>${loc} `
              + `${escapeHtml(f.message)}`
              + '</div>'
            );
          })
          .join('')
        + (gate.findingCount > gate.findings.length
          ? `<div class="card-meta">+${gate.findingCount - gate.findings.length} more finding(s)</div>`
          : '')
        + '</div></details>'
      : '';

  return (
    `<div class="stage4-gate-card ${gate.passed ? 'stage4-gate-pass' : 'stage4-gate-fail'}" data-stage4-gate="${escapeHtml(gate.gateName)}">`
    + '<div class="stage4-gate-top">'
    + `<span class="stage4-gate-name" title="${escapeHtml(gate.gateName)}">${escapeHtml(gate.gateName)}</span>`
    + statusBadge
    + '</div>'
    + `<div class="stage4-gate-meta"><span>${escapeHtml(countText)}</span><span>tree ${escapeHtml(gate.treeOid.slice(0, 8))}</span></div>`
    + findingsHtml
    + '</div>'
  );
}

function renderStage4PanelContentHtml(s4: Stage4ProgressView): string {
  const statusMeta = getStage4StatusPresentation(s4.status, s4.currentRound);
  const roundLabel =
    s4.maxRounds !== undefined
      ? `Round ${s4.currentRound} / ${s4.maxRounds}`
      : s4.currentRound > 0
        ? `Round ${s4.currentRound}`
        : 'Starting…';

  const gatesHtml =
    s4.latestGates.length > 0
      ? s4.latestGates.map(renderStage4GateCardHtml).join('')
      : '<div class="muted" style="font-size:12px">Cold-cache workspace verification in progress — gate results will appear once the first pass completes.</div>';

  const newestRounds = [...s4.rounds].reverse();
  const refMs = s4.updatedAt ? Date.parse(s4.updatedAt) : Number.NaN;
  const roundsRowsHtml = newestRounds
    .map((r) => {
      const scopeTag =
        r.scopeId && r.scopeId !== 'verified'
          ? ` <span class="stage4-scope-tag">${escapeHtml(r.scopeId)}</span>`
          : '';
      const gateBadges = r.gates
        .map(
          (g) =>
            `<span class="stage4-mini-gate ${g.passed ? 'pass' : 'fail'}" title="${escapeHtml(g.gateName)}">${escapeHtml(shortStage4GateLabel(g.gateName))} ${g.passed ? '✓' : '✕'}</span>`,
        )
        .join('');
      let resolverHtml = '<span class="muted">—</span>';
      let notesHtml = r.passed ? '<span class="muted">All gates passed</span>' : '<span class="muted">—</span>';
      if (r.resolver) {
        const rv = r.resolver;
        const attemptsText = r.resolverAttempts && r.resolverAttempts > 1 ? ` · ${r.resolverAttempts} attempts` : '';
        if (rv.status === 'running') {
          const startMs = rv.startedAt ? Date.parse(rv.startedAt) : Number.NaN;
          const liveDur =
            rv.startedAt && Number.isFinite(startMs)
              ? ` · <span data-live-started-at="${escapeHtml(rv.startedAt)}">${escapeHtml(formatDuration(Number.isFinite(refMs) ? Math.max(0, refMs - startMs) : 0))}</span>`
              : '';
          resolverHtml =
            '<span class="mini-badge mini-run">● running…</span>'
            + `<span class="card-meta">#${rv.attempt}${rv.model ? ` · ${escapeHtml(rv.model)}` : ''}${escapeHtml(attemptsText)}${liveDur}</span>`;
          notesHtml = `<span>${escapeHtml(`In-flight ${rv.role} (attempt #${rv.attempt}${rv.model ? ` · ${rv.model}` : ''})`)}</span>`;
        } else if (rv.status === 'unsettled') {
          resolverHtml = '<span class="mini-badge">Unsettled</span>';
          notesHtml = '<span class="muted">No final invocation receipt</span>';
        } else {
          const bCls = rv.status === 'ok' ? 'mini-ok' : 'mini-fail';
          const sym = rv.status === 'ok' ? '✓' : '✕';
          const metaParts: string[] = [];
          if (r.resolverAttempts && r.resolverAttempts > 1) metaParts.push(`${r.resolverAttempts} attempts`);
          if (rv.durationMs !== undefined) metaParts.push(formatDuration(rv.durationMs));
          if (rv.costUsd !== undefined && rv.costUsd > 0) metaParts.push(formatCostUsd(rv.costUsd));
          resolverHtml =
            `<span class="mini-badge ${bCls}">${sym} ${escapeHtml(rv.status)}</span>`
            + (metaParts.length > 0 ? `<span class="card-meta">${escapeHtml(metaParts.join(' · '))}</span>` : '');
          if (rv.error) {
            notesHtml = `<span class="stage4-note-text">${escapeHtml(truncateText(rv.error, 140))}</span>`;
          } else if (rv.status === 'ok') {
            notesHtml = '<span class="muted">Workspace edits promoted for next round</span>';
          }
        }
      }
      return (
        `<tr>`
        + `<td class="stage4-col-round"><strong>#${r.round}</strong>${scopeTag}</td>`
        + `<td class="stage4-col-tree"><code>${escapeHtml(r.treeOid.slice(0, 8))}</code></td>`
        + `<td class="stage4-col-gates"><div class="stage4-mini-gates">${gateBadges}</div></td>`
        + `<td class="stage4-col-findings">${r.findingCount}</td>`
        + `<td class="stage4-col-resolver"><div class="stage4-resolver-cell">${resolverHtml}</div></td>`
        + `<td class="stage4-col-notes">${notesHtml}</td>`
        + '</tr>'
      );
    })
    .join('');

  const ob = s4.openObligations;
  const kindSummary = Object.entries(ob.byKind)
    .sort(([, a], [, b]) => b - a)
    .map(([kind, cnt]) => `${kind}: ${cnt}`)
    .join(' · ');
  const obChipsHtml =
    ob.byUnit.length > 0
      ? ob.byUnit
        .map((bucket) => {
          const title = Object.entries(bucket.byKind)
            .sort(([, a], [, b]) => b - a)
            .map(([k, v]) => `${k}: ${v}`)
            .join(', ');
          return (
            `<span class="stage4-ob-chip" title="${escapeHtml(title)}">`
            + `<strong>${escapeHtml(bucket.unitId)}</strong>`
            + `<span class="stage4-ob-count">${bucket.count}</span>`
            + '</span>'
          );
        })
        .join('')
      : '<span class="mini-badge mini-ok">✓ All obligations closed</span>';

  return (
    '<div class="stage4-head">'
    + '<div class="stage4-head-left">'
    + '<span class="stage4-title">Stage 4: Finalize &amp; Certify</span>'
    + `<span class="pill ${statusMeta.cls}" id="stage4-status-pill">${statusMeta.live ? '<span class="live-dot"></span>' : ''}${escapeHtml(statusMeta.label)}</span>`
    + `<span class="pill pill-mono" id="stage4-round-pill">${escapeHtml(roundLabel)}</span>`
    + '</div>'
    + '<div class="stage4-head-right">'
    + `<span class="stage4-meta-text" id="stage4-meta-text">Stage 4 estimate: ${escapeHtml(formatCostUsd(s4.totalCostUsd))} · Elapsed: <span id="stage4-elapsed">${escapeHtml(formatDuration(s4.elapsedMs))}</span></span>`
    + '<button type="button" class="ctrl-btn" id="stage4-toggle">Hide Details</button>'
    + '</div>'
    + '</div>'
    + '<div class="stage4-body" id="stage4-body">'
    + '<div class="stage4-section">'
    + '<div class="stage4-section-head"><span>Latest Verification Gates</span></div>'
    + `<div class="stage4-gates-grid">${gatesHtml}</div>`
    + '</div>'
    + (newestRounds.length > 0
      ? '<div class="stage4-section">'
        + `<div class="stage4-section-head"><span>Convergence Timeline (${newestRounds.length} round${newestRounds.length === 1 ? '' : 's'}, newest first)</span></div>`
        + '<div class="stage4-table-wrap"><table class="stage4-rounds-table">'
        + '<thead><tr><th>Round</th><th>Tree</th><th>Gates</th><th>Findings</th><th>Resolver</th><th>Notes</th></tr></thead>'
        + `<tbody>${roundsRowsHtml}</tbody>`
        + '</table></div></div>'
      : '')
    + '<div class="stage4-section">'
    + `<div class="stage4-section-head"><span>Open Obligations (${ob.total})</span>${kindSummary ? `<span class="card-meta">${escapeHtml(kindSummary)}</span>` : ''}</div>`
    + `<div class="stage4-ob-chips">${obChipsHtml}</div>`
    + '</div>'
    + '</div>'
  );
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
 * Create an initial empty `VisualizerPayload` for a snapshot before the first
 * async ELK layout pass finishes.
 */
export function createEmptyVisualizerPayload(snapshot: ProgressSnapshot): VisualizerPayload {
  return {
    snapshot,
    taskLayout: createEmptyTaskGraphLayout(),
    unitLayout: createEmptyUnitGraphLayout(),
  };
}

/**
 * Build the structured visualizer payload containing the snapshot and both
 * precomputed ELK left-to-right orthogonal layouts.
 */
export async function buildVisualizerPayload(snapshot: ProgressSnapshot): Promise<VisualizerPayload> {
  const [taskLayout, unitLayout] = await Promise.all([
    computeTaskGraphLayout(snapshot),
    computeUnitGraphLayout(snapshot),
  ]);
  return {
    snapshot,
    taskLayout,
    unitLayout,
  };
}

/**
 * Render the complete, self-contained HTML migration visualization dashboard
 * synchronously from a precomputed `VisualizerPayload`.
 */
export function renderVisualizerPayloadHtml(
  payload: VisualizerPayload,
  options: VisualizerRenderOptions = {},
): string {
  const { snapshot, taskLayout, unitLayout } = payload;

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

  const embeddedConfig = safeJsonForScript({
    ...payload,
    liveEndpoint: options.liveEndpoint ?? null,
    pollEndpoint: options.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
    runStatusMeta: RUN_STATUS_META,
    stage4StatusMeta: STAGE4_STATUS_META,
    stage4GateLabels: STAGE4_GATE_LABELS,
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
    html, body { height: 100%; margin: 0; overflow: hidden; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    header {
      flex-shrink: 0;
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      padding: 12px 20px;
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
      flex-shrink: 0;
      display: none;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 9px 20px;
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
      flex-shrink: 0;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 20px;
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
      flex-shrink: 0;
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
      padding: 10px 20px;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
    }
    .kpi-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 9px 13px;
    }
    .kpi-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .kpi-value { font-size: 19px; font-weight: 700; margin-top: 3px; display: flex; align-items: baseline; gap: 8px; }
    .kpi-sub { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .progress-track {
      height: 6px; background: #1e293b; border-radius: 999px; overflow: hidden; margin-top: 6px;
      display: flex;
    }
    .progress-seg-ok { background: #10b981; transition: width 0.25s ease; }
    .progress-seg-run { background: #3b82f6; transition: width 0.25s ease; }
    .progress-seg-fail { background: #ef4444; transition: width 0.25s ease; }
    .legend-toolbar {
      flex-shrink: 0;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 8px 20px;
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
      flex-shrink: 0;
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
      padding: 8px 20px; background: #0e1627; border-bottom: 1px solid var(--border);
    }
    .controls-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .tab-btn, .ctrl-btn {
      background: var(--panel-2); color: #e2e8f0;
      border: 1px solid var(--border-strong); border-radius: 7px;
      padding: 5px 11px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .tab-btn.active, .ctrl-btn.active { background: #1d4ed8; border-color: #60a5fa; color: #ffffff; }
    .ctrl-btn:hover, .tab-btn:hover { border-color: var(--accent); }
    .ctrl-input, .ctrl-select {
      background: var(--panel); color: #f8fafc;
      border: 1px solid var(--border-strong); border-radius: 7px;
      padding: 5px 10px; font-size: 12px;
    }
    #unit-filter { max-width: 240px; text-overflow: ellipsis; }
    #search-input { width: 170px; }
    main {
      --inspector-width: clamp(340px, 35vw, 440px);
      flex: 1 1 0;
      min-height: 0;
      overflow: hidden;
      display: grid;
      grid-template-columns: minmax(200px, 1fr) 6px var(--inspector-width);
    }
    body.resizing-inspector { cursor: col-resize; user-select: none; }
    .inspector-resizer {
      width: 6px;
      height: 100%;
      cursor: col-resize;
      background: var(--border);
      position: relative;
      transition: background-color 0.15s ease;
    }
    .inspector-resizer::after {
      content: '';
      position: absolute;
      top: 50%;
      left: 2px;
      width: 2px;
      height: 36px;
      transform: translateY(-50%);
      border-radius: 999px;
      background: #475569;
      transition: background-color 0.15s ease;
    }
    .inspector-resizer:hover, .inspector-resizer.dragging { background: #1d4ed8; }
    .inspector-resizer:hover::after, .inspector-resizer.dragging::after { background: #93c5fd; }
    @media (max-width: 780px) {
      html, body { height: auto; overflow: auto; }
      main { grid-template-columns: 1fr; overflow: visible; flex: 1 0 auto; }
      .inspector-resizer { display: none; }
      .canvas-wrap { min-height: 460px; }
      aside.inspector { border-left: none; border-top: 1px solid var(--border); height: auto; max-height: 70vh; }
    }
    .canvas-wrap {
      position: relative;
      min-width: 0;
      min-height: 0;
      height: 100%;
      overflow: hidden;
      background-color: #09101f;
      background-image: radial-gradient(#1e293b 1px, transparent 1px);
      background-size: 22px 22px;
      cursor: grab;
    }
    .canvas-wrap.dragging { cursor: grabbing; }
    .canvas-stage {
      width: 100%;
      height: 100%;
      position: relative;
    }
    .dag-svg { display: block; width: 100%; height: 100%; user-select: none; }
    .dag-group { transition: opacity 0.15s ease; }
    .dag-group.dimmed { opacity: 0.22; }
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
      height: 100%;
      min-height: 0;
      min-width: 0;
      width: 100%;
      background: var(--panel);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .inspector-head {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 14px 18px;
      border-bottom: 1px solid var(--border);
      background: #0f172a;
    }
    .inspector h2 { margin: 0; font-size: 13px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .inspector-body {
      flex: 1 1 0;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .inspector-empty { font-size: 13px; color: var(--muted); line-height: 1.55; }
    .inspector-node-header {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .detail-title { font-size: 16px; font-weight: 700; margin: 0; line-height: 1.3; word-break: break-word; }
    .detail-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); word-break: break-all; }
    .inspector-badge-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      margin-top: 2px;
    }
    .detail-badge {
      display: inline-flex; align-items: center; gap: 5px;
      padding: 4px 11px; border-radius: 999px; font-size: 12px; font-weight: 600;
    }
    .inspector-tabs {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      padding: 12px 0;
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
    }
    .itab-btn {
      background: var(--panel-2); color: var(--muted);
      border: 1px solid var(--border-strong); border-radius: 7px;
      padding: 6px 12px; font-size: 12px; font-weight: 600; cursor: pointer;
    }
    .itab-btn:hover { border-color: var(--accent); color: #e2e8f0; }
    .itab-btn.active { background: #1d4ed8; border-color: #60a5fa; color: #ffffff; }
    .inspector-tab-content {
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .detail-kv {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 8px 14px;
      font-size: 12px;
      margin: 0;
      padding: 12px 14px;
      background: #0c1424;
      border: 1px solid var(--border);
      border-radius: 8px;
    }
    .detail-kv dt { color: var(--muted); font-weight: 500; }
    .detail-kv dd { margin: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; word-break: break-word; color: #e2e8f0; }
    .dep-section {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .dep-section h3 { margin: 0; font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.06em; }
    .dep-list { display: flex; flex-wrap: wrap; gap: 6px; }
    .dep-chip {
      background: var(--panel-2); border: 1px solid var(--border-strong); color: #e2e8f0;
      border-radius: 6px; padding: 4px 9px; font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; cursor: pointer;
    }
    .dep-chip:hover { border-color: var(--accent); }
    .error-box {
      background: #381216; border: 1px solid #ef4444; color: #fecaca;
      border-radius: 8px; padding: 10px 12px; font-size: 12px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: pre-wrap; word-break: break-word;
    }
    .log-controls {
      display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    }
    .log-console {
      margin: 0; padding: 12px; border-radius: 8px;
      background: #060b16; border: 1px solid var(--border-strong);
      color: #e2e8f0; font-size: 11.5px; line-height: 1.5;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      max-height: 360px; overflow: auto; overscroll-behavior: contain;
      white-space: pre-wrap; word-break: break-word;
    }
    .timeline-list {
      display: flex; flex-direction: column; gap: 5px;
      max-height: 220px; overflow-y: auto; overscroll-behavior: contain;
      background: #060b16; border: 1px solid var(--border); border-radius: 8px; padding: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px;
    }
    .log-row { display: flex; gap: 8px; line-height: 1.4; }
    .log-ts { color: #64748b; flex-shrink: 0; }
    .log-lvl-info { color: #60a5fa; flex-shrink: 0; }
    .log-lvl-warn { color: #fbbf24; flex-shrink: 0; }
    .log-lvl-error { color: #f87171; flex-shrink: 0; }
    .log-lvl-debug { color: #94a3b8; flex-shrink: 0; }
    .log-msg { color: #e2e8f0; word-break: break-word; }
    .collapsible-section, .card-details { overflow: hidden; }
    .collapsible-section {
      border: 1px solid var(--border);
      border-radius: 9px;
      background: #0d1526;
    }
    .card-details {
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      font-size: 12px;
    }
    .collapsible-section > summary, .card-details > summary {
      list-style: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      user-select: none;
    }
    .collapsible-section > summary::-webkit-details-marker,
    .card-details > summary::-webkit-details-marker { display: none; }
    .collapsible-section > summary {
      padding: 10px 12px;
      background: #131e33;
      font-size: 12px;
      font-weight: 700;
      color: #e2e8f0;
    }
    .card-details > summary { padding: 9px 11px; }
    .collapsible-section-title, .card-details-title {
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    .collapsible-section-title {
      text-transform: uppercase;
      letter-spacing: 0.05em;
      font-size: 11.5px;
    }
    .card-details-title {
      min-width: 0;
      overflow-wrap: anywhere;
      line-height: 1.3;
      font-weight: 600;
      color: #f8fafc;
    }
    .collapsible-section-title::before, .card-details-title::before {
      content: '▸';
      display: inline-block;
      color: var(--muted);
      flex-shrink: 0;
      transition: transform 0.15s ease;
    }
    .card-details-title::before { font-size: 10px; }
    .collapsible-section[open] > summary .collapsible-section-title::before,
    .card-details[open] > summary .card-details-title::before { transform: rotate(90deg); }
    .collapsible-section > summary > .card-meta, .card-details-meta {
      flex-shrink: 0;
      white-space: nowrap;
    }
    .card-details-meta { display: inline-flex; align-items: center; gap: 6px; }
    .collapsible-section-body {
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      border-top: 1px solid var(--border);
    }
    .card-details-body {
      padding: 9px 11px 10px 11px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      border-top: 1px solid rgba(51, 65, 85, 0.55);
    }
    .card-meta { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    .mini-badge {
      display: inline-flex; align-items: center; gap: 4px;
      padding: 2px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 600; flex-shrink: 0;
    }
    .mini-ok { background: #065f46; color: #d1fae5; }
    .mini-run { background: #1d4ed8; color: #dbeafe; }
    .mini-fail { background: #991b1b; color: #fee2e2; }
    .finding-row {
      background: #0c1424; border-left: 3px solid #f59e0b; padding: 7px 9px; border-radius: 4px;
      font-size: 11.5px; line-height: 1.45;
    }
    .finding-row.sev-critical { border-left-color: #ef4444; }
    .path-list {
      margin: 0; padding-left: 18px; font-size: 11.5px; line-height: 1.5;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd5e1;
    }
    .activity-drawer {
      flex: 0 0 auto;
      display: none;
      flex-direction: column;
      gap: 8px;
      background: #0a101d;
      border-top: 2px solid var(--border-strong);
      padding: 10px 20px 12px 20px;
      max-height: 260px;
    }
    .activity-drawer.open { display: flex; }
    .activity-head {
      flex-shrink: 0;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .activity-title-group {
      display: flex;
      align-items: baseline;
      gap: 10px;
      flex-wrap: wrap;
    }
    .activity-title {
      font-size: 11.5px;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: #e2e8f0;
      font-weight: 700;
    }
    .activity-sub { font-size: 11.5px; color: var(--muted); }
    .activity-drawer .timeline-list { flex: 1 1 auto; max-height: 190px; }
    .stage4-panel {
      flex-shrink: 0;
      display: none;
      flex-direction: column;
      background: #0c1424;
      border-bottom: 1px solid var(--border-strong);
    }
    .stage4-panel.visible { display: flex; }
    .stage4-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 9px 20px;
      background: #101b30;
      border-bottom: 1px solid var(--border);
    }
    .stage4-panel.collapsed .stage4-head { border-bottom: none; }
    .stage4-panel.collapsed .stage4-body { display: none; }
    .stage4-head-left, .stage4-head-right {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 9px;
    }
    .stage4-title {
      font-size: 13px;
      font-weight: 700;
      letter-spacing: 0.01em;
      color: #f8fafc;
    }
    .stage4-meta-text { font-size: 12px; color: var(--muted); }
    .stage4-status-active { background: #1e3a8a; border-color: #60a5fa; color: #dbeafe; }
    .stage4-status-resolving { background: #78350f; border-color: #f59e0b; color: #fef3c7; }
    .stage4-status-passed { background: #065f46; border-color: #34d399; color: #ecfdf5; }
    .stage4-status-failed { background: #7f1d1d; border-color: #ef4444; color: #fee2e2; }
    .stage4-body {
      max-height: 42vh;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 12px 20px 14px 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .stage4-section { display: flex; flex-direction: column; gap: 7px; }
    .stage4-section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .stage4-gates-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 8px;
    }
    .stage4-gate-card {
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 8px 11px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .stage4-gate-card.stage4-gate-pass { border-color: #065f46; }
    .stage4-gate-card.stage4-gate-fail { border-color: #dc2626; background: #1c1017; }
    .stage4-gate-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .stage4-gate-name {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      font-weight: 600;
      color: #f8fafc;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage4-gate-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .stage4-gate-findings { margin-top: 3px; }
    .stage4-gate-findings > summary {
      cursor: pointer;
      font-size: 11px;
      color: #fca5a5;
      font-weight: 600;
    }
    .stage4-findings-list {
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .stage4-table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--panel);
    }
    .stage4-rounds-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    .stage4-rounds-table th, .stage4-rounds-table td {
      padding: 7px 10px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    .stage4-rounds-table tr:last-child td { border-bottom: none; }
    .stage4-rounds-table th {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      background: #0f172a;
      white-space: nowrap;
    }
    .stage4-col-round, .stage4-col-tree, .stage4-col-findings { white-space: nowrap; }
    .stage4-col-tree code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd5e1; }
    .stage4-scope-tag {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .stage4-mini-gates { display: flex; flex-wrap: wrap; gap: 4px; }
    .stage4-mini-gate {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 5px;
      white-space: nowrap;
    }
    .stage4-mini-gate.pass { background: #064e3b; color: #d1fae5; }
    .stage4-mini-gate.fail { background: #7f1d1d; color: #fee2e2; }
    .stage4-resolver-cell { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; white-space: nowrap; }
    .stage4-note-text {
      font-size: 11.5px;
      color: #cbd5e1;
      line-height: 1.4;
      word-break: break-word;
    }
    .stage4-ob-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .stage4-ob-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--panel-2);
      border: 1px solid var(--border-strong);
      font-size: 11.5px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: #e2e8f0;
    }
    .stage4-ob-count {
      padding: 1px 6px;
      border-radius: 999px;
      background: #0f172a;
      color: #fbbf24;
      font-weight: 700;
      font-size: 10.5px;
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
      <div class="kpi-label">Estimated Cost &amp; Prompt Cache</div>
      <div class="kpi-value"><span id="kpi-cost">${escapeHtml(formatCostUsd(snapshot.costUsd))}</span></div>
      <div class="kpi-sub" id="kpi-tokens" title="${escapeHtml(formatUsageCoverage(snapshot.usageCoverage))}">${snapshot.usageCoverage.complete}/${snapshot.invocations} calls fully metered · ${cachePct}% cache hit · ${snapshot.cacheWriteTokens.toLocaleString()} cache writes · ${snapshot.inputTokens.toLocaleString()} in / ${snapshot.outputTokens.toLocaleString()} out</div>
    </div>
    <div class="kpi-card">
      <div class="kpi-label">Workers &amp; Merge Queue</div>
      <div class="kpi-value"><span id="kpi-workers">${snapshot.maxWorkers !== undefined ? `${snapshot.activeWorkers} / ${snapshot.maxWorkers}` : snapshot.activeWorkers}</span> <span class="kpi-sub">active workers</span></div>
      <div class="kpi-sub" id="kpi-merge">width: ${snapshot.effectiveParallelWidth} · wait: ${snapshot.mergeQueueWaitMs}ms · rebases: ${snapshot.rebaseRetries}</div>
    </div>
  </section>

  <section class="stage4-panel${snapshot.stage4 || snapshot.currentStage >= 4 ? ' visible' : ''}" id="stage4-panel" aria-label="Stage 4 finalization and certification progress">
    ${snapshot.stage4 ? renderStage4PanelContentHtml(snapshot.stage4) : snapshot.currentStage >= 4 ? renderStage4PanelContentHtml(createFallbackStage4View(runStatus)) : ''}
  </section>

  <section class="legend-toolbar" aria-label="State color legend">
    <div class="legend-group" id="legend-container">
      <span class="legend-title">State Legend</span>
      ${renderLegendHtml(TASK_STATE_ORDER, TASK_STATE_STYLES, taskLayout.stateCounts)}
    </div>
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
      ${liveMode || options.pollEndpoint ? '<button type="button" class="ctrl-btn" id="toggle-activity" title="Open runtime event log (migration.log)">Activity Log</button>' : ''}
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
    <div class="inspector-resizer" id="inspector-resizer" role="separator" aria-orientation="vertical" aria-label="Resize node inspector panel" title="Drag to resize node inspector (double-click to reset)"></div>
    <aside class="inspector" id="inspector" aria-label="Node inspector">
      <div class="inspector-head">
        <h2>Node Inspector</h2>
        <button type="button" class="ctrl-btn" id="inspector-expand" title="Widen inspector for reading logs">Expand</button>
      </div>
      <div id="inspector-body" class="inspector-body">
        <div class="inspector-empty">Select any task or compilation unit node in the graph to inspect its state, live running agent output, historical logs, gate findings, and dependencies.</div>
      </div>
    </aside>
  </main>

  <section class="activity-drawer" id="activity-drawer" aria-label="Runtime activity log">
    <div class="activity-head">
      <div class="activity-title-group">
        <span class="activity-title">Runtime Activity Log</span>
        <span class="activity-sub" id="activity-subtitle">Recent orchestrator events from migration.log (newest first)</span>
      </div>
      <div class="controls-group">
        <button type="button" class="ctrl-btn" id="activity-filter" title="Toggle between all logs and warnings/errors only">All Levels</button>
        <button type="button" class="ctrl-btn" id="activity-close">Close</button>
      </div>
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
    let activityWarnOnly = false;
    let activityLogsCache = [];
    let activityTimer = null;
    let stage4Collapsed = false;
    const collapseState = new Map();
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
      const base = CONFIG.runStatusMeta[status] || CONFIG.runStatusMeta.waiting;
      return status === 'running' && runPid != null ? { ...base, label: 'RUNNING · PID ' + runPid } : base;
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
      const items = (mode === 'tasks' && Array.isArray(layout.groups) && layout.groups.length > 0)
        ? layout.groups
        : layout.nodes;
      fitNodes(items, 0.03, 1.1);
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
      if (mode === 'tasks' && Array.isArray(layout.groups) && layout.groups.length > 0) {
        const activeUnitIds = new Set(targets.map((n) => n.unitId));
        const activeGroups = layout.groups.filter((g) => activeUnitIds.has(g.unitId));
        if (activeGroups.length > 0) {
          fitNodes(activeGroups, 0.14, 0.95);
          return;
        }
      }
      fitNodes(targets, 0.32, 1.0);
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

    function renderGroupSvg(g) {
      const ust = CONFIG.unitStyles[g.state] || CONFIG.unitStyles.pending;
      const modeTag = g.executionMode === 'wide-unit' ? 'wide' : 'serial';
      const maxChars = Math.max(18, Math.floor((g.width - 230) / 7.2));
      const titleText = trunc(g.name + ' (' + g.unitId + ')', maxChars);
      return '<g class="dag-group" data-group-unit="' + esc(g.unitId) + '" data-unit-state="' + g.state + '" transform="translate(' + g.x + ',' + g.y + ')">'
        + '<rect class="dag-group-bg" x="0" y="0" width="' + g.width + '" height="' + g.height + '" rx="14" ry="14" fill="#0c1424" fill-opacity="0.82" stroke="' + ust.stroke + '" stroke-opacity="0.45" stroke-width="1.4" />'
        + '<path d="M 14 0 H ' + (g.width - 14) + ' Q ' + g.width + ' 0 ' + g.width + ' 14 V ' + g.headerHeight + ' H 0 V 14 Q 0 0 14 0 Z" fill="' + ust.fill + '" fill-opacity="0.72" />'
        + '<line x1="0" y1="' + g.headerHeight + '" x2="' + g.width + '" y2="' + g.headerHeight + '" stroke="' + ust.stroke + '" stroke-opacity="0.28" stroke-width="1" />'
        + '<rect x="12" y="11" width="76" height="20" rx="10" fill="' + ust.badgeBg + '" />'
        + '<text x="50" y="24.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + ust.badgeText + '">' + ust.symbol + ' ' + esc(ust.label) + '</text>'
        + '<text x="98" y="25" font-size="12.5" font-weight="700" fill="#f1f5f9">' + esc(titleText) + '</text>'
        + '<text x="' + (g.width - 14) + '" y="25" text-anchor="end" font-size="11" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(g.completedTasks + '/' + g.totalTasks + ' · ' + modeTag) + '</text>'
        + '</g>';
    }

    function renderEdgeSvg(e, prefix, isRunActive) {
      const col = CONFIG.edgeColors[e.state] || '#475569';
      const dash = e.state === 'active' ? ' stroke-dasharray="6 4"' : e.state === 'blocked' ? ' stroke-dasharray="4 4"' : '';
      const strokeW = e.kind === 'unit' ? (e.state === 'active' ? '2.8' : '2.2') : (e.state === 'active' ? '2.1' : '1.6');
      const cls = isRunActive && e.state === 'active' ? 'dag-edge dag-edge-active' : 'dag-edge';
      return '<path class="' + cls + '" data-edge-from="' + esc(e.from) + '" data-edge-to="' + esc(e.to) + '" data-edge-kind="' + esc(e.kind || 'task') + '" data-edge-state="' + e.state + '" d="' + e.path + '" fill="none" stroke="' + col + '" stroke-width="' + strokeW + '" stroke-linejoin="round" stroke-linecap="round"' + dash + ' marker-end="url(#' + prefix + '-arrow-' + e.state + ')" />';
    }

    function renderNodeCardClient(n, st, badgeW, title, sub, subY, pulse, dash, bodySvg) {
      const badgeX = n.width - badgeW - 10;
      return '<g class="dag-node' + pulse + '" data-node-id="' + esc(n.id) + '" data-unit-id="' + esc(n.unitId) + '" data-state="' + n.state + '" transform="translate(' + n.x + ',' + n.y + ')" role="button" tabindex="0">'
        + '<rect class="dag-node-bg" x="0" y="0" width="' + n.width + '" height="' + n.height + '" rx="10" ry="10" fill="' + st.fill + '" stroke="' + st.stroke + '" stroke-width="1.6"' + dash + ' />'
        + '<rect x="0" y="0" width="6" height="' + n.height + '" rx="3" fill="' + st.accent + '" />'
        + '<rect x="' + badgeX + '" y="9" width="' + badgeW + '" height="20" rx="10" fill="' + st.badgeBg + '" />'
        + '<text x="' + (badgeX + badgeW / 2) + '" y="22.5" text-anchor="middle" font-size="10.5" font-weight="600" fill="' + st.badgeText + '">' + st.symbol + ' ' + esc(st.label) + '</text>'
        + '<text x="15" y="24" font-size="12.5" font-weight="650" fill="#f8fafc">' + esc(title) + '</text>'
        + '<text x="15" y="' + subY + '" font-size="10.5" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" fill="#94a3b8">' + esc(sub) + '</text>'
        + bodySvg
        + '</g>';
    }

    function renderNodeSvg(n, styles, isRunActive) {
      const st = styles[n.state];
      if (mode === 'tasks') {
        const meta = [n.taskKind === 'spine' ? 'SPINE' : n.taskKind === 'integrate' ? 'INTEGRATE' : trunc(n.unitId, 16)];
        if (n.estimatedLines !== undefined) meta.push('~' + n.estimatedLines + 'L');
        if (n.difficulty !== undefined) meta.push(n.difficulty);
        const pulse = isRunActive && n.state === 'running' ? ' dag-node-running' : '';
        const dash = n.state === 'blocked'
          ? ' stroke-dasharray="5 3"'
          : (n.taskKind === 'spine' || n.taskKind === 'integrate') ? ' stroke-dasharray="7 2.5"' : '';
        return renderNodeCardClient(
          n, st, 74, trunc(n.name, 19), trunc(n.taskId, 26), 43, pulse, dash,
          '<text x="15" y="61" font-size="10.5" fill="#cbd5e1">' + esc(meta.join(' · ')) + '</text>',
        );
      }
      const pct = n.totalTasks > 0 ? Math.round((n.completedTasks / n.totalTasks) * 100) : 0;
      const barW = n.width - 30;
      const fillW = Math.round((barW * pct) / 100);
      const pulse = isRunActive && n.state === 'in-progress' ? ' dag-node-running' : '';
      return renderNodeCardClient(
        n, st, 82, trunc(n.name, 18), trunc(n.targetPath || n.unitId, 28), 42, pulse, '',
        '<rect x="15" y="54" width="' + barW + '" height="7" rx="3.5" fill="#0f172a" stroke="#334155" stroke-width="0.7" />'
        + '<rect x="15" y="54" width="' + fillW + '" height="7" rx="3.5" fill="' + st.accent + '" />'
        + '<text x="15" y="74" font-size="10.5" fill="#cbd5e1">' + n.completedTasks + '/' + n.totalTasks + ' tasks (' + pct + '%) · ' + (n.executionMode === 'wide-unit' ? 'wide' : 'serial') + '</text>',
      );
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
      const groups = (mode === 'tasks' && Array.isArray(layout.groups) && layout.groups.length > 0)
        ? '<g class="dag-groups">' + layout.groups.map(renderGroupSvg).join('') + '</g>'
        : '';
      const styles = activeStyles();
      return '<svg class="dag-svg" id="dag-svg" xmlns="http://www.w3.org/2000/svg" width="100%" height="100%">'
        + '<defs>' + markers + '</defs>'
        + '<g id="dag-viewport" transform="translate(' + panX + ',' + panY + ') scale(' + scale + ')">'
        + groups
        + '<g class="dag-edges">' + layout.edges.map((e) => renderEdgeSvg(e, prefix, isRunActive)).join('') + '</g>'
        + '<g class="dag-nodes">' + layout.nodes.map((n) => renderNodeSvg(n, styles, isRunActive)).join('') + '</g>'
        + '</g>'
        + '</svg>';
    }

    function applyHighlights() {
      const layout = activeLayout();
      const q = searchQuery.trim().toLowerCase();
      const chain = selectedId ? collectChain(layout, selectedId) : null;
      const visible = new Set();
      const visibleUnits = new Set();

      for (const n of layout.nodes) {
        const matchesState = !stateFilter || n.state === stateFilter;
        const matchesUnit = !unitFilter || n.unitId === unitFilter;
        const matchesSearch = !q || n.id.toLowerCase().includes(q) || n.name.toLowerCase().includes(q) || n.unitId.toLowerCase().includes(q);
        const matchesChain = !chain || chain.has(n.id);
        if (matchesState && matchesUnit && matchesSearch && matchesChain) {
          visible.add(n.id);
          visibleUnits.add(n.unitId);
        }
      }

      const filtering = Boolean(stateFilter || unitFilter || q || chain);
      canvasStage.querySelectorAll('.dag-group').forEach((el) => {
        const uid = el.getAttribute('data-group-unit');
        el.classList.toggle('dimmed', filtering && !visibleUnits.has(uid));
      });
      canvasStage.querySelectorAll('.dag-node').forEach((el) => {
        const id = el.getAttribute('data-node-id');
        el.classList.toggle('selected', id === selectedId);
        el.classList.toggle('dimmed', filtering && !visible.has(id));
      });
      canvasStage.querySelectorAll('.dag-edge').forEach((el) => {
        const from = el.getAttribute('data-edge-from');
        const to = el.getAttribute('data-edge-to');
        const kind = el.getAttribute('data-edge-kind');
        const both = kind === 'unit' && mode === 'tasks'
          ? (visibleUnits.has(from) && visibleUnits.has(to))
          : (visible.has(from) && visible.has(to));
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

    function isSectionOpen(key, defaultOpen) {
      return collapseState.has(key) ? collapseState.get(key) : defaultOpen;
    }

    function sortNewestFirst(list, getTs) {
      return [...(list || [])].sort((a, b) => String(getTs(b) || '').localeCompare(String(getTs(a) || '')));
    }

    function renderFindingsHtml(findings, emptyHtml) {
      if (!findings || findings.length === 0) return emptyHtml || '';
      return findings.map((f) =>
        '<div class="finding-row sev-' + esc(f.severity) + '">'
        + '<strong>[' + esc(f.severity) + '/' + esc(f.category) + ']</strong> '
        + (f.filePath ? '<code>' + esc(f.filePath) + (f.line ? ':' + f.line : '') + '</code> — ' : '')
        + esc(f.message)
        + (f.suggestedFix ? '<div class="muted" style="margin-top:3px">Fix: ' + esc(f.suggestedFix) + '</div>' : '')
        + '</div>',
      ).join('');
    }

    function renderCardDetails(key, defaultOpen, title, metaHtml, bodyHtml) {
      return '<details class="card-details" data-collapse-key="' + esc(key) + '"' + (isSectionOpen(key, defaultOpen) ? ' open' : '') + '>'
        + '<summary><span class="card-details-title">' + esc(title) + '</span>'
        + '<span class="card-details-meta">' + metaHtml + '</span></summary>'
        + '<div class="card-details-body">' + bodyHtml + '</div></details>';
    }

    function renderCollapsibleSection(key, title, metaText, bodyHtml) {
      return '<details class="collapsible-section" data-collapse-key="' + esc(key) + '"' + (isSectionOpen(key, true) ? ' open' : '') + '>'
        + '<summary><span class="collapsible-section-title">' + esc(title) + '</span>'
        + '<span class="card-meta">' + esc(metaText) + '</span></summary>'
        + '<div class="collapsible-section-body">' + bodyHtml + '</div></details>';
    }

    function renderInspector() {
      const body = $('inspector-body');
      const layout = activeLayout();
      const node = selectedId ? layout.nodes.find((n) => n.id === selectedId) : null;
      if (!node) {
        body.innerHTML = '<div class="inspector-empty">Select any task or compilation unit node in the graph to inspect its state, live running agent output, historical logs, gate findings, and dependencies.</div>';
        return;
      }
      const prevBodyScrollTop = body.scrollTop;
      const prevConsole = $('agent-output-console');
      const prevScrollTop = prevConsole ? prevConsole.scrollTop : 0;

      const st = activeStyles()[node.state];
      const detail = nodeDetail && nodeDetail.nodeId === node.id && nodeDetail.mode === mode ? nodeDetail : null;
      const invCount = detail ? detail.invocations.length : 0;
      const gateCount = detail ? detail.gates.length + detail.attempts.length : 0;
      const runIsLive = resolveClientRunStatus(current.snapshot) === 'running';
      const hasLiveInv = Boolean(runIsLive && detail && detail.invocations.some((i) => i.status === 'running'));

      const headerHtml = '<div class="inspector-node-header">'
        + '<h3 class="detail-title">' + esc(node.name) + '</h3>'
        + '<div class="detail-id">' + esc(node.id) + '</div>'
        + '<div class="inspector-badge-row">'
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
            + (node.taskKind && node.taskKind !== 'task' ? '<dt>Lifecycle</dt><dd>' + esc(node.taskKind === 'spine' ? 'Step A — JIT Unit Spine' : 'Step C — Final Unit Integration') + '</dd>' : '')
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
          ? (planMeta.description ? '<div class="dep-section"><h3>Description</h3><div style="font-size:12.5px;line-height:1.5;color:#cbd5e1">' + esc(planMeta.description) + '</div></div>' : '')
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

        tabBodyHtml = '<div class="inspector-tab-content">'
          + '<dl class="detail-kv">' + kvRows + '</dl>'
          + planHtml
          + '<div class="dep-section"><h3>Depends On (' + node.dependsOn.length + ')</h3><div class="dep-list">' + depsHtml + '</div></div>'
          + '<div class="dep-section"><h3>Dependents (' + node.dependents.length + ')</h3><div class="dep-list">' + dependentsHtml + '</div></div>'
          + errHtml
          + '</div>';
      } else if (inspectorTab === 'output') {
        if (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint) {
          tabBodyHtml = '<div class="inspector-empty">Live &amp; historical agent logs require the visualization server (<code>aamf visualize</code> or <code>aamf run --visualize</code>).</div>';
        } else if (!detail) {
          tabBodyHtml = '<div class="inspector-empty">Loading agent output and logs…</div>';
        } else {
          const sortedInvs = sortNewestFirst(detail.invocations, (i) => i.startedAt);
          const invOpts = sortedInvs.map((inv) => {
            const sym = inv.status === 'running' ? '● LIVE' : inv.status === 'unsettled' ? '○ UNSETTLED' : inv.status === 'ok' ? '✓' : '✕';
            const dur = inv.durationMs ? ' · ' + fmtDuration(inv.durationMs) : '';
            const cost = inv.costUsd > 0 ? ' · est. ' + fmtCost(inv.costUsd) : '';
            const logMark = inv.hasLogFile ? '' : ' (metadata only)';
            return '<option value="' + esc(inv.id) + '"' + (inv.id === (selectedInvocationId || detail.selectedInvocationId) ? ' selected' : '') + '>'
              + esc(sym + ' ' + inv.role + ' #' + inv.attempt + ' [' + inv.model + ']' + dur + cost + logMark)
              + '</option>';
          }).join('');

          const chosenInv = sortedInvs.find((i) => i.id === (selectedInvocationId || detail.selectedInvocationId));
          const outputText = rawOutputMode ? detail.outputRaw : detail.outputFormatted;
          let consoleContent = outputText;
          if (!consoleContent) {
            const latestCmdOut = sortNewestFirst(detail.attempts, (a) => a.createdAt).find((a) => a.commandOutput);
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

          const newestLogs = sortNewestFirst(detail.logs, (l) => l.timestamp);
          tabBodyHtml = '<div class="inspector-tab-content">'
            + '<div class="dep-section"><h3>Agent Output</h3>'
            + (sortedInvs.length > 0
              ? '<div class="log-controls">'
                + '<select class="ctrl-select" id="inv-select" style="flex:1;min-width:160px">' + invOpts + '</select>'
                + '<button type="button" class="ctrl-btn" id="toggle-raw">' + (rawOutputMode ? 'Formatted' : 'Raw') + '</button>'
                + '<label style="font-size:11px;color:var(--muted);display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="toggle-follow"' + (followLiveOutput ? ' checked' : '') + ' /> Follow</label>'
                + '</div>'
              : '')
            + '<pre class="log-console" id="agent-output-console">' + esc(consoleContent) + '</pre>'
            + (detail.outputTruncated ? '<div class="card-meta">Showing latest 64 KB of output.</div>' : '')
            + '</div>'
            + '<div class="dep-section"><h3>Task Timeline (newest first)</h3><div class="timeline-list">' + renderLogRows(newestLogs) + '</div></div>'
            + '</div>';
        }
      } else {
        if (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint) {
          tabBodyHtml = '<div class="inspector-empty">Historical attempts and gate results require the visualization server.</div>';
        } else if (!detail) {
          tabBodyHtml = '<div class="inspector-empty">Loading invocations, attempts, and gates…</div>';
        } else {
          const sortedAttempts = sortNewestFirst(detail.attempts, (a) => a.createdAt);
          const sortedGates = sortNewestFirst(detail.gates, (g) => g.createdAt);
          const sortedInvs = sortNewestFirst(detail.invocations, (i) => i.startedAt);
          const failedGateCount = sortedGates.filter((g) => !g.passed).length;

          const attemptCards = sortedAttempts.length > 0
            ? sortedAttempts.map((a, idx) => {
                const ts = a.createdAt ? '<span class="card-meta">' + esc(a.createdAt.slice(11, 19)) + '</span>' : '';
                const badge = '<span class="mini-badge ' + (a.status === 'failed' ? 'mini-fail' : 'mini-ok') + '">' + esc(a.status) + '</span>';
                const cardBody = (a.createdAt ? '<div class="card-meta">' + esc(a.createdAt) + '</div>' : '')
                  + (a.summary ? '<div class="card-meta">' + esc(a.summary) + '</div>' : '')
                  + renderFindingsHtml(a.findings)
                  + (a.commandOutput ? '<details><summary style="cursor:pointer;font-size:11px;color:var(--accent)">Build / Test Command Output</summary><pre class="log-console" style="max-height:180px;margin-top:6px">' + esc(a.commandOutput) + '</pre></details>' : '');
                return renderCardDetails(node.id + ':att:' + a.attemptId, idx === 0 || a.status === 'failed', a.attemptId, ts + badge, cardBody);
              }).join('')
            : '<div class="muted" style="font-size:12px">No attempts recorded yet.</div>';

          const gateCards = sortedGates.length > 0
            ? sortedGates.map((g, idx) => {
                const countMeta = g.findings.length > 0 ? '<span class="card-meta">' + g.findings.length + ' finding' + (g.findings.length === 1 ? '' : 's') + '</span>' : '';
                const ts = g.createdAt ? '<span class="card-meta">' + esc(g.createdAt.slice(11, 19)) + '</span>' : '';
                const badge = '<span class="mini-badge ' + (g.passed ? 'mini-ok' : 'mini-fail') + '">' + (g.passed ? 'PASS' : 'FAIL') + '</span>';
                const cardBody = '<div class="card-meta">' + esc(g.createdAt) + '</div>'
                  + renderFindingsHtml(g.findings, '<div class="muted" style="font-size:11.5px">No findings reported.</div>');
                return renderCardDetails(node.id + ':gate:' + idx + ':' + g.gateName + ':' + g.createdAt, !g.passed, g.gateName, countMeta + ts + badge, cardBody);
              }).join('')
            : '<div class="muted" style="font-size:12px">No verification gate results recorded yet.</div>';

          const invCards = sortedInvs.length > 0
            ? sortedInvs.map((inv, idx) => {
                const badgeCls = inv.status === 'ok' ? 'mini-ok' : inv.status === 'running' ? 'mini-run' : inv.status === 'unsettled' ? '' : 'mini-fail';
                const ts = inv.startedAt ? '<span class="card-meta">' + esc(inv.startedAt.slice(11, 19)) + '</span>' : '';
                const badge = '<span class="mini-badge ' + badgeCls + '">' + esc(inv.status) + '</span>';
                const model = Object.keys(inv.usageByModel || {}).join(', ') || inv.model;
                const usage = inv.status === 'running' ? 'pending' : inv.usageStatus || 'unknown';
                const cardBody = '<div class="card-meta">' + esc(model) + (inv.durationMs ? ' · ' + fmtDuration(inv.durationMs) : '') + ' · est. ' + fmtCost(inv.costUsd) + '</div>'
                  + '<div class="card-meta">Usage: ' + esc(usage) + ' · ' + inv.inputTokens.toLocaleString() + ' in (' + inv.cachedTokens.toLocaleString() + ' cache reads' + (inv.cacheWriteTokens != null ? ', ' + inv.cacheWriteTokens.toLocaleString() + ' cache writes' : '') + ') / ' + inv.outputTokens.toLocaleString() + ' out</div>'
                  + (inv.error ? '<div class="error-box" style="padding:6px;font-size:11px">' + esc(inv.error) + '</div>' : '')
                  + (inv.hasLogFile ? '<div><button type="button" class="dep-chip" data-view-inv="' + esc(inv.id) + '">View Agent Output →</button></div>' : '');
                return renderCardDetails(node.id + ':inv:' + inv.id, idx === 0 || inv.status === 'running' || inv.status === 'failed', inv.role + ' #' + inv.attempt, ts + badge, cardBody);
              }).join('')
            : '<div class="muted" style="font-size:12px">No agent invocations recorded yet.</div>';

          tabBodyHtml = '<div class="inspector-tab-content">'
            + renderCollapsibleSection(node.id + ':sec:gates', 'Verification Gates (' + sortedGates.length + ')', (sortedGates.length - failedGateCount) + ' pass · ' + failedGateCount + ' fail', gateCards)
            + renderCollapsibleSection(node.id + ':sec:attempts', 'Recorded Attempts (' + sortedAttempts.length + ')', 'newest first', attemptCards)
            + renderCollapsibleSection(node.id + ':sec:invs', 'Agent Invocations (' + sortedInvs.length + ')', 'newest first', invCards)
            + '</div>';
        }
      }

      body.innerHTML = headerHtml + tabBodyHtml;

      body.querySelectorAll('details[data-collapse-key]').forEach((det) => {
        det.addEventListener('toggle', () => {
          collapseState.set(det.getAttribute('data-collapse-key'), det.open);
        });
      });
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
      body.scrollTop = prevBodyScrollTop;
    }

    function shortStage4Gate(name) {
      for (const rule of CONFIG.stage4GateLabels) {
        if (rule.suffix && name.endsWith(rule.suffix)) return rule.label;
        if (rule.includes && name.includes(rule.includes)) return rule.label;
      }
      return name;
    }

    function stage4StatusMeta(status, currentRound) {
      const base = CONFIG.stage4StatusMeta[status] || CONFIG.stage4StatusMeta.failed;
      const label = base.appendRound && currentRound > 0 ? base.label + ' (Round ' + currentRound + ')' : base.label;
      return { cls: base.cls, label, live: base.live };
    }

    function computeLiveStage4Elapsed(s4, runStatus) {
      if (runStatus === 'running' && s4.startedAt) {
        const startMs = Date.parse(s4.startedAt);
        if (Number.isFinite(startMs)) return Math.max(s4.elapsedMs || 0, Date.now() - startMs);
      }
      return s4.elapsedMs || 0;
    }

    function renderStage4GateCard(g) {
      const key = 's4:gate:' + g.gateName;
      const badge = g.passed ? '<span class="mini-badge mini-ok">✓ PASS</span>' : '<span class="mini-badge mini-fail">✕ FAIL</span>';
      const findingsHtml = !g.passed && g.findings && g.findings.length > 0
        ? '<details class="stage4-gate-findings" data-collapse-key="' + esc(key) + '"' + (isSectionOpen(key, true) ? ' open' : '') + '>'
          + '<summary>Failure details (' + g.findingCount + ')</summary><div class="stage4-findings-list">'
          + g.findings.map((f) =>
              '<div class="finding-row sev-' + esc(f.severity) + '"><strong>[' + esc(f.severity) + '/' + esc(f.category) + ']</strong>'
              + (f.filePath ? ' <code>' + esc(f.filePath) + (f.line != null ? ':' + f.line : '') + '</code>' : '')
              + ' ' + esc(f.message) + '</div>',
            ).join('')
          + (g.findingCount > g.findings.length ? '<div class="card-meta">+' + (g.findingCount - g.findings.length) + ' more finding(s)</div>' : '')
          + '</div></details>'
        : '';
      return '<div class="stage4-gate-card ' + (g.passed ? 'stage4-gate-pass' : 'stage4-gate-fail') + '" data-stage4-gate="' + esc(g.gateName) + '">'
        + '<div class="stage4-gate-top"><span class="stage4-gate-name" title="' + esc(g.gateName) + '">' + esc(g.gateName) + '</span>' + badge + '</div>'
        + '<div class="stage4-gate-meta"><span>' + g.findingCount + ' finding' + (g.findingCount === 1 ? '' : 's') + '</span><span>tree ' + esc(String(g.treeOid || '').slice(0, 8)) + '</span></div>'
        + findingsHtml + '</div>';
    }

    function renderStage4RoundRow(r) {
      const scopeTag = r.scopeId && r.scopeId !== 'verified' ? ' <span class="stage4-scope-tag">' + esc(r.scopeId) + '</span>' : '';
      const gateBadges = (r.gates || []).map((g) =>
        '<span class="stage4-mini-gate ' + (g.passed ? 'pass' : 'fail') + '" title="' + esc(g.gateName) + '">' + esc(shortStage4Gate(g.gateName)) + ' ' + (g.passed ? '✓' : '✕') + '</span>',
      ).join('');
      let resolverHtml = '<span class="muted">—</span>';
      let notesHtml = r.passed ? '<span class="muted">All gates passed</span>' : '<span class="muted">—</span>';
      if (r.resolver) {
        const rv = r.resolver;
        const attemptsText = r.resolverAttempts > 1 ? ' · ' + r.resolverAttempts + ' attempts' : '';
        if (rv.status === 'running') {
          const startMs = rv.startedAt ? Date.parse(rv.startedAt) : NaN;
          const liveDur = rv.startedAt && Number.isFinite(startMs)
            ? ' · <span data-live-started-at="' + esc(rv.startedAt) + '">' + esc(fmtDuration(Math.max(0, Date.now() - startMs))) + '</span>'
            : '';
          resolverHtml = '<span class="mini-badge mini-run">● running…</span>'
            + '<span class="card-meta">#' + rv.attempt + (rv.model ? ' · ' + esc(rv.model) : '') + esc(attemptsText) + liveDur + '</span>';
          notesHtml = '<span>' + esc('In-flight ' + rv.role + ' (attempt #' + rv.attempt + (rv.model ? ' · ' + rv.model : '') + ')') + '</span>';
        } else if (rv.status === 'unsettled') {
          resolverHtml = '<span class="mini-badge">Unsettled</span>';
          notesHtml = '<span class="muted">No final invocation receipt</span>';
        } else {
          const bCls = rv.status === 'ok' ? 'mini-ok' : 'mini-fail';
          const metaParts = [];
          if (r.resolverAttempts > 1) metaParts.push(r.resolverAttempts + ' attempts');
          if (rv.durationMs != null) metaParts.push(fmtDuration(rv.durationMs));
          if (rv.costUsd != null && rv.costUsd > 0) metaParts.push(fmtCost(rv.costUsd));
          resolverHtml = '<span class="mini-badge ' + bCls + '">' + (rv.status === 'ok' ? '✓ ' : '✕ ') + esc(rv.status) + '</span>'
            + (metaParts.length > 0 ? '<span class="card-meta">' + esc(metaParts.join(' · ')) + '</span>' : '');
          if (rv.error) notesHtml = '<span class="stage4-note-text">' + esc(trunc(rv.error, 140)) + '</span>';
          else if (rv.status === 'ok') notesHtml = '<span class="muted">Workspace edits promoted for next round</span>';
        }
      }
      return '<tr><td class="stage4-col-round"><strong>#' + r.round + '</strong>' + scopeTag + '</td>'
        + '<td class="stage4-col-tree"><code>' + esc(String(r.treeOid || '').slice(0, 8)) + '</code></td>'
        + '<td class="stage4-col-gates"><div class="stage4-mini-gates">' + gateBadges + '</div></td>'
        + '<td class="stage4-col-findings">' + r.findingCount + '</td>'
        + '<td class="stage4-col-resolver"><div class="stage4-resolver-cell">' + resolverHtml + '</div></td>'
        + '<td class="stage4-col-notes">' + notesHtml + '</td></tr>';
    }

    function renderStage4Panel() {
      const panel = $('stage4-panel');
      if (!panel) return;
      const s = current.snapshot;
      const runStatus = resolveClientRunStatus(s);
      const s4 = s.stage4 || (s.currentStage >= 4 ? {
        status: runStatus === 'completed' ? 'passed' : (runStatus === 'failed' || runStatus === 'stopped') ? 'failed' : 'verifying',
        currentRound: 0, totalCostUsd: 0, totalDurationMs: 0, elapsedMs: 0,
        latestGates: [], rounds: [], openObligations: { total: 0, byUnit: [], byKind: {} },
      } : null);

      if (!s4) {
        panel.classList.remove('visible', 'collapsed');
        panel.innerHTML = '';
        return;
      }

      const prevBody = $('stage4-body');
      const prevScrollTop = prevBody ? prevBody.scrollTop : 0;
      const sm = stage4StatusMeta(s4.status, s4.currentRound);
      const roundLabel = s4.maxRounds != null
        ? 'Round ' + s4.currentRound + ' / ' + s4.maxRounds
        : s4.currentRound > 0 ? 'Round ' + s4.currentRound : 'Starting…';
      const gatesHtml = (s4.latestGates && s4.latestGates.length > 0)
        ? s4.latestGates.map(renderStage4GateCard).join('')
        : '<div class="muted" style="font-size:12px">Cold-cache workspace verification in progress — gate results will appear once the first pass completes.</div>';
      const newestRounds = [...(s4.rounds || [])].reverse();
      const ob = s4.openObligations || { total: 0, byUnit: [], byKind: {} };
      const kindSummary = Object.entries(ob.byKind || {}).sort(([, a], [, b]) => b - a).map(([k, v]) => k + ': ' + v).join(' · ');
      const obChipsHtml = ob.byUnit && ob.byUnit.length > 0
        ? ob.byUnit.map((bucket) => {
            const title = Object.entries(bucket.byKind || {}).sort(([, a], [, b]) => b - a).map(([k, v]) => k + ': ' + v).join(', ');
            return '<span class="stage4-ob-chip" title="' + esc(title) + '"><strong>' + esc(bucket.unitId) + '</strong><span class="stage4-ob-count">' + bucket.count + '</span></span>';
          }).join('')
        : '<span class="mini-badge mini-ok">✓ All obligations closed</span>';

      panel.classList.add('visible');
      panel.classList.toggle('collapsed', stage4Collapsed);
      panel.innerHTML = '<div class="stage4-head"><div class="stage4-head-left">'
        + '<span class="stage4-title">Stage 4: Finalize &amp; Certify</span>'
        + '<span class="pill ' + sm.cls + '" id="stage4-status-pill">' + (sm.live ? '<span class="live-dot"></span>' : '') + esc(sm.label) + '</span>'
        + '<span class="pill pill-mono" id="stage4-round-pill">' + esc(roundLabel) + '</span></div>'
        + '<div class="stage4-head-right">'
        + '<span class="stage4-meta-text" id="stage4-meta-text">Stage 4 estimate: ' + esc(fmtCost(s4.totalCostUsd)) + ' · Elapsed: <span id="stage4-elapsed">' + esc(fmtDuration(computeLiveStage4Elapsed(s4, runStatus))) + '</span></span>'
        + '<button type="button" class="ctrl-btn" id="stage4-toggle">' + (stage4Collapsed ? 'Show Details' : 'Hide Details') + '</button></div></div>'
        + '<div class="stage4-body" id="stage4-body">'
        + '<div class="stage4-section"><div class="stage4-section-head"><span>Latest Verification Gates</span></div><div class="stage4-gates-grid">' + gatesHtml + '</div></div>'
        + (newestRounds.length > 0
          ? '<div class="stage4-section"><div class="stage4-section-head"><span>Convergence Timeline (' + newestRounds.length + ' round' + (newestRounds.length === 1 ? '' : 's') + ', newest first)</span></div>'
            + '<div class="stage4-table-wrap"><table class="stage4-rounds-table"><thead><tr><th>Round</th><th>Tree</th><th>Gates</th><th>Findings</th><th>Resolver</th><th>Notes</th></tr></thead><tbody>' + newestRounds.map(renderStage4RoundRow).join('') + '</tbody></table></div></div>'
          : '')
        + '<div class="stage4-section"><div class="stage4-section-head"><span>Open Obligations (' + ob.total + ')</span>' + (kindSummary ? '<span class="card-meta">' + esc(kindSummary) + '</span>' : '') + '</div><div class="stage4-ob-chips">' + obChipsHtml + '</div></div>'
        + '</div>';

      const toggleBtn = $('stage4-toggle');
      if (toggleBtn) {
        toggleBtn.addEventListener('click', () => {
          stage4Collapsed = !stage4Collapsed;
          panel.classList.toggle('collapsed', stage4Collapsed);
          toggleBtn.textContent = stage4Collapsed ? 'Show Details' : 'Hide Details';
        });
      }
      panel.querySelectorAll('details[data-collapse-key]').forEach((det) => {
        det.addEventListener('toggle', () => {
          collapseState.set(det.getAttribute('data-collapse-key'), det.open);
        });
      });
      const nextBody = $('stage4-body');
      if (nextBody) nextBody.scrollTop = prevScrollTop;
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
      const cov = s.usageCoverage;
      $('kpi-tokens').title = cov.complete + ' complete, ' + cov.partial + ' partial, ' + cov.unavailable + ' unavailable, ' + cov.unknown + ' unknown';
      $('kpi-tokens').textContent = cov.complete + '/' + s.invocations + ' calls fully metered · ' + (s.cacheHitRate * 100).toFixed(1) + '% cache hit · ' + s.cacheWriteTokens.toLocaleString() + ' cache writes · ' + s.inputTokens.toLocaleString() + ' in / ' + s.outputTokens.toLocaleString() + ' out';

      $('kpi-workers').textContent = s.maxWorkers !== undefined ? s.activeWorkers + ' / ' + s.maxWorkers : String(s.activeWorkers);
      $('kpi-merge').textContent = 'width: ' + s.effectiveParallelWidth + ' · wait: ' + s.mergeQueueWaitMs + 'ms · rebases: ' + s.rebaseRetries;

      renderStage4Panel();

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

    function renderActivityDrawerList() {
      const el = $('activity-list');
      const sub = $('activity-subtitle');
      const filtered = activityWarnOnly
        ? activityLogsCache.filter((l) => {
            const lvl = (l.level || '').toLowerCase();
            return lvl === 'warn' || lvl === 'error';
          })
        : activityLogsCache;
      const newest = sortNewestFirst(filtered, (l) => l.timestamp);
      if (el) {
        el.innerHTML = renderLogRows(newest);
      }
      if (sub) {
        sub.textContent = 'Showing ' + newest.length + ' event' + (newest.length === 1 ? '' : 's') + ' from migration.log (newest first)';
      }
    }

    async function refreshActivityLog() {
      if (!activityOpen || (!CONFIG.liveEndpoint && !CONFIG.pollEndpoint)) return;
      try {
        const res = await fetch('/api/logs', { cache: 'no-store' });
        if (!res.ok) return;
        const data = await res.json();
        activityLogsCache = Array.isArray(data.logs) ? data.logs : [];
        renderActivityDrawerList();
      } catch {
        // Ignore transient log poll errors
      }
    }

    function setActivityOpen(open) {
      activityOpen = open;
      const drawer = $('activity-drawer');
      if (drawer) drawer.classList.toggle('open', open);
      const btn = $('toggle-activity');
      if (btn) btn.classList.toggle('active', open);
      if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
      if (open) {
        void refreshActivityLog();
        activityTimer = setInterval(() => {
          if (resolveClientRunStatus(current.snapshot) === 'running') {
            void refreshActivityLog();
          }
        }, 2000);
      }
    }

    const toggleActivityBtn = $('toggle-activity');
    if (toggleActivityBtn) {
      toggleActivityBtn.addEventListener('click', () => { setActivityOpen(!activityOpen); });
    }
    const activityFilterBtn = $('activity-filter');
    if (activityFilterBtn) {
      activityFilterBtn.addEventListener('click', () => {
        activityWarnOnly = !activityWarnOnly;
        activityFilterBtn.classList.toggle('active', activityWarnOnly);
        activityFilterBtn.textContent = activityWarnOnly ? 'Warn & Error' : 'All Levels';
        renderActivityDrawerList();
      });
    }
    $('activity-close').addEventListener('click', () => { setActivityOpen(false); });
    const mainGridEl = $('main-grid');
    const resizerEl = $('inspector-resizer');
    const INSPECTOR_WIDTH_KEY = 'aamf-visualizer-inspector-width';
    let customInspectorWidth = null;

    function clampInspectorWidth(px) {
      return Math.max(280, Math.min(Math.max(360, Math.floor(window.innerWidth - 220)), Math.round(px)));
    }

    function applyInspectorWidth(px, persist) {
      if (!mainGridEl) return;
      if (px === null) {
        customInspectorWidth = null;
        mainGridEl.style.removeProperty('--inspector-width');
        $('inspector-expand').textContent = 'Expand';
        if (persist) { try { localStorage.removeItem(INSPECTOR_WIDTH_KEY); } catch {} }
        return;
      }
      const clamped = clampInspectorWidth(px);
      customInspectorWidth = clamped;
      mainGridEl.style.setProperty('--inspector-width', clamped + 'px');
      $('inspector-expand').textContent = clamped >= Math.min(640, window.innerWidth * 0.52) ? 'Collapse' : 'Expand';
      if (persist) { try { localStorage.setItem(INSPECTOR_WIDTH_KEY, String(clamped)); } catch {} }
    }

    try {
      const savedW = Number(localStorage.getItem(INSPECTOR_WIDTH_KEY));
      if (Number.isFinite(savedW) && savedW >= 280) applyInspectorWidth(savedW, false);
    } catch {}

    $('inspector-expand').addEventListener('click', () => {
      const currentW = $('inspector') ? $('inspector').getBoundingClientRect().width : 400;
      const targetExpanded = Math.min(720, Math.round(window.innerWidth * 0.6));
      applyInspectorWidth(currentW >= targetExpanded - 40 ? null : targetExpanded, true);
    });

    if (resizerEl && mainGridEl) {
      let resizing = false;
      resizerEl.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        resizing = true;
        resizerEl.classList.add('dragging');
        document.body.classList.add('resizing-inspector');
      });
      window.addEventListener('mousemove', (ev) => {
        if (!resizing) return;
        applyInspectorWidth(mainGridEl.getBoundingClientRect().right - ev.clientX, false);
      });
      window.addEventListener('mouseup', () => {
        if (!resizing) return;
        resizing = false;
        resizerEl.classList.remove('dragging');
        document.body.classList.remove('resizing-inspector');
        if (customInspectorWidth !== null) applyInspectorWidth(customInspectorWidth, true);
      });
      resizerEl.addEventListener('dblclick', () => { applyInspectorWidth(null, true); });
      window.addEventListener('resize', () => {
        if (customInspectorWidth !== null) applyInspectorWidth(customInspectorWidth, false);
      });
    }

    for (const id of ['inspector', 'activity-drawer', 'stage4-panel']) {
      const el = $(id);
      if (el) el.addEventListener('wheel', (ev) => { ev.stopPropagation(); }, { passive: true });
    }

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
        const layout = activeLayout();
        const grp = mode === 'tasks' && Array.isArray(layout.groups)
          ? layout.groups.filter((g) => g.unitId === unitFilter)
          : [];
        const matching = grp.length > 0 ? grp : layout.nodes.filter((n) => n.unitId === unitFilter);
        if (matching.length > 0) fitNodes(matching, 0.2, 1.0);
      }
    });
    $('search-input').addEventListener('input', (ev) => { searchQuery = ev.target.value; applyHighlights(); });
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

    function tickStage4LiveDurations() {
      const s = current.snapshot;
      if (!s || !s.stage4 || resolveClientRunStatus(s) !== 'running') return;
      const el = $('stage4-elapsed');
      if (el) el.textContent = fmtDuration(computeLiveStage4Elapsed(s.stage4, 'running'));
      const now = Date.now();
      document.querySelectorAll('[data-live-started-at]').forEach((node) => {
        const startMs = Date.parse(node.getAttribute('data-live-started-at') || '');
        if (Number.isFinite(startMs)) node.textContent = fmtDuration(Math.max(0, now - startMs));
      });
    }

    if (CONFIG.liveEndpoint || CONFIG.pollEndpoint) {
      setInterval(tickStage4LiveDurations, 5000);
    }

    renderAll(true);
  })();
  </script>
</body>
</html>
`;
}

/**
 * Compute ELK layouts and render the complete, self-contained HTML migration
 * visualization dashboard.
 */
export async function renderMigrationVisualizerHtml(
  snapshot: ProgressSnapshot,
  options: VisualizerRenderOptions = {},
): Promise<string> {
  const payload = await buildVisualizerPayload(snapshot);
  return renderVisualizerPayloadHtml(payload, options);
}
