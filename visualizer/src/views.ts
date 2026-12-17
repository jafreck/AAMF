/**
 * Top operator header, 6-stage pipeline rail, Stage 0-2 workspace, Active Now
 * drawer, workspace switching, and Jump-to-Failure navigation.
 *
 * @module visualizer/views
 */

import { formatStage4StepperRoundLabel, renderStage4Workspace } from './convergence.js';
import {
  byId,
  esc,
  fmtCompact,
  fmtCost,
  fmtDuration,
  fmtInvocationCost,
  fmtTimeCompact,
  fmtTimeShort,
  isOnline,
  ledgerRequestError,
  renderLedgerDetailError,
  statusBadgeClass,
  trunc,
} from './dom.js';
import { openUnitScopedGraph, renderStage3Graph } from './graph.js';
import { buildOfflineHistory, loadAndRenderHistory, renderHistoryView } from './history-view.js';
import { inspectEntity, renderActiveAgentCard } from './inspector.js';
import {
  computeLiveActiveWallMs,
  computeLiveStage4Elapsed,
  receiptDataKey,
  resolveClientRunStatus,
} from './state.js';
import { buildOfflineTimeline, loadAndRenderTimeline, renderTimelineView } from './timeline-view.js';
import type {
  EntityInspectionPayload,
  ProgressSnapshot,
  RenderWorkspaceOptions,
  RunProcessStatus,
  StageProgressSummary,
  VisualizerState,
} from './types.js';

export {
  buildOfflineHistory,
  buildOfflineTimeline,
  loadAndRenderHistory,
  loadAndRenderTimeline,
  renderHistoryView,
  renderTimelineView,
};

export function renderActiveNowDrawer(state: VisualizerState): void {
  const drawer = byId('active-now-drawer');
  if (!drawer) return;
  drawer.classList.toggle('open', state.activeNowOpen);
  const list = byId('active-now-list');
  if (!list) return;
  const agents = state.current.snapshot.activeAgents ?? [];
  list.innerHTML =
    agents.length > 0
      ? agents.map((a) => renderActiveAgentCard(state, a)).join('')
      : '<div class="muted" style="padding:8px">No live agents currently executing.</div>';
}

export function renderStagesRail(
  state: VisualizerState,
  s: ProgressSnapshot,
  runStatus: RunProcessStatus,
): void {
  const strip = byId('stages-strip');
  if (!strip) return;
  const stageList: readonly Partial<StageProgressSummary>[] =
    Array.isArray(s.stages) && s.stages.length > 0 ? s.stages : state.config.defaultStages;
  strip.innerHTML = stageList
    .map((st, idx) => {
      const stageNum = st.stage ?? idx;
      let status = st.status;
      if (!status) {
        if (stageNum < s.currentStage || (runStatus === 'completed' && stageNum <= s.currentStage)) {
          status = 'done';
        } else if (stageNum === s.currentStage) {
          status =
            runStatus === 'failed'
              ? 'failed'
              : runStatus === 'stopped'
                ? 'stopped'
                : 'active';
        } else {
          status = 'pending';
        }
      }
      const clsMap: Readonly<Record<string, string>> = {
        done: 'stage-done',
        active: 'stage-active',
        failed: 'stage-failed',
        stopped: 'stage-stopped',
        pending: 'stage-pending',
      };
      const iconMap: Readonly<Record<string, string>> = {
        done: '✓',
        active: '●',
        failed: '✕',
        stopped: '■',
        pending: String(stageNum),
      };
      const isFocused = state.primaryView === 'graph' && state.focusedStage === stageNum;
      let sub = '';
      const convView = stageNum === 4 ? s.stage4 : stageNum === 5 ? s.stage5 : undefined;
      if (convView) {
        const rLbl = formatStage4StepperRoundLabel(convView);
        sub = `${rLbl} · ${fmtCompact(computeLiveStage4Elapsed(state, convView, runStatus))} · ${fmtCost(convView.totalCostUsd)}`;
      } else if ((st.activeDurationMs ?? 0) > 0 || (st.costUsd ?? 0) > 0) {
        const parts: string[] = [];
        if ((st.activeDurationMs ?? 0) > 0) parts.push(fmtCompact(st.activeDurationMs ?? 0));
        if ((st.costUsd ?? 0) > 0) parts.push(fmtCost(st.costUsd ?? 0));
        sub = parts.join(' · ');
      } else {
        sub = status === 'pending' ? 'pending' : status;
      }
      const title = st.title ?? `Stage ${stageNum}`;
      const arrow =
        idx < stageList.length - 1 ? '<span class="stage-arrow" aria-hidden="true">→</span>' : '';
      return (
        `<button type="button" class="stage-step ${clsMap[status] ?? 'stage-pending'}" data-stage="${stageNum}"${isFocused ? ' data-focused="true"' : ''} title="${stageNum} ${esc(title)} — ${esc(sub)}">`
        + `<span class="stage-dot">${esc(iconMap[status] ?? String(stageNum))}</span>`
        + `<span class="stage-meta"><span class="stage-meta-top"><strong>${stageNum} ${esc(title)}</strong></span>`
        + `<span class="stage-meta-sub">${esc(sub)}</span></span>`
        + `</button>${arrow}`
      );
    })
    .join('');
}

