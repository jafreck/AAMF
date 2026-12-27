import type { CheckResult, Issue } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import {
  formatAttemptKind,
  formatAttemptLabel,
  formatDuration,
  formatScopedAttemptTarget,
  shortCommit,
} from './format.ts';

export type Selection =
  | { readonly kind: 'setup' }
  | { readonly kind: 'finalization' }
  | { readonly kind: 'stage-step'; readonly stage: 'setup' | 'finalization'; readonly id: string }
  | { readonly kind: 'unit'; readonly id: string }
  | { readonly kind: 'task'; readonly id: string }
  | { readonly kind: 'attempt'; readonly id: number }
  | null;

export interface InspectorProps {
  readonly snapshot: DashboardSnapshot;
  readonly selection: Selection;
  readonly onSelect: (next: Selection) => void;
}

function MissingEntity({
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

function CheckMatrix({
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

function FindingsList({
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
          const blocking = finding.severity !== 'minor' && finding.severity !== 'info';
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

export function Inspector({ snapshot, selection, onSelect }: InspectorProps) {
  if (!selection) {
    const skipped = snapshot.run?.skippedSources ?? [];
    return (
      <aside className="inspector">
        <h3>Run Overview</h3>
        <div className="kv">
          <span>Project</span><strong>{snapshot.run?.name ?? '-'}</strong>
          <span>Status</span><strong>{snapshot.run?.status ?? snapshot.availability}</strong>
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
                    ◆ {snapshot.finalization.oracleStatus === 'done' ? 'pass' : snapshot.finalization.oracleStatus}
                  </span>
                </button>
              </span>
            </>
          ) : null}
          <span>Head</span><code>{shortCommit(snapshot.run?.headCommit, 12)}</code>
          <span>Checkpoints</span><strong>{snapshot.checkpoints.length}</strong>
          <span>Active Guidance</span><strong>{snapshot.guidance.filter(g => g.active).length}</strong>
        </div>
        {snapshot.run?.architecture ? (
          <>
            <h4>Architecture</h4>
            <p className="prose">{snapshot.run.architecture}</p>
          </>
        ) : null}
        {snapshot.run?.error ? (
          <div className="diag-box">
            <h4>Last Error</h4>
            <pre>{snapshot.run.error}</pre>
          </div>
        ) : null}
        <h4>Checkpoints</h4>
        <ul className="compact-list">
          {snapshot.checkpoints.map(cp => (
            <li key={cp.name}>
              <strong>{cp.name}</strong> <code>{shortCommit(cp.commit)}</code>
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
              <strong>[{g.targetId ? `${g.scope}:${g.targetId}` : g.scope}]</strong> {g.body}
            </li>
          ))}
        </ul>
      </aside>
    );
  }

  if (selection.kind === 'setup') {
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
        {setupAttempts.length ? (
          <>
            <h4>Attempts</h4>
            <ul className="compact-list">
              {setupAttempts.map(a => (
                <li key={a.id}>
                  <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                    {formatAttemptKind(a.kind)} (#{a.id})
                  </button>{' '}
                  <span className={`pill pill-${a.status}`}>{a.status}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </aside>
    );
  }

  if (selection.kind === 'finalization') {
    const fin = snapshot.finalization;
    const finAttempts = snapshot.attempts.filter(a => snapshot.attemptScopes[a.id] === 'finalization').reverse();
    const latestReviewFindings = [...finAttempts].find(a => a.kind === 'review' && a.findings.length)?.findings ?? [];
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
              ? `◆ ${fin.oracleStatus === 'done' ? 'pass' : fin.oracleStatus}`
              : 'not configured'}
          </strong>
          <span>Repairs / Reviews</span><span>{fin.repairCount} / {fin.reviewCount}</span>
          <span>Final Commit</span><code>{shortCommit(fin.checkpointCommit, 12)}</code>
          <span>Cost</span><span>${fin.cost.toFixed(4)}</span>
        </div>
        <CheckMatrix title="Latest Workspace Checks" checks={fin.latestChecks} />
        <FindingsList title="Latest Review Findings" findings={latestReviewFindings} />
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
        {finAttempts.length ? (
          <>
            <h4>Attempts</h4>
            <ul className="compact-list">
              {finAttempts.map(a => (
                <li key={a.id}>
                  <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                    {formatAttemptKind(a.kind)} (#{a.id})
                  </button>{' '}
                  <span className={`pill pill-${a.status}`}>{a.status}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </aside>
    );
  }

  if (selection.kind === 'stage-step') {
    const steps = selection.stage === 'setup' ? snapshot.setup.steps : snapshot.finalization.steps;
    const step = steps.find(s => s.id === selection.id);
    if (!step) {
      return (
        <MissingEntity
          title="Stage Step Not Found"
          message={`Step ${selection.id} is no longer in this run.`}
          onClose={() => onSelect({ kind: selection.stage })}
        />
      );
    }
    const parentLabel = selection.stage === 'setup' ? 'Setup' : 'Finalization';
    return (
      <aside className="inspector">
        <div className="inspector-head">
          <h3>{step.kind === 'oracle' ? '◆ ' : ''}{step.label}</h3>
          <button type="button" onClick={() => onSelect({ kind: selection.stage })}>{parentLabel}</button>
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
          {step.attemptId !== null ? (
            <>
              <span>Attempt</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => onSelect({ kind: 'attempt', id: step.attemptId! })}
              >
                #{step.attemptId}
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
        {step.diagnostics && !step.checks.length ? (
          <div className="diag-box">
            <h4>Diagnostics</h4>
            <pre>{step.diagnostics}</pre>
          </div>
        ) : null}
      </aside>
    );
  }

  if (selection.kind === 'unit') {
    const unit = snapshot.units.find(u => u.id === selection.id);
    if (!unit) {
      return (
        <MissingEntity
          title="Unit Not Found"
          message={`Unit ${selection.id} is no longer in this run.`}
          onClose={() => onSelect(null)}
        />
      );
    }
    const tasks = snapshot.tasks.filter(t => t.unitId === unit.id);
    const unitGuidance = snapshot.guidance.filter(g => g.active && (g.scope === 'global' || (g.scope === 'unit' && g.targetId === unit.id)));
    const allUnitAttempts = snapshot.attempts.filter(a => a.unitId === unit.id);
    const lifecycleAttempts = allUnitAttempts.filter(a => a.taskId === null).reverse();
    const latestCheckAttempt = lifecycleAttempts.find(a => a.kind === 'check' && a.checks.length);
    const latestReviewAttempt = lifecycleAttempts.find(a => a.kind === 'review' && a.findings.length);
    const recentTaskAttempts = allUnitAttempts.filter(a => a.taskId !== null).slice(-12).reverse();
    return (
      <aside className="inspector">
        <div className="inspector-head">
          <h3>Unit: {unit.id}</h3>
          <button type="button" onClick={() => onSelect(null)}>Close</button>
        </div>
        <div className="kv">
          <span>Status</span><strong>{unit.status}</strong>
          <span>Root</span><code>{unit.root}</code>
          <span>Depends On</span><span>{unit.dependsOn.join(', ') || 'none'}</span>
          <span>Merged Commit</span><code>{shortCommit(unit.mergedCommit, 12)}</code>
          <span>Branch Commit</span><code>{shortCommit(unit.branchCommit, 12)}</code>
          <span>Repairs / Reviews</span><span>{unit.repairAttempts} / {unit.reviewRounds}</span>
          <span>Cost</span><span>${unit.cost.toFixed(4)}</span>
        </div>
        <h4>Contract</h4>
        <p className="prose">{unit.contract}</p>
        <h4>Tasks ({tasks.filter(t => t.status === 'done').length}/{tasks.length})</h4>
        <ul className="compact-list">
          {tasks.map(t => (
            <li key={t.id}>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'task', id: t.id })}>
                {t.id}
              </button>{' '}
              <span className={`pill pill-${t.status}`}>{t.status}</span>
            </li>
          ))}
        </ul>
        <CheckMatrix title="Latest Unit Checks" checks={latestCheckAttempt?.checks ?? []} />
        <FindingsList title="Latest Unit Review Findings" findings={latestReviewAttempt?.findings ?? []} />
        {lifecycleAttempts.length ? (
          <>
            <h4>Verify, Review &amp; Merge ({lifecycleAttempts.length})</h4>
            <ul className="compact-list">
              {lifecycleAttempts.map(a => (
                <li key={a.id}>
                  <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                    {formatAttemptKind(a.kind)} (#{a.id})
                  </button>{' '}
                  <span className={`pill pill-${a.status}`}>{a.status}</span>
                  {a.durationMs !== null ? ` · ${formatDuration(a.durationMs)}` : ''}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {unitGuidance.length ? (
          <>
            <h4>Active Guidance</h4>
            <ul className="compact-list">
              {unitGuidance.map(g => <li key={g.id}><strong>[{g.scope}]</strong> {g.body}</li>)}
            </ul>
          </>
        ) : null}
        {recentTaskAttempts.length ? (
          <>
            <h4>Recent Task Attempts</h4>
            <ul className="compact-list">
              {recentTaskAttempts.map(a => (
                <li key={a.id}>
                  <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                    {a.taskId} · {formatAttemptKind(a.kind)} (#{a.id})
                  </button>{' '}
                  <span className={`pill pill-${a.status}`}>{a.status}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </aside>
    );
  }

  if (selection.kind === 'task') {
    const task = snapshot.tasks.find(t => t.id === selection.id);
    if (!task) {
      return (
        <MissingEntity
          title="Task Not Found"
          message={`Task ${selection.id} is no longer in this run.`}
          onClose={() => onSelect(null)}
        />
      );
    }
    const taskGuidance = snapshot.guidance.filter(g =>
      g.active && (
        g.scope === 'global'
        || (g.scope === 'unit' && g.targetId === task.unitId)
        || (g.scope === 'task' && g.targetId === task.id)
      ),
    );
    const taskAttempts = snapshot.attempts.filter(a => a.taskId === task.id).reverse();
    return (
      <aside className="inspector">
        <div className="inspector-head">
          <h3>Task: {task.id}</h3>
          <button type="button" onClick={() => onSelect({ kind: 'unit', id: task.unitId })}>Parent Unit</button>
        </div>
        <div className="kv">
          <span>Unit</span><strong>{task.unitId}</strong>
          <span>Status</span><strong>{task.status}</strong>
          <span>Commit</span><code>{shortCommit(task.commitSha, 12)}</code>
          <span>Base</span><code>{shortCommit(task.baseCommit, 12)}</code>
          <span>Depends On</span><span>{task.dependsOn.join(', ') || 'none'}</span>
        </div>
        <h4>Description</h4>
        <p className="prose">{task.description}</p>
        <h4>Sources</h4>
        <ul className="compact-list">{task.sources.map(s => <li key={s}><code>{s}</code></li>)}</ul>
        <h4>Target Paths</h4>
        <ul className="compact-list">{task.paths.map(p => <li key={p}><code>{p}</code></li>)}</ul>
        {taskGuidance.length ? (
          <>
            <h4>Active Guidance</h4>
            <ul className="compact-list">
              {taskGuidance.map(g => <li key={g.id}><strong>[{g.scope}]</strong> {g.body}</li>)}
            </ul>
          </>
        ) : null}
        <h4>Attempts</h4>
        <ul className="compact-list">
          {taskAttempts.map(a => (
            <li key={a.id}>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                {formatAttemptKind(a.kind)} (#{a.id})
              </button>{' '}
              <span className={`pill pill-${a.status}`}>{a.status}</span>
            </li>
          ))}
        </ul>
      </aside>
    );
  }

  const attempt = snapshot.attempts.find(a => a.id === selection.id);
  if (!attempt) {
    return (
      <MissingEntity
        title="Attempt Not Found"
        message={`Attempt #${selection.id} is no longer in this run.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const attemptTarget = formatScopedAttemptTarget(attempt, snapshot.attemptScopes);
  const scope = snapshot.attemptScopes[attempt.id];
  const backTarget: Selection = attempt.taskId
    ? { kind: 'task', id: attempt.taskId }
    : attempt.unitId
      ? { kind: 'unit', id: attempt.unitId }
      : scope === 'setup'
        ? { kind: 'setup' }
        : scope === 'finalization'
          ? { kind: 'finalization' }
          : null;
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{formatAttemptLabel(attempt, snapshot.attemptScopes)}</h3>
        <button type="button" onClick={() => onSelect(backTarget)}>Back</button>
      </div>
      <div className="kv">
        <span>Target</span><strong>{attemptTarget}</strong>
        <span>Step</span><strong>{formatAttemptKind(attempt.kind)}</strong>
        <span>Attempt</span><span>#{attempt.id}</span>
        <span>Role</span><span>{attempt.role ?? '-'}</span>
        <span>Status</span><strong>{attempt.status}</strong>
        <span>Duration</span><span>{formatDuration(attempt.durationMs)}</span>
        <span>Model</span><span>{attempt.model ?? '-'}</span>
        <span>Tokens</span><span>{attempt.inputTokens ?? 0} in / {attempt.outputTokens ?? 0} out</span>
        <span>Cost</span><span>${(attempt.cost ?? 0).toFixed(4)}</span>
        <span>Result Commit</span><code>{shortCommit(attempt.resultCommit, 12)}</code>
      </div>
      {attempt.summary ? (
        <>
          <h4>Summary</h4>
          <p className="prose">{attempt.summary}</p>
        </>
      ) : null}
      <CheckMatrix title="Invariant Checks" checks={attempt.checks} />
      <FindingsList title="Review Findings" findings={attempt.findings} />
      {attempt.diagnostics ? (
        <div className="diag-box">
          <h4>Diagnostics</h4>
          <pre>{attempt.diagnostics}</pre>
        </div>
      ) : null}
    </aside>
  );
}
