import type { ConfigSummary, DashboardSnapshot } from '../../model.ts';
import { formatCompactCount, formatCost, formatOracleStatus, shortCommit } from '../format.ts';
import { AddGuidanceForm } from '../InspectorControls.tsx';
import { DiagnosticsBox, GuidanceList, InspectorShell } from '../inspector-primitives.tsx';
import type { Selection } from '../selection.ts';
import type { InspectorActions } from './types.ts';

export function RunOverviewInspector({
  snapshot,
  config,
  actions,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly config?: ConfigSummary | null;
  readonly actions?: InspectorActions;
  readonly onSelect: (selection: Selection) => void;
}) {
  const skipped = snapshot.run?.skippedSources ?? [];
  const activeGuidance = snapshot.guidance.filter(g => g.active);
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;
  return (
    <InspectorShell title="Run Overview">
      <div className="kv tabular-nums">
        <span>Status</span><strong>{snapshot.run?.status ?? snapshot.availability}</strong>
        <span>Live</span><strong>{snapshot.live.active ? (snapshot.live.phase ?? 'active') : 'idle'}</strong>
        {snapshot.live.detail ? (
          <>
            <span>Activity</span><span>{snapshot.live.detail}</span>
          </>
        ) : null}
        <span>Setup</span>
        <span>
          <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'setup' })}>
            <span className="pill" data-status={snapshot.setup.status}>{snapshot.setup.status}</span>
          </button>
        </span>
        <span>Finalization</span>
        <span>
          <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'finalization' })}>
            <span className="pill" data-status={snapshot.finalization.status}>{snapshot.finalization.status}</span>
          </button>
        </span>
        {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
          <>
            <span>Oracle</span>
            <span>
              <button type="button" className="pill-btn" onClick={() => onSelect({ kind: 'finalization' })}>
                <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                  ◆ {formatOracleStatus(snapshot.finalization.oracleStatus)}
                </span>
              </button>
            </span>
          </>
        ) : null}
        <span>Head</span><code>{shortCommit(snapshot.run?.headCommit, 12)}</code>
        <span>Checkpoints</span><strong>{snapshot.checkpoints.length}</strong>
        <span>Active Guidance</span><strong>{activeGuidance.length}</strong>
        <span>Calls</span><strong>{snapshot.totals.calls}</strong>
        <span>Tokens</span>
        <strong title={`Input ${snapshot.totals.inputTokens.toLocaleString()} · Output ${snapshot.totals.outputTokens.toLocaleString()} · Cache R ${snapshot.totals.cacheRead.toLocaleString()} / W ${snapshot.totals.cacheWrite.toLocaleString()}`}>
          {formatCompactCount(totalTokens)}
        </strong>
        <span>Cost</span><strong>{formatCost(snapshot.totals.cost)}</strong>
      </div>
      <DiagnosticsBox title="Run Error" text={snapshot.run?.error ?? null} />
      {config ? (
        <>
          <div className="section-head-row">
            <h4>Repository Config</h4>
            {actions?.onOpenConfig ? (
              <button type="button" className="inspector-action" onClick={actions.onOpenConfig}>
                View Full Config
              </button>
            ) : null}
          </div>
          <div className="kv tabular-nums">
            <span>Source</span><code>{config.sourcePath}</code>
            <span>Target</span><code>{config.targetPath}</code>
            <span>Languages</span><span>{config.sourceLanguages.join(', ')} → {config.targetLanguage}</span>
            <span>Runtime</span><code>{config.runtime}</code>
            <span>Concurrency</span><span>{config.concurrency}</span>
            <span>Checks</span><span>lint: {config.lintMode} · review: {config.reviewMode}</span>
          </div>
        </>
      ) : null}
      {snapshot.run?.architecture ? (
        <>
          <h4>Architecture</h4>
          <p className="prose">{snapshot.run.architecture}</p>
        </>
      ) : null}
      {snapshot.checkpoints.length ? (
        <>
          <div className="section-head-row">
            <h4>Checkpoints</h4>
            {actions?.canExport ? (
              <button type="button" className="inspector-action" onClick={actions.onOpenExport}>Export</button>
            ) : null}
          </div>
          <ul className="compact-list">
            {snapshot.checkpoints.map(cp => (
              <li key={cp.name}>
                <code>{cp.name}</code> ({shortCommit(cp.commit, 7)})
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {skipped.length ? (
        <>
          <h4>Skipped Sources ({skipped.length})</h4>
          <ul className="compact-list">
            {skipped.slice(0, 100).map(item => (
              <li key={item.path}>
                <code>{item.path}</code> - {item.reason}
              </li>
            ))}
            {skipped.length > 100 ? (
              <li className="modal-meta">...and {skipped.length - 100} more skipped files</li>
            ) : null}
          </ul>
        </>
      ) : null}
      <GuidanceList guidance={activeGuidance} showScope />
      {actions?.canMutate && snapshot.run ? (
        <AddGuidanceForm scope="global" targetId={null} onAdd={actions.onAddGuidance} />
      ) : null}
    </InspectorShell>
  );
}
