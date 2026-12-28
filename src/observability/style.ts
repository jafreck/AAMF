export const style = `
:root {
  color-scheme: dark;
  font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
  --bg-canvas: #0d1117;
  --bg-surface: #161b22;
  --bg-subtle: #121821;
  --bg-elevated: #21262d;
  --bg-selected-row: #1f2b3d;
  --border-default: #30363d;
  --border-subtle: #21262d;
  --text-primary: #e6edf3;
  --text-secondary: #c9d1d9;
  --text-muted: #8b949e;
  --text-dim: #adbac7;
  --accent: #1f6feb;
  --accent-link: #58a6ff;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  --status-done-bg: #0f2d1f; --status-done-border: #2ea043; --status-done-text: #7ee787;
  --status-running-bg: #0c2640; --status-running-border: #388bfd; --status-running-text: #79c0ff;
  --status-verifying-bg: #2c2008; --status-verifying-border: #d29922; --status-verifying-text: #e3b341;
  --status-reviewing-bg: #22143a; --status-reviewing-border: #a371f7; --status-reviewing-text: #d2a8ff;
  --status-paused-bg: #331d0c; --status-paused-border: #db6d28; --status-paused-text: #ffa657;
  --status-failed-bg: #3a1114; --status-failed-border: #f85149; --status-failed-text: #ff7b72;
  --status-pending-bg: #1c2128; --status-pending-border: #444c56; --status-pending-text: #adbac7;
  --status-cancelled-bg: #21262d; --status-cancelled-border: #484f58; --status-cancelled-text: #8b949e;
  --status-interrupted-bg: #2d1f0b; --status-interrupted-border: #9e6a03; --status-interrupted-text: #d29922;
  --status-bg: var(--status-pending-bg); --status-border: var(--status-pending-border); --status-text: var(--status-pending-text);
}
[data-status] { --status-bg: var(--status-pending-bg); --status-border: var(--status-pending-border); --status-text: var(--status-pending-text); }
[data-status="done"], [data-status="passed"] { --status-bg: var(--status-done-bg); --status-border: var(--status-done-border); --status-text: var(--status-done-text); }
[data-status="running"] { --status-bg: var(--status-running-bg); --status-border: var(--status-running-border); --status-text: var(--status-running-text); }
[data-status="verifying"] { --status-bg: var(--status-verifying-bg); --status-border: var(--status-verifying-border); --status-text: var(--status-verifying-text); }
[data-status="reviewing"] { --status-bg: var(--status-reviewing-bg); --status-border: var(--status-reviewing-border); --status-text: var(--status-reviewing-text); }
[data-status="paused"] { --status-bg: var(--status-paused-bg); --status-border: var(--status-paused-border); --status-text: var(--status-paused-text); }
[data-status="failed"] { --status-bg: var(--status-failed-bg); --status-border: var(--status-failed-border); --status-text: var(--status-failed-text); }
[data-status="pending"] { --status-bg: var(--status-pending-bg); --status-border: var(--status-pending-border); --status-text: var(--status-pending-text); }
[data-status="cancelled"] { --status-bg: var(--status-cancelled-bg); --status-border: var(--status-cancelled-border); --status-text: var(--status-cancelled-text); }
[data-status="interrupted"] { --status-bg: var(--status-interrupted-bg); --status-border: var(--status-interrupted-border); --status-text: var(--status-interrupted-text); }

* { box-sizing: border-box; }
html, body, #app { margin: 0; height: 100%; background: var(--bg-canvas); color: var(--text-primary); }
.tabular-nums { font-variant-numeric: tabular-nums; }
.mono { font-family: var(--font-mono); }

.shell { display: flex; flex-direction: column; height: 100%; }
.topbar { display: flex; justify-content: space-between; align-items: center; padding: 10px 16px; background: var(--bg-surface); border-bottom: 1px solid var(--border-default); gap: 16px; }
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-name { color: var(--text-secondary); white-space: nowrap; }
.live-dot { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 2px 9px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border-default); white-space: nowrap; }
.live-dot.on { border-color: var(--status-done-border); color: var(--status-done-text); }
.live-detail { font-size: 12px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px; }
.metrics { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-dim); flex-wrap: wrap; }
.metrics strong { color: var(--text-primary); font-weight: 600; }
.metric-group { display: inline-flex; align-items: center; gap: 5px; }

.status-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; flex-shrink: 0; animation: pulse-dot 1.8s ease-in-out infinite; }
@keyframes pulse-dot { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) { .status-dot { animation: none; } }

.error-banner { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 6px 16px; background: var(--status-failed-bg); border-bottom: 1px solid var(--status-failed-border); color: var(--status-failed-text); font-size: 12px; }
.error-banner button { background: transparent; color: inherit; border: 1px solid var(--status-failed-border); border-radius: 4px; padding: 2px 8px; font-size: 11px; cursor: pointer; }

.toolbar { display: flex; align-items: center; gap: 10px; padding: 8px 16px; background: var(--bg-canvas); border-bottom: 1px solid var(--border-subtle); flex-wrap: wrap; }
.seg { display: inline-flex; border: 1px solid var(--border-default); border-radius: 6px; overflow: hidden; }
.seg button { background: var(--bg-surface); color: var(--text-secondary); border: 0; padding: 5px 10px; cursor: pointer; font-size: 12px; transition: background-color 120ms ease, color 120ms ease; }
.seg button:hover:not(:disabled) { background: var(--bg-elevated); }
.seg button:disabled { opacity: 0.4; cursor: default; }
.seg button.on { background: var(--accent); color: #ffffff; }

.filters { display: flex; gap: 5px; flex-wrap: wrap; align-items: center; }
.chip { display: inline-flex; align-items: center; gap: 5px; background: var(--bg-surface); color: var(--text-muted); border: 1px solid var(--border-default); border-radius: 999px; padding: 3px 9px; font-size: 11px; cursor: pointer; transition: border-color 120ms ease, color 120ms ease, background-color 120ms ease, opacity 120ms ease; }
.chip:hover { color: var(--text-primary); border-color: var(--text-muted); }
.chip.muted { opacity: 0.45; }
.chip.muted:hover { opacity: 0.85; }
.chip.on { background: var(--status-bg); color: var(--status-text); border-color: var(--status-border); }
.chip-count { font-size: 10px; opacity: 0.85; }
.chip-reset { border-style: dashed; color: var(--text-secondary); }

.search { margin-left: auto; background: var(--bg-surface); color: var(--text-primary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 10px; font-size: 12px; min-width: 220px; }
.search:focus { outline: none; border-color: var(--accent-link); }

.workspace { flex: 1; display: flex; min-height: 0; }
.main-pane { flex: 1; min-width: 0; position: relative; overflow: hidden; }
.flow-pane { width: 100%; height: 100%; position: relative; }
.flow-error-banner { position: absolute; top: 8px; left: 8px; right: 8px; z-index: 20; border: 1px solid var(--status-failed-border); border-radius: 6px; }
.empty-pane { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--text-muted); font-size: 13px; }

.rf-card { width: 100%; height: 100%; padding: 9px 10px; border-radius: 8px; background: var(--status-bg); border: 1.5px solid var(--status-border); color: var(--text-primary); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28); transition: box-shadow 140ms ease, filter 140ms ease; }
.rf-card:hover { filter: brightness(1.08); }
.rf-card-neutral { background: var(--bg-surface); }
.rf-static { cursor: default; }
.rf-static:hover { filter: none; }
.rf-oracle-card { box-shadow: inset 3px 0 0 var(--status-border), 0 2px 8px rgba(0, 0, 0, 0.28); }
.rf-group { width: 100%; height: 100%; border-radius: 10px; background: rgba(22, 27, 34, 0.78); border: 1.5px solid var(--status-border); color: var(--text-primary); display: flex; align-items: flex-start; justify-content: flex-start; text-align: left; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.26); transition: box-shadow 140ms ease; }
.rf-stage-dashed { border-style: dashed; }
.rf-selected { box-shadow: 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }
.rf-oracle-card.rf-selected { box-shadow: inset 3px 0 0 var(--status-border), 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }

.rf-node-body { display: flex; flex-direction: column; gap: 4px; font-size: 12px; text-align: left; }
.rf-node-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.rf-node-meta { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--text-muted); }
.rf-node-meta > :last-child { flex-shrink: 0; white-space: nowrap; }
.rf-node-detail { font-size: 10px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-node-flags { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--status-paused-text); flex-wrap: wrap; }
.rf-flag-warn { color: var(--status-paused-text); }
.rf-flag-review { color: var(--status-reviewing-text); }
.rf-step-title, .rf-step-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.rf-unit-group-head { width: 100%; display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 12px; background: rgba(13, 17, 23, 0.45); border-bottom: 1px solid rgba(139, 148, 158, 0.22); border-radius: 8px 8px 0 0; font-size: 12px; }
.rf-unit-group-title { display: flex; align-items: center; gap: 6px; min-width: 0; overflow: hidden; }
.rf-unit-group-title strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-unit-group-root { font-size: 10px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-unit-group-meta { display: flex; align-items: center; gap: 7px; flex-shrink: 0; font-size: 11px; color: var(--text-muted); }
.rf-unit-toggle { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--text-muted); cursor: pointer; font-size: 12px; line-height: 1; flex-shrink: 0; }
.rf-unit-toggle:hover { background: rgba(139, 148, 158, 0.2); color: var(--text-primary); }

.badge { display: inline-flex; align-items: center; gap: 4px; font-size: 10px; padding: 1px 6px; border: 1px solid var(--status-border); color: var(--status-text); border-radius: 999px; white-space: nowrap; flex-shrink: 0; }
.pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; background: var(--status-bg); color: var(--status-text); }

.inspector { width: clamp(340px, 28vw, 440px); border-left: 1px solid var(--border-default); background: var(--bg-surface); padding: 14px 16px; overflow-y: auto; font-size: 12px; }
.inspector h3 { margin: 0 0 8px; font-size: 14px; }
.inspector-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid var(--border-subtle); }
.inspector-head h3 { margin: 0; overflow-wrap: anywhere; }
.inspector-action { flex-shrink: 0; background: var(--bg-elevated); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 3px 9px; font-size: 11px; cursor: pointer; }
.inspector-action:hover { border-color: var(--text-muted); color: var(--text-primary); }
.inspector h4 { margin: 16px 0 6px; font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; }
.kv { display: grid; grid-template-columns: 114px 1fr; gap: 5px 10px; align-items: baseline; }
.kv > span:nth-child(odd) { color: var(--text-muted); }
.prose { margin: 4px 0; line-height: 1.5; white-space: pre-wrap; color: var(--text-secondary); }
.compact-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 5px; }
.link-btn { background: none; border: 0; color: var(--accent-link); padding: 0; cursor: pointer; text-decoration: underline; font-size: 12px; justify-self: start; text-align: left; }
.pill-btn { background: none; border: 0; padding: 0; cursor: pointer; display: inline-flex; align-items: center; }
.pill-btn:hover .pill { filter: brightness(1.15); }
.pill-row { display: inline-flex; align-items: center; gap: 5px; margin-right: 6px; vertical-align: middle; }
.diag-box pre { background: var(--bg-canvas); border: 1px solid var(--border-default); padding: 8px 10px; border-radius: 6px; overflow-x: auto; max-height: 260px; font-size: 11px; white-space: pre-wrap; }
.check-details { border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-canvas); margin-bottom: 6px; }
.check-details summary { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 6px 8px; cursor: pointer; list-style: none; }
.check-details summary::-webkit-details-marker { display: none; }
.check-details pre { margin: 0; padding: 6px 8px; border-top: 1px solid var(--border-subtle); overflow-x: auto; max-height: 220px; font-size: 11px; white-space: pre-wrap; color: var(--text-secondary); }
.finding-card { border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-canvas); padding: 7px 9px; margin-bottom: 6px; }
.finding-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }

.timeline-pane { display: flex; flex-direction: column; height: 100%; }
.timeline-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-muted); flex-wrap: wrap; }
.timeline-toolbar-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.timeline-legend { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.timeline-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.timeline-swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }
.timeline-zoom button { padding: 3px 8px; font-size: 11px; }
.timeline-scroll { flex: 1; overflow: auto; background: var(--bg-canvas); }
.timeline-grid { display: flex; flex-direction: column; min-width: 100%; }
.timeline-header { position: sticky; top: 0; z-index: 3; display: flex; height: 28px; background: var(--bg-canvas); border-bottom: 1px solid var(--border-subtle); }
.timeline-corner { position: sticky; left: 0; z-index: 4; flex-shrink: 0; display: flex; align-items: center; padding: 0 10px; font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.04em; background: var(--bg-surface); border-right: 1px solid var(--border-default); }
.timeline-axis { position: relative; flex-shrink: 0; font-family: var(--font-mono); font-size: 11px; color: var(--text-muted); }
.timeline-tick { position: absolute; top: 7px; padding-left: 4px; white-space: nowrap; }
.timeline-tick.last { transform: translateX(-100%); padding-left: 0; padding-right: 4px; }
.timeline-body { display: flex; }
.timeline-labels { position: sticky; left: 0; z-index: 2; flex-shrink: 0; background: var(--bg-canvas); border-right: 1px solid var(--border-default); }
.timeline-label { display: flex; align-items: center; height: 28px; padding: 0 10px; font-size: 12px; color: var(--text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; background: var(--bg-canvas); }
.timeline-label.alt { background: var(--bg-subtle); }
.timeline-tracks { position: relative; flex-shrink: 0; background: var(--bg-canvas); }
.timeline-gridline { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--border-subtle); pointer-events: none; }
.timeline-row { position: relative; height: 28px; background: var(--bg-canvas); }
.timeline-row.alt { background: var(--bg-subtle); }
.timeline-bar { position: absolute; top: 5px; bottom: 5px; padding: 0; border: 0; border-radius: 3px; cursor: pointer; overflow: hidden; }
.timeline-bar-segments { display: flex; width: 100%; height: 100%; }
.timeline-bar:hover { outline: 1px solid var(--text-secondary); z-index: 1; }
.timeline-bar.selected { outline: 2px solid #ffffff; z-index: 2; }

.ledger-pane { display: flex; flex-direction: column; height: 100%; overflow: auto; padding: 12px; gap: 10px; }
.ledger-tabs { display: flex; gap: 6px; }
.ledger-tabs button { background: var(--bg-surface); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.ledger-tabs button.on { background: var(--accent); color: #ffffff; border-color: var(--status-running-border); }
.ledger-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ledger-table th, .ledger-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border-subtle); }
.ledger-table th { color: var(--text-muted); font-weight: 600; }
.ledger-table tbody tr { cursor: pointer; }
.ledger-table tbody tr:hover { background: var(--bg-surface); }
.ledger-table tbody tr.selected { background: var(--bg-selected-row); }
.truncate { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.react-flow__controls button { background: var(--bg-surface); color: var(--text-primary); border-color: var(--border-default); }
.flow-pane .react-flow__handle { opacity: 0; pointer-events: none; width: 1px; height: 1px; border: 0; background: transparent; }
.flow-pane .react-flow__node { cursor: pointer; }
.flow-pane .react-flow__edge { pointer-events: none; }
.flow-pane .react-flow__edge-path { stroke-linecap: round; stroke-linejoin: round; }
.flow-pane .react-flow__minimap { background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 6px; }
`;
