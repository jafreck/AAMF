/**
 * Graph toolbar controls, collapsible groups, dependency highlighting,
 * pan/zoom/fit viewport, minimap, and unit-scoped graph navigation.
 *
 * @module visualizer/graph
 */

import { byId, esc, isOnline } from './dom.js';
import { buildClientGraphSvg, patchGraphSvgInPlace } from './graph-svg.js';
import { getActiveGraphLayout, resolveClientRunStatus } from './state.js';
import type {
  TaskGraphLayout,
  TaskGraphNode,
  UnitGraphLayout,
  UnitGraphNode,
  VisualizerState,
} from './types.js';

export { buildClientGraphSvg, patchGraphSvgInPlace };

export function computeFilteredNodeIds(
  layout: UnitGraphLayout | TaskGraphLayout,
  opts: {
    readonly legendFilter: string | null;
    readonly unitFilter: string;
    readonly searchQuery: string;
  },
): Set<string> {
  const q = opts.searchQuery.trim().toLowerCase();
  const matchingIds = new Set<string>();
  for (const n of layout.nodes) {
    let ok = true;
    if (opts.legendFilter && n.state !== opts.legendFilter) ok = false;
    if (opts.unitFilter && n.unitId !== opts.unitFilter) ok = false;
    if (q) {
      const taskNode = n as TaskGraphNode;
      const unitNode = n as UnitGraphNode;
      const hay = [
        n.id,
        n.name,
        taskNode.displayName,
        n.unitId,
        taskNode.unitName,
        unitNode.targetPath,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) ok = false;
    }
    if (ok) matchingIds.add(n.id);
  }
  return matchingIds;
}

export function renderLegendBar(
  state: VisualizerState,
  layout: UnitGraphLayout | TaskGraphLayout,
): void {
  const bar = byId('legend-bar');
  if (!bar) return;
  const isUnits = state.graphScope === 'units';
  const order = isUnits ? state.config.unitOrder : state.config.taskOrder;
  const styles = isUnits ? state.config.unitStyles : state.config.taskStyles;
  const counts: Readonly<Record<string, number>> = isUnits
    ? layout.stateCounts ?? {}
    : (layout as TaskGraphLayout).plannedStateCounts ?? layout.stateCounts ?? {};
  const chips = order
    .map((st) => {
      const sty = styles[st];
      if (!sty) return '';
      const count = counts[st] ?? 0;
      return (
        `<button type="button" class="legend-chip${state.legendFilter === st ? ' active' : ''}" data-legend-state="${esc(st)}" title="${esc(sty.description)}">`
        + `<span class="legend-swatch" style="background:${sty.accent};border-color:${sty.stroke}">${esc(sty.symbol)}</span>`
        + `<span>${esc(sty.label)}</span>`
        + `<span class="legend-count">${count}</span>`
        + '</button>'
      );
    })
    .join('');
  const lifecycleCount = isUnits ? 0 : (layout as TaskGraphLayout).lifecycleCount ?? 0;
  const milestoneNote =
    !isUnits && lifecycleCount > 0
      ? `<span class="legend-milestone-note">(+${lifecycleCount} milestones)</span>`
      : '';
  bar.innerHTML = `<span class="legend-title">State Legend</span>${chips}${milestoneNote}`;
}

