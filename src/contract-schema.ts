import { z } from 'zod';

export const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
export const path = z.string().min(1).refine(value => !/[\0\\:\r\n]/.test(value)
  && value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'));
export const scope = z.union([path, z.literal('.')]);
const line = z.int().positive();
export const sourceRange = z.strictObject({ path, start: line, end: line })
  .refine(range => range.end >= range.start, 'Source range ends before its first line');
export type SourceRange = z.infer<typeof sourceRange>;
export const sourceOverviewModule = z.strictObject({
  id: z.int().nonnegative(),
  files: z.array(z.string()),
  symbolCount: z.int().nonnegative(),
  symbols: z.array(z.string()),
  totalLines: z.int().nonnegative(),
  dependsOn: z.array(z.int().nonnegative()),
  dependedOnBy: z.array(z.int().nonnegative()),
});
export const sourceOverviewSeam = z.strictObject({
  id: z.string(),
  from: z.string(),
  to: z.string(),
  kind: z.string(),
  name: z.string(),
  lines: z.array(line),
});
export const sourceOverviewDeclaration = z.strictObject({
  id: z.string(),
  name: z.string(),
  kind: z.string(),
  signature: z.string().nullable(),
  startLine: line,
  endLine: line,
});
export const sourceOverview = z.strictObject({
  files: z.record(z.string(), z.int().nonnegative()),
  entryPoints: z.array(z.string()),
  declarations: z.record(z.string(), z.array(sourceOverviewDeclaration)),
  modules: z.array(sourceOverviewModule),
  cycles: z.array(z.array(z.int().nonnegative())),
  seams: z.array(sourceOverviewSeam),
  unresolved: z.array(z.tuple([z.string(), z.int().nonnegative()])),
});
export type SourceOverviewDeclaration = z.infer<typeof sourceOverviewDeclaration>;
export type SourceOverviewModule = z.infer<typeof sourceOverviewModule>;
export type SourceOverviewSeam = z.infer<typeof sourceOverviewSeam>;
export type SourceOverview = z.infer<typeof sourceOverview>;
export const testIdentity = z.strictObject({ path, name: z.string().min(1) });
export type TestIdentity = z.infer<typeof testIdentity>;
export const reportedIssue = z.strictObject({
  id, message: z.string().min(1), paths: z.array(scope).min(1), obligations: z.array(id).default([]),
  severity: z.enum(['critical', 'major', 'minor', 'info']).optional(), category: z.string().min(1).optional(),
  test: testIdentity.optional(), sourceRef: z.string().min(1).optional(),
  deferredToStage: z.literal([4, 5]).optional(),
  repairGroup: id.optional(),
});
export const issue = reportedIssue.extend({ rawId: id.optional(), filePath: path.optional(), line: line.optional() });
export type Issue = z.infer<typeof issue>;
export const task = z.strictObject({
  id, description: z.string().min(1), sources: z.array(path).min(1), paths: z.array(path).min(1),
  dependsOn: z.array(id).default([]), obligations: z.array(id).default([]),
  ranges: z.array(sourceRange).min(1).optional(), estimatedLines: line.optional(),
});
export const symbolOwnershipEntry = z.strictObject({
  symbols: z.array(z.string().min(1)).default([]),
  includeRemainder: z.boolean().optional(),
  ranges: z.array(sourceRange).min(1).optional(),
}).refine(
  entry => entry.symbols.length > 0 || entry.includeRemainder === true || (entry.ranges?.length ?? 0) > 0,
  'Symbol ownership entry must claim at least one symbol, remainder, or range',
);
export type SymbolOwnershipEntry = z.infer<typeof symbolOwnershipEntry>;
export const unit = z.strictObject({
  id, root: scope, contract: z.string().min(1), dependsOn: z.array(id).default([]),
  tasks: z.array(task).min(1),
  wiring: z.record(path, z.string()).default({}),
  evolves: z.array(id).optional(),
  symbolOwnership: z.record(path, symbolOwnershipEntry).optional(),
  packageName: z.string().min(1).optional(),
  publicBoundary: z.boolean().optional(), externalContract: z.string().min(1).optional(),
});
export const retiredSource = z.strictObject({
  path,
  symbolId: z.string().trim().min(1).optional(),
  reason: z.string().trim().min(1),
});
export type RetiredSource = z.infer<typeof retiredSource>;
export const proposal = z.strictObject({
  architecture: z.string().min(1), units: z.array(unit).min(1),
  obligations: z.array(z.strictObject({ id, description: z.string().min(1) })).min(1),
  finalization: z.strictObject({ tests: z.array(path).min(1), documentation: z.array(path).min(1) }),
  fileMappings: z.record(path, path).optional(),
  retiredSources: z.array(retiredSource).optional(),
  seamBreaks: z.array(z.strictObject({
    from: id, to: id, obligation: id, seams: z.array(z.string().min(1)).min(1),
  })).optional(),
});
export type Plan = z.infer<typeof proposal>;
export type Unit = z.infer<typeof unit>;
export type Task = z.infer<typeof task>;
export const citation = z.strictObject({ id, path, line: line.optional(), reason: z.string().trim().min(1) });
export const apiChangeRequest = z.strictObject({ unit: id, reason: z.string().trim().min(1) });
export const replanRequest = z.strictObject({ reason: z.string().trim().min(1) });
export const planPatch = z.strictObject({
  units: z.array(unit).min(1),
  removeUnits: z.array(id).optional(),
  removeRetiredSources: z.array(z.strictObject({
    path,
    symbolId: z.string().trim().min(1).optional(),
  })).optional(),
  obligations: z.array(z.strictObject({ id, description: z.string().min(1) })).optional(),
  fileMappings: z.record(path, path).optional(),
  retiredSources: z.array(retiredSource).optional(),
  seamBreaks: z.array(z.strictObject({
    from: id, to: id, obligation: id, seams: z.array(z.string().min(1)).min(1),
  })).optional(),
});
export type PlanPatch = z.infer<typeof planPatch>;
export const scopeRequest = z.strictObject({ id, paths: z.array(scope).min(1), reason: z.string().trim().min(1) });
export const result = z.strictObject({
  status: z.enum(['pass', 'failed']), summary: z.string(),
  findings: z.array(reportedIssue).default([]), witnessed: z.array(id).default([]),
  plan: proposal.optional(), planPatch: planPatch.optional(),
  confirmed: z.array(id).optional(),
  citations: z.array(citation).optional(), checkedFiles: z.array(path).optional(),
  apiChangeRequest: apiChangeRequest.optional(), replanRequest: replanRequest.optional(),
  scopeRequests: z.array(scopeRequest).optional(),
  outputFiles: z.array(path).optional(),
});
export type Result = z.infer<typeof result>;

export const role = z.enum(['planner', 'implementer', 'resolver', 'auditor', 'finalizer']);
export type Role = z.infer<typeof role>;
export const agentCapability = z.enum(['read', 'search', 'source-kb', 'target-kb', 'write', 'edit', 'shell', 'execute', 'delegate']);
export type AgentCapability = z.infer<typeof agentCapability>;
export type WorkspacePermission =
  | { kind: 'read-only'; scope: 'source' | 'target' }
  | { kind: 'owned-paths'; scope: 'target' }
  | { kind: 'workspace'; scope: 'target' };
export type ContextScope = { kind: 'run' } | { kind: 'unit'; unitId: string } | { kind: 'workspace' };
export interface RoleInputs {
  source: 'overview' | 'assigned' | 'repair' | 'test-owners' | 'verified-examples';
  evidence?: 'workspace' | 'repair' | 'causal' | 'parity' | 'gates';
}

export interface AssignmentFields {
  readonly stage?: number;
  readonly contextScope?: ContextScope;
  readonly ownedPaths?: readonly string[];
  readonly capabilities?: readonly AgentCapability[];
  readonly ranges?: readonly SourceRange[];
  readonly evidence?: string;
  readonly workId: string;
  readonly attempt: number;
  readonly source: string;
  readonly plan: string | null;
  readonly target: string;
  readonly scope: readonly string[];
  readonly obligations: readonly string[];
  readonly contract: string;
  readonly architecture: string;
  readonly instructions: string;
  readonly context: string;
  readonly findings: readonly Issue[];
  readonly retryGuidance?: readonly string[];
  readonly previous?: { error?: string; summary?: string; findings?: Issue[]; proposal?: Plan;
    patch?: { base: string; tree: string; diff: string } };
}

export interface AgentAssignment<J extends string> extends AssignmentFields {
  readonly role: Role;
  readonly job?: J;
}
