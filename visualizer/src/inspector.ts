/**
 * Unified Breadcrumb Entity Inspector: state transitions, live/offline detail
 * loading, ledger recovery handling, and shell rendering.
 *
 * @module visualizer/inspector
 */

import { mergeInspectionPage } from '../../src/observability/projector/merge-pages.js';
import {
  byId,
  esc,
  fmtCompact,
  isOnline,
  ledgerRequestError,
  renderLedgerDetailError,
  statusBadgeClass,
  trunc,
} from './dom.js';
import { applyGraphFilteringAndHighlight } from './graph.js';
import {
  computeDisplayedOutput,
  renderBreakdownBarHtml,
  renderInspectorLogs,
  renderInspectorOutput,
  renderInspectorOverview,
  renderInspectorTrace,
} from './inspector-tabs.js';
import { getActiveGraphLayout, resolveClientRunStatus, restoreDetailsState } from './state.js';
import { handleStalePage, isCurrentView, isExpectedPage } from './revision.js';
import type {
  ActiveAgentView,
  BreadcrumbItem,
  EntityInspectionPayload,
  InspectEntityOptions,
  InspectionEntityKind,
  VisualizerState,
} from './types.js';

export {
  computeDisplayedOutput,
  renderBreakdownBarHtml,
  renderInspectorLogs,
  renderInspectorOutput,
  renderInspectorOverview,
  renderInspectorTrace,
};

export function renderActiveAgentCard(state: VisualizerState, a: ActiveAgentView): string {
  const started = Date.parse(a.startedAt);
  const liveRunning =
    isOnline(state.config) && resolveClientRunStatus(state.current.snapshot) === 'running';
  const elapsed =
    liveRunning && Number.isFinite(started) ? Math.max(0, Date.now() - started) : a.elapsedMs || 0;
  const btn = a.id
    ? `<button type="button" class="ctrl-btn ctrl-btn-sm ctrl-btn-primary" data-open-output="${esc(a.id)}">Inspect Live →</button>`
    : a.taskId
      ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="task" data-inspect-id="${esc(a.taskId)}">Inspect →</button>`
      : '';
  return (
    '<div class="active-agent-card">'
    + '<div class="active-agent-info">'
    + `<span class="active-agent-label"><span class="mini-badge mini-run">S${a.stage}</span> ${esc(a.label || a.role)}</span>`
    + `<span class="card-meta">${esc(a.role)}${a.model ? ` · ${esc(a.model)}` : ''} · <span class="live-agent-clock" data-started-at="${esc(a.startedAt)}">${esc(fmtCompact(elapsed))}</span></span>`
    + `</div>${btn}</div>`
  );
}

export function buildBreadcrumbs(
  state: VisualizerState,
  kind: InspectionEntityKind,
  id: string,
  detail: EntityInspectionPayload | null,
): BreadcrumbItem[] {
  const crumbs: BreadcrumbItem[] = [];
  if (kind === 'stage') {
    crumbs.push({ kind: 'stage', id: String(id), label: `Stage ${id}` });
  } else if (kind === 'unit') {
    crumbs.push({ kind: 'stage', id: '3', label: 'Stage 3' });
    crumbs.push({ kind: 'unit', id, label: id });
  } else if (kind === 'task') {
    const taskNode = (state.current.taskLayout.nodes ?? []).find((n) => n.id === id);
    const uid =
      taskNode?.unitId
      ?? (typeof detail?.summary?.unitId === 'string' ? detail.summary.unitId : undefined);
    crumbs.push({ kind: 'stage', id: '3', label: 'Stage 3' });
    if (uid) crumbs.push({ kind: 'unit', id: uid, label: uid });
    crumbs.push({ kind: 'task', id, label: id });
  } else if (kind === 'invocation') {
    const inv = detail?.invocations?.[0];
    if (inv) {
      const stNum = String(inv.stage || '3').replace(/^stage/, '');
      crumbs.push({ kind: 'stage', id: stNum, label: `Stage ${stNum}` });
      if (inv.unitId) crumbs.push({ kind: 'unit', id: inv.unitId, label: inv.unitId });
      if (inv.taskId) crumbs.push({ kind: 'task', id: inv.taskId, label: inv.taskId });
      crumbs.push({ kind: 'invocation', id, label: `${inv.role} #${inv.attempt}` });
    } else {
      crumbs.push({ kind: 'invocation', id, label: trunc(id, 18) });
    }
  } else if (kind === 'session') {
    crumbs.push({ kind: 'session', id, label: `Session ${trunc(id, 14)}` });
  } else if (kind === 'round') {
    const stage = detail?.summary?.stage;
    if (typeof stage === 'number') crumbs.push({ kind: 'stage', id: String(stage), label: `Stage ${stage}` });
    crumbs.push({ kind: 'round', id, label: detail?.title ?? `Round ${trunc(id, 14)}` });
  } else {
    crumbs.push({ kind: 'safe-point', id, label: `Safe Point: ${id}` });
  }
  return crumbs;
}

