/**
 * Strict Zod output schemas, deterministic JSON Schema rendering, and fenced
 * `aamf-json` output parsing for all 7 AAMF agent roles.
 *
 * @module agents/role-schemas
 */

import { z } from 'zod';
import { extractCadreJsonWithError } from '@cadre-dev/framework/runtime';
import {
  CompilationUnitSpecSchema,
  DeclarativeWiringDeltaSchema,
  DisputedFindingSchema,
  GateFindingSchema,
  type AgentRole,
} from '../spec/contracts.js';

export const MISSING_BLOCK_ERROR = 'missing aamf-json block';

// ─── Shared Building Blocks ──────────────────────────────────────────────────

export const RoleStatusSchema = z.enum(['completed', 'failed', 'needs-review']);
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
  ownershipSketch: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
  submoduleSplits: z.record(z.string().min(1), z.array(ArchitectSubmoduleSplitSchema)).optional(),
  risks: z.array(z.string().min(1)).default([]),
}).strict();

export type ArchitectOutput = z.infer<typeof ArchitectOutputSchema>;

export const RemediationDuplicateSchema = z.object({
  duplicateId: z.string().min(1),
  canonicalId: z.string().min(1),
  reason: z.string().min(1),
}).strict();

export type RemediationDuplicate = z.infer<typeof RemediationDuplicateSchema>;

export const RemediationPlanPackageSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  findingIds: z.array(z.string().min(1)).min(1),
  targetUnits: z.array(z.string().min(1)),
  affectedPaths: z.array(z.string().min(1)),
  dependsOn: z.array(z.string().min(1)),
  designBrief: z.string().min(1),
  antiPatterns: z.array(z.string().min(1)),
  verificationHint: z.string(),
}).strict();

export type RemediationPlanPackage = z.infer<typeof RemediationPlanPackageSchema>;

export const RemediationPlanSchema = z.object({
  status: z.enum(['completed', 'ok', 'needs-review', 'failed']),
  summary: z.string().min(1),
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  notes: z.string().optional(),
  duplicates: z.array(RemediationDuplicateSchema).default([]),
  packages: z.array(RemediationPlanPackageSchema).default([]),
  disputedFindings: z.array(DisputedFindingSchema).default([]),
}).strict().superRefine((data, ctx) => {
  if (data.packages.length === 0 && data.disputedFindings.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['packages'],
      message: 'Remediation plan must contain at least one work package or one disputed finding',
    });
  }
});

export type RemediationPlan = z.infer<typeof RemediationPlanSchema>;

export const Stage5DisputeVerdictSchema = z.object({
  findingId: z.string().min(1),
  decision: z.enum(['dismissed', 'upheld']),
  rationale: z.string().min(1),
}).strict();

export type Stage5DisputeVerdict = z.infer<typeof Stage5DisputeVerdictSchema>;

export const Stage5DisputeAdjudicationSchema = z.object({
  status: z.enum(['completed', 'ok', 'needs-review', 'failed']),
  summary: z.string().min(1),
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  notes: z.string().optional(),
  coverage: z.object({
    checkedFiles: z.array(z.string().min(1)),
    checkedSymbols: z.array(z.string().min(1)),
  }).strict(),
  verdicts: z.array(Stage5DisputeVerdictSchema).min(1),
}).strict().superRefine((data, ctx) => {
  if (data.coverage.checkedFiles.length === 0 && data.coverage.checkedSymbols.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['coverage'],
      message: 'Dispute adjudication requires non-empty coverage (checkedFiles or checkedSymbols)',
    });
  }
});

export type Stage5DisputeAdjudication = z.infer<typeof Stage5DisputeAdjudicationSchema>;

export interface OutputSchemaOverride<TOutput = unknown> {
  readonly key: string;
  readonly schema: z.ZodType<TOutput>;
}

export const ApiChangeRequestSchema = z.object({
  targetUnit: z.string().min(1),
  kind: z.enum(['additive', 'breaking']),
  reason: z.string().min(1),
  proposedApi: z.string().min(1),
}).strict();

export type ApiChangeRequest = z.infer<typeof ApiChangeRequestSchema>;

