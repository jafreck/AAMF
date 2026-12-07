import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MigrationConfig } from '../config/schema.js';
import { computeEpochPlanFingerprint, type CheckpointState, type FrozenEpochPlanMetadata } from './checkpoint.js';
import { RecoveryAnchorIntegrityError } from './target-change-set.js';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const legacySettingsSchema = z.object({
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
  validationFingerprint: hashSchema,
});

const settingsSchema = legacySettingsSchema.extend({ stubVerifierFingerprintV1: hashSchema });
const registrationsSchema = z.record(z.string().min(1), hashSchema);
export type EpochPlanSemanticSettings = z.infer<typeof settingsSchema>;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const compareIds = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : a > b ? 1 : 0;
const fingerprintRegistrations = (entries: Record<string, string>) =>
  digest(['aamf-stub-verifiers-v1', Object.entries(entries).sort(compareIds)]);

export function stubVerifierRegistrations(config: MigrationConfig): Record<string, string> {
  return Object.fromEntries(Object.entries(config.oracle?.stubContractWitnesses ?? {}).sort(compareIds).map(([id, witness]) => [id, witness.sha256]));
}

function commandFingerprint(config: MigrationConfig): string {
  const t = config.target;
  const units = Object.entries(config.oracle?.unitVerifyCommands ?? {});
  return digest([t.formatCommand, t.buildCommand, t.lintCommand, t.testCommand, t.unitBuildCommand, t.unitTestCommand,
    units.sort(([a], [b]) => a.localeCompare(b))]);
}

export function epochPlanSettings(config: MigrationConfig): EpochPlanSemanticSettings {
  const m = config.pipeline.migration;
  const stubVerifierFingerprintV1 = fingerprintRegistrations(stubVerifierRegistrations(config));
  return {
    ...m.epochs, maxParallelAgents: config.execution.maxParallelAgents, maxRetriesPerTask: config.execution.maxRetriesPerTask,
    buildConcurrency: config.execution.buildConcurrency, testWriterScope: m.testWriterScope, qualityPolicy: m.qualityPolicy,
    minorRepass: m.minorRepass, onTaskExhaustion: m.onTaskExhaustion, parityVerifierExecute: m.parityVerifierExecute ?? false,
    stubVerifierFingerprintV1,
    validationFingerprint: digest(['aamf-epoch-validation-v2', commandFingerprint(config), stubVerifierFingerprintV1]),
  };
}

export function validateEpochMetadata(state: CheckpointState, purpose: 'resume' | 'cutover' = 'resume'): FrozenEpochPlanMetadata {
  const meta = state.frozenEpochPlanMetadata;
  const plan = state.frozenEpochPlan;
  if (!plan || (meta && (meta.planFingerprint !== computeEpochPlanFingerprint(plan) || !Number.isInteger(meta.version) || meta.version < 1))) {
    throw new RecoveryAnchorIntegrityError('Frozen epoch plan metadata fingerprint/version mismatch.');
  }
  if (!meta || !settingsSchema.safeParse(meta.semanticSettings).success) {
    // An explicit cutover may replace a *wholly untouched* legacy plan. No
    // historical verifier bindings are inferred or used for executing workers.
    if (meta && purpose === 'cutover' && meta.stubVerifierRegistrationsV1 === undefined && meta.semanticSettings?.stubVerifierFingerprintV1 === undefined &&
        legacySettingsSchema.safeParse(meta.semanticSettings).success && (meta.cutoverFromEpoch ?? 0) === 0 && !meta.prefixSettings?.length &&
        state.verifiedEpochAnchor?.epochIndex === -1 && !state.openEpochRecovery && !state.acceptedWorkingTreeOid && !state.epochBaselineTreeOid &&
        !state.completedTasks.length && !state.failedTasks.length && !Object.keys(state.verifiedEpochAnchor.stubContracts ?? {}).length &&
        !state.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds.some(id => /\/epoch-\d+-/.test(id))) return meta;
    if (meta?.semanticSettings?.scheduler === 'ready-dag') throw new RecoveryAnchorIntegrityError(
      'Legacy ready-DAG plan lacks a proven stub verifier registration map. Do not infer it from current settings; use a verified entry-boundary cutover or restore a checkpoint with recorded bindings.',
    );
    throw new RecoveryAnchorIntegrityError('Legacy frozen plan lacks execution settings. Use the original config and --resume --confirm-legacy-settings; do not substitute new settings.');
  }
  if (!registrationsSchema.safeParse(meta.stubVerifierRegistrationsV1).success ||
      meta.semanticSettings.stubVerifierFingerprintV1 !== fingerprintRegistrations(meta.stubVerifierRegistrationsV1)) {
    throw new RecoveryAnchorIntegrityError('Frozen stub verifier registration proof is missing or inconsistent; restore matching plan metadata.');
  }
  for (const stub of [...Object.values(state.verifiedEpochAnchor?.stubContracts ?? {}),
    ...(state.openEpochRecovery?.receipts ?? []).flatMap(r => !r.stale && r.stubContract ? [r.stubContract] : [])]) {
    const registered = Object.hasOwn(meta.stubVerifierRegistrationsV1, stub.taskId) ? meta.stubVerifierRegistrationsV1[stub.taskId] : undefined;
    if (registered !== stub.witness?.sha256) throw new RecoveryAnchorIntegrityError(`Recorded verifier for ${stub.taskId} differs from its historical contract.`);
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
  const nativeIds = state.subflowCheckpoints?.['phase-4']?.snapshot.completedExecutionIds ?? [];
  const receipts = state.openEpochRecovery?.receipts ?? [];
  const stagedEvidence = meta?.semanticSettings?.scheduler === 'staged' || receipts.some(r => r.kind === 'batch') ||
    nativeIds.some(id => /\/epoch-\d+-tasks-batch-\d+-accept$/.test(id));
  if (settings.scheduler === 'ready-dag' || meta?.semanticSettings?.scheduler === 'ready-dag' ||
      receipts.some(r => r.kind === 'task') || Object.keys(state.verifiedEpochAnchor?.stubContracts ?? {}).length ||
      nativeIds.some(id => /\/epoch-\d+-task-.+-integrate$/.test(id)) || !stagedEvidence) {
    throw new RecoveryAnchorIntegrityError('Cannot attest missing ready-DAG stub verifier bindings or an unknown scheduler from a live configuration. Restore proven history or use a verified entry-boundary cutover of a wholly untouched legacy plan with recorded settings.');
  }
  if (meta && (meta.version !== 1 || meta.cutoverFromEpoch || meta.planFingerprint !== fingerprint || meta.stubVerifierRegistrationsV1 !== undefined ||
      meta.semanticSettings?.stubVerifierFingerprintV1 !== undefined || Object.entries(meta.semanticSettings ?? {}).some(([k, v]) =>
        (k === 'validationFingerprint' ? commandFingerprint(config) : settings[k as keyof EpochPlanSemanticSettings]) !== v))) {
    throw new RecoveryAnchorIntegrityError('Original epoch settings or history do not match legacy metadata.');
  }
  if ((state.verifiedEpochAnchor && state.verifiedEpochAnchor.planFingerprint !== fingerprint) ||
      (state.openEpochRecovery && state.openEpochRecovery.planFingerprint !== fingerprint)) {
    throw new RecoveryAnchorIntegrityError('Legacy plan fingerprint differs from the existing recovery proof.');
  }
  state.frozenEpochPlanMetadata = { version: 1, planFingerprint: fingerprint, semanticSettings: settings,
    stubVerifierRegistrationsV1: stubVerifierRegistrations(config), updatedAt: new Date().toISOString() };
}
