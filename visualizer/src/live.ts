/**
 * Live SSE stream management, fallback snapshot polling, payload patching,
 * and ticking live wall/agent clocks.
 *
 * @module visualizer/live
 */

import { tickStage4LiveDurations } from './convergence.js';
import { byId, fmtCompact, fmtDuration, isOnline } from './dom.js';
import { inspectEntity } from './inspector.js';
import {
  computeLiveActiveWallMs,
  resolveClientRunStatus,
  snapshotDataKey,
} from './state.js';
import type { ConnectionState, TaskGraphLayout, VisualizerPayload, VisualizerState } from './types.js';
import { renderHeaderAndRail, renderWorkspaces } from './views.js';

export function setConnectionStatus(state: VisualizerState, status: ConnectionState): void {
  state.connectionState = status;
  const pill = byId('connection-pill');
  if (!pill) return;
  const runStatus = resolveClientRunStatus(state.current.snapshot);
  pill.classList.remove('pill-live', 'pill-watching', 'pill-reconnecting', 'pill-static');
  if (status === 'live') {
    const activeWatch = runStatus === 'running' || runStatus === 'waiting';
    pill.classList.add(activeWatch ? 'pill-live' : 'pill-watching');
    pill.innerHTML = `${activeWatch ? '<span class="live-dot"></span>' : ''}<span>LIVE</span>`;
  } else if (status === 'reconnecting') {
    pill.classList.add('pill-reconnecting');
    pill.innerHTML = '<span>RECONNECTING…</span>';
  } else {
    pill.classList.add('pill-static');
    pill.innerHTML = '<span>STATIC SNAPSHOT</span>';
  }
}

export interface ApplyPayloadHooks {
  readonly renderHeader?: (state: VisualizerState) => void;
  readonly renderWorkspaces?: (
    state: VisualizerState,
    forceFit: boolean,
    opts?: { readonly liveTick?: boolean; readonly dataChanged?: boolean },
  ) => void;
  readonly inspect?: typeof inspectEntity;
  readonly fetchImpl?: typeof fetch;
}

export function applyIncomingPayload(
  state: VisualizerState,
  next: VisualizerPayload,
  markLive: boolean,
  hooks: ApplyPayloadHooks = {},
): boolean {
  const prevStage = state.current.snapshot.currentStage;
  const prevDataKey = snapshotDataKey(state.current.snapshot);
  state.current = next;
  state.snapshotReceivedAtMs = Date.now();
  const nextDataKey = snapshotDataKey(next.snapshot);
  const dataChanged = nextDataKey !== prevDataKey;

  if (prevStage < 5 && next.snapshot.currentStage >= 5 && !state.selectedEntity) {
    state.focusedStage = 5;
  } else if (prevStage < 4 && next.snapshot.currentStage >= 4 && !state.selectedEntity) {
    state.focusedStage = 4;
  } else if (
    prevStage < 3
    && next.snapshot.currentStage >= 3
    && state.focusedStage < 3
    && !state.selectedEntity
  ) {
    state.focusedStage = 3;
  }

  const doHeader = hooks.renderHeader ?? renderHeaderAndRail;
  const doWorkspaces = hooks.renderWorkspaces ?? renderWorkspaces;
  const doInspect = hooks.inspect ?? inspectEntity;
  const doFetch = hooks.fetchImpl ?? fetch;

  if (markLive) setConnectionStatus(state, 'live');
  doHeader(state);

  if (
    state.primaryView === 'graph'
    && state.focusedStage === 3
    && state.graphScope === 'unit-tasks'
    && state.scopedUnitId
  ) {
    const targetUnit = state.scopedUnitId;
    const seq = ++state.unitLayoutReqSeq;
    void doFetch(`/api/layout/unit/${encodeURIComponent(targetUnit)}`)
      .then((r) => (r.ok ? (r.json() as Promise<TaskGraphLayout>) : null))
      .then((l) => {
        if (
          seq !== state.unitLayoutReqSeq
          || state.graphScope !== 'unit-tasks'
          || state.scopedUnitId !== targetUnit
        ) {
          return;
        }
        if (l) state.scopedUnitLayout = l;
        doWorkspaces(state, false, { liveTick: true, dataChanged });
      })
      .catch(() => {
        if (
          seq !== state.unitLayoutReqSeq
          || state.graphScope !== 'unit-tasks'
          || state.scopedUnitId !== targetUnit
        ) {
          return;
        }
        doWorkspaces(state, false, { liveTick: true, dataChanged });
      });
  } else {
    doWorkspaces(state, false, { liveTick: true, dataChanged });
  }

  if (state.selectedEntity && dataChanged) {
    void doInspect(state, state.selectedEntity.kind, state.selectedEntity.id, {
      silent: true,
      ...(state.selectedInvocationId ? { invocationId: state.selectedInvocationId } : {}),
    });
  }
  return dataChanged;
}