export const ImplementerOutputSchema = z.object({
  ...BaseRoleOutputFields,
  taskId: z.string().min(1),
  implementedFiles: z.array(z.string().min(1)).default([]),
  testFiles: z.array(z.string().min(1)).default([]),
  dischargedPlaceholders: z.array(z.string().min(1)).default([]),
  wiringDelta: DeclarativeWiringDeltaSchema.optional(),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

export type ImplementerOutput = z.infer<typeof ImplementerOutputSchema>;

export const AuditorCoverageSchema = z.object({
  checkedFiles: z.array(z.string().min(1)),
  checkedSymbols: z.array(z.string().min(1)),
}).strict();

export type AuditorCoverage = z.infer<typeof AuditorCoverageSchema>;

const AuditorBaseObjectSchema = z.object({
  ...BaseRoleOutputFields,
  outputFiles: z.array(z.string().min(1)).max(0).default([]),
  passed: z.boolean(),
  coverage: AuditorCoverageSchema,
  findings: z.array(GateFindingSchema).default([]),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

export const AuditorOutputSchema = AuditorBaseObjectSchema.superRefine((data, ctx) => {
  if (
    data.passed
    && data.coverage.checkedFiles.length === 0
    && data.coverage.checkedSymbols.length === 0
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['coverage'],
      message: 'Auditor cannot pass with empty coverage (checkedFiles and checkedSymbols are both empty)',
    });
  }
  if (
    data.passed
    && data.findings.some((f) => f.severity === 'critical' || f.severity === 'major')
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['passed'],
      message: 'Auditor cannot pass when critical or major findings are present',
    });
  }
});

export type AuditorOutput = z.infer<typeof AuditorOutputSchema>;

export const BlockedFindingReasonSchema = z.enum([
  'ownership',
  'external-dependency',
  'contract-mismatch',
]);

export type BlockedFindingReason = z.infer<typeof BlockedFindingReasonSchema>;

export const ResolverBlockedFindingSchema = z.object({
  findingId: z.string().min(1),
  reason: BlockedFindingReasonSchema,
  requiredPaths: z.array(z.string().min(1)).default([]),
  note: z.string().min(1).optional(),
}).strict();

export type ResolverBlockedFinding = z.infer<typeof ResolverBlockedFindingSchema>;

export const ResolverOutputSchema = z.object({
  ...BaseRoleOutputFields,
  resolvedFindingIds: z.array(z.string().min(1)).default([]),
  unresolvedFindingIds: z.array(z.string().min(1)).default([]),
  blockedFindings: z.array(ResolverBlockedFindingSchema).default([]),
  disputedFindings: z.array(DisputedFindingSchema).default([]),
  modifiedFiles: z.array(z.string().min(1)).default([]),
  wiringDelta: DeclarativeWiringDeltaSchema.optional(),
  apiChangeRequest: ApiChangeRequestSchema.optional(),
}).strict();

export type ResolverOutput = z.infer<typeof ResolverOutputSchema>;

export const E2eSuiteRecordSchema = z.object({
  name: z.string().min(1),
  filePath: z.string().min(1),
  coveredUnits: z.array(z.string().min(1)).default([]),
  scenarios: z.array(z.string().min(1)).default([]),
}).strict();

export type E2eSuiteRecord = z.infer<typeof E2eSuiteRecordSchema>;

export const E2eTesterOutputSchema = z.object({
  ...BaseRoleOutputFields,
  suites: z.array(E2eSuiteRecordSchema).default([]),
}).strict();

export type E2eTesterOutput = z.infer<typeof E2eTesterOutputSchema>;

export const DocumentRecordSchema = z.object({
  path: z.string().min(1),
  kind: z.enum(['readme', 'architecture', 'api', 'migration-notes', 'other']),
  title: z.string().min(1),
}).strict();

export type DocumentRecord = z.infer<typeof DocumentRecordSchema>;

export const DocWriterOutputSchema = z.object({
  ...BaseRoleOutputFields,
  documents: z.array(DocumentRecordSchema).default([]),
}).strict();

export type DocWriterOutput = z.infer<typeof DocWriterOutputSchema>;

export const RefactorerOutputSchema = z.object({
  ...BaseRoleOutputFields,
  refactoredFiles: z.array(z.string().min(1)).default([]),
  improvements: z.array(z.string().min(1)).default([]),
}).strict();