export function renderHeaderAndRail(state: VisualizerState): void {
  const s = state.current.snapshot;
  const runStatus = resolveClientRunStatus(s);
  const meta = state.config.runStatusMeta?.[runStatus] ?? {
    pillClass: 'pill-run-waiting',
    icon: '○',
    label: 'WAITING',
    titlePrefix: '',
    showBanner: false,
    bannerClass: '',
    bannerHeadline: '',
  };
  const isRunActive = runStatus === 'running';
  const pillLabel = isRunActive && s.runPid != null ? `RUNNING · PID ${s.runPid}` : meta.label;

  document.title = `${meta.titlePrefix || ''}AAMF Migration Visualizer — ${s.projectName}`;
  const projEl = byId('project-name');
  if (projEl) projEl.textContent = s.projectName;

  const statusPill = byId('run-status-pill');
  if (statusPill) {
    statusPill.className = `pill ${meta.pillClass}`;
    statusPill.dataset.runStatus = runStatus;
    statusPill.innerHTML =
      (isRunActive ? '<span class="live-dot"></span>' : `<span>${esc(meta.icon)}</span>`)
      + `<span>${esc(pillLabel)}</span>`;
  }

  const sesPill = byId('session-gen-pill');
  if (sesPill) {
    const sesCount = s.sessionCount ?? (Array.isArray(s.sessions) ? s.sessions.length : 0);
    const gen = s.generation ?? 0;
    sesPill.textContent = `${sesCount > 0 ? `Session #${sesCount}` : `Run ${trunc(s.runId, 12)}`} · Gen ${gen}`;
  }

  const pct = s.tasksTotal > 0 ? Math.round((s.tasksCompleted / s.tasksTotal) * 100) : 0;
  const published =
    s.tasksPublished ?? Math.max(0, s.tasksCompleted - (s.tasksWipCompleted ?? 0));
  const wip = s.tasksWipCompleted ?? 0;
  const provText = s.unitsProvisional > 0 ? ` (${s.unitsProvisional} prov)` : '';
  const progressEl = byId('kpi-progress-pill');
  if (progressEl) {
    progressEl.title = `${published} published + ${wip} in unit WIP · ${s.unitsCertified}/${s.unitsTotal} certified${provText}`;
    progressEl.innerHTML =
      '<span class="kpi-pill-label">Progress</span>'
      + `<span class="kpi-pill-val">${s.tasksCompleted}/${s.tasksTotal} (${pct}%)</span>`
      + `<span class="kpi-pill-sub">· ${s.unitsCertified}/${s.unitsTotal} cert${esc(provText)}</span>`;
  }

  const activeMs = computeLiveActiveWallMs(state);
  const timeEl = byId('kpi-time-pill');
  if (timeEl) {
    const tipParts = [`Active ${fmtDuration(activeMs)}`];
    if (s.calendarSpanMs != null) tipParts.push(`Calendar ${fmtDuration(s.calendarSpanMs)}`);
    if (s.pausedTimeMs != null && s.pausedTimeMs > 0) {
      tipParts.push(`Paused ${fmtDuration(s.pausedTimeMs)}`);
    }
    if (s.totalComputeMs != null && s.totalComputeMs > 0) {
      tipParts.push(`Agent compute ${fmtCompact(s.totalComputeMs)}`);
    }
    if (s.totalGateMs != null && s.totalGateMs > 0) {
      tipParts.push(`Gates ${fmtCompact(s.totalGateMs)}`);
    }
    timeEl.title = tipParts.join(' · ');
    const valEl = byId('kpi-active-time');
    if (valEl) valEl.textContent = fmtDuration(activeMs);
  }

  const spendEl = byId('kpi-spend-pill');
  if (spendEl) {
    const cachePct = Math.round((s.cacheHitRate || 0) * 100);
    const cov = s.usageCoverage;
    spendEl.title =
      `${cov.complete} complete, ${cov.partial} partial, ${cov.unavailable} unavailable, ${cov.unknown} unknown`
      + ` · ${s.inputTokens.toLocaleString()} recorded input (${s.cachedTokens.toLocaleString()} cache reads, `
      + `${s.cacheWriteTokens.toLocaleString()} cache writes, ${cachePct}% prompt cache hit rate) · ${s.outputTokens.toLocaleString()} output`;
    spendEl.innerHTML =
      '<span class="kpi-pill-label">Estimated cost</span>'
      + `<span class="kpi-pill-val">${esc(fmtCost(s.costUsd))}</span>`
      + `<span class="kpi-pill-sub">${cov.complete}/${s.invocations} calls fully metered</span>`;
  }

  const agentsPill = byId('active-agents-pill');
  const liveList = Array.isArray(s.activeAgents) ? s.activeAgents : [];
  const liveCount = liveList.length > 0 ? liveList.length : s.activeWorkers || 0;
  if (agentsPill) {
    const cap = s.maxWorkers != null ? `${liveCount} / ${s.maxWorkers}` : String(liveCount);
    agentsPill.classList.toggle('kpi-pill-active', isRunActive && liveCount > 0);
    agentsPill.classList.toggle('active', state.activeNowOpen);
    agentsPill.innerHTML =
      (isRunActive && liveCount > 0 ? '<span class="live-dot"></span>' : '<span>○</span>')
      + `<span class="kpi-pill-val">${esc(cap)}</span>`
      + '<span class="kpi-pill-sub">active</span>';
  }

  const ledgerBanner = byId('ledger-degradation-banner');
  if (ledgerBanner) {
    const degradation = s.ledgerDegradation;
    ledgerBanner.classList.toggle('hidden', !degradation);
    const headline = ledgerBanner.querySelector('strong');
    if (headline) headline.textContent = degradation ? `Run ledger ${degradation.state}` : '';
    const msgEl = byId('ledger-degradation-message');
    if (msgEl) msgEl.textContent = degradation ? degradation.message : '';
  }

  const banner = byId('run-status-banner');
  if (banner) {
    banner.className = `run-status-banner${meta.showBanner ? ` visible ${meta.bannerClass}` : ''}`;
    const hl = byId('run-banner-headline');
    if (hl) hl.textContent = meta.bannerHeadline || '';
    const reason = byId('run-banner-reason');
    if (reason) reason.textContent = s.runStatusReason ?? '';
    const time = byId('run-banner-time');
    if (time) time.textContent = meta.showBanner ? `Last activity: ${fmtTimeShort(s.updatedAt)}` : '';
    const jumpBtn = byId('jump-to-failure-btn');
    if (jumpBtn) jumpBtn.classList.toggle('hidden', runStatus !== 'failed');
  }

  document.querySelectorAll<HTMLElement>('.view-tab[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.primaryView);
  });

  renderStagesRail(state, s, runStatus);
  if (state.activeNowOpen) renderActiveNowDrawer(state);
}

