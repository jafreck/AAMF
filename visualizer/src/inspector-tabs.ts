/**
 * Inspector tab content renderers: overview, trace tree, output stream, and logs.
 *
 * @module visualizer/inspector-tabs
 */

import {
  PALETTE,
  esc,
  fmtCompact,
  fmtCost,
  fmtDuration,
  fmtInvocationCost,
  fmtInvocationUsage,
  fmtTimeShort,
  statusBadgeClass,
  trunc,
} from './dom.js';
import { getActiveGraphLayout } from './state.js';
import type { EntityInspectionPayload, TaskGraphNode, VisualizerState } from './types.js';

export function computeDisplayedOutput(
  state: VisualizerState,
  d: Pick<EntityInspectionPayload, 'outputFormatted' | 'outputRaw'>,
  filterText?: string,
): string {
  const rawText = state.outputFormatted
    ? d.outputFormatted || d.outputRaw || ''
    : d.outputRaw || d.outputFormatted || '';
  const needle = String(filterText ?? state.outputSearch).trim().toLowerCase();
  if (!needle) return rawText;
  return rawText
    .split('\n')
    .filter((line) => line.toLowerCase().includes(needle))
    .join('\n');
}

export function renderBreakdownBarHtml(
  items: readonly {
    readonly label: string;
    readonly count: number;
    readonly durationMs: number;
    readonly costUsd: number;
  }[],
  detailsKey?: string,
): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  const totalMs = items.reduce((acc, x) => acc + (x.durationMs || 0), 0);
  if (totalMs <= 0) return '';
  const segs = items
    .map((it, idx) => {
      const w = Math.max(1, Math.round(((it.durationMs || 0) / totalMs) * 100));
      const color = PALETTE[idx % PALETTE.length] ?? '#38bdf8';
      return `<div class="stacked-seg" style="width:${w}%;background:${color}" title="${esc(`${it.label}: ${fmtCompact(it.durationMs)}`)}"></div>`;
    })
    .join('');
  const rows = items
    .map((it, idx) => {
      const color = PALETTE[idx % PALETTE.length] ?? '#38bdf8';
      return (
        `<div class="breakdown-row"><span><span class="breakdown-swatch" style="background:${color}"></span>${esc(it.label)} (${it.count})</span>`
        + `<span class="mono muted">${esc(fmtCompact(it.durationMs))}${it.costUsd > 0 ? ` · ${esc(fmtCost(it.costUsd))}` : ''}</span></div>`
      );
    })
    .join('');
  const keyAttr = detailsKey ? ` data-details-key="${esc(detailsKey)}"` : '';
  return (
    `<details class="collapsible-section"${keyAttr} open><summary>Time &amp; Estimated Cost Breakdown</summary><div class="collapsible-body">`
    + `<div class="stacked-bar">${segs}</div><div class="breakdown-legend">${rows}</div></div></details>`
  );
}

