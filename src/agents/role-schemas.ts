/**
 * Strict Zod output schemas, deterministic JSON Schema rendering, and fenced
 * `aamf-json` output parsing for all AAMF agent roles.
 *
 * @module agents/role-schemas
 */

import { z } from 'zod';
import { extractCadreJsonWithError } from '@cadre-dev/framework/runtime';
import {
  ApiChangeRequestSchema,
  CompilationUnitSpecSchema,
  DeclarativeWiringDeltaSchema,
  GateFindingSchema,
  ParityCitationsSchema,
  type AgentRole,
} from '../spec/contracts.js';
export { ApiChangeRequestSchema, type ApiChangeRequest } from '../spec/contracts.js';

export const MISSING_BLOCK_ERROR = 'missing aamf-json block';

// ─── Shared Building Blocks ──────────────────────────────────────────────────

export const RoleStatusSchema = z.enum(['completed', 'failed']);
export type RoleStatus = z.infer<typeof RoleStatusSchema>;

const BaseRoleOutputFields = {
  status: RoleStatusSchema,
  summary: z.string().min(1),
  outputFiles: z.array(z.string().min(1)).default([]),
  notes: z.string().optional(),
};

// ─── Role Output Schemas ─────────────────────────────────────────────────────

export const BoundaryContractSpecSchema = z.object({
  unitId: z.string().min(1),
  contract: z.string().min(1),
  sharedTypes: z.array(z.string().min(1)).default([]),
}).strict();

export type BoundaryContractSpec = z.infer<typeof BoundaryContractSpecSchema>;

export const ArchitectSubmoduleSplitSchema = z.object({
  name: z.string().min(1).optional(),
  targetPath: z.string().min(1),
  startLine: z.number().int().min(1),
  endLine: z.number().int().min(1),
  symbols: z.array(z.string().min(1)).optional(),
}).strict();

export const ArchitectCycleBreakSchema = z.object({
  fromUnit: z.string().min(1),
  toUnit: z.string().min(1),
  contract: z.string().min(1),
}).strict();

export const ArchitectOutputSchema = z.object({
  ...BaseRoleOutputFields,
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  units: z.array(CompilationUnitSpecSchema).min(1),
  patterns: z.string().min(1),
  /** Concise Cross-Cutting Contract Charter (persisted to `state/plan/charter.md` and injected into Layer 2). */
  charter: z.string().min(1).optional(),
  boundaryContracts: z.array(BoundaryContractSpecSchema).default([]),
  cycleBreaks: z.array(ArchitectCycleBreakSchema).optional(),
  submoduleSplits: z.record(z.string().min(1), z.array(ArchitectSubmoduleSplitSchema)).optional(),
  risks: z.array(z.string().min(1)).default([]),
}).strict();

export type ArchitectOutput = z.infer<typeof ArchitectOutputSchema>;

