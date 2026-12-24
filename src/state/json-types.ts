import { z } from 'zod';
import { issue } from '../contracts.ts';

export const revisionJson = z.object({ commit: z.string(), tree: z.string() });
export type RevisionJson = z.infer<typeof revisionJson>;

export const sourceJson = z.object({
  fingerprint: z.string(),
  baseline: z.string().min(1).nullable(),
  digest: z.string(),
  manifest: z.string().nullable().optional(),
});
export type SourceJson = z.infer<typeof sourceJson>;

export const retryJson = z.object({
  target: z.string(),
  model: z.string().nullable(),
  guidance: z.array(z.string()),
});
export type RetryJson = z.infer<typeof retryJson>;

export const workDepJson = z.tuple([z.string(), z.number()]);
export const workDeltaJson = z.object({ ordinal: z.number(), preimage: z.number(), delta: z.number() });
export const protectedPathJson = z.object({ path: z.string(), oid: z.string(), tree: z.string() });

export const recordedGateJson = z.object({
  name: z.string(),
  passed: z.boolean(),
  diagnostics: z.string(),
  durationMs: z.number(),
  findings: z.array(issue).optional(),
  waiver: z.string().optional(),
  exitCode: z.number().optional(),
  binding: z.string().optional(),
});
export type RecordedGateJson = z.infer<typeof recordedGateJson>;

export const auditMetaJson = z.object({
  identity: z.string().optional(),
  reused: z.number().nullable().optional(),
  round: z.number().optional(),
  files: z.array(z.tuple([z.string(), z.string().nullable()])).optional(),
});
export type AuditMetaJson = z.infer<typeof auditMetaJson>;

export const packageJson = z.object({
  base: revisionJson,
  authored: revisionJson.optional(),
  outcome: z.string().nullable().optional(),
  findings: z.array(z.number()).default([]),
  scopes: z.array(z.object({
    finding: z.number(),
    paths: z.array(z.string()),
    reason: z.string(),
    approved: z.boolean(),
  })).default([]),
  recurrences: z.array(z.number()).default([]),
});
export type PackageJson = z.infer<typeof packageJson>;

export const causeJson = z.object({
  assignment: z.number(),
  key: z.number(),
  path: z.string(),
  before: z.string().nullable(),
  after: z.string().nullable(),
});

export const attemptRepairJson = z.object({
  manifest: z.array(z.object({
    ordinal: z.number(),
    base: revisionJson,
    definition: z.string(),
    assignment: z.number().nullable().optional(),
  })).default([]),
  inputs: z.array(z.number()).default([]),
  probes: z.array(z.object({
    id: z.number(),
    kind: z.string(),
    subject: revisionJson,
    profile: z.string(),
    started: z.number(),
    ended: z.number().optional(),
    gates: z.array(recordedGateJson).optional(),
  })).default([]),
  rebuild: z.object({
    subject: revisionJson,
    exclusions: z.array(z.number()),
  }).optional(),
  retention: z.object({
    retained: z.number(),
    checks: z.array(recordedGateJson),
    causes: z.array(causeJson),
  }).optional(),
  proofInputs: z.array(z.number()).default([]),
  rejections: z.array(z.object({
    assignment: z.number(),
    forwarded: z.boolean(),
  })).default([]),
});
export type AttemptRepairJson = z.infer<typeof attemptRepairJson>;

export const certificateJson = z.object({
  unit: z.string(),
  version: z.number(),
  verification: z.number(),
  deps: z.array(z.object({ dependency: z.string(), certificate: z.number() })).default([]),
});

export const lineageJson = z.object({
  units: z.array(z.string()).default([]),
  changedUnits: z.array(z.string()).default([]),
  certificates: z.array(certificateJson).default([]),
  witnesses: z.array(z.object({
    plan: z.string(),
    obligation: z.string(),
    verification: z.number(),
  })).default([]),
  confirmations: z.array(z.object({
    finding: z.number(),
    verification: z.number(),
  })).default([]),
  contributions: z.array(z.number()).default([]),
  retirements: z.array(z.object({
    stream: z.string(),
    tip: z.number(),
  })).default([]),
  members: z.array(z.number()).default([]),
});
export type LineageJson = z.infer<typeof lineageJson>;

export const apiRequestJson = z.object({
  id: z.number(),
  upstream: z.string(),
  reason: z.string(),
  origin: z.number().nullable(),
  reservation: z.object({ base: z.number(), certificate: z.number() }).optional(),
});
export type ApiRequestJson = z.infer<typeof apiRequestJson>;

export const convergenceStateJson = z.object({
  failure: z.object({
    verification: z.number(),
    signature: z.string(),
    conclusion: z.enum(['edited', 'expanded', 'stalled', 'blocked']).nullable(),
  }).optional(),
  packages: z.array(z.object({ ordinal: z.number(), assignment: z.number() })).default([]),
  admissions: z.array(z.object({
    attempt: z.number(),
    assignment: z.number(),
    verification: z.number(),
    admitted: z.boolean(),
  })).default([]),
  reviews: z.array(z.object({
    shard: z.string(),
    assignment: z.number(),
    blockers: z.number(),
  })).default([]),
  uses: z.array(z.object({ shard: z.string(), assignment: z.number() })).default([]),
  settlements: z.array(z.object({
    attempt: z.number(),
    obligation: z.string(),
    shard: z.string(),
    kind: z.string(),
    status: z.string(),
    waiver: z.string().nullable(),
  })).default([]),
});
export type ConvergenceStateJson = z.infer<typeof convergenceStateJson>;

export const recoveryIntentPayload = z.object({
  boundary: z.number(),
  selected: z.string().nullable(),
  head: z.number(),
  profile: z.string(),
  error: z.string().nullable().optional(),
  inputs: z.array(z.object({ unit: z.string(), task: z.string(), acceptance: z.number() })).default([]),
});

export const invalidationPayload = z.object({
  boundary: z.number(),
  boundaryName: z.string(),
  selected: z.string().nullable(),
  kind: z.enum(['adopt', 'rewind', 'retry']),
});

export const adoptionPayload = z.object({
  name: z.string(),
  base: z.number(),
  oid: z.string(),
  tree: z.string(),
  message: z.string(),
  acceptance: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
});

export const exportPayload = z.object({
  source: z.string().nullable(),
  acceptance: z.number().nullable(),
  oid: z.string(),
  tree: z.string(),
  ref: z.string(),
  expected: z.string().nullable(),
  error: z.string().nullable().optional(),
});

export const limitPayload = z.object({
  name: z.string(),
  reason: z.string(),
  subject: z.number().optional(),
  remaining: z.array(z.object({ id: z.number(), code: z.string() })).optional(),
});

export function parseJson<T>(raw: unknown, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(z.string().parse(raw)));
}
