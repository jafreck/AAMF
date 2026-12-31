import { useEffect, useMemo, useRef, useState } from 'react';
import type { ConfigDocument, ConfigSummary } from '../model.ts';

export interface ConfigModalProps {
  readonly summary: ConfigSummary | null;
  readonly loadConfig: () => Promise<ConfigDocument>;
  readonly onClose: () => void;
}

export function ConfigModal({ summary, loadConfig, onClose }: ConfigModalProps) {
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
    () => (configDoc ? JSON.stringify(configDoc.config, null, 2) : ''),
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
          {loading ? (
            <div className="code-empty">Loading repository configuration…</div>
          ) : configDoc ? (
            <pre className="config-json-pre">{jsonText}</pre>
          ) : (
            <div className="code-empty">Configuration document unavailable.</div>
          )}
        </div>
      </div>
    </div>
  );
}
