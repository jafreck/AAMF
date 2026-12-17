export function renderMainBodyHtml(): string {
  return `    <div class="main-body">
      <main class="workspace-col">
        <section class="workspace-pane" id="view-graph">
          <div class="workspace-scroll hidden" id="stage-early-workspace"></div>

          <div class="workspace-pane" id="stage3-workspace">
            <div class="graph-toolbar">
              <div class="toolbar-group">
                <div class="scope-bar" role="tablist" aria-label="Graph scope">
                  <button type="button" class="scope-btn" data-scope="units">Units</button>
                  <button type="button" class="scope-btn" data-scope="tasks">All Tasks</button>
                </div>
                <select class="ctrl-select" id="unit-filter" aria-label="Filter by compilation unit">
                  <option value="">All units</option>
                </select>
                <input type="search" class="ctrl-input" id="graph-search" placeholder="Search nodes… (/)" />
                <button type="button" class="ctrl-btn hidden" id="toggle-collapse-done">Collapse Done</button>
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
            </div>

            <div class="canvas-viewport" id="canvas-viewport">
              <div class="canvas-stage" id="canvas-stage"></div>
              <div class="minimap-box hidden" id="minimap-box" aria-label="Graph minimap"></div>
            </div>
          </div>

          <section class="stage4-panel" id="stage4-panel" aria-label="Stage 4 &amp; Stage 5 convergence and finalization">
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

    <aside class="active-now-drawer" id="active-now-drawer" aria-label="Invocations awaiting terminal records">
      <div class="active-now-head">
        <span>Invocations awaiting terminal records</span>
        <button type="button" class="ctrl-btn ctrl-btn-sm" id="active-now-close">✕</button>
      </div>
      <div class="active-now-list" id="active-now-list"></div>
    </aside>`;
}