export const ImplementerOutputSchema = z.object({
  ...BaseRoleOutputFields,
  taskId: z.string().min(1),
  wiringDelta: DeclarativeWiringDeltaSchema.optional(),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

export type ImplementerOutput = z.infer<typeof ImplementerOutputSchema>;

const ImplementerRecoverySchema = ImplementerOutputSchema.extend({
  wiringDelta: DeclarativeWiringDeltaSchema.nullable(),
  apiChangeRequest: ApiChangeRequestSchema.nullable(),
}).transform(({ wiringDelta, apiChangeRequest, ...rest }) => ({
  ...rest,
  ...(wiringDelta !== null ? { wiringDelta } : {}),
  ...(apiChangeRequest !== null ? { apiChangeRequest } : {}),
}));

export const AuditorCoverageSchema = z.object({
  checkedFiles: z.array(z.string().min(1)),
  checkedSymbols: z.array(z.string().min(1)),
}).strict();

export type AuditorCoverage = z.infer<typeof AuditorCoverageSchema>;

export const AuditorFindingVerdictSchema = z.object({
  findingId: z.string().min(1),
  status: z.enum(['confirmed-fixed', 'incomplete', 'invalid']),
  evidence: z.string().min(1),
  parity: ParityCitationsSchema.optional(),
}).strict();

export type AuditorFindingVerdict = z.infer<typeof AuditorFindingVerdictSchema>;

const AuditorBaseObjectSchema = z.object({
  ...BaseRoleOutputFields,
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  coverage: AuditorCoverageSchema,
  findings: z.array(GateFindingSchema).default([]),
  verdicts: z.array(AuditorFindingVerdictSchema).optional(),
  placeholderWitnesses: z.array(z.object({
    obligationId: z.string().min(1),
    targetPath: z.string().min(1),
  }).strict()).optional(),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

function checkAudit(data: z.infer<typeof AuditorBaseObjectSchema>, ctx: z.RefinementCtx) {
  if (
    auditorReportsNoBlockers(data)
    && data.coverage.checkedFiles.length === 0
    && data.coverage.checkedSymbols.length === 0
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['coverage'],
      message: 'Auditor cannot pass with empty coverage (checkedFiles and checkedSymbols are both empty)',
    });
  }
  for (let i = 0; i < data.findings.length; i++) {
    const finding = data.findings[i]!;
    if (
      (finding.severity === 'critical' || finding.severity === 'major')
      && (!finding.repairPaths || finding.repairPaths.length === 0)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings', i, 'repairPaths'],
        message: `Auditor ${finding.severity} finding "${finding.id}" must include a non-empty repairPaths array pointing to the root-cause file(s) requiring edits`,
      });
    }
  }
}

const OrdinaryAudit = AuditorBaseObjectSchema.extend({
  verdicts: z.array(AuditorFindingVerdictSchema.omit({ parity: true })).optional(),
});
const FinalAudit = OrdinaryAudit.omit({ placeholderWitnesses: true, apiChangeRequest: true });
export const AUDIT_PROFILES = {
  task: OrdinaryAudit.superRefine(checkAudit),
  unit: OrdinaryAudit.omit({ placeholderWitnesses: true }).superRefine(checkAudit),
  discovery: FinalAudit.omit({ verdicts: true }).superRefine(checkAudit),
  confirmation: FinalAudit.superRefine(checkAudit),
  obligation: FinalAudit.superRefine(checkAudit),
  parity: AuditorBaseObjectSchema.omit({ placeholderWitnesses: true, apiChangeRequest: true }).superRefine(checkAudit),
};
export type AuditProfile = keyof typeof AUDIT_PROFILES;
export const AuditorOutputSchema = AuditorBaseObjectSchema.superRefine(checkAudit);

export type AuditorOutput = z.infer<typeof AuditorOutputSchema>;

export function auditorReportsNoBlockers(output: Pick<AuditorOutput, 'status' | 'findings' | 'verdicts'>): boolean {
  return output.status === 'completed'
    && !output.findings.some(finding => finding.severity === 'critical' || finding.severity === 'major')
    && !output.verdicts?.some(verdict => verdict.status === 'incomplete');
}

export const BlockedFindingReasonSchema = z.enum([
  'ownership',
]);

export type BlockedFindingReason = z.infer<typeof BlockedFindingReasonSchema>;

export const ResolverBlockedFindingSchema = z.object({
  findingId: z.string().min(1),
  reason: BlockedFindingReasonSchema,
  requiredPaths: z.array(z.string().min(1)).min(1),
  note: z.string().min(1).optional(),
}).strict();

export type ResolverBlockedFinding = z.infer<typeof ResolverBlockedFindingSchema>;

