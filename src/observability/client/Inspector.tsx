import type { DashboardSnapshot } from '../model.ts';
import {
  formatAttemptKind,
  formatAttemptLabel,
  formatDuration,
  formatScopedAttemptTarget,
  latestReviewFindings,
  shortCommit,
} from './format.ts';
import {
  AttemptList,
  CheckMatrix,
  FinalizationInspector,
  FindingsList,
  MissingEntity,
  RunOverviewInspector,
  SetupInspector,
  StageStepInspector,
} from './inspector-sections.tsx';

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
  readonly onSelect: (selection: Selection) => void;
}

export function Inspector({ snapshot, selection, onSelect }: InspectorProps) {
  if (!selection) {
    return <RunOverviewInspector snapshot={snapshot} onSelect={onSelect} />;
  }

  if (selection.kind === 'setup') {
    return <SetupInspector snapshot={snapshot} onSelect={onSelect} />;
  }

  if (selection.kind === 'finalization') {
    return <FinalizationInspector snapshot={snapshot} onSelect={onSelect} />;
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
    return <StageStepInspector step={step} stage={selection.stage} onSelect={onSelect} />;
  }

  if (selection.kind === 'unit') {
    const unit = snapshot.units.find(u => u.id === selection.id);
    if (!unit) {
      return (
        <MissingEntity
          title="Unit Not Found"
          message={`Unit ${selection.id} is no longer in the current plan.`}
          onClose={() => onSelect(null)}
        />
      );
    }
    const tasks = snapshot.tasks.filter(t => t.unitId === unit.id);
    const unitGuidance = snapshot.guidance.filter(
      g => g.active && (g.scope === 'global' || (g.scope === 'unit' && g.targetId === unit.id)),
    );
    const allUnitAttempts = snapshot.attempts.filter(a => a.unitId === unit.id);
    const lifecycleAttemptsAsc = allUnitAttempts.filter(a => a.taskId === null);
    const lifecycleAttempts = [...lifecycleAttemptsAsc].reverse();
    const latestCheckAttempt = lifecycleAttempts.find(a => a.kind === 'check' && a.checks.length);
    const reviewFindings = latestReviewFindings(lifecycleAttemptsAsc);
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
          <span>Package</span><code>{unit.packageName ?? '-'}</code>
          <span>Merged Commit</span><code>{shortCommit(unit.mergedCommit, 12)}</code>
          <span>Branch Commit</span><code>{shortCommit(unit.branchCommit, 12)}</code>
          <span>Repairs / Reviews</span><span>{unit.repairAttempts} / {unit.reviewRounds}</span>
          <span>Cost</span><span>${unit.cost.toFixed(4)}</span>
        </div>
        <h4>Contract</h4>
        <p className="prose">{unit.contract}</p>
        <h4>Tasks ({unit.taskDone}/{unit.taskTotal})</h4>
        <ul className="compact-list">
          {tasks.map(task => (
            <li key={task.id}>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'task', id: task.id })}>
                {task.id}
              </button>{' '}
              <span className={`pill pill-${task.status}`}>{task.status}</span>
            </li>
          ))}
        </ul>
        <CheckMatrix title="Latest Unit Checks" checks={latestCheckAttempt?.checks ?? []} />
        <FindingsList title="Latest Unit Review Findings" findings={reviewFindings} />
        <AttemptList
          title={`Verify, Review & Merge (${lifecycleAttempts.length})`}
          attempts={lifecycleAttempts}
          onSelect={onSelect}
          showDuration
        />
        {unitGuidance.length ? (
          <>
            <h4>Active Guidance</h4>
            <ul className="compact-list">
              {unitGuidance.map(g => <li key={g.id}>{g.body}</li>)}
            </ul>
          </>
        ) : null}
        <AttemptList
          title="Recent Task Attempts"
          attempts={recentTaskAttempts}
          onSelect={onSelect}
          showTaskPrefix
        />
      </aside>
    );
  }

  if (selection.kind === 'task') {
    const task = snapshot.tasks.find(t => t.id === selection.id);
    if (!task) {
      return (
        <MissingEntity
          title="Task Not Found"
          message={`Task ${selection.id} is no longer in the current plan.`}
          onClose={() => onSelect(null)}
        />
      );
    }
    const taskAttempts = snapshot.attempts.filter(a => a.taskId === task.id).reverse();
    const taskGuidance = snapshot.guidance.filter(
      g => g.active && (
        g.scope === 'global'
        || (g.scope === 'unit' && g.targetId === task.unitId)
        || (g.scope === 'task' && g.targetId === task.id)
      ),
    );
    return (
      <aside className="inspector">
        <div className="inspector-head">
          <h3>Task: {task.id}</h3>
          <button type="button" onClick={() => onSelect({ kind: 'unit', id: task.unitId })}>Unit</button>
        </div>
        <div className="kv">
          <span>Status</span><strong>{task.status}</strong>
          <span>Unit</span><code>{task.unitId}</code>
          <span>Attempts</span><strong>{task.attempts}</strong>
          <span>Commit</span><code>{shortCommit(task.commitSha, 12)}</code>
        </div>
        <h4>Description</h4>
        <p className="prose">{task.description}</p>
        <h4>Source Files</h4>
        <ul className="compact-list">{task.sources.map(src => <li key={src}><code>{src}</code></li>)}</ul>
        <h4>Target Files</h4>
        <ul className="compact-list">{task.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
        {taskGuidance.length ? (
          <>
            <h4>Active Guidance</h4>
            <ul className="compact-list">{taskGuidance.map(g => <li key={g.id}>{g.body}</li>)}</ul>
          </>
        ) : null}
        <AttemptList title="Attempts" attempts={taskAttempts} onSelect={onSelect} />
      </aside>
    );
  }

  const attempt = snapshot.attempts.find(a => a.id === selection.id);
  if (!attempt) {
    return (
      <MissingEntity
        title="Attempt Not Found"
        message={`Attempt #${selection.id} is no longer in the ledger.`}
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
  const hasFailedCheck = attempt.checks.some(c => !c.passed);
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{formatAttemptLabel(attempt, snapshot.attemptScopes)}</h3>
        <button type="button" onClick={() => onSelect(backTarget)}>Back</button>
      </div>
      <div className="kv">
        <span>Attempt</span><strong>#{attempt.id}</strong>
        <span>Step</span><strong>{formatAttemptKind(attempt.kind)}</strong>
        <span>Target</span><code>{attemptTarget}</code>
        <span>Status</span><strong>{attempt.status}</strong>
        <span>Model</span><code>{attempt.model ?? '-'}</code>
        <span>Duration</span><span>{formatDuration(attempt.durationMs)}</span>
        <span>Tokens</span><span>{(attempt.inputTokens ?? 0) + (attempt.outputTokens ?? 0)}</span>
        <span>Cost</span><span>${(attempt.cost ?? 0).toFixed(4)}</span>
        <span>Result</span><code>{shortCommit(attempt.resultCommit, 12)}</code>
      </div>
      {attempt.summary ? (
        <>
          <h4>Summary</h4>
          <p className="prose">{attempt.summary}</p>
        </>
      ) : null}
      <CheckMatrix title="Invariant Checks" checks={attempt.checks} />
      <FindingsList title="Review Findings" findings={attempt.findings} />
      {attempt.diagnostics && !hasFailedCheck ? (
        <div className="diag-box">
          <h4>Diagnostics</h4>
          <pre>{attempt.diagnostics}</pre>
        </div>
      ) : null}
    </aside>
  );
}
