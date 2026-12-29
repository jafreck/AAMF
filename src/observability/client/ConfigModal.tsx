import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConfigDocument, ConfigSummary } from '../model.ts';

export interface ConfigModalProps {
  readonly summary: ConfigSummary | null;
  readonly loadConfig: () => Promise<ConfigDocument>;
  readonly onClose: () => void;
}

type ConfigTab = 'summary' | 'json';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function formatJsonValue(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function ConfigModal({ summary, loadConfig, onClose }: ConfigModalProps) {
  const [tab, setTab] = useState<ConfigTab>('summary');
  const [configDoc, setConfigDoc] = useState<ConfigDocument | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const backdropPressedRef = useRef(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void loadConfig().then(
      loaded => {
        if (!cancelled) {
          setConfigDoc(loaded);
          setLoading(false);
        }
      },
      err => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      },
    );
    return () => { cancelled = true; };
  }, [loadConfig]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const jsonText = useMemo(
    () => (configDoc ? formatJsonValue(configDoc.config) : ''),
    [configDoc],
  );

  const handleCopy = async () => {
    if (!jsonText) return;
    try {
      await navigator.clipboard.writeText(jsonText);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const raw = configDoc ? asRecord(configDoc.config) : null;
  const source = asRecord(raw?.source);
  const target = asRecord(raw?.target);
  const oracle = asRecord(target?.oracle);
  const checks = asRecord(raw?.checks);
  const budgets = asRecord(raw?.budgets);
  const policy = asRecord(raw?.policy);
  const agents = asRecord(raw?.agents);
  const models = asRecord(agents?.models);
  const guidance = asStringArray(raw?.guidance);
  const includeGlobs = asStringArray(source?.include);
  const excludeGlobs = asStringArray(source?.exclude);
  const entryPoints = asStringArray(source?.entryPoints);
  const allowedDeps = asStringArray(policy?.allowedDependencies);
  const prohibitedDeps = asStringArray(policy?.prohibitedDependencies);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Repository migration configuration"
      onMouseDown={e => { backdropPressedRef.current = e.target === e.currentTarget; }}
      onClick={e => {
        if (backdropPressedRef.current && e.target === e.currentTarget) onClose();
        backdropPressedRef.current = false;
      }}
    >
      <div className="config-modal" onClick={e => e.stopPropagation()}>
        <header className="modal-head">
          <div className="modal-title-group">
            <h3>Repository Config</h3>
            {summary ? <span className="modal-meta">{summary.name}</span> : null}
          </div>
          <div className="modal-actions">
            <div className="seg">
              <button type="button" className={tab === 'summary' ? 'on' : ''} onClick={() => setTab('summary')}>
                Summary
              </button>
              <button type="button" className={tab === 'json' ? 'on' : ''} onClick={() => setTab('json')}>
                JSON
              </button>
            </div>
            {jsonText ? (
              <button type="button" className="btn-secondary" onClick={() => void handleCopy()}>
                {copied ? 'Copied' : 'Copy JSON'}
              </button>
            ) : null}
            <button ref={closeButtonRef} type="button" className="inspector-action" onClick={onClose}>Close</button>
          </div>
        </header>

        {configDoc?.path ? (
          <div className="config-path-bar mono" title={configDoc.path}>{configDoc.path}</div>
        ) : null}

        <div className="config-modal-body">
          {error ? <div className="setup-error" role="alert">{error}</div> : null}

          {tab === 'json' ? (
            loading ? (
              <div className="code-empty">Loading repository configuration…</div>
            ) : configDoc ? (
              <pre className="config-json-pre">{jsonText}</pre>
            ) : (
              <div className="code-empty">Configuration document unavailable.</div>
            )
          ) : (
            <>
              {summary ? (
                <>
                  <h4>Workspace</h4>
                  <div className="kv tabular-nums">
                    <span>Name</span><strong>{summary.name}</strong>
                    <span>Source</span><code>{summary.sourcePath}</code>
                    <span>Source Languages</span><span>{summary.sourceLanguages.join(', ')}</span>
                    {entryPoints.length ? (
                      <>
                        <span>Entry Points</span><code>{entryPoints.join(', ')}</code>
                      </>
                    ) : null}
                    {includeGlobs.length ? (
                      <>
                        <span>Include</span><code>{includeGlobs.join(', ')}</code>
                      </>
                    ) : null}
                    {excludeGlobs.length ? (
                      <>
                        <span>Exclude</span><code>{excludeGlobs.join(', ')}</code>
                      </>
                    ) : null}
                    <span>Target</span><code>{summary.targetPath}</code>
                    <span>Target Language</span><span>{summary.targetLanguage}</span>
                    <span>State Dir</span><code>{summary.stateDir}</code>
                  </div>

                  <h4>Agents &amp; Budgets</h4>
                  <div className="kv tabular-nums">
                    <span>Runtime</span><code>{summary.runtime}</code>
                    <span>Concurrency</span><strong>{summary.concurrency}</strong>
                    {typeof agents?.timeoutMs === 'number' ? (
                      <>
                        <span>Agent Timeout</span><span>{Math.round(agents.timeoutMs / 1000)}s</span>
                      </>
                    ) : null}
                    {models && Object.keys(models).length ? (
                      <>
                        <span>Models</span><code>{JSON.stringify(models)}</code>
                      </>
                    ) : null}
                    <span>Max Repairs</span><span>{summary.maxRepairAttempts}</span>
                    <span>Max Reviews</span><span>{summary.maxReviewRounds}</span>
                    {typeof budgets?.maxReplans === 'number' ? (
                      <>
                        <span>Max Replans</span><span>{budgets.maxReplans}</span>
                      </>
                    ) : null}
                    <span>On Exhausted</span><span>{summary.onExhausted}</span>
                    {typeof budgets?.tokenBudget === 'number' ? (
                      <>
                        <span>Token Budget</span><span>{budgets.tokenBudget.toLocaleString()}</span>
                      </>
                    ) : null}
                  </div>

                  <h4>Checks &amp; Oracle</h4>
                  <div className="kv tabular-nums">
                    <span>Lint</span><span>{summary.lintMode}</span>
                    <span>Review</span><span>{summary.reviewMode}</span>
                    {typeof checks?.autoFormat === 'boolean' ? (
                      <>
                        <span>Auto-Format</span><span>{checks.autoFormat ? 'enabled' : 'disabled'}</span>
                      </>
                    ) : null}
                    {typeof checks?.offline === 'boolean' ? (
                      <>
                        <span>Offline</span><span>{checks.offline ? 'yes' : 'no'}</span>
                      </>
                    ) : null}
                    <span>Oracle</span><span>{summary.hasOracle ? 'configured' : 'none'}</span>
                    {typeof oracle?.command === 'string' ? (
                      <>
                        <span>Oracle Command</span><code>{oracle.command}</code>
                      </>
                    ) : null}
                    {typeof oracle?.confinement === 'string' ? (
                      <>
                        <span>Confinement</span><span>{oracle.confinement}</span>
                      </>
                    ) : null}
                    {typeof oracle?.network === 'string' ? (
                      <>
                        <span>Oracle Network</span><span>{oracle.network}</span>
                      </>
                    ) : null}
                  </div>

                  {policy ? (
                    <>
                      <h4>Dependency Policy</h4>
                      <div className="kv">
                        <span>External Deps</span>
                        <span>{policy.allowExternalDependencies === false ? 'disallowed' : 'allowed'}</span>
                        {allowedDeps.length ? (
                          <>
                            <span>Allowed</span><code>{allowedDeps.join(', ')}</code>
                          </>
                        ) : null}
                        {prohibitedDeps.length ? (
                          <>
                            <span>Prohibited</span><code>{prohibitedDeps.join(', ')}</code>
                          </>
                        ) : null}
                      </div>
                    </>
                  ) : null}

                  {guidance.length ? (
                    <>
                      <h4>Configured Guidance ({guidance.length})</h4>
                      <ul className="compact-list">
                        {guidance.map((entry, idx) => (
                          <li key={idx}>{entry}</li>
                        ))}
                      </ul>
                    </>
                  ) : null}
                </>
              ) : (
                <div className="code-empty">No configuration loaded.</div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
