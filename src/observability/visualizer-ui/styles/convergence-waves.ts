/**
 * Stage 4/5 wave worker cards, lanes, 3-way merge footer, and findings badges.
 *
 * @module observability/visualizer-ui/styles/convergence-waves
 */

export const CONVERGENCE_WAVE_STYLES = `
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

`;
