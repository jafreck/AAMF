import { join } from 'node:path';
import type { z } from 'zod';
import { retainedStages, STAGE_KEYS, STAGE_NODE_IDS, type StageKey } from '../../spec/stage-ids.js';
import { hasColdCertificationOnTree } from '../convergence/helpers.js';
import { SourceIndexService } from '../../analysis/index.js';
import { resolveSourceAssignment } from '../../analysis/source-assignment.js';
import { fileExists } from '../../util/fs.js';
import { BASELINE_MANIFEST_FILENAME, verifyBaselineIntegrity } from '../../verification/index.js';
import { SandboxService, Stage2CheckpointSchema, type ActivePlanBinding, type Stage2Checkpoint } from '../../workspace/index.js';
import type { PipelineContext } from './context.js';
import {
  Stage0OutputSchema, Stage1OutputSchema, type Stage2Output,
  Stage3OutputSchema, Stage4OutputSchema, Stage5OutputSchema, parseStopBoundary,
} from './contracts.js';

export class RecoveryValidationError extends Error {
  readonly artifact: string;

  constructor(artifact: string, detail: string, options?: { readonly cause?: unknown }) {
    super(`Recovery validation failed for ${artifact}: ${detail}`, options);
    this.name = 'RecoveryValidationError';
    this.artifact = artifact;
  }
}

const schemas = {
  stage0: Stage0OutputSchema, stage1: Stage1OutputSchema, stage2: Stage2CheckpointSchema,
  stage3: Stage3OutputSchema, stage4: Stage4OutputSchema, stage5: Stage5OutputSchema,
};
export type StageOutputs = { [K in StageKey]?: z.infer<typeof schemas[K]> };

function decodeStage(stages: StageOutputs, key: StageKey, value: unknown): void {
  const checked = schemas[key].safeParse(value);
  if (!checked.success) {
    throw new RecoveryValidationError(`stage_outputs.${STAGE_NODE_IDS[key]}`, checked.error.message, { cause: checked.error });
  }
  Object.assign(stages, { [key]: checked.data });
}

function readStages(ctx: PipelineContext, flowId: string, keys = STAGE_KEYS): StageOutputs {
  const rows = ctx.ledger.getStageOutputs(flowId, ctx.getGeneration());
  const stages: StageOutputs = {};
  for (const key of keys) {
    const value = rows[STAGE_NODE_IDS[key]];
    if (value !== undefined) decodeStage(stages, key, value);
  }
  return stages;
}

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
  const retained = retainedStages(target);
  const { stage0, stage2 } = readStages(ctx, flowId, retained);
  const binding = retained.includes('stage2') ? ctx.ledger.getActivePlanBinding() : undefined;
  resolveStage2Output(stage2, binding);
  if (stage0 || binding) await loadPinnedSource(ctx, stage0?.fingerprint, binding);
}

/** Only the planning stages supply inputs to later stages. */
function projectInputs(ctx: PipelineContext, { stage0, stage1, stage2 }: StageOutputs): void {
  const planBinding = ctx.ledger.getActivePlanBinding();
  resolveStage2Output(stage2, planBinding);
  Object.assign(ctx, { stage0, stage1, stage2, planBinding });
}

export function acceptStageOutput(ctx: PipelineContext, stages: StageOutputs, nodeId: string, output: unknown): void {
  const key = STAGE_KEYS.find(stage => STAGE_NODE_IDS[stage] === nodeId);
  if (!key) return;
  decodeStage(stages, key, output);
  if (key === 'stage0' || key === 'stage1' || key === 'stage2') projectInputs(ctx, stages);
}

export async function hydratePersistedState(ctx: PipelineContext, flowId: string): Promise<StageOutputs> {
  const stages = readStages(ctx, flowId);
  projectInputs(ctx, stages);
  if (ctx.ledger.getSafePoint('init') || ctx.stage0 || ctx.stage1 || ctx.frozenPlan) {
    const oracleDir = join(ctx.stateDir, 'oracle-baseline');
    if (await fileExists(join(oracleDir, BASELINE_MANIFEST_FILENAME))) {
      ctx.oracleBaselineDir = oracleDir;
      if (ctx.sandbox instanceof SandboxService) ctx.sandbox.freezeOracleBaseline(oracleDir);
    }
    const sourceIndex = await loadPinnedSource(ctx, ctx.stage0?.fingerprint, ctx.planBinding);
    if (ctx.spec.oracle.captureCommand || ctx.oracleBaselineDir) {
      const integrity = await verifyBaselineIntegrity(oracleDir, {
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
  return stages;
}

/** A partial output completes only its requested boundary, never a larger one. */
export function applicableStages(ctx: PipelineContext, stages: StageOutputs): StageOutputs {
  const { stage0, stage1, stage2, stage3, stage4, stage5 } = stages;
  const planning = { stage0, stage1, stage2 };
  const boundary = parseStopBoundary(ctx.until);
  if (stage3) {
    const plan = ctx.frozenPlan;
    const target = boundary.unitId;
    if (!plan || (target && !plan.units.some(unit => unit.id === target))
      || (stage3.stoppedAtUnit && stage3.stoppedAtUnit !== target)) return planning;
    const generation = ctx.getGeneration();
    const certified = new Set(stage3.certifiedUnits.map(cert => cert.unitId));
    if ((target && !certified.has(target)) || !plan.units.every(unit => {
      if (!certified.has(unit.id)) return stage3.stoppedAtUnit !== undefined;
      const row = ctx.ledger.getUnit(unit.id);
      return row?.generation === generation && row.cert && (row.status === 'certified' || row.status === 'provisional')
        && unit.dependsOn.every(dep => certified.has(dep));
    })) return planning;
  }
  const built = { ...planning, stage3 };
  if (stage4) {
    const oracle = ctx.ledger.getSafePoint('oracle');
    if (!oracle || stage4.oracleCommit !== oracle.commitOid || stage4.oracleTree !== oracle.treeOid
      || !hasColdCertificationOnTree(ctx, oracle.generation, oracle.treeOid)) return built;
  }
  const converged = { ...built, stage4 };
  if (!stage5 || (stage5.stoppedAtVerified && boundary.kind !== 'verified')) return converged;
  const point = ctx.ledger.getSafePoint(stage5.stoppedAtVerified ? 'verified' : 'final');
  if (!point || stage5.finalCommit !== point.commitOid || stage5.finalTree !== point.treeOid
    || !hasColdCertificationOnTree(ctx, point.generation, point.treeOid)) return converged;
  const head = ctx.ledger.getHead();
  if (point.generation !== ctx.getGeneration() || point.commitOid !== head) {
    // A fenced rewind appends a new head without rewriting the retained receipt.
    const recovery = ctx.ledger.getRecovery();
    if (recovery?.kind !== 'rewind' || recovery.generation !== ctx.getGeneration() || recovery.target !== 'final'
      || recovery.targetCommit !== point.commitOid || recovery.commitOid !== head) return converged;
  }
  return stages;
}
