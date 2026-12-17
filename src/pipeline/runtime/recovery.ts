import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import { STAGE_NODE_IDS } from '../stages/ids.js';
import { hasColdCertificationOnTree } from '../convergence/helpers.js';
import { SourceIndexService, type ArchitectureProposal, type SourceIndexResult } from '../../analysis/index.js';
import type { FrozenPlan } from '../../spec/index.js';
import { fileExists, readJson } from '../../util/fs.js';
import { BASELINE_MANIFEST_FILENAME, verifyBaselineIntegrity } from '../../verification/index.js';
import { SandboxService } from '../../workspace/index.js';
import { registerUnitPrefixesForPlan } from '../../agents/unit-prefix.js';
import type { PipelineContext } from './context.js';

export function hydrateCumulativeMergeMetrics(ctx: PipelineContext): void {
  const cumulative = ctx.ledger.getCumulativeMergeMetrics();
  if (cumulative.mergeQueueWaitMs > 0 || cumulative.rebaseRetries > 0 || cumulative.discardedCandidates > 0) ctx.progress.updateMergeMetrics(cumulative);
}

export async function hydratePersistedState(
    ctx: PipelineContext,
    options?: { readonly stageOverride?: number },
  ): Promise<void> {
    const planDir = join(ctx.stateDir, 'plan');
    const proposalPath = join(planDir, 'architecture-proposal.json');
    const patternsPath = join(planDir, 'patterns.md');
    const charterPath = join(planDir, 'charter.md');
    const frozenPlanPath = join(planDir, 'frozen-plan.json');

    if (await fileExists(proposalPath)) {
      ctx.proposal = await readJson<ArchitectureProposal>(proposalPath);
    }
    if (await fileExists(patternsPath)) {
      ctx.patternsMd = await readFile(patternsPath, 'utf-8');
    }
    if (await fileExists(charterPath)) {
      ctx.charterMd = await readFile(charterPath, 'utf-8');
    }
    if (await fileExists(frozenPlanPath)) {
      ctx.frozenPlan = await readJson<FrozenPlan>(frozenPlanPath);
      ctx.progress.setPlanSummary(ctx.frozenPlan);
    }
    if (ctx.frozenPlan) {
      registerUnitPrefixesForPlan(ctx.promptAssembler, ctx.frozenPlan, {
        charterMd: ctx.charterMd,
        patternsMd: ctx.patternsMd,
        fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
      });
    }

    // Hydrate cumulative spend, run start time, safe points, and active unit/task
    // status from the authoritative SQLite ledger before any resumed stage runs.
    ctx.progress.hydrateFromLedger(
      ctx.ledger,
      options?.stageOverride !== undefined ? { stage: options.stageOverride } : undefined,
    );
    hydrateCumulativeMergeMetrics(ctx);

    // Also reflect verified WIP-checkpointed tasks for pending units immediately on resume.
    if (ctx.frozenPlan) {
      const generation = ctx.getGeneration();
      const planHash = ctx.getRunPlanHash();
      const planTaskIds = new Set(ctx.frozenPlan.tasks.map((t) => t.id));
      for (const unit of ctx.frozenPlan.units) {
        const unitRow = ctx.ledger.getUnit(unit.id);
        if (unitRow?.cert && (unitRow.status === 'certified' || unitRow.status === 'provisional')) {
          continue;
        }
        const wip = await ctx.gitRepo
          .loadUnitWip(unit.id, { generation, planHash })
          .catch(() => undefined);
        if (!wip) continue;
        for (const completedId of wip.state.completedTaskIds) {
          if (planTaskIds.has(completedId)) {
            ctx.ledger.markTaskWipCompleted(generation, completedId, unit.id, true);
            ctx.progress.onTaskCompleted(completedId, unit.id);
          }
        }
      }
    }

    await ctx.progress.writeSnapshot(ctx.stateDir);

    const oracleDir = join(ctx.stateDir, 'oracle-baseline');
    if (await fileExists(join(oracleDir, BASELINE_MANIFEST_FILENAME))) {
      ctx.oracleBaselineDir = oracleDir;
      if (ctx.sandbox instanceof SandboxService) {
        ctx.sandbox.freezeOracleBaseline(oracleDir);
      }
    }

    // Reload source index if Stage 0 already completed so Stage 1/2/3 have full graph access
    if (!ctx.sourceIndex && (ctx.ledger.getSafePoint('init') || ctx.proposal || ctx.frozenPlan)) {
      const idxService =
        ctx.sourceIndexService
        ?? new SourceIndexService({ stateDir: ctx.stateDir, logger: ctx.logger });
      const sourceIndex: SourceIndexResult = await idxService.index(ctx.spec);
      ctx.sourceIndex = sourceIndex;
      if (ctx.spec.oracle.captureCommand || ctx.oracleBaselineDir) {
        const integrity = await verifyBaselineIntegrity(oracleDir, {
          sourceRoot: ctx.spec.source.path, sourceFingerprint: sourceIndex.fingerprint,
        });
        if (!integrity.valid) throw new Error(`Cannot resume with an invalid oracle baseline: ${integrity.reasons.join('; ')}`);
      }
      if (sourceIndex.mcpUrl && ctx.sandbox instanceof SandboxService) {
        try {
          const parsed = new URL(sourceIndex.mcpUrl);
          if (parsed.port) ctx.sandbox.addAllowedLoopbackPort(Number(parsed.port));
        } catch {
          // Ignore non-URL MCP strings
        }
      }
    }
  }


