import type {
  Stage4GateStatus, Stage4InvocationSummary, Stage4ProgressView, Stage4RoundView, Stage4WaveWorkerStatus,
} from '../../progress-types.js';
import { formatStage4RoundPillLabel } from '../convergence-format.js';
import { escapeHtml, formatCompactDuration, formatCostUsd, formatDuration } from '../format.js';

const phaseLabels: Record<Stage4ProgressView['status'], string> = {
  unknown: 'No terminal record', verifying: 'Verifying', resolving: 'Resolving', auditing: 'Cross-unit audit',
  finalizing: 'Finalizing', passed: 'Passed', failed: 'Failed',
};

const workerLabels: Record<Stage4WaveWorkerStatus, string> = {
  running: 'Liveness unknown', interrupted: 'Interrupted', merged: 'Merged', conflicted: 'Conflict',
  regressed: 'Regressed', 'no-edits': 'No edits', failed: 'Failed', completed: 'Completed',
};

function badge(text: string, passed?: boolean): string {
  return `<span class="mini-badge ${passed === undefined ? 'mini-neutral' : passed ? 'mini-ok' : 'mini-fail'}">${escapeHtml(text)}</span>`;
}

function duration(ms?: number): string {
  return ms === undefined ? 'Unknown duration' : escapeHtml(formatCompactDuration(ms));
}

function invocationLink(id?: string): string {
  return id === undefined ? '' : `<button type="button" class="ctrl-btn ctrl-btn-sm" data-open-output="${escapeHtml(id)}">Inspect invocation</button>`;
}

function invocationCard(inv: Stage4InvocationSummary): string {
  return `<div class="stage4-worker-card"><strong>${escapeHtml(inv.role)} #${inv.attempt}</strong> `
    + badge(inv.status === 'running' ? 'Liveness unknown' : inv.status, inv.status === 'ok' ? true : inv.status === 'failed' ? false : undefined)
    + `<div class="card-meta">${escapeHtml(inv.model ?? '')} · ${duration(inv.durationMs)}`
    + (inv.costUsd === undefined ? '' : ` · ${escapeHtml(formatCostUsd(inv.costUsd))}`)
    + `</div>${inv.error ? `<p>${escapeHtml(inv.error)}</p>` : ''}${invocationLink(inv.id)}</div>`;
}

