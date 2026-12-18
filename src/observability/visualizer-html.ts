/**
 * Self-contained HTML + inline SVG renderer for the AAMF migration
 * visualization dashboard.
 *
 * Composes modular UI submodules (`visualizer-ui/styles.ts`,
 * `visualizer-ui/svg.ts`, `visualizer-ui/html/*`, `visualizer-ui/client.ts`)
 * into a zero-external-dependency single-file HTML document that works
 * identically as an offline static snapshot (`<stateDir>/progress.html`) and
 * as a live SSE-updated web dashboard served by `MigrationVisualizerServer`.
 *
 * @module observability/visualizer-html
 */

import { createHash } from 'node:crypto';
import { GRAPH_LAYOUT_VERSION } from './layout/elk-graph.js';
import {
  computeTaskGraphLayout,
  computeUnitGraphLayout,
  createEmptyTaskGraphLayout,
  createEmptyUnitGraphLayout,
  type GraphLayoutTelemetry,
} from './graph-layout.js';
import type { ProgressSnapshot } from './progress-types.js';
import {
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
} from './visualizer-ui/convergence-format.js';
import { escapeHtml } from './visualizer-ui/format.js';
import {
  renderVisualizerPayloadHtml,
  safeJsonForScript,
  type VisualizerPayload,
  type VisualizerRenderOptions,
} from './visualizer-ui/html/shell.js';

export {
  escapeHtml,
  formatStage4RoundPillLabel,
  formatStage4StepperRoundLabel,
  renderVisualizerPayloadHtml,
  safeJsonForScript,
  type VisualizerPayload,
  type VisualizerRenderOptions,
};

/**
 * Compute a deterministic hash over the unit + task graph topology so clients
 * replacing snapshots can patch SVG DOM in-place
 * when topology is unchanged.
 */
export function computeTopologyHash(snapshot: ProgressSnapshot): string {
  const unitSig = snapshot.units
    .map((u) => `${u.unitId}:${[...u.dependsOn].sort().join(',')}`)
    .sort()
    .join('|');
  const taskSig = snapshot.tasks
    .map(
      (t) =>
        `${t.taskId}@${t.unitId}:${[...t.dependsOn].sort().join(',')}:${t.estimatedLines ?? 0}:${[...(t.ownedPaths ?? [])].sort().join(',')}`,
    )
    .sort()
    .join('|');
  const executionSig = snapshot.unitExecutions
    ? Object.entries(snapshot.unitExecutions)
      .map(([unitId, e]) => `${unitId}:${e.mode}:${e.maxParallelWidth}:${e.zeroSpine ? 1 : 0}`)
      .sort()
      .join('|')
    : 'inferred';
  return createHash('sha256')
    .update(`${GRAPH_LAYOUT_VERSION}#${unitSig}#${taskSig}#${JSON.stringify(snapshot.wideUnitThresholds ?? snapshot.wideUnit ?? {})}#${executionSig}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Create an initial empty `VisualizerPayload` for a snapshot before the first
 * async ELK layout pass finishes.
 */
export function createEmptyVisualizerPayload(snapshot: ProgressSnapshot): VisualizerPayload {
  return {
    snapshot,
    taskLayout: createEmptyTaskGraphLayout(),
    unitLayout: createEmptyUnitGraphLayout(),
    topologyHash: computeTopologyHash(snapshot),
  };
}

/**
 * Build the structured visualizer payload containing the snapshot, topology
 * hash, and both precomputed ELK left-to-right orthogonal layouts with
 * cache-neutral node telemetry attached.
 */
export async function buildVisualizerPayload(snapshot: ProgressSnapshot): Promise<VisualizerPayload> {
  const telemetry: GraphLayoutTelemetry | undefined =
    snapshot.taskTelemetry || snapshot.unitTelemetry
      ? {
          ...(snapshot.taskTelemetry !== undefined ? { tasks: snapshot.taskTelemetry } : {}),
          ...(snapshot.unitTelemetry !== undefined ? { units: snapshot.unitTelemetry } : {}),
        }
      : undefined;
  const [taskLayout, unitLayout] = await Promise.all([
    computeTaskGraphLayout(snapshot, telemetry ? { telemetry } : undefined),
    computeUnitGraphLayout(snapshot, { nodeHeight: 96, ...(telemetry ? { telemetry } : {}) }),
  ]);
  return {
    snapshot,
    taskLayout,
    unitLayout,
    topologyHash: computeTopologyHash(snapshot),
  };
}

/**
 * Compute ELK layouts and render the complete, self-contained HTML migration
 * visualization dashboard.
 */
export async function renderMigrationVisualizerHtml(
  snapshot: ProgressSnapshot,
  options: VisualizerRenderOptions = {},
): Promise<string> {
  const payload = await buildVisualizerPayload(snapshot);
  return renderVisualizerPayloadHtml(payload, options);
}
