import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from 'react';
import type { ControlStateResponse, DashboardSnapshot } from '../model.ts';
import type { BannerErrorState } from './banner.ts';
import {
  createContainerExpansionState,
  reconcileContainerExpansion,
} from './graph-model.ts';

export interface UseSnapshotStreamOptions {
  readonly initialRun: DashboardSnapshot;
  readonly managedActive: boolean;
  readonly onControlState: (next: ControlStateResponse) => void;
  readonly setBannerErrors: Dispatch<SetStateAction<BannerErrorState>>;
  readonly onInvalidation?: () => void;
}

export function useSnapshotStream({
  initialRun,
  managedActive,
  onControlState,
  setBannerErrors,
  onInvalidation,
}: UseSnapshotStreamOptions) {
  const [snapshot, setSnapshot] = useState<DashboardSnapshot>(initialRun);
  const [expansion, setExpansion] = useState(() => createContainerExpansionState(initialRun));
  const [nowMs, setNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const callbacksRef = useRef({ onControlState, onInvalidation });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    callbacksRef.current = { onControlState, onInvalidation };
  }, [onControlState, onInvalidation]);

  const refreshSnapshot = useCallback(async (): Promise<string | null> => {
    const seq = ++refreshSeqRef.current;
    try {
      const res = await fetch('/api/snapshot');
      if (!mountedRef.current || seq !== refreshSeqRef.current) return null;
      if (!res.ok) {
        setBannerErrors(prev => ({ ...prev, snapshotError: `Failed to refresh snapshot (HTTP ${res.status})` }));
        return null;
      }
      const parsed: DashboardSnapshot = await res.json();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return null;
      setSnapshot(parsed);
      setExpansion(prev => reconcileContainerExpansion(prev, parsed));
      setBannerErrors(prev => (prev.snapshotError === null ? prev : { ...prev, snapshotError: null }));
      return parsed.run?.id ?? null;
    } catch (error) {
      if (mountedRef.current && seq === refreshSeqRef.current) {
        setBannerErrors(prev => ({
          ...prev,
          snapshotError: `Failed to refresh snapshot: ${error instanceof Error ? error.message : String(error)}`,
        }));
      }
      return null;
    }
  }, [setBannerErrors]);

  useEffect(() => {
    let cancelled = false;
    let hadDisconnect = false;
    const loadControl = async () => {
      try {
        const res = await fetch('/api/control');
        if (cancelled || !res.ok) return;
        const parsed: ControlStateResponse = await res.json();
        if (!cancelled) callbacksRef.current.onControlState(parsed);
      } catch (error) {
        if (!cancelled) {
          setBannerErrors(prev => ({
            ...prev,
            snapshotError: `Failed to refresh control state: ${error instanceof Error ? error.message : String(error)}`,
          }));
        }
      }
    };
    const events = new EventSource('/api/events');
    events.onopen = () => {
      if (cancelled) return;
      setBannerErrors(prev => (prev.sseError === null ? prev : { ...prev, sseError: null }));
      if (hadDisconnect) {
        hadDisconnect = false;
        void loadControl();
      }
    };
    events.onerror = () => {
      if (cancelled) return;
      hadDisconnect = true;
      setBannerErrors(prev => ({ ...prev, sseError: 'Live updates disconnected; retrying...' }));
    };
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (!cancelled) void refreshSnapshot();
      }, 250);
    };
    events.addEventListener('invalidation', () => {
      scheduleRefresh();
      callbacksRef.current.onInvalidation?.();
    });
    events.addEventListener('control', event => {
      if (cancelled || !(event instanceof MessageEvent)) return;
      try {
        const parsed: ControlStateResponse = JSON.parse(String(event.data));
        callbacksRef.current.onControlState(parsed);
      } catch (error) {
        setBannerErrors(prev => ({
          ...prev,
          snapshotError: `Failed to parse live control update: ${error instanceof Error ? error.message : String(error)}`,
        }));
      }
    });
    return () => {
      cancelled = true;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      events.close();
    };
  }, [refreshSnapshot, setBannerErrors]);

  const isRunning = snapshot.live.active || managedActive;

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isRunning]);

  const setExpandedSet = useCallback((next: ReadonlySet<string>) => {
    setExpansion(prev => ({ ...prev, expanded: next }));
  }, []);

  const collapseAllContainers = useCallback(() => {
    setExpandedSet(new Set());
  }, [setExpandedSet]);

  const toggleContainerExpanded = useCallback((containerId: string) => {
    setExpansion(prev => {
      const next = new Set(prev.expanded);
      if (next.has(containerId)) next.delete(containerId);
      else next.add(containerId);
      return { ...prev, expanded: next };
    });
  }, []);

  return {
    snapshot,
    expansion,
    nowMs,
    isRunning,
    refreshSnapshot,
    setExpandedSet,
    collapseAllContainers,
    toggleContainerExpanded,
  };
}
