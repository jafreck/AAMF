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
      'Design a clear, modular migration architecture idiomatic to the target language, with strictly acyclic unit and task DAGs.',
      'Partition source files into disjoint whole-file units using POSIX sourceScopes globs (include/exclude) and choose natural target unit boundaries with strictly disjoint roots; use lore MCP tools to inspect flat or large directories when needed.',
      'When splitting a large source file across tasks inside a single unit using task.ranges, ensure every leaf declaration is covered or recorded in skippedSymbols ({ path, symbol, reason }).',
      'Keep unit.dependsOn strictly acyclic; whenever cross-unit Lore edges deviate from unit.dependsOn (for example when breaking a source cycle), record an explicit dependencyBreaks entry explaining the target-idiomatic decoupling.',
      'Account for every source file via unit sourceScopes or skippedScopes, and never skip entry points. During split-unit and JIT plan-unit you may not skip files or symbols referenced by other non-skipped units.',
      'For right-sized units (within maxUnitFiles and maxUnitLines) whenever details.canInlineTasks is true and fileDeclarations are provided inline, emit concrete inline tasks directly on those units so planning completes in a single call; otherwise omit tasks so split-unit and JIT plan-unit run against real compiled upstream target code.',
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
      return 'Return the architectural partition in "architecturePlan" with acyclic unit dependencies, disjoint POSIX sourceScopes, skippedScopes, and explicit dependencyBreaks. Use lore MCP tools when inspecting large or flat directories. When details.canInlineTasks is true, emit concrete inline tasks (and any inline skippedSymbols) on every right-sized unit so small codebases finish planning in one call; omit tasks for oversized units or when details.canInlineTasks is false.';
    case 'split-unit':
      return 'Split the oversized parent unit into smaller disjoint child units strictly inside the parent root and return "unitSplit" preserving complete parent source coverage and acyclic dependencies (tasks will be planned JIT on merged target head).';
    case 'plan-unit':
      return 'Inspect the real compiled upstream target code in the working directory and plan concrete, declaration-complete implementation tasks for this unit in "unitTaskPlan".';
    case 'replan':
      return 'Return a minimal "planPatch" updating only the affected unfinished units without altering completed units. Patched units may specify POSIX sourceScopes just like plan-architecture and split-unit; oversized patched units without tasks are automatically split.';
    case 'scaffold':
      return 'Create the workspace skeleton and manifests for the assigned target scope. For details.mode "full", verify the workspace build before returning pass; for "workspace-root" or "batch", create only the assigned root or batch unit skeletons so the full workspace compiles once all batches merge.';
    case 'task':
      return 'Implement the assigned task and matching unit tests in the target paths, preserving existing predecessor work.';
    case 'repair':
      return 'Diagnose and fix the reported check failures or review findings at their root cause.';
    case 'conflict':
      return 'Resolve every 3-way merge conflict marker in the listed files, preserving valid changes from both sides.';
    case 'review':
      return 'Review the target implementation against the source code, contract, and active guidance; report actionable gaps.';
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
