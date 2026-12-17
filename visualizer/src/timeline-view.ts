/**
 * Timeline view renderer and `/api/timeline` loader (with offline fallback).
 *
 * @module visualizer/timeline-view
 */

import {
  PALETTE,
  byId,
  esc,
  fmtCompact,
  fmtCost,
  fmtDuration,
  isOnline,
  ledgerRequestError,
  renderLedgerDetailError,
} from './dom.js';
import type { TimelineBreakdownEntry, TimelinePayload, VisualizerState } from './types.js';

export function buildOfflineTimeline(state: VisualizerState): TimelinePayload {
  const s = state.current.snapshot;
  const stages = s.stages ?? [];
  const units = (s.units ?? []).map((u) => {
    const tel = s.unitTelemetry?.[u.unitId];
    return {
      unitId: u.unitId,
      name: u.name,
      status: u.status,
      activeWallMs: tel?.activeWallMs ?? 0,
      computeMs: tel?.computeMs ?? 0,
      gateMs: tel?.gateMs ?? 0,
      costUsd: tel?.costUsd ?? 0,
      invocations: tel?.invocations ?? 0,
      spans: [],
    };
  });
  return {
    runId: s.runId,
    generation: s.generation ?? 0,
    activeWallTimeMs: s.activeWallTimeMs ?? s.wallTimeMs ?? 0,
    calendarSpanMs: s.calendarSpanMs ?? s.wallTimeMs ?? 0,
    pausedTimeMs: s.pausedTimeMs ?? 0,
    totalComputeMs: s.totalComputeMs ?? 0,
    totalGateMs: s.totalGateMs ?? 0,
    sessions: s.sessions ?? [],
    pauseGaps: [],
    stages,
    units,
    breakdownByStage: stages.map((st) => ({
      key: `Stage ${st.stage}`,
      invocations: st.invocations,
      durationMs: st.activeDurationMs,
      costUsd: st.costUsd,
      inputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      usageCoverage: { complete: 0, partial: 0, unavailable: 0, unknown: 0 },
    })),
    breakdownByRole: [],
    breakdownByModel: [],
  };
}

export function renderBreakdownCard(
  title: string,
  rows: readonly TimelineBreakdownEntry[],
): string {
  const totalCost = rows.reduce((a, r) => a + (r.costUsd || 0), 0);
  const totalDur = rows.reduce((a, r) => a + (r.durationMs || 0), 0);
  if (!rows.length) {
    return `<div class="panel-card"><div class="panel-card-head"><span>${esc(title)}</span></div><div class="muted">No telemetry recorded yet.</div></div>`;
  }
  const segs = rows
    .map((r, i) => {
      const pct =
        totalDur > 0
          ? Math.max(1, Math.round((r.durationMs / totalDur) * 100))
          : Math.round(100 / rows.length);
      const color = PALETTE[i % PALETTE.length] ?? '#38bdf8';
      return `<div class="stacked-seg" style="width:${pct}%;background:${color}" title="${esc(r.key)}"></div>`;
    })
    .join('');
  const legend = rows
    .slice(0, 8)
    .map((r, i) => {
      const color = PALETTE[i % PALETTE.length] ?? '#38bdf8';
      const titleAttr =
        r.inputTokens != null
          ? ` title="${esc(`${r.inputTokens} recorded input (${r.cachedTokens} cache reads, ${r.cacheWriteTokens} cache writes), ${r.outputTokens} output`)}"`
          : '';
      return (
        `<div class="breakdown-row"${titleAttr}><span><span class="breakdown-swatch" style="background:${color}"></span><strong>${esc(r.key)}</strong> <span class="muted">(${r.invocations})</span></span>`
        + `<span class="mono muted">${esc(fmtCompact(r.durationMs))} · ${esc(fmtCost(r.costUsd))}</span></div>`
      );
    })
    .join('');
  return (
    `<div class="panel-card"><div class="panel-card-head"><span>${esc(title)}</span><span class="card-meta">${esc(fmtCompact(totalDur))} · est. ${esc(fmtCost(totalCost))}</span></div>`
    + `<div class="stacked-bar">${segs}</div><div class="breakdown-legend">${legend}</div></div>`
  );
}

