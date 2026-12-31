import { useState } from 'react';
import type { DashboardSnapshot } from '../../model.ts';
import { formatCost, latestReviewFindings, shortCommit } from '../format.ts';
import { AddGuidanceForm, ReplanPanel, RetryPanel } from '../InspectorControls.tsx';
import {
  AttemptList,
  CheckMatrix,
  FindingsList,
  GuidanceList,
  InspectorShell,
  MissingEntity,
} from '../inspector-primitives.tsx';
import type { Selection } from '../selection.ts';
import type { InspectorActions } from './types.ts';

export function UnitInspector({
  snapshot,
  unitId,
  actions,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly unitId: string;
  readonly actions?: InspectorActions;
  readonly onSelect: (selection: Selection) => void;
}) {
  const [replanning, setReplanning] = useState(false);
  const unit = snapshot.units.find(u => u.id === unitId);
  if (!unit) {
    return (
      <MissingEntity
        title="Unit Not Found"
        message={`Unit ${unitId} is no longer in the current plan.`}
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
  const unitTarget = `unit:${unit.id}`;
  const showingRetry = actions?.retryTarget === unitTarget;

  return (
    <InspectorShell title={`Unit: ${unit.id}`} actionLabel="Close" onAction={() => onSelect(null)}>
      {actions?.canMutate ? (
        <div className="inspector-action-bar">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setReplanning(false);
              if (showingRetry) actions.onCloseRetry();
              else actions.onOpenRetry(unitTarget);
            }}
          >
            {showingRetry ? 'Hide Retry Preview' : 'Retry Unit'}
          </button>
          {unit.status !== 'done' ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                actions.onCloseRetry();
                setReplanning(prev => !prev);
              }}
            >
              {replanning ? 'Cancel Replan' : 'Replan'}
            </button>
          ) : null}
        </div>
      ) : null}
      {actions?.canMutate && showingRetry ? (
        <RetryPanel
          key={unitTarget}
          target={unitTarget}
          label={unit.id}
          preview={actions.retryPreview}
          loadingPreview={actions.retryPreviewLoading}
          previewError={actions.retryPreviewError}
          onSubmit={opts => actions.onConfirmRetry(unitTarget, opts)}
          onCancel={actions.onCloseRetry}
        />
      ) : null}
      {actions?.canMutate && replanning && unit.status !== 'done' ? (
        <ReplanPanel
          key={unit.id}
          unitId={unit.id}
          onSubmit={async opts => {
            await actions.onReplanUnit(unit.id, opts);
            setReplanning(false);
          }}
          onCancel={() => setReplanning(false)}
        />
      ) : null}
      <div className="kv tabular-nums">
        <span>Status</span><strong>{unit.status}</strong>
        {unit.needsReverify ? (
          <>
            <span>Reverify</span>
            <span><span className="pill" data-status="paused">needed</span></span>
          </>
        ) : null}
        <span>Root</span><code>{unit.root}</code>
        <span>Package</span><code>{unit.packageName ?? '-'}</code>
        {unit.sources.length ? (
          <>
            <span>Sources</span><span>{unit.sources.length} files · {unit.sourceLines} lines</span>
          </>
        ) : null}
        <span>Merged Commit</span><code>{shortCommit(unit.mergedCommit, 12)}</code>
        <span>Branch Commit</span><code>{shortCommit(unit.branchCommit, 12)}</code>
        <span>Repairs / Reviews</span><span>{unit.repairAttempts} / {unit.reviewRounds}</span>
        <span>Attempts</span><span>{unit.attemptCount}</span>
        <span>Cost</span><span>{formatCost(unit.cost)}</span>
      </div>
      <h4>Contract</h4>
      <p className="prose">{unit.contract}</p>
      <h4>Tasks ({unit.jitPending ? 'JIT pending' : `${unit.taskDone}/${unit.taskTotal}`})</h4>
      <ul className="compact-list">
        {tasks.map(task => (
          <li key={task.id}>
            <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'task', id: task.id })}>
              {task.id}
            </button>{' '}
            <span className="pill" data-status={task.status}>{task.status}</span>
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
      <GuidanceList guidance={unitGuidance} />
      {actions?.canWriteGuidance ? (
        <AddGuidanceForm scope="unit" targetId={unit.id} onAdd={actions.onAddGuidance} />
      ) : null}
      <AttemptList
        title="Recent Task Attempts"
        attempts={recentTaskAttempts}
        onSelect={onSelect}
        showTaskPrefix
      />
    </InspectorShell>
  );
}

