import { z } from 'zod';
import type { ModelRoute, Spec } from '../config.ts';
import {
  agentResultSchema,
  issue,
  planPatchSchema,
  planSchema,
  skippedSourceSchema,
  taskSchema,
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

const planUnitOutput = z.discriminatedUnion('status', [
  baseResult.extend({
    status: z.literal('pass'),
    tasks: z.array(taskSchema).min(1),
    skippedSources: z.array(skippedSourceSchema).default([]),
  }),
  baseResult.extend({
    status: z.literal('failed'),
    replanReason: z.string().trim().min(1).optional(),
  }),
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
      'Design a clear, modular migration plan with acyclic unit and task DAGs.',
      'Choose natural target architecture boundaries with strictly disjoint unit roots.',
      'Declare unit source ownership via Lore community IDs (clusters), paths/globs (sources/excludeSources), explicit split-file ranges, or inline tasks.',
      'Keep every task path inside its unit root and ensure concurrent tasks do not overlap on target paths.',
      'Account for every source file (and every symbol/range of split files) or list legitimately unreferenced files in skippedSources; never skip entry points or referenced files.',
      'Keep unit and task sizes focused and cohesive so independent units and subdirectories can execute in parallel without conflicts.',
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
  if (job === 'plan-unit') return planUnitOutput;
  if (job === 'replan') return replanOutput;
  if (job === 'review') return reviewOutput;
  return workOutput;
}

export function jobInstruction(job: AgentJob): string {
  switch (job) {
    case 'plan':
      return 'Return the complete initial migration plan in "plan".';
    case 'plan-unit':
      return 'Decompose the assigned unit into an acyclic list of tasks in "tasks" covering all owned source files/ranges (and optional unreferenced skips in "skippedSources"). Prefix task IDs with "taskIdPrefixHint" from details when present so IDs remain unique across units even when "reservedTaskIds" is omitted.';
    case 'replan':
      return 'Return a minimal "planPatch" updating only the affected unfinished units without altering completed units.';
    case 'scaffold':
      return 'Create a compiling workspace skeleton and manifests for all planned unit roots. Verify build before returning pass.';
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
