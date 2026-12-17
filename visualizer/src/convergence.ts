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
import { byId, isOnline } from './dom.js';
import { isCurrentView, type ViewRevision } from './revision.js';
import { restoreDetailsState } from './state.js';
import type { Stage4ProgressView, VisualizerState } from './types.js';

type RoundPage = Pick<Stage4ProgressView, 'rounds' | 'nextRoundOffset'> & ViewRevision;
const olderRounds = new WeakMap<VisualizerState, Map<number, RoundPage>>();
const requestedFirstPage = new WeakMap<VisualizerState, Map<number, string>>();

export async function loadOlderRounds(state: VisualizerState, stage: 4 | 5, offset: number): Promise<void> {
  const button = byId('stage-convergence-more') as HTMLButtonElement | null;
  if (button) button.disabled = true;
  try {
    const response = await fetch(`/api/convergence/${stage}?offset=${offset}`);
    if (!response.ok) throw new Error(`Convergence request failed (${response.status})`);
    const next = await response.json() as RoundPage;
    if (!isCurrentView(state, next)) return;
    const pages = olderRounds.get(state) ?? new Map<number, RoundPage>();
    const prev = pages.get(stage);
    pages.set(stage, prev?.runId === next.runId && prev?.revision === next.revision && prev
      ? { ...next, rounds: [...next.rounds, ...prev.rounds] } : next);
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
  const previous = olderRounds.get(state)?.get(convStage);
  const rawView = summary && previous?.runId === s.runId && previous.revision === s.revision
    ? { ...summary, rounds: [...previous.rounds, ...summary.rounds], nextRoundOffset: previous.nextRoundOffset } : summary;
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
  }) + (s4.nextRoundOffset === undefined ? '' : `<button type="button" class="ctrl-btn" id="stage-convergence-more" data-stage="${convStage}" data-offset="${s4.nextRoundOffset}">${s4.nextRoundOffset === 0 ? 'Load rounds' : 'Earlier rounds'}</button>`);
  restoreDetailsState(state, panel);
  panel.scrollTop = prevScrollTop;
  if (isOnline(state.config) && s4.nextRoundOffset === 0) {
    const requests = requestedFirstPage.get(state) ?? new Map<number, string>();
    const revision = JSON.stringify([s.runId, s.revision]);
    if (requests.get(convStage) !== revision) {
      requests.set(convStage, revision);
      requestedFirstPage.set(state, requests);
      void loadOlderRounds(state, convStage, 0);
    }
  }
}
