import { join } from 'node:path';
import type { z } from 'zod';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import { STAGE_NODE_IDS } from '../../spec/stage-ids.js';
import { hasColdCertificationOnTree } from '../convergence/helpers.js';
import {
  SourceIndexService,
  type SourceIndexResult,
} from '../../analysis/index.js';
import { registerUnitPrefixesForPlan } from '../../agents/unit-prefix.js';
import { fileExists } from '../../util/fs.js';
import { BASELINE_MANIFEST_FILENAME, verifyBaselineIntegrity } from '../../verification/index.js';
import { FlowSnapshotPayloadSchema, SandboxService, type ActivePlanBinding } from '../../workspace/index.js';
import type { PipelineContext } from './context.js';
import {
  Stage0OutputSchema, Stage1OutputSchema, Stage2OutputSchema,
  Stage3OutputSchema, Stage4OutputSchema, Stage5OutputSchema,
} from './contracts.js';

export class RecoveryValidationError extends Error {
  readonly artifact: string;

  constructor(artifact: string, detail: string, options?: { readonly cause?: unknown }) {
    super(`Recovery validation failed for ${artifact}: ${detail}`, options);
    this.name = 'RecoveryValidationError';
    this.artifact = artifact;
  }
}

export interface HydratePersistedStateOptions {
  readonly flowId?: string;
  readonly completedStageLimit?: number;
}

const withinStageLimit = (limit: number | undefined, stage: number): boolean => limit === undefined || limit >= stage;

function validateValue<T>(value: unknown, schema: z.ZodType<T>, artifact: string): T {
  const checked = schema.safeParse(value);
  if (!checked.success) throw new RecoveryValidationError(artifact, checked.error.message, { cause: checked.error });
  return checked.data;
}

// ─── Phase 1: Read ───────────────────────────────────────────────────────────

async function readPersistedRecoveryInputs(
  ctx: PipelineContext,
  options?: HydratePersistedStateOptions,
) {
  const limit = options?.completedStageLimit;
  const oracleDir = join(ctx.stateDir, 'oracle-baseline');
  const readStage2 = withinStageLimit(limit, 2);
  const hasOracleBaseline = await fileExists(join(oracleDir, BASELINE_MANIFEST_FILENAME));
  const durableStageOutputs = options?.flowId
    ? ctx.ledger.getStageOutputs(options.flowId, ctx.getGeneration())
    : {};

  return {
    limit, oracleDir, hasOracleBaseline,
    durableStageOutputs,
    planBinding: readStage2 ? ctx.ledger.getActivePlanBinding() : undefined,
    safePoints: {
      init: ctx.ledger.getSafePoint('init'),
      plan: ctx.ledger.getSafePoint('plan'),
      skeleton: ctx.ledger.getSafePoint('skeleton'),
    },
  };
}

// ─── Phase 2: Validate ───────────────────────────────────────────────────────

function validateStageOutput<T>(
  outputs: Record<string, unknown>,
  stageIndex: number,
  nodeId: string,
  schema: z.ZodType<T>,
  limit: number | undefined,
): T | undefined {
  if (!withinStageLimit(limit, stageIndex)) return undefined;
  const raw = outputs[nodeId];
  return raw !== undefined ? validateValue(raw, schema, `stage_outputs.${nodeId}`) : undefined;
}

function validatePersistedRecoveryInputs(raw: Awaited<ReturnType<typeof readPersistedRecoveryInputs>>) {
  const { limit, durableStageOutputs } = raw;
  return {
    limit,
    oracleDir: raw.oracleDir,
    hasOracleBaseline: raw.hasOracleBaseline,
    stages: {
      stage0: validateStageOutput(durableStageOutputs, 0, STAGE_NODE_IDS.stage0, Stage0OutputSchema, limit),
      stage1: validateStageOutput(durableStageOutputs, 1, STAGE_NODE_IDS.stage1, Stage1OutputSchema, limit),
      stage2: validateStageOutput(durableStageOutputs, 2, STAGE_NODE_IDS.stage2, Stage2OutputSchema, limit),
      stage3: validateStageOutput(durableStageOutputs, 3, STAGE_NODE_IDS.stage3, Stage3OutputSchema, limit),
      stage4: validateStageOutput(durableStageOutputs, 4, STAGE_NODE_IDS.stage4, Stage4OutputSchema, limit),
      stage5: validateStageOutput(durableStageOutputs, 5, STAGE_NODE_IDS.stage5, Stage5OutputSchema, limit),
    },
    planBinding: raw.planBinding,
    safePoints: raw.safePoints,
  };
}

