import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resolveMigrationPolicy, type MigrationConfig } from '../config/schema.js';
import { computeEpochPlanFingerprint, type CheckpointState, type FrozenEpochPlanMetadata } from './checkpoint.js';
import { RecoveryAnchorIntegrityError } from './target-change-set.js';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const settingsSchema = z.object({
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
  stubVerifierFingerprintV1: hashSchema,
});

const registrationsSchema = z.record(z.string().min(1), hashSchema);
export type EpochPlanSemanticSettings = z.infer<typeof settingsSchema>;

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const defaultPolicyDigest = digest(resolveMigrationPolicy());
const compareIds = ([a]: [string, unknown], [b]: [string, unknown]) => a < b ? -1 : a > b ? 1 : 0;
const fingerprintRegistrations = (entries: Record<string, string>) =>
  digest(['aamf-stub-verifiers-v1', Object.entries(entries).sort(compareIds)]);

export function stubVerifierRegistrations(config: MigrationConfig): Record<string, string> {
  return Object.fromEntries(Object.entries(config.oracle?.stubContractWitnesses ?? {}).sort(compareIds).map(([id, witness]) => [id, witness.sha256]));
}

function commandFingerprint(config: MigrationConfig): string {
  const t = config.target;
  const units = Object.entries(config.oracle?.unitVerifyCommands ?? {});
  const inputs: unknown[] = [
    t.formatCommand, t.buildCommand, t.lintCommand, t.testCommand, t.unitBuildCommand, t.unitTestCommand,
    units.sort(([a], [b]) => a.localeCompare(b)),
  ];
  // Preserve identical fingerprints for existing configs that do not set unitLintCommand.
  if (t.unitLintCommand !== undefined) {
    inputs.push(['unitLintCommand', t.unitLintCommand]);
  }
  return digest(inputs);
}

export function epochPlanSettings(config: MigrationConfig): EpochPlanSemanticSettings {
  const m = config.pipeline.migration;
  const stubVerifierFingerprintV1 = fingerprintRegistrations(stubVerifierRegistrations(config));
  const validationInputs: unknown[] = ['aamf-epoch-validation-v2', commandFingerprint(config), stubVerifierFingerprintV1];
  const policy = resolveMigrationPolicy(config);
  const packs = Object.entries(config.languages ?? {}).sort(compareIds);
  // Keep the existing proof for runs with the original policy and built-in packs.
  if (packs.length || digest(policy) !== defaultPolicyDigest) validationInputs.push(policy, packs);
  return {
    ...m.epochs, maxParallelAgents: config.execution.maxParallelAgents, maxRetriesPerTask: config.execution.maxRetriesPerTask,
    buildConcurrency: config.execution.buildConcurrency, testWriterScope: m.testWriterScope, qualityPolicy: m.qualityPolicy,
    minorRepass: m.minorRepass, onTaskExhaustion: m.onTaskExhaustion, parityVerifierExecute: m.parityVerifierExecute ?? false,
    stubVerifierFingerprintV1,
    validationFingerprint: digest(validationInputs),
  };
}

export function validateEpochMetadata(state: CheckpointState): FrozenEpochPlanMetadata {
  const meta = state.frozenEpochPlanMetadata;
  const plan = state.frozenEpochPlan;
  if (!plan || (meta && (meta.planFingerprint !== computeEpochPlanFingerprint(plan) || !Number.isInteger(meta.version) || meta.version < 1))) {
    throw new RecoveryAnchorIntegrityError('Frozen epoch plan metadata fingerprint/version mismatch.');
  }
  if (!meta || !settingsSchema.safeParse(meta.semanticSettings).success) {
    throw new RecoveryAnchorIntegrityError(
      'Frozen epoch plan metadata is missing or invalid; restore matching plan metadata.',
    );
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
