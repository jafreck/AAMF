import { useMemo, useState } from 'react';
import type { Stop } from '../../contracts.ts';
import type { ControlStateResponse, DashboardSnapshot } from '../model.ts';
import type { ActiveBannerError } from './banner.ts';
import { formatCompactCount, formatCost, formatOracleStatus } from './format.ts';
import { computeRunTelemetry, formatElapsed } from './stages.ts';

const resumableRunStatuses = new Set(['init', 'planned', 'scaffolded', 'paused', 'failed', 'cancelled']);

const resumeStops: readonly { readonly value: Stop; readonly label: string }[] = [
  { value: 'final', label: 'until final' },
  { value: 'skeleton', label: 'until skeleton' },
  { value: 'plan', label: 'until plan' },
];

export interface TopbarProps {
  readonly snapshot: DashboardSnapshot;
  readonly control: ControlStateResponse;
  readonly hasRun: boolean;
  readonly isRunning: boolean;
  readonly canMutate: boolean;
  readonly canExport: boolean;
  readonly activeWorkerCount: number;
  readonly nowMs: number;
  readonly workersOpen: boolean;
  readonly controlBusy: boolean;
  readonly bannerError: ActiveBannerError | null;
  readonly onSelectFinalization: () => void;
  readonly onToggleWorkers: () => void;
  readonly onCancel: () => Promise<void>;
  readonly onResume: (until: Stop) => Promise<void>;
  readonly onOpenConfig: () => void;
  readonly onOpenExport: () => void;
  readonly onDismissError: () => void;
  readonly onViewIndexCoverage: () => void;
}