export function renderEarlyStageWorkspace(state: VisualizerState, stageNum: number): void {
  const el = byId('stage-early-workspace');
  if (!el) return;
  const s = state.current.snapshot;
  const fallbackMeta = state.config.defaultStages[stageNum];
  const st: StageProgressSummary = (s.stages ?? []).find((x) => x.stage === stageNum) ?? {
    stage: stageNum,
    shortLabel: fallbackMeta?.shortLabel ?? `Stage ${stageNum}`,
    title: fallbackMeta?.title ?? `Stage ${stageNum}`,
    status: 'pending',
    activeDurationMs: 0,
    computeMs: 0,
    gateMs: 0,
    costUsd: 0,
    invocations: 0,
    substeps: [],
  };

  const stageSig = [
    st.status || '',
    st.invocations || 0,
    receiptDataKey(s),
    st.activeDurationMs || 0,
    Array.isArray(st.substeps) ? st.substeps.length : 0,
    s.ledgerDegradation ? `${s.ledgerDegradation.state}:${s.ledgerDegradation.message}` : '',
  ].join('|');

  if (
    isOnline(state.config)
    && (state.stageEarlyLoadedStage !== stageNum || state.stageEarlyLoadedSig !== stageSig)
  ) {
    const switchingStage = state.stageEarlyLoadedStage !== stageNum;
    state.stageEarlyLoadedStage = stageNum;
    state.stageEarlyLoadedSig = stageSig;
    if (switchingStage) {
      state.stageEarlyDetail = null;
      state.stageEarlyLedgerError = '';
    }
    const reqSeq = ++state.stageEarlyReqSeq;
    void fetch(`/api/inspect/stage/${stageNum}`)
      .then(async (r) => {
        if (reqSeq !== state.stageEarlyReqSeq) return null;
        if (!r.ok) {
          const error = await ledgerRequestError(r);
          if (error) {
            state.stageEarlyLedgerError = error;
            if (state.focusedStage === stageNum) renderEarlyStageWorkspace(state, stageNum);
          }
          return null;
        }
        state.stageEarlyLedgerError = '';
        return (await r.json()) as EntityInspectionPayload;
      })
      .then((d) => {
        if (reqSeq !== state.stageEarlyReqSeq) return;
        if (d && state.focusedStage === stageNum) {
          state.stageEarlyDetail = d;
          renderEarlyStageWorkspace(state, stageNum);
        }
      })
      .catch(() => {});
  }

  const d = state.stageEarlyDetail;
  if (state.stageEarlyLedgerError) {
    el.innerHTML = renderLedgerDetailError(state.stageEarlyLedgerError);
    return;
  }

  const hasSubsteps = (st.substeps ?? []).length > 0;
  const substepsCard = hasSubsteps
    ? '<div class="panel-card"><div class="panel-card-head"><span>Substeps</span></div>'
      + '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Substep</th><th>Status</th><th>Count</th><th>Duration</th></tr></thead><tbody>'
      + st.substeps
        .map(
          (sub) =>
            `<tr><td><strong>${esc(sub.label)}</strong></td><td class="nowrap"><span class="mini-badge ${statusBadgeClass(sub.status)}">${esc(sub.status)}</span></td><td class="num nowrap">${sub.count}</td><td class="mono nowrap">${esc(fmtDuration(sub.durationMs))}</td></tr>`,
        )
        .join('')
      + '</tbody></table></div></div>'
    : '';

  const artifactsHtml =
    d && Array.isArray(d.artifacts) && d.artifacts.length > 0
      ? '<div class="stage-early-grid">'
        + d.artifacts
          .map(
            (art) =>
              `<div class="metric-box"><div class="metric-box-label artifact-name">${esc(art.name)}</div>`
              + `<div class="metric-box-val">${art.exists ? '<span class="mini-badge mini-ok">✓ present</span>' : '<span class="mini-badge mini-neutral">pending</span>'}</div>`
              + `<div class="card-meta" style="margin-top:4px">${esc(art.path)}</div></div>`,
          )
          .join('')
        + '</div>'
      : `<div class="muted">${isOnline(state.config) ? 'Loading stage artifacts…' : 'Artifact inspection available in live watch mode.'}</div>`;

  const invsHtml =
    d && Array.isArray(d.invocations) && d.invocations.length > 0
      ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Role</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th></th></tr></thead><tbody>'
        + d.invocations
          .map(
            (inv) =>
              `<tr class="clickable-row" data-inspect-kind="invocation" data-inspect-id="${esc(inv.id)}">`
              + `<td class="nowrap"><strong>${esc(inv.role)}</strong> #${inv.attempt}</td>`
              + `<td class="mono nowrap">${esc(inv.model)}</td>`
              + `<td class="nowrap"><span class="mini-badge ${statusBadgeClass(inv.status)}">${esc(inv.status)}</span></td>`
              + `<td class="mono nowrap">${esc(inv.durationMs != null ? fmtDuration(inv.durationMs) : '—')}</td>`
              + `<td class="mono nowrap">${esc(fmtInvocationCost(inv))}</td>`
              + `<td class="nowrap"><button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${esc(inv.id)}">Stream Output →</button></td>`
              + '</tr>',
          )
          .join('')
        + '</tbody></table></div>'
      : `<div class="muted">No agent invocations recorded in Stage ${stageNum}.</div>`;

  const hasGates = Boolean(d && Array.isArray(d.gates) && d.gates.length > 0);
  const gatesCard =
    hasGates && d
      ? '<div class="panel-card"><div class="panel-card-head"><span>Stage Gates</span></div>'
        + '<div class="stage4-gates-grid">'
        + d.gates
          .map(
            (g) =>
              `<div class="stage4-gate-card ${g.passed ? 'stage4-gate-pass' : 'stage4-gate-fail'}">`
              + `<div class="stage4-gate-top"><span class="stage4-gate-name">${esc(g.gateName)}</span>`
              + `<span class="mini-badge ${g.passed ? 'mini-ok' : 'mini-fail'}">${g.passed ? '✓ PASS' : '✕ FAIL'}</span></div>`
              + `<div class="stage4-gate-meta"><span>${g.findings ? g.findings.length : 0} findings</span><span title="${esc(fmtTimeShort(g.createdAt))}">${esc(fmtTimeCompact(g.createdAt))}</span></div></div>`,
          )
          .join('')
        + '</div></div>'
      : '';

  const previewBtn =
    state.current.unitLayout && state.current.unitLayout.nodes.length > 0
      ? `<button type="button" class="ctrl-btn ctrl-btn-primary" id="early-preview-units">Preview Proposed Units Graph (${state.current.unitLayout.nodes.length}) →</button>`
      : '';

  el.innerHTML =
    '<div class="stage4-head">'
    + '<div class="stage4-head-left">'
    + `<span class="stage4-title">Stage ${stageNum}: ${esc(st.title)}</span>`
    + `<span class="mini-badge ${statusBadgeClass(st.status)}">${esc(st.status || 'pending')}</span>`
    + '</div>'
    + '<div class="stage4-head-right">'
    + `<span class="stage4-meta-text">Active: ${esc(fmtDuration(st.activeDurationMs || 0))} · Estimate: ${esc(fmtCost(st.costUsd || 0))} · Calls: ${st.invocations || 0}</span>`
    + previewBtn
    + '</div></div>'
    + `<div class="panel-card"><div class="panel-card-head"><span>Stage ${stageNum} Invocations</span></div>${invsHtml}</div>`
    + `<div class="panel-card"><div class="panel-card-head"><span>Stage Artifacts</span></div>${artifactsHtml}</div>`
    + substepsCard
    + gatesCard;
}

