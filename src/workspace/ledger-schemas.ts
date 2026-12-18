/**
 * Validated Zod schemas for all durable JSON columns persisted in `run.db`.
 *
 * Centralizes deserialization validation so `RunLedger` never returns
 * unchecked `JSON.parse(...) as T` casts from persisted rows.
 *
 * @module workspace/ledger-schemas
 */

import { z } from 'zod';
import {
  AssuranceLevelSchema,
  GateFindingSchema,
  GateResultSchema,
  ObligationRecordSchema,
  ObligationWitnessSchema,
  RemediationBatchSchema,
} from '../spec/contracts.js';

export class LedgerValidationError extends Error {
  readonly label: string;

  constructor(label: string, detail: string, options?: { readonly cause?: unknown }) {
    super(`Invalid persisted ledger payload for ${label}: ${detail}`, options);
    this.name = 'LedgerValidationError';
    this.label = label;
  }
}

export function parseJsonWithSchema<T>(
  raw: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LedgerValidationError(
      label,
      `malformed JSON (${err instanceof Error ? err.message : String(err)})`,
      { cause: err },
    );
  }
  const checked = schema.safeParse(parsed);
  if (!checked.success) {
    throw new LedgerValidationError(label, checked.error.message, { cause: checked.error });
  }
  return checked.data;
}

export function parseScalarWithSchema<T>(
  value: unknown,
  schema: z.ZodType<T>,
  label: string,
): T {
  const checked = schema.safeParse(value);
  if (!checked.success) {
    throw new LedgerValidationError(label, checked.error.message, { cause: checked.error });
  }
  return checked.data;
}

export const StringArraySchema = z.array(z.string());
export const FinalizationRevisionSchema = z.strictObject({
  id: z.string().min(1),
  generation: z.number().int().nonnegative(),
  verifiedCommit: z.string().min(1),
  verifiedTree: z.string().min(1),
  profileId: z.string().min(1),
  baseDigest: z.string().min(1),
  commitOid: z.string().min(1),
  treeOid: z.string().min(1),
  phase: z.enum(['e2e-tester', 'doc-writer', 'audit']),
  awaitingVerification: z.boolean(),
  failingTest: RemediationBatchSchema.shape.failingTest,
  prepared: z.strictObject({
    verificationId: z.string().min(1),
    audit: GateResultSchema.optional(),
    decisions: z.array(ObligationRecordSchema),
  }).optional(),
});
export type FinalizationRevision = z.infer<typeof FinalizationRevisionSchema>;

export const Stage5AssuranceReceiptSchema = z.object({
  assuranceLevel: AssuranceLevelSchema,
  assuranceReasons: StringArraySchema,
  obligationClosed: z.boolean(),
  treeOid: z.string().min(1),
  sourceRevision: z.number().int().nonnegative(),
}).strict();
export type Stage5AssuranceReceipt = z.infer<typeof Stage5AssuranceReceiptSchema>;
export const JsonRecordSchema = z.record(z.string(), z.unknown());
export const GateFindingListSchema = z.array(GateFindingSchema);

export const RecoveryIntentKindSchema = z.enum(['rewind', 'retry']);
export const RecoveryIntentStateSchema = z.enum(['pending', 'fenced', 'promoted', 'done']);

export const PreservedTaskSpecSchema = z.object({
  taskId: z.string().min(1),
  unitId: z.string().min(1),
  ownedPaths: z.array(z.string()),
  dependsOn: z.array(z.string()),
}).strict();

export const RecoveryIntentSchema = z.object({
  id: z.string().min(1),
  kind: RecoveryIntentKindSchema,
  target: z.string().min(1),
  reason: z.string(),
  oldTip: z.string().min(1),
  oldGeneration: z.number().int().nonnegative(),
  targetCommit: z.string().min(1),
  treeOid: z.string().min(1),
  targetSafePointId: z.string().optional(),
  retainedSafePointIds: z.array(z.string()).optional(),
  preservedTasks: z.array(PreservedTaskSpecSchema),
  invalidatedUnits: z.array(z.string().min(1)).optional(),
  retryObligationsCleaned: z.literal(true).optional(),
  state: RecoveryIntentStateSchema,
  generation: z.number().int().nonnegative().optional(),
  commitOid: z.string().min(1).optional(),
}).strict();

export const FlowSnapshotPayloadSchema = z.object({
  flowId: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  startedAt: z.string().optional(),
  updatedAt: z.string().optional(),
  completedExecutionIds: z.array(z.string()).optional(),
  outputs: JsonRecordSchema.optional(),
  executionOutputs: JsonRecordSchema.optional(),
  metadata: JsonRecordSchema.optional(),
  error: z.unknown().optional(),
}).passthrough();

export type FlowSnapshotPayload = z.infer<typeof FlowSnapshotPayloadSchema>;

export const StageOutputPayloadSchema = JsonRecordSchema;

export const Stage2CheckpointSchema = z.object({
  safePointCommit: z.string().min(1),
  safePointTree: z.string().min(1),
  planId: z.string().min(1),
  planHash: z.string().min(1),
  cacheKey: z.string().min(1).optional(),
  cacheSeedPromoted: z.boolean(),
}).strict();

export type Stage2Checkpoint = Readonly<z.infer<typeof Stage2CheckpointSchema>>;

export const PersistedObligationEvidenceSchema = z.union([
  z.string(),
  z.object({
    text: z.string().optional(),
    witness: ObligationWitnessSchema,
  }).strict(),
  ObligationWitnessSchema,
]);
