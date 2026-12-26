import { z } from 'zod';
import type { ModelRoute, Spec } from '../config.ts';
import {
  agentResultSchema,
  issue,
  planPatchSchema,
  planSchema,
  type AgentAssignment,
  type AgentJob,
  type Role,
} from '../contracts.ts';

export interface RoleGrants {
  readonly read: true;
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
    grants: { read: true, write: false, shell: false },
    duties: [
      'Design a clear, modular migration plan with acyclic unit and task DAGs.',
      'Choose natural target architecture boundaries with strictly disjoint unit roots.',
      'Keep every task path inside its unit root and ensure concurrent tasks do not overlap on target paths.',
      'Account for every source file in at least one task or in skippedSources with a reason; never skip entry points.',
      'Keep task sizes focused and cohesive so independent units and subdirectories can execute in parallel without conflicts.',
    ].join('\n'),
  },
  worker: {
    role: 'worker',
    grants: { read: true, write: true, shell: true },
    duties: [
      'Implement, scaffold, repair, or resolve conflicts cleanly in the target working directory.',
      'Honor the unit contract, architecture, and all active guidance.',
      'Prefer editing files within the assigned scope; keep changes minimal, idiomatic, and well-tested.',
      'Never run git commit or modify .git directly; AAMF manages commits and refs.',
      'If the current unit plan is fundamentally infeasible, return status "failed" with replanReason.',
    ].join('\n'),
  },
  reviewer: {
    role: 'reviewer',
    grants: { read: true, write: false, shell: false },
    duties: [
      'Independently inspect source and target code for semantic parity, edge cases, error handling, and missing behavior.',
      'Do not modify files or run mutating commands.',
      'Report only concrete, actionable gaps in findings with affected paths and severity.',
    ].join('\n'),
  },
};

export function outputSchemaFor(job: AgentJob) {
  if (job === 'plan') return planOutput;
  if (job === 'replan') return replanOutput;
  if (job === 'review') return reviewOutput;
  return workOutput;
}

export function jobInstruction(job: AgentJob): string {
  switch (job) {
    case 'plan':
      return 'Return the complete initial migration plan in "plan".';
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
    case 'finalize':
      return 'Ensure full-workspace integration checks, tests, and any configured oracle pass cleanly.';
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
