import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resolveMigrationPolicy, type MigrationConfig } from '../config/schema.js';
import { isSyncEpochFlowId } from '../flow/phase-registry.js';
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

/** Only scheduler-exclusive, correctly scoped records identify staged execution.
 * Shared start/commit gates and children whose names resemble node IDs do not. */
function hasStagedHistory(state: CheckpointState, fingerprint: string): boolean {
  const plan = state.frozenEpochPlan!;
  const reject = (reason: string): never => { throw new RecoveryAnchorIntegrityError(`Cannot attest legacy scheduler: ${reason}. Restore matching Phase 4 history.`); };
  if (plan.some((epoch, i) => epoch.index !== i || !epoch.taskIds.length) ||
      new Set(plan.flatMap(e => e.taskIds)).size !== plan.reduce((count, e) => count + e.taskIds.length, 0)) reject('inconsistent frozen epoch membership');
  const single = new Set<number>(), multi = new Set<number>();
  const batch = (epoch: number, ordinal: number) => {
    const tasks = plan[epoch]?.taskIds;
    if (!tasks || tasks.length < 2 || !Number.isSafeInteger(ordinal) || ordinal < 0 || ordinal >= tasks.length) reject('batch outside its frozen epoch');
    multi.add(epoch);
  };
  const record = state.subflowCheckpoints?.['phase-4'];
  if (record) {
    const { flowId, completedExecutionIds } = record.snapshot;
    if (record.ownerPhase !== 4 || !isSyncEpochFlowId(flowId)) {
      reject('wrong Phase 4 subflow identity');
    }
    const prefix = `${flowId}/`;
    for (const id of completedExecutionIds) {
      if (!id.startsWith(prefix)) reject('execution outside the owning subflow');
      const [node, ...children] = id.slice(prefix.length).split('/');
      const match = /^epoch-(0|[1-9]\d*)-(.+)$/.exec(node!) ?? reject('execution outside a frozen epoch node');
      const epoch = Number(match[1]), role = match[2]!;
      if (!plan[epoch]) reject('execution outside the frozen epoch plan');
      if (/^task-.+-integrate$/.test(role)) reject('contradictory ready-DAG task integration');
      if (children.length) continue;
      if (role === 'migrate' || role === 'module-sync') single.add(epoch);
      const accepted = /^tasks-batch-(0|[1-9]\d*)-accept$/.exec(role);
      if (accepted) batch(epoch, Number(accepted[1]));
    }
  }
  for (const r of state.openEpochRecovery?.receipts ?? []) {
    if (r.kind !== 'batch') reject('contradictory ready-DAG integration receipt');
    if (r.planFingerprint !== fingerprint || r.epochIndex !== state.openEpochRecovery!.epochIndex ||
        !r.taskIds.length || r.taskIds.some(id => !plan[r.epochIndex]?.taskIds.includes(id))) reject('receipt outside its frozen epoch');
    const ordinal = Number(/^phase-4-epoch-\d+-batch-(0|[1-9]\d*)$/.exec(r.receiptId)?.[1]);
    batch(r.epochIndex, ordinal);
    if ((r.batchIndex !== undefined && r.batchIndex !== ordinal) || r.receiptId !== `phase-4-epoch-${r.epochIndex}-batch-${ordinal}` ||
        (r.executionRefs ?? []).some(ref => ref.ownerPhase !== 4 || ref.subflowKey !== 'phase-4' || !isSyncEpochFlowId(ref.flowId) ||
          ref.executionId !== `${ref.flowId}/epoch-${r.epochIndex}-tasks-batch-${ordinal}-accept`)) reject('unmatched native batch receipt identity');
  }
  if ([...single].some(epoch => multi.has(epoch))) reject('both single- and multi-batch execution in the same epoch');
  return Boolean(single.size || multi.size);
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
  const stagedHistory = hasStagedHistory(state, fingerprint);
  if (settings.scheduler === 'ready-dag' || meta?.semanticSettings?.scheduler === 'ready-dag' ||
      Object.keys(state.verifiedEpochAnchor?.stubContracts ?? {}).length || (!stagedHistory && meta?.semanticSettings?.scheduler !== 'staged')) {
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
