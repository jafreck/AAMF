import { useEffect, useState } from 'react';
import type { CheckpointRecord } from '../../state/store.ts';
import { shortCommit } from './format.ts';

export interface ExportModalProps {
  readonly checkpoints: readonly CheckpointRecord[];
  readonly defaultBranchName: string;
  readonly onExport: (source: string, ref: string, expected?: string) => Promise<CheckpointRecord>;
  readonly onClose: () => void;
}

export function ExportModal({ checkpoints, defaultBranchName, onExport, onClose }: ExportModalProps) {
  const defaultSource = checkpoints.some(cp => cp.name === 'final') ? 'final' : 'head';
  const [source, setSource] = useState(defaultSource);
  const [ref, setRef] = useState(`refs/heads/${defaultBranchName}-migrated`);
  const [expected, setExpected] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<CheckpointRecord | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    setResult(null);
    try {
      const exported = await onExport(source, ref.trim(), expected.trim() || undefined);
      setResult(exported);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="Export migration checkpoint" onClick={onClose}>
      <div className="export-modal" onClick={e => e.stopPropagation()}>
        <header className="modal-head">
          <h3>Export to Git Ref</h3>
          <button type="button" className="inspector-action" onClick={onClose}>Close</button>
        </header>
        <div className="modal-body">
          <p className="prose">
            RAA keeps your working branch untouched. Exporting writes the selected checkpoint commit to a local Git ref.
          </p>
          <label className="form-field">
            <span>Source checkpoint</span>
            <select className="control-select" value={source} onChange={e => setSource(e.target.value)}>
              <option value="head">head (current run tip)</option>
              {checkpoints.map(cp => (
                <option key={cp.name} value={cp.name}>
                  {cp.name} ({shortCommit(cp.commit, 8)})
                </option>
              ))}
            </select>
          </label>
          <label className="form-field">
            <span>Destination Git ref</span>
            <input
              type="text"
              className="control-input mono"
              value={ref}
              onChange={e => setRef(e.target.value)}
              placeholder="refs/heads/my-migration"
            />
          </label>
          <label className="form-field">
            <span>Expected old OID (optional compare-and-swap)</span>
            <input
              type="text"
              className="control-input mono"
              value={expected}
              onChange={e => setExpected(e.target.value)}
              placeholder="Leave blank to use currently observed ref value"
            />
          </label>

          {error ? <div className="setup-error" role="alert">{error}</div> : null}
          {result ? (
            <div className="export-success">
              Exported <code>{result.name}</code> (<code>{shortCommit(result.commit, 12)}</code>) to <code>{ref}</code>.
            </div>
          ) : null}

          <div className="modal-footer">
            <button type="button" className="btn-secondary" onClick={onClose}>Close</button>
            <button
              type="button"
              className="btn-primary"
              disabled={submitting || !ref.trim().startsWith('refs/')}
              onClick={() => void submit()}
            >
              {submitting ? 'Exporting...' : 'Export Ref'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