export function renderTimelineView(state: VisualizerState, data: TimelinePayload): void {
  const el = byId('timeline-content');
  if (!el) return;
  if (state.timelineLedgerError) {
    el.innerHTML = renderLedgerDetailError(state.timelineLedgerError);
    return;
  }

  const maxSessionDur = Math.max(1, ...data.sessions.map((s) => s.durationMs || 0));
  const sessionsHtml =
    data.sessions.length > 0
      ? data.sessions
          .map((ses, idx) => {
            const prev = idx > 0 ? data.sessions[idx - 1] : null;
            const prevStatus = prev ? `${prev.exitStatus} → ` : '';
            const pause =
              (ses.pauseBeforeMs ?? 0) > 0
                ? `<div class="pause-gap-banner">⏸ ${esc(fmtCompact(ses.pauseBeforeMs ?? 0))} paused · ${esc(prevStatus + (ses.command || 'resumed'))}</div>`
                : '';
            const dur = ses.durationMs || 0;
            const barWidth = Math.max(4, Math.round((dur / maxSessionDur) * 100));
            const color =
              ses.exitStatus === 'running'
                ? '#38bdf8'
                : ses.exitStatus === 'failed' || ses.exitStatus === 'crashed'
                  ? '#f87171'
                  : '#10b981';
            return (
              `${pause}<div class="gantt-row" data-inspect-kind="session" data-inspect-id="${esc(ses.sessionId)}">`
              + `<span class="gantt-label">Session #${ses.index} (${esc(ses.command)})</span>`
              + `<div class="gantt-track session-bar-track"><div class="gantt-bar" style="left:0;width:${barWidth}%;background:${color}"></div></div>`
              + `<span class="gantt-meta">${esc(fmtCompact(dur))} · ${esc(fmtCost(ses.costUsd))}</span></div>`
            );
          })
          .join('')
      : '<div class="muted">Single-session run or no session ledger rows recorded.</div>';

  let ganttRowsHtml = '';
  if (state.timelineGranularity === 'stages') {
    const maxMs = Math.max(1, ...data.stages.map((st) => st.activeDurationMs || 0));
    ganttRowsHtml = data.stages
      .map((st, idx) => {
        const w = Math.max(2, Math.round(((st.activeDurationMs || 0) / maxMs) * 100));
        const color = PALETTE[idx % PALETTE.length] ?? '#38bdf8';
        return (
          `<div class="gantt-row" data-inspect-kind="stage" data-inspect-id="${st.stage}">`
          + `<span class="gantt-label">Stage ${st.stage}: ${esc(st.title)}</span>`
          + `<div class="gantt-track"><div class="gantt-bar" style="left:0;width:${w}%;background:${color}"></div></div>`
          + `<span class="gantt-meta">${esc(fmtCompact(st.activeDurationMs))} · ${esc(fmtCost(st.costUsd))}</span></div>`
        );
      })
      .join('');
  } else {
    const sorted = [...data.units].sort((a, b) => {
      if (state.timelineSort === 'duration') return (b.activeWallMs || 0) - (a.activeWallMs || 0);
      if (state.timelineSort === 'cost') return (b.costUsd || 0) - (a.costUsd || 0);
      return a.unitId.localeCompare(b.unitId);
    });
    const maxMs = Math.max(1, ...sorted.map((u) => u.activeWallMs || 0));
    ganttRowsHtml =
      sorted.length > 0
        ? sorted
            .map((u) => {
              const w =
                u.activeWallMs > 0 ? Math.max(2, Math.round((u.activeWallMs / maxMs) * 100)) : 1;
              const col = state.config.unitStyles[u.status]?.accent ?? '#64748b';
              return (
                `<div class="gantt-row" data-inspect-kind="unit" data-inspect-id="${esc(u.unitId)}">`
                + `<span class="gantt-label" title="${esc(u.name)}">${esc(u.name)}</span>`
                + `<div class="gantt-track"><div class="gantt-bar" style="left:0;width:${w}%;background:${col}"></div></div>`
                + `<span class="gantt-meta">${esc(fmtCompact(u.activeWallMs))} · ${esc(fmtCost(u.costUsd))}</span></div>`
              );
            })
            .join('')
        : '<div class="muted">No compilation unit timing data recorded yet.</div>';
  }

  el.innerHTML =
    '<div class="breakdown-grid">'
    + renderBreakdownCard('By Stage', data.breakdownByStage ?? [])
    + renderBreakdownCard('By Role', data.breakdownByRole ?? [])
    + renderBreakdownCard('By Model', data.breakdownByModel ?? [])
    + '</div>'
    + `<div class="panel-card"><div class="panel-card-head"><span>Sessions &amp; Pause Gaps</span><span class="card-meta">Active ${esc(fmtDuration(data.activeWallTimeMs))} · Paused ${esc(fmtCompact(data.pausedTimeMs))} · Compute ${esc(fmtCompact(data.totalComputeMs))} · Gates ${esc(fmtCompact(data.totalGateMs))}</span></div><div class="gantt-list">${sessionsHtml}</div></div>`
    + '<div class="panel-card"><div class="panel-card-head"><span>Activity Gantt</span>'
    + '<div class="toolbar-group">'
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.timelineGranularity === 'stages' ? ' active' : ''}" data-tl-gran="stages">Stages &amp; Sessions</button>`
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.timelineGranularity === 'units' ? ' active' : ''}" data-tl-gran="units">Compilation Units</button>`
    + (state.timelineGranularity === 'units'
      ? `<select class="ctrl-select" id="tl-sort-select"><option value="start"${state.timelineSort === 'start' ? ' selected' : ''}>Sort: Unit Order</option><option value="duration"${state.timelineSort === 'duration' ? ' selected' : ''}>Sort: Longest Duration</option><option value="cost"${state.timelineSort === 'cost' ? ' selected' : ''}>Sort: Highest Cost</option></select>`
      : '')
    + `</div></div><div class="gantt-list">${ganttRowsHtml}</div></div>`;
}

export async function loadAndRenderTimeline(
  state: VisualizerState,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (isOnline(state.config)) {
    try {
      const res = await fetchImpl('/api/timeline');
      if (res.ok) {
        state.timelineLedgerError = '';
        state.timelineData = (await res.json()) as TimelinePayload;
      } else {
        const error = await ledgerRequestError(res);
        if (error) state.timelineLedgerError = error;
      }
    } catch {
      // fallback below
    }
  }
  renderTimelineView(state, state.timelineData ?? buildOfflineTimeline(state));
}
