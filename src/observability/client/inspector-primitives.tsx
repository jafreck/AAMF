import type { ReactNode } from 'react';
import type { CheckResult, GuidanceRecord, Issue } from '../../contracts.ts';
import type { AttemptRecord } from '../../state/store.ts';
import type { DashboardStageStep } from '../model.ts';
import { formatAttemptKind, formatDuration, isBlockingFinding } from './format.ts';
import type { Selection } from './selection.ts';

export function InspectorShell({
  title,
  actionLabel,
  onAction,
  children,
}: {
  readonly title: string;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  readonly children: ReactNode;
}) {
  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{title}</h3>
        {actionLabel && onAction ? (
          <button type="button" className="inspector-action" onClick={onAction}>{actionLabel}</button>
        ) : null}
      </div>
      {children}
    </aside>
  );
}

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
    <InspectorShell title={title} actionLabel="Close" onAction={onClose}>
      <p className="prose">{message}</p>
    </InspectorShell>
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
              <span className="tabular-nums">
                <span className="pill" data-status={check.passed ? 'done' : 'failed'}>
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
        {findings.map((finding, index) => {
          const blocking = isBlockingFinding(finding);
          return (
            <div key={`${finding.id}-${index}`} className="finding-card">
              <div className="finding-head">
                <span className="pill" data-status={blocking ? 'failed' : 'pending'}>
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
            <span className="pill" data-status={a.status === 'passed' ? 'done' : a.status}>{a.status}</span>
            {showDuration && a.durationMs !== null ? ` · ${formatDuration(a.durationMs)}` : ''}
          </li>
        ))}
      </ul>
    </>
  );
}

export function StageStepList({
  title,
  stage,
  steps,
  showMeta = false,
  onSelect,
}: {
  readonly title: string;
  readonly stage: 'setup' | 'finalization';
  readonly steps: readonly DashboardStageStep[];
  readonly showMeta?: boolean;
  readonly onSelect: (selection: Selection) => void;
}) {
  if (!steps.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className="compact-list">
        {steps.map(step => (
          <li key={step.id}>
            <button
              type="button"
              className="link-btn"
              onClick={() => onSelect({ kind: 'stage-step', stage, id: step.id })}
            >
              {step.kind === 'oracle' ? '◆ ' : ''}{step.label}
            </button>{' '}
            <span className="pill" data-status={step.status}>{step.status}</span>
            {showMeta && step.meta ? ` · ${step.meta}` : ''}
          </li>
        ))}
      </ul>
    </>
  );
}

export function GuidanceList({
  title = 'Active Guidance',
  guidance,
  showScope = false,
}: {
  readonly title?: string;
  readonly guidance: readonly GuidanceRecord[];
  readonly showScope?: boolean;
}) {
  if (!guidance.length) return null;
  return (
    <>
      <h4>{title}</h4>
      <ul className="compact-list">
        {guidance.map(g => (
          <li key={g.id}>
            {showScope ? (
              <>
                <strong>[{g.scope}{g.targetId ? `:${g.targetId}` : ''}]</strong>{' '}
              </>
            ) : null}
            {g.body}
          </li>
        ))}
      </ul>
    </>
  );
}

export function DiagnosticsBox({
  title = 'Diagnostics',
  text,
}: {
  readonly title?: string;
  readonly text: string | null;
}) {
  if (!text) return null;
  return (
    <div className="diag-box">
      <h4>{title}</h4>
      <pre>{text}</pre>
    </div>
  );
}