export function renderInspectorOverview(
  state: VisualizerState,
  d: EntityInspectionPayload,
): string {
  const sum = (d.summary ?? {}) as Record<string, unknown>;
  const parts: string[] = [];
  if (d.kind === 'unit') {
    parts.push(
      `<button type="button" class="ctrl-btn ctrl-btn-primary" data-drill-unit="${esc(d.id)}">Open Unit Tasks →</button>`,
    );
  }

  const metrics: [string, string][] = [];
  if (d.assurance === null) {
    parts.push('<p class="muted">No recorded assurance verdict.</p>');
  } else if (d.assurance) {
    const { assuranceLevel, assuranceReasons, obligationClosed, treeOid, sourceRevision } = d.assurance;
    metrics.push(['Assurance', assuranceLevel], ['Obligation closure', obligationClosed ? 'Closed' : 'Not closed'],
      ['Assessed tree', treeOid], ['Evidence revision', String(sourceRevision)]);
    if (assuranceReasons.length > 0) {
      parts.push(`<ul>${assuranceReasons.map(reason => `<li>${esc(reason)}</li>`).join('')}</ul>`);
    }
  }
  const activeMs =
    typeof sum.activeWallMs === 'number'
      ? sum.activeWallMs
      : typeof sum.activeDurationMs === 'number'
        ? sum.activeDurationMs
        : typeof sum.durationMs === 'number'
          ? sum.durationMs
          : undefined;
  if (activeMs !== undefined) metrics.push(['Active Time', fmtDuration(activeMs)]);
  if (typeof sum.computeMs === 'number' && sum.computeMs > 0) {
    metrics.push(['Compute Time', fmtCompact(sum.computeMs)]);
  }
  if (typeof sum.gateMs === 'number' && sum.gateMs > 0) {
    metrics.push(['Gate Time', fmtCompact(sum.gateMs)]);
  }
  if (typeof sum.costUsd === 'number') {
    metrics.push([
      'Estimated cost',
      d.kind === 'invocation'
        ? fmtInvocationCost({
            costUsd: sum.costUsd,
            ...(typeof sum.usageStatus === 'string' ? { usageStatus: sum.usageStatus } : {}),
            ...(typeof sum.pending === 'boolean' ? { pending: sum.pending } : {}),
            ...(d.status !== undefined ? { status: d.status } : {}),
          })
        : fmtCost(sum.costUsd),
    ]);
  }
  if (typeof sum.invocations === 'number' || typeof sum.invocations === 'string') {
    metrics.push(['Invocations', String(sum.invocations)]);
  }
  if (typeof sum.attempts === 'number' || typeof sum.attempts === 'string') {
    metrics.push(['Attempts', String(sum.attempts)]);
  }
  if (typeof sum.model === 'string' && sum.model) {
    const metered = Array.isArray(sum.meteredModels) ? (sum.meteredModels as string[]) : [];
    metrics.push(['Model', metered.length > 0 ? metered.join(', ') : sum.model]);
  }
  if (typeof sum.requestedModel === 'string' && sum.requestedModel !== sum.model) {
    metrics.push(['Requested model', sum.requestedModel]);
  }
  if (d.kind === 'invocation' && typeof sum.inputTokens === 'number') {
    metrics.push([
      'Metering',
      fmtInvocationUsage({
        inputTokens: sum.inputTokens,
        ...(typeof sum.cachedTokens === 'number' ? { cachedTokens: sum.cachedTokens } : {}),
        ...(typeof sum.cacheWriteTokens === 'number'
          ? { cacheWriteTokens: sum.cacheWriteTokens }
          : {}),
        ...(typeof sum.outputTokens === 'number' ? { outputTokens: sum.outputTokens } : {}),
        ...(typeof sum.usageStatus === 'string' ? { usageStatus: sum.usageStatus } : {}),
        ...(d.status !== undefined ? { status: d.status } : {}),
      }),
    ]);
  }
  if (typeof sum.waitReason === 'string' && sum.waitReason) {
    metrics.push(['Schedule', sum.waitReason]);
  }
  if (d.kind === 'safe-point' && d.safePoint) {
    metrics.push(['Generation', String(d.safePoint.generation)]);
    metrics.push(['Commit', (d.safePoint.commitOid ?? '').slice(0, 12)]);
    metrics.push(['Tree', (d.safePoint.treeOid ?? '').slice(0, 12)]);
  }
  if (d.kind === 'session' && d.session) {
    metrics.push(['Command', d.session.command]);
    metrics.push(['PID', String(d.session.pid)]);
    metrics.push(['Host', d.session.hostname]);
    metrics.push(['Started', fmtTimeShort(d.session.startedAt)]);
    if (d.session.endedAt) metrics.push(['Ended', fmtTimeShort(d.session.endedAt)]);
    if (d.session.interruptedAt) metrics.push(['Interruption recorded', fmtTimeShort(d.session.interruptedAt)]);
    if (d.session.previousSessionId) metrics.push(['Prior owner', d.session.previousSessionId]);
    if (d.session.configuration) {
      metrics.push(['Agent runtime', d.session.configuration.agentRuntime ?? 'Unavailable']);
      metrics.push(['Configured workers', String(d.session.configuration.maxWorkers)]);
      metrics.push(['Configured round cap', String(d.session.configuration.maxConvergenceRounds)]);
    }
  }
  if (metrics.length > 0) {
    parts.push(
      '<div class="metrics-grid">'
        + metrics
          .map(
            ([k, v]) =>
              `<div class="metric-box"><div class="metric-box-label">${esc(k)}</div><div class="metric-box-val">${esc(v)}</div></div>`,
          )
          .join('')
        + '</div>',
    );
  }

  if (typeof sum.lastError === 'string' && sum.lastError) {
    parts.push(
      `<div class="finding-row sev-critical"><strong>Last Error:</strong> ${esc(sum.lastError)}</div>`,
    );
  }

  const entityKey = `insp:${d.kind}:${d.id}`;

  if (Array.isArray(d.breakdown) && d.breakdown.length > 0) {
    parts.push(renderBreakdownBarHtml(d.breakdown, `${entityKey}:breakdown`));
  }

  if (d.kind === 'unit' || d.kind === 'task') {
    const layout =
      d.kind === 'unit'
        ? state.current.unitLayout
        : state.graphScope === 'unit-tasks'
          ? getActiveGraphLayout(state)
          : state.current.taskLayout;
    const node =
      (layout?.nodes ?? []).find((n) => n.id === d.id)
      ?? (d.kind === 'task'
        ? (state.current.taskLayout?.nodes ?? []).find((n) => n.id === d.id)
        : undefined);
    if (node) {
      const deps = node.dependsOn ?? [];
      const depnts = node.dependents ?? [];
      const taskNode = node as TaskGraphNode;
      const extDeps = taskNode.externalDependsOn ?? [];
      const extDepnts = taskNode.externalDependents ?? [];
      const depKind = d.kind === 'unit' ? 'unit' : 'task';
      if (deps.length || extDeps.length || depnts.length || extDepnts.length) {
        parts.push(
          `<details class="collapsible-section" data-details-key="${esc(`${entityKey}:deps`)}" open><summary>Dependencies</summary><div class="collapsible-body">`
            + (deps.length
              ? `<div class="card-meta">Depends on (${deps.length})</div><div class="chip-list">${deps.map((x) => `<button type="button" class="dep-chip" data-inspect-kind="${depKind}" data-inspect-id="${esc(x)}">← ${esc(x)}</button>`).join('')}</div>`
              : '')
            + (extDeps.length
              ? `<div class="card-meta">External prerequisites (${extDeps.length})</div><div class="chip-list">${extDeps.map((x) => `<button type="button" class="dep-chip dep-chip-ext" data-inspect-kind="task" data-inspect-id="${esc(x)}">⤝ ${esc(x)}</button>`).join('')}</div>`
              : '')
            + (depnts.length
              ? `<div class="card-meta">Dependents (${depnts.length})</div><div class="chip-list">${depnts.map((x) => `<button type="button" class="dep-chip" data-inspect-kind="${depKind}" data-inspect-id="${esc(x)}">→ ${esc(x)}</button>`).join('')}</div>`
              : '')
            + (extDepnts.length
              ? `<div class="card-meta">External dependents (${extDepnts.length})</div><div class="chip-list">${extDepnts.map((x) => `<button type="button" class="dep-chip dep-chip-ext" data-inspect-kind="task" data-inspect-id="${esc(x)}">⤞ ${esc(x)}</button>`).join('')}</div>`
              : '')
            + '</div></details>',
        );
      }
    }
  }

  if (d.plan) {
    const p = d.plan;
    parts.push(
      `<details class="collapsible-section" data-details-key="${esc(`${entityKey}:plan`)}" open><summary>Plan Metadata</summary><div class="collapsible-body">`
        + (p.description ? `<div>${esc(p.description)}</div>` : '')
        + (p.sourceFiles.length
          ? `<div class="card-meta">Source files: ${esc(p.sourceFiles.join(', '))}</div>`
          : '')
        + (p.ownedPaths.length
          ? `<div class="card-meta">Owned paths: ${esc(p.ownedPaths.join(', '))}</div>`
          : '')
        + (p.acceptanceCriteria.length
          ? `<div class="card-meta">Acceptance:</div>${p.acceptanceCriteria.map((c) => `<div class="finding-row sev-minor">${esc(c)}</div>`).join('')}`
          : '')
        + '</div></details>',
    );
  }

  if (Array.isArray(d.tasks) && d.tasks.length > 0) {
    parts.push(
      `<details class="collapsible-section" data-details-key="${esc(`${entityKey}:tasks`)}" open><summary>Unit Tasks (${d.tasks.length})</summary><div class="collapsible-body">`
        + d.tasks
          .map(
            (t) =>
              `<div class="breakdown-row"><button type="button" class="crumb-link" data-inspect-kind="task" data-inspect-id="${esc(t.taskId)}">${esc(trunc(t.name || t.taskId, 28))}</button>`
              + `<span><span class="mini-badge ${statusBadgeClass(t.status)}">${esc(t.status)}${t.wipCompleted ? ' · WIP' : ''}</span></span></div>`,
          )
          .join('')
        + '</div></details>',
    );
  }

  if (Array.isArray(d.obligations) && d.obligations.length > 0) {
    parts.push(
      `<details class="collapsible-section" data-details-key="${esc(`${entityKey}:obligations`)}"><summary>Obligations (${d.obligations.length})</summary><div class="collapsible-body">`
        + d.obligations
          .map(
            (ob) =>
              `<div class="finding-row sev-major"><strong>[${esc(ob.kind)} · ${esc(ob.status)}]</strong> ${esc(ob.subject)}</div>`,
          )
          .join('')
        + '</div></details>',
    );
  }



  return parts.join('') || '<div class="muted">No overview details available.</div>';
}

