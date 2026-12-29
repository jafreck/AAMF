import { useEffect, useState } from 'react';
import type { GuidanceScope, Stop } from '../../contracts.ts';
import type { RetryPreview } from '../model.ts';

export interface RetryPanelProps {
  readonly target: string;
  readonly label: string;
  readonly preview: RetryPreview | null;
  readonly loadingPreview: boolean;
  readonly previewError: string | null;
  readonly onSubmit: (options: {
    readonly until?: Stop;
    readonly model?: string;
    readonly guidance?: readonly string[];
  }) => Promise<void>;
  readonly onCancel: () => void;
}

const retryStops: readonly { readonly value: Stop; readonly label: string }[] = [
  { value: 'final', label: 'final' },
  { value: 'skeleton', label: 'skeleton' },
  { value: 'plan', label: 'plan' },
];

export function RetryPanel({
  target,
  label,
  preview,
  loadingPreview,
  previewError,
  onSubmit,
  onCancel,
}: RetryPanelProps) {
  const [guidanceText, setGuidanceText] = useState('');
  const [model, setModel] = useState('');
  const [until, setUntil] = useState<Stop>('final');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
  }, [target]);

  const confirm = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const guidance = guidanceText
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean);
      await onSubmit({
        until,
        model: model.trim() || undefined,
        guidance: guidance.length ? guidance : undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const stopOptions: readonly { readonly value: Stop; readonly label: string }[] = preview
    ? [...retryStops, { value: `unit:${preview.unitId}`, label: `unit:${preview.unitId}` }]
    : retryStops;

  return (
    <div className="action-panel">
      <div className="action-panel-head">
        <strong>Retry Preview · {label}</strong>
        <button type="button" className="inspector-action" onClick={onCancel} disabled={submitting}>Cancel</button>
      </div>
      {loadingPreview ? (
        <p className="prose">Computing DAG impact...</p>
      ) : previewError ? (
        <div className="setup-error">{previewError}</div>
      ) : preview ? (
        <div className="retry-impact">
          <div className="retry-impact-row">
            <span className="pill" data-status="failed">
              Will reset: {preview.invalidatedUnits.length} unit{preview.invalidatedUnits.length === 1 ? '' : 's'}, {preview.invalidatedTasks.length} task{preview.invalidatedTasks.length === 1 ? '' : 's'}
            </span>
            <span className="pill" data-status="done">
              Preserved: {preview.preservedUnits.length} unit{preview.preservedUnits.length === 1 ? '' : 's'}, {preview.preservedTasks.length} task{preview.preservedTasks.length === 1 ? '' : 's'}
            </span>
          </div>
          {preview.invalidatedUnits.length ? (
            <div className="retry-impact-list">
              <span>Units reset: </span>
              {preview.invalidatedUnits.map(u => <code key={u}>{u}</code>)}
            </div>
          ) : null}
          {preview.invalidatedTasks.length ? (
            <div className="retry-impact-list">
              <span>Tasks reset: </span>
              {preview.invalidatedTasks.slice(0, 12).map(t => <code key={t}>{t}</code>)}
              {preview.invalidatedTasks.length > 12 ? <span>+{preview.invalidatedTasks.length - 12} more</span> : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <label className="form-field">
        <span>Guidance (optional, one per line)</span>
        <textarea
          className="control-textarea"
          rows={3}
          value={guidanceText}
          onChange={e => setGuidanceText(e.target.value)}
          placeholder="Add instructions for the retry..."
        />
      </label>

      <div className="action-inline-fields">
        <label className="form-field">
          <span>Model override</span>
          <input
            type="text"
            className="control-input mono"
            value={model}
            onChange={e => setModel(e.target.value)}
            placeholder="default"
          />
        </label>
        <label className="form-field">
          <span>Until</span>
          <select
            className="control-select"
            value={until}
            onChange={e => {
              const matched = stopOptions.find(opt => opt.value === e.target.value);
              if (matched) setUntil(matched.value);
            }}
          >
            {stopOptions.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
          </select>
        </label>
      </div>

      {error ? <div className="setup-error">{error}</div> : null}

      <div className="action-panel-footer">
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={submitting}>Cancel</button>
        <button
          type="button"
          className="btn-primary"
          disabled={submitting || loadingPreview || !preview}
          onClick={() => void confirm()}
        >
          {submitting ? 'Starting retry...' : 'Confirm Retry'}
        </button>
      </div>
    </div>
  );
}

export function ReplanPanel({
  unitId,
  onSubmit,
  onCancel,
}: {
  readonly unitId: string;
  readonly onSubmit: (options: { readonly reason?: string; readonly guidance?: readonly string[] }) => Promise<void>;
  readonly onCancel: () => void;
}) {
  const [reason, setReason] = useState('');
  const [guidanceText, setGuidanceText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setSubmitting(true);
    setError(null);
    try {
      const guidance = guidanceText.split('\n').map(l => l.trim()).filter(Boolean);
      await onSubmit({
        reason: reason.trim() || undefined,
        guidance: guidance.length ? guidance : undefined,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="action-panel">
      <div className="action-panel-head">
        <strong>Replan Unit · {unitId}</strong>
        <button type="button" className="inspector-action" onClick={onCancel} disabled={submitting}>Cancel</button>
      </div>
      <label className="form-field">
        <span>Reason</span>
        <input
          type="text"
          className="control-input"
          value={reason}
          onChange={e => setReason(e.target.value)}
          placeholder="Why should planner revise this unit?"
        />
      </label>
      <label className="form-field">
        <span>Additional guidance (optional)</span>
        <textarea
          className="control-textarea"
          rows={2}
          value={guidanceText}
          onChange={e => setGuidanceText(e.target.value)}
          placeholder="Scope or decomposition notes..."
        />
      </label>
      {error ? <div className="setup-error">{error}</div> : null}
      <div className="action-panel-footer">
        <button type="button" className="btn-secondary" onClick={onCancel} disabled={submitting}>Cancel</button>
        <button type="button" className="btn-primary" onClick={() => void confirm()} disabled={submitting}>
          {submitting ? 'Replanning...' : 'Run Replan'}
        </button>
      </div>
    </div>
  );
}

export function AddGuidanceForm({
  scope,
  targetId,
  onAdd,
}: {
  readonly scope: GuidanceScope;
  readonly targetId: string | null;
  readonly onAdd: (input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string }) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) {
    return (
      <button type="button" className="inspector-action guidance-add-btn" onClick={() => setOpen(true)}>
        + Add {scope} guidance
      </button>
    );
  }

  const save = async () => {
    const trimmed = body.trim();
    if (!trimmed) return;
    setSaving(true);
    setError(null);
    try {
      await onAdd({ scope, targetId, body: trimmed });
      setBody('');
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="action-panel">
      <label className="form-field">
        <span>New {scope} guidance{targetId ? ` (${targetId})` : ''}</span>
        <textarea
          className="control-textarea"
          rows={2}
          value={body}
          onChange={e => setBody(e.target.value)}
          placeholder="Instruction persisted for future attempts..."
        />
      </label>
      {error ? <div className="setup-error">{error}</div> : null}
      <div className="action-panel-footer">
        <button type="button" className="btn-secondary" onClick={() => setOpen(false)} disabled={saving}>Cancel</button>
        <button type="button" className="btn-primary" onClick={() => void save()} disabled={saving || !body.trim()}>
          {saving ? 'Saving...' : 'Save'}
        </button>
      </div>
    </div>
  );
}
