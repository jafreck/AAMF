/**
 * Resizable docked entity inspector, trace cards, and live output stream.
 *
 * @module observability/visualizer-ui/styles/inspector
 */

export const INSPECTOR_STYLES = `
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

`;
