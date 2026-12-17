/**
 * Timeline breakdown bars, history sub-tabs, active-now drawer, and Stage 0-2 grid.
 *
 * @module observability/visualizer-ui/styles/views
 */

export const VIEWS_STYLES = `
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