export function Topbar({
  snapshot,
  control,
  hasRun,
  isRunning,
  canMutate,
  canExport,
  activeWorkerCount,
  nowMs,
  workersOpen,
  controlBusy,
  bannerError,
  onSelectFinalization,
  onToggleWorkers,
  onCancel,
  onResume,
  onOpenConfig,
  onOpenExport,
  onDismissError,
  onViewIndexCoverage,
}: TopbarProps) {
  const [resumeUntil, setResumeUntil] = useState<Stop>('final');
  const canResume = hasRun && canMutate && resumableRunStatuses.has(snapshot.run?.status ?? '');
  const externalCliRunning = snapshot.live.active && !control.status.managedActive;
  const telemetry = useMemo(() => computeRunTelemetry(snapshot, nowMs), [snapshot, nowMs]);
  const unitsDone = useMemo(() => snapshot.units.filter(u => u.status === 'done').length, [snapshot.units]);
  const tasksDone = useMemo(() => snapshot.tasks.filter(t => t.status === 'done').length, [snapshot.tasks]);
  const jitPendingUnits = useMemo(() => snapshot.units.filter(u => u.jitPending).length, [snapshot.units]);
  const totalTokens = snapshot.totals.inputTokens + snapshot.totals.outputTokens;

  return (
    <>
      <header className="topbar">
        <div className="topbar-row">
          <div className="brand">
            <strong>RewriteAlmostAnything</strong>
            <span className="brand-name">{snapshot.run?.name ?? control.config?.name ?? 'Migration'}</span>
            <span className={`live-dot ${isRunning ? 'on' : ''}`}>
              {isRunning ? <span className="status-dot" aria-hidden="true" /> : null}
              {snapshot.live.active
                ? (snapshot.live.phase ?? 'running')
                : control.status.managedActive
                  ? (control.status.activeAction ?? 'running')
                  : (snapshot.run?.status ?? (control.config && control.status.writable ? 'ready' : snapshot.availability))}
            </span>
            {snapshot.live.active && snapshot.live.detail ? (
              <span className="live-detail" title={snapshot.live.detail}>{snapshot.live.detail}</span>
            ) : null}
          </div>

          <div className="metrics tabular-nums">
            {hasRun ? (
              <>
                <span>Units <strong>{unitsDone}/{snapshot.units.length}</strong></span>
                <span>Tasks <strong>{tasksDone}/{snapshot.tasks.length}</strong></span>
                {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
                  <button type="button" className="pill-btn" onClick={onSelectFinalization}>
                    <span className="pill" data-status={snapshot.finalization.oracleStatus}>
                      ◆ oracle {formatOracleStatus(snapshot.finalization.oracleStatus)}
                    </span>
                  </button>
                ) : null}
                {activeWorkerCount > 0 ? (
                  <button
                    type="button"
                    className={`pill-btn workers-toggle${workersOpen ? ' on' : ''}`}
                    onClick={onToggleWorkers}
                  >
                    <span className="pill" data-status="running">
                      <span className="status-dot" aria-hidden="true" /> Workers {activeWorkerCount}
                    </span>
                  </button>
                ) : null}
                <span title="Total run elapsed time">
                  Elapsed <strong>{formatElapsed(telemetry.elapsedMs)}</strong>
                </span>
                <span
                  title={`Input ${snapshot.totals.inputTokens.toLocaleString()} · Output ${snapshot.totals.outputTokens.toLocaleString()} · Cache R ${snapshot.totals.cacheRead.toLocaleString()} / W ${snapshot.totals.cacheWrite.toLocaleString()}`}
                >
                  Tokens <strong>{formatCompactCount(totalTokens)}</strong>
                </span>
                <span>
                  Cost <strong>{formatCost(snapshot.totals.cost)}</strong>
                  {telemetry.burnRatePerMin !== null ? (
                    <span className="burn-rate"> (${telemetry.burnRatePerMin.toFixed(3)}/m)</span>
                  ) : null}
                </span>
              </>
            ) : null}

            <div className="topbar-controls">
              {control.status.managedActive ? (
                <button
                  type="button"
                  className="btn-danger"
                  disabled={controlBusy}
                  onClick={() => void onCancel()}
                >
                  Stop
                </button>
              ) : externalCliRunning ? (
                <span className="pill" data-status="running">CLI session active</span>
              ) : null}

              {canResume ? (
                <div className="resume-group">
                  <select
                    className="control-select control-select-compact"
                    aria-label="Resume until"
                    value={resumeUntil}
                    onChange={e => {
                      const matched = resumeStops.find(opt => opt.value === e.target.value);
                      if (matched) setResumeUntil(matched.value);
                    }}
                  >
                    {resumeStops.map(opt => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={controlBusy}
                    onClick={() => void onResume(resumeUntil)}
                  >
                    Resume
                  </button>
                </div>
              ) : null}

              {control.config ? (
                <button type="button" className="btn-secondary" onClick={onOpenConfig}>
                  Config
                </button>
              ) : null}

              {canExport ? (
                <button type="button" className="btn-secondary" onClick={onOpenExport}>
                  Export
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </header>

      {bannerError ? (
        <div className="error-banner" role="alert">
          <span>{bannerError.message}</span>
          <button type="button" onClick={onDismissError}>
            Dismiss
          </button>
        </div>
      ) : null}

      {hasRun && snapshot.run?.status === 'planned' && canResume ? (
        <div className="plan-banner">
          <span>
            Plan complete ({snapshot.units.length} units, {snapshot.tasks.length} tasks{jitPendingUnits > 0 ? `, ${jitPendingUnits} JIT pending` : ''}). Inspect the DAG or Index coverage, then continue.
          </span>
          <div className="plan-banner-actions">
            <button type="button" className="btn-secondary" onClick={onViewIndexCoverage}>
              View Index Coverage
            </button>
            <button type="button" className="btn-secondary" onClick={() => void onResume('skeleton')}>Continue to Scaffold</button>
            <button type="button" className="btn-primary" onClick={() => void onResume('final')}>Approve &amp; Run to Final</button>
          </div>
        </div>
      ) : null}
    </>
  );
}
