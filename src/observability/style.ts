export const style: string = `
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

.shell { display: flex; flex-direction: column; height: 100%; max-width: 100%; overflow: hidden; }
.topbar { display: flex; flex-direction: column; padding: 10px 16px; background: var(--bg-surface); border-bottom: 1px solid var(--border-default); gap: 8px; }
.topbar-row { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
.topbar-controls { display: inline-flex; align-items: center; gap: 8px; }
.resume-group { display: inline-flex; align-items: center; gap: 6px; }
.burn-rate { color: var(--text-muted); font-size: 11px; }
.plan-banner { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 7px 16px; background: var(--status-running-bg); border-bottom: 1px solid var(--status-running-border); color: var(--status-running-text); font-size: 12px; flex-wrap: wrap; }
.plan-banner-actions { display: flex; align-items: center; gap: 8px; }
.btn-primary, .btn-secondary, .btn-danger { border-radius: 6px; padding: 5px 11px; font-size: 12px; font-weight: 500; cursor: pointer; transition: filter 120ms ease, opacity 120ms ease; }
.btn-primary { background: var(--accent); color: #ffffff; border: 1px solid var(--status-running-border); }
.btn-secondary { background: var(--bg-elevated); color: var(--text-primary); border: 1px solid var(--border-default); }
.btn-danger { background: var(--status-failed-bg); color: var(--status-failed-text); border: 1px solid var(--status-failed-border); }
.btn-primary:hover:not(:disabled), .btn-secondary:hover:not(:disabled), .btn-danger:hover:not(:disabled) { filter: brightness(1.12); }
.btn-primary:disabled, .btn-secondary:disabled, .btn-danger:disabled { opacity: 0.45; cursor: default; }
.control-select, .control-input, .control-textarea { background: var(--bg-canvas); color: var(--text-primary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 8px; font-size: 12px; }
.control-select-compact { padding: 4px 7px; font-size: 11px; }
.control-textarea { width: 100%; resize: vertical; font-family: inherit; }
.control-select:focus, .control-input:focus, .control-textarea:focus { outline: none; border-color: var(--accent-link); }
.brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
.brand-name { color: var(--text-secondary); white-space: nowrap; }
.live-dot { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 2px 9px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border-default); white-space: nowrap; }
.live-dot.on { border-color: var(--status-done-border); color: var(--status-done-text); }
.live-detail { font-size: 12px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 280px; }
.metrics { display: flex; align-items: center; gap: 14px; font-size: 12px; color: var(--text-dim); flex-wrap: wrap; }
.metrics strong { color: var(--text-primary); font-weight: 600; }
.workers-toggle.on .pill { box-shadow: 0 0 0 1.5px var(--accent-link); }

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
.view-toggle { display: inline-flex; align-items: center; gap: 8px; background: var(--bg-surface); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 4px 10px; font-size: 12px; cursor: pointer; transition: border-color 120ms ease, color 120ms ease; }
.view-toggle:hover:not(:disabled) { background: var(--bg-elevated); color: var(--text-primary); }
.view-toggle:disabled { opacity: 0.45; cursor: default; }
.view-toggle.on { color: var(--text-primary); border-color: var(--accent-link); }
.view-toggle-track { position: relative; width: 28px; height: 16px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border-default); transition: background-color 140ms ease, border-color 140ms ease; }
.view-toggle.on .view-toggle-track { background: var(--accent); border-color: var(--status-running-border); }
.view-toggle-thumb { position: absolute; top: 1px; left: 1px; width: 12px; height: 12px; border-radius: 50%; background: var(--text-secondary); transition: transform 140ms ease, background-color 140ms ease; }
.view-toggle.on .view-toggle-thumb { transform: translateX(12px); background: #ffffff; }

.filters { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.status-dropdown { position: relative; }
.status-dropdown-trigger { display: inline-flex; align-items: center; gap: 8px; background: var(--bg-surface); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.status-dropdown-trigger:hover { background: var(--bg-elevated); color: var(--text-primary); }
.status-dropdown-trigger.active { border-color: var(--accent-link); color: var(--text-primary); background: var(--bg-elevated); }
.status-dropdown-caret { color: var(--text-muted); font-size: 11px; }
.status-dropdown-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 40; min-width: 210px; background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 8px; box-shadow: 0 10px 28px rgba(0, 0, 0, 0.48); overflow: hidden; }
.status-dropdown-list { display: flex; flex-direction: column; padding: 4px; max-height: 280px; overflow-y: auto; }
.status-dropdown-item { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 5px; font-size: 12px; color: var(--text-primary); cursor: pointer; user-select: none; }
.status-dropdown-item:hover { background: var(--bg-elevated); }
.status-dropdown-item.muted { color: var(--text-muted); opacity: 0.7; }
.status-dropdown-item input[type="checkbox"] { margin: 0; accent-color: var(--accent); cursor: pointer; }
.status-swatch { width: 8px; height: 8px; border-radius: 50%; background: var(--status-border); flex-shrink: 0; }
.status-dropdown-name { flex: 1; }
.status-dropdown-count { font-size: 11px; color: var(--text-muted); }
.status-dropdown-footer { padding: 6px 10px; border-top: 1px solid var(--border-subtle); display: flex; justify-content: flex-end; }
.chip { display: inline-flex; align-items: center; gap: 5px; background: var(--bg-surface); color: var(--text-muted); border: 1px solid var(--border-default); border-radius: 999px; padding: 3px 9px; font-size: 11px; cursor: pointer; transition: border-color 120ms ease, color 120ms ease, background-color 120ms ease, opacity 120ms ease; }
.chip:hover { color: var(--text-primary); border-color: var(--text-muted); }
.chip-reset { border-style: dashed; color: var(--text-secondary); }

.search { margin-left: auto; background: var(--bg-surface); color: var(--text-primary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 10px; font-size: 12px; min-width: 220px; }
.search:focus { outline: none; border-color: var(--accent-link); }

.workspace { flex: 1; display: flex; min-height: 0; min-width: 0; overflow: hidden; }
.main-pane { flex: 1; min-width: 0; position: relative; overflow: hidden; }
.main-pane-column { display: flex; flex-direction: column; }
.main-pane-body { flex: 1; min-height: 0; position: relative; }
.flow-pane { width: 100%; height: 100%; position: relative; }
.flow-error-banner { position: absolute; top: 8px; left: 8px; right: 8px; z-index: 20; border: 1px solid var(--status-failed-border); border-radius: 6px; }
.graph-search-summary { position: absolute; top: 10px; right: 12px; z-index: 18; padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 500; background: rgba(22, 27, 34, 0.92); border: 1px solid #d29922; color: #f2cc60; pointer-events: none; }
.empty-pane { display: flex; align-items: center; justify-content: center; height: 100%; color: var(--text-muted); font-size: 13px; }

.rf-card { width: 100%; height: 100%; padding: 9px 10px; border-radius: 8px; background: var(--status-bg); border: 1.5px solid var(--status-border); color: var(--text-primary); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28); transition: box-shadow 140ms ease, filter 140ms ease; }
.rf-card:hover { filter: brightness(1.08); }
.rf-oracle-card { box-shadow: inset 3px 0 0 var(--status-border), 0 2px 8px rgba(0, 0, 0, 0.28); }
.rf-group { width: 100%; height: 100%; border-radius: 10px; background: rgba(22, 27, 34, 0.78); border: 1.5px solid var(--status-border); color: var(--text-primary); display: flex; align-items: flex-start; justify-content: flex-start; text-align: left; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.26); transition: box-shadow 140ms ease; }
.rf-stage-dashed { border-style: dashed; }
.rf-selected { box-shadow: 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }
.rf-retry-target { box-shadow: 0 0 0 2px var(--status-failed-border), 0 0 0 6px rgba(248, 81, 73, 0.35); }
.rf-retry-impact { box-shadow: 0 0 0 2px var(--status-paused-border), 0 0 0 5px rgba(219, 109, 40, 0.3); }
.rf-search-match { border-color: #f2cc60; box-shadow: 0 0 0 2px #f2cc60, 0 0 0 6px rgba(242, 204, 96, 0.32); }
.rf-search-contains { border-color: #d29922; box-shadow: 0 0 0 2px rgba(242, 204, 96, 0.65), 0 0 0 5px rgba(242, 204, 96, 0.18); }
.rf-search-dim { opacity: 0.32; transition: opacity 140ms ease, box-shadow 140ms ease, filter 140ms ease; }
.rf-search-dim:hover { opacity: 0.78; }
.rf-search-badge { border-color: #d29922; color: #f2cc60; background: rgba(210, 153, 34, 0.18); }
.rf-oracle-card.rf-selected { box-shadow: inset 3px 0 0 var(--status-border), 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }

.rf-node-body { display: flex; flex-direction: column; gap: 4px; font-size: 12px; text-align: left; }
.rf-node-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
.rf-node-meta { display: flex; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--text-muted); }
.rf-node-meta > :last-child { flex-shrink: 0; white-space: nowrap; }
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

.inspector-resizer { position: relative; flex: 0 0 6px; width: 6px; margin-left: -3px; margin-right: -3px; z-index: 15; cursor: col-resize; touch-action: none; }
.inspector-resizer::after { content: ''; position: absolute; top: 0; bottom: 0; left: 50%; width: 2px; transform: translateX(-50%); background: transparent; transition: background-color 120ms ease; }
.inspector-resizer:hover::after, .inspector-resizer:focus-visible::after, .inspector-resizer.dragging::after { background: var(--accent-link); }
.inspector-resizer:focus-visible { outline: none; }
.inspector { flex: 0 0 auto; width: 380px; min-width: 0; max-width: 100%; border-left: 1px solid var(--border-default); background: var(--bg-surface); padding: 14px 16px; overflow-y: auto; overflow-x: hidden; font-size: 12px; }
.inspector h3 { margin: 0 0 8px; font-size: 14px; }
.inspector-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid var(--border-subtle); }
.inspector-head h3 { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.inspector-action { flex-shrink: 0; background: var(--bg-elevated); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 3px 9px; font-size: 11px; cursor: pointer; }
.inspector-action:hover { border-color: var(--text-muted); color: var(--text-primary); }
.inspector h4 { margin: 16px 0 6px; font-size: 11px; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.05em; }
.kv { display: grid; grid-template-columns: 114px minmax(0, 1fr); gap: 5px 10px; align-items: baseline; }
.kv > * { min-width: 0; overflow-wrap: anywhere; }
.kv > span:nth-child(odd) { color: var(--text-muted); }
.prose { margin: 4px 0; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-secondary); }
.compact-list { margin: 0; padding-left: 16px; display: flex; flex-direction: column; gap: 5px; }
.compact-list li { min-width: 0; overflow-wrap: anywhere; }
.inspector code { overflow-wrap: anywhere; word-break: break-word; }
.link-btn { background: none; border: 0; color: var(--accent-link); padding: 0; cursor: pointer; text-decoration: underline; font-size: 12px; justify-self: start; text-align: left; max-width: 100%; overflow-wrap: anywhere; word-break: break-word; }
.pill-btn { background: none; border: 0; padding: 0; cursor: pointer; display: inline-flex; align-items: center; }
.pill-btn:hover .pill { filter: brightness(1.15); }
.pill-row { display: inline-flex; align-items: center; gap: 5px; margin-right: 6px; vertical-align: middle; }
.diag-box pre { background: var(--bg-canvas); border: 1px solid var(--border-default); padding: 8px 10px; border-radius: 6px; max-width: 100%; overflow-x: auto; max-height: 260px; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; }
.check-details { border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-canvas); margin-bottom: 6px; max-width: 100%; }
.check-details summary { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; padding: 6px 8px; cursor: pointer; list-style: none; }
.check-details summary::-webkit-details-marker { display: none; }
.check-details pre { margin: 0; padding: 6px 8px; border-top: 1px solid var(--border-subtle); max-width: 100%; overflow-x: auto; max-height: 220px; font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--text-secondary); }
.finding-card { border: 1px solid var(--border-default); border-radius: 6px; background: var(--bg-canvas); padding: 7px 9px; margin-bottom: 6px; max-width: 100%; }
.finding-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; margin-bottom: 4px; }
.finding-head code { min-width: 0; overflow-wrap: anywhere; }

.timeline-pane { display: flex; flex-direction: column; height: 100%; }
.timeline-empty-live { gap: 8px; color: var(--status-running-text); }
.timeline-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 12px; border-bottom: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-muted); flex-wrap: wrap; }
.timeline-toolbar-left { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.timeline-toolbar-right { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.timeline-legend { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
.timeline-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.timeline-swatch { width: 9px; height: 9px; border-radius: 2px; display: inline-block; }
.timeline-swatch.running { background-image: repeating-linear-gradient(-45deg, rgba(255, 255, 255, 0.32) 0 3px, transparent 3px 6px); }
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
.timeline-label { display: flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; font-size: 12px; color: var(--text-secondary); background: var(--bg-canvas); }
.timeline-label.alt { background: var(--bg-subtle); }
.timeline-label.running { color: var(--status-running-text); }
.timeline-label-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.timeline-tracks { position: relative; flex-shrink: 0; background: var(--bg-canvas); }
.timeline-gridline { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--border-subtle); pointer-events: none; }
.timeline-now-line { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--status-running-text); box-shadow: 0 0 6px rgba(121, 192, 255, 0.65); pointer-events: none; z-index: 2; }
.timeline-row { position: relative; height: 28px; background: var(--bg-canvas); }
.timeline-row.alt { background: var(--bg-subtle); }
.timeline-bar { position: absolute; top: 5px; bottom: 5px; padding: 0; border: 0; border-radius: 3px; cursor: pointer; overflow: hidden; }
.timeline-bar.running { border-right: 2px solid #ffffff; box-shadow: 0 0 8px rgba(56, 139, 253, 0.45); background-image: repeating-linear-gradient(-45deg, rgba(255, 255, 255, 0.24) 0 6px, transparent 6px 12px); background-size: 17px 17px; animation: timeline-stripes 1s linear infinite; }
@keyframes timeline-stripes { from { background-position: 0 0; } to { background-position: 17px 0; } }
@media (prefers-reduced-motion: reduce) { .timeline-bar.running { animation: none; } }
.timeline-bar-segments { display: flex; width: 100%; height: 100%; }
.timeline-bar:hover { outline: 1px solid var(--text-secondary); z-index: 1; }
.timeline-bar.selected { outline: 2px solid #ffffff; z-index: 2; }

.ledger-pane { display: flex; flex-direction: column; height: 100%; overflow: auto; padding: 12px; gap: 10px; }
.pager { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12px; color: var(--text-muted); flex-wrap: wrap; }
.pager-actions { display: inline-flex; align-items: center; gap: 8px; }
.graph-scale-banner { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; padding: 8px 12px; border-radius: 6px; background: var(--bg-surface); border: 1px solid var(--status-verifying-border); color: var(--text-secondary); font-size: 12px; }
.ledger-tabs { display: flex; gap: 6px; }
.ledger-tabs button { background: var(--bg-surface); color: var(--text-secondary); border: 1px solid var(--border-default); border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; }
.ledger-tabs button.on { background: var(--accent); color: #ffffff; border-color: var(--status-running-border); }
.ledger-table { width: 100%; border-collapse: collapse; font-size: 12px; }
.ledger-table th, .ledger-table td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border-subtle); }
.ledger-table th { color: var(--text-muted); font-weight: 600; }
.ledger-table tbody tr.clickable { cursor: pointer; }
.ledger-table tbody tr.clickable:hover { background: var(--bg-surface); }
.ledger-table tbody tr.selected { background: var(--bg-selected-row); }
.truncate { max-width: 340px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.react-flow__controls button { background: var(--bg-surface); color: var(--text-primary); border-color: var(--border-default); }
.flow-pane .react-flow__handle { opacity: 0; pointer-events: none; width: 1px; height: 1px; border: 0; background: transparent; }
.flow-pane .react-flow__node { cursor: pointer; }
.flow-pane .react-flow__edge { pointer-events: none; }
.flow-pane .react-flow__edge-path { stroke-linecap: round; stroke-linejoin: round; }
.flow-pane .react-flow__minimap { background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 6px; }

.setup-pane { display: flex; align-items: flex-start; justify-content: center; height: 100%; overflow: auto; padding: 32px 20px; }
.setup-card { width: min(720px, 100%); background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px; padding: 20px 22px; display: flex; flex-direction: column; gap: 16px; }
.setup-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.setup-head h2 { margin: 0 0 4px; font-size: 18px; }
.setup-sub { margin: 0; font-size: 12px; color: var(--text-muted); }
.setup-kv { font-size: 12px; }
.setup-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding-top: 8px; border-top: 1px solid var(--border-subtle); }
.control-select-label { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: var(--text-muted); margin-right: auto; }
.setup-error { padding: 8px 10px; border-radius: 6px; background: var(--status-failed-bg); border: 1px solid var(--status-failed-border); color: var(--status-failed-text); font-size: 12px; }
.preflight-box { padding: 12px 14px; border-radius: 8px; background: var(--bg-canvas); border: 1px solid var(--border-default); display: flex; flex-direction: column; gap: 10px; font-size: 12px; }
.preflight-head { display: flex; justify-content: space-between; align-items: center; }

.workers-panel { background: var(--bg-surface); border-bottom: 1px solid var(--border-default); padding: 8px 14px; display: flex; flex-direction: column; gap: 8px; }
.workers-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12px; }
.workers-title { display: flex; align-items: center; gap: 8px; color: var(--status-running-text); }
.workers-phase { color: var(--text-secondary); font-weight: 500; }
.workers-detail { color: var(--text-muted); }
.workers-empty { font-size: 12px; color: var(--text-muted); padding: 2px 0; }
.workers-list { display: flex; gap: 8px; overflow-x: auto; padding-bottom: 2px; }
.worker-card { min-width: 210px; max-width: 260px; flex: 0 0 auto; text-align: left; padding: 7px 10px; border-radius: 7px; border: 1px solid var(--status-border); background: var(--status-bg); color: var(--text-primary); cursor: pointer; display: flex; flex-direction: column; gap: 4px; font-size: 11px; }
.worker-card:hover { filter: brightness(1.1); }
.worker-card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.worker-card-meta { display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--text-muted); font-size: 10px; }
.worker-elapsed { color: var(--status-text); font-weight: 600; flex-shrink: 0; }

.inspector-action-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
.section-head-row { display: flex; justify-content: space-between; align-items: center; margin-top: 16px; }
.section-head-row h4 { margin: 0; }
.guidance-add-btn { margin-top: 8px; }
.action-panel { margin: 10px 0 12px; padding: 10px 12px; border-radius: 8px; background: var(--bg-canvas); border: 1px solid var(--border-default); display: flex; flex-direction: column; gap: 8px; }
.action-panel-head { display: flex; justify-content: space-between; align-items: center; font-size: 12px; }
.action-panel-footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
.action-inline-fields { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.form-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--text-muted); }
.retry-impact { display: flex; flex-direction: column; gap: 6px; font-size: 11px; }
.retry-impact-row { display: flex; gap: 6px; flex-wrap: wrap; }
.retry-impact-list { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; color: var(--text-muted); }
.retry-impact-list code { background: var(--bg-elevated); padding: 1px 5px; border-radius: 4px; color: var(--text-secondary); }

.modal-backdrop { position: fixed; inset: 0; z-index: 50; background: rgba(1, 4, 9, 0.76); display: flex; align-items: center; justify-content: center; padding: 20px; }
.code-modal { width: min(1320px, 96vw); height: min(86vh, 900px); background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55); }
.export-modal { width: min(520px, 94vw); background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55); }
.config-modal { width: min(760px, 95vw); max-height: min(86vh, 840px); background: var(--bg-surface); border: 1px solid var(--border-default); border-radius: 10px; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 16px 48px rgba(0, 0, 0, 0.55); }
.config-path-bar { padding: 7px 16px; border-bottom: 1px solid var(--border-subtle); background: var(--bg-subtle); font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.config-modal-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px 16px 18px; font-size: 12px; display: flex; flex-direction: column; gap: 10px; }
.config-json-pre { margin: 0; padding: 12px; border-radius: 6px; background: var(--bg-canvas); border: 1px solid var(--border-default); font-family: var(--font-mono); font-size: 11.5px; line-height: 1.5; color: var(--text-secondary); overflow: auto; white-space: pre; }
.modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--border-default); }
.modal-head h3 { margin: 0; font-size: 15px; }
.modal-title-group { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.modal-meta { font-size: 12px; color: var(--text-muted); }
.modal-actions { display: flex; align-items: center; gap: 8px; }
.modal-body { padding: 16px; display: flex; flex-direction: column; gap: 12px; font-size: 12px; }
.modal-footer { display: flex; justify-content: flex-end; gap: 8px; margin-top: 6px; }
.export-success { padding: 8px 10px; border-radius: 6px; background: var(--status-done-bg); border: 1px solid var(--status-done-border); color: var(--status-done-text); font-size: 12px; }
.code-modal-desc { padding: 8px 16px; border-bottom: 1px solid var(--border-subtle); font-size: 12px; color: var(--text-secondary); background: var(--bg-subtle); }
.code-workbench { flex: 1; min-height: 0; display: flex; }
.code-explorer { width: 256px; flex-shrink: 0; display: flex; flex-direction: column; background: var(--bg-subtle); border-right: 1px solid var(--border-default); min-height: 0; }
.code-explorer-search { padding: 8px; border-bottom: 1px solid var(--border-subtle); }
.code-explorer-search .control-input { width: 100%; }
.code-explorer-scroll { flex: 1; overflow-y: auto; padding: 6px 0 12px; }
.tree-section { margin-bottom: 10px; }
.tree-section-head { display: flex; justify-content: space-between; align-items: center; padding: 4px 10px; font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); }
.tree-row { width: 100%; display: flex; align-items: center; gap: 6px; padding: 4px 10px; border: 0; background: transparent; color: var(--text-secondary); font-size: 12px; text-align: left; cursor: pointer; }
.tree-row:hover { background: var(--bg-elevated); color: var(--text-primary); }
.tree-file { font-family: var(--font-mono); font-size: 11.5px; }
.tree-file.on { background: var(--bg-selected-row); color: var(--text-primary); }
.tree-caret { width: 10px; color: var(--text-muted); flex-shrink: 0; font-size: 10px; }
.tree-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tree-count { font-size: 10px; color: var(--text-muted); }
.tree-empty { padding: 4px 12px; font-size: 11px; color: var(--text-muted); }
.tree-badge { font-family: var(--font-mono); font-size: 10px; font-weight: 700; padding: 0 4px; border-radius: 3px; flex-shrink: 0; }
.tree-badge-A { color: var(--status-done-text); background: var(--status-done-bg); }
.tree-badge-M { color: var(--status-verifying-text); background: var(--status-verifying-bg); }
.tree-badge-D { color: var(--status-failed-text); background: var(--status-failed-bg); }
.tree-badge-P { color: var(--text-muted); background: var(--bg-elevated); }
.code-split { flex: 1; min-width: 0; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; }
.code-col { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-right: 1px solid var(--border-default); }
.code-col:last-child { border-right: 0; }
.code-col-head { display: flex; align-items: center; gap: 8px; padding: 8px 12px; background: var(--bg-canvas); border-bottom: 1px solid var(--border-subtle); font-size: 12px; min-width: 0; }
.code-active-path { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-secondary); font-size: 11.5px; }
.code-mode-seg { flex-shrink: 0; }
.code-scroll { flex: 1; overflow: auto; background: var(--bg-canvas); }
.code-notice { padding: 6px 12px; font-size: 11px; color: var(--status-paused-text); background: var(--status-paused-bg); border-bottom: 1px solid var(--status-paused-border); }
.code-pre { margin: 0; padding: 10px 0; font-family: var(--font-mono); font-size: 12px; line-height: 1.5; }
.code-line { display: flex; padding: 0 12px; white-space: pre; }
.code-ln { width: 44px; flex-shrink: 0; text-align: right; padding-right: 12px; color: var(--text-muted); user-select: none; }
.code-text { flex: 1; min-width: 0; }
.diff-add { background: rgba(46, 160, 67, 0.16); color: var(--status-done-text); }
.diff-del { background: rgba(248, 81, 73, 0.16); color: var(--status-failed-text); }
.diff-hunk { background: rgba(56, 139, 253, 0.14); color: var(--status-running-text); }
.diff-meta { color: var(--text-muted); font-weight: 600; }
.code-empty { display: flex; align-items: center; justify-content: center; flex: 1; padding: 24px; color: var(--text-muted); font-size: 12px; text-align: center; }
.lore-pane { width: 100%; height: 100%; display: flex; flex-direction: column; min-height: 0; }
.lore-canvas { flex: 1; min-height: 0; position: relative; }
.lore-canvas > .flow-pane { position: absolute; inset: 0; }
.lore-header-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 12px; background: var(--bg-surface); border-bottom: 1px solid var(--border-subtle); font-size: 12px; flex-wrap: wrap; }
.lore-breadcrumbs-inline { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.lore-scope-root { color: var(--text-secondary); font-weight: 600; font-size: 12px; }
.lore-crumb-item { display: inline-flex; align-items: center; gap: 6px; }
.lore-crumb-sep { color: var(--text-muted); }
.lore-header-meta { display: flex; align-items: center; gap: 12px; color: var(--text-muted); font-size: 11px; flex-wrap: wrap; }
.lore-legend { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.lore-legend-hint { color: var(--text-muted); font-size: 11px; }

.rf-community-card { width: 100%; height: 100%; padding: 9px 11px; border-radius: 8px; background: var(--bg-surface); border: 1.5px solid var(--border-default); color: var(--text-primary); box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; justify-content: space-between; gap: 5px; transition: border-color 120ms ease, box-shadow 140ms ease, filter 120ms ease; }
.rf-community-card:hover { border-color: var(--text-muted); filter: brightness(1.06); }
.rf-community-cycle { border-color: var(--status-failed-border); box-shadow: inset 3px 0 0 var(--status-failed-border), 0 2px 8px rgba(0, 0, 0, 0.28); }
.rf-community-unit-match { border-color: var(--accent-link); box-shadow: 0 0 0 1.5px rgba(88, 166, 255, 0.45), 0 2px 8px rgba(0, 0, 0, 0.28); }
.rf-community-card.rf-selected { box-shadow: 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }
.rf-community-cycle.rf-selected { box-shadow: inset 3px 0 0 var(--status-failed-border), 0 0 0 2px #ffffff, 0 0 0 5px rgba(88, 166, 255, 0.35); }
.rf-community-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0; font-size: 12px; }
.rf-community-head-right { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
.rf-community-stats { font-size: 11px; color: var(--text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rf-community-footer { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; }

.lore-micro-badge { display: inline-flex; align-items: center; padding: 0 5px; height: 16px; border-radius: 4px; font-size: 9px; font-weight: 700; letter-spacing: 0.04em; line-height: 1; white-space: nowrap; flex-shrink: 0; }
.lore-badge-entry { background: var(--status-running-bg); color: var(--status-running-text); border: 1px solid var(--status-running-border); }
.lore-badge-split { background: var(--status-reviewing-bg); color: var(--status-reviewing-text); border: 1px solid var(--status-reviewing-border); }
.lore-badge-cycle { background: var(--status-failed-bg); color: var(--status-failed-text); border: 1px solid var(--status-failed-border); }

.lore-drill-btn { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px; padding: 0; border-radius: 4px; border: 1px solid var(--border-default); background: var(--bg-elevated); color: var(--text-secondary); cursor: pointer; font-size: 11px; line-height: 1; flex-shrink: 0; }
.lore-drill-btn:hover { background: var(--accent); border-color: var(--status-running-border); color: #ffffff; }

.lore-unit-chip { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 500; background: var(--status-bg); color: var(--status-text); border: 1px solid var(--status-border); cursor: pointer; white-space: nowrap; max-width: 96px; overflow: hidden; text-overflow: ellipsis; }
.lore-unit-chip:hover { filter: brightness(1.16); }
.lore-unit-more { font-size: 10px; color: var(--text-muted); padding: 0 2px; flex-shrink: 0; }
.lore-coverage-tag { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; font-size: 10px; border: 1px solid var(--border-default); color: var(--text-muted); background: var(--bg-elevated); }
.lore-coverage-skipped { border-style: dashed; color: var(--text-muted); }
.lore-coverage-unmapped { border-color: var(--status-paused-border); color: var(--status-paused-text); background: var(--status-paused-bg); }

.chip.on { background: var(--accent); border-color: var(--status-running-border); color: #ffffff; }
.coverage-toolbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.coverage-summary-text { font-size: 11px; color: var(--text-secondary); font-weight: 600; }
.coverage-filter-chips { display: inline-flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.coverage-split { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; background: var(--bg-canvas); }
.coverage-col { display: flex; flex-direction: column; min-width: 0; min-height: 0; border-right: 1px solid var(--border-default); }
.coverage-col:last-child { border-right: 0; }
.coverage-col-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; background: var(--bg-subtle); border-bottom: 1px solid var(--border-subtle); font-size: 11px; color: var(--text-muted); }
.coverage-col-head strong { color: var(--text-secondary); font-size: 12px; }
.coverage-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px 8px; display: flex; flex-direction: column; gap: 5px; }
.coverage-row { padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border-subtle); background: var(--bg-surface); cursor: pointer; transition: border-color 120ms ease, background-color 120ms ease, opacity 120ms ease; }
.coverage-row:hover { border-color: var(--border-default); background: var(--bg-elevated); }
.coverage-row.selected { border-color: var(--accent-link); background: var(--bg-selected-row); box-shadow: inset 3px 0 0 var(--accent-link); }
.coverage-row.highlighted { border-color: rgba(88, 166, 255, 0.55); background: rgba(31, 111, 235, 0.12); }
.coverage-row.out-of-scope { opacity: 0.48; }
.coverage-row.out-of-scope:hover { opacity: 0.85; }
.coverage-row-main { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.coverage-row-top { display: flex; align-items: center; gap: 6px; min-width: 0; }
.coverage-row-spacer { width: 20px; text-align: center; color: var(--text-muted); flex-shrink: 0; }
.coverage-row-title { font-size: 12px; color: var(--text-primary); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
.coverage-row-badges { display: inline-flex; align-items: center; gap: 4px; flex-shrink: 0; }
.coverage-row-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11px; color: var(--text-muted); flex-wrap: wrap; }
.coverage-row-units { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.coverage-unit-root { font-size: 11px; color: var(--text-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 200px; }
.coverage-empty { padding: 24px 12px; text-align: center; color: var(--text-muted); font-size: 12px; }

.community-owner-list { display: flex; flex-direction: column; gap: 8px; }
.community-owner-card { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border-default); background: var(--bg-canvas); display: flex; flex-direction: column; gap: 6px; }
.community-owner-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.community-owner-count { font-size: 11px; color: var(--text-muted); }
.community-owner-files { font-size: 11px; }
.community-muted { color: var(--text-muted); }
.community-dep-list { display: flex; flex-direction: column; gap: 4px; }
.community-dep-row { display: flex; align-items: center; gap: 6px; width: 100%; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--border-subtle); background: var(--bg-canvas); color: var(--text-secondary); font-size: 11.5px; text-align: left; cursor: pointer; }
.community-dep-row:hover { border-color: var(--accent-link); color: var(--text-primary); }
.community-dep-dir { color: var(--text-muted); font-family: var(--font-mono); flex-shrink: 0; }
.community-dep-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.community-dep-weight { font-size: 10px; color: var(--text-muted); flex-shrink: 0; }
.community-symbol-list { font-size: 11px; }

@media (max-width: 720px) {
  .flow-pane .react-flow__minimap { display: none; }
  .coverage-split { grid-template-columns: 1fr; }
}
`;
