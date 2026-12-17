/**
 * Refined dark-slate operator design system CSS for the AAMF Migration Visualizer.
 *
 * @module observability/visualizer-ui/styles
 */

/**
 * Return the self-contained stylesheet embedded in the visualizer HTML document.
 */
export function renderVisualizerStyles(): string {
  return `
    :root {
      color-scheme: dark;
      --bg: #090e1a;
      --surface: #10182b;
      --surface-2: #162138;
      --surface-3: #1c2944;
      --border: #1e293b;
      --border-strong: #334155;
      --text: #f1f5f9;
      --text-strong: #f8fafc;
      --muted: #94a3b8;
      --muted-2: #64748b;
      --accent: #38bdf8;
      --accent-dim: #0c4a6e;
      --ok: #34d399;
      --ok-bg: #064e3b;
      --warn: #fbbf24;
      --warn-bg: #78350f;
      --fail: #f87171;
      --fail-bg: #7f1d1d;
      --upstream: #22d3ee;
      --downstream: #f59e0b;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 13px;
      line-height: 1.4;
      -webkit-font-smoothing: antialiased;
    }
    .num { font-variant-numeric: tabular-nums; }
    .mono { font-family: var(--mono); }
    .muted { color: var(--muted); }
    .hidden { display: none !important; }

    .app-shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
      width: 100vw;
      overflow: hidden;
    }

    /* Row 1: Slim Operator Header (~48px, wraps cleanly on narrow viewports) */
    .top-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      column-gap: 10px;
      row-gap: 6px;
      min-height: 48px;
      padding: 6px 14px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      z-index: 30;
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      flex-shrink: 0;
    }
    .project-title {
      margin: 0;
      font-size: 14.5px;
      font-weight: 700;
      color: var(--text-strong);
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      max-width: 220px;
    }
    .header-kpis {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-width: 0;
    }
    @media (max-width: 1480px) {
      .header-kpis {
        order: 3;
        flex-basis: 100%;
        padding-top: 2px;
      }
    }
    .kpi-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px;
      border-radius: 7px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-size: 11.5px;
      color: var(--text);
      white-space: nowrap;
      font-variant-numeric: tabular-nums;
    }
    .kpi-pill-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      font-weight: 600;
    }
    .kpi-pill-val { font-weight: 650; color: var(--text-strong); }
    .kpi-pill-sub { color: var(--muted); font-size: 11px; }
    .kpi-pill-btn {
      cursor: pointer;
      transition: border-color 0.15s, background 0.15s;
    }
    .kpi-pill-btn:hover { border-color: var(--accent); background: var(--surface-3); }
    .kpi-pill-btn.active { border-color: var(--accent); background: #0f2942; }

    .header-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-shrink: 0;
    }
    .view-switcher {
      display: inline-flex;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }
    .view-tab {
      background: transparent;
      border: none;
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 600;
      padding: 4px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: background 0.15s, color 0.15s;
    }
    .view-tab:hover { color: var(--text-strong); }
    .view-tab.active {
      background: var(--surface-3);
      color: var(--text-strong);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35);
    }

    /* Pills & Live Dots */
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 650;
      letter-spacing: 0.02em;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      color: var(--text);
      white-space: nowrap;
    }
    .pill-btn {
      cursor: pointer;
      font-family: inherit;
      transition: border-color 0.15s, background 0.15s;
    }
    .pill-btn:hover { border-color: var(--accent); background: var(--surface-3); }
    .pill-mono { font-family: var(--mono); font-weight: 500; font-size: 11px; }
    .pill-live { background: #064e3b; border-color: #10b981; color: #d1fae5; }
    .pill-watching { background: #1e293b; border-color: #475569; color: #cbd5e1; }
    .pill-reconnecting { background: #78350f; border-color: #f59e0b; color: #fef3c7; }
    .pill-static { background: #1e293b; border-color: #475569; color: #cbd5e1; }
    .pill-run-running { background: #0c2d48; border-color: #38bdf8; color: #e0f2fe; }
    .pill-run-completed { background: #064e3b; border-color: #34d399; color: #d1fae5; }
    .pill-run-failed { background: #7f1d1d; border-color: #f87171; color: #fee2e2; }
    .pill-run-stopped { background: #78350f; border-color: #fbbf24; color: #fef3c7; }
    .pill-run-preview { background: #1e1b4b; border-color: #818cf8; color: #e0e7ff; }
    .pill-run-waiting { background: #1e293b; border-color: #475569; color: #cbd5e1; }

    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #34d399;
      display: inline-block;
      animation: pulse-dot 1.8s ease-in-out infinite;
    }
    .pill-run-running .live-dot, .kpi-pill-active .live-dot { background: #38bdf8; }
    @keyframes pulse-dot {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.4; transform: scale(0.82); }
    }

    /* Contextual 1-Line Run Status Banner */
    .run-status-banner {
      display: none;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 6px 14px;
      font-size: 12px;
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }
    .run-status-banner.visible { display: flex; }
    .run-banner-completed { background: #062f23; border-bottom-color: #065f46; color: #d1fae5; }
    .run-banner-failed { background: #3b1116; border-bottom-color: #991b1b; color: #fee2e2; }
    .run-banner-stopped { background: #33220a; border-bottom-color: #92400e; color: #fef3c7; }
    .run-banner-main {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      flex: 1;
    }
    .run-banner-headline { font-weight: 700; white-space: nowrap; }
    .run-banner-reason {
      color: inherit;
      opacity: 0.9;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .run-banner-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }
    .run-banner-time {
      font-family: var(--mono);
      font-size: 11px;
      opacity: 0.8;
      white-space: nowrap;
    }
    .ledger-degradation-banner {
      display: flex;
      gap: 10px;
      padding: 6px 14px;
      font-size: 12px;
      background: #33220a;
      border-bottom: 1px solid #92400e;
      color: #fef3c7;
      overflow-wrap: anywhere;
    }

    /* Row 2: Interactive 5-Stage Pipeline Rail (~50px) */
    .stages-strip {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 5px 12px;
      background: #0c1322;
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
      scrollbar-width: none;
      flex-shrink: 0;
    }
    .stages-strip::-webkit-scrollbar { display: none; }
    .stage-step {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 5px 8px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      cursor: pointer;
      font-family: inherit;
      text-align: left;
      transition: border-color 0.15s, background 0.15s, box-shadow 0.15s;
      flex: 1 1 138px;
      min-width: 138px;
    }
    .stage-step[data-stage="4"] {
      flex: 1.3 1 178px;
      min-width: 172px;
    }
    .stage-step:hover { border-color: var(--border-strong); background: var(--surface-2); }
    .stage-step[data-focused="true"] {
      border-color: var(--accent) !important;
      box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.35);
      background: #13223b;
    }
    .stage-dot {
      width: 20px;
      height: 20px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 10.5px;
      font-weight: 700;
      flex-shrink: 0;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--muted);
    }
    .stage-done .stage-dot { background: #064e3b; border-color: #10b981; color: #d1fae5; }
    .stage-done { border-color: rgba(16, 185, 129, 0.35); color: var(--text); }
    .stage-active .stage-dot { background: #1d4ed8; border-color: #60a5fa; color: #dbeafe; }
    .stage-active { border-color: rgba(96, 165, 250, 0.55); color: var(--text-strong); background: #0f203b; }
    .stage-failed .stage-dot { background: #991b1b; border-color: #f87171; color: #fee2e2; }
    .stage-failed { border-color: rgba(248, 113, 113, 0.55); color: #fee2e2; background: #261015; }
    .stage-stopped .stage-dot { background: #92400e; border-color: #fbbf24; color: #fef3c7; }
    .stage-stopped { border-color: rgba(251, 191, 36, 0.5); color: #fef3c7; background: #251a0a; }
    .stage-meta {
      display: flex;
      flex-direction: column;
      min-width: 0;
      flex: 1;
    }
    .stage-meta-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 4px;
    }
    .stage-meta strong {
      font-size: 11.5px;
      font-weight: 650;
      color: inherit;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .stage-meta-sub {
      font-size: 10.5px;
      font-family: var(--mono);
      letter-spacing: -0.02em;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      font-variant-numeric: tabular-nums;
    }
    .stage-arrow {
      color: var(--muted-2);
      font-size: 10px;
      padding: 0 2px;
      flex-shrink: 0;
      user-select: none;
    }

    /* Main Workspace Split (Content + Resizable Inspector) */
    .main-body {
      display: flex;
      flex: 1;
      min-height: 0;
      overflow: hidden;
      position: relative;
    }
    .workspace-col {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
    }
    .workspace-pane {
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }
    .workspace-scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 16px 18px 28px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    /* Buttons & Inputs */
    .ctrl-btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-size: 11.5px;
      font-weight: 600;
      padding: 4px 9px;
      border-radius: 6px;
      cursor: pointer;
      font-family: inherit;
      white-space: nowrap;
      transition: background 0.12s, border-color 0.12s;
    }
    .ctrl-btn:hover { background: var(--surface-3); border-color: var(--accent); }
    .ctrl-btn.active { background: #0f2942; border-color: var(--accent); color: #e0f2fe; }
    .ctrl-btn-primary {
      background: #0c4a6e;
      border-color: #38bdf8;
      color: #e0f2fe;
    }
    .ctrl-btn-primary:hover { background: #0369a1; }
    .ctrl-btn-danger {
      background: #7f1d1d;
      border-color: #f87171;
      color: #fee2e2;
    }
    .ctrl-btn-danger:hover { background: #991b1b; }
    .ctrl-btn-sm { padding: 2px 7px; font-size: 11px; }
    .ctrl-input, .ctrl-select {
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-size: 11.5px;
      padding: 4px 8px;
      border-radius: 6px;
      font-family: inherit;
      outline: none;
    }
    .ctrl-input:focus, .ctrl-select:focus { border-color: var(--accent); }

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

    /* Stage 0-2 & Stage 4 Dedicated Workspaces */
    .stage4-panel {
      display: none;
      flex-direction: column;
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 16px 18px 28px;
      gap: 14px;
      background: var(--bg);
    }
    .stage4-panel.visible { display: flex; }
    .stage4-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 12px 14px;
      border-radius: 10px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
    }
    .stage4-head-left, .stage4-head-right {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .stage4-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--text-strong);
    }
    .stage4-meta-text {
      font-size: 12px;
      color: var(--muted);
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }
    .stage4-status-active { background: #0c2d48; border-color: #38bdf8; color: #e0f2fe; }
    .stage4-status-resolving { background: #3b1d0a; border-color: #fb923c; color: #ffedd5; }
    .stage4-status-passed { background: #064e3b; border-color: #34d399; color: #d1fae5; }
    .stage4-status-failed { background: #7f1d1d; border-color: #f87171; color: #fee2e2; }

    /* Stage 4 Sub-Stepper */
    .stage4-stepper {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      row-gap: 6px;
      column-gap: 5px;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .substep-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 4px 8px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      font-size: 11px;
      white-space: nowrap;
      color: var(--muted);
    }
    .substep-done { border-color: #065f46; background: #082b22; color: #d1fae5; }
    .substep-active { border-color: #38bdf8; background: #0c2944; color: #e0f2fe; }
    .substep-failed { border-color: #dc2626; background: #351015; color: #fee2e2; }
    .substep-dur { font-family: var(--mono); font-size: 10.5px; opacity: 0.85; }

    .stage4-body {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .stage4-section, .panel-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .stage4-section-head, .panel-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .stage4-section-head .card-meta,
    .panel-card-head .card-meta,
    .stage4-section-head .muted,
    .panel-card-head .muted,
    .stage4-section-head .toolbar-group,
    .panel-card-head .toolbar-group {
      text-transform: none;
      letter-spacing: normal;
      font-weight: 500;
    }
    .stage4-gates-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 8px;
    }
    .stage4-gate-card {
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 9px 11px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .stage4-gate-card.stage4-gate-pass { border-color: #065f46; }
    .stage4-gate-card.stage4-gate-fail { border-color: #dc2626; background: #1c1017; }
    .stage4-gate-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .stage4-gate-name {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 600;
      color: var(--text-strong);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage4-gate-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
    }
    .stage4-gate-findings { margin-top: 3px; }
    .stage4-gate-findings > summary {
      cursor: pointer;
      font-size: 11px;
      color: #fca5a5;
      font-weight: 600;
    }
    .stage4-findings-list {
      margin-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    /* Tables */
    .stage4-table-wrap, .data-table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
    }
    .stage4-rounds-table, .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12px;
    }
    .stage4-rounds-table th, .stage4-rounds-table td,
    .data-table th, .data-table td {
      padding: 6px 8px;
      text-align: left;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }
    td.nowrap, th.nowrap {
      white-space: nowrap;
    }
    .session-reason-cell {
      min-width: 110px;
      word-break: break-word;
    }
    .stage4-rounds-table tr:last-child td, .data-table tr:last-child td { border-bottom: none; }
    .stage4-rounds-table th, .data-table th {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      background: var(--surface-2);
      white-space: nowrap;
    }
    .data-table tbody tr.clickable-row { cursor: pointer; }
    .data-table tbody tr.clickable-row:hover { background: var(--surface-2); }
    .session-divider-row td {
      background: #132038;
      color: #93c5fd;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-align: center;
      padding: 5px 10px;
      border-top: 1px solid #1e3a5f;
      border-bottom: 1px solid #1e3a5f;
    }
    .stage4-col-round, .stage4-col-tree, .stage4-col-findings { white-space: nowrap; }
    .stage4-col-tree code { font-family: var(--mono); color: #cbd5e1; }
    .delta-good { color: #34d399; font-family: var(--mono); font-weight: 700; margin-left: 5px; font-size: 11px; }
    .delta-bad { color: #f87171; font-family: var(--mono); font-weight: 700; margin-left: 5px; font-size: 11px; }
    .delta-flat { color: var(--muted); font-family: var(--mono); margin-left: 5px; font-size: 11px; }
    .stage4-scope-tag {
      font-size: 10px;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--muted);
      font-family: var(--mono);
    }
    .stage4-mini-gates { display: flex; flex-wrap: wrap; gap: 4px; }
    .stage4-mini-gate {
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 600;
      padding: 2px 6px;
      border-radius: 5px;
      white-space: nowrap;
    }
    .stage4-mini-gate.pass { background: #064e3b; color: #d1fae5; }
    .stage4-mini-gate.fail { background: #7f1d1d; color: #fee2e2; }
    .stage4-resolver-cell { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; white-space: nowrap; }
    .stage4-note-text { font-size: 11.5px; color: #cbd5e1; line-height: 1.4; word-break: break-word; }

    /* Stage 4 Parallel Wave Fan-Out Banner & Worker Cards */
    .stage4-fanout-panel {
      background: linear-gradient(180deg, rgba(14, 34, 62, 0.72), var(--surface));
      border: 1px solid rgba(56, 189, 248, 0.42);
      border-radius: 10px;
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .stage4-fanout-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .stage4-fanout-title {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 12.5px;
      font-weight: 700;
      color: var(--text-strong);
      letter-spacing: 0.01em;
    }
    .stage4-fanout-pills {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
    }
    .stage4-fanout-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
    }
    .stage4-worker-card {
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      border-left: 3px solid var(--border-strong);
      border-radius: 8px;
      padding: 10px 11px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      min-width: 0;
    }
    .stage4-worker-card.worker-running { border-left-color: #38bdf8; background: #0e1e36; }
    .stage4-worker-card.worker-completed { border-left-color: #22d3ee; }
    .stage4-worker-card.worker-merged { border-left-color: #34d399; }
    .stage4-worker-card.worker-conflicted { border-left-color: #fbbf24; }
    .stage4-worker-card.worker-regressed,
    .stage4-worker-card.worker-failed { border-left-color: #f87171; }
    .stage4-worker-card.worker-no-edits { border-left-color: #64748b; }
    .stage5-work-package-panel {
      margin: 4px 0 8px;
      padding: 12px 14px;
      background: linear-gradient(180deg, rgba(14, 34, 62, 0.56), var(--surface));
      border: 1px solid rgba(56, 189, 248, 0.28);
      border-radius: 10px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .stage5-work-package-card { min-height: 92px; }
    .stage5-work-package-flow {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-wrap: wrap;
      gap: 8px;
      padding: 2px 0;
    }
    .stage5-flow-node {
      padding: 5px 10px;
      border: 1px solid var(--border-strong);
      border-radius: 6px;
      background: var(--surface-2);
      color: var(--text-strong);
      font-size: 11px;
      font-weight: 650;
    }
    .stage5-flow-arrow {
      color: #38bdf8;
      font-size: 16px;
      font-weight: 700;
    }
    .stage5-work-package-error {
      color: #fca5a5;
      font-size: 11px;
      line-height: 1.4;
      overflow-wrap: anywhere;
    }
    .stage4-worker-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .stage4-worker-label {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 650;
      color: var(--text-strong);
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage4-worker-idx {
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: var(--accent);
      flex-shrink: 0;
    }
    .stage4-family-chips {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 4px;
    }
    .stage4-family-chip {
      font-family: var(--mono);
      font-size: 10.5px;
      padding: 1px 6px;
      border-radius: 5px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: #cbd5e1;
      max-width: 150px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage4-item-count {
      font-family: var(--mono);
      font-size: 10.5px;
      color: var(--muted);
      white-space: nowrap;
    }
    .stage4-worker-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: auto;
      padding-top: 2px;
      font-size: 11px;
      color: var(--muted);
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }
    .stage4-model-pill {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 4px;
      background: rgba(9, 14, 26, 0.75);
      border: 1px solid var(--border);
      color: #94a3b8;
      font-size: 10.5px;
      max-width: 145px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .stage4-active-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      padding: 8px 12px;
      border-radius: 9px;
      background: #0f203b;
      border: 1px solid rgba(56, 189, 248, 0.45);
    }
    .stage4-active-bar-left, .stage4-active-bar-right {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }

    /* Stage 4 Convergence Wave Rows, Lanes & 3-Way Merge Footer */
    .wave-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      background: #0f2942;
      border: 1px solid rgba(56, 189, 248, 0.45);
      color: #e0f2fe;
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 650;
      white-space: nowrap;
    }
    .wave-dot-strip {
      display: inline-flex;
      align-items: center;
      gap: 3px;
    }
    .wave-dot {
      width: 17px;
      height: 17px;
      border-radius: 50%;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 10px;
      font-weight: 700;
      border: 1px solid transparent;
    }
    .wave-pill-running, .wave-dot-running { background: #0c2d48; border-color: #38bdf8; color: #e0f2fe; }
    .wave-pill-completed, .wave-dot-completed { background: #083344; border-color: #22d3ee; color: #cffafe; }
    .wave-pill-merged, .wave-dot-merged { background: #064e3b; border-color: #34d399; color: #d1fae5; }
    .wave-pill-conflicted, .wave-dot-conflicted { background: #78350f; border-color: #fbbf24; color: #fef3c7; }
    .wave-pill-regressed, .wave-dot-regressed { background: #7f1d1d; border-color: #f87171; color: #fee2e2; }
    .wave-pill-no-edits, .wave-dot-no-edits { background: #1e293b; border-color: #64748b; color: #cbd5e1; }
    .wave-pill-failed, .wave-dot-failed { background: #7f1d1d; border-color: #ef4444; color: #fee2e2; }
    .wave-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid transparent;
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 650;
      white-space: nowrap;
    }
    .stage4-wave-detail-row td {
      padding: 0 8px 9px;
      background: rgba(9, 14, 26, 0.55);
    }
    .stage4-wave-details {
      background: var(--surface);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 7px 10px;
    }
    .stage4-wave-details > summary {
      cursor: pointer;
      font-size: 11px;
      font-weight: 650;
      color: #cbd5e1;
      text-transform: none;
      letter-spacing: 0.01em;
    }
    .stage4-wave-lanes {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      border-left: 2px solid #1e3a5f;
      padding-left: 10px;
      margin-left: 4px;
    }
    .stage4-wave-lane {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 6px 10px;
      padding: 6px 9px;
      border-radius: 7px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .stage4-wave-lane-main {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      min-width: 0;
      flex: 1 1 260px;
    }
    .stage4-wave-lane-right {
      display: inline-flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 7px;
      flex-shrink: 0;
    }
    .stage4-wave-lane-note {
      flex-basis: 100%;
      font-size: 11px;
      color: var(--muted);
      line-height: 1.35;
      word-break: break-word;
    }
    .stage4-wave-lane-note.is-error { color: #fca5a5; }
    .stage4-wave-merge-bar {
      margin-top: 7px;
      padding: 6px 10px;
      border-radius: 7px;
      background: #0c172b;
      border: 1px solid #1e3a5f;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
      font-size: 11.5px;
      font-family: var(--mono);
      color: #cbd5e1;
    }
    .stage4-wave-merge-bar.merge-active {
      border-color: rgba(56, 189, 248, 0.55);
      background: #0f203b;
      color: #e0f2fe;
    }
    .trace-item.trace-item-child {
      margin-left: 14px;
      border-left: 2px solid #38bdf8;
    }
    .stage4-ob-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .stage4-ob-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      font-size: 11.5px;
      font-family: var(--mono);
      color: #e2e8f0;
      cursor: pointer;
    }
    .stage4-ob-chip:hover, .stage4-ob-chip.active { border-color: var(--accent); background: #0f2942; }
    .stage4-ob-count {
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--bg);
      color: var(--warn);
      font-weight: 700;
      font-size: 10.5px;
    }

    /* Badges & Findings */
    .mini-badge {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 10.5px;
      font-weight: 650;
      white-space: nowrap;
      font-family: var(--mono);
    }
    .mini-ok { background: #064e3b; color: #d1fae5; }
    .mini-fail { background: #7f1d1d; color: #fee2e2; }
    .mini-run { background: #1d4ed8; color: #dbeafe; }
    .mini-warn { background: #78350f; color: #fef3c7; }
    .mini-neutral { background: #1e293b; color: #cbd5e1; }
    .card-meta { font-size: 11px; color: var(--muted); font-family: var(--mono); }
    .finding-row {
      font-size: 11.5px;
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--bg);
      border-left: 3px solid #64748b;
      line-height: 1.45;
      word-break: break-word;
    }
    .finding-row.sev-critical { border-left-color: #ef4444; }
    .finding-row.sev-major { border-left-color: #f59e0b; }
    .finding-row.sev-minor { border-left-color: #38bdf8; }
    .finding-row code { font-family: var(--mono); color: #93c5fd; font-size: 11px; }

    /* Timeline & Breakdown Bars */
    .breakdown-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(270px, 1fr));
      gap: 12px;
    }
    .stacked-bar {
      display: flex;
      height: 10px;
      border-radius: 999px;
      overflow: hidden;
      background: var(--bg);
      border: 1px solid var(--border);
    }
    .stacked-seg { height: 100%; min-width: 2px; }
    .breakdown-legend {
      display: flex;
      flex-direction: column;
      gap: 5px;
      margin-top: 4px;
    }
    .breakdown-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 11.5px;
    }
    .breakdown-swatch {
      width: 9px;
      height: 9px;
      border-radius: 2px;
      display: inline-block;
      margin-right: 6px;
      flex-shrink: 0;
    }
    .gantt-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .gantt-row {
      display: grid;
      grid-template-columns: 185px 1fr 135px;
      align-items: center;
      gap: 10px;
      padding: 6px 10px;
      border-radius: 7px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      cursor: pointer;
    }
    .gantt-row:hover { border-color: var(--accent); background: var(--surface-3); }
    .gantt-label {
      font-size: 12px;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .gantt-track {
      position: relative;
      height: 14px;
      border-radius: 4px;
      background: var(--bg);
      border: 1px solid var(--border);
      overflow: hidden;
    }
    .gantt-bar {
      position: absolute;
      top: 1px;
      bottom: 1px;
      border-radius: 3px;
      min-width: 4px;
    }
    .gantt-meta {
      text-align: right;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      white-space: nowrap;
    }
    .pause-gap-banner {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 5px 12px;
      border-radius: 7px;
      border: 1px dashed #475569;
      background: rgba(15, 23, 42, 0.7);
      color: #cbd5e1;
      font-size: 11.5px;
      font-family: var(--mono);
    }

    /* History Sub-tabs */
    .subtab-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 8px;
    }
    .subtab-pills {
      display: inline-flex;
      gap: 4px;
      background: var(--surface);
      padding: 3px;
      border-radius: 8px;
      border: 1px solid var(--border);
    }

    /* Resizable Docked Unified Inspector */
    .inspector-resizer {
      width: 5px;
      cursor: col-resize;
      background: var(--border);
      transition: background 0.15s;
      flex-shrink: 0;
      z-index: 20;
    }
    .inspector-resizer:hover, .inspector-resizer.dragging { background: var(--accent); }
    .inspector {
      width: 420px;
      min-width: 300px;
      max-width: 75vw;
      display: flex;
      flex-direction: column;
      background: var(--surface);
      border-left: 1px solid var(--border);
      overflow: hidden;
      overscroll-behavior: contain;
      flex-shrink: 0;
      z-index: 19;
    }
    .inspector.expanded { width: 58vw !important; }
    .inspector-head {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      background: #0d1526;
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex-shrink: 0;
    }
    .inspector-head-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .inspector-title {
      font-size: 13.5px;
      font-weight: 700;
      color: var(--text-strong);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .inspector-tabs {
      display: flex;
      gap: 2px;
      padding: 6px 10px 0;
      border-bottom: 1px solid var(--border);
      background: var(--surface);
      flex-shrink: 0;
    }
    .insp-tab {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--muted);
      font-size: 11.5px;
      font-weight: 650;
      padding: 6px 10px;
      cursor: pointer;
      font-family: inherit;
    }
    .insp-tab:hover { color: var(--text-strong); }
    .insp-tab.active {
      color: var(--accent);
      border-bottom-color: var(--accent);
    }
    .inspector-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 7px;
    }
    .metric-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 7px 9px;
    }
    .metric-box-label {
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      font-weight: 600;
    }
    .metric-box-label.artifact-name {
      text-transform: none;
      letter-spacing: 0;
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 650;
      color: var(--text-strong);
      word-break: break-all;
    }
    .metric-box-val {
      margin-top: 2px;
      font-size: 12.5px;
      font-weight: 650;
      color: var(--text-strong);
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      word-break: break-word;
    }

    .collapsible-section {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
    }
    .collapsible-section > summary {
      cursor: pointer;
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      user-select: none;
    }
    .collapsible-body {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .chip-list { display: flex; flex-wrap: wrap; gap: 5px; }
    .dep-chip {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px 8px;
      border-radius: 6px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: var(--text);
      font-family: var(--mono);
      font-size: 11px;
      cursor: pointer;
    }
    .dep-chip:hover { border-color: var(--accent); color: var(--accent); }
    .dep-chip-ext { border-style: dashed; border-color: #64748b; color: #cbd5e1; }

    /* Trace & Output Stream */
    .trace-item {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .trace-item-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }
    .trace-item-title {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .trace-kind {
      font-family: var(--mono);
      font-size: 10px;
      font-weight: 700;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: #93c5fd;
    }
    .trace-task-chip {
      display: inline-flex;
      align-items: center;
      padding: 1px 6px;
      border-radius: 5px;
      background: var(--bg);
      border: 1px solid var(--border-strong);
      color: #7dd3fc;
      font-family: var(--mono);
      font-size: 10.5px;
      font-weight: 500;
      cursor: pointer;
      max-width: 210px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      transition: border-color 0.12s, background 0.12s, color 0.12s;
    }
    .trace-task-chip:hover {
      border-color: var(--accent);
      background: #0f2942;
      color: #e0f2fe;
    }
    .output-toolbar {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .output-pre {
      margin: 0;
      padding: 10px;
      border-radius: 8px;
      background: #060a14;
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11.5px;
      line-height: 1.5;
      color: #e2e8f0;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 55vh;
      overflow-y: auto;
      overscroll-behavior: contain;
    }
    .log-row {
      padding: 6px 8px;
      border-radius: 6px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .log-level-error { border-left: 3px solid #ef4444; }
    .log-level-warn { border-left: 3px solid #f59e0b; }
    .log-level-info { border-left: 3px solid #38bdf8; }

    /* Active Now Drawer / Popover */
    .active-now-drawer {
      position: fixed;
      top: 52px;
      right: 14px;
      width: 440px;
      max-width: calc(100vw - 28px);
      max-height: 70vh;
      display: none;
      flex-direction: column;
      background: var(--surface);
      border: 1px solid var(--accent);
      border-radius: 10px;
      box-shadow: 0 16px 40px rgba(0, 0, 0, 0.65);
      z-index: 60;
      overflow: hidden;
    }
    .active-now-drawer.open { display: flex; }
    .active-now-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 9px 12px;
      background: #0f203b;
      border-bottom: 1px solid var(--border);
      font-weight: 700;
      font-size: 12px;
    }
    .active-now-list {
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .active-agent-card {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .active-agent-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 0;
    }
    .active-agent-label {
      font-size: 12px;
      font-weight: 650;
      color: var(--text-strong);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Early Stage (0-2) Grid */
    .stage-early-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 12px;
    }
  `;
}
