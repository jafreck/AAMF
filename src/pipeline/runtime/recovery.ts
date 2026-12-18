import { join } from 'node:path';
import type { z } from 'zod';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import { STAGE_NODE_IDS } from '../../spec/stage-ids.js';
import { hasColdCertificationOnTree } from '../convergence/helpers.js';
import { SourceIndexService } from '../../analysis/index.js';
import { resolveSourceAssignment } from '../../analysis/source-assignment.js';
import { fileExists } from '../../util/fs.js';
import { BASELINE_MANIFEST_FILENAME, verifyBaselineIntegrity } from '../../verification/index.js';
import { FlowSnapshotPayloadSchema, SandboxService, Stage2CheckpointSchema, type ActivePlanBinding, type Stage2Checkpoint } from '../../workspace/index.js';
import type { PipelineContext } from './context.js';
import {
  Stage0OutputSchema, Stage1OutputSchema, type Stage2Output,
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
      stage2: validateStageOutput(durableStageOutputs, 2, STAGE_NODE_IDS.stage2, Stage2CheckpointSchema, limit),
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

export function resolveStage2Output(
  checkpoint: Stage2Checkpoint | undefined,
  binding: ActivePlanBinding | undefined,
): Stage2Output | undefined {
  if (!checkpoint) return undefined;
  const { planId, planHash, ...output } = checkpoint;
  if (!binding || planId !== binding.planId || planHash !== binding.plan.planHash) {
    throw new RecoveryValidationError(
      'plan_bindings',
      `completed Stage 2 output references ${planId} (${planHash}), but the ledger's active plan binding is `
        + `${binding ? `${binding.planId} (${binding.plan.planHash})` : 'absent'}. ${RESTART_GUIDANCE}`,
    );
  }
  return { ...output, plan: binding.plan };
}

async function loadPinnedSource(ctx: PipelineContext, stage0?: string, binding?: ActivePlanBinding) {
  const check = (fingerprint: string) => assertPinnedSourceIdentity(stage0, binding, fingerprint);
  if (!ctx.sourceIndex) {
    const service = ctx.sourceIndexService ?? new SourceIndexService({ stateDir: ctx.stateDir, logger: ctx.logger });
    ctx.sourceIndex = await service.index(ctx.spec, check);
  }
  check(ctx.sourceIndex.fingerprint);
  for (const task of binding?.plan.tasks ?? []) resolveSourceAssignment(task, ctx.sourceIndex.graph);
  return ctx.sourceIndex;
}

/** Check the pins surviving this rewind while the old generation is still intact. */
export async function prepareRewindSource(ctx: PipelineContext, flowId: string, target: string): Promise<void> {
  const limit = completedStageIndexForSafePoint(target);
  const outputs = ctx.ledger.getStageOutputs(flowId, ctx.getGeneration());
  const stage0 = validateStageOutput(outputs, 0, STAGE_NODE_IDS.stage0, Stage0OutputSchema, limit);
  const binding = limit >= 2 ? ctx.ledger.getActivePlanBinding() : undefined;
  if (stage0 || binding) await loadPinnedSource(ctx, stage0?.fingerprint, binding);
}

async function reconcilePersistedRecoveryState(
  ctx: PipelineContext,
  validated: ReturnType<typeof validatePersistedRecoveryInputs>,
): Promise<void> {
  const { stages, safePoints, planBinding } = validated;

  resolveStage2Output(stages.stage2, planBinding);
  Object.assign(ctx, stages, { planBinding });

  if (validated.hasOracleBaseline) {
    ctx.oracleBaselineDir = validated.oracleDir;
    if (ctx.sandbox instanceof SandboxService) ctx.sandbox.freezeOracleBaseline(validated.oracleDir);
  }

  if (safePoints.init || ctx.stage0 || ctx.stage1 || ctx.frozenPlan) {
    const sourceIndex = await loadPinnedSource(ctx, ctx.stage0?.fingerprint, planBinding);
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

/** Single authoritative recovery pipeline: `Read → Validate → Reconcile`. */
export async function hydratePersistedState(
  ctx: PipelineContext,
  options?: HydratePersistedStateOptions,
): Promise<void> {
  const raw = await readPersistedRecoveryInputs(ctx, options);
  const validated = validatePersistedRecoveryInputs(raw);
  await reconcilePersistedRecoveryState(ctx, validated);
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

    const now = new Date().toISOString();
    ctx.ledger.saveFlowSnapshot(generation, flowId, {
      flowId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      completedExecutionIds: stageEntries.map(([id]) => `${flowId}/${id}`),
      outputs: Object.fromEntries(stageEntries),
      executionOutputs: Object.fromEntries(stageEntries.map(([id, output]) => [`${flowId}/${id}`, output])),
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