export function renderGraphControls(
  state: VisualizerState,
  layout: UnitGraphLayout | TaskGraphLayout,
): void {
  document.querySelectorAll<HTMLElement>('.scope-btn[data-scope]').forEach((btn) => {
    btn.classList.toggle(
      'active',
      btn.dataset.scope === state.graphScope
        || (state.graphScope === 'unit-tasks' && btn.dataset.scope === 'units'),
    );
  });
  const collapseDoneBtn = byId('toggle-collapse-done');
  if (collapseDoneBtn) {
    collapseDoneBtn.classList.toggle('hidden', state.graphScope !== 'tasks');
    collapseDoneBtn.classList.toggle('active', state.collapseDoneUnits);
  }
  const unitFilterSel = byId('unit-filter') as HTMLSelectElement | null;
  if (unitFilterSel) {
    unitFilterSel.classList.toggle('hidden', state.graphScope === 'unit-tasks');
    const units = state.current.snapshot.units ?? [];
    const sig = units.map((u) => u.unitId).join(',');
    if (unitFilterSel.dataset.sig !== sig) {
      unitFilterSel.dataset.sig = sig;
      unitFilterSel.innerHTML =
        `<option value="">All units (${units.length})</option>`
        + units
          .map(
            (u) =>
              `<option value="${esc(u.unitId)}">${esc(u.name)} (${esc(u.unitId)})</option>`,
          )
          .join('');
      unitFilterSel.value = state.unitFilter;
    }
  }
  const crumbBar = byId('unit-breadcrumb-bar');
  if (crumbBar) {
    if (state.graphScope === 'unit-tasks' && state.scopedUnitId) {
      crumbBar.classList.remove('hidden');
      const u = (state.current.snapshot.units ?? []).find(
        (x) => x.unitId === state.scopedUnitId,
      );
      const uPct =
        u && u.totalTasks > 0 ? Math.round((u.completedTasks / u.totalTasks) * 100) : 0;
      const totalUnits = (state.current.snapshot.units ?? []).length;
      crumbBar.innerHTML =
        '<div class="crumb-trail">'
        + `<button type="button" class="crumb-link" id="crumb-all-units">All Units (${totalUnits})</button>`
        + '<span class="crumb-sep">›</span>'
        + `<span class="crumb-current" title="${esc(u ? u.name : state.scopedUnitId)}">${esc(u ? u.name : state.scopedUnitId)}</span>`
        + `<span class="card-meta">(${u ? `${u.completedTasks}/${u.totalTasks} · ${uPct}%` : `${layout.nodes.length} nodes`})</span>`
        + '</div>'
        + '<div class="toolbar-group">'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="crumb-inspect-unit">Inspect Unit</button>'
        + '<button type="button" class="ctrl-btn ctrl-btn-sm" id="crumb-full-tasks">All Tasks</button>'
        + '</div>';
    } else {
      crumbBar.classList.add('hidden');
    }
  }
  renderLegendBar(state, layout);
}

export function applyCollapsedGroupsToSvg(state: VisualizerState): void {
  const svg = byId('dag-svg');
  if (!svg || state.graphScope !== 'tasks') return;
  const doneUnits = new Set(
    (state.current.snapshot.units ?? [])
      .filter((u) => u.status === 'certified' || u.status === 'provisional')
      .map((u) => u.unitId),
  );
  const effectiveCollapsed = new Set(state.collapsedGroups);
  if (state.collapseDoneUnits) {
    doneUnits.forEach((id) => effectiveCollapsed.add(id));
  }

  svg.querySelectorAll<SVGElement>('.dag-group[data-group-unit]').forEach((gEl) => {
    const uid = gEl.dataset.groupUnit ?? '';
    const isCol = effectiveCollapsed.has(uid);
    gEl.classList.toggle('dag-group-collapsed', isCol);
    const bg = gEl.querySelector('.dag-group-bg');
    const div = gEl.querySelector<SVGElement>('.dag-group-divider');
    const chev = gEl.querySelector('.dag-group-chevron');
    if (bg) {
      bg.setAttribute(
        'height',
        isCol ? gEl.dataset.headerHeight ?? '42' : gEl.dataset.fullHeight ?? '120',
      );
    }
    if (div) div.style.display = isCol ? 'none' : '';
    if (chev) chev.textContent = isCol ? '▸' : '▾';
  });

  const nodeUnitMap = new Map<string, string>();
  svg.querySelectorAll<SVGElement>('.dag-node[data-node-id]').forEach((nEl) => {
    const uid = nEl.dataset.unitId ?? '';
    if (nEl.dataset.nodeId) nodeUnitMap.set(nEl.dataset.nodeId, uid);
    nEl.classList.toggle('dag-hidden-collapsed', effectiveCollapsed.has(uid));
  });
  svg.querySelectorAll<SVGElement>('.dag-edge[data-edge-from]').forEach((eEl) => {
    const uFrom = eEl.dataset.edgeFrom ? nodeUnitMap.get(eEl.dataset.edgeFrom) : undefined;
    const uTo = eEl.dataset.edgeTo ? nodeUnitMap.get(eEl.dataset.edgeTo) : undefined;
    const hide = Boolean(
      (uFrom && effectiveCollapsed.has(uFrom)) || (uTo && effectiveCollapsed.has(uTo)),
    );
    eEl.classList.toggle('dag-hidden-collapsed', hide);
  });
}