export const ResolverOutputSchema = z.object({
  ...BaseRoleOutputFields,
  resolvedFindingIds: z.array(z.string().min(1)).default([]),
  unresolvedFindingIds: z.array(z.string().min(1)).default([]),
  blockedFindings: z.array(ResolverBlockedFindingSchema).default([]),
  wiringDelta: DeclarativeWiringDeltaSchema.optional(),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

export type ResolverOutput = Omit<z.infer<typeof ResolverOutputSchema>, 'blockedFindings'>
  & { readonly blockedFindings?: z.infer<typeof ResolverOutputSchema>['blockedFindings'] };

const BasicResolverSchema = ResolverOutputSchema.omit({ apiChangeRequest: true, wiringDelta: true, blockedFindings: true });
const PackageResolverSchema = ResolverOutputSchema.omit({ apiChangeRequest: true, wiringDelta: true });
export const RESOLVER_PROFILES = {
  scoped: { schema: ResolverOutputSchema.omit({ blockedFindings: true }), tier: 'frontier' },
  'scoped-local': { schema: ResolverOutputSchema.omit({ apiChangeRequest: true, blockedFindings: true }), tier: 'balanced' },
  local: { schema: BasicResolverSchema, tier: 'balanced' },
  workspace: { schema: PackageResolverSchema, tier: 'frontier' },
  wave: { schema: PackageResolverSchema, tier: 'balanced' },
  maintainer: { schema: BasicResolverSchema, tier: 'frontier' },
} as const;
export type ResolverProfile = keyof typeof RESOLVER_PROFILES;

export const E2eTesterOutputSchema = z.object({
  ...BaseRoleOutputFields,
}).strict();

export type E2eTesterOutput = z.infer<typeof E2eTesterOutputSchema>;

export const DocWriterOutputSchema = z.object({
  ...BaseRoleOutputFields,
}).strict();

export type DocWriterOutput = z.infer<typeof DocWriterOutputSchema>;

// ─── Role Schema Registry & Output Type Map ──────────────────────────────────

export interface RoleOutputMap {
  architect: ArchitectOutput;
  implementer: ImplementerOutput;
  auditor: AuditorOutput;
  resolver: ResolverOutput;
  'e2e-tester': E2eTesterOutput;
  'doc-writer': DocWriterOutput;
}

export const ROLE_OUTPUT_SCHEMAS: Readonly<{ [R in AgentRole]: z.ZodType<RoleOutputMap[R]> }> =
  Object.freeze({
    architect: ArchitectOutputSchema,
    implementer: ImplementerOutputSchema,
    auditor: AuditorOutputSchema,
    resolver: ResolverOutputSchema,
    'e2e-tester': E2eTesterOutputSchema,
    'doc-writer': DocWriterOutputSchema,
  });

// ─── Deterministic JSON Schema Rendering ─────────────────────────────────────

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJson);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeJson((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

const schemaSummaryCache = new Map<z.ZodType, string>();

export interface AgentJob<R extends AgentRole = AgentRole> {
  readonly role: R;
  readonly resolverProfile?: R extends 'resolver' ? ResolverProfile : never;
  readonly auditProfile?: R extends 'auditor' ? AuditProfile : never;
  readonly repairOutputOnly?: R extends 'implementer' ? boolean : never;
}

export function jobName({ role, resolverProfile, auditProfile, repairOutputOnly }: AgentJob) {
  if (role === 'resolver' ? !resolverProfile || !Object.hasOwn(RESOLVER_PROFILES, resolverProfile) : resolverProfile !== undefined) {
    throw new Error('Exactly resolver prompts require a valid resolver job profile');
  }
  if (repairOutputOnly && role !== 'implementer') throw new Error('Trailer recovery is only for implementers');
  if (auditProfile !== undefined && (role !== 'auditor' || !Object.hasOwn(AUDIT_PROFILES, auditProfile))) {
    throw new Error('Only auditors may select a valid audit profile');
  }
  return repairOutputOnly ? 'implementer-recovery' : resolverProfile ?? auditProfile ?? role;
}

function outputSchema<R extends AgentRole>({ role, resolverProfile, auditProfile, repairOutputOnly }: AgentJob<R>): z.ZodType<RoleOutputMap[R]> {
  const schemas: typeof ROLE_OUTPUT_SCHEMAS = {
    ...ROLE_OUTPUT_SCHEMAS,
    implementer: repairOutputOnly ? ImplementerRecoverySchema : ImplementerOutputSchema,
    resolver: resolverProfile ? RESOLVER_PROFILES[resolverProfile].schema : ResolverOutputSchema,
    auditor: auditProfile ? AUDIT_PROFILES[auditProfile] : AuditorOutputSchema,
  };
  return schemas[role];
}

/**
 * Render a deterministic JSON Schema summary for `role` to be injected into
 * Layer 1 by `prompt-assembler.ts`.
 */
export function renderSchemaSummary(job: AgentJob): string {
  const key = outputSchema(job);
  const cached = schemaSummaryCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const rawJsonSchema = z.toJSONSchema(key, {
    io: 'input',
    unrepresentable: 'any',
  });
  const canonical = canonicalizeJson(rawJsonSchema);
  const rendered = [
    '## Output Schema (Required)',
    '',
    '```json',
    JSON.stringify(canonical),
    '```',
  ].join('\n');
  schemaSummaryCache.set(key, rendered);
  return rendered;
}

// ─── Fenced `aamf-json` Extraction & Validation ──────────────────────────────

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Isolate the last complete, non-nested fenced block for `marker` so an aborted
 * streaming attempt cannot swallow a subsequent valid block.
 */
function isolateLastCompleteFencedBlock(content: string, marker: string): string | null {
  const escaped = escapeRegExp(marker);
  const openRe = new RegExp('```' + escaped + '[ \\t]*\\r?\\n', 'g');
  const closeRe = /\r?\n```[ \t]*(?=\r?\n|$)/g;

  const opens: Array<{ start: number; bodyStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = openRe.exec(content)) !== null) {
    opens.push({ start: match.index, bodyStart: match.index + match[0].length });
  }
  if (opens.length === 0) return null;

  const closes: Array<{ start: number; end: number }> = [];
  while ((match = closeRe.exec(content)) !== null) {
    closes.push({ start: match.index, end: match.index + match[0].length });
  }
  if (closes.length === 0) return null;

  let lastBlock: string | null = null;
  for (let i = 0; i < opens.length; i++) {
    const open = opens[i]!;
    const nextOpenStart = i + 1 < opens.length ? opens[i + 1]!.start : Infinity;
    const closing = closes.find((c) => c.start >= open.bodyStart && c.start < nextOpenStart);
    if (closing) {
      lastBlock = content.slice(open.start, closing.end);
    }
  }
  return lastBlock;
}

export function hasCompleteAamfJsonBlock(content: string): boolean {
  return isolateLastCompleteFencedBlock(content, 'aamf-json') !== null;
}

export function lostImplementerRequest(previous: string, recovered: ImplementerOutput): string | undefined {
  const trailer = isolateLastCompleteFencedBlock(previous, 'aamf-json') ?? previous;
  const parsed = extractCadreJsonWithError(trailer, 'aamf-json', { select: 'last' }).parsed;
  for (const [field, schema] of [
    ['apiChangeRequest', ApiChangeRequestSchema],
    ['wiringDelta', DeclarativeWiringDeltaSchema],
  ] as const) {
    const raw = parsed && typeof parsed === 'object' && field in parsed ? Reflect.get(parsed, field) : undefined;
    const prior = schema.safeParse(raw);
    if (prior.success) {
      if (JSON.stringify(canonicalizeJson(prior.data)) !== JSON.stringify(canonicalizeJson(recovered[field]))) return field;
    } else if (recovered[field] === undefined && (raw != null || new RegExp(`"${field}"\\s*:\\s*[{\\[]`).test(trailer))) {
      return field;
    }
  }
  return undefined;
}

export type ParseRoleOutputResult<R extends AgentRole> =
  | { readonly ok: true; readonly data: RoleOutputMap[R] }
  | { readonly ok: false; readonly error: string };

/**
 * Extract the final fenced `aamf-json` block from `rawText` via Cadre's
 * `extractCadreJsonWithError` and validate it against the strict Zod schema
 * registered for `role`.
 */
export function parseRoleOutput<R extends AgentRole>(
  job: AgentJob<R>,
  rawText: string,
): ParseRoleOutputResult<R> {
  const isolated = isolateLastCompleteFencedBlock(rawText, 'aamf-json');
  const extracted = extractCadreJsonWithError(isolated ?? rawText, 'aamf-json', { select: 'last' });

  if (extracted.parseError !== null) {
    if (extracted.parseError === 'No aamf-json block found') {
      return { ok: false, error: MISSING_BLOCK_ERROR };
    }
    return { ok: false, error: `malformed JSON in aamf-json block: ${extracted.parseError}` };
  }

  const validated = outputSchema(job).safeParse(extracted.parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return { ok: false, error: `schema validation failed for ${job.role}: ${issues}` };
  }

  return { ok: true, data: validated.data };
}
