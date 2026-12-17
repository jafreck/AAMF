/**
 * DOM event delegation, canvas pan/zoom, minimap drag, inspector resize, and
 * keyboard shortcuts for the browser visualizer.
 *
 * @module visualizer/events
 */

import { loadOlderRounds, renderStage4Workspace } from './convergence.js';
import { STORAGE_KEY_INSPECTOR_W, byId } from './dom.js';
import {
  applyCollapsedGroupsToSvg,
  applyGraphFilteringAndHighlight,
  applyTransform,
  fitGraphToViewport,
  focusActiveNodes,
  openUnitScopedGraph,
  panFromMinimapEvent,
  renderGraphControls,
  renderLegendBar,
  renderMinimap,
  renderStage3Graph,
} from './graph.js';
import { computeDisplayedOutput, inspectEntity, renderInspector } from './inspector.js';
import { loadAndRenderHistory } from './history-view.js';
import { loadAndRenderTimeline } from './timeline-view.js';
import { getActiveGraphLayout, recordDetailsToggle } from './state.js';
import type {
  GraphScope,
  HistorySubTab,
  InspectionEntityKind,
  InspectorTab,
  InvocationSort,
  ObligationStatusFilter,
  PrimaryView,
  TimelineGranularity,
  TimelineSort,
  VisualizerState,
} from './types.js';
import {
  buildOfflineHistory,
  buildOfflineTimeline,
  jumpToFailure,
  renderActiveNowDrawer,
  renderHeaderAndRail,
  renderHistoryView,
  renderTimelineView,
  renderWorkspaces,
} from './views.js';