export function applyGraphFilteringAndHighlight(
  state: VisualizerState,
  layout: UnitGraphLayout | TaskGraphLayout,
): void {
  const svg = byId('dag-svg');
  if (!svg) return;
  const q = state.searchQuery.trim().toLowerCase();
  const selectedNodeId =
    state.selectedEntity
    && ((state.graphScope === 'units' && state.selectedEntity.kind === 'unit')
      || (state.graphScope !== 'units' && state.selectedEntity.kind === 'task'))
      ? state.selectedEntity.id
      : null;

  const nodeById = new Map<string, UnitGraphNode | TaskGraphNode>(
    layout.nodes.map((n) => [n.id, n]),
  );
  const upstream = new Set<string>();
  const downstream = new Set<string>();
  if (selectedNodeId && nodeById.has(selectedNodeId)) {
    const selNode = nodeById.get(selectedNodeId)!;
    const upQueue = [...(selNode.dependsOn ?? [])];
    while (upQueue.length > 0) {
      const cur = upQueue.pop();
      if (!cur || upstream.has(cur) || !nodeById.has(cur)) continue;
      upstream.add(cur);
      for (const d of nodeById.get(cur)!.dependsOn ?? []) upQueue.push(d);
    }
    const dnQueue = [...(selNode.dependents ?? [])];
    while (dnQueue.length > 0) {
      const cur = dnQueue.pop();
      if (!cur || downstream.has(cur) || !nodeById.has(cur)) continue;
      downstream.add(cur);
      for (const d of nodeById.get(cur)!.dependents ?? []) dnQueue.push(d);
    }
  }

  const hasFilter = Boolean(state.legendFilter || state.unitFilter || q);
  const matchingIds = computeFilteredNodeIds(layout, {
    legendFilter: state.legendFilter,
    unitFilter: state.unitFilter,
    searchQuery: state.searchQuery,
  });

  svg.querySelectorAll<SVGElement>('.dag-node[data-node-id]').forEach((el) => {
    const id = el.dataset.nodeId ?? '';
    const isSel = id === selectedNodeId;
    const isUp = upstream.has(id);
    const isDn = downstream.has(id);
    el.classList.toggle('is-selected', isSel);
    el.classList.toggle('is-upstream', isUp);
    el.classList.toggle('is-downstream', isDn);
    const dimBySel = Boolean(selectedNodeId && !isSel && !isUp && !isDn);
    const dimByFilter = Boolean(hasFilter && !matchingIds.has(id));
    el.classList.toggle('is-dimmed', dimBySel || dimByFilter);
  });

  svg.querySelectorAll<SVGElement>('.dag-edge[data-edge-from]').forEach((el) => {
    const from = el.dataset.edgeFrom ?? '';
    const to = el.dataset.edgeTo ?? '';
    const isUp = Boolean(
      selectedNodeId && (to === selectedNodeId || upstream.has(to)) && upstream.has(from),
    );
    const isDn = Boolean(
      selectedNodeId && (from === selectedNodeId || downstream.has(from)) && downstream.has(to),
    );
    el.classList.toggle('is-upstream', isUp);
    el.classList.toggle('is-downstream', isDn);
    const dimBySel = Boolean(selectedNodeId && !isUp && !isDn);
    const dimByFilter = Boolean(
      hasFilter && (!matchingIds.has(from) || !matchingIds.has(to)),
    );
    el.classList.toggle('is-dimmed', dimBySel || dimByFilter);
  });
}

export function updateMinimapViewport(state: VisualizerState): void {
  const vpRect = byId('minimap-vp');
  const vp = byId('canvas-viewport');
  const layout = getActiveGraphLayout(state);
  if (!vpRect || !vp || !layout || !layout.width) return;
  const gx = -state.panX / state.scale;
  const gy = -state.panY / state.scale;
  const gw = vp.clientWidth / state.scale;
  const gh = vp.clientHeight / state.scale;
  vpRect.setAttribute('x', String(Math.max(0, gx)));
  vpRect.setAttribute('y', String(Math.max(0, gy)));
  vpRect.setAttribute('width', String(Math.min(layout.width, Math.max(40, gw))));
  vpRect.setAttribute('height', String(Math.min(layout.height, Math.max(40, gh))));
}

export function applyTransform(state: VisualizerState): void {
  const stageEl = byId('canvas-stage');
  if (stageEl) {
    stageEl.style.transform = `translate(${state.panX}px,${state.panY}px) scale(${state.scale})`;
  }
  const zoomLbl = byId('zoom-label');
  if (zoomLbl) zoomLbl.textContent = `${Math.round(state.scale * 100)}%`;
  updateMinimapViewport(state);
}

