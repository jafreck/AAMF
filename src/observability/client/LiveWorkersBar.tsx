import type { AttemptRecord } from '../../state/store.ts';
import type { DashboardSnapshot } from '../model.ts';
import { formatAttemptKind, formatAttemptTarget } from './format.ts';
import type { Selection } from './selection.ts';
import { formatElapsed } from './stages.ts';

export interface LiveWorkersBarProps {
  readonly snapshot: DashboardSnapshot;
  readonly workers: readonly AttemptRecord[];
  readonly nowMs: number;
  readonly onSelect: (selection: Selection) => void;
  readonly onClose: () => void;
}

export function LiveWorkersBar({ snapshot, workers, nowMs, onSelect, onClose }: LiveWorkersBarProps) {
  const hasActiveCheck = snapshot.live.active && snapshot.live.check !== null;
  const activeCount = workers.length + (hasActiveCheck ? 1 : 0);

  return (
    <section className="workers-panel" aria-label="Live workers">
      <div className="workers-head">
        <div className="workers-title">
          <span className="status-dot" aria-hidden="true" />
          <strong>Live Workers ({activeCount})</strong>
          {snapshot.live.phase ? <span className="workers-phase">{snapshot.live.phase}</span> : null}
          {snapshot.live.detail ? <span className="workers-detail">{snapshot.live.detail}</span> : null}
        </div>
        <button type="button" className="inspector-action" onClick={onClose}>Hide</button>
      </div>
      {workers.length === 0 && !hasActiveCheck ? (
        <div className="workers-empty">No active worker attempts right now.</div>
      ) : (
        <div className="workers-list">
          {hasActiveCheck ? (
            <button
              type="button"
              className="worker-card"
              data-status="verifying"
              onClick={() => onSelect({ kind: 'finalization' })}
            >
              <div className="worker-card-top">
                <strong>{snapshot.live.check === 'oracle' ? '◆ oracle' : snapshot.live.check}</strong>
                <span className="pill" data-status="running">checking</span>
              </div>
              <div className="worker-card-meta">
                <span>{snapshot.live.detail ?? 'verification'}</span>
              </div>
            </button>
          ) : null}
          {workers.map(worker => {
            const elapsed = Math.max(0, nowMs - worker.startedAt);
            const target = formatAttemptTarget(worker);
            const nextSelection: Selection = worker.taskId
              ? { kind: 'task', id: worker.taskId }
              : worker.unitId
                ? { kind: 'unit', id: worker.unitId }
                : { kind: 'attempt', id: worker.id };
            return (
              <button
                key={worker.id}
                type="button"
                className="worker-card"
                data-status="running"
                onClick={() => onSelect(nextSelection)}
              >
                <div className="worker-card-top">
                  <strong className="truncate">{target}</strong>
                  <span className="tabular-nums worker-elapsed">{formatElapsed(elapsed)}</span>
                </div>
                <div className="worker-card-meta">
                  <span>{worker.role ? `${worker.role} · ` : ''}{formatAttemptKind(worker.kind)}</span>
                  <code>{worker.model ?? '-'}</code>
                </div>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
