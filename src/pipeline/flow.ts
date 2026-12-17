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
import { parseStopBoundary } from './runtime/contracts.js';
import { STAGE_NODE_IDS } from './stages/ids.js';
import { stageInput } from './runtime/context.js';
import type { Stage1Output, Stage2Output, Stage5Output } from './types.js';
import { readIntegrationTip } from './convergence/helpers.js';
export { STAGE_NODE_IDS } from './stages/ids.js';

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
  ctx?: Pick<PipelineContext, 'until'> & Partial<Pick<PipelineContext, 'ledger' | 'getGeneration' | 'stage5'>>,
  flowId = DEFAULT_FLOW_ID,
): FlowDefinition<PipelineContext> {
  if (ctx?.ledger && ctx.getGeneration) {
    const row = ctx.ledger.getFlowSnapshot(flowId);
    const stepId = `${flowId}/${STAGE_NODE_IDS.stage5}`;
    const snapshot = row?.snapshot as { completedExecutionIds?: readonly string[]; executionOutputs?: Record<string, unknown> } | undefined;
    if (row?.generation === ctx.getGeneration() && snapshot?.completedExecutionIds?.includes(stepId)) {
      const output = snapshot.executionOutputs?.[stepId] as Stage5Output | undefined;
      if (output?.report && output.verifiedTree && output.finalTree) ctx.stage5 = output;
    }
  }
  const boundary = parseStopBoundary(ctx?.until);
  const nodes = [
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage0,
      name: 'Stage 0: Index & Baseline',
      description: 'SCIP-only source indexing, Stage 0 obligation inventory, and golden baseline capture',
      run: async (execCtx) => runStage0(execCtx.context),
    }),
    step<PipelineContext>({
      id: STAGE_NODE_IDS.stage1,
      name: 'Stage 1: Architect & Propose',
      description: 'Architecture proposal, deterministic SCIP graph validation, and bounded repair',
      dependsOn: [STAGE_NODE_IDS.stage0],
      run: async (execCtx) => runStage1(execCtx.context, {
        sourceIndex: stageInput(execCtx.context.sourceIndex, undefined, 'Stage 1'),
      }),
    }),
  ];

  if (boundary.kind !== 'plan') {
    nodes.push(
      step<PipelineContext>({
        id: STAGE_NODE_IDS.stage2,
        name: 'Stage 2: Scaffold & Freeze DAG',
        description: 'Target scaffolding, boundary compilation, cache seed promotion, and one-shot DAG freeze',
        dependsOn: [STAGE_NODE_IDS.stage1],
        run: async (execCtx) => runStage2(execCtx.context, {
          sourceIndex: stageInput(execCtx.context.sourceIndex, undefined, 'Stage 2'),
          proposal: stageInput(execCtx.getStepOutput<Stage1Output>(STAGE_NODE_IDS.stage1)?.proposal, execCtx.context.proposal, 'Stage 2'),
        }),
      }),
    );
  }

  if (boundary.kind !== 'plan' && boundary.kind !== 'skeleton') {
    nodes.push(
      step<PipelineContext>({
        id: STAGE_NODE_IDS.stage3,
        name: 'Stage 3: Ready-DAG Build',
        description: 'Concurrent Ready-DAG task execution, optimistic merge queue, unit gates, and safe cuts',
        dependsOn: [STAGE_NODE_IDS.stage2],
        run: async (execCtx) => runStage3(execCtx.context, {
          plan: stageInput(execCtx.getStepOutput<Stage2Output>(STAGE_NODE_IDS.stage2)?.plan, execCtx.context.frozenPlan, 'Stage 3'),
        }),
      }),
    );
  }

  if (boundary.kind === 'oracle' || boundary.kind === 'verified' || boundary.kind === 'final') {
    nodes.push(
      step<PipelineContext>({
        id: STAGE_NODE_IDS.stage4,
        name: 'Stage 4: Functional & Oracle Convergence',
        description: 'Full-workspace build, lint, test, policy, and oracle convergence to safe/oracle',
        dependsOn: [STAGE_NODE_IDS.stage3],
        run: async (execCtx) => {
          const tip = await readIntegrationTip(execCtx.context);
          return runStage4(execCtx.context, {
            integration: { commitOid: tip.activeCommit, treeOid: tip.activeTree },
            plan: execCtx.context.frozenPlan,
          });
        },
      }),
    );
  }

  if (boundary.kind === 'verified' || boundary.kind === 'final') {
    nodes.push(
      step<PipelineContext>({
        id: STAGE_NODE_IDS.stage5,
        name: 'Stage 5: Parity Audit & Finalization',
        description: 'Cross-unit parity audit, verify-before-promote remediation, E2E tests, docs, and final report',
        dependsOn: [STAGE_NODE_IDS.stage4],
        run: async (execCtx) => {
          const tip = await readIntegrationTip(execCtx.context);
          return runStage5(execCtx.context, {
            integration: { commitOid: tip.activeCommit, treeOid: tip.activeTree },
            plan: execCtx.context.frozenPlan,
          });
        },
      }),
    );
  }

  return defineFlow<PipelineContext>(
    flowId,
    nodes,
    'AAMF 6-stage deterministic migration pipeline',
  );
}

export const DEFAULT_PIPELINE_RECIPE: PipelineRecipe = Object.freeze({
  id: DEFAULT_FLOW_ID,
  description: 'Default 6-stage AAMF migration pipeline',
  buildFlow: (ctx: PipelineContext) => createDefaultMigrationFlow(ctx, DEFAULT_FLOW_ID),
});