export function fitGraphToViewport(
  state: VisualizerState,
  layout?: UnitGraphLayout | TaskGraphLayout,
): void {
  const vp = byId('canvas-viewport');
  const l = layout ?? getActiveGraphLayout(state);
  if (!vp || !l || !l.width || !l.height) return;
  const vw = vp.clientWidth || 960;
  const vh = vp.clientHeight || 600;
  const pad = 28;
  const sx = (vw - pad * 2) / l.width;
  const sy = (vh - pad * 2) / l.height;
  state.scale = Math.max(0.03, Math.min(1.15, Math.min(sx, sy)));
  state.panX = (vw - l.width * state.scale) / 2;
  state.panY = (vh - l.height * state.scale) / 2;
  applyTransform(state);
}

export function focusActiveNodes(state: VisualizerState): void {
  const layout = getActiveGraphLayout(state);
  const vp = byId('canvas-viewport');
  if (!layout || !vp || !layout.nodes.length) return;
  const activeNodes = layout.nodes.filter(
    (n) => n.state === 'running' || n.state === 'in-progress' || n.state === 'failed',
  );
  const taskLayout = state.graphScope === 'tasks' ? (layout as TaskGraphLayout) : null;
  const activeGroups =
    taskLayout && Array.isArray(taskLayout.groups)
      ? taskLayout.groups.filter((g) => g.state === 'in-progress' || g.state === 'failed')
      : [];
  let targets: readonly { readonly x: number; readonly y: number; readonly width: number; readonly height: number }[] =
    [];
  if (state.graphScope === 'tasks' && activeGroups.length > 0) {
    const groupUnits = new Set(activeGroups.map((g) => g.unitId));
    targets = [
      ...activeGroups,
      ...activeNodes.filter((n) => !groupUnits.has(n.unitId)),
    ];
  } else if (activeNodes.length > 0) {
    targets = activeNodes;
  }
  if (targets.length === 0) {
    fitGraphToViewport(state, layout);
    return;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of targets) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  const bw = Math.max(260, maxX - minX + 80);
  const bh = Math.max(140, maxY - minY + 80);
  const vw = vp.clientWidth || 960;
  const vh = vp.clientHeight || 600;
  state.scale = Math.max(0.12, Math.min(1.1, Math.min(vw / bw, vh / bh)));
  state.panX = vw / 2 - ((minX + maxX) / 2) * state.scale;
  state.panY = vh / 2 - ((minY + maxY) / 2) * state.scale;
  applyTransform(state);
}

export function initialGraphFit(
  state: VisualizerState,
  layout?: UnitGraphLayout | TaskGraphLayout,
): void {
  const l = layout ?? getActiveGraphLayout(state);
  const vp = byId('canvas-viewport');
  if (!vp || !l || !l.width || !l.height) return;
  if (state.graphScope === 'tasks') {
    const vw = vp.clientWidth || 960;
    const vh = vp.clientHeight || 600;
    const pad = 28;
    const fullFitScale = Math.min((vw - pad * 2) / l.width, (vh - pad * 2) / l.height);
    const hasActiveNodes = (l.nodes ?? []).some(
      (n) => n.state === 'running' || n.state === 'in-progress' || n.state === 'failed',
    );
    const groups = (l as TaskGraphLayout).groups;
    const hasActiveGroups =
      Array.isArray(groups)
      && groups.some((g) => g.state === 'in-progress' || g.state === 'failed');
    if (fullFitScale < 0.25 && (hasActiveNodes || hasActiveGroups)) {
      focusActiveNodes(state);
      return;
    }
  }
  fitGraphToViewport(state, l);
}

export function renderMinimap(
  state: VisualizerState,
  layout: UnitGraphLayout | TaskGraphLayout | null,
): void {
  const box = byId('minimap-box');
  if (!box) return;
  if (!layout || !layout.nodes || layout.nodes.length <= 25) {
    box.classList.add('hidden');
    box.classList.remove('minimap-collapsed');
    return;
  }
  box.classList.remove('hidden');
  if (state.minimapDismissed) {
    box.classList.add('minimap-collapsed');
    box.innerHTML =
      '<button type="button" class="minimap-restore-btn" id="minimap-toggle" title="Show minimap">Map</button>';
    return;
  }
  box.classList.remove('minimap-collapsed');
  const isUnits = state.graphScope === 'units';
  const styles = isUnits ? state.config.unitStyles : state.config.taskStyles;
  const rects = layout.nodes
    .map((n) => {
      const sty = styles[n.state] ?? styles.pending;
      const accent = sty?.accent ?? '#64748b';
      return `<rect x="${n.x}" y="${n.y}" width="${n.width}" height="${n.height}" rx="6" fill="${accent}" fill-opacity="0.75" />`;
    })
    .join('');
  box.innerHTML =
    '<button type="button" class="minimap-toggle-btn" id="minimap-toggle" title="Hide minimap" aria-label="Hide minimap">×</button>'
    + `<svg class="minimap-svg" id="minimap-svg" viewBox="0 0 ${layout.width} ${layout.height}" preserveAspectRatio="xMidYMid meet">`
    + rects
    + '<rect class="minimap-viewport" id="minimap-vp" x="0" y="0" width="100" height="100" />'
    + '</svg>';
  updateMinimapViewport(state);
}