export function buildOfflineEntityDetail(state: VisualizerState, kind: InspectionEntityKind, id: string): EntityInspectionPayload {
  return state.config.offlineViews?.inspections[JSON.stringify([kind, id])] ?? {
    kind, id, title: `${kind} ${id}`, invocations: [], attempts: [], gates: [], spans: [], trace: [], logs: [],
    outputRaw: '', outputFormatted: '', outputTruncated: false, evidenceState: 'not-included',
  };
}

export function renderInspector(state: VisualizerState): void {
  const head = byId('inspector-head');
  const body = byId('inspector-body');
  const tabsEl = byId('inspector-tabs');
  if (!head || !body || !tabsEl) return;
  const inspEl = byId('inspector');
  const expandLabel = inspEl?.classList.contains('expanded') ? 'Collapse' : 'Expand';

  if (!state.selectedEntity) {
    tabsEl.classList.add('hidden');
    head.innerHTML =
      `<div class="inspector-head-row"><span class="inspector-title">Inspector</span>`
      + `<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-expand-btn">${expandLabel}</button></div>`
      + '<div class="card-meta">Click any stage, unit, task, invocation, or session to inspect.</div>';
    const agents = state.current.snapshot.activeAgents ?? [];
    body.innerHTML =
      `<div class="panel-card"><div class="panel-card-head"><span>Awaiting outcomes (${agents.length})</span></div>`
      + (agents.length > 0
        ? agents.map((a) => renderActiveAgentCard(state, a)).join('')
        : '<div class="muted">No open invocation dispatches recorded.</div>')
      + '</div>'
      + '<div class="panel-card"><div class="panel-card-head"><span>Keyboard Shortcuts</span></div>'
      + '<div class="card-meta"><kbd>/</kbd> Search · <kbd>f</kbd> Focus active · <kbd>1</kbd>/<kbd>2</kbd>/<kbd>3</kbd> Graph/Timeline/History · <kbd>Esc</kbd> Back / Clear</div></div>';
    return;
  }

  tabsEl.classList.remove('hidden');
  tabsEl.querySelectorAll<HTMLElement>('.insp-tab[data-insp-tab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.inspTab === state.inspectorTab);
  });

  const d = state.inspectedDetail;
  const crumbsHtml = (state.selectedEntity.crumbs ?? [])
    .map((c, idx, arr) =>
      idx < arr.length - 1
        ? `<button type="button" class="crumb-link" data-inspect-kind="${esc(c.kind)}" data-inspect-id="${esc(c.id)}">${esc(c.label)}</button><span class="crumb-sep">›</span>`
        : `<span class="crumb-current">${esc(c.label)}</span>`,
    )
    .join('');

  head.innerHTML =
    `<div class="crumb-trail">${crumbsHtml}</div>`
    + '<div class="inspector-head-row">'
    + `<span class="inspector-title" title="${esc(d?.title || state.selectedEntity.id)}">${esc(d?.title || state.selectedEntity.id)}</span>`
    + '<div class="toolbar-group">'
    + (d?.status
      ? `<span class="mini-badge ${statusBadgeClass(d.status)}">${esc(d.status)}</span>`
      : '')
    + `<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-expand-btn">${expandLabel}</button>`
    + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="insp-close-btn">✕</button>'
    + '</div></div>';

  if (state.inspectorLedgerError) {
    body.innerHTML = renderLedgerDetailError(state.inspectorLedgerError);
    return;
  }
  if (!d || d.id !== state.selectedEntity.id || d.kind !== state.selectedEntity.kind) {
    body.innerHTML = '<div class="muted">Loading telemetry…</div>';
    return;
  }

  const more = d.nextCursor === undefined ? ''
    : `<button type="button" class="ctrl-btn" data-inspection-cursor="${esc(d.nextCursor)}">More ${d.kind === 'gate' ? 'findings' : 'activity'}</button>`;
  if (state.inspectorTab === 'overview') {
    body.innerHTML = renderInspectorOverview(state, d);
    restoreDetailsState(state, body);
  } else if (state.inspectorTab === 'trace') {
    body.innerHTML = renderInspectorTrace(state, d);
    restoreDetailsState(state, body);
  } else if (state.inspectorTab === 'output') {
    body.innerHTML = renderInspectorOutput(state, d);
    if (state.outputFollowTail) {
      const pre = byId('insp-output-pre');
      if (pre) pre.scrollTop = pre.scrollHeight;
    }
  } else if (state.inspectorTab === 'logs') {
    body.innerHTML = renderInspectorLogs(state, d);
  }
  if (more && (state.inspectorTab === 'trace' || (state.inspectorTab === 'overview' && d.kind === 'unit'))) {
    body.insertAdjacentHTML('beforeend', more);
  }
}

