/**
 * Shared browser-safe Stage 4 & Stage 5 convergence workspace HTML renderers.
 *
 * Imported directly by both server-side HTML rendering and the bundled
 * TypeScript browser visualizer — zero `.toString()` serialization hacks.
 *
 * @module observability/visualizer-ui/html/convergence-html
 */

import type {
  Stage4GateStatus,
  Stage4InvocationSummary,
  Stage4PhaseStatus,
  Stage4ProgressView,
  Stage4RoundView,
  Stage4WaveSummary,
  Stage4WaveWorkerStatus,
  Stage4WaveWorkerSummary,
} from '../../progress-types.js';
import {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
} from '../convergence-format.js';
import {
  escapeHtml,
  formatCompactDuration,
  formatCostUsd,
  formatDuration,
  truncateText,
} from '../format.js';

export { formatStage4RoundPillLabel, formatStage4StepperRoundLabel };

export interface Stage4StatusPresentation {
  readonly cls: string;
  readonly label: string;
  readonly live: boolean;
  readonly appendRound?: boolean;
}

export const STAGE4_STATUS_META: Readonly<Record<Stage4PhaseStatus, Stage4StatusPresentation>> =
  Object.freeze({
    verifying: { cls: 'stage4-status-active', label: 'Verifying', live: true },
    resolving: { cls: 'stage4-status-resolving', label: 'Resolving', live: true, appendRound: true },
    auditing: { cls: 'stage4-status-active', label: 'Cross-Unit Audit', live: true },
    finalizing: { cls: 'stage4-status-active', label: 'Finalizing', live: true },
    passed: { cls: 'stage4-status-passed', label: 'Passed', live: false },
    failed: { cls: 'stage4-status-failed', label: 'Failed', live: false },
  });

export interface Stage4WaveOutcomePresentation {
  readonly cls: string;
  readonly dotCls: string;
  readonly sym: string;
  readonly label: string;
}

export const STAGE4_WAVE_OUTCOME_META: Readonly<
  Record<Stage4WaveWorkerStatus, Stage4WaveOutcomePresentation>
> = Object.freeze({
  running: { cls: 'wave-pill-running', dotCls: 'wave-dot-running', sym: '●', label: 'Running…' },
  completed: { cls: 'wave-pill-completed', dotCls: 'wave-dot-completed', sym: '●', label: 'Completed' },
  merged: { cls: 'wave-pill-merged', dotCls: 'wave-dot-merged', sym: '✓', label: 'Merged' },
  conflicted: { cls: 'wave-pill-conflicted', dotCls: 'wave-dot-conflicted', sym: '⊘', label: 'Conflict' },
  regressed: { cls: 'wave-pill-regressed', dotCls: 'wave-dot-regressed', sym: '✗', label: 'Regressed' },
  'no-edits': { cls: 'wave-pill-no-edits', dotCls: 'wave-dot-no-edits', sym: '–', label: 'No edits' },
  failed: { cls: 'wave-pill-failed', dotCls: 'wave-dot-failed', sym: '✕', label: 'Failed' },
});

export interface Stage4GateLabelRule {
  readonly suffix?: string;
  readonly includes?: string;
  readonly label: string;
}

export const STAGE4_GATE_LABELS: readonly Stage4GateLabelRule[] = Object.freeze([
  { suffix: '-build', label: 'build' },
  { suffix: '-lint', label: 'lint' },
  { suffix: '-test', label: 'test' },
  { includes: 'oracle', label: 'oracle' },
  { includes: 'cross-unit-audit', label: 'audit' },
]);

export function shortStage4GateLabel(gateName: string): string {
  for (const rule of STAGE4_GATE_LABELS) {
    if (rule.suffix && gateName.endsWith(rule.suffix)) return rule.label;
    if (rule.includes && gateName.includes(rule.includes)) return rule.label;
  }
  return gateName;
}

export function getStage4StatusPresentation(
  status: Stage4PhaseStatus,
  currentRound: number,
): { readonly cls: string; readonly label: string; readonly live: boolean } {
  const base = STAGE4_STATUS_META[status];
  const label =
    base.appendRound && currentRound > 0 ? `${base.label} (Round ${currentRound})` : base.label;
  return { cls: base.cls, label, live: base.live };
}

