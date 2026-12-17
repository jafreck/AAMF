import type { VisualizerState } from './types.js';

export interface ViewRevision {
  readonly runId?: string;
  readonly revision?: number;
}

export function isCurrentView(state: VisualizerState, response: ViewRevision): boolean {
  const current = state.current.snapshot;
  if (response.runId !== current.runId) {
    if (response.runId !== undefined) state.requestSnapshot?.();
    return false;
  }
  if (response.revision === current.revision) return true;
  if ((response.revision ?? -1) > (current.revision ?? -1)) state.requestSnapshot?.();
  return false;
}
