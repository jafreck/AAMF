import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MigrationConfig } from '../config/schema.js';
import { computeEpochPlanFingerprint, type CheckpointState, type FrozenEpochPlanMetadata } from './checkpoint.js';
import { RecoveryAnchorIntegrityError } from './target-change-set.js';

const settingsSchema = z.object({
  scheduler: z.enum(['staged', 'ready-dag']),
  levelsPerSync: z.number().int().positive(),
  testEveryNEpochs: z.number().int().positive(),
  preferCompilationUnitClosure: z.boolean(),
  respectCompilationUnitOrder: z.boolean(),
  maxConvergenceIterations: z.number().int().nonnegative(),
  maxParallelAgents: z.number().int().positive(),
  maxRetriesPerTask: z.number().int().positive(),
  buildConcurrency: z.number().int().nonnegative(),
  testWriterScope: z.enum(['per-task', 'per-epoch-unit', 'per-unit']),
  onTaskExhaustion: z.enum(['halt', 'quarantine']),
  qualityPolicy: z.enum(['strict', 'advisory']),
  minorRepass: z.boolean(),
  parityVerifierExecute: z.boolean(),
  validationFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

export type EpochPlanSemanticSettings = z.infer<typeof settingsSchema>;

export function epochPlanSettings(config: MigrationConfig): EpochPlanSemanticSettings {
  const m = config.pipeline.migration;
  const t = config.target;
  return {
    ...m.epochs, maxParallelAgents: config.execution.maxParallelAgents, maxRetriesPerTask: config.execution.maxRetriesPerTask,
    buildConcurrency: config.execution.buildConcurrency, testWriterScope: m.testWriterScope, qualityPolicy: m.qualityPolicy,
    minorRepass: m.minorRepass, onTaskExhaustion: m.onTaskExhaustion, parityVerifierExecute: m.parityVerifierExecute ?? false,
    validationFingerprint: createHash('sha256').update(JSON.stringify([t.formatCommand, t.buildCommand, t.lintCommand, t.testCommand,
      t.unitBuildCommand, t.unitTestCommand, Object.entries(config.oracle?.unitVerifyCommands ?? {}).sort(([a], [b]) => a.localeCompare(b))])).digest('hex'),
  };
}

export function validateEpochMetadata(state: CheckpointState): FrozenEpochPlanMetadata {
  const meta = state.frozenEpochPlanMetadata;
  const plan = state.frozenEpochPlan;
  if (!plan || (meta && (meta.planFingerprint !== computeEpochPlanFingerprint(plan) || !Number.isInteger(meta.version) || meta.version < 1))) {
    throw new RecoveryAnchorIntegrityError('Frozen epoch plan metadata fingerprint/version mismatch.');
  }
  if (!meta || !settingsSchema.safeParse(meta.semanticSettings).success) {
    throw new RecoveryAnchorIntegrityError('Legacy frozen plan lacks execution settings. Use the original config and --resume --confirm-legacy-settings; do not substitute new settings.');
  }
  const count = meta.cutoverFromEpoch ?? 0;
  if (!Number.isInteger(count) || count < 0 || count > plan.length || (meta.prefixSettings?.length ?? 0) !== count ||
      meta.prefixSettings?.some(s => !settingsSchema.safeParse(s).success)) {
    throw new RecoveryAnchorIntegrityError('Incomplete historical execution settings for the frozen prefix; restore the pre-cutover checkpoint.');
  }
  return meta;
}

export function assertFrozenExecutionSettings(config: MigrationConfig, state: CheckpointState): void {
  if (!state.frozenEpochPlan?.length) return;
  const meta = validateEpochMetadata(state);
  const current = epochPlanSettings(config);
  const drift = (Object.keys(current) as (keyof EpochPlanSemanticSettings)[]).filter(key => current[key] !== meta.semanticSettings[key]);
  if (drift.length) throw new RecoveryAnchorIntegrityError(
    `Frozen epoch plan v${meta.version} execution settings differ (${drift.join(', ')}). Use the original config to resume or cutover-epochs at a verified boundary.`,
  );
}

/** Metadata-less runs cannot prove cadence or concurrency. Never infer them from task IDs. */
export function confirmLegacyEpochSettings(config: MigrationConfig, state: CheckpointState): void {
  const plan = state.frozenEpochPlan;
  const meta = state.frozenEpochPlanMetadata;
  if (!plan?.length || (meta && settingsSchema.safeParse(meta.semanticSettings).success)) {
    throw new RecoveryAnchorIntegrityError('No legacy epoch settings to confirm.');
  }
  const fingerprint = computeEpochPlanFingerprint(plan);
  const settings = epochPlanSettings(config);
  if (meta && (meta.version !== 1 || meta.cutoverFromEpoch || meta.planFingerprint !== fingerprint ||
      Object.entries(meta.semanticSettings).some(([k, v]) => settings[k as keyof EpochPlanSemanticSettings] !== v))) {
    throw new RecoveryAnchorIntegrityError('Original epoch settings or history do not match legacy metadata.');
  }
  if ((state.verifiedEpochAnchor && state.verifiedEpochAnchor.planFingerprint !== fingerprint) ||
      (state.openEpochRecovery && state.openEpochRecovery.planFingerprint !== fingerprint)) {
    throw new RecoveryAnchorIntegrityError('Legacy plan fingerprint differs from the existing recovery proof.');
  }
  state.frozenEpochPlanMetadata = { version: 1, planFingerprint: fingerprint, semanticSettings: settings, updatedAt: new Date().toISOString() };
}
