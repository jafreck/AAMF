import type { CheckResult, Issue } from '../../contracts.ts';
import type { AttemptRecord } from '../../state/store.ts';
import type { DashboardSnapshot, DashboardStageStep } from '../model.ts';
import {
  formatAttemptKind,
  formatDuration,
  formatOracleStatus,
  isBlockingFinding,
  latestReviewFindings,
  shortCommit,
} from './format.ts';
import type { Selection } from './Inspector.tsx';

export function MissingEntity({
  title,
  message,
  onClose,
}: {
  readonly title: string;
  readonly message: string;
  readonly onClose: () => void;
}) {
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{title}</h3>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      <p className="prose">{message}</p>
    </aside>
  );
}

export function CheckMatrix({
  title,
  checks,
}: {
  readonly title: string;
  readonly checks: readonly CheckResult[];
}) {
  if (!checks.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <div>
        {checks.map((check, index) => (
          <details
            key={`${check.name}-${index}`}
            className="check-details"
            open={!check.passed || check.name === 'oracle'}
          >
            <summary>
              <span>
                <strong>{check.name === 'oracle' ? '◆ oracle' : check.name}</strong> ({check.severity})
              </span>
              <span>
                <span className={`pill ${check.passed ? 'pill-passed' : 'pill-failed'}`}>
                  {check.passed ? 'pass' : `exit ${check.exitCode ?? 'err'}`}
                </span>{' '}
                {formatDuration(check.durationMs)}
              </span>
            </summary>
            {check.output ? <pre>{check.output}</pre> : null}
          </details>
        ))}
      </div>
    </>
  );
}

export function FindingsList({
  title,
  findings,
}: {
  readonly title: string;
  readonly findings: readonly Issue[];
}) {
  if (!findings.length) return null;
  return (
    <>
      <h4>{title} ({findings.length})</h4>
      <div>
        {findings.map(finding => {
          const blocking = isBlockingFinding(finding);
          return (
            <div key={finding.id} className="finding-card">
              <div className="finding-head">
                <span className={`pill ${blocking ? 'pill-failed' : 'pill-pending'}`}>
                  {finding.severity}
                </span>
                <code>{finding.paths.join(', ')}</code>
              </div>
              <p className="prose">{finding.message}</p>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function AttemptList({
  title,
  attempts,
  onSelect,
  showTaskPrefix = false,
  showDuration = false,
}: {
  readonly title: string;
  readonly attempts: readonly AttemptRecord[];
  readonly onSelect: (selection: Selection) => void;
  readonly showTaskPrefix?: boolean;
  readonly showDuration?: boolean;
}) {
  if (!attempts.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className="compact-list">
        {attempts.map(a => (
          <li key={a.id}>
            <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
              {showTaskPrefix && a.taskId ? `${a.taskId} · ${formatAttemptKind(a.kind)}` : formatAttemptKind(a.kind)} (#{a.id})
            </button>{' '}
            <span className={`pill pill-${a.status}`}>{a.status}</span>
            {showDuration && a.durationMs !== null ? ` · ${formatDuration(a.durationMs)}` : ''}
          </li>
        ))}
      </ul>
    </>
  );
}

export function RunOverviewInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const skipped = snapshot.run?.skippedSources ?? [];
  return (
    <aside className="inspector">
      <h3>Run Overview</h3>
      <div className="kv">
        <span>Status</span><strong>{snapshot.run?.status ?? snapshot.availability}</strong>
        <span>Live</span><strong>{snapshot.live.active ? (snapshot.live.phase ?? 'active') : 'idle'}</strong>
        {snapshot.live.detail ? (
          <>
            <span>Activity</span><span>{snapshot.live.detail}</span>
          </>
        ) : null}
        <span>Setup</span>
        <span>
          <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'setup' })}>
            <span className={`pill pill-${snapshot.setup.status}`}>{snapshot.setup.status}</span>
          </button>
        </span>
        <span>Finalization</span>
        <span>
          <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'finalization' })}>
            <span className={`pill pill-${snapshot.finalization.status}`}>{snapshot.finalization.status}</span>
          </button>
        </span>
        {snapshot.finalization.oracleConfigured && snapshot.finalization.oracleStatus ? (
          <>
            <span>Oracle</span>
            <span>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'finalization' })}>
                <span className={`pill pill-${snapshot.finalization.oracleStatus}`}>
                  ◆ {formatOracleStatus(snapshot.finalization.oracleStatus)}
                </span>
              </button>
            </span>
          </>
        ) : null}
        <span>Head</span><code>{shortCommit(snapshot.run?.headCommit, 12)}</code>
        <span>Checkpoints</span><strong>{snapshot.checkpoints.length}</strong>
        <span>Active Guidance</span><strong>{snapshot.guidance.filter(g => g.active).length}</strong>
        <span>Calls</span><strong>{snapshot.totals.calls}</strong>
        <span>Cost</span><strong>${snapshot.totals.cost.toFixed(4)}</strong>
      </div>
      {snapshot.run?.error ? (
        <div className="diag-box">
          <h4>Run Error</h4>
          <pre>{snapshot.run.error}</pre>
        </div>
      ) : null}
      {snapshot.run?.architecture ? (
        <>
          <h4>Architecture</h4>
          <p className="prose">{snapshot.run.architecture}</p>
        </>
      ) : null}
      <h4>Checkpoints</h4>
      <ul className="compact-list">
        {snapshot.checkpoints.map(cp => (
          <li key={cp.name}>
            <code>{cp.name}</code> ({shortCommit(cp.commit, 7)})
          </li>
        ))}
      </ul>
      {skipped.length ? (
        <>
          <h4>Skipped Sources ({skipped.length})</h4>
          <ul className="compact-list">
            {skipped.map(item => (
              <li key={item.path}>
                <code>{item.path}</code> — {item.reason}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h4>Active Guidance</h4>
      <ul className="compact-list">
        {snapshot.guidance.filter(g => g.active).map(g => (
          <li key={g.id}>
            <strong>[{g.scope}{g.targetId ? `:${g.targetId}` : ''}]</strong> {g.body}
          </li>
        ))}
      </ul>
    </aside>
  );
}

export function SetupInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const setupAttempts = snapshot.attempts.filter(a => snapshot.attemptScopes[a.id] === 'setup').reverse();
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>Setup (Stages 0–2)</h3>
        <button type="button" onClick={() => onSelect(null)}>Close</button>
      </div>
      <div className="kv">
        <span>Status</span><strong>{snapshot.setup.status}</strong>
        <span>Steps</span><strong>{snapshot.setup.doneCount}/{snapshot.setup.totalCount}</strong>
        <span>Repairs</span><span>{snapshot.setup.repairCount}</span>
        <span>Cost</span><span>${snapshot.setup.cost.toFixed(4)}</span>
      </div>
      <h4>Pipeline Steps</h4>
      <ul className="compact-list">
        {snapshot.setup.steps.map(step => (
          <li key={step.id}>
            <button
              type="button"
              className="link-btn"
              onClick={() => onSelect({ kind: 'stage-step', stage: 'setup', id: step.id })}
            >
              {step.label}
            </button>{' '}
            <span className={`pill pill-${step.status}`}>{step.status}</span>
          </li>
        ))}
      </ul>
      <AttemptList title="Attempts" attempts={setupAttempts} onSelect={onSelect} />
    </aside>
  );
}

export function FinalizationInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const fin = snapshot.finalization;
  const finAttemptsAsc = snapshot.attempts.filter(a => snapshot.attemptScopes[a.id] === 'finalization');
  const finAttempts = [...finAttemptsAsc].reverse();
  const reviewFindings = latestReviewFindings(finAttemptsAsc);
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>Stage 4: Finalization</h3>
        <button type="button" onClick={() => onSelect(null)}>Close</button>
      </div>
      <div className="kv">
        <span>Status</span><strong>{fin.status}</strong>
        <span>Oracle</span>
        <strong>
          {fin.oracleConfigured && fin.oracleStatus
            ? `◆ ${formatOracleStatus(fin.oracleStatus)}`
            : 'not configured'}
        </strong>
        <span>Repairs / Reviews</span><span>{fin.repairCount} / {fin.reviewCount}</span>
        <span>Final Commit</span><code>{shortCommit(fin.checkpointCommit, 12)}</code>
        <span>Cost</span><span>${fin.cost.toFixed(4)}</span>
      </div>
      <CheckMatrix title="Latest Workspace Checks" checks={fin.latestChecks} />
      <FindingsList title="Latest Review Findings" findings={reviewFindings} />
      <h4>Execution Chain ({fin.steps.length})</h4>
      <ul className="compact-list">
        {fin.steps.map(step => (
          <li key={step.id}>
            <button
              type="button"
              className="link-btn"
              onClick={() => onSelect({ kind: 'stage-step', stage: 'finalization', id: step.id })}
            >
              {step.kind === 'oracle' ? '◆ ' : ''}{step.label}
            </button>{' '}
            <span className={`pill pill-${step.status}`}>{step.status}</span>
            {step.meta ? ` · ${step.meta}` : ''}
          </li>
        ))}
      </ul>
      <AttemptList title="Attempts" attempts={finAttempts} onSelect={onSelect} />
    </aside>
  );
}

