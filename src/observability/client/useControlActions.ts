import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GuidanceScope, Stop } from '../../contracts.ts';
import type { ControlStateResponse, RetryPreview } from '../model.ts';
import { createControlClient } from './api.ts';
import type { BannerErrorState } from './banner.ts';

export interface RetryPreviewState {
  readonly target: string | null;
  readonly preview: RetryPreview | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface UseControlActionsOptions {
  readonly token: string;
  readonly applyControlState: (next: ControlStateResponse) => void;
  readonly setBannerErrors: Dispatch<SetStateAction<BannerErrorState>>;
  readonly refreshSnapshot: () => Promise<string | null>;
}

export function useControlActions({
  token,
  applyControlState,
  setBannerErrors,
  refreshSnapshot,
}: UseControlActionsOptions) {
  const client = useMemo(() => createControlClient(token), [token]);
  const [controlBusy, setControlBusy] = useState(false);
  const [retryState, setRetryState] = useState<RetryPreviewState>({
    target: null,
    preview: null,
    loading: false,
    error: null,
  });
  const mountedRef = useRef(true);
  const retryPreviewSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const closeRetry = useCallback(() => {
    retryPreviewSeqRef.current++;
    setRetryState({ target: null, preview: null, loading: false, error: null });
  }, []);

  const openRetry = useCallback((target: string) => {
    const seq = ++retryPreviewSeqRef.current;
    setRetryState({ target, preview: null, loading: true, error: null });
    void client.previewRetry(target).then(
      preview => {
        if (!mountedRef.current || seq !== retryPreviewSeqRef.current) return;
        setRetryState({ target, preview, loading: false, error: null });
      },
      err => {
        if (!mountedRef.current || seq !== retryPreviewSeqRef.current) return;
        setRetryState({
          target,
          preview: null,
          loading: false,
          error: err instanceof Error ? err.message : String(err),
        });
      },
    );
  }, [client]);

  const confirmRetry = useCallback(async (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.retry(target, options);
      applyControlState(next);
      closeRetry();
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, closeRetry, refreshSnapshot, setBannerErrors]);

  const replanUnit = useCallback(async (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.replan(unitId, options);
      applyControlState(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot, setBannerErrors]);

  const addGuidance = useCallback(async (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    await client.addGuidance(input);
    await refreshSnapshot();
  }, [client, refreshSnapshot, setBannerErrors]);

  const toggleGuidance = useCallback(async (id: number, active: boolean) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      await client.toggleGuidance(id, active);
      await refreshSnapshot();
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    }
  }, [client, refreshSnapshot, setBannerErrors]);

  const start = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.start(until);
      applyControlState(next);
      void refreshSnapshot();
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot, setBannerErrors]);

  const resume = useCallback(async (until: Stop) => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.resume(until);
      applyControlState(next);
      void refreshSnapshot();
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, refreshSnapshot, setBannerErrors]);

  const cancel = useCallback(async () => {
    setControlBusy(true);
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      const next = await client.cancel();
      applyControlState(next);
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    } finally {
      setControlBusy(false);
    }
  }, [applyControlState, client, setBannerErrors]);

  return {
    controlBusy,
    retryState,
    openRetry,
    closeRetry,
    confirmRetry,
    replanUnit,
    addGuidance,
    toggleGuidance,
    start,
    resume,
    cancel,
    preflight: client.preflight,
    exportRef: client.exportRef,
    loadTaskCode: client.taskCode,
    loadTaskCodeFile: client.taskCodeFile,
    loadConfig: client.config,
  };
}
