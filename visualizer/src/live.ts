/**
 * Live SSE stream management, fallback snapshot polling, payload patching,
 * and ticking live wall/agent clocks.
 *
 * @module visualizer/live
 */

import { byId, isOnline } from './dom.js';
import { inspectEntity, renderInspector } from './inspector.js';
import {
  resolveClientRunStatus,
  snapshotDataKey,
} from './state.js';
import type { ConnectionState, TaskGraphLayout, VisualizerPayload, VisualizerState } from './types.js';
import { renderHeaderAndRail, renderWorkspaces } from './views.js';
import type { RunInvalidation } from '../../src/observability/progress-types.js';
import type { TranscriptTail } from '../../src/observability/inspector/types.js';
import { isCurrentView, type ViewRevision } from './revision.js';

const advertisedRevision = new WeakMap<VisualizerState, RunInvalidation>();
const queuedSnapshot = new WeakSet<VisualizerState>();
const connectedStreams = new WeakSet<VisualizerState>();

export function setConnectionStatus(state: VisualizerState, status: ConnectionState): void {
  state.connectionState = status;
  const pill = byId('connection-pill');
  if (!pill) return;
  const runStatus = resolveClientRunStatus(state.current.snapshot);
  pill.classList.remove('pill-live', 'pill-watching', 'pill-reconnecting', 'pill-static');
  if (status === 'live') {
    const activeWatch = runStatus === 'running' || runStatus === 'waiting';
    pill.classList.add(activeWatch ? 'pill-live' : 'pill-watching');
    pill.innerHTML = '<span>VISUALIZER CONNECTED</span>';
  } else if (status === 'reconnecting') {
    pill.classList.add('pill-reconnecting');
    pill.innerHTML = '<span>STALE · RECONNECTING…</span>';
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
  const before = state.current.snapshot;
  if (next.snapshot.runId === before.runId && next.snapshot.revision !== undefined
    && before.revision !== undefined && next.snapshot.revision < before.revision) return false;
  if (next.snapshot.runId !== before.runId) {
    state.selectedEntity = null;
    state.scopedUnitLayout = null;
    state.scopedUnitId = null;
  }
  const prevDataKey = snapshotDataKey(state.current.snapshot);
  state.current = next;
  state.snapshotReceivedAtMs = Date.now();
  const nextDataKey = snapshotDataKey(next.snapshot);
  const dataChanged = before.runId !== next.snapshot.runId || before.revision !== next.snapshot.revision || nextDataKey !== prevDataKey;
  if (dataChanged) {
    state.historyData = null;
    state.timelineData = null;
    state.inspectedDetail = null;
    state.inspectReqSeq++;
  }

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
      .then((r) => (r.ok ? (r.json() as Promise<TaskGraphLayout & ViewRevision>) : null))
      .then((l) => {
        if (
          seq !== state.unitLayoutReqSeq
          || state.graphScope !== 'unit-tasks'
          || state.scopedUnitId !== targetUnit
        ) {
          return;
        }
        if (l && !isCurrentView(state, l)) return;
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
  if (!state.config.pollEndpoint) return;
  if (state.pollInFlight) {
    queuedSnapshot.add(state);
    return;
  }
  const requested = advertisedRevision.get(state);
  state.pollInFlight = true;
  void fetchImpl(state.config.pollEndpoint)
    .then((r) => {
      if (!r.ok) throw new Error(`Snapshot request failed (${r.status})`);
      return r.json() as Promise<VisualizerPayload>;
    })
    .then((next) => {
      if (!next?.snapshot) throw new Error('Snapshot response is missing run state');
      const latest = advertisedRevision.get(state);
      const { runId, revision, ledgerDegradation } = next.snapshot;
      const acknowledges = latest?.state !== 'ready' || (!ledgerDegradation
        && latest.runId === runId && (revision ?? -1) >= latest.revision);
      if (!acknowledges) {
        setConnectionStatus(state, 'reconnecting');
        startFallbackPolling(state, fetchImpl);
      }
      if ((!acknowledges && !ledgerDegradation) || (latest !== requested && latest?.state !== 'ready')) return;
      applyIncomingPayload(state, next, !ledgerDegradation);
      if (acknowledges && connectedStreams.has(state)) {
        stopFallbackPolling(state);
      }
    })
    .catch(() => {
      setConnectionStatus(state, 'reconnecting');
      startFallbackPolling(state, fetchImpl);
    })
    .finally(() => {
      state.pollInFlight = false;
      if (queuedSnapshot.delete(state) || advertisedRevision.get(state) !== requested) pollSnapshotOnce(state, fetchImpl);
    });
}

export function startFallbackPolling(state: VisualizerState, fetchImpl: typeof fetch = fetch): void {
  if (!state.config.pollEndpoint || state.pollTimer != null) return;
  state.pollTimer = setInterval(() => pollSnapshotOnce(state, fetchImpl), 3000);
}

export function connectLiveUpdates(state: VisualizerState): void {
  state.requestSnapshot = () => pollSnapshotOnce(state);
  if (state.config.liveEndpoint && typeof EventSource !== 'undefined') {
    const es = new EventSource(state.config.liveEndpoint);
    es.addEventListener('revision', (ev) => {
      try {
        const msg = ev as MessageEvent<string>;
        const next = JSON.parse(msg.data) as RunInvalidation;
        const snapshot = state.current.snapshot;
        connectedStreams.add(state);
        advertisedRevision.set(state, next);
        if (next.state !== 'ready' || next.runId !== snapshot.runId || next.revision > (snapshot.revision ?? -1)
          || snapshot.ledgerDegradation !== undefined) {
          if (next.state === 'unreadable' || next.state === 'unsupported') setConnectionStatus(state, 'reconnecting');
          pollSnapshotOnce(state);
        } else {
          stopFallbackPolling(state);
          setConnectionStatus(state, 'live');
        }
      } catch {
        // Ignore malformed SSE frames
      }
    });
    es.onopen = () => {
      connectedStreams.add(state);
    };
    es.onerror = () => {
      connectedStreams.delete(state);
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

  let transcriptInFlight = false;
  setInterval(() => {
    if (!state.selectedEntity || state.inspectorTab !== 'output' || !state.inspectedDetail) return;
    const targetInvId = state.selectedInvocationId ?? state.inspectedDetail.selectedInvocationId;
    if (!targetInvId || transcriptInFlight) return;
    const request = state.inspectReqSeq;
    transcriptInFlight = true;
    void fetch(`/api/evidence/invocation/${encodeURIComponent(targetInvId)}`)
      .then(async response => {
        const detail = state.inspectedDetail;
        if (!response.ok || !detail || request !== state.inspectReqSeq) return;
        const tail = await response.json() as TranscriptTail;
        if (state.inspectedDetail !== detail || request !== state.inspectReqSeq || state.inspectorTab !== 'output') return;
        const next = {
          ...detail,
          evidenceState: tail.state,
          outputRaw: tail.state === 'available' ? tail.raw : '',
          outputFormatted: tail.state === 'available' ? tail.formatted : '',
          outputTruncated: tail.state === 'available' && tail.truncated,
        };
        if (next.evidenceState === detail.evidenceState && next.outputRaw === detail.outputRaw
          && next.outputTruncated === detail.outputTruncated) return;
        state.inspectedDetail = next;
        renderInspector(state);
      })
      .catch(() => {
        if (request !== state.inspectReqSeq || !state.inspectedDetail) return;
        state.inspectedDetail = { ...state.inspectedDetail, evidenceState: 'unreadable' };
        renderInspector(state);
      })
      .finally(() => { transcriptInFlight = false; });
  }, 2000);
}
