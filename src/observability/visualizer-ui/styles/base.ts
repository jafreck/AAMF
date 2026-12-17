/**
 * Core design tokens, header, banners, stage rail, layout split, and controls.
 *
 * @module observability/visualizer-ui/styles/base
 */

export const BASE_STYLES = `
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

`;
