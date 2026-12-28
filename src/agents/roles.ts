import { z } from 'zod';
import type { ModelRoute, Spec } from '../config.ts';
import {
  agentResultSchema,
  issue,
  oraclePlanSchema,
  planPatchSchema,
  planSchema,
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

const replanOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), planPatch: planPatchSchema }),
  baseResult.extend({ status: z.literal('failed') }),
]);

const oraclePlanOutput = z.discriminatedUnion('status', [
  baseResult.extend({ status: z.literal('pass'), oraclePlan: oraclePlanSchema }),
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
      'Keep every task path inside its unit root and ensure concurrent tasks do not overlap on target paths.',
      'Account for every source file in at least one task or in skippedSources with a reason; never skip entry points.',
      'Keep task sizes focused and cohesive so independent units and subdirectories can execute in parallel without conflicts.',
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
  if (job === 'replan') return replanOutput;
  if (job === 'oracle-plan') return oraclePlanOutput;
  if (job === 'review' || job === 'oracle-review') return reviewOutput;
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
    case 'oracle-plan':
      return [
        'Return the complete black-box parity oracle plan in "oraclePlan".',
        'Choose the archetype (cli, service, library, custom), runtime (zero-dependency Node ESM by default or domain-appropriate tooling), network mode ("loopback" for services), and library boundaryMode (Mode A "driver", Mode B "harness" preferred for zero-dep/generic/callback libs, or Mode C "c-abi").',
        'Define a clear targetContract (entrypoint, invariants, outOfScope), a minimal smokeScenario, incremental scenarioGroups, test-vector mining from discovered source tests/fixtures/IDLs, deterministic PRNG-seeded fuzzing where appropriate, and minimal normalizationRules.',
      ].join(' ');
    case 'oracle-work':
      return [
        'Author, extend, repair, or refine the migration oracle inside the staging directory.',
        'Maintain a valid oracle.manifest.json, ORACLE.md, and universal CLI contract supporting verify (--target, --case, --group, --no-fail-fast, --timeout, --json), certify (--source, --case, --group, --capture, --no-fail-fast, --timeout, --json), and list (--json).',
        'Use standardized exit codes: 0 pass, 1 behavioral mismatch, 2 setup/missing-target error, never >=3 on valid inputs.',
        'Write captured golden fixtures to $RAA_ORACLE_CAPTURE_DIR when --capture is set. Preserve untouched user edits during refine.',
      ].join(' ');
    case 'oracle-review':
      return [
        'Audit the staging oracle against the source overview, Stage 4 stub-probe results, Lore traceability/runtime coverage, determinism diagnostics, normalizers in lib/ (flagging over-normalization or brittle prose assertions), mock fidelity (fault injection vs happy-path only), and targetContract completeness.',
        'Report concrete, actionable gaps in findings with severity (critical/major block promotion; minor/info are advisory).',
      ].join(' ');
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
