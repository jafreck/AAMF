import { type Dispatch, type SetStateAction, useEffect, useMemo, useRef, useState } from 'react';
import type { DashboardLoreGraph, DashboardSnapshot } from '../model.ts';
import { type BannerErrorState, setLoreBannerError } from './banner.ts';

function loreScopeMembershipKey(snapshot: DashboardSnapshot): string {
  const runId = snapshot.run?.id ?? '';
  const sourceFingerprint = snapshot.run?.sourceFingerprint ?? '';
  const unitKey = snapshot.units
    .map(u => `${u.id}:${u.root}:${u.sources.length}:${u.sourceLines}`)
    .join(',');
  const passedReplans = snapshot.attempts.filter(a => a.kind === 'replan' && a.status === 'passed').length;
  const skippedCount = snapshot.run?.skippedSources.length ?? 0;
  return `${runId}|${sourceFingerprint}|${unitKey}|r${passedReplans}|s${skippedCount}`;
}

export interface UseLoreNavigationOptions {
  readonly initialRun: DashboardSnapshot;
  readonly initialLore: DashboardLoreGraph | null;
  readonly snapshot: DashboardSnapshot;
  readonly active: boolean;
  readonly invalidationTick: number;
  readonly setBannerErrors: Dispatch<SetStateAction<BannerErrorState>>;
  readonly onResetRun: () => void;
}

export interface LoreNavigationState {
  readonly lore: DashboardLoreGraph | null;
  readonly loreParentId: string | null;
  readonly loreRefreshKey: string;
  readonly setLoreParentId: Dispatch<SetStateAction<string | null>>;
}

export function useLoreNavigation({
  initialRun,
  initialLore,
  snapshot,
  active,
  invalidationTick,
  setBannerErrors,
  onResetRun,
}: UseLoreNavigationOptions): LoreNavigationState {
  const [lore, setLore] = useState<DashboardLoreGraph | null>(initialLore);
  const [loreParentId, setLoreParentId] = useState<string | null>(null);
  const [loreRetryTick, setLoreRetryTick] = useState(0);
  const initialLoreKey = initialLore ? `${loreScopeMembershipKey(initialRun)}|root` : null;
  const loadedLoreKeyRef = useRef<string | null>(initialLoreKey);
  const displayedLoreParentRef = useRef<string | null>(initialLore?.parentId ?? null);
  const loreLoadFailedRef = useRef(false);
  const prevRunIdRef = useRef<string | null>(initialRun.run?.id ?? null);

  const loreScopeKey = useMemo(() => loreScopeMembershipKey(snapshot), [snapshot]);

  useEffect(() => {
    if (invalidationTick > 0 && loreLoadFailedRef.current) {
      setLoreRetryTick(prev => prev + 1);
    }
  }, [invalidationTick]);

  useEffect(() => {
    const currentRunId = snapshot.run?.id ?? null;
    if (prevRunIdRef.current !== currentRunId) {
      prevRunIdRef.current = currentRunId;
      displayedLoreParentRef.current = null;
      loreLoadFailedRef.current = false;
      onResetRun();
      if (loreParentId !== null) {
        setLoreParentId(null);
        return;
      }
    }
    const requestKey = `${loreScopeKey}|${loreParentId ?? 'root'}`;
    if (!active) return;
    if (loadedLoreKeyRef.current === requestKey) return;
    const controller = new AbortController();
    const endpoint = loreParentId ? `/api/lore?parent=${encodeURIComponent(loreParentId)}` : '/api/lore';
    void (async () => {
      try {
        const res = await fetch(endpoint, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.status === 404 && loreParentId !== null) {
          setLoreParentId(null);
          return;
        }
        if (!res.ok) {
          loreLoadFailedRef.current = true;
          if (loreParentId !== displayedLoreParentRef.current) {
            setLoreParentId(displayedLoreParentRef.current);
          }
          setBannerErrors(prev => setLoreBannerError(prev, `Failed to load Lore communities (HTTP ${res.status})`));
          return;
        }
        const parsed: DashboardLoreGraph | null = await res.json();
        if (controller.signal.aborted) return;
        setLore(parsed);
        displayedLoreParentRef.current = parsed?.parentId ?? null;
        loreLoadFailedRef.current = false;
        loadedLoreKeyRef.current = requestKey;
        setBannerErrors(prev => setLoreBannerError(prev, null));
      } catch (error) {
        if (controller.signal.aborted) return;
        loreLoadFailedRef.current = true;
        if (loreParentId !== displayedLoreParentRef.current) {
          setLoreParentId(displayedLoreParentRef.current);
        }
        setBannerErrors(prev => setLoreBannerError(
          prev,
          `Failed to load Lore communities: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    })();
    return () => {
      controller.abort();
    };
  }, [active, loreScopeKey, loreParentId, loreRetryTick, snapshot.run?.id, onResetRun, setBannerErrors]);

  return {
    lore,
    loreParentId,
    loreRefreshKey: `${loreScopeKey}|${loreRetryTick}`,
    setLoreParentId,
  };
}
