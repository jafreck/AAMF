import { useEffect, useMemo, useRef, useState } from 'react';
import type { CodeFileContent, TaskCodeFileResponse, TaskCodePayload, TaskTargetEntry } from '../model.ts';
import { shortCommit } from './format.ts';

export interface TaskCodeModalProps {
  readonly taskId: string;
  readonly initialFile?: string | null;
  readonly loadCode: (taskId: string) => Promise<TaskCodePayload>;
  readonly loadFile: (taskId: string, side: 'source' | 'target', filePath: string) => Promise<TaskCodeFileResponse>;
  readonly onClose: () => void;
  readonly onRetryTask?: (taskId: string) => void;
}

interface TreeEntry {
  readonly path: string;
  readonly badge?: 'A' | 'M' | 'D' | 'P';
}

interface TreeDir {
  readonly kind: 'dir';
  readonly name: string;
  readonly fullPath: string;
  readonly children: readonly TreeNode[];
  readonly fileCount: number;
}

interface TreeFile {
  readonly kind: 'file';
  readonly name: string;
  readonly path: string;
  readonly badge?: 'A' | 'M' | 'D' | 'P';
}

type TreeNode = TreeDir | TreeFile;

interface MutableDir {
  readonly dirs: Map<string, MutableDir>;
  readonly files: TreeFile[];
}

function changeBadge(change: TaskTargetEntry['change']): 'A' | 'M' | 'D' | 'P' {
  if (change === 'added') return 'A';
  if (change === 'deleted') return 'D';
  if (change === 'planned') return 'P';
  return 'M';
}

