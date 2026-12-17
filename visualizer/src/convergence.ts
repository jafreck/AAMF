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
import {
  renderStage4ActiveBannerHtml,
  renderStage4FanoutPanelHtml,
  renderStage4PanelContentHtml,
  renderStage4WaveDetailsRowHtml,
  renderStage5WorkPackageRowHtml,
} from '../../src/observability/visualizer-ui/html/convergence-html.js';
import { byId, fmtDuration } from './dom.js';
import {
  computeLiveStage4Elapsed,
  resolveClientRunStatus,
  restoreDetailsState,
} from './state.js';
import type { Stage4ProgressView, VisualizerState } from './types.js';

export {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
  renderStage4ActiveBannerHtml,
  renderStage4FanoutPanelHtml,
  renderStage4PanelContentHtml,
  renderStage4WaveDetailsRowHtml,
  renderStage5WorkPackageRowHtml,
};

export function renderStage4Workspace(state: VisualizerState): void {
  const panel = byId('stage4-panel');
  if (!panel) return;
  const prevScrollTop = panel.scrollTop;
  const s = state.current.snapshot;
  const runStatus = resolveClientRunStatus(s);
  const convStage: 4 | 5 = state.focusedStage === 5 ? 5 : 4;
  const rawView = convStage === 5 ? s.stage5 : s.stage4;
  const s4: Stage4ProgressView = rawView ?? {
    status: runStatus === 'completed' ? 'passed' : runStatus === 'failed' ? 'failed' : 'verifying',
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
    refMs: Date.now(),
    elapsedMs: computeLiveStage4Elapsed(state, s4, runStatus),
    unitFilter: state.stage4ObUnitFilter,
    kindFilter: state.stage4ObKindFilter,
  });
  restoreDetailsState(state, panel);
  panel.scrollTop = prevScrollTop;
}

export function tickStage4LiveDurations(state: VisualizerState): void {
  const s = state.current.snapshot;
  const convView = state.focusedStage === 5 ? s.stage5 : s.stage4;
  if (!s || !convView || resolveClientRunStatus(s) !== 'running') return;
  const s4El = byId('stage4-elapsed');
  if (s4El) {
    s4El.textContent = fmtDuration(computeLiveStage4Elapsed(state, convView, 'running'));
  }
  const now = Date.now();
  document.querySelectorAll('[data-live-started-at]').forEach((node) => {
    const startMs = Date.parse(node.getAttribute('data-live-started-at') ?? '');
    if (Number.isFinite(startMs)) {
      node.textContent = fmtDuration(Math.max(0, now - startMs));
    }
  });
}