export function TaskInspector({
  snapshot,
  taskId,
  actions,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly taskId: string;
  readonly actions?: InspectorActions;
  readonly onSelect: (selection: Selection) => void;
}) {
  const task = snapshot.tasks.find(t => t.id === taskId);
  if (!task) {
    return (
      <MissingEntity
        title="Task Not Found"
        message={`Task ${taskId} is no longer in the current plan.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const taskAttempts = snapshot.attempts.filter(a => a.taskId === task.id).reverse();
  const pricedTaskAttempts = taskAttempts.filter(a => a.cost !== null);
  const taskCost = pricedTaskAttempts.length
    ? pricedTaskAttempts.reduce((sum, a) => sum + (a.cost ?? 0), 0)
    : null;
  const taskGuidance = snapshot.guidance.filter(
    g => g.active && (
      g.scope === 'global'
      || (g.scope === 'unit' && g.targetId === task.unitId)
      || (g.scope === 'task' && g.targetId === task.id)
    ),
  );
  const taskTarget = `task:${task.id}`;
  const showingRetry = actions?.retryTarget === taskTarget;

  return (
    <InspectorShell
      title={`Task: ${task.id}`}
      actionLabel="Unit"
      onAction={() => onSelect({ kind: 'unit', id: task.unitId })}
    >
      {actions && (actions.canReadCode || actions.canMutate) ? (
        <div className="inspector-action-bar">
          {actions.canReadCode ? (
            <button
              type="button"
              className="btn-primary"
              onClick={() => actions.onOpenTaskCode(task.id)}
            >
              Open Code
            </button>
          ) : null}
          {actions.canMutate ? (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => {
                if (showingRetry) actions.onCloseRetry();
                else actions.onOpenRetry(taskTarget);
              }}
            >
              {showingRetry ? 'Hide Retry Preview' : 'Retry Task'}
            </button>
          ) : null}
        </div>
      ) : null}
      {actions?.canMutate && showingRetry ? (
        <RetryPanel
          key={taskTarget}
          target={taskTarget}
          label={task.id}
          preview={actions.retryPreview}
          loadingPreview={actions.retryPreviewLoading}
          previewError={actions.retryPreviewError}
          onSubmit={opts => actions.onConfirmRetry(taskTarget, opts)}
          onCancel={actions.onCloseRetry}
        />
      ) : null}
      <div className="kv tabular-nums">
        <span>Status</span><strong>{task.status}</strong>
        <span>Unit</span><code>{task.unitId}</code>
        <span>Attempts</span><strong>{task.attempts}</strong>
        <span>Commit</span><code>{shortCommit(task.commitSha, 12)}</code>
        <span>Cost</span><span>{formatCost(taskCost)}</span>
      </div>
      <h4>Description</h4>
      <p className="prose">{task.description}</p>
      <h4>Source Files</h4>
      <ul className="compact-list">
        {task.sources.map(src => (
          <li key={src}>
            {actions?.canReadCode ? (
              <button type="button" className="link-btn mono" onClick={() => actions.onOpenTaskCode(task.id, src)}>
                {src}
              </button>
            ) : <code>{src}</code>}
          </li>
        ))}
      </ul>
      <h4>Target Files</h4>
      <ul className="compact-list">
        {task.paths.map(filePath => (
          <li key={filePath}>
            {actions?.canReadCode ? (
              <button type="button" className="link-btn mono" onClick={() => actions.onOpenTaskCode(task.id, filePath)}>
                {filePath}
              </button>
            ) : <code>{filePath}</code>}
          </li>
        ))}
      </ul>
      <GuidanceList guidance={taskGuidance} />
      {actions?.canWriteGuidance ? (
        <AddGuidanceForm scope="task" targetId={task.id} onAdd={actions.onAddGuidance} />
      ) : null}
      <AttemptList title="Attempts" attempts={taskAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}
