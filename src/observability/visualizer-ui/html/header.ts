/**
 * Server-side HTML renderers for the visualizer top operator header,
 * status banners, and interactive stage pipeline rail.
 *
 * @module observability/visualizer-ui/html/header
 */

import type { ProgressSnapshot, RunProcessStatus } from '../../progress-types.js';
import { formatUsageCoverage } from '../../usage.js';
import { formatStage4StepperRoundLabel } from '../convergence-format.js';
import {
  escapeHtml,
  formatCompactDuration,
  formatCostUsd,
  formatDuration,
  truncateText,
} from '../format.js';

export interface DefaultStageMeta {
  readonly stage: number;
  readonly shortLabel: string;
  readonly title: string;
}

export const DEFAULT_STAGES: readonly DefaultStageMeta[] = Object.freeze([
  { stage: 0, shortLabel: 'Stage 0', title: 'Index & Baseline' },
  { stage: 1, shortLabel: 'Stage 1', title: 'Architect' },
  { stage: 2, shortLabel: 'Stage 2', title: 'Scaffold & Freeze' },
  { stage: 3, shortLabel: 'Stage 3', title: 'Unit Build & Certify' },
  { stage: 4, shortLabel: 'Stage 4', title: 'Functional & Oracle' },
  { stage: 5, shortLabel: 'Stage 5', title: 'Parity Audit & Finalize' },
]);

export interface RunStatusPresentation {
  readonly pillClass: string;
  readonly icon: string;
  readonly label: string;
  readonly titlePrefix: string;
  readonly showBanner: boolean;
  readonly bannerClass: string;
  readonly bannerHeadline: string;
}

export const RUN_STATUS_META: Readonly<Record<RunProcessStatus, RunStatusPresentation>> =
  Object.freeze({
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

export function resolveRunStatus(snapshot: ProgressSnapshot): RunProcessStatus {
  if (snapshot.runStatus) return snapshot.runStatus;
  if (snapshot.runId === 'waiting') return 'waiting';
  if (snapshot.runId === 'plan-preview') return 'plan-preview';
  if (snapshot.safePoints.some((sp) => sp.name === 'final' && sp.activeLine !== false)) {
    return 'completed';
  }
  return 'running';
}

export function getRunStatusPresentation(
  status: RunProcessStatus,
  runPid?: number,
): RunStatusPresentation {
  const base = RUN_STATUS_META[status];
  return status === 'running' && runPid !== undefined
    ? { ...base, label: `RUNNING · PID ${runPid}` }
    : base;
}

export function renderStagesStrip(
  snapshot: ProgressSnapshot,
  runStatus: RunProcessStatus,
): string {
  const stageMap = new Map((snapshot.stages ?? []).map((s) => [s.stage, s]));
  return DEFAULT_STAGES.map((def, idx) => {
    const projected = stageMap.get(def.stage);
    let cls: string;
    let icon: string;
    if (
      def.stage < snapshot.currentStage
      || (runStatus === 'completed' && def.stage <= snapshot.currentStage)
    ) {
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
    const convView =
      def.stage === 4 ? snapshot.stage4 : def.stage === 5 ? snapshot.stage5 : undefined;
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
    const arrow =
      idx < DEFAULT_STAGES.length - 1 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : '';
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

export function renderHeaderAndBannersHtml(
  snapshot: ProgressSnapshot,
  runStatus: RunProcessStatus,
  runMeta: RunStatusPresentation,
  liveMode: boolean,
): string {
  const pct =
    snapshot.tasksTotal > 0 ? Math.round((snapshot.tasksCompleted / snapshot.tasksTotal) * 100) : 0;
  const cachePct = Math.round(snapshot.cacheHitRate * 100);
  const isRunActive = runStatus === 'running';
  const showLiveDot = liveMode && (runStatus === 'running' || runStatus === 'waiting');

  const activeWallMs = snapshot.activeWallTimeMs ?? snapshot.wallTimeMs;
  const liveAgentCount =
    snapshot.activeAgents && snapshot.activeAgents.length > 0
      ? snapshot.activeAgents.length
      : snapshot.activeWorkers;
  const workersLabel =
    snapshot.maxWorkers !== undefined
      ? `${liveAgentCount} / ${snapshot.maxWorkers}`
      : `${liveAgentCount}`;
  const sesCount = snapshot.sessionCount ?? snapshot.sessions?.length ?? 0;
  const sessionLabel =
    sesCount > 0
      ? `Session #${sesCount} · Gen ${snapshot.generation ?? 0}`
      : `Run ${truncateText(snapshot.runId, 12)} · Gen ${snapshot.generation ?? 0}`;

  const provText = snapshot.unitsProvisional > 0 ? ` (${snapshot.unitsProvisional} prov)` : '';
  const publishedTasks =
    snapshot.tasksPublished
    ?? Math.max(0, snapshot.tasksCompleted - (snapshot.tasksWipCompleted ?? 0));
  const wipTasks = snapshot.tasksWipCompleted ?? 0;
  const progressTip = `${publishedTasks} published + ${wipTasks} in unit WIP · ${snapshot.unitsCertified}/${snapshot.unitsTotal} certified${provText}`;
  const timeTipParts = [`Active ${formatDuration(activeWallMs)}`];
  if (snapshot.calendarSpanMs !== undefined) {
    timeTipParts.push(`Calendar ${formatDuration(snapshot.calendarSpanMs)}`);
  }
  if (snapshot.pausedTimeMs !== undefined && snapshot.pausedTimeMs > 0) {
    timeTipParts.push(`Paused ${formatDuration(snapshot.pausedTimeMs)}`);
  }
  if (snapshot.totalComputeMs !== undefined && snapshot.totalComputeMs > 0) {
    timeTipParts.push(`Agent compute ${formatCompactDuration(snapshot.totalComputeMs)}`);
  }
  if (snapshot.totalGateMs !== undefined && snapshot.totalGateMs > 0) {
    timeTipParts.push(`Gates ${formatCompactDuration(snapshot.totalGateMs)}`);
  }
  const timeTip = timeTipParts.join(' · ');
  const spendTip = `${formatUsageCoverage(snapshot.usageCoverage)} · ${snapshot.inputTokens.toLocaleString()} recorded input (${snapshot.cachedTokens.toLocaleString()} cache reads, ${snapshot.cacheWriteTokens.toLocaleString()} cache writes, ${cachePct}% prompt cache hit rate) · ${snapshot.outputTokens.toLocaleString()} output`;

  return `    <header class="top-header">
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
    </nav>`;
}
