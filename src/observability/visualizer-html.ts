/**
 * Self-contained HTML + inline SVG renderer for the AAMF migration
 * visualization dashboard.
 *
 * Composes modular UI submodules (`visualizer-ui/styles.ts`,
 * `visualizer-ui/svg.ts`, `visualizer-ui/client.ts`) into a zero-external-
 * dependency single-file HTML document that works identically as an offline
 * static snapshot (`<stateDir>/progress.html`) and as a live SSE-updated web
 * dashboard served by `MigrationVisualizerServer`.
 *
 * @module observability/visualizer-html
 */

import { createHash } from 'node:crypto';
import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  createEmptyTaskGraphLayout,
  createEmptyUnitGraphLayout,
  type GraphLayoutTelemetry,
  type StateVisualStyle,
  type TaskGraphLayout,
  type UnitGraphLayout,
} from './graph-layout.js';
import { formatCostUsd as formatCostUsdImpl } from './node-inspector.js';
import { formatUsageCoverage } from './usage.js';
import type {
  ProgressSnapshot,
  RunProcessStatus,
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4PhaseStatus,
  Stage4ProgressView,
  Stage4RoundView,
  Stage4WaveSummary,
  Stage4WaveWorkerStatus,
  Stage4WaveWorkerSummary,
} from './progress.js';
import { renderVisualizerClientScript } from './visualizer-ui/client.js';
import {
  formatStage4RoundPillLabel as formatStage4RoundPillLabelImpl,
  formatStage4StepperRoundLabel as formatStage4StepperRoundLabelImpl,
  serializeConvergenceFunctions,
} from './visualizer-ui/convergence-format.js';
import { renderVisualizerStyles } from './visualizer-ui/styles.js';
import {
  EDGE_COLORS,
  escapeHtml as escapeHtmlImpl,
  formatCompactDuration as formatCompactDurationImpl,
  formatDuration as formatDurationImpl,
  renderGraphSvg,
  truncateText as truncateTextImpl,
} from './visualizer-ui/svg.js';

const escapeHtml = escapeHtmlImpl;
const formatDuration = formatDurationImpl;
const formatCompactDuration = formatCompactDurationImpl;
const formatCostUsd = formatCostUsdImpl;
const truncateText = truncateTextImpl;
const formatStage4RoundPillLabel = formatStage4RoundPillLabelImpl;
const formatStage4StepperRoundLabel = formatStage4StepperRoundLabelImpl;

export { escapeHtml, renderGraphSvg };
export { formatStage4RoundPillLabel, formatStage4StepperRoundLabel };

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
  readonly topologyHash: string;
}

/**
 * Compute a deterministic hash over the unit + task graph topology so clients
 * polling `/api/state` or receiving SSE snapshots can patch SVG DOM in-place
 * when topology is unchanged.
 */
export function computeTopologyHash(snapshot: ProgressSnapshot): string {
  const unitSig = snapshot.units
    .map((u) => `${u.unitId}:${[...u.dependsOn].sort().join(',')}`)
    .sort()
    .join('|');
  const taskSig = snapshot.tasks
    .map((t) => `${t.taskId}@${t.unitId}:${[...t.dependsOn].sort().join(',')}:${t.estimatedLines ?? 0}:${[...(t.ownedPaths ?? [])].sort().join(',')}`)
    .sort()
    .join('|');
  return createHash('sha256').update(`${unitSig}#${taskSig}#${JSON.stringify(snapshot.wideUnitThresholds ?? snapshot.wideUnit ?? {})}`).digest('hex').slice(0, 16);
}