function finalizeDir(name: string, fullPath: string, dir: MutableDir): TreeDir {
  const childDirs: TreeDir[] = [];
  for (const [childName, childDir] of [...dir.dirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const built = finalizeDir(childName, fullPath ? `${fullPath}/${childName}` : childName, childDir);
    if (built.children.length === 1 && built.children[0]!.kind === 'dir') {
      const only = built.children[0]!;
      childDirs.push({
        kind: 'dir',
        name: `${built.name}/${only.name}`,
        fullPath: only.fullPath,
        children: only.children,
        fileCount: only.fileCount,
      });
    } else {
      childDirs.push(built);
    }
  }
  const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
  const children: TreeNode[] = [...childDirs, ...files];
  const fileCount = files.length + childDirs.reduce((sum, d) => sum + d.fileCount, 0);
  return { kind: 'dir', name, fullPath, children, fileCount };
}

function buildFileTree(entries: readonly TreeEntry[]): readonly TreeNode[] {
  const root: MutableDir = { dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.path.split('/').filter(Boolean);
    const fileName = parts.pop() ?? entry.path;
    let cursor = root;
    for (const part of parts) {
      let next = cursor.dirs.get(part);
      if (!next) {
        next = { dirs: new Map(), files: [] };
        cursor.dirs.set(part, next);
      }
      cursor = next;
    }
    cursor.files.push({ kind: 'file', name: fileName, path: entry.path, badge: entry.badge });
  }
  return finalizeDir('', '', root).children;
}

function FileTreeSection({
  title,
  count,
  nodes,
  selectedPath,
  collapsedDirs,
  onToggleDir,
  onSelect,
}: {
  readonly title: string;
  readonly count: number;
  readonly nodes: readonly TreeNode[];
  readonly selectedPath: string | null;
  readonly collapsedDirs: ReadonlySet<string>;
  readonly onToggleDir: (key: string) => void;
  readonly onSelect: (filePath: string) => void;
}) {
  const renderNodes = (items: readonly TreeNode[], depth: number) => items.map(node => {
    if (node.kind === 'dir') {
      const dirKey = `${title}:${node.fullPath}`;
      const collapsed = collapsedDirs.has(dirKey);
      return (
        <div key={dirKey}>
          <button
            type="button"
            className="tree-row tree-dir"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            onClick={() => onToggleDir(dirKey)}
          >
            <span className="tree-caret">{collapsed ? '▸' : '▾'}</span>
            <span className="tree-name">{node.name}</span>
            <span className="tree-count tabular-nums">{node.fileCount}</span>
          </button>
          {!collapsed ? renderNodes(node.children, depth + 1) : null}
        </div>
      );
    }
    const active = selectedPath === node.path;
    return (
      <button
        key={node.path}
        type="button"
        className={`tree-row tree-file${active ? ' on' : ''}`}
        style={{ paddingLeft: `${20 + depth * 12}px` }}
        title={node.path}
        onClick={() => onSelect(node.path)}
      >
        <span className="tree-name">{node.name}</span>
        {node.badge ? <span className={`tree-badge tree-badge-${node.badge}`}>{node.badge}</span> : null}
      </button>
    );
  });

  return (
    <div className="tree-section">
      <div className="tree-section-head">
        <span>{title}</span>
        <span className="tabular-nums">{count}</span>
      </div>
      {nodes.length ? renderNodes(nodes, 0) : <div className="tree-empty">No matching files</div>}
    </div>
  );
}

function CodeLines({ file, loading, error }: {
  readonly file: CodeFileContent | null;
  readonly loading: boolean;
  readonly error: string | null;
}) {
  if (error) return <div className="code-empty">{error}</div>;
  if (loading) return <div className="code-empty">Loading file...</div>;
  if (!file) return <div className="code-empty">Select a file from the explorer.</div>;
  if (file.missing) return <div className="code-empty">Not yet written or missing: <code>{file.path}</code></div>;
  if (file.binary) return <div className="code-empty">Binary file cannot be previewed: <code>{file.path}</code></div>;
  const lines = (file.content ?? '').split('\n');
  return (
    <div className="code-scroll">
      {file.truncated ? <div className="code-notice">Truncated to 256 KB preview limit.</div> : null}
      <pre className="code-pre">
        {lines.map((line, index) => (
          <div key={index} className="code-line">
            <span className="code-ln tabular-nums">{index + 1}</span>
            <span className="code-text">{line || ' '}</span>
          </div>
        ))}
      </pre>
    </div>
  );
}

function DiffLines({ diff, loading, error }: {
  readonly diff: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}) {
  if (error) return <div className="code-empty">{error}</div>;
  if (loading) return <div className="code-empty">Loading diff...</div>;
  if (!diff || !diff.trim()) return <div className="code-empty">No diff recorded for this file between base and task commit.</div>;
  const lines = diff.split('\n');
  return (
    <div className="code-scroll">
      <pre className="code-pre">
        {lines.map((line, index) => {
          const kind = line.startsWith('+++') || line.startsWith('---')
            ? 'meta'
            : line.startsWith('@@')
              ? 'hunk'
              : line.startsWith('+')
                ? 'add'
                : line.startsWith('-')
                  ? 'del'
                  : 'ctx';
          return (
            <div key={index} className={`code-line diff-${kind}`}>
              <span className="code-text">{line || ' '}</span>
            </div>
          );
        })}
      </pre>
    </div>
  );
}

export function TaskCodeModal({
  taskId,
  initialFile,
  loadCode,
  loadFile,
  onClose,
  onRetryTask,
}: TaskCodeModalProps) {
  const [payload, setPayload] = useState<TaskCodePayload | null>(null);
  const [indexError, setIndexError] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState('');
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [collapsedDirs, setCollapsedDirs] = useState<ReadonlySet<string>>(new Set());
  const [selectedSource, setSelectedSource] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState<string | null>(null);
  const [rightMode, setRightMode] = useState<'file' | 'diff'>('file');

  const initialFileRef = useRef(initialFile);
  const backdropPressedRef = useRef(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const cacheRef = useRef(new Map<string, TaskCodeFileResponse>());
  const [sourceState, setSourceState] = useState<{ file: CodeFileContent | null; loading: boolean; error: string | null }>({
    file: null, loading: false, error: null,
  });
  const [targetState, setTargetState] = useState<{ file: CodeFileContent | null; diff: string | null; loading: boolean; error: string | null }>({
    file: null, diff: null, loading: false, error: null,
  });

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButtonRef.current?.focus();
    return () => previous?.focus();
  }, []);

  useEffect(() => {
    let cancelled = false;
    cacheRef.current.clear();
    setPayload(null);
    setIndexError(null);
    setSelectedSource(null);
    setSelectedTarget(null);
    setCollapsedDirs(new Set());
    void loadCode(taskId).then(data => {
      if (cancelled) return;
      setPayload(data);
      const preferred = initialFileRef.current;
      const srcInit = preferred && data.sources.includes(preferred) ? preferred : (data.sources[0] ?? null);
      const tgtMatch = preferred ? data.targets.find(t => t.path === preferred)?.path : undefined;
      const tgtInit = tgtMatch ?? data.targets[0]?.path ?? null;
      setSelectedSource(srcInit);
      setSelectedTarget(tgtInit);
    }, err => {
      if (!cancelled) setIndexError(err instanceof Error ? err.message : String(err));
    });
    return () => { cancelled = true; };
  }, [taskId, loadCode]);

  useEffect(() => {
    if (!selectedSource) {
      setSourceState({ file: null, loading: false, error: null });
      return;
    }
    const key = `source:${selectedSource}`;
    const cached = cacheRef.current.get(key);
    if (cached) {
      setSourceState({ file: cached.file, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setSourceState({ file: null, loading: true, error: null });
    void loadFile(taskId, 'source', selectedSource).then(res => {
      if (cancelled) return;
      cacheRef.current.set(key, res);
      setSourceState({ file: res.file, loading: false, error: null });
    }, err => {
      if (!cancelled) setSourceState({ file: null, loading: false, error: err instanceof Error ? err.message : String(err) });
    });
    return () => { cancelled = true; };
  }, [taskId, selectedSource, loadFile]);

  useEffect(() => {
    if (!selectedTarget) {
      setTargetState({ file: null, diff: null, loading: false, error: null });
      return;
    }
    const key = `target:${selectedTarget}`;
    const cached = cacheRef.current.get(key);
    if (cached) {
      setTargetState({ file: cached.file, diff: cached.diff, loading: false, error: null });
      return;
    }
    let cancelled = false;
    setTargetState({ file: null, diff: null, loading: true, error: null });
    void loadFile(taskId, 'target', selectedTarget).then(res => {
      if (cancelled) return;
      cacheRef.current.set(key, res);
      setTargetState({ file: res.file, diff: res.diff, loading: false, error: null });
    }, err => {
      if (!cancelled) setTargetState({ file: null, diff: null, loading: false, error: err instanceof Error ? err.message : String(err) });
    });
    return () => { cancelled = true; };
  }, [taskId, selectedTarget, loadFile]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.target instanceof HTMLInputElement && event.target.value) return;
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const query = fileQuery.trim().toLowerCase();
  const filteredSources = useMemo(
    () => (payload?.sources ?? []).filter(p => !query || p.toLowerCase().includes(query)),
    [payload, query],
  );
  const filteredTargets = useMemo(
    () => (payload?.targets ?? []).filter(t => !query || t.path.toLowerCase().includes(query)),
    [payload, query],
  );
  const sourceTree = useMemo(
    () => buildFileTree(filteredSources.map(path => ({ path }))),
    [filteredSources],
  );
  const targetTree = useMemo(
    () => buildFileTree(filteredTargets.map(t => ({ path: t.path, badge: changeBadge(t.change) }))),
    [filteredTargets],
  );

  const toggleDir = (key: string) => {
    setCollapsedDirs(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Task code for ${taskId}`}
      onMouseDown={e => { backdropPressedRef.current = e.target === e.currentTarget; }}
      onClick={e => {
        if (backdropPressedRef.current && e.target === e.currentTarget) onClose();
        backdropPressedRef.current = false;
      }}
    >
      <div className="code-modal" onClick={e => e.stopPropagation()}>
        <header className="modal-head">
          <div className="modal-title-group">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setExplorerOpen(prev => !prev)}
            >
              {explorerOpen ? 'Hide Files' : 'Files'}
            </button>
            <h3>Task: {taskId}</h3>
            {payload ? (
              <>
                <span className="pill" data-status={payload.status}>{payload.status}</span>
                <span className="modal-meta">unit <code>{payload.unitId}</code></span>
                <span className="modal-meta">commit <code>{shortCommit(payload.commitSha, 9)}</code></span>
              </>
            ) : null}
          </div>
          <div className="modal-actions">
            {onRetryTask ? (
              <button
                type="button"
                className="btn-secondary"
                onClick={() => {
                  onClose();
                  onRetryTask(taskId);
                }}
              >
                Retry Task
              </button>
            ) : null}
            <button ref={closeButtonRef} type="button" className="inspector-action" onClick={onClose}>Close (Esc)</button>
          </div>
        </header>

        {payload?.description ? <div className="code-modal-desc">{payload.description}</div> : null}

        {indexError ? (
          <div className="code-empty">{indexError}</div>
        ) : !payload ? (
          <div className="code-empty">Loading task file index...</div>
        ) : (
          <div className="code-workbench">
            {explorerOpen ? (
              <aside className="code-explorer" aria-label="Task files">
                <div className="code-explorer-search">
                  <input
                    type="search"
                    className="control-input"
                    placeholder="Filter files"
                    value={fileQuery}
                    onChange={e => setFileQuery(e.target.value)}
                  />
                </div>
                <div className="code-explorer-scroll">
                  <FileTreeSection
                    title="Source"
                    count={filteredSources.length}
                    nodes={sourceTree}
                    selectedPath={selectedSource}
                    collapsedDirs={collapsedDirs}
                    onToggleDir={toggleDir}
                    onSelect={setSelectedSource}
                  />
                  <FileTreeSection
                    title="Migrated"
                    count={filteredTargets.length}
                    nodes={targetTree}
                    selectedPath={selectedTarget}
                    collapsedDirs={collapsedDirs}
                    onToggleDir={toggleDir}
                    onSelect={setSelectedTarget}
                  />
                </div>
              </aside>
            ) : null}

            <div className="code-split">
              <section className="code-col">
                <div className="code-col-head">
                  <strong>Source</strong>
                  <code className="code-active-path">{selectedSource ?? 'none'}</code>
                </div>
                <CodeLines file={sourceState.file} loading={sourceState.loading} error={sourceState.error} />
              </section>

              <section className="code-col">
                <div className="code-col-head">
                  <strong>Migrated</strong>
                  <code className="code-active-path">{selectedTarget ?? 'none'}</code>
                  <div className="seg code-mode-seg">
                    <button type="button" className={rightMode === 'file' ? 'on' : ''} onClick={() => setRightMode('file')}>
                      File
                    </button>
                    <button type="button" className={rightMode === 'diff' ? 'on' : ''} onClick={() => setRightMode('diff')}>
                      Diff
                    </button>
                  </div>
                </div>
                {rightMode === 'file'
                  ? <CodeLines file={targetState.file} loading={targetState.loading} error={targetState.error} />
                  : <DiffLines diff={targetState.diff} loading={targetState.loading} error={targetState.error} />}
              </section>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