function gateCard(gate: Stage4GateStatus): string {
  const reason = gate.deferralReason;
  return `<div class="stage4-gate-card"><div class="stage4-gate-top"><strong>${escapeHtml(gate.gateName)}</strong>`
    + badge(gate.deferred ? 'Deferred' : gate.passed ? 'Pass' : 'Fail', gate.deferred ? undefined : gate.passed)
    + (gate.decisionKind ? badge('Policy decision') : '')
    + `</div><div class="card-meta">${escapeHtml(gate.scopeId)} · ${escapeHtml(gate.treeOid)} · ${gate.findingCount} findings</div>`
    + (reason ? `<p>${escapeHtml(reason)}</p>` : '')
    + (gate.findings.length ? `<ul>${gate.findings.map(finding =>
      `<li>${escapeHtml(finding.severity)}: ${escapeHtml(finding.message)}`
      + (finding.filePath ? ` · ${escapeHtml(finding.filePath)}${finding.line === undefined ? '' : `:${finding.line}`}` : '')
      + '</li>').join('')}</ul>` : '')
    + (gate.findingCount > gate.findings.length
      ? `<p class="card-meta">Showing ${gate.findings.length} of ${gate.findingCount} findings.</p>`
        + (gate.id ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="gate" data-inspect-id="${escapeHtml(gate.id)}" data-inspect-tab="trace">Inspect findings</button>` : '') : '')
    + '</div>';
}

function formatRound(round: Stage4RoundView): string {
  const wave = round.wave;
  const status = round.passed === undefined ? 'No terminal verification recorded' : round.passed ? 'Verified' : 'Verification failed';
  return `<details class="panel-card collapsible-section" data-details-key="round:${escapeHtml(round.id ?? String(round.round))}"><summary>`
    + `Round ${round.round} · ${escapeHtml(round.scopeId)} · ${badge(status, round.passed)}`
    + (round.superseded ? ` · Superseded (G${round.generation})` : '')
    + `</summary><div class="collapsible-body"><div class="card-meta">${escapeHtml(round.startedAt)} · ${duration(round.verifyDurationMs)}`
    + (round.treeOid ? ` · ${escapeHtml(round.treeOid)}` : '') + '</div>'
    + (round.id ? `<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="round" data-inspect-id="${escapeHtml(round.id)}">Inspect round activity</button>` : '')
    + `<div class="stage4-gates-grid">${round.gates.map(gateCard).join('')}</div>`
    + (round.gateCount !== undefined && round.gateCount > round.gates.length
      ? `<p class="card-meta">Showing ${round.gates.length} of ${round.gateCount} gates. Open round activity for all gates.</p>` : '')
    + (round.resolver ? invocationCard(round.resolver) : '')
    + (wave ? `<h4>Parallel wave · ${wave.promotedCount}/${wave.clusterCount} promoted · ${escapeHtml(wave.mergeStatus)}</h4><div class="stage4-fanout-grid">`
      + wave.workers.map(worker => `<div class="stage4-worker-card"><strong>${escapeHtml(worker.label)}</strong> `
        + badge(workerLabels[worker.status])
        + `<div class="card-meta">${duration(worker.durationMs)} · ${worker.itemCount} findings · ${escapeHtml(worker.targetUnits.join(', '))}</div>`
        + `<div>${escapeHtml(worker.families.join(', '))}</div>${worker.error ? `<p>${escapeHtml(worker.error)}</p>` : ''}`
        + `${invocationLink(worker.invocationId)}</div>`).join('') + '</div>' : '')
    + (round.workPackageBatches ?? []).map(batch => `<h4>Work packages · ${escapeHtml(batch.id ?? String(batch.attempt))}</h4>`
      + (batch.previousId ? `<span class="card-meta">Resumed from ${escapeHtml(batch.previousId)}</span>` : '')
      + '<div class="stage4-fanout-grid">' + batch.workPackages.map(pkg =>
        `<div class="stage4-worker-card"><strong>${escapeHtml(pkg.title)}</strong> ${badge(pkg.status === 'running' ? 'Liveness unknown' : pkg.status)}`
        + `<div class="card-meta">${pkg.index}/${pkg.total} · ${duration(pkg.durationMs)}</div>`
        + `${pkg.error ? `<p>${escapeHtml(pkg.error)}</p>` : ''}${invocationLink(pkg.invocationId)}</div>`).join('') + '</div>').join('')
    + '</div></details>';
}

export function renderStage4PanelContentHtml(
  view: Stage4ProgressView,
  stage: 4 | 5,
  options: { readonly unitFilter?: string; readonly kindFilter?: string } = {},
): string {
  const { openObligations } = view;
  const obligations = openObligations.items?.filter(row =>
    (!options.unitFilter || options.unitFilter === 'all' || options.unitFilter === row.unitId)
    && (!options.kindFilter || options.kindFilter === 'all' || options.kindFilter === row.kind));
  const phase = phaseLabels[view.status] + (view.status === 'resolving' ? ` (Round ${view.currentRound})` : '');
  return '<div class="stage4-head"><div class="stage4-head-left">'
    + `<h2 class="stage4-title">Stage ${stage}: ${stage === 4 ? 'Functional &amp; Oracle Convergence' : 'Parity Audit &amp; Finalization'}</h2>`
    + `<span class="pill" id="stage4-status-pill">${escapeHtml(phase)}</span>`
    + `<span class="pill pill-mono" id="stage4-round-pill">${escapeHtml(formatStage4RoundPillLabel(view))}</span></div>`
    + `<div class="stage4-head-right">Recorded elapsed: ${escapeHtml(formatDuration(view.elapsedMs))} · Estimate: ${escapeHtml(formatCostUsd(view.totalCostUsd))}</div></div>`
    + `<section class="panel-card"><div class="panel-card-head"><span>Latest recorded gates</span>`
    + `<button type="button" class="ctrl-btn ctrl-btn-sm" data-inspect-kind="stage" data-inspect-id="${stage}" data-inspect-tab="trace">Inspect stage activity</button>`
    + '</div>'
    + ((view.latestGateCount ?? 0) > view.latestGates.length
      ? `<p class="muted">Showing ${view.latestGates.length} of ${view.latestGateCount} latest gates.</p>` : '')
    + `<div class="stage4-gates-grid">${view.latestGates.map(gateCard).join('')}</div></section>`
    + (view.rounds.length ? [...view.rounds].reverse().map(formatRound).join('')
      : `<p class="muted">${view.nextRoundCursor ? 'Loading recorded rounds on demand.' : 'No rounds recorded.'}</p>`)
    + (view.finalizationInvocations?.length ? `<section class="panel-card"><h3>Finalization invocations</h3>`
      + ((view.finalizationInvocationCount ?? 0) > view.finalizationInvocations.length
        ? `<p class="muted">Showing ${view.finalizationInvocations.length} of ${view.finalizationInvocationCount} finalization invocations.</p>` : '')
      + `${view.finalizationInvocations.map(invocationCard).join('')}</section>` : '')
    + `<section class="panel-card"><div class="panel-card-head"><span>Open or unverified obligations (${openObligations.total})</span></div>`
    + `<div class="card-meta">${openObligations.byUnit.map(unit => `${escapeHtml(unit.unitId)}: ${unit.count}`).join(' · ')}</div>`
    + (obligations?.length ? `<ul>${obligations.map(row => `<li>${escapeHtml(row.kind)} · ${escapeHtml(row.subject)}</li>`).join('')}</ul>` : '')
    + '</section>';
}
