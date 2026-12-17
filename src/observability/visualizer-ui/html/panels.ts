/**
 * Server-side HTML renderers for the visualizer workspace panes,
 * state legend bar, docked inspector, and Active Now drawer.
 *
 * @module observability/visualizer-ui/html/panels
 */

import type { StateVisualStyle } from '../../graph-layout.js';
import type { ProgressSnapshot } from '../../progress.js';
import { escapeHtml } from '../format.js';

export function renderLegendHtml(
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
    lifecycleCount > 0
      ? `<span class="legend-milestone-note">(+${lifecycleCount} milestones)</span>`
      : '';
  return `<span class="legend-title">State Legend</span>${chips}${milestoneNote}`;
}

export interface WorkspacePanelsInput {
  readonly snapshot: ProgressSnapshot;
  readonly initialScope: 'units' | 'tasks';
  readonly unitNodeCount: number;
  readonly initialSvg: string;
  readonly initialLegend: string;
  readonly showStage4Initial: boolean;
  readonly stage4ContentHtml: string;
}

export function renderMainBodyHtml(input: WorkspacePanelsInput): string {
  const {
    snapshot,
    initialScope,
    unitNodeCount,
    initialSvg,
    initialLegend,
    showStage4Initial,
    stage4ContentHtml,
  } = input;

  const unitOptions = snapshot.units
    .map(
      (u) =>
        `<option value="${escapeHtml(u.unitId)}">${escapeHtml(u.name)} (${escapeHtml(u.unitId)})</option>`,
    )
    .join('');

  return `    <div class="main-body">
      <main class="workspace-col">
        <section class="workspace-pane" id="view-graph">
          <div class="workspace-scroll hidden" id="stage-early-workspace"></div>

          <div class="workspace-pane${showStage4Initial ? ' hidden' : ''}" id="stage3-workspace">
            <div class="graph-toolbar">
              <div class="toolbar-group">
                <div class="scope-bar" role="tablist" aria-label="Graph scope">
                  <button type="button" class="scope-btn${initialScope === 'units' ? ' active' : ''}" data-scope="units">Units (${unitNodeCount})</button>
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
    </aside>`;
}