export function stageIndexForSafePoint(name: string): number {
  if (name === 'init') return 0;
  if (name === 'plan') return 1;
  if (name === 'skeleton') return 2;
  if (name.startsWith('cut-')) return 3;
  if (name === 'oracle') return 4;
  if (name === 'verified') return 4;
  if (name === 'final') return 5;
  return 2;
}

export function completedStageIndexForSafePoint(name: string): number {
  if (name.startsWith('cut-')) return 2;
  return stageIndexForSafePoint(name);
}


/** Reopen incomplete stages from an ordinary resume without discarding verified work. */
export function prepareOrdinaryResumeCheckpoint(ctx: PipelineContext, flowId: string, fromSafePoint?: string): void {
      if (!fromSafePoint) {
        const existingSnap = ctx.ledger.getFlowSnapshot(flowId);
        if (existingSnap && existingSnap.snapshot && typeof existingSnap.snapshot === 'object') {
          const snap = existingSnap.snapshot as FlowCheckpointSnapshot<PipelineContext>;
          let updatedIds = [...snap.completedExecutionIds];
          const allUnitsCertified =
            ctx.frozenPlan !== undefined
            && ctx.frozenPlan.units.every((u) => ctx.ledger.getUnit(u.id)?.cert !== undefined);
          if (!allUnitsCertified) {
            updatedIds = updatedIds.filter(
              (id) =>
                !id.endsWith(`/${STAGE_NODE_IDS.stage3}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage4}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
            );
          }
          const currentGen = ctx.getGeneration();
          const oracleSp = ctx.ledger.getSafePoint('oracle');
          if (!oracleSp || !hasColdCertificationOnTree(ctx, oracleSp.generation, oracleSp.treeOid)) {
            updatedIds = updatedIds.filter(
              (id) =>
                !id.endsWith(`/${STAGE_NODE_IDS.stage4}`)
                && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
            );
          }
          const finalSp = ctx.ledger.getSafePoint('final');
          const hasActiveFinal = finalSp !== undefined && finalSp.generation === currentGen
            && hasColdCertificationOnTree(ctx, currentGen, finalSp.treeOid);
          if (!hasActiveFinal) {
            updatedIds = updatedIds.filter((id) => !id.endsWith(`/${STAGE_NODE_IDS.stage5}`));
          }
          const needsStatusReset = snap.status !== 'running';
          if (updatedIds.length !== snap.completedExecutionIds.length || needsStatusReset) {
            const { error: _staleError, ...restSnap } = snap as FlowCheckpointSnapshot<PipelineContext> & {
              error?: unknown;
            };
            ctx.ledger.saveFlowSnapshot(ctx.getGeneration(), flowId, {
              ...restSnap,
              status: 'running',
              updatedAt: new Date().toISOString(),
              completedExecutionIds: updatedIds,
            });
          }
        }
      }


}
