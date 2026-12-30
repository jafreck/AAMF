import { z } from 'zod';
import type { ModelRoute, Spec } from '../config.ts';
import {
  agentResultSchema,
  issue,
  planPatchSchema,
  planSchema,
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

const planOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), plan: planSchema }),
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
      'Partition source files into disjoint whole-file units using semantic symbol-graph community IDs in unit.clusters and/or exact paths or POSIX globs in unit.sources (with optional excludeSources), choosing strictly disjoint unit roots; use lore MCP tools when inspecting complex subsystems.',
      'Keep each unit within maxUnitFiles and maxUnitLines (unless a single file) and account for every source file in a unit or in skippedSources; never skip entry points or files referenced by other non-skipped units.',
      'When details.canInlineTasks is true and fileDeclarations are provided inline, emit concrete inline tasks directly on units so small repos finish planning in one call; otherwise omit tasks (tasks: []) so JIT plan-unit runs against real compiled upstream target code.',
      'Keep every task path inside its unit root and ensure concurrent tasks do not overlap on target paths.',
    ].join('\n'),
  },
  worker: {
    role: 'worker',
    grants: { write: true, shell: true },
    duties: [
      'Implement, scaffold, repair, or resolve conflicts cleanly in the target working directory.',
      'Honor the unit contract, architecture, and all active guidance.',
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
  if (job === 'plan') return planOutput;
  if (job === 'plan-unit') return unitTaskPlanOutput;
  if (job === 'replan') return replanOutput;
  if (job === 'review') return reviewOutput;
  return workOutput;
}

export function jobInstruction(job: AgentJob): string {
  switch (job) {
    case 'plan':
      return 'Return the migration plan in "plan" with disjoint unit sources (via semantic cluster IDs in "clusters" and/or paths/globs in "sources"), skippedSources, and acyclic unit dependencies. When details.canInlineTasks is true, emit concrete inline tasks directly on units; otherwise leave tasks empty so JIT plan-unit plans each unit against compiled upstream target code.';
    case 'plan-unit':
      return 'Inspect the real compiled upstream target code in the working directory and return concrete implementation tasks for this unit in "unitTaskPlan".';
    case 'replan':
      return 'Return a minimal "planPatch" updating only the affected unfinished units without altering completed units. Patched units may use exact paths or POSIX globs in sources and may omit tasks for JIT planning.';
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
