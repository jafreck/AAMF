import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import type { DashboardLoreCommunityDetail, DashboardLoreGraph, GuidanceScope, Stop } from '../../contracts.ts';
import type { ConfigSummary, DashboardSnapshot, DashboardStageStep, RetryPreview } from '../model.ts';
import { disambiguateCommunityLabels } from './lore-model.ts';
import {
  attemptDurationMs,
  formatAttemptKind,
  formatAttemptLabel,
  formatAttemptTarget,
  formatCompactCount,
  formatCost,
  formatDuration,
  formatOracleStatus,
  latestReviewFindings,
  shortCommit,
} from './format.ts';
import {
  clampInspectorWidth,
  DEFAULT_INSPECTOR_WIDTH,
  INSPECTOR_STEP_PX,
  maxInspectorWidth,
  MIN_INSPECTOR_WIDTH,
  resizeInspectorFromLeft,
} from './inspector-layout.ts';
import { AddGuidanceForm, ReplanPanel, RetryPanel } from './InspectorControls.tsx';
import {
  AttemptList,
  CheckMatrix,
  DiagnosticsBox,
  FindingsList,
  GuidanceList,
  InspectorShell,
  MissingEntity,
  StageStepList,
} from './inspector-primitives.tsx';
import type { Selection } from './selection.ts';

