/**
 * Graph toolbar, legend bar, ELK SVG canvas, and corner minimap.
 *
 * @module observability/visualizer-ui/styles/graph
 */

export const GRAPH_STYLES = `
    /* Graph Toolbar & Legend */
    .graph-toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 5px 10px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .graph-toolbar .ctrl-btn { padding: 3px 8px; font-size: 11px; }
    .graph-toolbar .ctrl-input, .graph-toolbar .ctrl-select { padding: 3px 7px; font-size: 11px; }
    #graph-search { width: 145px; }
    #unit-filter { max-width: 165px; }
    .toolbar-group {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }
    .scope-bar {
      display: inline-flex;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }
    .scope-btn {
      background: transparent;
      border: none;
      color: var(--muted);
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 5px;
      cursor: pointer;
    }
    .scope-btn:hover { color: var(--text-strong); }
    .scope-btn.active { background: var(--surface-3); color: var(--text-strong); }

    .unit-breadcrumb-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: nowrap;
      gap: 8px;
      padding: 4px 10px;
      background: #0d1a30;
      border-bottom: 1px solid #1e3a5f;
      font-size: 11.5px;
      flex-shrink: 0;
    }
    .crumb-trail {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .unit-breadcrumb-bar .crumb-trail {
      flex-wrap: nowrap;
      overflow: hidden;
    }
    .unit-breadcrumb-bar .crumb-current {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }
    .unit-breadcrumb-bar .crumb-link,
    .unit-breadcrumb-bar .card-meta {
      white-space: nowrap;
      flex-shrink: 0;
    }
    .unit-breadcrumb-bar .toolbar-group {
      flex-wrap: nowrap;
      flex-shrink: 0;
    }
    .crumb-link {
      background: none;
      border: none;
      padding: 1px 4px;
      border-radius: 4px;
      color: var(--accent);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      font-family: inherit;
    }
    .crumb-link:hover { background: rgba(56, 189, 248, 0.14); text-decoration: underline; }
    .crumb-sep { color: var(--muted-2); user-select: none; }
    .crumb-current { font-weight: 700; color: var(--text-strong); }

    .legend-bar {
      display: flex;
      align-items: center;
      gap: 5px;
      padding: 4px 10px;
      background: #0b1220;
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
      flex-shrink: 0;
    }
    .legend-title {
      font-size: 9.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-right: 2px;
    }
    .legend-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px 2px 4px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 11px;
      cursor: pointer;
      font-family: inherit;
      transition: border-color 0.12s, background 0.12s;
    }
    .legend-chip:hover { border-color: var(--border-strong); background: var(--surface-2); }
    .legend-chip.active { border-color: var(--accent); background: #0f2942; }
    .legend-swatch {
      width: 14px;
      height: 14px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 9px;
      font-weight: 700;
      color: #0b1120;
      border: 1px solid transparent;
    }
    .legend-count {
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--muted);
      font-weight: 600;
    }
    .legend-milestone-note {
      font-size: 10.5px;
      color: var(--muted-2);
      font-family: var(--mono);
      margin-left: 4px;
    }

    /* ELK SVG Canvas */
    .canvas-viewport {
      position: relative;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      overscroll-behavior: contain;
      background:
        radial-gradient(circle at 1px 1px, rgba(148, 163, 184, 0.09) 1px, transparent 0) 0 0 / 24px 24px,
        var(--bg);
      cursor: grab;
      user-select: none;
    }
    .canvas-viewport.dragging { cursor: grabbing; }
    .canvas-stage {
      position: absolute;
      top: 0;
      left: 0;
      transform-origin: 0 0;
      will-change: transform;
    }
    .dag-svg { display: block; overflow: visible; }
    .dag-node { cursor: pointer; transition: opacity 0.15s; }
    .dag-node:hover .dag-node-bg { filter: brightness(1.16); }
    .dag-node.is-selected .dag-node-bg {
      stroke: #38bdf8 !important;
      stroke-width: 2.8 !important;
      filter: drop-shadow(0 0 8px rgba(56, 189, 248, 0.55));
    }
    .dag-node.is-upstream .dag-node-bg {
      stroke: var(--upstream) !important;
      stroke-width: 2.3 !important;
      filter: drop-shadow(0 0 6px rgba(34, 211, 238, 0.45));
    }
    .dag-node.is-downstream .dag-node-bg {
      stroke: var(--downstream) !important;
      stroke-width: 2.3 !important;
      filter: drop-shadow(0 0 6px rgba(245, 158, 11, 0.45));
    }
    .dag-node.is-dimmed, .dag-group.is-dimmed { opacity: 0.22; }
    .dag-node.dag-hidden-collapsed, .dag-edge.dag-hidden-collapsed { display: none; }
    .dag-edge { transition: opacity 0.15s, stroke-width 0.15s; pointer-events: none; }
    .dag-edge.is-dimmed { opacity: 0.12; }
    .dag-edge.is-upstream {
      stroke: var(--upstream) !important;
      stroke-width: 2.6 !important;
      opacity: 1 !important;
    }
    .dag-edge.is-downstream {
      stroke: var(--downstream) !important;
      stroke-width: 2.6 !important;
      opacity: 1 !important;
    }
    .dag-edge-active {
      animation: edge-flow 1.2s linear infinite;
    }
    @keyframes edge-flow {
      from { stroke-dashoffset: 20; }
      to { stroke-dashoffset: 0; }
    }
    .dag-node-running .dag-node-bg {
      animation: node-pulse 2.2s ease-in-out infinite;
    }
    @keyframes node-pulse {
      0%, 100% { filter: drop-shadow(0 0 0 rgba(59, 130, 246, 0)); }
      50% { filter: drop-shadow(0 0 10px rgba(96, 165, 250, 0.55)); }
    }
    .dag-group-toggle { cursor: pointer; }
    .dag-group-toggle:hover rect { fill-opacity: 0.95; }

    .empty-graph {
      max-width: 520px;
      margin: 64px auto;
      padding: 24px 28px;
      border-radius: 12px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      text-align: center;
    }
    .empty-graph h3 { margin: 0 0 8px; font-size: 16px; color: var(--text-strong); }
    .empty-graph p { margin: 0; color: var(--muted); line-height: 1.5; }

    /* Corner Minimap */
    .minimap-box {
      position: absolute;
      right: 12px;
      bottom: 12px;
      width: 156px;
      height: 96px;
      background: rgba(16, 24, 43, 0.78);
      backdrop-filter: blur(4px);
      border: 1px solid var(--border-strong);
      border-radius: 7px;
      box-shadow: 0 6px 18px rgba(0, 0, 0, 0.42);
      overflow: hidden;
      z-index: 15;
      cursor: crosshair;
    }
    .minimap-box.minimap-collapsed {
      width: auto;
      height: auto;
      background: transparent;
      backdrop-filter: none;
      border: none;
      box-shadow: none;
      overflow: visible;
      cursor: default;
    }
    .minimap-toggle-btn {
      position: absolute;
      top: 3px;
      right: 3px;
      z-index: 16;
      padding: 0 5px;
      height: 17px;
      line-height: 15px;
      font-size: 10px;
      font-weight: 700;
      border-radius: 4px;
      background: rgba(9, 14, 26, 0.85);
      border: 1px solid var(--border-strong);
      color: var(--muted);
      cursor: pointer;
      font-family: inherit;
    }
    .minimap-toggle-btn:hover { color: var(--text-strong); border-color: var(--accent); }
    .minimap-restore-btn {
      padding: 3px 8px;
      font-size: 10.5px;
      font-weight: 650;
      border-radius: 6px;
      background: rgba(16, 24, 43, 0.85);
      border: 1px solid var(--border-strong);
      color: var(--text);
      cursor: pointer;
      font-family: inherit;
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
    }
    .minimap-restore-btn:hover { border-color: var(--accent); background: var(--surface-3); }
    .minimap-svg { width: 100%; height: 100%; display: block; }
    .minimap-viewport {
      fill: rgba(56, 189, 248, 0.16);
      stroke: #38bdf8;
      stroke-width: 2;
      vector-effect: non-scaling-stroke;
    }

`;
