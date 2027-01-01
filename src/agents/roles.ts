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
  type AgentWorkflow,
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

const ORACLE_ROLE_DUTIES: Record<Role, string> = {
  planner: [
    'Design a modular differential verification oracle plan with an acyclic suite DAG.',
    'Choose strictly disjoint suite roots inside the oracle repository and include a root smoke suite with no dependencies.',
    'Map suites to Lore communities and source modules (overlapping source modules across suites are allowed for cross-cutting E2E coverage).',
    'Ensure every configured source entryPoint is covered by at least one suite or justified in skippedSources.',
    'Define a clear targetContract (boundary, entrypoint, invariants, outOfScope) and oracle.json layout in architecture.',
  ].join('\n'),
  worker: [
    'Author, scaffold, repair, or resolve conflicts cleanly in the differential oracle checkout.',
    'Maintain valid oracle.json metadata and a deterministic differential runner supporting RAA_ORACLE_MODE=certify (source-vs-source) and RAA_ORACLE_MODE=verify (source-vs-target) plus RAA_ORACLE_FILTER.',
    'Ensure tests assert real behavioral parity so an empty target fails cleanly without timing out.',
    'Never run git commit or modify .git directly; never attempt to write to the source or migration target repositories.',
  ].join('\n'),
  reviewer: [
    'Independently audit the differential oracle for assertion strength, negative-control validity, over-normalization, mock fidelity, targetContract completeness, and Lore community coverage.',
    'Do not modify files or run mutating commands.',
    'Report only concrete, actionable gaps in findings with affected paths and severity.',
  ].join('\n'),
};

export function roleDuties(role: Role, workflow: AgentWorkflow = 'migration'): string {
  return workflow === 'oracle' ? ORACLE_ROLE_DUTIES[role] : ROLES[role].duties;
}

export function outputSchemaFor(job: AgentJob) {
  if (job === 'plan') return planOutput;
  if (job === 'plan-unit') return planUnitOutput;
  if (job === 'replan') return replanOutput;
  if (job === 'review') return reviewOutput;
  return workOutput;
}

export function jobInstruction(job: AgentJob, workflow: AgentWorkflow = 'migration'): string {
  if (workflow === 'oracle') {
    switch (job) {
      case 'plan':
        return 'Return the differential oracle suite plan in "plan", including targetContract and oracle.json architecture, disjoint suite roots, and a root smoke suite.';
      case 'plan-unit':
        return 'Decompose the assigned oracle suite into an acyclic list of differential scenario tasks in "tasks" grounded in the suite source graph. Prefix task IDs with "taskIdPrefixHint" from details when present.';
      case 'replan':
        return 'Return a minimal "planPatch" updating only the affected unfinished oracle suites without altering completed suites.';
      case 'scaffold':
        return 'Create oracle.json, the differential runner harness supporting RAA_ORACLE_MODE=certify|verify and RAA_ORACLE_FILTER, and the smoke suite. Ensure self-parity passes and empty-target negative control fails cleanly.';
      case 'task':
        return 'Implement the assigned differential oracle scenarios in the oracle target paths, keeping oracle.json accurate and preserving predecessor work.';
      case 'repair':
        return 'Diagnose and fix the reported oracle certification failures or review findings at their root cause.';
      case 'conflict':
        return 'Resolve every 3-way merge conflict marker in the listed oracle files, preserving valid changes from both sides.';
      case 'review':
        return 'Audit the differential oracle for assertion strength, negative-control rigor, over-normalization, mock fidelity, targetContract completeness, and Lore community coverage; report actionable gaps.';
    }
  }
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
