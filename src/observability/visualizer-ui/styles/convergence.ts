/**
 * Stage 4/5 convergence workspace, sub-stepper, tables, and fan-out header.
 *
 * @module observability/visualizer-ui/styles/convergence
 */

export const CONVERGENCE_STYLES = `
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
`;