export function renderWorkspaces(
  state: VisualizerState,
  forceFit: boolean,
  opts: RenderWorkspaceOptions = {},
): void {
  const liveTick = Boolean(opts.liveTick);
  const dataChanged = opts.dataChanged !== false;
  byId('view-graph')?.classList.toggle('hidden', state.primaryView !== 'graph');
  byId('view-timeline')?.classList.toggle('hidden', state.primaryView !== 'timeline');
  byId('view-history')?.classList.toggle('hidden', state.primaryView !== 'history');

  if (state.primaryView === 'graph') {
    const showEarly = state.focusedStage < 3;
    const showConvergence = state.focusedStage === 4 || state.focusedStage === 5;
    const showStage3 = state.focusedStage === 3;
    byId('stage-early-workspace')?.classList.toggle('hidden', !showEarly);
    byId('stage3-workspace')?.classList.toggle('hidden', !showStage3);
    const s4Panel = byId('stage4-panel');
    if (s4Panel) {
      s4Panel.classList.toggle('visible', showConvergence);
      if (showConvergence && (!liveTick || dataChanged)) renderStage4Workspace(state);
    }
    if (showEarly) renderEarlyStageWorkspace(state, state.focusedStage);
    if (showStage3) renderStage3Graph(state, forceFit);
  } else if (state.primaryView === 'timeline') {
    if (!liveTick || dataChanged || !state.timelineData) {
      void loadAndRenderTimeline(state);
    }
  } else if (state.primaryView === 'history') {
    if (!liveTick || dataChanged || !state.historyData) {
      void loadAndRenderHistory(state);
    }
  }
}