export function renderStage4GateCardHtml(gate: Stage4GateStatus): string {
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

export function renderStage4FamilyChipsHtml(families: readonly string[], itemCount: number): string {
  const maxChips = 4;
  const shown = families.slice(0, maxChips);
  const overflow = families.length - shown.length;
  const chips = shown
    .map(
      (f) =>
        `<span class="stage4-family-chip" title="${escapeHtml(f)}">${escapeHtml(f.replace(/^unit:/, ''))}</span>`,
    )
    .join('');
  const extra = overflow > 0 ? `<span class="stage4-family-chip">+${overflow}</span>` : '';
  const count =
    itemCount > 0
      ? `<span class="stage4-item-count">${itemCount} item${itemCount === 1 ? '' : 's'}</span>`
      : '';
  return `<div class="stage4-family-chips">${chips}${extra}${count}</div>`;
}

export function renderStage4WavePillHtml(status: Stage4WaveWorkerStatus): string {
  const m = STAGE4_WAVE_OUTCOME_META[status] ?? STAGE4_WAVE_OUTCOME_META.completed;
  const icon = status === 'running' ? '<span class="live-dot"></span>' : `<span>${m.sym}</span>`;
  return `<span class="wave-pill ${m.cls}">${icon}${escapeHtml(m.label)}</span>`;
}

export function renderStage4WorkerDurationHtml(
  worker: Stage4WaveWorkerSummary,
  refMs: number,
): string {
  if (worker.status === 'running' && worker.startedAt) {
    const startMs = Date.parse(worker.startedAt);
    const initial =
      Number.isFinite(startMs) && Number.isFinite(refMs) ? Math.max(0, refMs - startMs) : 0;
    return `<span data-live-started-at="${escapeHtml(worker.startedAt)}">${escapeHtml(formatDuration(initial))}</span>`;
  }
  const parts: string[] = [];
  if (worker.durationMs !== undefined) parts.push(formatDuration(worker.durationMs));
  if (worker.costUsd !== undefined && worker.costUsd > 0) parts.push(formatCostUsd(worker.costUsd));
  return parts.length > 0 ? `<span>${escapeHtml(parts.join(' · '))}</span>` : '';
}

export function normalizeActiveInvocationsAsWave(
  activeInvs: readonly Stage4InvocationSummary[],
): Stage4WaveSummary {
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

export function renderStage4FanoutPanelHtml(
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
      const modelHtml = w.model
        ? `<span class="stage4-model-pill" title="${escapeHtml(w.model)}">${escapeHtml(w.model)}</span>`
        : '';
      const outBtn = w.invocationId
        ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(w.invocationId)}">Inspect →</button>`
        : '';
      const chipsHtml =
        w.families.length > 0 || w.itemCount > 0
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
    + (roundNumber !== undefined
      ? `<span class="card-meta">Round #${roundNumber} · ${wave.clusterCount} clusters</span>`
      : '')
    + '</div></div>'
    + `<div class="stage4-fanout-grid">${cardsHtml}</div>`
    + '</div>'
  );
}

