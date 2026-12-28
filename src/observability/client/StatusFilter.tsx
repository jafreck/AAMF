import { useEffect, useRef, useState } from 'react';

export interface StatusFilterProps {
  readonly options: readonly string[];
  readonly selected: ReadonlySet<string>;
  readonly counts: ReadonlyMap<string, number>;
  readonly onToggle: (status: string) => void;
  readonly onClear: () => void;
}

export function StatusFilter({ options, selected, counts, onToggle, onClear }: StatusFilterProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const count = selected.size;
  const label = count === 0
    ? 'Status'
    : count === 1
      ? `Status: ${[...selected][0]}`
      : `Status (${count})`;

  return (
    <div className="status-dropdown" ref={rootRef}>
      <button
        type="button"
        className={`status-dropdown-trigger${count > 0 ? ' active' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
      >
        <span>{label}</span>
        <span className="status-dropdown-caret" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>

      {open ? (
        <div className="status-dropdown-menu" role="listbox" aria-multiselectable="true" aria-label="Filter by status">
          <div className="status-dropdown-list">
            {options.map(status => {
              const checked = selected.has(status);
              const itemCount = counts.get(status) ?? 0;
              return (
                <label
                  key={status}
                  className={`status-dropdown-item${!checked && itemCount === 0 ? ' muted' : ''}`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggle(status)}
                  />
                  <span className="status-swatch" data-status={status} aria-hidden="true" />
                  <span className="status-dropdown-name">{status}</span>
                  <span className="status-dropdown-count tabular-nums">{itemCount}</span>
                </label>
              );
            })}
          </div>
          {count > 0 ? (
            <div className="status-dropdown-footer">
              <button type="button" className="link-btn" onClick={onClear}>Clear all</button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