export function panFromMinimapEvent(state: VisualizerState, ev: MouseEvent): void {
  const mm = byId('minimap-svg');
  const vp = byId('canvas-viewport');
  const layout = getActiveGraphLayout(state);
  if (!mm || !vp || !layout || !layout.width || !layout.height) return;
  const rect = mm.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const s = Math.min(rect.width / layout.width, rect.height / layout.height);
  if (!Number.isFinite(s) || s <= 0) return;
  const ox = (rect.width - layout.width * s) / 2;
  const oy = (rect.height - layout.height * s) / 2;
  const gx = Math.max(0, Math.min(layout.width, (ev.clientX - rect.left - ox) / s));
  const gy = Math.max(0, Math.min(layout.height, (ev.clientY - rect.top - oy) / s));
  state.panX = vp.clientWidth / 2 - gx * state.scale;
  state.panY = vp.clientHeight / 2 - gy * state.scale;
  applyTransform(state);
}

export function renderStage3Graph(state: VisualizerState, forceFit: boolean): void {
  const layout = getActiveGraphLayout(state);
  renderGraphControls(state, layout);

  const stageEl = byId('canvas-stage');
  if (!stageEl) return;
  const runStatus = resolveClientRunStatus(state.current.snapshot);
  const animate = runStatus === 'running';

  if (!layout || !layout.nodes || layout.nodes.length === 0) {
    stageEl.innerHTML =
      '<div class="empty-graph"><h3>Waiting for Migration Plan</h3><p>'
      + esc(state.current.snapshot.stageLabel || 'Waiting for migration run to start')
      + ' — the left-to-right orthogonal graph will appear automatically once Stage 1 proposes units or Stage 2 freezes the executable plan.</p></div>';
    state.lastRenderedTopologyHash = '';
    state.lastRenderedScope = '';
    renderMinimap(state, null);
    return;
  }

  const sameTopology =
    state.lastRenderedTopologyHash === state.current.topologyHash
    && state.lastRenderedScope === state.graphScope
    && state.lastRenderedScopedUnitId === state.scopedUnitId;

  if (!sameTopology || !patchGraphSvgInPlace(layout, state.graphScope, animate, state.config)) {
    stageEl.innerHTML = buildClientGraphSvg(layout, state.graphScope, animate, state.config);
    state.lastRenderedTopologyHash = state.current.topologyHash;
    state.lastRenderedScope = state.graphScope;
    state.lastRenderedScopedUnitId = state.scopedUnitId;
  }

  applyCollapsedGroupsToSvg(state);
  applyGraphFilteringAndHighlight(state, layout);
  if (forceFit || !state.hasFittedOnce) {
    initialGraphFit(state, layout);
    state.hasFittedOnce = true;
  } else {
    applyTransform(state);
  }
  renderMinimap(state, layout);
}

export async function openUnitScopedGraph(
  state: VisualizerState,
  unitId: string,
  onRefresh: (forceFit: boolean) => void,
): Promise<void> {
  state.primaryView = 'graph';
  state.focusedStage = 3;
  state.graphScope = 'unit-tasks';
  state.scopedUnitId = unitId;
  state.scopedUnitLayout = null;
  state.hasFittedOnce = false;
  const targetUnit = unitId;
  const seq = ++state.unitLayoutReqSeq;
  onRefresh(true);
  if (isOnline(state.config)) {
    try {
      const res = await fetch(`/api/layout/unit/${encodeURIComponent(targetUnit)}`);
      if (
        seq !== state.unitLayoutReqSeq
        || state.graphScope !== 'unit-tasks'
        || state.scopedUnitId !== targetUnit
      ) {
        return;
      }
      if (res.ok) {
        const nextLayout = (await res.json()) as TaskGraphLayout;
        if (
          seq !== state.unitLayoutReqSeq
          || state.graphScope !== 'unit-tasks'
          || state.scopedUnitId !== targetUnit
        ) {
          return;
        }
        state.scopedUnitLayout = nextLayout;
        onRefresh(true);
      }
    } catch {
      // Offline fallback handled automatically
    }
  }
}