const DEFAULT_STAGES: readonly { readonly stage: number; readonly shortLabel: string; readonly title: string }[] =
  Object.freeze([
    { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline' },
    { stage: 1, shortLabel: 'Stage 1', title: 'Architect' },
    { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze' },
    { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify' },
    { stage: 4, shortLabel: 'Stage 4', title: 'Functional & Oracle' },
    { stage: 5, shortLabel: 'Stage 5', title: 'Parity Audit & Finalize' },
  ]);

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

function resolveRunStatus(snapshot: ProgressSnapshot): RunProcessStatus {
  if (snapshot.runStatus) return snapshot.runStatus;
  if (snapshot.runId === 'waiting') return 'waiting';
  if (snapshot.runId === 'plan-preview') return 'plan-preview';
  if (snapshot.safePoints.some((sp) => sp.name === 'final' && sp.activeLine !== false)) return 'completed';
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
  const base = RUN_STATUS_META[status];
  return status === 'running' && runPid !== undefined
    ? { ...base, label: `RUNNING · PID ${runPid}` }
    : base;
}

function renderLegendHtml(
  order: readonly string[],
  styles: Readonly<Record<string, StateVisualStyle>>,
  counts: Readonly<Record<string, number>>,
  lifecycleCount = 0,
): string {
  const chips = order
    .map((state) => {
      const s = styles[state]!;
      const count = counts[state] ?? 0;
      return (
        `<button type="button" class="legend-chip" data-legend-state="${escapeHtml(state)}" title="${escapeHtml(s.description)}">`
        + `<span class="legend-swatch" style="background:${s.accent};border-color:${s.stroke}">${s.symbol}</span>`
        + `<span>${escapeHtml(s.label)}</span>`
        + `<span class="legend-count">${count}</span>`
        + '</button>'
      );
    })
    .join('');
  const milestoneNote =
    lifecycleCount > 0 ? `<span class="legend-milestone-note">(+${lifecycleCount} milestones)</span>` : '';
  return `<span class="legend-title">State Legend</span>${chips}${milestoneNote}`;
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

interface Stage4WaveOutcomePresentation {
  readonly cls: string;
  readonly dotCls: string;
  readonly sym: string;
  readonly label: string;
}

const STAGE4_WAVE_OUTCOME_META: Readonly<Record<Stage4WaveWorkerStatus, Stage4WaveOutcomePresentation>> =
  Object.freeze({
    running: { cls: 'wave-pill-running', dotCls: 'wave-dot-running', sym: '●', label: 'Running…' },
    completed: { cls: 'wave-pill-completed', dotCls: 'wave-dot-completed', sym: '●', label: 'Completed' },
    merged: { cls: 'wave-pill-merged', dotCls: 'wave-dot-merged', sym: '✓', label: 'Merged' },
    conflicted: { cls: 'wave-pill-conflicted', dotCls: 'wave-dot-conflicted', sym: '⊘', label: 'Conflict' },
    regressed: { cls: 'wave-pill-regressed', dotCls: 'wave-dot-regressed', sym: '✗', label: 'Regressed' },
    'no-edits': { cls: 'wave-pill-no-edits', dotCls: 'wave-dot-no-edits', sym: '–', label: 'No edits' },
    failed: { cls: 'wave-pill-failed', dotCls: 'wave-dot-failed', sym: '✕', label: 'Failed' },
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

function renderStage4GateCardHtml(gate: Stage4GateStatus): string {
  const statusBadge = gate.passed
    ? '<span class="mini-badge mini-ok">✓ PASS</span>'
    : '<span class="mini-badge mini-fail">✕ FAIL</span>';
  const countText = `${gate.findingCount} finding${gate.findingCount === 1 ? '' : 's'}`;
  const findingsHtml =
    !gate.passed && gate.findings.length > 0
      ? `<details class="stage4-gate-findings collapsible-section" data-details-key="s4-gate:${escapeHtml(gate.gateName)}" open>`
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

function renderStage4FamilyChipsHtml(families: readonly string[], itemCount: number): string {
  const maxChips = 4;
  const shown = families.slice(0, maxChips);
  const overflow = families.length - shown.length;
  const chips = shown
    .map((f) => `<span class="stage4-family-chip" title="${escapeHtml(f)}">${escapeHtml(f.replace(/^unit:/, ''))}</span>`)
    .join('');
  const extra = overflow > 0 ? `<span class="stage4-family-chip">+${overflow}</span>` : '';
  const count = itemCount > 0 ? `<span class="stage4-item-count">${itemCount} item${itemCount === 1 ? '' : 's'}</span>` : '';
  return `<div class="stage4-family-chips">${chips}${extra}${count}</div>`;
}

function renderStage4WavePillHtml(status: Stage4WaveWorkerStatus): string {
  const m = STAGE4_WAVE_OUTCOME_META[status] ?? STAGE4_WAVE_OUTCOME_META.completed;
  const icon = status === 'running' ? '<span class="live-dot"></span>' : `<span>${m.sym}</span>`;
  return `<span class="wave-pill ${m.cls}">${icon}${escapeHtml(m.label)}</span>`;
}

function renderStage4WorkerDurationHtml(worker: Stage4WaveWorkerSummary, refMs: number): string {
  if (worker.status === 'running' && worker.startedAt) {
    const startMs = Date.parse(worker.startedAt);
    const initial = Number.isFinite(startMs) && Number.isFinite(refMs) ? Math.max(0, refMs - startMs) : 0;
    return `<span data-live-started-at="${escapeHtml(worker.startedAt)}">${escapeHtml(formatDuration(initial))}</span>`;
  }
  const parts: string[] = [];
  if (worker.durationMs !== undefined) parts.push(formatDuration(worker.durationMs));
  if (worker.costUsd !== undefined && worker.costUsd > 0) parts.push(formatCostUsd(worker.costUsd));
  return parts.length > 0 ? `<span>${escapeHtml(parts.join(' · '))}</span>` : '';
}

function normalizeActiveInvocationsAsWave(activeInvs: readonly Stage4InvocationSummary[]): Stage4WaveSummary {
  return {
    clusterCount: activeInvs.length,
    runningCount: activeInvs.length,
    promotedCount: 0,
    skippedCount: 0,
    mergeStatus: 'pending',
    workers: activeInvs.map((inv, idx) => ({
      clusterId: `worker-${idx + 1}`,
      clusterIndex: idx,
      label: `${inv.role} #${inv.attempt}`,
      families: [],
      itemCount: 0,
      targetUnits: [],
      status: 'running',
      ...(inv.id !== undefined ? { invocationId: inv.id } : {}),
      ...(inv.model !== undefined ? { model: inv.model } : {}),
      ...(inv.startedAt !== undefined ? { startedAt: inv.startedAt } : {}),
    })),
  };
}

function renderStage4FanoutPanelHtml(
  wave: Stage4WaveSummary,
  roundNumber: number | undefined,
  refMs: number,
): string {
  const runningText =
    wave.runningCount > 0
      ? `${wave.runningCount} worker${wave.runningCount === 1 ? '' : 's'} running`
      : `All ${wave.clusterCount} workers finished`;
  const mergeText =
    wave.mergeStatus === 'merging'
      ? 'Merge: merging & verifying…'
      : wave.mergeStatus === 'completed'
        ? `Merge: ${wave.promotedCount} promoted · ${wave.skippedCount} deferred`
        : wave.mergeStatus === 'failed'
          ? 'Merge: interrupted'
          : 'Merge: pending';
  const cardsHtml = wave.workers
    .map((w) => {
      const durHtml = renderStage4WorkerDurationHtml(w, refMs);
      const modelHtml = w.model ? `<span class="stage4-model-pill" title="${escapeHtml(w.model)}">${escapeHtml(w.model)}</span>` : '';
      const outBtn = w.invocationId
        ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(w.invocationId)}">Inspect →</button>`
        : '';
      const chipsHtml = w.families.length > 0 || w.itemCount > 0
        ? renderStage4FamilyChipsHtml(w.families, w.itemCount)
        : '';
      return (
        `<div class="stage4-worker-card worker-${escapeHtml(w.status)}">`
        + '<div class="stage4-worker-top">'
        + `<span class="stage4-worker-label" title="${escapeHtml(w.label)}"><span class="stage4-worker-idx">W${w.clusterIndex + 1}</span>${escapeHtml(w.label)}</span>`
        + renderStage4WavePillHtml(w.status)
        + '</div>'
        + chipsHtml
        + `<div class="stage4-worker-foot"><span>${modelHtml}${modelHtml && durHtml ? ' ' : ''}${durHtml}</span>${outBtn}</div>`
        + '</div>'
      );
    })
    .join('');

  return (
    '<div class="stage4-fanout-panel" id="stage4-fanout-panel">'
    + '<div class="stage4-fanout-head">'
    + '<span class="stage4-fanout-title"><span class="live-dot"></span>Parallel Wave Fan-Out</span>'
    + '<div class="stage4-fanout-pills">'
    + `<span class="pill pill-mono">${escapeHtml(runningText)}</span>`
    + `<span class="pill pill-mono">${escapeHtml(mergeText)}</span>`
    + (roundNumber !== undefined ? `<span class="card-meta">Round #${roundNumber} · ${wave.clusterCount} clusters</span>` : '')
    + '</div></div>'
    + `<div class="stage4-fanout-grid">${cardsHtml}</div>`
    + '</div>'
  );
}

function renderStage4ActiveBannerHtml(s4: Stage4ProgressView, refMs: number): string {
  const activeInvs: readonly Stage4InvocationSummary[] =
    Array.isArray(s4.activeInvocations) && s4.activeInvocations.length > 0
      ? s4.activeInvocations
      : s4.activeInvocation
        ? [s4.activeInvocation]
        : [];
  const latestRound = s4.rounds[s4.rounds.length - 1];
  const latestWave = latestRound?.wave;
  const isActiveWave = Boolean(
    latestWave && (latestWave.runningCount > 0 || latestWave.mergeStatus === 'merging' || (latestWave.mergeStatus === 'pending' && activeInvs.length > 0)),
  );

  if (isActiveWave && latestWave) {
    return renderStage4FanoutPanelHtml(latestWave, latestRound?.round, refMs);
  }

  if (activeInvs.length > 1) {
    return renderStage4FanoutPanelHtml(normalizeActiveInvocationsAsWave(activeInvs), undefined, refMs);
  }

  if (activeInvs.length === 1) {
    const inv = activeInvs[0]!;
    const startMs = inv.startedAt ? Date.parse(inv.startedAt) : Number.NaN;
    const durHtml = inv.startedAt
      ? `<span class="card-meta" data-live-started-at="${escapeHtml(inv.startedAt)}">${escapeHtml(formatDuration(Number.isFinite(startMs) && Number.isFinite(refMs) ? Math.max(0, refMs - startMs) : 0))}</span>`
      : '';
    const outBtn = inv.id
      ? `<button type="button" class="ctrl-btn ctrl-btn-sm ctrl-btn-primary" data-open-output="${escapeHtml(inv.id)}">Inspect Output →</button>`
      : '';
    return (
      '<div class="stage4-active-bar" id="stage4-active-bar">'
      + '<div class="stage4-active-bar-left">'
      + '<span class="live-dot"></span>'
      + `<strong>Active ${escapeHtml(inv.role)} #${inv.attempt}</strong>`
      + (inv.model ? `<span class="stage4-model-pill">${escapeHtml(inv.model)}</span>` : '')
      + durHtml
      + '</div>'
      + `<div class="stage4-active-bar-right">${outBtn}</div>`
      + '</div>'
    );
  }

  return '';
}

function renderStage4WaveDetailsRowHtml(r: Stage4RoundView, wave: Stage4WaveSummary, isActiveWave: boolean, refMs: number): string {
  const lanesHtml = wave.workers
    .map((w) => {
      const durHtml = renderStage4WorkerDurationHtml(w, refMs);
      const outBtn = w.invocationId
        ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(w.invocationId)}">Output →</button>`
        : '';
      const noteText = w.error ?? w.summary;
      const noteHtml = noteText
        ? `<div class="stage4-wave-lane-note${w.error ? ' is-error' : ''}" title="${escapeHtml(noteText)}">${escapeHtml(truncateText(noteText, 160))}</div>`
        : '';
      return (
        '<div class="stage4-wave-lane">'
        + '<div class="stage4-wave-lane-main">'
        + `<span class="stage4-worker-idx">W${w.clusterIndex + 1}</span>`
        + `<strong title="${escapeHtml(w.label)}">${escapeHtml(w.label)}</strong>`
        + renderStage4FamilyChipsHtml(w.families, w.itemCount)
        + '</div>'
        + '<div class="stage4-wave-lane-right">'
        + (durHtml ? `<span class="card-meta">${durHtml}</span>` : '')
        + renderStage4WavePillHtml(w.status)
        + outBtn
        + '</div>'
        + noteHtml
        + '</div>'
      );
    })
    .join('');

  const noEditCount = wave.workers.filter((w) => w.status === 'no-edits').length;
  const failedCount = wave.workers.filter((w) => w.status === 'failed').length;
  const extra: string[] = [];
  if (noEditCount > 0) extra.push(`${noEditCount} no edits`);
  if (failedCount > 0) extra.push(`${failedCount} failed`);
  let mergeText: string;
  if (wave.mergeStatus === 'merging') {
    mergeText = '<span class="live-dot"></span> Merging &amp; verifying…';
  } else if (wave.mergeStatus === 'pending') {
    mergeText = `Pending 3-way merge (${wave.runningCount} worker${wave.runningCount === 1 ? '' : 's'} running)`;
  } else if (wave.mergeStatus === 'failed') {
    mergeText = `3-way merge did not complete${extra.length > 0 ? ` · ${extra.join(' · ')}` : ''}`;
  } else {
    mergeText = `3-way merge: ${wave.promotedCount} promoted · ${wave.skippedCount} deferred${extra.length > 0 ? ` · ${extra.join(' · ')}` : ''}`;
  }

  return (
    '<tr class="stage4-wave-detail-row"><td colspan="6">'
    + `<details class="stage4-wave-details collapsible-section" data-details-key="s4-wave:r${r.round}"${isActiveWave ? ' open' : ''}>`
    + `<summary>Fan-Out / Fan-In · ${wave.clusterCount} cluster lanes → 3-way merge</summary>`
    + `<div class="stage4-wave-lanes">${lanesHtml}</div>`
    + `<div class="stage4-wave-merge-bar${wave.mergeStatus === 'merging' ? ' merge-active' : ''}">`
    + `<span>↳ ${mergeText}</span>`
    + `<span class="card-meta">${wave.promotedCount}/${wave.clusterCount} promoted</span>`
    + '</div>'
    + '</details>'
    + '</td></tr>'
  );
}

function renderStage5WorkPackageRowHtml(round: Stage4RoundView, refMs: number): string {
  return (round.workPackageBatches ?? []).map((batch) => {
    const packages = batch.workPackages;
    const completed = packages.filter((pkg) => pkg.status === 'completed').length;
    const running = packages.filter((pkg) => pkg.status === 'running').length;
    const cards = packages.map((pkg) => {
      const statusLabel = pkg.status === 'completed' ? 'Completed' : pkg.status[0]!.toUpperCase() + pkg.status.slice(1);
      const badgeClass =
        pkg.status === 'completed' ? 'mini-ok' : pkg.status === 'running' ? 'mini-run' : pkg.status === 'failed' ? 'mini-fail' : 'mini-neutral';
      const duration =
        pkg.status === 'running'
          ? `<span data-live-started-at="${escapeHtml(pkg.startedAt)}">${escapeHtml(formatDuration(Math.max(0, refMs - Date.parse(pkg.startedAt))))}</span>`
          : pkg.durationMs !== undefined
            ? `<span>${escapeHtml(formatDuration(pkg.durationMs))}</span>`
            : '';
      const invocationStatus = pkg.resolverStatus
        ? `<span class="card-meta">Resolver ${escapeHtml(pkg.resolverStatus)}</span>`
        : '';
      const model = pkg.model
        ? `<span class="stage4-model-pill" title="${escapeHtml(pkg.model)}">${escapeHtml(pkg.model)}</span>`
        : '';
      const output = pkg.invocationId
        ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(pkg.invocationId)}">Inspect Output →</button>`
        : '';
      return `<article class="stage4-worker-card worker-${escapeHtml(pkg.status)} stage5-work-package-card">`
        + '<div class="stage4-worker-top">'
        + `<span class="stage4-worker-label" title="${escapeHtml(pkg.title)}"><span class="stage4-worker-idx">WP${pkg.index + 1}</span>${escapeHtml(pkg.title)}</span>`
        + `<span class="mini-badge ${badgeClass}">${pkg.status === 'running' ? '<span class="live-dot"></span>' : ''}${statusLabel}</span>`
        + '</div>'
        + `<div class="card-meta">${escapeHtml(pkg.workPackageId)} · ${pkg.index + 1}/${pkg.total}${invocationStatus ? ` · ${invocationStatus}` : ''}</div>`
        + `<div class="stage4-worker-foot"><span>${model}${model && duration ? ' ' : ''}${duration}${pkg.costUsd ? ` · ${escapeHtml(formatCostUsd(pkg.costUsd))}` : ''}</span>${output}</div>`
        + (pkg.error ? `<div class="stage5-work-package-error">${escapeHtml(pkg.error)}</div>` : '')
        + '</article>';
    }).join('');
    return '<tr class="stage5-work-packages-row"><td colspan="6">'
      + '<section class="stage5-work-package-panel">'
      + '<div class="stage4-fanout-head"><span class="stage4-fanout-title">Stage 5 Remediation Flow</span>'
      + `<div class="stage4-fanout-pills"><span class="pill pill-mono">${completed}/${packages.length} completed</span><span class="pill pill-mono">${running} running</span><span class="card-meta">Attempt #${batch.attempt || round.round}</span></div></div>`
      + '<div class="stage5-work-package-flow"><span class="stage5-flow-node">Audit findings</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Parallel resolver work packages</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Merge &amp; verify</span></div>'
      + `<div class="stage4-fanout-grid">${cards}</div>`
      + '</section></td></tr>';
  }).join('');
}

function renderStage4PanelContentHtml(
  s4: Stage4ProgressView,
  stageNum: 4 | 5 = 4,
  options: { readonly refMs?: number; readonly elapsedMs?: number; readonly unitFilter?: string; readonly kindFilter?: string } = {},
): string {
  const stageTitle =
    stageNum === 5
      ? 'Stage 5: Cross-Unit Parity Audit &amp; Finalization'
      : 'Stage 4: Functional &amp; Oracle Convergence';
  const stageShortName = stageNum === 5 ? 'Stage 5' : 'Stage 4';
  const statusMeta = getStage4StatusPresentation(s4.status, s4.currentRound);
  const roundLabel = formatStage4RoundPillLabel(s4);

  const substepsHtml =
    s4.substeps && s4.substeps.length > 0
      ? `<div class="stage4-stepper">${s4.substeps
          .map((sub, idx) => {
            const ic = sub.status === 'done' ? '✓' : sub.status === 'active' ? '●' : sub.status === 'failed' ? '✕' : '○';
            const dur = sub.durationMs > 0 ? `<span class="substep-dur">${escapeHtml(formatCompactDuration(sub.durationMs))}</span>` : '';
            const sep = idx < s4.substeps!.length - 1 ? '<span class="stage-arrow">→</span>' : '';
            return `<span class="substep-pill substep-${escapeHtml(sub.status)}"><span>${ic}</span><strong>${escapeHtml(sub.label)}</strong>${dur}</span>${sep}`;
          })
          .join('')}</div>`
      : '';

  const gatesHtml =
    s4.latestGates.length > 0
      ? s4.latestGates.map((g) => renderStage4GateCardHtml(g)).join('')
      : '<div class="muted">Cold-cache workspace verification in progress — gate results will appear once the first pass completes.</div>';

  const newestRounds = [...s4.rounds].reverse();
  const refMs = options.refMs ?? (s4.updatedAt ? Date.parse(s4.updatedAt) : Number.NaN);
  const activeBannerHtml = renderStage4ActiveBannerHtml(s4, refMs);
  let lastSessionIdx: number | undefined;
  const roundsRowsHtml = newestRounds
    .map((r, rIdx) => {
      let divider = '';
      if (r.sessionIndex !== undefined && r.sessionIndex !== lastSessionIdx) {
        divider = `<tr class="session-divider-row"><td colspan="6">— Session #${r.sessionIndex}${r.sessionIndex > 1 ? ' (Resumed)' : ''} —</td></tr>`;
        lastSessionIdx = r.sessionIndex;
      }
      const scopeTag =
        r.scopeId && r.scopeId !== 'verified' && r.scopeId !== 'oracle'
          ? ` <span class="stage4-scope-tag">${escapeHtml(r.scopeId)}</span>`
          : '';
      const verifyMeta = r.verifyDurationMs !== undefined && r.verifyDurationMs > 0
        ? `<div class="card-meta">${escapeHtml(formatCompactDuration(r.verifyDurationMs))}</div>` : '';
      const gateBadges = r.gates
        .map(
          (g) =>
            `<span class="stage4-mini-gate ${g.passed ? 'pass' : 'fail'}" title="${escapeHtml(g.gateName)}">${escapeHtml(shortStage4GateLabel(g.gateName))} ${g.passed ? '✓' : '✕'}</span>`,
        )
        .join('');
      const deltaHtml =
        r.findingsDelta === undefined
          ? ''
          : r.findingsDelta < 0
            ? `<span class="delta-good">${r.findingsDelta}</span>`
            : r.findingsDelta > 0
              ? `<span class="delta-bad">+${r.findingsDelta}</span>`
              : '<span class="delta-flat">±0</span>';

      let resolverHtml = '<span class="muted">—</span>';
      let notesHtml = r.passed ? '<span class="muted">All gates passed</span>' : '<span class="muted">—</span>';
      let waveDetailRowHtml = '';

      if (r.wave) {
        const w = r.wave;
        const isActiveWave = rIdx === 0 && (w.runningCount > 0 || w.mergeStatus === 'merging' || w.mergeStatus === 'pending');
        const statusSummary =
          w.runningCount > 0
            ? `${w.runningCount} running`
            : w.mergeStatus === 'merging'
              ? 'merging…'
              : w.mergeStatus === 'failed'
                ? 'interrupted'
                : `${w.promotedCount}/${w.clusterCount} merged`;
        const dotsHtml = w.workers
          .map((worker) => {
            const m = STAGE4_WAVE_OUTCOME_META[worker.status] ?? STAGE4_WAVE_OUTCOME_META.completed;
            return `<span class="wave-dot ${m.dotCls}" title="${escapeHtml(`${worker.label}: ${m.label}`)}">${m.sym}</span>`;
          })
          .join('');
        resolverHtml =
          `<span class="wave-badge">Wave · ${w.clusterCount} clusters · ${escapeHtml(statusSummary)}</span>`
          + `<span class="wave-dot-strip">${dotsHtml}</span>`;
        notesHtml =
          w.mergeStatus === 'merging'
            ? '<span>Serialized 3-way merge &amp; verification…</span>'
            : w.runningCount > 0
              ? `<span>Parallel fan-out active (${w.runningCount}/${w.clusterCount} workers running)</span>`
              : w.mergeStatus === 'failed'
                ? '<span class="muted">Wave interrupted before 3-way merge completed</span>'
                : `<span class="muted">3-way merge: ${w.promotedCount} promoted · ${w.skippedCount} deferred</span>`;
        waveDetailRowHtml = renderStage4WaveDetailsRowHtml(r, w, isActiveWave, refMs);
      } else if (r.resolver) {
        const rv = r.resolver;
        const attemptsText =
          r.resolverAttempts && r.resolverAttempts > 1 ? ` · ${r.resolverAttempts} attempts` : '';
        const outBtn = rv.id
          ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(rv.id)}">Inspect Output →</button>`
          : '';
        if (rv.status === 'running') {
          const startMs = rv.startedAt ? Date.parse(rv.startedAt) : Number.NaN;
          const liveDur =
            rv.startedAt && Number.isFinite(startMs)
              ? ` · <span data-live-started-at="${escapeHtml(rv.startedAt)}">${escapeHtml(formatDuration(Number.isFinite(refMs) ? Math.max(0, refMs - startMs) : 0))}</span>`
              : '';
          resolverHtml =
            '<span class="mini-badge mini-run">● running…</span>'
            + `<span class="card-meta">#${rv.attempt}${rv.model ? ` · ${escapeHtml(rv.model)}` : ''}${escapeHtml(attemptsText)}${liveDur}</span>${outBtn}`;
          notesHtml = `<span>${escapeHtml(`In-flight ${rv.role} (attempt #${rv.attempt}${rv.model ? ` · ${rv.model}` : ''})`)}</span>`;
        } else if (rv.status === 'unsettled') {
          resolverHtml = `<span class="mini-badge mini-neutral">Unsettled</span>${outBtn}`;
          notesHtml = '<span class="muted">No final invocation receipt</span>';
        } else {
          const bCls = rv.status === 'ok' ? 'mini-ok' : 'mini-fail';
          const sym = rv.status === 'ok' ? '✓' : '✕';
          const metaParts: string[] = [];
          if (r.resolverAttempts && r.resolverAttempts > 1) {
            metaParts.push(`${r.resolverAttempts} attempts`);
          }
          if (rv.durationMs !== undefined) metaParts.push(formatDuration(rv.durationMs));
          if (rv.costUsd !== undefined && rv.costUsd > 0) metaParts.push(formatCostUsd(rv.costUsd));
          resolverHtml =
            `<span class="mini-badge ${bCls}">${sym} ${escapeHtml(rv.status)}</span>`
            + (metaParts.length > 0 ? `<span class="card-meta">${escapeHtml(metaParts.join(' · '))}</span>` : '')
            + outBtn;
          if (rv.error) {
            notesHtml = `<span class="stage4-note-text">${escapeHtml(truncateText(rv.error, 140))}</span>`;
          } else if (rv.status === 'ok') {
            notesHtml = '<span class="muted">Workspace edits promoted for next round</span>';
          }
        }
      }
      return (
        `${divider}<tr>`
        + `<td class="stage4-col-round"><strong>#${r.round}</strong>${scopeTag}${verifyMeta}</td>`
        + `<td class="stage4-col-tree"><code>${escapeHtml(r.treeOid.slice(0, 8))}</code></td>`
        + `<td class="stage4-col-gates"><div class="stage4-mini-gates">${gateBadges}</div></td>`
        + `<td class="stage4-col-findings num">${r.findingCount}${deltaHtml}</td>`
        + `<td class="stage4-col-resolver"><div class="stage4-resolver-cell">${resolverHtml}</div></td>`
        + `<td class="stage4-col-notes">${notesHtml}</td>`
        + `</tr>${waveDetailRowHtml}${stageNum === 5 ? renderStage5WorkPackageRowHtml(r, refMs) : ''}`
      );
    })
    .join('');

  const finInvs = [...(s4.finalizationInvocations ?? [])].reverse();
  const finHtml =
    finInvs.length > 0
      ? '<div class="stage4-section">'
        + `<div class="stage4-section-head"><span>Finalization &amp; Audit Invocations (${finInvs.length})</span></div>`
        + '<div class="data-table-wrap"><table class="data-table">'
        + '<thead><tr><th>Role</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th></th></tr></thead>'
        + `<tbody>${finInvs
          .map(
            (inv) =>
              `<tr><td><strong>${escapeHtml(inv.role)}</strong> #${inv.attempt}`
              + `${inv.contextLabel ? `<div class="card-meta">${escapeHtml(inv.contextLabel)}</div>` : ''}</td>`
              + `<td class="mono">${escapeHtml(inv.model ?? '—')}</td>`
              + `<td><span class="mini-badge ${inv.status === 'ok' ? 'mini-ok' : inv.status === 'running' ? 'mini-run' : inv.status === 'unsettled' ? 'mini-neutral' : 'mini-fail'}">${escapeHtml(inv.status)}</span></td>`
              + `<td class="mono">${inv.durationMs !== undefined ? escapeHtml(formatDuration(inv.durationMs)) : '—'}</td>`
              + `<td class="mono">${inv.costUsd !== undefined ? escapeHtml(formatCostUsd(inv.costUsd)) : '—'}</td>`
              + `<td>${inv.id ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(inv.id)}">Inspect Output →</button>` : ''}</td></tr>`,
          )
          .join('')}</tbody></table></div></div>`
      : '';

  const ob = s4.openObligations;
  const kindSummary = Object.entries(ob.byKind)
    .sort(([, a], [, b]) => b - a)
    .map(([kind, cnt]) => `${kind}: ${cnt}`)
    .join(' · ');
  const unitFilter = options.unitFilter ?? 'all';
  const kindFilter = options.kindFilter ?? 'all';
  const kindPills = Object.entries(ob.byKind).sort(([, a], [, b]) => b - a);
  const kindPillsHtml = kindPills.length > 0
    ? `<div class="stage4-ob-chips"><button type="button" class="stage4-ob-chip${kindFilter === 'all' ? ' active' : ''}" data-s4-ob-kind="all">All kinds <span class="stage4-ob-count">${ob.total}</span></button>`
      + kindPills.map(([kind, count]) => `<button type="button" class="stage4-ob-chip${kindFilter === kind ? ' active' : ''}" data-s4-ob-kind="${escapeHtml(kind)}">${escapeHtml(kind)} <span class="stage4-ob-count">${count}</span></button>`).join('')
      + '</div>' : '';
  const obChipsHtml =
    ob.byUnit.length > 0
      ? `<button type="button" class="stage4-ob-chip${unitFilter === 'all' ? ' active' : ''}" data-s4-ob-unit="all">All units</button>`
        + ob.byUnit
          .map(
            (bucket) =>
              `<button type="button" class="stage4-ob-chip${unitFilter === bucket.unitId ? ' active' : ''}" data-s4-ob-unit="${escapeHtml(bucket.unitId)}">`
              + `<strong>${escapeHtml(bucket.unitId)}</strong>`
              + `<span class="stage4-ob-count">${bucket.count}</span>`
              + '</button>',
          )
          .join('')
      : '<span class="mini-badge mini-ok">✓ All obligations closed</span>';
  const obItems = (ob.items ?? []).filter((item) =>
    (unitFilter === 'all' || item.unitId === unitFilter) && (kindFilter === 'all' || item.kind === kindFilter));
  const obItemsHtml = obItems.length > 0
    ? `<details class="collapsible-section" data-details-key="s4-open-obligations"${unitFilter !== 'all' || kindFilter !== 'all' ? ' open' : ''}><summary>Individual Open Obligations (${obItems.length})</summary><div class="collapsible-body">`
      + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>ID</th><th>Kind</th><th>Unit</th><th>Subject</th></tr></thead><tbody>'
      + obItems.slice(0, 120).map((item) => `<tr><td class="mono">${escapeHtml(item.id)}</td><td><span class="mini-badge mini-warn">${escapeHtml(item.kind)}</span></td>`
        + `<td><button type="button" class="dep-chip" data-inspect-kind="unit" data-inspect-id="${escapeHtml(item.unitId)}">${escapeHtml(item.unitId)}</button></td>`
        + `<td>${escapeHtml(item.subject)}</td></tr>`).join('')
      + '</tbody></table></div></div></details>' : '';

  const activeElapsed = options.elapsedMs ?? s4.activeElapsedMs ?? s4.elapsedMs;
  const calTip = s4.calendarElapsedMs !== undefined ? `Calendar span: ${formatDuration(s4.calendarElapsedMs)}` : '';
  return (
    '<div class="stage4-head">'
    + '<div class="stage4-head-left">'
    + `<span class="stage4-title">${stageTitle}</span>`
    + `<span class="pill ${statusMeta.cls}" id="stage4-status-pill">${statusMeta.live ? '<span class="live-dot"></span>' : ''}${escapeHtml(statusMeta.label)}</span>`
    + `<span class="pill pill-mono" id="stage4-round-pill">${escapeHtml(roundLabel)}</span>`
    + '</div>'
    + '<div class="stage4-head-right">'
    + `<span class="stage4-meta-text" id="stage4-meta-text" title="${escapeHtml(calTip)}">${stageShortName} estimate: ${escapeHtml(formatCostUsd(s4.totalCostUsd))} · Elapsed: <span id="stage4-elapsed">${escapeHtml(formatDuration(activeElapsed))}</span></span>`
    + '<button type="button" class="ctrl-btn" id="s4-view-stage3-btn">View Stage 3 Graph →</button>'
    + '</div>'
    + '</div>'
    + substepsHtml
    + '<div class="stage4-body" id="stage4-body">'
    + activeBannerHtml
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
    + finHtml
    + '<div class="stage4-section">'
    + `<div class="stage4-section-head"><span>Open Obligations (${ob.total})</span>${kindSummary ? `<span class="card-meta">${escapeHtml(kindSummary)}</span>` : ''}</div>`
    + kindPillsHtml
    + `<div class="stage4-ob-chips">${obChipsHtml}</div>`
    + obItemsHtml
    + '</div>'
    + '</div>'
  );
}

const convergenceBrowserFunctions = [
  shortStage4GateLabel, getStage4StatusPresentation, renderStage4GateCardHtml, renderStage4FamilyChipsHtml,
  renderStage4WavePillHtml, renderStage4WorkerDurationHtml, normalizeActiveInvocationsAsWave,
  renderStage4FanoutPanelHtml, renderStage4ActiveBannerHtml, renderStage4WaveDetailsRowHtml,
  renderStage5WorkPackageRowHtml, renderStage4PanelContentHtml,
];

function renderStagesStrip(snapshot: ProgressSnapshot, runStatus: RunProcessStatus): string {
  const stageMap = new Map((snapshot.stages ?? []).map((s) => [s.stage, s]));
  return DEFAULT_STAGES.map((def, idx) => {
    const projected = stageMap.get(def.stage);
    let cls: string;
    let icon: string;
    if (def.stage < snapshot.currentStage || (runStatus === 'completed' && def.stage <= snapshot.currentStage)) {
      cls = 'stage-step stage-done';
      icon = '✓';
    } else if (def.stage === snapshot.currentStage) {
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
      icon = `${def.stage}`;
    }

    let sub = 'pending';
    const convView = def.stage === 4 ? snapshot.stage4 : def.stage === 5 ? snapshot.stage5 : undefined;
    if (convView) {
      const rLbl = formatStage4StepperRoundLabel(convView);
      sub = `${rLbl} · ${formatCompactDuration(convView.activeElapsedMs ?? convView.elapsedMs)} · ${formatCostUsd(convView.totalCostUsd)}`;
    } else if (projected && (projected.activeDurationMs > 0 || projected.costUsd > 0)) {
      const parts: string[] = [];
      if (projected.activeDurationMs > 0) parts.push(formatCompactDuration(projected.activeDurationMs));
      if (projected.costUsd > 0) parts.push(formatCostUsd(projected.costUsd));
      sub = parts.join(' · ');
    } else if (projected) {
      sub = projected.status;
    }

    const focusedAttr = def.stage === snapshot.currentStage ? ' data-focused="true"' : '';
    const arrow = idx < DEFAULT_STAGES.length - 1 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : '';
    return (
      `<button type="button" class="${cls}" data-stage="${def.stage}"${focusedAttr} title="${def.stage} ${escapeHtml(def.title)} — ${escapeHtml(sub)}">`
      + `<span class="stage-dot">${icon}</span>`
      + `<span class="stage-meta"><span class="stage-meta-top"><strong>${def.stage} ${escapeHtml(def.title)}</strong></span>`
      + `<span class="stage-meta-sub">${escapeHtml(sub)}</span></span>`
      + '</button>'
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
    topologyHash: computeTopologyHash(snapshot),
  };
}

/**
 * Build the structured visualizer payload containing the snapshot, topology
 * hash, and both precomputed ELK left-to-right orthogonal layouts with
 * cache-neutral node telemetry attached.
 */
export async function buildVisualizerPayload(snapshot: ProgressSnapshot): Promise<VisualizerPayload> {
  const telemetry: GraphLayoutTelemetry | undefined =
    snapshot.taskTelemetry || snapshot.unitTelemetry
      ? {
          ...(snapshot.taskTelemetry !== undefined ? { tasks: snapshot.taskTelemetry } : {}),
          ...(snapshot.unitTelemetry !== undefined ? { units: snapshot.unitTelemetry } : {}),
        }
      : undefined;
  const [taskLayout, unitLayout] = await Promise.all([
    computeTaskGraphLayout(snapshot, telemetry ? { telemetry } : undefined),
    computeUnitGraphLayout(snapshot, { nodeHeight: 96, ...(telemetry ? { telemetry } : {}) }),
  ]);
  return {
    snapshot,
    taskLayout,
    unitLayout,
    topologyHash: computeTopologyHash(snapshot),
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
    snapshot.tasksTotal > 0 ? Math.round((snapshot.tasksCompleted / snapshot.tasksTotal) * 100) : 0;
  const cachePct = Math.round(snapshot.cacheHitRate * 100);
  const liveMode = Boolean(options.liveEndpoint);
  const runStatus = resolveRunStatus(snapshot);
  const runMeta = getRunStatusPresentation(runStatus, snapshot.runPid);
  const isRunActive = runStatus === 'running';
  const showLiveDot = liveMode && (runStatus === 'running' || runStatus === 'waiting');

  const activeWallMs = snapshot.activeWallTimeMs ?? snapshot.wallTimeMs;
  const liveAgentCount =
    snapshot.activeAgents && snapshot.activeAgents.length > 0
      ? snapshot.activeAgents.length
      : snapshot.activeWorkers;
  const workersLabel =
    snapshot.maxWorkers !== undefined ? `${liveAgentCount} / ${snapshot.maxWorkers}` : `${liveAgentCount}`;
  const sesCount = snapshot.sessionCount ?? snapshot.sessions?.length ?? 0;
  const sessionLabel =
    sesCount > 0 ? `Session #${sesCount} · Gen ${snapshot.generation ?? 0}` : `Run ${truncateText(snapshot.runId, 12)} · Gen ${snapshot.generation ?? 0}`;

  const initialScope: 'units' | 'tasks' =
    unitLayout.nodes.length > 0 ? 'units' : taskLayout.nodes.length > 0 ? 'tasks' : 'units';
  const initialSvg =
    initialScope === 'units' && unitLayout.nodes.length > 0
      ? renderGraphSvg(unitLayout, 'units', isRunActive)
      : taskLayout.nodes.length > 0
        ? renderGraphSvg(taskLayout, 'tasks', isRunActive)
        : `<div class="empty-graph"><h3>Waiting for Migration Plan</h3><p>${escapeHtml(snapshot.stageLabel)} — the left-to-right orthogonal graph will appear automatically once Stage 1 proposes units or Stage 2 freezes the executable plan.</p></div>`;

  const initialLegend =
    initialScope === 'units'
      ? renderLegendHtml(UNIT_STATE_ORDER, UNIT_STATE_STYLES, unitLayout.stateCounts)
      : renderLegendHtml(
          TASK_STATE_ORDER,
          TASK_STATE_STYLES,
          taskLayout.plannedStateCounts,
          taskLayout.lifecycleCount,
        );

  const initialConvStage: 4 | 5 =
    snapshot.currentStage >= 5 || snapshot.stage5 !== undefined ? 5 : 4;
  const showStage4Initial =
    snapshot.currentStage >= 4 || snapshot.stage4 !== undefined || snapshot.stage5 !== undefined;
  const initialStage4View: Stage4ProgressView =
    (initialConvStage === 5 ? snapshot.stage5 : snapshot.stage4) ?? {
      status: runStatus === 'completed' ? 'passed' : runStatus === 'failed' ? 'failed' : 'verifying',
      currentRound: 0,
      totalCostUsd: 0,
      totalDurationMs: 0,
      elapsedMs: 0,
      latestGates: [],
      rounds: [],
      activeInvocations: [],
      openObligations: { total: 0, byUnit: [], byKind: {} },
    };
  const stage4ContentHtml = showStage4Initial
    ? renderStage4PanelContentHtml(initialStage4View, initialConvStage)
    : '';

  const unitOptions = snapshot.units
    .map((u) => `<option value="${escapeHtml(u.unitId)}">${escapeHtml(u.name)} (${escapeHtml(u.unitId)})</option>`)
    .join('');

  const embeddedConfig = safeJsonForScript({
    ...payload,
    initialScope,
    liveEndpoint: options.liveEndpoint ?? null,
    pollEndpoint: options.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
    runStatusMeta: RUN_STATUS_META,
    stage4StatusMeta: STAGE4_STATUS_META,
    stage4WaveOutcomeMeta: STAGE4_WAVE_OUTCOME_META,
    stage4GateLabels: STAGE4_GATE_LABELS,
    defaultStages: DEFAULT_STAGES,
  });

  const provText = snapshot.unitsProvisional > 0 ? ` (${snapshot.unitsProvisional} prov)` : '';
  const publishedTasks = snapshot.tasksPublished ?? Math.max(0, snapshot.tasksCompleted - (snapshot.tasksWipCompleted ?? 0));
  const wipTasks = snapshot.tasksWipCompleted ?? 0;
  const progressTip = `${publishedTasks} published + ${wipTasks} in unit WIP · ${snapshot.unitsCertified}/${snapshot.unitsTotal} certified${provText}`;
  const timeTipParts = [`Active ${formatDuration(activeWallMs)}`];
  if (snapshot.calendarSpanMs !== undefined) timeTipParts.push(`Calendar ${formatDuration(snapshot.calendarSpanMs)}`);
  if (snapshot.pausedTimeMs !== undefined && snapshot.pausedTimeMs > 0) timeTipParts.push(`Paused ${formatDuration(snapshot.pausedTimeMs)}`);
  if (snapshot.totalComputeMs !== undefined && snapshot.totalComputeMs > 0) timeTipParts.push(`Agent compute ${formatCompactDuration(snapshot.totalComputeMs)}`);
  if (snapshot.totalGateMs !== undefined && snapshot.totalGateMs > 0) timeTipParts.push(`Gates ${formatCompactDuration(snapshot.totalGateMs)}`);
  const timeTip = timeTipParts.join(' · ');
  const spendTip = `${formatUsageCoverage(snapshot.usageCoverage)} · ${snapshot.inputTokens.toLocaleString()} recorded input (${snapshot.cachedTokens.toLocaleString()} cache reads, ${snapshot.cacheWriteTokens.toLocaleString()} cache writes, ${cachePct}% prompt cache hit rate) · ${snapshot.outputTokens.toLocaleString()} output`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(runMeta.titlePrefix)}AAMF Migration Visualizer — ${escapeHtml(snapshot.projectName)}</title>
  <style>${renderVisualizerStyles()}</style>
</head>
<body>
  <div class="app-shell">
    <header class="top-header">
      <div class="header-left">
        <h1 class="project-title" id="project-name">${escapeHtml(snapshot.projectName)}</h1>
        <span class="pill ${runMeta.pillClass}" id="run-status-pill" data-run-status="${escapeHtml(runStatus)}">
          ${isRunActive ? '<span class="live-dot"></span>' : `<span>${runMeta.icon}</span>`}<span>${escapeHtml(runMeta.label)}</span>
        </span>
        <button type="button" class="pill pill-mono pill-btn" id="session-gen-pill" title="Open Sessions &amp; History">${escapeHtml(sessionLabel)}</button>
      </div>

      <div class="header-kpis" aria-label="Migration summary telemetry">
        <div class="kpi-pill" id="kpi-progress-pill" title="${escapeHtml(progressTip)}">
          <span class="kpi-pill-label">Progress</span>
          <span class="kpi-pill-val">${snapshot.tasksCompleted}/${snapshot.tasksTotal} (${pct}%)</span>
          <span class="kpi-pill-sub">· ${snapshot.unitsCertified}/${snapshot.unitsTotal} cert${escapeHtml(provText)}</span>
        </div>
        <div class="kpi-pill" id="kpi-time-pill" title="${escapeHtml(timeTip)}">
          <span class="kpi-pill-label">Active</span>
          <span class="kpi-pill-val" id="kpi-active-time">${escapeHtml(formatDuration(activeWallMs))}</span>
        </div>
        <div class="kpi-pill" id="kpi-spend-pill" title="${escapeHtml(spendTip)}">
          <span class="kpi-pill-label">Estimated cost</span>
          <span class="kpi-pill-val">${escapeHtml(formatCostUsd(snapshot.costUsd))}</span>
          <span class="kpi-pill-sub">${snapshot.usageCoverage.complete}/${snapshot.invocations} calls fully metered</span>
        </div>
        <button type="button" class="kpi-pill kpi-pill-btn${isRunActive && liveAgentCount > 0 ? ' kpi-pill-active' : ''}" id="active-agents-pill" title="Show all live active agents">
          ${isRunActive && liveAgentCount > 0 ? '<span class="live-dot"></span>' : '<span>○</span>'}
          <span class="kpi-pill-val">${escapeHtml(workersLabel)}</span>
          <span class="kpi-pill-sub">active</span>
        </button>
      </div>

      <div class="header-right">
        <nav class="view-switcher" aria-label="Primary view">
          <button type="button" class="view-tab active" data-view="graph">Graph</button>
          <button type="button" class="view-tab" data-view="timeline">Timeline</button>
          <button type="button" class="view-tab" data-view="history">History</button>
        </nav>
        <span class="pill ${liveMode ? (showLiveDot ? 'pill-live' : 'pill-watching') : 'pill-static'}" id="connection-pill">
          ${showLiveDot ? '<span class="live-dot"></span>' : ''}<span>${liveMode ? 'LIVE' : 'STATIC SNAPSHOT'}</span>
        </span>
      </div>
    </header>

    <section class="ledger-degradation-banner${snapshot.ledgerDegradation ? '' : ' hidden'}" id="ledger-degradation-banner" role="alert">
      <strong>Run ledger ${escapeHtml(snapshot.ledgerDegradation?.state ?? '')}</strong>
      <span id="ledger-degradation-message">${escapeHtml(snapshot.ledgerDegradation?.message ?? '')}</span>
    </section>

    <section class="run-status-banner${runMeta.showBanner ? ` visible ${runMeta.bannerClass}` : ''}" id="run-status-banner" role="status" aria-live="polite">
      <div class="run-banner-main">
        <span class="run-banner-headline" id="run-banner-headline">${escapeHtml(runMeta.bannerHeadline)}</span>
        <span class="run-banner-reason" id="run-banner-reason">${escapeHtml(snapshot.runStatusReason ?? '')}</span>
      </div>
      <div class="run-banner-actions">
        <button type="button" class="ctrl-btn ctrl-btn-danger ctrl-btn-sm${runStatus === 'failed' ? '' : ' hidden'}" id="jump-to-failure-btn">Jump to Failure →</button>
        <span class="run-banner-time" id="run-banner-time">${runMeta.showBanner ? `Last activity: ${escapeHtml(snapshot.updatedAt)}` : ''}</span>
      </div>
    </section>

    <nav class="stages-strip" id="stages-strip" aria-label="Migration pipeline stages">
      ${renderStagesStrip(snapshot, runStatus)}
    </nav>

    <div class="main-body">
      <main class="workspace-col">
        <section class="workspace-pane" id="view-graph">
          <div class="workspace-scroll hidden" id="stage-early-workspace"></div>

          <div class="workspace-pane${showStage4Initial ? ' hidden' : ''}" id="stage3-workspace">
            <div class="graph-toolbar">
              <div class="toolbar-group">
                <div class="scope-bar" role="tablist" aria-label="Graph scope">
                  <button type="button" class="scope-btn${initialScope === 'units' ? ' active' : ''}" data-scope="units">Units (${unitLayout.nodes.length})</button>
                  <button type="button" class="scope-btn${initialScope === 'tasks' ? ' active' : ''}" data-scope="tasks">All Tasks (${snapshot.tasksTotal})</button>
                </div>
                <select class="ctrl-select" id="unit-filter" aria-label="Filter by compilation unit">
                  <option value="">All units (${snapshot.units.length})</option>
                  ${unitOptions}
                </select>
                <input type="search" class="ctrl-input" id="graph-search" placeholder="Search nodes… (/)" />
                <button type="button" class="ctrl-btn${initialScope === 'tasks' ? '' : ' hidden'}" id="toggle-collapse-done">Collapse Done</button>
              </div>
              <div class="toolbar-group">
                <button type="button" class="ctrl-btn" id="btn-focus-active" title="Focus active or failed nodes (f)">Focus Active</button>
                <button type="button" class="ctrl-btn" id="btn-fit">Fit</button>
                <button type="button" class="ctrl-btn" id="btn-zoom-out" aria-label="Zoom out">−</button>
                <span class="card-meta" id="zoom-label">100%</span>
                <button type="button" class="ctrl-btn" id="btn-zoom-in" aria-label="Zoom in">+</button>
              </div>
            </div>

            <div class="unit-breadcrumb-bar hidden" id="unit-breadcrumb-bar"></div>

            <div class="legend-bar" id="legend-bar" aria-label="State legend">
              ${initialLegend}
            </div>

            <div class="canvas-viewport" id="canvas-viewport">
              <div class="canvas-stage" id="canvas-stage">${initialSvg}</div>
              <div class="minimap-box hidden" id="minimap-box" aria-label="Graph minimap"></div>
            </div>
          </div>

          <section class="stage4-panel${showStage4Initial ? ' visible' : ''}" id="stage4-panel" aria-label="Stage 4 &amp; Stage 5 convergence and finalization">
            ${stage4ContentHtml}
          </section>
        </section>

        <section class="workspace-pane hidden" id="view-timeline">
          <div class="workspace-scroll" id="timeline-content"></div>
        </section>

        <section class="workspace-pane hidden" id="view-history">
          <div class="workspace-scroll" id="history-content"></div>
        </section>
      </main>

      <div class="inspector-resizer" id="inspector-resizer" role="separator" aria-orientation="vertical" aria-label="Resize inspector"></div>

      <aside class="inspector" id="inspector" aria-label="Entity inspector">
        <div class="inspector-head" id="inspector-head"></div>
        <div class="inspector-tabs hidden" id="inspector-tabs" role="tablist">
          <button type="button" class="insp-tab active" data-insp-tab="overview">Overview</button>
          <button type="button" class="insp-tab" data-insp-tab="trace">Trace</button>
          <button type="button" class="insp-tab" data-insp-tab="output">Output</button>
          <button type="button" class="insp-tab" data-insp-tab="logs">Logs</button>
        </div>
        <div class="inspector-body" id="inspector-body"></div>
      </aside>
    </div>

    <aside class="active-now-drawer" id="active-now-drawer" aria-label="Active live agents">
      <div class="active-now-head">
        <span>● Active Agents Now</span>
        <button type="button" class="ctrl-btn ctrl-btn-sm" id="active-now-close">✕</button>
      </div>
      <div class="active-now-list" id="active-now-list"></div>
    </aside>
  </div>

  <script id="aamf-config" type="application/json">${embeddedConfig}</script>
  <script>${renderVisualizerClientScript(serializeConvergenceFunctions(convergenceBrowserFunctions))}</script>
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
