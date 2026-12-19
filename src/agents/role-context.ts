import type { AgentJob, Role, RoleInputs } from '../contracts.ts';

interface RoleContext extends RoleInputs {
  tools: 'read' | 'edit' | 'shell';
  criteria: string;
  jobs?: Partial<Record<AgentJob, { instruction: string; evidence?: RoleInputs['evidence'] }>>;
}

const contexts: Record<Role, RoleContext> = {
  architect: {
    source: 'overview', tools: 'read',
    criteria: 'Cover every source, seam and obligation. Revise the rejected proposal in previous when present.',
  },
  implementer: {
    source: 'assigned', tools: 'shell',
    criteria: 'Deliver a nonempty implementation matching the mapped ranges, upstream APIs, tests and requirements.',
    jobs: {
      serial: { instruction: 'Preserve already accepted predecessor work.' },
      leaf: { instruction: 'Work in isolation; preserve shared manifests, lockfiles and barrel files.' },
    },
  },
  integrator: {
    source: 'assigned', tools: 'edit',
    criteria: 'Preserve task behavior, pass unit checks and never deliver temporary verification wiring.',
    jobs: {
      spine: { instruction: 'Create only shared contracts and spine needed by downstream leaves.' },
      integration: { instruction: 'Reconcile completed leaves and shared wiring without overwriting independent changes.' },
      api: { instruction: 'Make only the authorized API evolution; check affected callers.' },
    },
  },
  resolver: {
    source: 'repair', tools: 'shell',
    criteria: `Make a causal edit for every finding. Preserve protected tests. Diagnostics and patches grant no writes.
Use id for responses; rawId and sourceRef identify the original report. A log identifies shared verification output in the ledger, not a file in the checkout.
Recheck the reported gate against the mapped unit. An empty patch means no scoped delta; a missing patch means no baseline was available.`,
    jobs: {
      workspace: { evidence: 'workspace', instruction: 'Remove the workspace failure without new regressions; rechecks include cold verification.' },
      repair: { evidence: 'repair', instruction: 'Use gate or shard observations. Pass independent gates and causal patch confirmation.' },
    },
  },
  auditor: {
    source: 'assigned', tools: 'read',
    criteria: `checkedFiles must equal scope, including additions, manifests and deletions even if absent from a patch.
Cite existing one-based lines or inclusive ranges only.`,
    jobs: {
      audit: { instruction: 'Pass only with all obligations witnessed and no findings.' },
      confirmation: { evidence: 'causal', instruction: `Pass only with all obligations witnessed and no new findings.
Confirm each assigned finding by exact id and cite at least one of that finding's exact paths.` },
      discovery: { evidence: 'parity', instruction: 'Discover shard-wide gaps including omissions, stubs and dependency seams; cite exact parity paths for proven obligations.' },
      verdict: { evidence: 'parity', instruction: 'Review all assigned files and witness every assigned obligation for certification, citing exact parity paths.' },
    },
  },
  'e2e-tester': {
    source: 'test-owners', tools: 'shell',
    criteria: `Edit only the exact tests in scope. Use workspace commands and the configured entry points and assets.
Oracle scenarios describe independent verification, not files or commands available in the checkout.
Use unique test names per file. Each defect needs a failing assertion.
Assert production crashes: unasserted crashes, hook and load failures cannot be attributed.
For defects return failed, outputFiles and one finding per failing assertion with test:{path,name},
affected obligation ids and task-owned production paths. Match runner results. Tests are pinned during repair.
For incomplete runs return failed without findings.`,
  },
  'doc-writer': {
    source: 'verified-examples', tools: 'edit',
    criteria: `Edit only the exact documentation files in scope. Use workspace commands and public contracts.
Read the listed tests for examples. Workspace checks are suite evidence, not proof of individual examples.
Do not claim waived checks, missing tests or unconfigured usage as verified.`,
  },
};

export function agentContext(role: Role, job?: AgentJob) {
  const { source, tools, criteria, jobs } = contexts[role];
  return { source, tools, criteria, ...job && jobs?.[job] };
}