export function jumpToFailure(state: VisualizerState): void {
  const s = state.current.snapshot;
  if (s.stage5 && s.stage5.status === 'failed') {
    state.primaryView = 'graph';
    state.focusedStage = 5;
    renderHeaderAndRail(state);
    renderWorkspaces(state, false);
    void inspectEntity(state, 'stage', '5', { tab: 'trace' });
    return;
  }
  if (s.stage4 && s.stage4.status === 'failed') {
    state.primaryView = 'graph';
    state.focusedStage = 4;
    renderHeaderAndRail(state);
    renderWorkspaces(state, false);
    void inspectEntity(state, 'stage', '4', { tab: 'trace' });
    return;
  }
  const failedTask = (s.tasks ?? []).find((t) => t.status === 'failed');
  if (failedTask) {
    state.primaryView = 'graph';
    state.focusedStage = 3;
    void openUnitScopedGraph(state, failedTask.unitId, (fit) => {
      renderHeaderAndRail(state);
      renderWorkspaces(state, fit);
    }).then(() => {
      void inspectEntity(state, 'task', failedTask.taskId, { tab: 'trace' });
    });
    return;
  }
  const failedUnit = (s.units ?? []).find((u) => u.status === 'failed');
  if (failedUnit) {
    state.primaryView = 'graph';
    state.focusedStage = 3;
    state.graphScope = 'units';
    renderHeaderAndRail(state);
    renderWorkspaces(state, false);
    void inspectEntity(state, 'unit', failedUnit.unitId, { tab: 'trace' });
    return;
  }
  void inspectEntity(state, 'stage', String(s.currentStage), { tab: 'trace' });
}
