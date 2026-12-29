import { z } from 'zod';
import type { ModelRoute, Spec } from '../config.ts';
import {
  agentResultSchema,
  architecturePlanSchema,
  issue,
  planPatchSchema,
  unitSplitSchema,
  unitTaskPlanSchema,
  type AgentAssignment,
  type AgentJob,
  type Role,
} from '../contracts.ts';

export interface RoleGrants {
  readonly write: boolean;
  readonly shell: boolean;
}

export interface RoleDefinition {
  readonly role: Role;
  readonly grants: RoleGrants;
  readonly duties: string;
}

const baseResult = agentResultSchema.pick({ status: true, summary: true }).extend({
  findings: z.array(issue).default([]),
});

const architecturePlanOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), architecturePlan: architecturePlanSchema }),
  baseResult.extend({ status: z.literal('failed') }),
]);

const unitSplitOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), unitSplit: unitSplitSchema }),
  baseResult.extend({ status: z.literal('failed') }),
]);

const unitTaskPlanOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), unitTaskPlan: unitTaskPlanSchema }),
  baseResult.extend({ status: z.literal('failed') }),
]);

const replanOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), planPatch: planPatchSchema }),
  baseResult.extend({ status: z.literal('failed') }),
]);

const workOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass') }),
  baseResult.extend({
    status: z.literal('failed'),
    replanReason: z.string().trim().min(1).optional(),
  }),
]);

const reviewOutput = baseResult;

export const ROLES: Record<Role, RoleDefinition> = {
  planner: {
    role: 'planner',
    grants: { write: false, shell: false },
    duties: [
      'Design a clear, modular migration architecture with strictly acyclic unit and task DAGs.',
      'Partition source files using POSIX sourceScopes globs (include/exclude) and choose natural target unit boundaries with strictly disjoint roots.',
      'When splitting declarations from a shared source file across units, supply explicit sourceSymbols on every owning unit (matching symbol id, qualifiedName, unambiguous bare name, or container name) so every leaf declaration (including nested class/struct/module methods and members) is mapped or recorded in skippedSymbols ({ path, symbol, reason }).',
      'Keep unit.dependsOn strictly acyclic; whenever cross-unit Lore edges deviate from unit.dependsOn (for example when breaking a source cycle), record an explicit dependencyBreaks entry explaining the architectural break.',
      'Account for every source file via unit sourceScopes or skippedScopes, and never skip entry points. During macro plan-architecture you may drop out-of-scope or stdlib-replaced code in skippedScopes/skippedSymbols with an explicit reason; during split-unit and JIT plan-unit you may not skip files or symbols referenced by other non-skipped units.',
      'For right-sized units (within maxUnitFiles and maxUnitLines) whenever details.canInlineTasks is true and fileDeclarations are provided inline, emit concrete inline tasks directly on those units so planning completes in a single call with zero extra plan-unit calls; omit tasks (deferring to split-unit or JIT plan-unit) only for oversized units or when fileDeclarations are not provided inline.',
      'Keep every task path inside its unit root and ensure concurrent tasks do not overlap on target paths.',
    ].join('\n'),
  },
  worker: {
    role: 'worker',
    grants: { write: true, shell: true },
    duties: [
      'Implement, scaffold, repair, or resolve conflicts cleanly in the target working directory.',
      'Honor the unit contract, architecture, explicit dependencyBreaks boundaries, and all active guidance.',
      'Prefer editing files within the assigned scope; keep changes minimal, idiomatic, and well-tested.',
      'Never run git commit or modify .git directly; RAA manages commits and refs.',
      'If the current unit plan is fundamentally infeasible, return status "failed" with replanReason.',
    ].join('\n'),
  },
  reviewer: {
    role: 'reviewer',
    grants: { write: false, shell: false },
    duties: [
      'Independently inspect source and target code for semantic parity, edge cases, error handling, and missing behavior.',
      'When details.mode is "workspace-integration", perform a cross-unit integration and boundary seam review focused on dependencyBreaks, transitive-dep re-exports/manifests, public unit contracts, entry-point wiring, and verification/oracle coverage rather than a line-by-line whole-repo audit.',
      'Do not modify files or run mutating commands.',
      'Report only concrete, actionable gaps in findings with affected paths and severity.',
    ].join('\n'),
  },
};

export function outputSchemaFor(job: AgentJob) {
  if (job === 'plan-architecture') return architecturePlanOutput;
  if (job === 'split-unit') return unitSplitOutput;
  if (job === 'plan-unit') return unitTaskPlanOutput;
  if (job === 'replan') return replanOutput;
  if (job === 'review') return reviewOutput;
  return workOutput;
}

export function jobInstruction(job: AgentJob): string {
  switch (job) {
    case 'plan-architecture':
      return 'Return the architectural partition in "architecturePlan" with acyclic unit dependencies, POSIX sourceScopes, optional sourceSymbols for shared files, skippedScopes/skippedSymbols, and explicit dependencyBreaks. When details.canInlineTasks is true, emit concrete inline tasks directly on every right-sized unit (within maxUnitFiles and maxUnitLines) so small codebases finish planning in one call; omit tasks for oversized units or when details.canInlineTasks is false.';
    case 'split-unit':
      return 'Split the oversized parent unit into smaller disjoint child units strictly inside the parent root and return "unitSplit" preserving complete parent source/symbol coverage and acyclic dependencies. When details.canInlineTasks is true, emit inline tasks directly on right-sized child units; omit tasks for any child unit that still exceeds unit budgets.';
    case 'plan-unit':
      return 'Plan concrete, declaration-complete implementation tasks for this unit on the current merged target head and return "unitTaskPlan".';
    case 'replan':
      return 'Return a minimal "planPatch" updating only the affected unfinished units without altering completed units. Patched units may specify POSIX sourceScopes (and optional sourceSymbols) just like plan-architecture and split-unit; oversized patched units without tasks are automatically split.';
    case 'scaffold':
      return 'Create the workspace skeleton and manifests for the assigned target scope. For details.mode "full", verify the workspace build before returning pass; for "workspace-root" or "batch", create only the assigned root or batch unit skeletons so the full workspace compiles once all batches merge.';
    case 'task':
      return 'Implement the assigned task and matching unit tests in the target paths, preserving existing predecessor work.';
    case 'repair':
      return 'Diagnose and fix the reported check failures or review findings at their root cause.';
    case 'conflict':
      return 'Resolve every 3-way merge conflict marker in the listed files, preserving valid changes from both sides.';
    case 'review':
      return 'Review the target implementation against the source code, contract, and active guidance; report actionable gaps. For details.mode "workspace-integration", focus on cross-unit boundary seams (including transitive-dep wiring), explicit dependencyBreaks, public unit contracts, entry points, and verification/oracle coverage gaps across units.';
  }
}

export function resolveModelRoute(agents: Spec['agents'], assignment: Pick<AgentAssignment, 'role' | 'attempt'>): ModelRoute {
  const base = agents.models.default;
  const byRole = agents.models[assignment.role];
  const escalate = agents.models.escalate && assignment.attempt >= agents.models.escalate.onAttempt
    ? agents.models.escalate
    : undefined;
  return {
    model: escalate?.model ?? byRole?.model ?? base?.model,
    effort: escalate?.effort ?? byRole?.effort ?? base?.effort,
    context: escalate?.context !== undefined
      ? escalate.context
      : byRole?.context !== undefined
        ? byRole.context
        : base?.context,
  };
}
