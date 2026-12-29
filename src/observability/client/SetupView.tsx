import { useState } from 'react';
import type { Stop } from '../../contracts.ts';
import type { ConfigSummary, ControlStatus, PreflightSummary } from '../model.ts';

export interface SetupViewProps {
  readonly config: ConfigSummary | null;
  readonly controlStatus: ControlStatus;
  readonly onPreflight: () => Promise<PreflightSummary>;
  readonly onStart: (until: Stop) => Promise<void>;
  readonly onViewConfig?: () => void;
}

const launchStops: readonly { readonly value: Stop; readonly label: string }[] = [
  { value: 'final', label: 'Full migration (final)' },
  { value: 'plan', label: 'Stop after Plan (stage 1)' },
  { value: 'skeleton', label: 'Stop after Scaffold (stage 2)' },
  { value: 'init', label: 'Index source only (stage 0)' },
];

export function SetupView({ config, controlStatus, onPreflight, onStart, onViewConfig }: SetupViewProps) {
  const [until, setUntil] = useState<Stop>('final');
  const [preflight, setPreflight] = useState<PreflightSummary | null>(null);
  const [checking, setChecking] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!config) {
    return (
      <div className="empty-pane">
        Waiting for migration run ledger. Start with <code>raa run</code> or open with <code>raa ui -c migration.config.json</code>.
      </div>
    );
  }

  const runCheck = async () => {
    setChecking(true);
    setError(null);
    try {
      setPreflight(await onPreflight());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setChecking(false);
    }
  };

  const handleStart = async () => {
    setStarting(true);
    setError(null);
    try {
      await onStart(until);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  };

  const busy = starting || controlStatus.managedActive;

  return (
    <div className="setup-pane">
      <div className="setup-card">
        <div className="setup-head">
          <div>
            <h2>{config.name}</h2>
            <p className="setup-sub">
              {config.sourceLanguages.join(', ')} → {config.targetLanguage} · runtime <code>{config.runtime}</code> · concurrency {config.concurrency}
            </p>
          </div>
          <span className="pill" data-status={controlStatus.managedActive ? 'running' : 'pending'}>
            {controlStatus.managedActive
              ? (controlStatus.activeAction ?? 'starting')
              : controlStatus.writable
                ? 'ready to start'
                : 'read-only'}
          </span>
        </div>

        <div className="kv setup-kv">
          <span>Source</span><code>{config.sourcePath}</code>
          <span>Target</span><code>{config.targetPath}</code>
          <span>State Dir</span><code>{config.stateDir}</code>
          <span>Checks</span>
          <span>
            lint: <strong>{config.lintMode}</strong> · review: <strong>{config.reviewMode}</strong> · oracle: <strong>{config.hasOracle ? 'configured' : 'none'}</strong>
          </span>
          <span>Budgets</span>
          <span>
            repairs: {config.maxRepairAttempts} · reviews: {config.maxReviewRounds} · on exhausted: {config.onExhausted}
          </span>
        </div>

        {error ? (
          <div className="setup-error" role="alert">{error}</div>
        ) : null}

        <div className="setup-actions">
          <label className="control-select-label">
            <span>Run until</span>
            <select
              className="control-select"
              value={until}
              disabled={checking || busy || !controlStatus.writable}
              onChange={e => {
                const matched = launchStops.find(opt => opt.value === e.target.value);
                if (matched) setUntil(matched.value);
              }}
            >
              {launchStops.map(opt => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
          </label>

          {onViewConfig ? (
            <button type="button" className="btn-secondary" onClick={onViewConfig}>
              View Full Config
            </button>
          ) : null}

          <button
            type="button"
            className="btn-secondary"
            disabled={checking || busy || !controlStatus.writable}
            onClick={() => void runCheck()}
          >
            {checking ? 'Checking...' : 'Run Preflight'}
          </button>

          <button
            type="button"
            className="btn-primary"
            disabled={checking || busy || !controlStatus.writable}
            onClick={() => void handleStart()}
          >
            {busy ? 'Starting...' : 'Start Migration'}
          </button>
        </div>

        {preflight ? (
          <div className="preflight-box">
            <div className="preflight-head">
              <strong>Preflight</strong>
              <span className="pill" data-status={preflight.ok ? 'done' : 'failed'}>
                {preflight.ok ? 'passed' : 'failed'}
              </span>
            </div>
            {preflight.ok ? (
              <div className="kv tabular-nums">
                <span>Node</span><code>{preflight.node ?? '-'}</code>
                <span>Git</span><span>{preflight.gitVersion ?? '-'}{preflight.gitInitRequired ? ' (will init repo)' : ''}</span>
                <span>Source Files</span><span>{preflight.files ?? 0} files · indexers: {preflight.indexers?.join(', ') || 'none'}</span>
                <span>Target Tools</span><code>{preflight.commands?.join(', ') || 'none'}</code>
                <span>Confinement</span><span>{preflight.confinement ?? 'verified'}</span>
                <span>Agent Runtime</span><span>{preflight.agentRuntime ?? config.runtime}{preflight.agentVersion ? ` (${preflight.agentVersion})` : ''}</span>
              </div>
            ) : (
              <p className="prose">{preflight.error ?? 'Preflight check failed'}</p>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
