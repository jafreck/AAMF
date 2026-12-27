export const style = `
:root {
  color-scheme: dark;
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  --status-done-bg: #0f2d1f;
  --status-done-border: #2ea043;
  --status-done-text: #7ee787;
  --status-running-bg: #0c2640;
  --status-running-border: #388bfd;
  --status-running-text: #79c0ff;
  --status-verifying-bg: #2c2008;
  --status-verifying-border: #d29922;
  --status-verifying-text: #e3b341;
  --status-reviewing-bg: #22143a;
  --status-reviewing-border: #a371f7;
  --status-reviewing-text: #d2a8ff;
  --status-paused-bg: #331d0c;
  --status-paused-border: #db6d28;
  --status-paused-text: #ffa657;
  --status-failed-bg: #3a1114;
  --status-failed-border: #f85149;
  --status-failed-text: #ff7b72;
  --status-pending-bg: #1c2128;
  --status-pending-border: #444c56;
  --status-pending-text: #adbac7;
  --status-cancelled-bg: #21262d;
  --status-cancelled-border: #484f58;
  --status-cancelled-text: #8b949e;
  --status-interrupted-bg: #2d1f0b;
  --status-interrupted-border: #9e6a03;
  --status-interrupted-text: #d29922;
}
* { box-sizing: border-box; }
html, body, #app { margin: 0; height: 100%; background: #0d1117; color: #e6edf3; }
.shell { display: flex; flex-direction: column; height: 100%; }
.topbar { display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; background: #161b22; border-bottom: 1px solid #30363d; gap: 16px; }
.brand { display: flex; align-items: center; gap: 10px; }
.live-dot { font-size: 12px; padding: 2px 8px; border-radius: 999px; background: #21262d; border: 1px solid #30363d; }
.live-dot.on { border-color: var(--status-done-border); color: var(--status-done-text); }
.metrics { display: flex; gap: 14px; font-size: 12px; color: #adbac7; flex-wrap: wrap; }
.error-banner { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 16px; background: var(--status-failed-bg); border-bottom: 1px solid var(--status-failed-border); color: var(--status-failed-text); font-size: 12px; }
.error-banner button { background: transparent; color: inherit; border: 1px solid var(--status-failed-border); border-radius: 4px; padding: 2px 8px; font-size: 11px; cursor: pointer; }
.toolbar { display: flex; align-items: center; gap: 10px; padding: 8px 16px; background: #0d1117; border-bottom: 1px solid #21262d; flex-wrap: wrap; }
.seg { display: inline-flex; border: 1px solid #30363d; border-radius: 6px; overflow: hidden; }
.seg button { background: #161b22; color: #c9d1d9; border: 0; padding: 5px 10px; cursor: pointer; font-size: 12px; }
.seg button.on { background: #1f6feb; color: #ffffff; }
.filters { display: flex; gap: 4px; flex-wrap: wrap; }
.chip { background: #161b22; color: #8b949e; border: 1px solid #30363d; border-radius: 999px; padding: 3px 8px; font-size: 11px; cursor: pointer; }
.chip.on { background: #1f6feb; color: #ffffff; border-color: var(--status-running-border); }
.search { margin-left: auto; background: #161b22; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 5px 10px; font-size: 12px; min-width: 220px; }
.workspace { flex: 1; display: flex; min-height: 0; }
.main-pane { flex: 1; min-width: 0; position: relative; overflow: hidden; }
.flow-pane { width: 100%; height: 100%; position: relative; }
.flow-error-banner { position: absolute; top: 8px; left: 8px; right: 8px; z-index: 20; border: 1px solid var(--status-failed-border); border-radius: 6px; }
.empty-pane { display: flex; align-items: center; justify-content: center; height: 100%; color: #8b949e; }
.rf-node-body { display: flex; flex-direction: column; gap: 4px; font-size: 12px; text-align: left; }
.rf-node-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.rf-node-meta { display: flex; justify-content: space-between; font-size: 11px; color: #8b949e; }
.rf-node-flags { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--status-paused-text); flex-wrap: wrap; }
.rf-flag-warn { color: var(--status-paused-text); }
.rf-flag-review { color: var(--status-reviewing-text); }
.rf-step-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-step-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-unit-group { display: flex; align-items: flex-start; justify-content: flex-start; text-align: left; }
.rf-unit-group-head { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 12px; border-bottom: 1px solid rgba(139, 148, 158, 0.25); font-size: 12px; }
.rf-unit-group-title { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
.rf-unit-group-title strong { white-space: nowrap; }
.rf-unit-group-root { font-size: 10px; color: #8b949e; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-unit-group-meta { display: flex; align-items: center; gap: 6px; flex-shrink: 0; font-size: 11px; color: #8b949e; }
.rf-unit-toggle { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: #8b949e; cursor: pointer; font-size: 12px; line-height: 1; flex-shrink: 0; }
.rf-unit-toggle:hover { background: rgba(139, 148, 158, 0.2); color: #e6edf3; }
.badge { font-size: 10px; padding: 1px 6px; border: 1px solid; border-radius: 999px; }
.inspector { width: 340px; border-left: 1px solid #30363d; background: #161b22; padding: 14px; overflow-y: auto; font-size: 12px; }
.inspector h3 { margin: 0 0 8px; font-size: 14px; }
.inspector-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 10px; }
.inspector-head h3 { margin: 0; overflow-wrap: anywhere; }
.inspector-head button { flex-shrink: 0; }
.inspector h4 { margin: 14px 0 6px; font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.04em; }
.kv { display: grid; grid-template-columns: 110px 1fr; gap: 4px 8px; align-items: baseline; }
.kv span { color: #8b949e; }
.prose { margin: 4px 0; line-height: 1.45; white-space: pre-wrap; }
.compact-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 4px; }
.link-btn { background: none; border: 0; color: #58a6ff; padding: 0; cursor: pointer; text-decoration: underline; font-size: 12px; }
.diag-box pre { background: #0d1117; border: 1px solid #30363d; padding: 8px; border-radius: 6px; overflow-x: auto; max-height: 260px; font-size: 11px; white-space: pre-wrap; }
.check-details { border: 1px solid #30363d; border-radius: 6px; background: #0d1117; margin-bottom: 6px; }
.check-details summary { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 6px 8px; cursor: pointer; list-style: none; }
.check-details summary::-webkit-details-marker { display: none; }
.check-details pre { margin: 0; padding: 6px 8px; border-top: 1px solid #21262d; overflow-x: auto; max-height: 220px; font-size: 11px; white-space: pre-wrap; color: #c9d1d9; }
.finding-card { border: 1px solid #30363d; border-radius: 6px; background: #0d1117; padding: 6px 8px; margin-bottom: 6px; }
.finding-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }
.timeline-bar { position: absolute; top: 5px; bottom: 5px; padding: 0; border: 0; border-radius: 3px; cursor: pointer; overflow: hidden; }
.timeline-bar-segments { display: flex; width: 100%; height: 100%; }
.timeline-legend { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.timeline-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.timeline-swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }
.timeline-pane { display: flex; flex-direction: column; height: 100%; }
.timeline-toolbar { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; border-bottom: 1px solid #21262d; font-size: 12px; color: #8b949e; }
.timeline-scroll { flex: 1; overflow: auto; background: #0d1117; }
.timeline-grid { display: flex; flex-direction: column; min-width: 100%; }
.timeline-header { position: sticky; top: 0; z-index: 3; display: flex; height: 28px; background: #0d1117; border-bottom: 1px solid #21262d; }
.timeline-corner { position: sticky; left: 0; z-index: 4; flex-shrink: 0; display: flex; align-items: center; padding: 0 10px; font-size: 11px; color: #8b949e; text-transform: uppercase; letter-spacing: 0.04em; background: #161b22; border-right: 1px solid #30363d; }
.timeline-axis { position: relative; flex-shrink: 0; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #8b949e; }
.timeline-tick { position: absolute; top: 7px; padding-left: 4px; white-space: nowrap; }
.timeline-tick.last { transform: translateX(-100%); padding-left: 0; padding-right: 4px; }
.timeline-body { display: flex; }
.timeline-labels { position: sticky; left: 0; z-index: 2; flex-shrink: 0; background: #0d1117; border-right: 1px solid #30363d; }
.timeline-label { display: flex; align-items: center; height: 28px; padding: 0 10px; font-size: 12px; color: #c9d1d9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; background: #0d1117; }
.timeline-label.alt { background: #121821; }
.timeline-tracks { position: relative; flex-shrink: 0; background: #0d1117; }
.timeline-gridline { position: absolute; top: 0; bottom: 0; width: 1px; background: #21262d; pointer-events: none; }
.timeline-row { position: relative; height: 28px; background: #0d1117; }
.timeline-row.alt { background: #121821; }
.timeline-bar:hover { outline: 1px solid #c9d1d9; z-index: 1; }
.timeline-bar.selected { outline: 2px solid #ffffff; z-index: 2; }
.ledger-pane { display: flex; flex-direction: column; height: 100%; overflow: auto; padding: 12px; gap: 10px; }
.ledger-tabs { display: flex; gap: 6px; }
.ledger-tabs button { background: #161b22; color: #c9d1d9; border: 1px solid #30363d; border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.ledger-tabs button.on { background: #1f6feb; color: #ffffff; border-color: var(--status-running-border); }
.ledger-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ledger-table th, .ledger-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid #21262d; }
.ledger-table tbody tr { cursor: pointer; }
.ledger-table tbody tr:hover { background: #161b22; }
.ledger-table tbody tr.selected { background: #1f2b3d; }
.truncate { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pill { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 11px; background: #21262d; }
.pill-passed, .pill-done { color: var(--status-done-text); background: var(--status-done-bg); }
.pill-failed { color: var(--status-failed-text); background: var(--status-failed-bg); }
.pill-paused { color: var(--status-paused-text); background: var(--status-paused-bg); }
.pill-running { color: var(--status-running-text); background: var(--status-running-bg); }
.pill-verifying { color: var(--status-verifying-text); background: var(--status-verifying-bg); }
.pill-reviewing { color: var(--status-reviewing-text); background: var(--status-reviewing-bg); }
.pill-pending { color: var(--status-pending-text); background: var(--status-pending-bg); }
.pill-cancelled { color: var(--status-cancelled-text); background: var(--status-cancelled-bg); }
.pill-interrupted { color: var(--status-interrupted-text); background: var(--status-interrupted-bg); }
.react-flow__controls button { background: #161b22; color: #e6edf3; border-color: #30363d; }
.flow-pane .react-flow__handle { opacity: 0; pointer-events: none; width: 1px; height: 1px; border: 0; background: transparent; }
.flow-pane .react-flow__node { cursor: pointer; }
.flow-pane .react-flow__edge { pointer-events: none; }
.flow-pane .react-flow__edge-path { stroke-linecap: round; stroke-linejoin: round; }
.flow-pane .react-flow__minimap { background: #161b22; border: 1px solid #30363d; border-radius: 6px; }
`;