export function StageStepInspector({
  step,
  stage,
  onSelect,
}: {
  readonly step: DashboardStageStep;
  readonly stage: 'setup' | 'finalization';
  readonly onSelect: (selection: Selection) => void;
}) {
  const parentLabel = stage === 'setup' ? 'Setup' : 'Finalization';
  const { attemptId } = step;
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{step.kind === 'oracle' ? '◆ ' : ''}{step.label}</h3>
        <button type="button" onClick={() => onSelect({ kind: stage })}>{parentLabel}</button>
      </div>
      <div className="kv">
        <span>Stage</span><strong>{parentLabel}</strong>
        <span>Kind</span><span>{step.kind}</span>
        <span>Status</span><strong>{step.status}</strong>
        {step.trigger ? (
          <>
            <span>Trigger</span><strong>{step.trigger}</strong>
          </>
        ) : null}
        <span>Duration</span><span>{formatDuration(step.durationMs)}</span>
        <span>Cost</span><span>${step.cost.toFixed(4)}</span>
        <span>Commit</span><code>{shortCommit(step.commit, 12)}</code>
        {attemptId !== null ? (
          <>
            <span>Attempt</span>
            <button
              type="button"
              className="link-btn"
              onClick={() => onSelect({ kind: 'attempt', id: attemptId })}
            >
              #{attemptId}
            </button>
          </>
        ) : null}
      </div>
      {step.summary ? (
        <>
          <h4>Summary</h4>
          <p className="prose">{step.summary}</p>
        </>
      ) : null}
      <CheckMatrix
        title={step.kind === 'oracle' ? 'Oracle Check' : 'Invariant Checks'}
        checks={step.checks}
      />
      <FindingsList title="Review Findings" findings={step.findings} />
      {step.diagnostics && !step.checks.some(c => !c.passed) ? (
        <div className="diag-box">
          <h4>Diagnostics</h4>
          <pre>{step.diagnostics}</pre>
        </div>
      ) : null}
    </aside>
  );
}