export interface InspectorActions {
  readonly canMutate: boolean;
  readonly canExport: boolean;
  readonly canReadCode: boolean;
  readonly canWriteGuidance: boolean;
  readonly retryTarget: string | null;
  readonly retryPreview: RetryPreview | null;
  readonly retryPreviewLoading: boolean;
  readonly retryPreviewError: string | null;
  readonly onOpenRetry: (target: string) => void;
  readonly onCloseRetry: () => void;
  readonly onConfirmRetry: (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly onReplanUnit: (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly onAddGuidance: (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => Promise<void>;
  readonly onOpenTaskCode: (taskId: string, initialFile?: string) => void;
  readonly onOpenExport: () => void;
  readonly onOpenConfig?: () => void;
}

export interface InspectorProps {
  readonly snapshot: DashboardSnapshot;
  readonly selection: Selection;
  readonly config?: ConfigSummary | null;
  readonly lore?: DashboardLoreGraph | null;
  readonly communityDetail?: DashboardLoreCommunityDetail | null;
  readonly communityDetailLoading?: boolean;
  readonly communityDetailError?: string | null;
  readonly nowMs?: number;
  readonly actions?: InspectorActions;
  readonly onSelect: (selection: Selection) => void;
  readonly onDrillDownCommunity?: (parentId: string | null) => void;
}

function RunOverviewInspector({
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
            {skipped.map(item => (
              <li key={item.path}>
                <code>{item.path}</code> - {item.reason}
              </li>
            ))}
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

function SetupInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const setupAttempts = snapshot.attempts.filter(a => a.scope === 'setup').reverse();
  return (
    <InspectorShell title="Setup (Stages 0–2)" actionLabel="Close" onAction={() => onSelect(null)}>
      <div className="kv tabular-nums">
        <span>Status</span><strong>{snapshot.setup.status}</strong>
        <span>Steps</span><strong>{snapshot.setup.doneCount}/{snapshot.setup.totalCount}</strong>
        <span>Repairs</span><span>{snapshot.setup.repairCount}</span>
        <span>Cost</span><span>{formatCost(snapshot.setup.cost)}</span>
      </div>
      <StageStepList title="Pipeline Steps" stage="setup" steps={snapshot.setup.steps} onSelect={onSelect} />
      <AttemptList title="Attempts" attempts={setupAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

function FinalizationInspector({
  snapshot,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly onSelect: (selection: Selection) => void;
}) {
  const fin = snapshot.finalization;
  const finAttemptsAsc = snapshot.attempts.filter(a => a.scope === 'finalization');
  const finAttempts = [...finAttemptsAsc].reverse();
  const reviewFindings = latestReviewFindings(finAttemptsAsc);
  return (
    <InspectorShell title="Stage 4: Finalization" actionLabel="Close" onAction={() => onSelect(null)}>
      <div className="kv tabular-nums">
        <span>Status</span><strong>{fin.status}</strong>
        <span>Oracle</span>
        <strong>
          {fin.oracleConfigured && fin.oracleStatus
            ? `◆ ${formatOracleStatus(fin.oracleStatus)}`
            : 'not configured'}
        </strong>
        <span>Repairs / Reviews</span><span>{fin.repairCount} / {fin.reviewCount}</span>
        <span>Final Commit</span><code>{shortCommit(fin.checkpointCommit, 12)}</code>
        <span>Cost</span><span>{formatCost(fin.cost)}</span>
      </div>
      <CheckMatrix title="Latest Workspace Checks" checks={fin.latestChecks} />
      <FindingsList title="Latest Review Findings" findings={reviewFindings} />
      <StageStepList
        title={`Execution Chain (${fin.steps.length})`}
        stage="finalization"
        steps={fin.steps}
        showMeta
        onSelect={onSelect}
      />
      <AttemptList title="Attempts" attempts={finAttempts} onSelect={onSelect} />
    </InspectorShell>
  );
}

function StageStepInspector({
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
  const hasFailedCheck = step.checks.some(c => !c.passed);
  return (
    <InspectorShell
      title={`${step.kind === 'oracle' ? '◆ ' : ''}${step.label}`}
      actionLabel={parentLabel}
      onAction={() => onSelect({ kind: stage })}
    >
      <div className="kv tabular-nums">
        <span>Stage</span><strong>{parentLabel}</strong>
        <span>Kind</span><span>{step.kind}</span>
        <span>Status</span><strong>{step.status}</strong>
        {step.trigger ? (
          <>
            <span>Trigger</span><strong>{step.trigger}</strong>
          </>
        ) : null}
        <span>Duration</span><span>{formatDuration(step.durationMs)}</span>
        <span>Cost</span><span>{formatCost(step.cost)}</span>
        <span>Commit</span><code>{shortCommit(step.commit, 12)}</code>
        {attemptId !== null ? (
          <>
            <span>Attempt</span>
            <span>
              <button type="button" className="link-btn" onClick={() => onSelect({ kind: 'attempt', id: attemptId })}>
                #{attemptId}
              </button>
            </span>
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
      {!hasFailedCheck ? <DiagnosticsBox text={step.diagnostics} /> : null}
    </InspectorShell>
  );
}

function UnitInspector({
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
        {unit.sources?.length ? (
          <>
            <span>Sources</span><span>{unit.sources.length} files · {unit.sourceLines ?? 0} lines</span>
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

function TaskInspector({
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

function resolveAttemptBackTarget(snapshot: DashboardSnapshot, attemptId: number): Selection {
  const attempt = snapshot.attempts.find(a => a.id === attemptId);
  if (!attempt) return null;
  if (attempt.taskId) return { kind: 'task', id: attempt.taskId };
  if (attempt.unitId) return { kind: 'unit', id: attempt.unitId };
  if (attempt.scope === 'setup') {
    const step = snapshot.setup.steps.find(s => s.attemptId === attempt.id);
    return step ? { kind: 'stage-step', stage: 'setup', id: step.id } : { kind: 'setup' };
  }
  if (attempt.scope === 'finalization') {
    const step = snapshot.finalization.steps.find(s => s.attemptId === attempt.id);
    return step ? { kind: 'stage-step', stage: 'finalization', id: step.id } : { kind: 'finalization' };
  }
  return null;
}

function AttemptInspector({
  snapshot,
  attemptId,
  nowMs,
  onSelect,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly attemptId: number;
  readonly nowMs?: number;
  readonly onSelect: (selection: Selection) => void;
}) {
  const attempt = snapshot.attempts.find(a => a.id === attemptId);
  if (!attempt) {
    return (
      <MissingEntity
        title="Attempt Not Found"
        message={`Attempt #${attemptId} is no longer in the ledger.`}
        onClose={() => onSelect(null)}
      />
    );
  }
  const attemptTarget = formatAttemptTarget(attempt);
  const backTarget = resolveAttemptBackTarget(snapshot, attempt.id);
  const hasFailedCheck = attempt.checks.some(c => !c.passed);
  const totalTokens = (attempt.inputTokens ?? 0) + (attempt.outputTokens ?? 0);
  const hasCache = (attempt.cacheRead ?? 0) > 0 || (attempt.cacheWrite ?? 0) > 0;

  return (
    <InspectorShell
      title={formatAttemptLabel(attempt)}
      actionLabel="Back"
      onAction={() => onSelect(backTarget)}
    >
      <div className="kv tabular-nums">
        <span>Attempt</span><strong>#{attempt.id}</strong>
        <span>Step</span><strong>{formatAttemptKind(attempt.kind)}</strong>
        <span>Target</span><code>{attemptTarget}</code>
        <span>Status</span><strong>{attempt.status}</strong>
        <span>Model</span><code>{attempt.model ?? '-'}</code>
        <span>Duration</span><span>{formatDuration(attemptDurationMs(attempt, nowMs))}</span>
        <span>Tokens</span>
        <span title={`Input ${(attempt.inputTokens ?? 0).toLocaleString()} · Output ${(attempt.outputTokens ?? 0).toLocaleString()}`}>
          {formatCompactCount(totalTokens)}
        </span>
        {hasCache ? (
          <>
            <span>Cache R / W</span>
            <span>{formatCompactCount(attempt.cacheRead ?? 0)} / {formatCompactCount(attempt.cacheWrite ?? 0)}</span>
          </>
        ) : null}
        <span>Cost</span><span>{formatCost(attempt.cost)}</span>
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
      {!hasFailedCheck ? <DiagnosticsBox text={attempt.diagnostics} /> : null}
    </InspectorShell>
  );
}

function formatLineRanges(ranges: readonly { readonly start: number; readonly end: number }[]): string {
  return ranges.map(r => (r.start === r.end ? `${r.start}` : `${r.start}–${r.end}`)).join(', ');
}

function CommunityInspector({
  snapshot,
  lore,
  communityId,
  detail,
  loading,
  error,
  onSelect,
  onDrillDown,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly lore?: DashboardLoreGraph | null;
  readonly communityId: string;
  readonly detail?: DashboardLoreCommunityDetail | null;
  readonly loading?: boolean;
  readonly error?: string | null;
  readonly onSelect: (selection: Selection) => void;
  readonly onDrillDown?: (parentId: string | null) => void;
}) {
  const displayLabels = lore ? disambiguateCommunityLabels(lore.nodes) : new Map<string, string>();
  const node = lore?.nodes.find(n => n.id === communityId) ?? null;
  const matchedDetail = detail && detail.id === communityId ? detail : null;
  const unitById = new Map(snapshot.units.map(u => [u.id, u]));
  const inCycle = lore ? lore.cycles.some(cycle => cycle.includes(communityId)) : false;

  const title = displayLabels.get(communityId) ?? matchedDetail?.label ?? communityId;
  const canDrillDown = node?.canDrillDown ?? matchedDetail?.canDrillDown ?? false;
  const fileCount = matchedDetail?.fileCount ?? node?.fileCount ?? 0;
  const totalLines = matchedDetail?.totalLines ?? node?.totalLines ?? 0;
  const symbolCount = matchedDetail?.symbolCount ?? node?.symbolCount ?? 0;
  const kind = matchedDetail?.kind ?? node?.kind ?? 'community';
  const level = matchedDetail?.level ?? node?.level ?? 0;
  const hubSymbols = matchedDetail?.hubSymbols ?? node?.hubSymbols ?? [];
  const hasEntryPoint = node?.hasEntryPoint ?? false;
  const hasSplitFile = node?.hasSplitFile ?? Boolean(matchedDetail?.partialFiles.length);

  const outgoing = lore
    ? lore.edges.filter(edge => edge.from === communityId).sort((a, b) => b.weight - a.weight)
    : [];
  const incoming = lore
    ? lore.edges.filter(edge => edge.to === communityId).sort((a, b) => b.weight - a.weight)
    : [];

  return (
    <InspectorShell title={title} actionLabel="Close" onAction={() => onSelect(null)}>
      {canDrillDown && onDrillDown ? (
        <div className="inspector-action-bar">
          <button type="button" className="btn-primary" onClick={() => onDrillDown(communityId)}>
            Drill into children ▸
          </button>
        </div>
      ) : null}

      <div className="kv tabular-nums">
        <span>ID</span><code>{communityId}</code>
        <span>Kind</span><span>{kind} (level {level})</span>
        <span>Size</span><strong>{fileCount} files · {totalLines} lines · {symbolCount} syms</strong>
        {hasEntryPoint || hasSplitFile || inCycle ? (
          <>
            <span>Flags</span>
            <span className="pill-row">
              {hasEntryPoint ? <span className="lore-micro-badge lore-badge-entry">ENTRY</span> : null}
              {hasSplitFile ? <span className="lore-micro-badge lore-badge-split">SPLIT</span> : null}
              {inCycle ? <span className="lore-micro-badge lore-badge-cycle">CYCLE</span> : null}
            </span>
          </>
        ) : null}
      </div>

      <h4>Target Unit Ownership</h4>
      {loading && !matchedDetail ? (
        <p className="prose">Loading community membership…</p>
      ) : error ? (
        <DiagnosticsBox title="Failed to load detail" text={error} />
      ) : matchedDetail ? (
        matchedDetail.unitOwnership.length === 0 ? (
          <p className="prose">No target units own files in this community (skipped or unmapped).</p>
        ) : (
          <div className="community-owner-list">
            {matchedDetail.unitOwnership.map(owner => {
              const unit = unitById.get(owner.unitId);
              const shownWhole = owner.wholeFiles.slice(0, 8);
              const extraWhole = owner.wholeFiles.length - shownWhole.length;
              return (
                <div key={owner.unitId} className="community-owner-card">
                  <div className="community-owner-head">
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => onSelect({ kind: 'unit', id: owner.unitId })}
                    >
                      <span className="pill" data-status={unit?.status ?? 'pending'}>
                        {owner.unitId}
                        {unit?.jitPending ? ' · JIT' : ''}
                      </span>
                    </button>
                    <span className="tabular-nums community-owner-count">
                      {owner.wholeFiles.length > 0 ? `${owner.wholeFiles.length} whole` : ''}
                      {owner.wholeFiles.length > 0 && owner.partialFiles.length > 0 ? ' · ' : ''}
                      {owner.partialFiles.length > 0 ? `${owner.partialFiles.length} split` : ''}
                    </span>
                  </div>
                  <ul className="compact-list community-owner-files">
                    {owner.partialFiles.map(pf => (
                      <li key={`${owner.unitId}:partial:${pf.filePath}`}>
                        <code>{pf.filePath}:{formatLineRanges(pf.ranges)}</code>{' '}
                        <span className="lore-micro-badge lore-badge-split">SPLIT</span>
                      </li>
                    ))}
                    {shownWhole.map(file => (
                      <li key={`${owner.unitId}:whole:${file}`}>
                        <code>{file}</code>
                      </li>
                    ))}
                    {extraWhole > 0 ? <li className="community-muted">+{extraWhole} more files</li> : null}
                  </ul>
                </div>
              );
            })}
          </div>
        )
      ) : null}

      {outgoing.length > 0 || incoming.length > 0 ? (
        <>
          <h4>Sibling Dependencies</h4>
          <div className="community-dep-list">
            {outgoing.map(edge => (
              <button
                key={`out:${edge.to}`}
                type="button"
                className="community-dep-row"
                onClick={() => onSelect({ kind: 'community', id: edge.to })}
              >
                <span className="community-dep-dir">→</span>
                <span className="community-dep-name">{displayLabels.get(edge.to) ?? edge.to}</span>
                <span className="community-dep-weight tabular-nums">×{edge.weight}</span>
              </button>
            ))}
            {incoming.map(edge => (
              <button
                key={`in:${edge.from}`}
                type="button"
                className="community-dep-row"
                onClick={() => onSelect({ kind: 'community', id: edge.from })}
              >
                <span className="community-dep-dir">←</span>
                <span className="community-dep-name">{displayLabels.get(edge.from) ?? edge.from}</span>
                <span className="community-dep-weight tabular-nums">×{edge.weight}</span>
              </button>
            ))}
          </div>
        </>
      ) : null}

      {hubSymbols.length > 0 ? (
        <>
          <h4>Hub Symbols ({hubSymbols.length})</h4>
          <ul className="compact-list">
            {hubSymbols.map(sym => (
              <li key={sym}><code>{sym}</code></li>
            ))}
          </ul>
        </>
      ) : null}

      {matchedDetail ? (
        <>
          <h4>Constituent Files ({matchedDetail.wholeFiles.length + matchedDetail.partialFiles.length})</h4>
          <ul className="compact-list">
            {matchedDetail.partialFiles.map(pf => (
              <li key={`pf:${pf.filePath}`}>
                <code>{pf.filePath}:{formatLineRanges(pf.ranges)}</code>{' '}
                <span className="community-muted tabular-nums">({pf.ownedLines}/{pf.totalLines}L)</span>
              </li>
            ))}
            {matchedDetail.wholeFiles.slice(0, 20).map(file => (
              <li key={`wf:${file}`}><code>{file}</code></li>
            ))}
            {matchedDetail.wholeFiles.length > 20 ? (
              <li className="community-muted">+{matchedDetail.wholeFiles.length - 20} more files</li>
            ) : null}
          </ul>

          {matchedDetail.symbols.length > 0 ? (
            <>
              <h4>
                Top-Level Symbols ({matchedDetail.symbols.length}
                {matchedDetail.truncatedSymbols ? '+' : ''})
              </h4>
              <ul className="compact-list community-symbol-list">
                {matchedDetail.symbols.slice(0, 30).map(sym => (
                  <li key={sym.id}>
                    <code>{sym.name}</code>{' '}
                    <span className="community-muted">
                      ({sym.kind}) {sym.filePath}:{sym.startLine}–{sym.endLine}
                    </span>
                  </li>
                ))}
                {matchedDetail.symbols.length > 30 || matchedDetail.truncatedSymbols ? (
                  <li className="community-muted">
                    {matchedDetail.truncatedSymbols
                      ? 'Showing first symbols (truncated at server limit)'
                      : `+${matchedDetail.symbols.length - 30} more symbols`}
                  </li>
                ) : null}
              </ul>
            </>
          ) : null}
        </>
      ) : null}
    </InspectorShell>
  );
}

function InspectorContent({
  snapshot,
  selection,
  config,
  lore,
  communityDetail,
  communityDetailLoading,
  communityDetailError,
  nowMs,
  actions,
  onSelect,
  onDrillDownCommunity,
}: InspectorProps) {
  if (!selection) {
    return <RunOverviewInspector snapshot={snapshot} config={config} actions={actions} onSelect={onSelect} />;
  }
  switch (selection.kind) {
    case 'setup':
      return <SetupInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'finalization':
      return <FinalizationInspector snapshot={snapshot} onSelect={onSelect} />;
    case 'stage-step': {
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
    case 'unit':
      return <UnitInspector key={selection.id} snapshot={snapshot} unitId={selection.id} actions={actions} onSelect={onSelect} />;
    case 'task':
      return <TaskInspector key={selection.id} snapshot={snapshot} taskId={selection.id} actions={actions} onSelect={onSelect} />;
    case 'attempt':
      return <AttemptInspector snapshot={snapshot} attemptId={selection.id} nowMs={nowMs} onSelect={onSelect} />;
    case 'community':
      return (
        <CommunityInspector
          key={selection.id}
          snapshot={snapshot}
          lore={lore}
          communityId={selection.id}
          detail={communityDetail}
          loading={communityDetailLoading}
          error={communityDetailError}
          onSelect={onSelect}
          onDrillDown={onDrillDownCommunity}
        />
      );
  }
}

export function Inspector(props: InspectorProps) {
  const [width, setWidth] = useState(() =>
    clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, typeof window !== 'undefined' ? window.innerWidth : 1280),
  );
  const [resizing, setResizing] = useState(false);
  const widthRef = useRef(width);
  widthRef.current = width;

  useEffect(() => {
    const onWindowResize = () => {
      setWidth(prev => clampInspectorWidth(prev, window.innerWidth));
    };
    window.addEventListener('resize', onWindowResize);
    return () => window.removeEventListener('resize', onWindowResize);
  }, []);

  const handleResizePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = widthRef.current;
    const prevCursor = document.body.style.cursor;
    const prevUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    setResizing(true);

    const onMove = (moveEvent: PointerEvent) => {
      setWidth(resizeInspectorFromLeft(startWidth, startX, moveEvent.clientX, window.innerWidth));
    };
    const cleanup = () => {
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevUserSelect;
      setResizing(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }, []);

  const handleResizeKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setWidth(prev => clampInspectorWidth(prev + INSPECTOR_STEP_PX, window.innerWidth));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setWidth(prev => clampInspectorWidth(prev - INSPECTOR_STEP_PX, window.innerWidth));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setWidth(clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, window.innerWidth));
    }
  }, []);

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const maxWidth = maxInspectorWidth(viewportWidth);

  return (
    <>
      <div
        className={`inspector-resizer${resizing ? ' dragging' : ''}`}
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize details panel"
        aria-valuemin={Math.min(MIN_INSPECTOR_WIDTH, maxWidth)}
        aria-valuemax={maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        title="Drag to resize details panel (double-click to reset)"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
        onDoubleClick={() => setWidth(clampInspectorWidth(DEFAULT_INSPECTOR_WIDTH, window.innerWidth))}
      />
      <aside className="inspector" style={{ width }}>
        <InspectorContent {...props} />
      </aside>
    </>
  );
}
