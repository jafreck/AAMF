import type { DashboardSnapshot } from '../model.ts';
import {
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatDuration,
  shortCommit,
} from './format.ts';

export type Selection =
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

export function Inspector({ snapshot, selection, onSelect }: InspectorProps) {
  if (!selection) {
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
          <span>Head</span><code>{shortCommit(snapshot.run?.headCommit, 12)}</code>
          <span>Checkpoints</span><strong>{snapshot.checkpoints.length}</strong>
          <span>Active Guidance</span><strong>{snapshot.guidance.filter(g => g.active).length}</strong>
        </div>
        {snapshot.oracle ? (
          <>
            <h4>Oracle</h4>
            <div className="kv">
              <span>Archetype</span><strong>{snapshot.oracle.archetype}</strong>
              <span>Status</span><strong>{snapshot.oracle.status}</strong>
              <span>Sandbox</span><code>{snapshot.oracle.confinement} / {snapshot.oracle.network}</code>
              <span>Scenarios</span><strong>{snapshot.oracle.passedScenarios}/{snapshot.oracle.scenarioCount}</strong>
              {snapshot.oracle.digest ? (
                <>
                  <span>Digest</span><code>{snapshot.oracle.digest.slice(0, 19)}</code>
                </>
              ) : null}
              {snapshot.oracle.traceability ? (
                <>
                  <span>Traceability</span>
                  <span>
                    {snapshot.oracle.traceability.modulesMapped}/{snapshot.oracle.traceability.modulesTotal} modules
                    {snapshot.oracle.traceability.runtimeCoverage
                      ? ` (${snapshot.oracle.traceability.runtimeCoverage.tool}: ${snapshot.oracle.traceability.runtimeCoverage.linePercent}%)`
                      : ''}
                  </span>
                </>
              ) : null}
              {snapshot.oracle.stubProbe?.applicable ? (
                <>
                  <span>Stub Probe</span>
                  <span>
                    garbage failed {snapshot.oracle.stubProbe.garbageStubFailedIds.length}, benign failed {snapshot.oracle.stubProbe.benignStubFailedIds.length}
                  </span>
                </>
              ) : null}
            </div>
            {snapshot.oracle.outOfScope.length ? (
              <ul className="compact-list">
                {snapshot.oracle.outOfScope.map((item, idx) => (
                  <li key={idx}><strong>[out-of-scope]</strong> {item}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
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
    const unitAttempts = snapshot.attempts.filter(a => a.unitId === unit.id).slice(-12).reverse();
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
        {unitGuidance.length ? (
          <>
            <h4>Active Guidance</h4>
            <ul className="compact-list">
              {unitGuidance.map(g => <li key={g.id}><strong>[{g.scope}]</strong> {g.body}</li>)}
            </ul>
          </>
        ) : null}
        <h4>Recent Attempts</h4>
        <ul className="compact-list">
          {unitAttempts.map(a => (
            <li key={a.id}>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: a.id })}>
                {a.taskId ? `${a.taskId} · ${formatAttemptKind(a.kind)}` : formatAttemptKind(a.kind)} (#{a.id})
              </button>{' '}
              <span className={`pill pill-${a.status}`}>{a.status}</span>
            </li>
          ))}
        </ul>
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
  const attemptTarget = formatAttemptTarget(attempt);
  const backTarget: Selection = attempt.taskId
    ? { kind: 'task', id: attempt.taskId }
    : attempt.unitId
      ? { kind: 'unit', id: attempt.unitId }
      : null;
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{formatAttemptLabel(attempt)}</h3>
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
      {attempt.checks.length ? (
        <>
          <h4>Invariant Checks</h4>
          <ul className="compact-list">
            {attempt.checks.map((check, index) => (
              <li key={`${check.name}-${index}`}>
                <strong>{check.name}</strong>{' '}
                <span className={`pill ${check.passed ? 'pill-passed' : 'pill-failed'}`}>
                  {check.passed ? 'pass' : `exit ${check.exitCode ?? 'err'}`}
                </span>{' '}
                ({check.durationMs}ms)
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {attempt.findings.length ? (
        <>
          <h4>Review Findings</h4>
          <ul className="compact-list">
            {attempt.findings.map(f => (
              <li key={f.id}>
                <strong>[{f.severity}]</strong> {f.message} (<code>{f.paths.join(', ')}</code>)
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {attempt.diagnostics ? (
        <div className="diag-box">
          <h4>Diagnostics</h4>
          <pre>{attempt.diagnostics}</pre>
        </div>
      ) : null}
    </aside>
  );
}