export function stopFallbackPolling(state: VisualizerState): void {
  if (state.pollTimer != null) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

export function pollSnapshotOnce(
  state: VisualizerState,
  fetchImpl: typeof fetch = fetch,
): void {
  if (!state.config.pollEndpoint || state.pollInFlight) return;
  state.pollInFlight = true;
  void fetchImpl(state.config.pollEndpoint)
    .then((r) => (r.ok ? (r.json() as Promise<VisualizerPayload>) : null))
    .then((next) => {
      if (next && next.snapshot) {
        applyIncomingPayload(
          state,
          next,
          !state.config.liveEndpoint || typeof EventSource === 'undefined',
        );
      }
    })
    .catch(() => {})
    .finally(() => {
      state.pollInFlight = false;
    });
}

export function startFallbackPolling(state: VisualizerState): void {
  if (!state.config.pollEndpoint || state.pollTimer != null) return;
  state.pollTimer = setInterval(() => pollSnapshotOnce(state), 3000);
}

export function connectLiveUpdates(state: VisualizerState): void {
  if (state.config.liveEndpoint && typeof EventSource !== 'undefined') {
    const es = new EventSource(state.config.liveEndpoint);
    es.addEventListener('snapshot', (ev) => {
      try {
        const msg = ev as MessageEvent<string>;
        const next = JSON.parse(msg.data) as VisualizerPayload;
        stopFallbackPolling(state);
        applyIncomingPayload(state, next, true);
      } catch {
        // Ignore malformed SSE frames
      }
    });
    es.onopen = () => {
      stopFallbackPolling(state);
      setConnectionStatus(state, 'live');
    };
    es.onerror = () => {
      setConnectionStatus(state, 'reconnecting');
      startFallbackPolling(state);
    };
  } else if (state.config.pollEndpoint) {
    startFallbackPolling(state);
    pollSnapshotOnce(state);
  }
}

export function startLiveClocks(state: VisualizerState): void {
  if (!isOnline(state.config)) return;

  setInterval(() => {
    const s = state.current.snapshot;
    const rs = resolveClientRunStatus(s);
    if (rs === 'running') {
      const timeVal = byId('kpi-active-time');
      if (timeVal) timeVal.textContent = fmtDuration(computeLiveActiveWallMs(state));
      tickStage4LiveDurations(state);
      document.querySelectorAll<HTMLElement>('.live-agent-clock[data-started-at]').forEach((el) => {
        const st = Date.parse(el.dataset.startedAt ?? '');
        if (Number.isFinite(st)) el.textContent = fmtCompact(Math.max(0, Date.now() - st));
      });
    }
  }, 1000);

  setInterval(() => {
    if (!state.selectedEntity || state.inspectorTab !== 'output' || !state.inspectedDetail) return;
    const targetInvId = state.selectedInvocationId ?? state.inspectedDetail.selectedInvocationId;
    const activeInv = (state.inspectedDetail.invocations ?? []).find((i) => i.id === targetInvId);
    if (activeInv && activeInv.status === 'running') {
      void inspectEntity(state, state.selectedEntity.kind, state.selectedEntity.id, {
        silent: true,
        invocationId: activeInv.id,
      });
    }
  }, 2000);
}
