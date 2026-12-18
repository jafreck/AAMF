/**
 * Composable 6-stage Cadre Flow recipe for AAMF.
 *
 * Defines the `PipelineRecipe` interface and `createDefaultMigrationFlow`,
 * cleanly supporting `--until plan|skeleton|unit:<id>|oracle|verified|final`.
 *
 * @module pipeline/flow
 */

import { defineFlow, step, type FlowDefinition } from '@cadre-dev/framework/flow';
import { runStage0 } from './stages/stage0/index.js';
import { runStage1 } from './stages/stage1/index.js';
import { runStage2 } from './stages/stage2/index.js';
import { runStage3 } from './stages/stage3/index.js';
import { runStage4 } from './stages/stage4/index.js';
import { runStage5 } from './stages/stage5/index.js';
import type { PipelineContext } from './runtime/context.js';
import { parseStopBoundary, type StopBoundary } from './runtime/contracts.js';
import { retainedStages, STAGE_NODE_IDS } from '../spec/stage-ids.js';
import { readIntegrationTip } from './convergence/helpers.js';
export { STAGE_NODE_IDS };

export const DEFAULT_FLOW_ID = 'aamf-migration';

export interface PipelineRecipe {
  readonly id: string;
  readonly description: string;
  buildFlow(ctx: PipelineContext): FlowDefinition<PipelineContext>;
}

/**
 * Create the default 6-stage AAMF Cadre `FlowDefinition`, honoring
 * `ctx.until` (`plan`, `skeleton`, `unit:<id>`, `oracle`, `verified`, `final`).
 */
export function createDefaultMigrationFlow(
  ctx?: { readonly until?: StopBoundary },
  flowId = DEFAULT_FLOW_ID,
): FlowDefinition<PipelineContext> {
  const boundary = parseStopBoundary(ctx?.until);
  const stageCount = boundary.kind === 'unit' ? 4 : boundary.kind === 'verified' ? 6 : retainedStages(boundary.kind).length;
  const nodes = [
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage0,
      name: 'Stage 0: Index & Baseline',
      description: 'SCIP-only source indexing, Stage 0 obligation inventory, and golden baseline capture',
      run: async ({ context }) => runStage0(context),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage1,
      name: 'Stage 1: Architect & Propose',
      description: 'Architecture proposal, deterministic SCIP graph validation, and bounded repair',
      dependsOn: [STAGE_NODE_IDS.stage0],
      run: async ({ context }) => runStage1(context),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage2,
      name: 'Stage 2: Scaffold & Freeze DAG',
      description: 'Target scaffolding, boundary compilation, cache seed promotion, and one-shot DAG freeze',
      dependsOn: [STAGE_NODE_IDS.stage1],
      run: async ({ context }) => runStage2(context),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage3,
      name: 'Stage 3: Ready-DAG Build',
      description: 'Concurrent Ready-DAG task execution, optimistic merge queue, unit gates, and safe cuts',
      dependsOn: [STAGE_NODE_IDS.stage2],
      run: async ({ context }) => runStage3(context),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage4,
      name: 'Stage 4: Functional & Oracle Convergence',
      description: 'Full-workspace build, lint, test, policy, and oracle convergence to safe/oracle',
      dependsOn: [STAGE_NODE_IDS.stage3],
      run: async ({ context }) => runStage4(context, await workspaceInput(context)),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage5,
      name: 'Stage 5: Parity Audit & Finalization',
      description: 'Cross-unit parity audit, verify-before-promote remediation, E2E tests, docs, and final report',
      dependsOn: [STAGE_NODE_IDS.stage4],
      run: async ({ context }) => runStage5(context, await workspaceInput(context)),
    }),
  ];

  return defineFlow<PipelineContext>(
    flowId,
    nodes.slice(0, stageCount),
    'AAMF 6-stage deterministic migration pipeline',
  );
}

async function workspaceInput(ctx: PipelineContext) {
  const { activeCommit, activeTree } = await readIntegrationTip(ctx);
  return { integration: { commitOid: activeCommit, treeOid: activeTree } };
}

export const DEFAULT_PIPELINE_RECIPE: PipelineRecipe = Object.freeze({
  id: DEFAULT_FLOW_ID,
  description: 'Default 6-stage AAMF migration pipeline',
  buildFlow: (ctx: PipelineContext) => createDefaultMigrationFlow(ctx, DEFAULT_FLOW_ID),
});
