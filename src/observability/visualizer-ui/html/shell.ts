/**
 * Document shell assembler for the self-contained AAMF Migration Visualizer HTML.
 *
 * @module observability/visualizer-ui/html/shell
 */

import {
  TASK_STATE_ORDER,
  TASK_STATE_STYLES,
  UNIT_STATE_ORDER,
  UNIT_STATE_STYLES,
  type TaskGraphLayout,
  type UnitGraphLayout,
} from '../../graph-layout.js';
import type { ProgressSnapshot, Stage4ProgressView } from '../../progress.js';
import { renderVisualizerClientScript } from '../client.js';
import { escapeHtml } from '../format.js';
import { renderVisualizerStyles } from '../styles.js';
import { EDGE_COLORS, renderGraphSvg } from '../svg.js';
import {
  STAGE4_GATE_LABELS,
  STAGE4_STATUS_META,
  STAGE4_WAVE_OUTCOME_META,
  renderStage4PanelContentHtml,
} from './convergence-html.js';
import {
  DEFAULT_STAGES,
  RUN_STATUS_META,
  getRunStatusPresentation,
  renderHeaderAndBannersHtml,
  resolveRunStatus,
} from './header.js';
import { renderLegendHtml, renderMainBodyHtml } from './panels.js';

export interface VisualizerRenderOptions {
  /** SSE endpoint path for live updates (omitted for static offline snapshots). */
  readonly liveEndpoint?: string;
  /** JSON snapshot fallback polling endpoint path. */
  readonly pollEndpoint?: string;
}

export interface VisualizerPayload {
  readonly snapshot: ProgressSnapshot;
  readonly taskLayout: TaskGraphLayout;
  readonly unitLayout: UnitGraphLayout;
  readonly topologyHash: string;
}

/**
 * Safely serialize JSON for embedding inside an inline `<script>` tag without
 * risking `</script>` breakout or HTML injection.
 */
export function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * Render the complete, self-contained HTML migration visualization dashboard
 * synchronously from a precomputed `VisualizerPayload`.
 */
export function renderVisualizerPayloadHtml(
  payload: VisualizerPayload,
  options: VisualizerRenderOptions = {},
): string {
  const { snapshot, taskLayout, unitLayout } = payload;

  const liveMode = Boolean(options.liveEndpoint);
  const runStatus = resolveRunStatus(snapshot);
  const runMeta = getRunStatusPresentation(runStatus, snapshot.runPid);
  const isRunActive = runStatus === 'running';

  const initialScope: 'units' | 'tasks' =
    unitLayout.nodes.length > 0 ? 'units' : taskLayout.nodes.length > 0 ? 'tasks' : 'units';
  const initialSvg =
    initialScope === 'units' && unitLayout.nodes.length > 0
      ? renderGraphSvg(unitLayout, 'units', isRunActive)
      : taskLayout.nodes.length > 0
        ? renderGraphSvg(taskLayout, 'tasks', isRunActive)
        : `<div class="empty-graph"><h3>Waiting for Migration Plan</h3><p>${escapeHtml(snapshot.stageLabel)} — the left-to-right orthogonal graph will appear automatically once Stage 1 proposes units or Stage 2 freezes the executable plan.</p></div>`;

  const initialLegend =
    initialScope === 'units'
      ? renderLegendHtml(UNIT_STATE_ORDER, UNIT_STATE_STYLES, unitLayout.stateCounts)
      : renderLegendHtml(
          TASK_STATE_ORDER,
          TASK_STATE_STYLES,
          taskLayout.plannedStateCounts,
          taskLayout.lifecycleCount,
        );

  const initialConvStage: 4 | 5 =
    snapshot.currentStage >= 5 || snapshot.stage5 !== undefined ? 5 : 4;
  const showStage4Initial =
    snapshot.currentStage >= 4 || snapshot.stage4 !== undefined || snapshot.stage5 !== undefined;
  const initialStage4View: Stage4ProgressView =
    (initialConvStage === 5 ? snapshot.stage5 : snapshot.stage4) ?? {
      status: runStatus === 'completed' ? 'passed' : runStatus === 'failed' ? 'failed' : 'verifying',
      currentRound: 0,
      totalCostUsd: 0,
      totalDurationMs: 0,
      elapsedMs: 0,
      latestGates: [],
      rounds: [],
      activeInvocations: [],
      openObligations: { total: 0, byUnit: [], byKind: {} },
    };
  const stage4ContentHtml = showStage4Initial
    ? renderStage4PanelContentHtml(initialStage4View, initialConvStage)
    : '';

  const embeddedConfig = safeJsonForScript({
    ...payload,
    initialScope,
    liveEndpoint: options.liveEndpoint ?? null,
    pollEndpoint: options.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
    runStatusMeta: RUN_STATUS_META,
    stage4StatusMeta: STAGE4_STATUS_META,
    stage4WaveOutcomeMeta: STAGE4_WAVE_OUTCOME_META,
    stage4GateLabels: STAGE4_GATE_LABELS,
    defaultStages: DEFAULT_STAGES,
  });

  const headerHtml = renderHeaderAndBannersHtml(snapshot, runStatus, runMeta, liveMode);
  const mainBodyHtml = renderMainBodyHtml({
    snapshot,
    initialScope,
    unitNodeCount: unitLayout.nodes.length,
    initialSvg,
    initialLegend,
    showStage4Initial,
    stage4ContentHtml,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(runMeta.titlePrefix)}AAMF Migration Visualizer — ${escapeHtml(snapshot.projectName)}</title>
  <style>${renderVisualizerStyles()}</style>
</head>
<body>
  <div class="app-shell">
${headerHtml}

${mainBodyHtml}
  </div>

  <script id="aamf-config" type="application/json">${embeddedConfig}</script>
  <script>${renderVisualizerClientScript()}</script>
</body>
</html>
`;
}