export async function inspectEntity(
  state: VisualizerState,
  kind: InspectionEntityKind,
  id: string,
  opts: InspectEntityOptions = {},
  fetchImpl: typeof fetch = fetch,
  renderFn: (s: VisualizerState) => void = renderInspector,
): Promise<void> {
  const silent = Boolean(opts.silent);
  if (
    silent
    && (!state.selectedEntity || state.selectedEntity.kind !== kind || state.selectedEntity.id !== id)
  ) {
    return;
  }
  if (!isExpectedPage(state, state.inspectedDetail, opts.cursor)) return;
  const reqId = ++state.inspectReqSeq;
  if (!silent) {
    if (opts.tab) state.inspectorTab = opts.tab;
    if (opts.invocationId !== undefined) state.selectedInvocationId = opts.invocationId;
    else if (kind === 'invocation') state.selectedInvocationId = id;
    else state.selectedInvocationId = null;

    state.inspectorLedgerError = '';
    state.lastInspectedDetailJson = '';
    state.selectedEntity = {
      kind,
      id,
      title: id,
      crumbs: buildBreadcrumbs(state, kind, id, null),
    };
    if (
      state.primaryView === 'graph'
      && state.focusedStage === 3
      && typeof document !== 'undefined'
    ) {
      applyGraphFilteringAndHighlight(state, getActiveGraphLayout(state));
    }
    renderFn(state);
  } else if (opts.invocationId !== undefined) {
    state.selectedInvocationId = opts.invocationId;
  }

  if (!isOnline(state.config)) {
    const stored = state.config.offlineViews?.inspections[JSON.stringify([kind, id])];
    const offlineDetail: EntityInspectionPayload = stored ?? {
      ...buildOfflineEntityDetail(state, kind, id), evidenceState: 'not-included',
    };
    const offlineJson = JSON.stringify(offlineDetail);
    if (silent && offlineJson === state.lastInspectedDetailJson) return;
    state.lastInspectedDetailJson = offlineJson;
    state.inspectedDetail = offlineDetail;
    if (state.selectedEntity) {
      state.selectedEntity.crumbs = buildBreadcrumbs(state, kind, id, state.inspectedDetail);
    }
    renderFn(state);
    return;
  }

  const qs = new URLSearchParams();
  if (opts.cursor !== undefined) qs.set('cursor', opts.cursor);
  qs.set('includePriorGenerations', state.includePriorGenerations ? 'true' : 'false');
  if (state.selectedInvocationId && kind !== 'invocation') {
    qs.set('invocation', state.selectedInvocationId);
  }
  try {
    const res = await fetchImpl(
      `/api/inspect/${encodeURIComponent(kind)}/${encodeURIComponent(id)}?${qs.toString()}`,
    );
    if (reqId !== state.inspectReqSeq || !isExpectedPage(state, state.inspectedDetail, opts.cursor)) return;
    if (
      silent
      && (!state.selectedEntity || state.selectedEntity.kind !== kind || state.selectedEntity.id !== id)
    ) {
      return;
    }
    if (handleStalePage(state, res)) return;
    if (res.ok) {
      const nextJson = await res.text();
      if (reqId !== state.inspectReqSeq || !isExpectedPage(state, state.inspectedDetail, opts.cursor)) return;
      const recoveringLedger = Boolean(state.inspectorLedgerError);
      if (silent && !recoveringLedger && nextJson === state.lastInspectedDetailJson) return;
      const nextDetail = JSON.parse(nextJson) as EntityInspectionPayload;
      if (nextDetail.kind !== kind || nextDetail.id !== id || !isCurrentView(state, nextDetail)) {
        state.inspectorLedgerError = 'Detail is not at the displayed revision; refreshing.';
        renderFn(state);
        return;
      }
      state.inspectorLedgerError = '';
      const prevInvId =
        state.selectedInvocationId ?? state.inspectedDetail?.selectedInvocationId ?? null;
      const prevInvocations = state.inspectedDetail?.invocations;
      state.lastInspectedDetailJson = nextJson;
      const previous = opts.cursor === undefined ? null : state.inspectedDetail;
      state.inspectedDetail = previous ? mergeInspectionPage(previous, nextDetail) : nextDetail;
      if (state.inspectedDetail.selectedInvocationId) {
        state.selectedInvocationId = state.inspectedDetail.selectedInvocationId;
      }
      const nextInvId =
        state.selectedInvocationId ?? state.inspectedDetail.selectedInvocationId ?? null;
      if (state.selectedEntity) {
        state.selectedEntity.title = state.inspectedDetail.title || id;
        state.selectedEntity.crumbs = buildBreadcrumbs(state, kind, id, state.inspectedDetail);
      }

      if (
        silent
        && !recoveringLedger
        && opts.cursor === undefined
        && state.inspectorTab === 'output'
        && typeof document !== 'undefined'
      ) {
        const pre = byId('insp-output-pre');
        if (
          pre
          && prevInvId === nextInvId
          && JSON.stringify(prevInvocations) === JSON.stringify(nextDetail.invocations)
        ) {
          const searchInput = byId('insp-out-search') as HTMLInputElement | null;
          const curFilter = searchInput ? searchInput.value : state.outputSearch;
          pre.textContent = computeDisplayedOutput(state, state.inspectedDetail, curFilter);
          if (state.outputFollowTail) pre.scrollTop = pre.scrollHeight;
          return;
        }
      }
      renderFn(state);
    } else {
      const error = await ledgerRequestError(res);
      if (error && reqId === state.inspectReqSeq) {
        state.inspectorLedgerError = error;
        renderFn(state);
      }
    }
  } catch {
    // Keep current detail on transient error
  }
}