// ─── Phase 3: Reconcile Authority ────────────────────────────────────────────

const RESTART_GUIDANCE = 'Resume cannot combine planning from one source with another; restore the pinned source '
  + 'or start a new run in a fresh state directory to re-plan against the current source.';

/** The ledger's plan binding and the durable Stage 0 output pin the source the run was planned against. */
function assertPinnedSourceIdentity(
  stage0Fingerprint: string | undefined,
  planBinding: ActivePlanBinding | undefined,
  currentFingerprint: string,
): void {
  const pins: ReadonlyArray<readonly [string, string | undefined]> = [
    ['Stage 0 output', stage0Fingerprint],
    [`plan binding ${planBinding?.plan.planHash ?? ''}`.trim(), planBinding?.sourceFingerprint],
  ];
  for (const [owner, pinned] of pins) {
    if (pinned !== undefined && pinned !== currentFingerprint) {
      throw new RecoveryValidationError(
        'source-fingerprint',
        `current source fingerprint ${currentFingerprint} does not match ${pinned} pinned by the ${owner}. ${RESTART_GUIDANCE}`,
      );
    }
  }
}

function assignIfDefined<K extends keyof PipelineContext>(
  ctx: PipelineContext,
  key: K,
  value: PipelineContext[K] | undefined,
): void {
  if (value !== undefined) ctx[key] = value;
}