export type RefactorerOutput = z.infer<typeof RefactorerOutputSchema>;

// ─── Role Schema Registry & Output Type Map ──────────────────────────────────

export interface RoleOutputMap {
  architect: ArchitectOutput;
  implementer: ImplementerOutput;
  auditor: AuditorOutput;
  resolver: ResolverOutput;
  'e2e-tester': E2eTesterOutput;
  'doc-writer': DocWriterOutput;
  refactorer: RefactorerOutput;
}

export const ROLE_OUTPUT_SCHEMAS: Readonly<{ [R in AgentRole]: z.ZodType<RoleOutputMap[R]> }> =
  Object.freeze({
    architect: ArchitectOutputSchema,
    implementer: ImplementerOutputSchema,
    auditor: AuditorOutputSchema,
    resolver: ResolverOutputSchema,
    'e2e-tester': E2eTesterOutputSchema,
    'doc-writer': DocWriterOutputSchema,
    refactorer: RefactorerOutputSchema,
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

const schemaSummaryCache = new Map<AgentRole, string>();
const customSchemaSummaryCache = new WeakMap<z.ZodType, string>();

function formatRenderedSchemaSummary(schema: z.ZodType): string {
  const rawJsonSchema = z.toJSONSchema(schema, {
    io: 'input',
    unrepresentable: 'any',
  });
  const canonical = canonicalizeJson(rawJsonSchema);
  return [
    '## Output Schema (Required)',
    '',
    'End your final response with a single fenced `aamf-json` block matching this JSON Schema:',
    '',
    '```json',
    JSON.stringify(canonical),
    '```',
  ].join('\n');
}

/**
 * Render a deterministic JSON Schema summary for `role` to be injected into
 * Layer 1 by `prompt-assembler.ts`.
 */
export function renderSchemaSummary(role: AgentRole): string {
  const cached = schemaSummaryCache.get(role);
  if (cached !== undefined) {
    return cached;
  }

  const rendered = formatRenderedSchemaSummary(ROLE_OUTPUT_SCHEMAS[role]);
  schemaSummaryCache.set(role, rendered);
  return rendered;
}

/**
 * Render (and cache by schema identity) a deterministic JSON Schema summary
 * for an explicit override Zod schema (for example Stage 4 architect triage).
 */
export function renderSchemaSummaryForZod(schema: z.ZodType): string {
  const cached = customSchemaSummaryCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }

  const rendered = formatRenderedSchemaSummary(schema);
  customSchemaSummaryCache.set(schema, rendered);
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

export type ParseOutputResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string };

export type ParseRoleOutputResult<R extends AgentRole> = ParseOutputResult<RoleOutputMap[R]>;

/**
 * Extract the final fenced `aamf-json` block from `rawText` and validate it
 * against the explicit `schemaOverride`.
 */
export function parseOutputWithSchema<T>(
  role: AgentRole,
  rawText: string,
  schemaOverride: z.ZodType<T>,
): ParseOutputResult<T> {
  const isolated = isolateLastCompleteFencedBlock(rawText, 'aamf-json');
  const extracted = extractCadreJsonWithError(isolated ?? rawText, 'aamf-json', { select: 'last' });

  if (extracted.parseError !== null) {
    if (extracted.parseError === 'No aamf-json block found') {
      return { ok: false, error: MISSING_BLOCK_ERROR };
    }
    return { ok: false, error: `malformed JSON in aamf-json block: ${extracted.parseError}` };
  }

  const validated = schemaOverride.safeParse(extracted.parsed);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    return { ok: false, error: `schema validation failed for ${role}: ${issues}` };
  }

  return { ok: true, data: validated.data };
}

/**
 * Extract the final fenced `aamf-json` block from `rawText` via Cadre's
 * `extractCadreJsonWithError` and validate it against the strict Zod schema
 * registered for `role`.
 */
export function parseRoleOutput<R extends AgentRole>(
  role: R,
  rawText: string,
): ParseRoleOutputResult<R> {
  return parseOutputWithSchema<RoleOutputMap[R]>(role, rawText, ROLE_OUTPUT_SCHEMAS[role]);
}