export function renderInspectorTrace(
  state: VisualizerState,
  d: EntityInspectionPayload,
): string {
  const gen = state.current.snapshot.generation || d.currentGeneration || 0;
  const priorToggle =
    gen > 0
      ? `<label class="card-meta" style="display:flex;align-items:center;gap:6px;cursor:pointer"><input type="checkbox" id="toggle-prior-gen"${state.includePriorGenerations ? ' checked' : ''} /> Include Prior Generations (current Gen ${gen})</label>`
      : '';
  const gateMap = new Map(
    (d.gates ?? []).flatMap(g => g.id === undefined ? [] : [[g.id, g] as const]),
  );
  const attMap = new Map((d.attempts ?? []).map((a) => [a.attemptId, a]));

  const raw = Array.isArray(d.trace) ? d.trace : [];
  if (raw.length === 0) {
    return `${priorToggle}<div class="muted">No trace events recorded yet.</div>`;
  }

  const kindTag: Readonly<Record<string, string>> = {
    invocation: 'INV',
    attempt: 'ATT',
    gate: 'GATE',
    span: 'SPAN',
  };
  const canParent = (kind: (typeof raw)[number]['kind']) => kind === 'span' || kind === 'attempt';
  const presentIds = new Set(raw.filter(it => canParent(it.kind)).map(it => it.id));
  const childrenByParent = new Map<string, (typeof raw)[number][]>();
  const topLevel: (typeof raw)[number][] = [];
  for (const it of raw) {
    if (it.parentSpanId && presentIds.has(it.parentSpanId)) {
      const kids = childrenByParent.get(it.parentSpanId) ?? [];
      kids.push(it);
      childrenByParent.set(it.parentSpanId, kids);
    } else {
      topLevel.push(it);
    }
  }
  const ordered: { item: (typeof raw)[number]; isChild: boolean }[] = [];
  const visited = new Set<string>();
  function appendWithChildren(it: (typeof raw)[number], isChild: boolean): void {
    const key = JSON.stringify([it.kind, it.id]);
    if (visited.has(key)) return;
    visited.add(key);
    ordered.push({ item: it, isChild });
    const kids = canParent(it.kind) ? childrenByParent.get(it.id) : undefined;
    if (kids) {
      for (const kid of kids) appendWithChildren(kid, true);
    }
  }
  for (let i = topLevel.length - 1; i >= 0; i -= 1) {
    const item = topLevel[i];
    if (item) appendWithChildren(item, false);
  }

  const rows = ordered
    .map(({ item: it, isChild }) => {
      const meta: string[] = [];
      if (it.durationMs != null && it.durationMs > 0) meta.push(fmtCompact(it.durationMs));
      if (it.costUsd != null && it.costUsd > 0) meta.push(fmtCost(it.costUsd));
      if (it.generation != null) meta.push(`G${it.generation}`);
      if (it.sessionId) meta.push(`ses:${it.sessionId.slice(0, 6)}`);
      const streamTargetId = it.invocationId || (it.kind === 'invocation' ? it.id : '');
      const streamBtn = streamTargetId
        ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${esc(streamTargetId)}">Stream Output →</button>`
        : '';
      let extra = '';
      const traceKeyBase = `insp:${d.kind}:${d.id}:trace:${it.id || `${it.timestamp}:${it.title}`}`;
      if (it.kind === 'gate') {
        const g = gateMap.get(it.id);
        if (g && g.findings && g.findings.length > 0) {
          const total = g.findingCount ?? g.findings.length;
          const part = total > g.findings.length
            ? `<div class="card-meta">Showing ${g.findings.length} of ${total} findings</div>` : '';
          const openGate = total > g.findings.length && d.kind !== 'gate' && g.id
            ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="gate" data-inspect-id="${esc(g.id)}" data-inspect-tab="trace">Inspect findings</button>` : '';
          extra =
            `<details class="collapsible-section"${d.kind === 'gate' ? ' open' : ''} data-details-key="${esc(`${traceKeyBase}:gate`)}"><summary>Findings (${total})</summary><div class="collapsible-body">`
            + part + openGate
            + g.findings
              .map(
                (f) =>
                  `<div class="finding-row sev-${esc(f.severity)}"><strong>[${esc(f.severity)}]</strong> ${esc(f.message)}</div>`,
              )
              .join('')
            + '</div></details>';
        }
      } else if (it.kind === 'attempt') {
        const a = attMap.get(it.id);
        if (a && (a.commandOutput || (a.findings && a.findings.length > 0))) {
          extra =
            `<details class="collapsible-section" data-details-key="${esc(`${traceKeyBase}:att`)}"><summary>Attempt Output &amp; Findings</summary><div class="collapsible-body">`
            + (a.findings ?? [])
              .map((f) => `<div class="finding-row sev-${esc(f.severity)}">${esc(f.message)}</div>`)
              .join('')
            + (a.commandOutput
              ? `<pre class="output-pre" style="max-height:160px">${esc(a.commandOutput)}</pre>`
              : '')
            + '</div></details>';
        }
      }
      const taskChip =
        it.taskId && !(d.kind === 'task' && d.id === it.taskId)
          ? `<button type="button" class="trace-task-chip" data-inspect-kind="task" data-inspect-id="${esc(it.taskId)}" title="Inspect task ${esc(it.taskId)}">${esc(it.taskId)}</button>`
          : '';
      return (
        `<div class="trace-item${isChild ? ' trace-item-child' : ''}">`
        + `<div class="trace-item-head"><span class="trace-item-title"><span class="trace-kind">${esc(kindTag[it.kind] ?? it.kind)}</span><strong>${esc(it.title)}</strong>${taskChip}</span>`
        + `<span class="mini-badge ${statusBadgeClass(it.status)}">${esc(it.status)}</span></div>`
        + (it.subtitle ? `<div class="card-meta">${esc(it.subtitle)}</div>` : '')
        + `<div class="trace-item-head"><span class="card-meta">${esc(fmtTimeShort(it.timestamp))}${meta.length ? ` · ${esc(meta.join(' · '))}` : ''}</span>${streamBtn}</div>`
        + extra
        + '</div>'
      );
    })
    .join('');
  return priorToggle + rows;
}

export function renderInspectorOutput(
  state: VisualizerState,
  d: EntityInspectionPayload,
): string {
  const invs = Array.isArray(d.invocations) ? d.invocations : [];
  const activeInvId = state.selectedInvocationId ?? d.selectedInvocationId;
  const selector =
    invs.length > 1
      ? '<select class="ctrl-select" id="insp-inv-select">'
        + invs
          .map(
            (inv) =>
              `<option value="${esc(inv.id)}"${inv.id === activeInvId ? ' selected' : ''}>${esc(`${inv.role} #${inv.attempt} (${inv.status}) · est. ${fmtInvocationCost(inv)}`)}</option>`,
          )
          .join('')
        + '</select>'
      : '';

  const rawText = state.outputFormatted
    ? d.outputFormatted || d.outputRaw || ''
    : d.outputRaw || d.outputFormatted || '';
  const displayed = computeDisplayedOutput(state, d, state.outputSearch);
  const selected = invs.find((inv) => inv.id === activeInvId) ?? invs[0];

  return (
    (selected ? `<div class="card-meta">${esc(fmtInvocationUsage(selected))}</div>` : '')
    + '<div class="output-toolbar">'
    + selector
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${state.outputFormatted ? ' active' : ''}" id="insp-fmt-btn">Formatted</button>`
    + `<button type="button" class="ctrl-btn ctrl-btn-sm${!state.outputFormatted ? ' active' : ''}" id="insp-raw-btn">Raw</button>`
    + `<input type="search" class="ctrl-input" id="insp-out-search" placeholder="Filter output…" value="${esc(state.outputSearch)}" style="flex:1;min-width:110px" />`
    + `<label class="card-meta" style="display:inline-flex;align-items:center;gap:4px;cursor:pointer"><input type="checkbox" id="insp-follow-tail"${state.outputFollowTail ? ' checked' : ''} /> Follow</label>`
    + '</div>'
    + (d.evidenceState === 'not-included' ? '<div class="card-meta">Raw evidence not included in this export.</div>'
      : d.evidenceState === 'unavailable' ? '<div class="card-meta">Recorded transcript file is unavailable.</div>'
        : d.evidenceState === 'unreadable' ? '<div class="card-meta">Recorded transcript file is unreadable.</div>'
          : d.evidenceState === 'available' ? '<div class="card-meta">Invocation transcript file tail.</div>' : '')
    + (d.outputTruncated
      ? '<div class="card-meta">Showing latest 64 KB tail of agent output.</div>'
      : '')
    + (rawText
      ? `<pre class="output-pre" id="insp-output-pre">${esc(displayed)}</pre>`
      : d.evidenceState === 'not-included' ? '' : '<div class="muted">No transcript content in this tail.</div>')
  );
}

export function renderInspectorLogs(
  state: VisualizerState,
  d: EntityInspectionPayload,
): string {
  const allLogs = Array.isArray(d.logs) ? d.logs : [];
  const filtered = state.logsWarnErrorOnly
    ? allLogs.filter((l) => l.level === 'warn' || l.level === 'error')
    : allLogs;
  const search = d.diagnosticSearch;
  const evidenceNote = d.evidenceState === 'not-included' ? 'Migration logs were not included in this export.'
    : search?.state === 'unreadable' ? 'Retained diagnostics could not be read completely.'
      : search?.state === 'absent' ? 'No retained migration log file is available.'
        : search ? `Searched ${search.bytesRead.toLocaleString()} of up to ${search.byteLimit.toLocaleString()} bytes across the retained segments.`
          + (search.completeWithinRetention && !search.limited ? '' : ' Results are limited.')
          : 'No diagnostic lookup for this entity.';
  const head =
    '<div class="output-toolbar">'
    + `<label class="card-meta" style="display:inline-flex;align-items:center;gap:5px;cursor:pointer"><input type="checkbox" id="insp-logs-warn"${state.logsWarnErrorOnly ? ' checked' : ''} /> Warn / Error only (${allLogs.length} total)</label>`
    + `</div><div class="card-meta">${esc(evidenceNote)}</div>`;
  if (filtered.length === 0) {
    return `${head}<div class="muted">No matching entries in the searched evidence.</div>`;
  }
  return (
    head
    + [...filtered]
      .reverse()
      .map(
        (l) =>
          `<div class="log-row log-level-${esc(l.level)}">`
          + `<div class="trace-item-head"><span class="card-meta">${esc(fmtTimeShort(l.timestamp))} · ${esc(l.source)}</span>`
          + `<span class="mini-badge ${statusBadgeClass(l.level)}">${esc(l.level)}</span></div>`
          + `<div>${esc(l.message)}</div></div>`,
      )
      .join('')
  );
}
