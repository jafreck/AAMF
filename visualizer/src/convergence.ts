/**
 * Stage 4 & Stage 5 convergence workspace renderer for the browser app.
 *
 * Directly imports shared TypeScript convergence formatters and HTML renderers
 * from `src/observability/visualizer-ui/` — zero `.toString()` hacks.
 *
 * @module visualizer/convergence
 */

import {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
} from '../../src/observability/visualizer-ui/convergence-format.js';
import { renderStage4PanelContentHtml } from '../../src/observability/visualizer-ui/html/convergence-html.js';
import { byId, esc, isOnline } from './dom.js';
import { handleStalePage, isCurrentView, pageUrl, type ViewRevision } from './revision.js';
import { restoreDetailsState } from './state.js';
import type { Stage4ProgressView, VisualizerState } from './types.js';

type RoundPage = Pick<Stage4ProgressView, 'rounds' | 'nextRoundCursor'> & ViewRevision;
const olderRounds = new WeakMap<VisualizerState, Map<number, RoundPage>>();
const requestedFirstPage = new WeakMap<VisualizerState, Map<number, string>>();

function currentRoundPage(state: VisualizerState, stage: 4 | 5): RoundPage | undefined {
  const current = state.current.snapshot;
  const page = olderRounds.get(state)?.get(stage);
  if (page && page.runId === current.runId && page.revision === current.revision) return page;
  return undefined;
}

function expectedCursor(state: VisualizerState, stage: 4 | 5): string | undefined {
  const page = currentRoundPage(state, stage);
  if (page) return page.nextRoundCursor;
  const current = state.current.snapshot;
  return (stage === 4 ? current.stage4 : current.stage5)?.nextRoundCursor;
}

export async function loadOlderRounds(state: VisualizerState, stage: 4 | 5, cursor: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  if (expectedCursor(state, stage) !== cursor) return;
  const button = byId('stage-convergence-more') as HTMLButtonElement | null;
  if (button) button.disabled = true;
  try {
    const response = await fetchImpl(pageUrl(`/api/convergence/${stage}`, cursor));
    if (expectedCursor(state, stage) !== cursor || handleStalePage(state, response)) return;
    if (!response.ok) throw new Error(`Convergence request failed (${response.status})`);
    const next = await response.json() as RoundPage;
    if (!isCurrentView(state, next) || expectedCursor(state, stage) !== cursor) return;
    const pages = olderRounds.get(state) ?? new Map<number, RoundPage>();
    const prev = currentRoundPage(state, stage);
    pages.set(stage, prev ? { ...next, rounds: [...next.rounds, ...prev.rounds] } : next);
    olderRounds.set(state, pages);
    if (state.focusedStage === stage) renderStage4Workspace(state);
  } catch (error) {
    if (button) button.textContent = `${String(error)}. Retry`;
  } finally {
    if (button) button.disabled = false;
  }
}
export {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
  renderStage4PanelContentHtml,
};

export function renderStage4Workspace(state: VisualizerState): void {
  const panel = byId('stage4-panel');
  if (!panel) return;
  const prevScrollTop = panel.scrollTop;
  const s = state.current.snapshot;
  const convStage: 4 | 5 = state.focusedStage === 5 ? 5 : 4;
  const summary = convStage === 5 ? s.stage5 : s.stage4;
  const previous = currentRoundPage(state, convStage);
  const rawView = summary && previous
    ? { ...summary, rounds: [...previous.rounds, ...summary.rounds], nextRoundCursor: previous.nextRoundCursor } : summary;
  const s4: Stage4ProgressView = rawView ?? {
    status: 'unknown',
    currentRound: 0,
    totalCostUsd: 0,
    totalDurationMs: 0,
    elapsedMs: 0,
    latestGates: [],
    rounds: [],
    activeInvocations: [],
    openObligations: { total: 0, byUnit: [], byKind: {}, items: [] },
    substeps: [],
    finalizationInvocations: [],
  };

  panel.innerHTML = renderStage4PanelContentHtml(s4, convStage, {
    unitFilter: state.stage4ObUnitFilter,
    kindFilter: state.stage4ObKindFilter,
  }) + (s4.nextRoundCursor === undefined ? '' : `<button type="button" class="ctrl-btn" id="stage-convergence-more" data-stage="${convStage}" data-cursor="${esc(s4.nextRoundCursor)}">${s4.rounds.length ? 'Earlier rounds' : 'Load rounds'}</button>`);
  restoreDetailsState(state, panel);
  panel.scrollTop = prevScrollTop;
  if (isOnline(state.config) && s4.rounds.length === 0 && s4.nextRoundCursor !== undefined) {
    const requests = requestedFirstPage.get(state) ?? new Map<number, string>();
    if (requests.get(convStage) !== s4.nextRoundCursor) {
      requests.set(convStage, s4.nextRoundCursor);
      requestedFirstPage.set(state, requests);
      void loadOlderRounds(state, convStage, s4.nextRoundCursor);
    }
  }
}
