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
import type { ProgressSnapshot } from '../../progress-types.js';
import type { OfflineVisualizerViews } from '../../projector/types.js';
import { renderVisualizerClientScript } from '../client.js';
import { escapeHtml } from '../format.js';
import { renderVisualizerStyles } from '../styles.js';
import { EDGE_COLORS } from '../../layout/types.js';
import {
  DEFAULT_STAGES,
  RUN_STATUS_META,
  getRunStatusPresentation,
  renderHeaderAndBannersHtml,
  resolveRunStatus,
} from './header.js';
import { renderMainBodyHtml } from './panels.js';

export interface VisualizerRenderOptions {
  /** SSE endpoint path for live updates (omitted for static offline snapshots). */
  readonly liveEndpoint?: string;
  /** JSON snapshot fallback polling endpoint path. */
  readonly pollEndpoint?: string;
  readonly offlineViews?: OfflineVisualizerViews;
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

  const runStatus = resolveRunStatus(snapshot);
  const runMeta = getRunStatusPresentation(runStatus, snapshot.runPid);

  const initialScope: 'units' | 'tasks' =
    unitLayout.nodes.length > 0 ? 'units' : taskLayout.nodes.length > 0 ? 'tasks' : 'units';
  const embeddedConfig = safeJsonForScript({
    ...payload,
    offlineViews: options.offlineViews,
    initialScope,
    liveEndpoint: options.liveEndpoint ?? null,
    pollEndpoint: options.pollEndpoint ?? null,
    taskStyles: TASK_STATE_STYLES,
    unitStyles: UNIT_STATE_STYLES,
    taskOrder: TASK_STATE_ORDER,
    unitOrder: UNIT_STATE_ORDER,
    edgeColors: EDGE_COLORS,
    runStatusMeta: RUN_STATUS_META,
    defaultStages: DEFAULT_STAGES,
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
${renderHeaderAndBannersHtml()}

${renderMainBodyHtml()}
  </div>

  <script id="aamf-config" type="application/json">${embeddedConfig}</script>
  <script>${renderVisualizerClientScript()}</script>
</body>
</html>
`;
}
