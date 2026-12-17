/**
 * Server-side HTML renderers for the visualizer top operator header,
 * status banners, and interactive stage pipeline rail.
 *
 * @module observability/visualizer-ui/html/header
 */

import type { ProgressSnapshot, RunProcessStatus } from '../../progress-types.js';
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
    unknown: {
      pillClass: 'pill-run-waiting',
      icon: '?',
      label: 'LIVENESS UNKNOWN',
      titlePrefix: '',
      showBanner: true,
      bannerClass: 'run-banner-stopped',
      bannerHeadline: 'Started; no terminal record; liveness unknown',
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
  return 'unknown';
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

export function renderHeaderAndBannersHtml(): string {
  return `<header class="top-header">
    <div class="header-left">
      <h1 class="project-title" id="project-name"></h1>
      <span class="pill" id="run-status-pill"></span>
      <button type="button" class="pill pill-mono pill-btn" id="session-gen-pill" title="Open Sessions &amp; History"></button>
    </div>
    <div class="header-kpis" aria-label="Migration summary telemetry">
      <div class="kpi-pill" id="kpi-progress-pill"></div>
      <div class="kpi-pill" id="kpi-time-pill">
        <span class="kpi-pill-label">Active</span><span class="kpi-pill-val" id="kpi-active-time"></span>
      </div>
      <div class="kpi-pill" id="kpi-spend-pill"></div>
      <button type="button" class="kpi-pill kpi-pill-btn" id="active-agents-pill"></button>
    </div>
    <div class="header-right">
      <nav class="view-switcher" aria-label="Primary view">
        <button type="button" class="view-tab active" data-view="graph">Graph</button>
        <button type="button" class="view-tab" data-view="timeline">Timeline</button>
        <button type="button" class="view-tab" data-view="history">History</button>
      </nav>
      <span class="pill" id="connection-pill"></span>
    </div>
  </header>
  <section class="ledger-degradation-banner hidden" id="ledger-degradation-banner" role="alert">
    <strong></strong><span id="ledger-degradation-message"></span>
  </section>
  <section class="run-status-banner" id="run-status-banner" role="status" aria-live="polite">
    <div class="run-banner-main">
      <span class="run-banner-headline" id="run-banner-headline"></span>
      <span class="run-banner-reason" id="run-banner-reason"></span>
    </div>
    <div class="run-banner-actions">
      <button type="button" class="ctrl-btn ctrl-btn-danger ctrl-btn-sm hidden" id="jump-to-failure-btn">Jump to Failure</button>
      <span class="run-banner-time" id="run-banner-time"></span>
    </div>
  </section>
  <nav class="stages-strip" id="stages-strip" aria-label="Migration pipeline stages"></nav>`;
}