export function renderStage4ActiveBannerHtml(s4: Stage4ProgressView, refMs: number): string {
  const activeInvs: readonly Stage4InvocationSummary[] =
    Array.isArray(s4.activeInvocations) && s4.activeInvocations.length > 0
      ? s4.activeInvocations
      : s4.activeInvocation
        ? [s4.activeInvocation]
        : [];
  const latestRound = s4.rounds[s4.rounds.length - 1];
  const latestWave = latestRound?.wave;
  const isActiveWave = Boolean(
    latestWave
      && (latestWave.runningCount > 0
        || latestWave.mergeStatus === 'merging'
        || (latestWave.mergeStatus === 'pending' && activeInvs.length > 0)),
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

export function renderStage4WaveDetailsRowHtml(
  r: Stage4RoundView,
  wave: Stage4WaveSummary,
  isActiveWave: boolean,
  refMs: number,
): string {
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

export function renderStage5WorkPackageRowHtml(round: Stage4RoundView, refMs: number): string {
  return (round.workPackageBatches ?? [])
    .map((batch) => {
      const packages = batch.workPackages;
      const completed = packages.filter((pkg) => pkg.status === 'completed').length;
      const running = packages.filter((pkg) => pkg.status === 'running').length;
      const cards = packages
        .map((pkg) => {
          const statusLabel =
            pkg.status === 'completed'
              ? 'Completed'
              : (pkg.status[0]?.toUpperCase() ?? '') + pkg.status.slice(1);
          const badgeClass =
            pkg.status === 'completed'
              ? 'mini-ok'
              : pkg.status === 'running'
                ? 'mini-run'
                : pkg.status === 'failed'
                  ? 'mini-fail'
                  : 'mini-neutral';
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
          return (
            `<article class="stage4-worker-card worker-${escapeHtml(pkg.status)} stage5-work-package-card">`
            + '<div class="stage4-worker-top">'
            + `<span class="stage4-worker-label" title="${escapeHtml(pkg.title)}"><span class="stage4-worker-idx">WP${pkg.index + 1}</span>${escapeHtml(pkg.title)}</span>`
            + `<span class="mini-badge ${badgeClass}">${pkg.status === 'running' ? '<span class="live-dot"></span>' : ''}${statusLabel}</span>`
            + '</div>'
            + `<div class="card-meta">${escapeHtml(pkg.workPackageId)} · ${pkg.index + 1}/${pkg.total}${invocationStatus ? ` · ${invocationStatus}` : ''}</div>`
            + `<div class="stage4-worker-foot"><span>${model}${model && duration ? ' ' : ''}${duration}${pkg.costUsd ? ` · ${escapeHtml(formatCostUsd(pkg.costUsd))}` : ''}</span>${output}</div>`
            + (pkg.error
              ? `<div class="stage5-work-package-error">${escapeHtml(pkg.error)}</div>`
              : '')
            + '</article>'
          );
        })
        .join('');
      return (
        '<tr class="stage5-work-packages-row"><td colspan="6">'
        + '<section class="stage5-work-package-panel">'
        + '<div class="stage4-fanout-head"><span class="stage4-fanout-title">Stage 5 Remediation Flow</span>'
        + `<div class="stage4-fanout-pills"><span class="pill pill-mono">${completed}/${packages.length} completed</span><span class="pill pill-mono">${running} running</span><span class="card-meta">Attempt #${batch.attempt || round.round}</span></div></div>`
        + '<div class="stage5-work-package-flow"><span class="stage5-flow-node">Audit findings</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Parallel resolver work packages</span><span class="stage5-flow-arrow">→</span><span class="stage5-flow-node">Merge &amp; verify</span></div>'
        + `<div class="stage4-fanout-grid">${cards}</div>`
        + '</section></td></tr>'
      );
    })
    .join('');
}

export interface Stage4PanelRenderOptions {
  readonly refMs?: number;
  readonly elapsedMs?: number;
  readonly unitFilter?: string;
  readonly kindFilter?: string;
}

export function renderStage4PanelContentHtml(
  s4: Stage4ProgressView,
  stageNum: 4 | 5 = 4,
  options: Stage4PanelRenderOptions = {},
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
            const ic =
              sub.status === 'done'
                ? '✓'
                : sub.status === 'active'
                  ? '●'
                  : sub.status === 'failed'
                    ? '✕'
                    : '○';
            const dur =
              sub.durationMs > 0
                ? `<span class="substep-dur">${escapeHtml(formatCompactDuration(sub.durationMs))}</span>`
                : '';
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
      const verifyMeta =
        r.verifyDurationMs !== undefined && r.verifyDurationMs > 0
          ? `<div class="card-meta">${escapeHtml(formatCompactDuration(r.verifyDurationMs))}</div>`
          : '';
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
      let notesHtml = r.passed
        ? '<span class="muted">All gates passed</span>'
        : '<span class="muted">—</span>';
      let waveDetailRowHtml = '';

      if (r.wave) {
        const w = r.wave;
        const isActiveWave =
          rIdx === 0
          && (w.runningCount > 0 || w.mergeStatus === 'merging' || w.mergeStatus === 'pending');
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
            + (metaParts.length > 0
              ? `<span class="card-meta">${escapeHtml(metaParts.join(' · '))}</span>`
              : '')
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
  const kindPillsHtml =
    kindPills.length > 0
      ? `<div class="stage4-ob-chips"><button type="button" class="stage4-ob-chip${kindFilter === 'all' ? ' active' : ''}" data-s4-ob-kind="all">All kinds <span class="stage4-ob-count">${ob.total}</span></button>`
        + kindPills
          .map(
            ([kind, count]) =>
              `<button type="button" class="stage4-ob-chip${kindFilter === kind ? ' active' : ''}" data-s4-ob-kind="${escapeHtml(kind)}">${escapeHtml(kind)} <span class="stage4-ob-count">${count}</span></button>`,
          )
          .join('')
        + '</div>'
      : '';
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
  const obItems = (ob.items ?? []).filter(
    (item) =>
      (unitFilter === 'all' || item.unitId === unitFilter)
      && (kindFilter === 'all' || item.kind === kindFilter),
  );
  const obItemsHtml =
    obItems.length > 0
      ? `<details class="collapsible-section" data-details-key="s4-open-obligations"${unitFilter !== 'all' || kindFilter !== 'all' ? ' open' : ''}><summary>Individual Open Obligations (${obItems.length})</summary><div class="collapsible-body">`
        + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>ID</th><th>Kind</th><th>Unit</th><th>Subject</th></tr></thead><tbody>'
        + obItems
          .slice(0, 120)
          .map(
            (item) =>
              `<tr><td class="mono">${escapeHtml(item.id)}</td><td><span class="mini-badge mini-warn">${escapeHtml(item.kind)}</span></td>`
              + `<td><button type="button" class="dep-chip" data-inspect-kind="unit" data-inspect-id="${escapeHtml(item.unitId)}">${escapeHtml(item.unitId)}</button></td>`
              + `<td>${escapeHtml(item.subject)}</td></tr>`,
          )
          .join('')
        + '</tbody></table></div></div></details>'
      : '';

  const activeElapsed = options.elapsedMs ?? s4.activeElapsedMs ?? s4.elapsedMs;
  const calTip =
    s4.calendarElapsedMs !== undefined
      ? `Calendar span: ${formatDuration(s4.calendarElapsedMs)}`
      : '';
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
