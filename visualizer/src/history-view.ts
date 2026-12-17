/**
 * History view renderer (sessions, safe points, invocations explorer,
 * obligations & failures) and `/api/history` loader.
 *
 * @module visualizer/history-view
 */

import {
  byId,
  esc,
  fmtCompact,
  fmtCost,
  fmtInvocationCost,
  fmtInvocationUsage,
  fmtTimeCompact,
  fmtTimeShort,
  isOnline,
  ledgerRequestError,
  renderLedgerDetailError,
  statusBadgeClass,
  trunc,
} from './dom.js';
import type { HistoryPayload, VisualizerState } from './types.js';

export function buildOfflineHistory(state: VisualizerState): HistoryPayload {
  return state.config.offlineViews?.history ?? {
    runId: state.current.snapshot.runId, generation: state.current.snapshot.generation ?? 0,
    sessions: [], safePoints: [], invocations: [], failures: [],
    obligations: { counts: { open: 0, discharged: 0, waived: 0, unverified: 0, total: 0 }, items: [] },
  };
}

export function renderHistoryView(state: VisualizerState, data: HistoryPayload): void {
  const el = byId('history-content');
  if (!el) return;
  if (state.historyLedgerError) {
    el.innerHTML = renderLedgerDetailError(state.historyLedgerError);
    return;
  }

  const prevSearch = byId('hist-inv-search') as HTMLInputElement | null;
  const searchHadFocus = Boolean(prevSearch && document.activeElement === prevSearch);
  const selStart = searchHadFocus && prevSearch ? prevSearch.selectionStart : null;
  const selEnd = searchHadFocus && prevSearch ? prevSearch.selectionEnd : null;
  if (prevSearch) state.invSearch = prevSearch.value;

  const subBar =
    '<div class="subtab-bar"><div class="subtab-pills">'
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.historySubTab === 'sessions' ? ' active' : ''}" data-hist-tab="sessions">Sessions &amp; Safe Points (${data.totals?.sessions ?? data.sessions.length} / ${data.totals?.safePoints ?? data.safePoints.length})</button>`
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.historySubTab === 'invocations' ? ' active' : ''}" data-hist-tab="invocations">Invocations Explorer (${data.totals?.invocations ?? data.invocations.length})</button>`
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.historySubTab === 'obligations' ? ' active' : ''}" data-hist-tab="obligations">Obligations &amp; Failures (${data.obligations.counts.open} / ${data.totals?.failures ?? data.failures.length})</button>`
    + '</div></div>';

  let bodyHtml = '';
  if (state.historySubTab === 'sessions') {
    const sesTable =
      data.sessions.length > 0
        ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th class="nowrap">#</th><th class="nowrap">Command</th><th class="nowrap">Gen</th><th class="nowrap">Status</th><th class="nowrap">Started</th><th class="nowrap">Active</th><th class="nowrap">Calls</th><th class="nowrap">Estimate</th><th>Reason</th></tr></thead><tbody>'
          + [...data.sessions]
            .reverse()
            .map(
              (ses) =>
                `<tr class="clickable-row" data-inspect-kind="session" data-inspect-id="${esc(ses.sessionId)}">`
                + `<td class="mono nowrap"><strong>#${ses.index}</strong></td>`
                + `<td class="mono nowrap">${esc(ses.command)}</td>`
                + `<td class="mono nowrap">G${ses.generation}</td>`
                + `<td class="nowrap"><span class="mini-badge ${statusBadgeClass(ses.exitStatus)}">${ses.exitStatus === 'running' ? 'Liveness unknown' : esc(ses.exitStatus)}</span></td>`
                + `<td class="mono nowrap" title="${esc(fmtTimeShort(ses.startedAt))}">${esc(fmtTimeCompact(ses.startedAt))}</td>`
                + `<td class="mono nowrap">${ses.durationMs === undefined ? 'Unknown' : esc(fmtCompact(ses.durationMs))}</td>`
                + `<td class="num nowrap">${ses.invocations}</td>`
                + `<td class="mono nowrap">${esc(fmtCost(ses.costUsd))}</td>`
                + `<td class="muted session-reason-cell">${esc(trunc(ses.exitReason || '—', 80))}</td></tr>`,
            )
            .join('')
          + '</tbody></table></div>'
        : '<div class="muted">No session ledger entries recorded.</div>';

    const spTable =
      data.safePoints.length > 0
        ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th class="nowrap">Safe Point</th><th class="nowrap">Kind</th><th class="nowrap">Gen</th><th class="nowrap">Line</th><th class="nowrap">Commit</th><th class="nowrap">Recorded</th></tr></thead><tbody>'
          + [...data.safePoints]
            .reverse()
            .map(
              (sp) =>
                `<tr class="clickable-row" data-inspect-kind="safe-point" data-inspect-id="${esc(sp.id ?? '')}">`
                + `<td class="mono nowrap"><strong>${esc(sp.name)}</strong></td>`
                + `<td class="nowrap"><span class="mini-badge mini-neutral">${esc(sp.kind)}</span></td>`
                + `<td class="mono nowrap">G${sp.generation ?? 0}</td>`
                + `<td class="nowrap">${sp.activeLine === false ? '<span class="mini-badge mini-warn">rewound</span>' : '<span class="mini-badge mini-ok">active</span>'}</td>`
                + `<td class="mono nowrap">${esc((sp.commitOid || '—').slice(0, 10))}</td>`
                + `<td class="mono nowrap" title="${esc(fmtTimeShort(sp.recordedAt))}">${esc(fmtTimeCompact(sp.recordedAt))}</td></tr>`,
            )
            .join('')
          + '</tbody></table></div>'
        : '<div class="muted">No safe points recorded yet.</div>';

    bodyHtml =
      `<div class="panel-card"><div class="panel-card-head"><span>Execution Sessions</span></div>${sesTable}</div>`
      + `<div class="panel-card"><div class="panel-card-head"><span>Safe Points</span></div>${spTable}</div>`;
  } else if (state.historySubTab === 'invocations') {
    const roles = Array.from(new Set(data.invocations.map((i) => i.role))).sort();
    const q = state.invSearch.trim().toLowerCase();
    const filtered = data.invocations
      .filter((i) => {
        if (state.invStageFilter !== 'all' && String(i.stage) !== state.invStageFilter) {
          return false;
        }
        if (state.invRoleFilter !== 'all' && i.role !== state.invRoleFilter) return false;
        if (state.invStatusFilter !== 'all' && i.status !== state.invStatusFilter) return false;
        if (
          q
          && !`${i.id} ${i.role} ${i.unitId ?? ''} ${i.taskId ?? ''} ${i.model}`
            .toLowerCase()
            .includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (state.invSort === 'duration') return (b.durationMs ?? 0) - (a.durationMs ?? 0);
        if (state.invSort === 'cost') return (b.costUsd || 0) - (a.costUsd || 0);
        return String(b.createdAt).localeCompare(String(a.createdAt));
      });

    const controls =
      '<div class="toolbar-group">'
      + `<input type="search" class="ctrl-input" id="hist-inv-search" placeholder="Search unit, task, model…" value="${esc(state.invSearch)}" />`
      + `<select class="ctrl-select" id="hist-inv-stage"><option value="all">All stages</option>${[0, 1, 2, 3, 4, 5].map((n) => `<option value="${n}"${state.invStageFilter === String(n) ? ' selected' : ''}>Stage ${n}</option>`).join('')}</select>`
      + `<select class="ctrl-select" id="hist-inv-role"><option value="all">All roles</option>${roles.map((r) => `<option value="${esc(r)}"${state.invRoleFilter === r ? ' selected' : ''}>${esc(r)}</option>`).join('')}</select>`
      + `<select class="ctrl-select" id="hist-inv-status"><option value="all">All status</option>${['ok', 'failed', 'running', 'unsettled', 'cancelled'].map((status) => `<option value="${status}"${state.invStatusFilter === status ? ' selected' : ''}>${status}</option>`).join('')}</select>`
      + `<select class="ctrl-select" id="hist-inv-sort"><option value="newest"${state.invSort === 'newest' ? ' selected' : ''}>Newest</option><option value="duration"${state.invSort === 'duration' ? ' selected' : ''}>Longest</option><option value="cost"${state.invSort === 'cost' ? ' selected' : ''}>Highest cost</option></select>`
      + '</div>';

    const rows = filtered
      .slice(0, 200)
      .map(
        (i) =>
          `<tr class="clickable-row" data-open-output="${esc(i.id)}">`
          + `<td class="mono nowrap">S${i.stage}</td>`
          + `<td class="nowrap"><strong>${esc(i.role)}</strong> #${i.attempt}</td>`
          + `<td class="mono nowrap">${esc(i.taskId || i.unitId || 'workspace')}</td>`
          + `<td class="mono nowrap">${esc(trunc(i.model, 22))}</td>`
          + `<td class="nowrap"><span class="mini-badge ${statusBadgeClass(i.status)}">${esc(i.status)}</span></td>`
          + `<td class="mono nowrap">${i.durationMs != null ? esc(fmtCompact(i.durationMs)) : '—'}</td>`
          + `<td class="mono nowrap" title="${esc(fmtInvocationUsage(i))}">${esc(fmtInvocationCost(i))}</td>`
          + `<td class="mono nowrap" title="${esc(fmtTimeShort(i.dispatchedAt ?? i.startedAt))}">${esc(fmtTimeCompact(i.dispatchedAt ?? i.startedAt))}</td></tr>`,
      )
      .join('');

    bodyHtml =
      `<div class="panel-card"><div class="panel-card-head"><span>Invocations (${filtered.length} shown)</span>${controls}</div>`
      + (filtered.length > 0
        ? `<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Stage</th><th>Role</th><th>Scope</th><th>Model</th><th>Status</th><th>Duration</th><th>Estimated cost</th><th>Started</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : '<div class="muted">No matching invocations.</div>')
      + '</div>';
  } else {
    const obs = data.obligations.items.filter(
      (o) => state.obStatusFilter === 'all' || o.status === state.obStatusFilter,
    );
    const counts = data.obligations.counts as Readonly<Record<string, number>>;
    const obFilters = (['open', 'discharged', 'waived', 'unverified', 'all'] as const)
      .map(
        (st) =>
          `<button type="button" class="ctrl-btn ctrl-btn-sm${state.obStatusFilter === st ? ' active' : ''}" data-ob-status="${st}">${st}${st !== 'all' ? ` (${counts[st] ?? 0})` : ''}</button>`,
      )
      .join('');

    const obTable =
      obs.length > 0
        ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>ID</th><th>Status</th><th>Kind</th><th>Unit</th><th>Subject</th></tr></thead><tbody>'
          + obs
            .map(
              (o) =>
                `<tr><td class="mono">${esc(o.id)}</td><td><span class="mini-badge ${statusBadgeClass(o.status)}">${esc(o.status)}</span></td>`
                + `<td class="mono">${esc(o.kind)}</td>`
                + `<td>${o.unitId ? `<button type="button" class="dep-chip" data-inspect-kind="unit" data-inspect-id="${esc(o.unitId)}">${esc(o.unitId)}</button>` : '<span class="muted">workspace</span>'}</td>`
                + `<td>${esc(o.subject)}</td></tr>`,
            )
            .join('')
          + '</tbody></table></div>'
        : `<div class="muted">No obligations with status "${esc(state.obStatusFilter)}".</div>`;

    const failTable =
      data.failures.length > 0
        ? '<div class="data-table-wrap"><table class="data-table"><thead><tr><th>Kind</th><th>Target</th><th>Detail</th><th>Time</th></tr></thead><tbody>'
          + data.failures
            .map((f) => {
              const targetKind =
                f.kind === 'task'
                  ? 'task'
                  : f.kind === 'invocation'
                    ? 'invocation'
                    : f.unitId
                      ? 'unit'
                      : 'stage';
              const targetId =
                f.kind === 'task'
                  ? f.taskId || f.id
                  : f.kind === 'invocation'
                    ? f.id
                    : f.unitId || String(f.stage || 4);
              return (
                `<tr class="clickable-row" data-inspect-kind="${targetKind}" data-inspect-id="${esc(targetId)}">`
                + `<td class="nowrap"><span class="mini-badge mini-fail">${esc(f.kind)}</span></td>`
                + `<td class="mono nowrap"><strong>${esc(f.title)}</strong></td>`
                + `<td>${esc(trunc(f.detail || '—', 120))}</td>`
                + `<td class="mono nowrap" title="${esc(fmtTimeShort(f.timestamp))}">${esc(fmtTimeCompact(f.timestamp))}</td></tr>`
              );
            })
            .join('')
          + '</tbody></table></div>'
        : '<div class="muted">No failures recorded.</div>';

    bodyHtml =
      `<div class="panel-card"><div class="panel-card-head"><span>Obligations</span><div class="toolbar-group">${obFilters}</div></div>${obTable}</div>`
      + `<div class="panel-card"><div class="panel-card-head"><span>Failures (${data.failures.length})</span></div>${failTable}</div>`;
  }

  const recoveries = state.historySubTab === 'sessions' && data.recoveries?.length
    ? `<div class="panel-card"><div class="panel-card-head"><span>Recovery history</span></div><ul>${data.recoveries.map(row =>
      `<li>${esc(row.kind)} ${esc(row.target)} · ${esc(row.state)} · G${row.oldGeneration}${row.generation === undefined ? '' : ` → G${row.generation}`} · ${esc(row.reason)}</li>`,
    ).join('')}</ul></div>` : '';
  const generations = state.historySubTab === 'sessions' && data.generations?.length
    ? `<div class="panel-card"><div class="panel-card-head"><span>Generation changes</span></div><ul>${data.generations.map(row =>
      `<li>G${row.previousGeneration} → G${row.generation} · ${esc(row.reason ?? row.recoveryId ?? '—')} · ${esc(row.targetCommit)}</li>`,
    ).join('')}</ul></div>` : '';
  const more = data.nextOffset !== undefined
    ? `<button type="button" class="ctrl-btn" data-history-offset="${data.nextOffset}">More history</button>` : '';
  el.innerHTML = subBar + bodyHtml + generations + recoveries + more;
  if (searchHadFocus) {
    const nextSearch = byId('hist-inv-search') as HTMLInputElement | null;
    if (nextSearch) {
      nextSearch.focus();
      if (selStart != null && selEnd != null) {
        try {
          nextSearch.setSelectionRange(selStart, selEnd);
        } catch {
          // ignore unsupported selection range
        }
      }
    }
  }
}

const historyRequests = new WeakMap<VisualizerState, number>();

export async function loadAndRenderHistory(
  state: VisualizerState,
  fetchImpl: typeof fetch = fetch,
  offset = 0,
): Promise<void> {
  if (isOnline(state.config)) {
    const request = (historyRequests.get(state) ?? 0) + 1;
    historyRequests.set(state, request);
    try {
      const res = await fetchImpl(`/api/history?offset=${offset}`);
      if (request !== historyRequests.get(state)) return;
      if (res.ok) {
        const next = await res.json() as HistoryPayload;
        if (request !== historyRequests.get(state) || !isCurrentView(state, next)) return;
        state.historyLedgerError = '';
        const previous = state.historyData;
        state.historyData = offset > 0 && previous && previous.runId === next.runId && previous.revision === next.revision
          ? {
            ...next,
            invocations: [...previous.invocations, ...next.invocations], failures: [...previous.failures, ...next.failures],
            obligations: { counts: next.obligations.counts, items: [...previous.obligations.items, ...next.obligations.items] },
            sessions: [...next.sessions, ...previous.sessions], safePoints: [...next.safePoints, ...previous.safePoints],
            recoveries: [...(next.recoveries ?? []), ...(previous.recoveries ?? [])],
            generations: [...(next.generations ?? []), ...(previous.generations ?? [])],
          } : next;
      } else {
        state.historyLedgerError = await ledgerRequestError(res) ?? `History request failed (${res.status})`;
      }
    } catch (error) {
      if (request !== historyRequests.get(state)) return;
      state.historyLedgerError = String(error);
    }
  }
  renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
}
import { isCurrentView } from './revision.js';
