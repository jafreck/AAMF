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

export function isExpectedPage(
  state: VisualizerState,
  previous: (ViewRevision & { readonly nextCursor?: string }) | null | undefined,
  cursor: string | undefined,
): boolean {
  if (cursor === undefined) return true;
  const { runId, revision } = state.current.snapshot;
  return previous?.nextCursor === cursor && previous.runId === runId && previous.revision === revision;
}

export function pageUrl(path: string, cursor?: string): string {
  return cursor === undefined ? path : `${path}?${new URLSearchParams({ cursor })}`;
}

export function handleStalePage(state: VisualizerState, response: Response): boolean {
  if (response.status !== 409) return false;
  state.requestSnapshot?.();
  return true;
}
