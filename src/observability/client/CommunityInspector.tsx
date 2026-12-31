import { useEffect, useMemo, useState } from 'react';
import type { DashboardLoreCommunityDetail, DashboardLoreGraph } from '../../contracts.ts';
import type { DashboardSnapshot } from '../model.ts';
import { DiagnosticsBox, InspectorShell, MissingEntity } from './inspector-primitives.tsx';
import { disambiguateCommunityLabels } from './lore-model.ts';
import { CommunityFlags, formatCommunityStats, formatLineRanges } from './lore-shared.tsx';
import type { Selection } from './selection.ts';

type CommunityDetailState =
  | { readonly status: 'loading' }
  | { readonly status: 'missing' }
  | { readonly status: 'error'; readonly message: string }
  | { readonly status: 'ready'; readonly detail: DashboardLoreCommunityDetail | null };

export function CommunityInspector({
  snapshot,
  lore,
  communityId,
  refreshKey,
  onSelect,
  onDrillDown,
}: {
  readonly snapshot: DashboardSnapshot;
  readonly lore?: DashboardLoreGraph | null;
  readonly communityId: string;
  readonly refreshKey?: string;
  readonly onSelect: (selection: Selection) => void;
  readonly onDrillDown?: (parentId: string | null) => void;
}) {
  const [state, setState] = useState<CommunityDetailState>({ status: 'loading' });

  useEffect(() => {
    const controller = new AbortController();
    setState(prev => (prev.status === 'ready' && prev.detail?.id === communityId ? prev : { status: 'loading' }));
    void (async () => {
      try {
        const res = await fetch(`/api/lore/community?id=${encodeURIComponent(communityId)}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (res.status === 404) {
          setState({ status: 'missing' });
          return;
        }
        if (!res.ok) {
          setState({ status: 'error', message: `Failed to load community detail (HTTP ${res.status})` });
          return;
        }
        const parsed: DashboardLoreCommunityDetail | null = await res.json();
        if (controller.signal.aborted) return;
        setState({ status: 'ready', detail: parsed });
      } catch (error) {
        if (controller.signal.aborted) return;
        setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      controller.abort();
    };
  }, [communityId, refreshKey]);

  const displayLabels = useMemo(
    () => (lore ? disambiguateCommunityLabels(lore.nodes) : new Map<string, string>()),
    [lore],
  );
  const unitById = useMemo(
    () => new Map(snapshot.units.map(u => [u.id, u])),
    [snapshot.units],
  );
  const { outgoing, incoming } = useMemo(() => {
    if (!lore) return { outgoing: [], incoming: [] };
    return {
      outgoing: lore.edges.filter(edge => edge.from === communityId).sort((a, b) => b.weight - a.weight),
      incoming: lore.edges.filter(edge => edge.to === communityId).sort((a, b) => b.weight - a.weight),
    };
  }, [lore, communityId]);

  if (state.status === 'missing') {
    return (
      <MissingEntity
        title="Community Not Found"
        message={`Community ${communityId} is no longer in the current Lore index.`}
        onClose={() => onSelect(null)}
      />
    );
  }

  const node = lore?.nodes.find(n => n.id === communityId) ?? null;
  const detail = state.status === 'ready' && state.detail?.id === communityId ? state.detail : null;
  const inCycle = lore ? lore.cycles.some(cycle => cycle.includes(communityId)) : false;

  const title = displayLabels.get(communityId) ?? detail?.label ?? communityId;
  const canDrillDown = node?.canDrillDown ?? detail?.canDrillDown ?? false;
  const fileCount = detail?.fileCount ?? node?.fileCount ?? 0;
  const totalLines = detail?.totalLines ?? node?.totalLines ?? 0;
  const symbolCount = detail?.symbolCount ?? node?.symbolCount ?? 0;
  const kind = detail?.kind ?? node?.kind ?? 'community';
  const level = detail?.level ?? node?.level ?? 0;
  const hubSymbols = detail?.hubSymbols ?? node?.hubSymbols ?? [];
  const hasEntryPoint = detail?.hasEntryPoint ?? node?.hasEntryPoint ?? false;
  const hasSplitFile = detail?.hasSplitFile ?? node?.hasSplitFile ?? false;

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
        <span>Size</span><strong>{formatCommunityStats(fileCount, totalLines, symbolCount)}</strong>
        {hasEntryPoint || hasSplitFile || inCycle ? (
          <>
            <span>Flags</span>
            <span className="pill-row">
              <CommunityFlags hasEntryPoint={hasEntryPoint} hasSplitFile={hasSplitFile} inCycle={inCycle} />
            </span>
          </>
        ) : null}
      </div>

      <h4>Target Unit Ownership</h4>
      {state.status === 'loading' ? (
        <p className="prose">Loading community membership…</p>
      ) : state.status === 'error' ? (
        <DiagnosticsBox title="Failed to load detail" text={state.message} />
      ) : detail === null ? (
        <p className="prose">No Lore SCIP index available for this run yet.</p>
      ) : detail.unitOwnership.length === 0 ? (
        <p className="prose">No target units own files in this community (skipped or unmapped).</p>
      ) : (
        <div className="community-owner-list">
          {detail.unitOwnership.map(owner => {
            const unit = unitById.get(owner.unitId);
            const shownWhole = owner.wholeFiles.slice(0, 8);
            const extraWhole = owner.totalWholeFiles - shownWhole.length;
            const extraPartial = owner.totalPartialFiles - owner.partialFiles.length;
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
                    {owner.totalWholeFiles > 0 ? `${owner.totalWholeFiles} whole` : ''}
                    {owner.totalWholeFiles > 0 && owner.totalPartialFiles > 0 ? ' · ' : ''}
                    {owner.totalPartialFiles > 0 ? `${owner.totalPartialFiles} split` : ''}
                  </span>
                </div>
                <ul className="compact-list community-owner-files">
                  {owner.partialFiles.map(pf => (
                    <li key={`${owner.unitId}:partial:${pf.filePath}`}>
                      <code>{pf.filePath}:{formatLineRanges(pf.ranges)}</code>{' '}
                      <span className="lore-micro-badge lore-badge-split">SPLIT</span>
                    </li>
                  ))}
                  {extraPartial > 0 ? <li className="community-muted">+{extraPartial} more split files</li> : null}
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
      )}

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

      {detail ? (() => {
        const totalFiles = detail.totalWholeFiles + detail.totalPartialFiles;
        const shownFiles = detail.wholeFiles.length + detail.partialFiles.length;
        const shownWhole = detail.wholeFiles.slice(0, 20);
        const extraPartial = detail.totalPartialFiles - detail.partialFiles.length;
        const extraWhole = detail.totalWholeFiles - shownWhole.length;
        return (
          <>
            <h4>
              Constituent Files ({shownFiles < totalFiles ? `showing ${shownFiles} of ${totalFiles}` : totalFiles})
            </h4>
            <ul className="compact-list">
              {detail.partialFiles.map(pf => (
                <li key={`pf:${pf.filePath}`}>
                  <code>{pf.filePath}:{formatLineRanges(pf.ranges)}</code>{' '}
                  <span className="community-muted tabular-nums">({pf.ownedLines}/{pf.totalLines}L)</span>
                </li>
              ))}
              {extraPartial > 0 ? (
                <li className="community-muted">+{extraPartial} more split files</li>
              ) : null}
              {shownWhole.map(file => (
                <li key={`wf:${file}`}><code>{file}</code></li>
              ))}
              {extraWhole > 0 ? (
                <li className="community-muted">+{extraWhole} more files</li>
              ) : null}
            </ul>

            {detail.symbols.length > 0 ? (
              <>
                <h4>
                  Top-Level Symbols ({detail.symbols.length}
                  {detail.truncatedSymbols ? '+' : ''})
                </h4>
                <ul className="compact-list community-symbol-list">
                  {detail.symbols.map(sym => (
                    <li key={sym.id}>
                      <code>{sym.name}</code>{' '}
                      <span className="community-muted">
                        ({sym.kind}) {sym.filePath}:{sym.startLine}–{sym.endLine}
                      </span>
                    </li>
                  ))}
                  {detail.truncatedSymbols ? (
                    <li className="community-muted">Showing first {detail.symbols.length} symbols (server limit)</li>
                  ) : null}
                </ul>
              </>
            ) : null}
          </>
        );
      })() : null}
    </InspectorShell>
  );
}