export function wireVisualizerEvents(state: VisualizerState): void {
  const refreshAll = (forceFit: boolean): void => {
    renderHeaderAndRail(state);
    renderWorkspaces(state, forceFit);
  };

  document.addEventListener(
    'toggle',
    (ev) => {
      const t = ev.target;
      if (!(t instanceof Element) || t.tagName !== 'DETAILS') return;
      const key = t.getAttribute('data-details-key');
      if (!key) return;
      recordDetailsToggle(state, key, t.hasAttribute('open'));
    },
    true,
  );

  document.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const moreRounds = target.closest<HTMLElement>('#stage-convergence-more');
    if (moreRounds?.dataset.cursor) {
      void loadOlderRounds(state, moreRounds.dataset.stage === '5' ? 5 : 4, moreRounds.dataset.cursor);
      return;
    }
    const historyCursor = target.closest<HTMLElement>('[data-history-cursor]')?.dataset.historyCursor;
    if (historyCursor) {
      void loadAndRenderHistory(state, fetch, historyCursor);
      return;
    }
    const timelineCursor = target.closest<HTMLElement>('[data-timeline-cursor]')?.dataset.timelineCursor;
    if (timelineCursor) {
      void loadAndRenderTimeline(state, fetch, timelineCursor);
      return;
    }
    const inspectionCursor = target.closest<HTMLElement>('[data-inspection-cursor]')?.dataset.inspectionCursor;
    if (inspectionCursor && state.selectedEntity) {
      void inspectEntity(state, state.selectedEntity.kind, state.selectedEntity.id, { silent: true, cursor: inspectionCursor });
      return;
    }

    const viewBtn = target.closest<HTMLElement>('.view-tab[data-view]');
    if (viewBtn?.dataset.view) {
      state.primaryView = viewBtn.dataset.view as PrimaryView;
      refreshAll(false);
      return;
    }

    const stageBtn = target.closest<HTMLElement>('.stage-step[data-stage]');
    if (stageBtn?.dataset.stage) {
      const stNum = Number(stageBtn.dataset.stage);
      state.primaryView = 'graph';
      state.focusedStage = stNum;
      refreshAll(stNum === 3);
      if (stNum < 3) void inspectEntity(state, 'stage', String(stNum), { tab: 'overview' });
      return;
    }

    if (target.closest('#active-agents-pill')) {
      state.activeNowOpen = !state.activeNowOpen;
      renderHeaderAndRail(state);
      renderActiveNowDrawer(state);
      return;
    }
    if (target.closest('#active-now-close')) {
      state.activeNowOpen = false;
      renderHeaderAndRail(state);
      renderActiveNowDrawer(state);
      return;
    }

    if (target.closest('#session-gen-pill')) {
      state.primaryView = 'history';
      state.historySubTab = 'sessions';
      refreshAll(false);
      return;
    }

    if (target.closest('#jump-to-failure-btn')) {
      jumpToFailure(state);
      return;
    }

    const scopeBtn = target.closest<HTMLElement>('.scope-btn[data-scope]');
    if (scopeBtn?.dataset.scope) {
      state.graphScope = scopeBtn.dataset.scope as GraphScope;
      if (state.graphScope !== 'unit-tasks') {
        ++state.unitLayoutReqSeq;
        state.scopedUnitId = null;
        state.scopedUnitLayout = null;
      }
      state.legendFilter = null;
      state.hasFittedOnce = false;
      renderStage3Graph(state, true);
      return;
    }

    if (target.closest('#toggle-collapse-done')) {
      state.collapseDoneUnits = !state.collapseDoneUnits;
      renderGraphControls(state, getActiveGraphLayout(state));
      applyCollapsedGroupsToSvg(state);
      return;
    }

    const colToggle = target.closest<HTMLElement>('.dag-group-toggle[data-collapse-unit]');
    if (colToggle?.dataset.collapseUnit) {
      ev.stopPropagation();
      const uid = colToggle.dataset.collapseUnit;
      if (state.collapsedGroups.has(uid)) state.collapsedGroups.delete(uid);
      else state.collapsedGroups.add(uid);
      applyCollapsedGroupsToSvg(state);
      return;
    }

    if (target.closest('#crumb-all-units')) {
      ++state.unitLayoutReqSeq;
      state.graphScope = 'units';
      state.scopedUnitId = null;
      state.scopedUnitLayout = null;
      state.hasFittedOnce = false;
      renderStage3Graph(state, true);
      return;
    }
    if (target.closest('#crumb-inspect-unit') && state.scopedUnitId) {
      void inspectEntity(state, 'unit', state.scopedUnitId, { tab: 'overview' });
      return;
    }
    if (target.closest('#crumb-full-tasks')) {
      ++state.unitLayoutReqSeq;
      state.graphScope = 'tasks';
      state.scopedUnitId = null;
      state.scopedUnitLayout = null;
      state.hasFittedOnce = false;
      renderStage3Graph(state, true);
      return;
    }

    const legBtn = target.closest<HTMLElement>('.legend-chip[data-legend-state]');
    if (legBtn?.dataset.legendState) {
      const st = legBtn.dataset.legendState;
      state.legendFilter = state.legendFilter === st ? null : st;
      const layout = getActiveGraphLayout(state);
      renderLegendBar(state, layout);
      applyGraphFilteringAndHighlight(state, layout);
      return;
    }

    if (target.closest('#btn-fit')) {
      fitGraphToViewport(state);
      return;
    }
    if (target.closest('#btn-focus-active')) {
      focusActiveNodes(state);
      return;
    }
    if (target.closest('#btn-zoom-in')) {
      state.scale = Math.min(2.2, state.scale * 1.2);
      applyTransform(state);
      return;
    }
    if (target.closest('#btn-zoom-out')) {
      state.scale = Math.max(0.03, state.scale / 1.2);
      applyTransform(state);
      return;
    }

    if (target.closest('#minimap-toggle')) {
      ev.stopPropagation();
      state.minimapDismissed = !state.minimapDismissed;
      renderMinimap(state, getActiveGraphLayout(state));
      return;
    }

    if (target.closest('#early-preview-units')) {
      state.focusedStage = 3;
      state.graphScope = 'units';
      state.hasFittedOnce = false;
      refreshAll(true);
      return;
    }

    if (target.closest('#s4-view-stage3-btn')) {
      state.focusedStage = 3;
      refreshAll(true);
      return;
    }
    const s4ObUnit = target.closest<HTMLElement>('[data-s4-ob-unit]');
    if (s4ObUnit?.dataset.s4ObUnit) {
      state.stage4ObUnitFilter = s4ObUnit.dataset.s4ObUnit;
      renderStage4Workspace(state);
      return;
    }
    const s4ObKind = target.closest<HTMLElement>('[data-s4-ob-kind]');
    if (s4ObKind?.dataset.s4ObKind) {
      state.stage4ObKindFilter = s4ObKind.dataset.s4ObKind;
      renderStage4Workspace(state);
      return;
    }

    const drillBtn = target.closest<HTMLElement>('[data-drill-unit]');
    if (drillBtn?.dataset.drillUnit) {
      void openUnitScopedGraph(state, drillBtn.dataset.drillUnit, refreshAll);
      return;
    }

    const openOutBtn = target.closest<HTMLElement>('[data-open-output]');
    if (openOutBtn?.dataset.openOutput) {
      ev.stopPropagation();
      state.activeNowOpen = false;
      renderActiveNowDrawer(state);
      void inspectEntity(state, 'invocation', openOutBtn.dataset.openOutput, {
        tab: 'output',
        invocationId: openOutBtn.dataset.openOutput,
      });
      return;
    }

    const inspEl = target.closest<HTMLElement>('[data-inspect-kind][data-inspect-id]');
    if (inspEl?.dataset.inspectKind && inspEl.dataset.inspectId) {
      void inspectEntity(
        state,
        inspEl.dataset.inspectKind as InspectionEntityKind,
        inspEl.dataset.inspectId,
        { tab: inspEl.dataset.inspectKind === 'round' || inspEl.dataset.inspectTab === 'trace' ? 'trace' : 'overview' },
      );
      return;
    }

    const nodeEl = target.closest<SVGElement>('.dag-node[data-node-id]');
    if (nodeEl?.dataset.nodeId && !state.dragMoved) {
      const kind: InspectionEntityKind = state.graphScope === 'units' ? 'unit' : 'task';
      void inspectEntity(state, kind, nodeEl.dataset.nodeId, { tab: 'overview' });
      return;
    }

    const inspTab = target.closest<HTMLElement>('.insp-tab[data-insp-tab]');
    if (inspTab?.dataset.inspTab) {
      state.inspectorTab = inspTab.dataset.inspTab as InspectorTab;
      renderInspector(state);
      return;
    }
    if (target.closest('#insp-close-btn')) {
      state.selectedEntity = null;
      state.inspectedDetail = null;
      state.inspectorLedgerError = '';
      state.lastInspectedDetailJson = '';
      renderInspector(state);
      if (state.primaryView === 'graph' && state.focusedStage === 3) {
        applyGraphFilteringAndHighlight(state, getActiveGraphLayout(state));
      }
      return;
    }
    if (target.closest('#insp-expand-btn')) {
      const insp = byId('inspector');
      if (insp) {
        const expanded = insp.classList.toggle('expanded');
        const btn = byId('insp-expand-btn');
        if (btn) btn.textContent = expanded ? 'Collapse' : 'Expand';
      }
      return;
    }
    if (target.closest('#insp-fmt-btn')) {
      state.outputFormatted = true;
      renderInspector(state);
      return;
    }
    if (target.closest('#insp-raw-btn')) {
      state.outputFormatted = false;
      renderInspector(state);
      return;
    }

    const tlGran = target.closest<HTMLElement>('[data-tl-gran]');
    if (tlGran?.dataset.tlGran) {
      state.timelineGranularity = tlGran.dataset.tlGran as TimelineGranularity;
      renderTimelineView(state, state.timelineData ?? buildOfflineTimeline(state));
      return;
    }

    const histTab = target.closest<HTMLElement>('[data-hist-tab]');
    if (histTab?.dataset.histTab) {
      state.historySubTab = histTab.dataset.histTab as HistorySubTab;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
      return;
    }
    const obSt = target.closest<HTMLElement>('[data-ob-status]');
    if (obSt?.dataset.obStatus) {
      state.obStatusFilter = obSt.dataset.obStatus as ObligationStatusFilter;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
    }
  });

  document.addEventListener('dblclick', (ev) => {
    const target = ev.target;
    if (!(target instanceof Element)) return;
    const nodeEl = target.closest<SVGElement>('.dag-node[data-node-id]');
    if (nodeEl && state.graphScope === 'units') {
      const uid = nodeEl.dataset.unitId || nodeEl.dataset.nodeId;
      if (uid) void openUnitScopedGraph(state, uid, refreshAll);
    }
  });

  document.addEventListener('input', (ev) => {
    const t = ev.target;
    if (!(t instanceof HTMLInputElement)) return;
    if (t.id === 'graph-search') {
      state.searchQuery = t.value;
      applyGraphFilteringAndHighlight(state, getActiveGraphLayout(state));
    } else if (t.id === 'insp-out-search') {
      state.outputSearch = t.value;
      const pre = byId('insp-output-pre');
      if (pre && state.inspectedDetail) {
        pre.textContent = computeDisplayedOutput(state, state.inspectedDetail, state.outputSearch);
        if (state.outputFollowTail) pre.scrollTop = pre.scrollHeight;
      } else {
        renderInspector(state);
        const input = byId('insp-out-search') as HTMLInputElement | null;
        if (input) {
          input.focus();
          input.setSelectionRange(input.value.length, input.value.length);
        }
      }
    } else if (t.id === 'hist-inv-search') {
      state.invSearch = t.value;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
      const input = byId('hist-inv-search') as HTMLInputElement | null;
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    }
  });

  document.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!(t instanceof HTMLInputElement || t instanceof HTMLSelectElement)) return;
    if (t.id === 'unit-filter') {
      state.unitFilter = t.value;
      applyGraphFilteringAndHighlight(state, getActiveGraphLayout(state));
    } else if (t.id === 'toggle-prior-gen' && t instanceof HTMLInputElement) {
      state.includePriorGenerations = Boolean(t.checked);
      if (state.selectedEntity) {
        void inspectEntity(state, state.selectedEntity.kind, state.selectedEntity.id);
      }
    } else if (t.id === 'insp-inv-select') {
      state.selectedInvocationId = t.value;
      if (state.selectedEntity) {
        void inspectEntity(state, state.selectedEntity.kind, state.selectedEntity.id, {
          invocationId: t.value,
        });
      }
    } else if (t.id === 'insp-follow-tail' && t instanceof HTMLInputElement) {
      state.outputFollowTail = Boolean(t.checked);
    } else if (t.id === 'insp-logs-warn' && t instanceof HTMLInputElement) {
      state.logsWarnErrorOnly = Boolean(t.checked);
      renderInspector(state);
    } else if (t.id === 'tl-sort-select') {
      state.timelineSort = t.value as TimelineSort;
      renderTimelineView(state, state.timelineData ?? buildOfflineTimeline(state));
    } else if (t.id === 'hist-inv-stage') {
      state.invStageFilter = t.value;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
    } else if (t.id === 'hist-inv-role') {
      state.invRoleFilter = t.value;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
    } else if (t.id === 'hist-inv-status') {
      state.invStatusFilter = t.value;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
    } else if (t.id === 'hist-inv-sort') {
      state.invSort = t.value as InvocationSort;
      renderHistoryView(state, state.historyData ?? buildOfflineHistory(state));
    }
  });

  const viewport = byId('canvas-viewport');
  if (viewport) {
    viewport.addEventListener('mousedown', (ev) => {
      if (ev.target instanceof Element && ev.target.closest('#minimap-box')) return;
      if (ev.button !== 0) return;
      state.draggingCanvas = true;
      state.dragMoved = false;
      state.dragStartX = ev.clientX - state.panX;
      state.dragStartY = ev.clientY - state.panY;
      viewport.classList.add('dragging');
    });
    window.addEventListener('mousemove', (ev) => {
      if (!state.draggingCanvas) return;
      const nx = ev.clientX - state.dragStartX;
      const ny = ev.clientY - state.dragStartY;
      if (Math.abs(nx - state.panX) > 3 || Math.abs(ny - state.panY) > 3) state.dragMoved = true;
      state.panX = nx;
      state.panY = ny;
      applyTransform(state);
    });
    window.addEventListener('mouseup', () => {
      if (!state.draggingCanvas) return;
      state.draggingCanvas = false;
      viewport.classList.remove('dragging');
      setTimeout(() => {
        state.dragMoved = false;
      }, 0);
    });
    viewport.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? 120 : 1;
        const dx = ev.deltaX * unit;
        const dy = ev.deltaY * unit;

        if (!ev.ctrlKey && (ev.shiftKey || Math.abs(dx) > Math.abs(dy))) {
          const panDx = ev.shiftKey && dx === 0 ? dy : dx;
          const panDy = ev.shiftKey ? 0 : dy;
          state.panX -= Math.max(-80, Math.min(80, panDx)) * 0.75;
          state.panY -= Math.max(-80, Math.min(80, panDy)) * 0.75;
          applyTransform(state);
          return;
        }

        const clampedDy = Math.max(-50, Math.min(50, dy));
        if (clampedDy === 0) return;
        const sensitivity = ev.ctrlKey ? 0.0045 : 0.0015;
        const factor = Math.exp(-clampedDy * sensitivity);
        const next = Math.max(0.03, Math.min(2.5, state.scale * factor));
        const rect = viewport.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        state.panX = mx - ((mx - state.panX) * next) / state.scale;
        state.panY = my - ((my - state.panY) * next) / state.scale;
        state.scale = next;
        applyTransform(state);
      },
      { passive: false },
    );
  }

  let draggingMinimap = false;
  const mmBox = byId('minimap-box');
  if (mmBox) {
    mmBox.addEventListener('mousedown', (ev) => {
      if (ev.target instanceof Element && ev.target.closest('#minimap-toggle')) return;
      ev.stopPropagation();
      draggingMinimap = true;
      panFromMinimapEvent(state, ev);
    });
    window.addEventListener('mousemove', (ev) => {
      if (draggingMinimap) panFromMinimapEvent(state, ev);
    });
    window.addEventListener('mouseup', () => {
      draggingMinimap = false;
    });
  }

  const resizer = byId('inspector-resizer');
  const inspectorEl = byId('inspector');
  if (inspectorEl) {
    try {
      const saved = Number(localStorage.getItem(STORAGE_KEY_INSPECTOR_W));
      if (Number.isFinite(saved) && saved >= 300 && saved <= 900) {
        inspectorEl.style.width = `${saved}px`;
      }
    } catch {
      // ignore localStorage restrictions
    }
  }
  if (resizer && inspectorEl) {
    let resizing = false;
    resizer.addEventListener('mousedown', (ev) => {
      ev.preventDefault();
      resizing = true;
      inspectorEl.classList.remove('expanded');
      const expBtn = byId('insp-expand-btn');
      if (expBtn) expBtn.textContent = 'Expand';
      resizer.classList.add('dragging');
    });
    window.addEventListener('mousemove', (ev) => {
      if (!resizing) return;
      const w = Math.max(
        300,
        Math.min(Math.floor(window.innerWidth * 0.72), window.innerWidth - ev.clientX),
      );
      inspectorEl.style.width = `${w}px`;
    });
    window.addEventListener('mouseup', () => {
      if (!resizing) return;
      resizing = false;
      resizer.classList.remove('dragging');
      try {
        localStorage.setItem(STORAGE_KEY_INSPECTOR_W, String(inspectorEl.offsetWidth));
      } catch {
        // ignore localStorage restrictions
      }
    });
  }

  document.addEventListener('keydown', (ev) => {
    const t = ev.target;
    if (
      t instanceof HTMLElement
      && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')
    ) {
      if (ev.key === 'Escape') t.blur();
      return;
    }
    if (ev.key === '/') {
      ev.preventDefault();
      byId('graph-search')?.focus();
    } else if (ev.key === 'f' || ev.key === 'F') {
      if (state.primaryView === 'graph' && state.focusedStage === 3) focusActiveNodes(state);
    } else if (ev.key === '1') {
      state.primaryView = 'graph';
      refreshAll(false);
    } else if (ev.key === '2') {
      state.primaryView = 'timeline';
      refreshAll(false);
    } else if (ev.key === '3') {
      state.primaryView = 'history';
      refreshAll(false);
    } else if (ev.key === 'Escape') {
      if (state.activeNowOpen) {
        state.activeNowOpen = false;
        renderHeaderAndRail(state);
        renderActiveNowDrawer(state);
      } else if (state.selectedEntity && state.selectedEntity.crumbs.length > 1) {
        const parent = state.selectedEntity.crumbs[state.selectedEntity.crumbs.length - 2];
        if (parent) void inspectEntity(state, parent.kind, parent.id, { tab: 'overview' });
      } else if (state.selectedEntity) {
        state.selectedEntity = null;
        state.inspectedDetail = null;
        state.inspectorLedgerError = '';
        state.lastInspectedDetailJson = '';
        renderInspector(state);
        if (state.primaryView === 'graph' && state.focusedStage === 3) {
          applyGraphFilteringAndHighlight(state, getActiveGraphLayout(state));
        }
      } else if (state.graphScope === 'unit-tasks') {
        ++state.unitLayoutReqSeq;
        state.graphScope = 'units';
        state.scopedUnitId = null;
        state.scopedUnitLayout = null;
        state.hasFittedOnce = false;
        renderStage3Graph(state, true);
      }
    }
  });
}
