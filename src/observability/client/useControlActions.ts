import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GuidanceScope, Stop } from '../../contracts.ts';
import type { CheckpointRecord } from '../../state/store.ts';
import type {
  ConfigDocument,
  ControlBootstrap,
  ControlStateResponse,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
} from '../model.ts';
import { createControlClient } from './api.ts';
import {
  type ActiveBannerError,
  type BannerErrorState,
  createBannerErrorState,
  dismissBannerError,
  resolveBannerError,
  setControlBannerError,
} from './banner.ts';

export interface RetryPreviewState {
  readonly target: string | null;
  readonly preview: RetryPreview | null;
  readonly loading: boolean;
  readonly error: string | null;
}

export interface UseControlActionsOptions {
  readonly initialControl: ControlBootstrap;
  readonly refreshSnapshot: () => Promise<string | null>;
}

export interface ControlActionsState {
  readonly control: ControlStateResponse;
  readonly controlBusy: boolean;
  readonly bannerError: ActiveBannerError | null;
  readonly setBannerErrors: Dispatch<SetStateAction<BannerErrorState>>;
  readonly dismissError: () => void;
  readonly applyControlState: (next: ControlStateResponse) => void;
  readonly retryState: RetryPreviewState;
  readonly openRetry: (target: string) => void;
  readonly closeRetry: () => void;
  readonly confirmRetry: (
    target: string,
    options: { readonly until?: Stop; readonly model?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly replanUnit: (
    unitId: string,
    options: { readonly reason?: string; readonly guidance?: readonly string[] },
  ) => Promise<void>;
  readonly addGuidance: (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => Promise<void>;
  readonly toggleGuidance: (id: number, active: boolean) => Promise<void>;
  readonly start: (until: Stop) => Promise<void>;
  readonly resume: (until: Stop) => Promise<void>;
  readonly cancel: () => Promise<void>;
  readonly preflight: () => Promise<PreflightSummary>;
  readonly exportRef: (source: string, ref: string, expected?: string) => Promise<CheckpointRecord>;
  readonly loadTaskCode: (taskId: string) => Promise<TaskCodePayload>;
  readonly loadTaskCodeFile: (taskId: string, side: 'source' | 'target', filePath: string) => Promise<TaskCodeFileResponse>;
  readonly loadConfig: () => Promise<ConfigDocument>;
}

export function useControlActions({
  initialControl,
  refreshSnapshot,
}: UseControlActionsOptions): ControlActionsState {
  const [control, setControl] = useState<ControlStateResponse>({
    config: initialControl.config,
    status: initialControl.status,
    canReadCode: initialControl.canReadCode,
  });
  const client = useMemo(() => createControlClient(initialControl.token), [initialControl.token]);
  const [bannerErrors, setBannerErrors] = useState(() => createBannerErrorState(initialControl.status.lastError));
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

  const applyControlState = useCallback((next: ControlStateResponse) => {
    setControl(next);
    setBannerErrors(prev => setControlBannerError(prev, next.status.lastError));
  }, []);

  const dismissError = useCallback(() => {
    setBannerErrors(dismissBannerError);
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
  }, [applyControlState, client, closeRetry, refreshSnapshot]);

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
  }, [applyControlState, client, refreshSnapshot]);

  const addGuidance = useCallback(async (input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    await client.addGuidance(input);
    await refreshSnapshot();
  }, [client, refreshSnapshot]);

  const toggleGuidance = useCallback(async (id: number, active: boolean) => {
    setBannerErrors(prev => ({ ...prev, actionError: null }));
    try {
      await client.toggleGuidance(id, active);
      await refreshSnapshot();
    } catch (err) {
      setBannerErrors(prev => ({ ...prev, actionError: err instanceof Error ? err.message : String(err) }));
    }
  }, [client, refreshSnapshot]);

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
  }, [applyControlState, client, refreshSnapshot]);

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
  }, [applyControlState, client, refreshSnapshot]);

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
  }, [applyControlState, client]);

  const preflight = useCallback(() => client.preflight(), [client]);
  const exportRef = useCallback(
    (source: string, ref: string, expected?: string) => client.exportRef(source, ref, expected),
    [client],
  );
  const loadTaskCode = useCallback((taskId: string) => client.taskCode(taskId), [client]);
  const loadTaskCodeFile = useCallback(
    (taskId: string, side: 'source' | 'target', filePath: string) => client.taskCodeFile(taskId, side, filePath),
    [client],
  );
  const loadConfig = useCallback(() => client.config(), [client]);

  const bannerError = resolveBannerError(bannerErrors);

  return {
    control,
    controlBusy,
    bannerError,
    setBannerErrors,
    dismissError,
    applyControlState,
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
    preflight,
    exportRef,
    loadTaskCode,
    loadTaskCodeFile,
    loadConfig,
  };
}