async function reconcilePersistedRecoveryState(
  ctx: PipelineContext,
  validated: ReturnType<typeof validatePersistedRecoveryInputs>,
): Promise<void> {
  const { stages, safePoints, planBinding } = validated;

  if (stages.stage2 && stages.stage2.plan.planHash !== planBinding?.plan.planHash) {
    throw new RecoveryValidationError(
      'plan_bindings',
      `completed Stage 2 output carries plan ${stages.stage2.plan.planHash}, but the ledger's active plan binding is `
        + `${planBinding ? planBinding.plan.planHash : 'absent'}. ${RESTART_GUIDANCE}`,
    );
  }

  assignIfDefined(ctx, 'proposal', stages.stage1?.proposal);
  assignIfDefined(ctx, 'patternsMd', stages.stage1?.patternsMd);
  assignIfDefined(ctx, 'charterMd', stages.stage1?.charterMd);
  assignIfDefined(ctx, 'boundaryReview', stages.stage1?.boundaryReview);
  assignIfDefined(ctx, 'frozenPlan', planBinding?.plan);
  assignIfDefined(ctx, 'cacheKey', stages.stage2?.cacheKey);
  assignIfDefined(ctx, 'stage0', stages.stage0);
  assignIfDefined(ctx, 'stage1', stages.stage1);
  assignIfDefined(ctx, 'stage2', stages.stage2 && planBinding ? { ...stages.stage2, plan: planBinding.plan } : undefined);
  assignIfDefined(ctx, 'stage3', stages.stage3);
  assignIfDefined(ctx, 'stage4', stages.stage4);
  assignIfDefined(ctx, 'stage5', stages.stage5);

  if (validated.hasOracleBaseline) {
    ctx.oracleBaselineDir = validated.oracleDir;
    if (ctx.sandbox instanceof SandboxService) ctx.sandbox.freezeOracleBaseline(validated.oracleDir);
  }

  if (!ctx.sourceIndex && (safePoints.init || ctx.stage0 || ctx.proposal || ctx.frozenPlan)) {
    const idxService = ctx.sourceIndexService ?? new SourceIndexService({ stateDir: ctx.stateDir, logger: ctx.logger });
    const sourceIndex: SourceIndexResult = await idxService.index(ctx.spec);
    ctx.sourceIndex = sourceIndex;
    assertPinnedSourceIdentity(ctx.stage0?.fingerprint, planBinding, sourceIndex.fingerprint);
    if (ctx.spec.oracle.captureCommand || ctx.oracleBaselineDir) {
      const integrity = await verifyBaselineIntegrity(validated.oracleDir, {
        sourceRoot: ctx.spec.source.path,
        sourceFingerprint: sourceIndex.fingerprint,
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

// ─── Phase 4: Derive Projections ─────────────────────────────────────────────

function restoreRecoveredWork(ctx: PipelineContext): void {
  if (ctx.frozenPlan) {
    registerUnitPrefixesForPlan(ctx.promptAssembler, ctx.frozenPlan, {
      charterMd: ctx.charterMd,
      patternsMd: ctx.patternsMd,
      fallbackCycleBreaks: ctx.proposal?.cycleBreaks,
    });
  }

}

/** Single authoritative recovery pipeline: `Read → Validate → Reconcile → Derive`. */
export async function hydratePersistedState(
  ctx: PipelineContext,
  options?: HydratePersistedStateOptions,
): Promise<void> {
  const raw = await readPersistedRecoveryInputs(ctx, options);
  const validated = validatePersistedRecoveryInputs(raw);
  await reconcilePersistedRecoveryState(ctx, validated);
  restoreRecoveredWork(ctx);
}

export function stageIndexForSafePoint(name: string): number {
  if (name === 'init') return 0;
  if (name === 'plan') return 1;
  if (name === 'skeleton') return 2;
  if (name.startsWith('cut-')) return 3;
  if (name === 'oracle' || name === 'verified') return 4;
  if (name === 'final') return 5;
  return 2;
}

export function completedStageIndexForSafePoint(name: string): number {
  return name.startsWith('cut-') ? 2 : stageIndexForSafePoint(name);
}

// ─── Phase 5: Resume Checkpoint ──────────────────────────────────────────────

/** Reopen incomplete stages from an ordinary resume without discarding verified work. */
export function prepareOrdinaryResumeCheckpoint(
  ctx: PipelineContext,
  flowId: string,
  fromSafePoint?: string,
): void {
  if (fromSafePoint) return;

  const generation = ctx.getGeneration();
  const existingSnap = ctx.ledger.getFlowSnapshot(flowId);
  if (!existingSnap) {
    const candidates: readonly (readonly [string, unknown])[] = [
      [STAGE_NODE_IDS.stage0, ctx.stage0],
      [STAGE_NODE_IDS.stage1, ctx.stage1],
      [STAGE_NODE_IDS.stage2, ctx.stage2],
      [STAGE_NODE_IDS.stage3, ctx.stage3],
      [STAGE_NODE_IDS.stage4, ctx.stage4],
      [STAGE_NODE_IDS.stage5, ctx.stage5],
    ];
    const stageEntries = candidates.filter((entry): entry is readonly [string, unknown] => entry[1] !== undefined);
    if (stageEntries.length === 0) return;

    const outputs = ctx.ledger.getStageOutputs(flowId, generation);
    for (const [id, value] of stageEntries) outputs[id] = value;
    const now = new Date().toISOString();
    ctx.ledger.saveFlowSnapshot(generation, flowId, {
      flowId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      completedExecutionIds: stageEntries.map(([id]) => `${flowId}/${id}`),
      outputs: Object.fromEntries(stageEntries.map(([id]) => [id, outputs[id]])),
      executionOutputs: Object.fromEntries(stageEntries.map(([id]) => [`${flowId}/${id}`, outputs[id]])),
    });
    return;
  }

  const snap = FlowSnapshotPayloadSchema.parse(existingSnap.snapshot) as FlowCheckpointSnapshot<PipelineContext> & { error?: unknown };
  const originalIds = Array.isArray(snap.completedExecutionIds) ? snap.completedExecutionIds : [];
  let updatedIds = [...originalIds];

  const allUnitsCertified =
    ctx.frozenPlan !== undefined
    && ctx.frozenPlan.units.every((u) => ctx.ledger.getUnit(u.id)?.cert !== undefined);
  if (!allUnitsCertified) {
    updatedIds = updatedIds.filter(
      (id) => !id.endsWith(`/${STAGE_NODE_IDS.stage3}`) && !id.endsWith(`/${STAGE_NODE_IDS.stage4}`) && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
    );
  }

  const oracleSp = ctx.ledger.getSafePoint('oracle');
  if (!oracleSp || !hasColdCertificationOnTree(ctx, oracleSp.generation, oracleSp.treeOid)) {
    updatedIds = updatedIds.filter(
      (id) => !id.endsWith(`/${STAGE_NODE_IDS.stage4}`) && !id.endsWith(`/${STAGE_NODE_IDS.stage5}`),
    );
  }

  const finalSp = ctx.ledger.getSafePoint('final');
  const hasActiveFinal =
    finalSp !== undefined && finalSp.generation === generation && hasColdCertificationOnTree(ctx, generation, finalSp.treeOid);
  if (!hasActiveFinal) {
    updatedIds = updatedIds.filter((id) => !id.endsWith(`/${STAGE_NODE_IDS.stage5}`));
  }

  if (updatedIds.length !== originalIds.length || snap.status !== 'running') {
    const { error: _staleError, ...restSnap } = snap;
    ctx.ledger.saveFlowSnapshot(generation, flowId, {
      ...restSnap,
      status: 'running',
      updatedAt: new Date().toISOString(),
      completedExecutionIds: updatedIds,
    });
  }
}
