import { inScope, type AgentJob, type AgentJobRole, type Assignment, type Brief, type ContextScope, type Gate, type Issue, type ParityChange, type Plan, type Revision,
  type Role, type RoleInputs, type Selection, type SelectionDetails, type Task, type TreeEvidence, type Unit } from '../contracts.ts';
import { compareText, retiredSourceObligationId } from '../knowledge/plan.ts';
import { language } from '../languages/index.ts';
import { canonical, type Spec } from '../spec.ts';
import { finalizationFacts } from './finalization.ts';

const overlap = (a: string, b: string) => inScope([a], b) || inScope([b], a);

export interface TaskContextEvidence {
  readonly sources: readonly string[];
  readonly ranges?: Assignment['ranges'];
  readonly obligations: readonly string[];
  readonly context: string;
  readonly evidence?: string;
}

export interface JobContextInput<J extends AgentJob = AgentJob> {
  readonly role: AgentJobRole<J>;
  readonly brief: Brief;
  readonly target: Revision;
  readonly scope: readonly string[];
  readonly findings?: readonly Issue[];
  readonly retry?: { readonly base: Revision; readonly edited?: Revision };
}

export interface PreparedPrompt extends TaskContextEvidence {
  readonly scope: ContextScope;
  readonly architecture: string;
  readonly instructions: string;
  readonly patch?: { base: string; tree: string; diff: string };
}

export interface PlanContextArtifacts {
  readonly spec: Spec;
}

export interface AgentContextCapability {
  bindPlan(plan: Plan | undefined, artifacts: PlanContextArtifacts): void;
  build<J extends AgentJob>(job: J, scope: ContextScope, input: JobContextInput<NoInfer<J>>): Promise<PreparedPrompt>;
}

export function resolveContextScope(brief: Brief, role: Role, job: AgentJob | undefined, stage?: number,
  scope: readonly string[] = []): ContextScope {
  if (brief.contextScope) {
    if (brief.contextScope.kind === 'unit' && brief.unit && brief.contextScope.unitId !== brief.unit.id) {
      throw new Error(`Conflicting context unit: ${brief.contextScope.unitId} and ${brief.unit.id}`);
    }
    return brief.contextScope;
  }
  if (brief.unit) return { kind: 'unit', unitId: brief.unit.id };
  if (job === 'proposal' || role === 'planner') return { kind: 'run' };
  if (job === 'scaffold' || job === 'workspace' || job === 'test' || job === 'docs') return { kind: 'workspace' };
  if (brief.selection?.tasks?.length && brief.design) {
    const ids = new Set(brief.selection.tasks.map(task => task.id));
    const owners = brief.design.units.filter(unit => unit.tasks.some(task => ids.has(task.id)));
    if (owners.length === 1) return { kind: 'unit', unitId: owners[0].id };
    if (owners.length > 1) return { kind: 'workspace' };
    throw new Error(`Missing context unit for ${[...ids].join(', ')}`);
  }
  if (stage !== undefined && stage >= 4) return { kind: 'workspace' };
  if (brief.design) {
    const paths = brief.selection?.paths ?? scope;
    const owners = brief.design.units.filter(unit => paths.some(path => overlap(unit.root, path)));
    if (owners.length === 1) return { kind: 'unit', unitId: owners[0].id };
  }
  if (job === 'task' || job === 'integrate') {
    throw new Error(`Missing context unit for ${job}`);
  }
  return { kind: 'run' };
}

export function contextBudget(assignment: Pick<Assignment, 'job' | 'stage' | 'role'>): number {
  if (assignment.stage !== undefined) return assignment.stage === 3 ? 192 * 1024 : 96 * 1024;
  const jobs: readonly AgentJob[] = ['task', 'scaffold', 'integrate'];
  return assignment.role === 'implementer' || assignment.job && jobs.includes(assignment.job)
    ? 192 * 1024 : 96 * 1024;
}

function unitContract({ id, root, contract, externalContract, publicBoundary }: Unit) {
  return { id, root, contract, externalContract, publicBoundary };
}

function selectTasks(plan: Plan, selection: Selection) {
  const { paths, affected = [] } = selection;
  if (selection.tasks) return selection.tasks;
  return plan.units.flatMap(unit => unit.tasks).filter(task => !paths ||
    task.paths.some(root => paths.some(file => overlap(root, file))) ||
    task.obligations.some(id => affected.includes(id)));
}

function mappedBrief(plan: Plan, selection: Selection = {}) {
  const tasks = selectTasks(plan, selection);
  const selected = new Set(tasks.map(task => task.id));
  const owners = plan.units.filter(unit => unit.tasks.some(task => selected.has(task.id)) ||
    selection.paths?.some(path => overlap(unit.root, path)));
  const sources = [...new Set(tasks.flatMap(task => task.sources))].sort();
  const ranges = tasks.flatMap(task => task.ranges ?? []).sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start || a.end - b.end);
  const obligations = new Set(selection.obligations ?? tasks.flatMap(task => task.obligations));
  if (!selection.obligations && !selection.tasks && !selection.paths) {
    for (const obligation of plan.obligations) obligations.add(obligation.id);
  }
  const mappings = Object.fromEntries(sources.map(file => [file, plan.fileMappings?.[file]]));
  const sourceSet = new Set(sources);
  const sortRetired = (items: NonNullable<Plan['retiredSources']>) =>
    [...items].sort((a, b) => compareText(a.path, b.path) || compareText(a.symbolId ?? '', b.symbolId ?? ''));
  const retiredSources = !plan.retiredSources?.length ? []
    : selection.details?.replan
      ? sortRetired(plan.retiredSources)
      : sortRetired(plan.retiredSources.filter(item => {
        const id = retiredSourceObligationId(item.path, item.symbolId);
        if (item.symbolId !== undefined) {
          return obligations.has(id)
            || ((!selection.details?.shard || selection.details.shard.startsWith('unit:')) && sourceSet.has(item.path));
        }
        return selection.details?.shard === 'workspace' && obligations.has(id);
      }));
  return {
    sources, ranges: ranges.length ? ranges : undefined, obligations: [...obligations].sort(),
    instructions: canonical({
      ...selection.details, mappings, contracts: owners.map(unitContract),
      requirements: plan.obligations.filter(item => obligations.has(item.id)),
      ...(retiredSources.length ? { retiredSources } : {}),
    }),
  };
}

function proposalBrief({ proposal }: Brief) {
  const instructions = proposal ? [
      'Assign every source file to exactly one unit, or explicitly list language- or runtime-specific files ({path, reason}) or top-level SCIP symbols ({path, symbolId, reason}) in retiredSources (never retire whole entry point files, emit dead compatibility shims, combine symbolId retirements with symbolOwnership.ranges or a whole-file retirement of the same path, or retire all symbols in a file instead of retiring the whole file); retired entries receive review obligations audited during parity certification. Choose unit boundaries around the target architecture, not source structure.',
      'A unit may own multiple source files. seams lists each indexed cross-file call or type seam as {id, from, to, kind, name, lines}; from and to are source files.',
      'For seamBreaks use consuming unit id (from), provider id (to), an obligation assigned to the consumer that describes the target-native replacement, and the replaced seam ids in seams.',
      'Every seam not named by a seamBreak becomes a consumer-to-provider unit dependency; the validator adds missing dependsOn edges, so declare only dependencies not implied by seams. Seam breaks may coexist with a dependency for other seams between the same units.',
      'Configured requirements are runtime-managed: the validator adds their canonical obligations to every unit; do not declare or paraphrase them.',
      'unresolved lists [file,count]. Use fileMappings for whole-file mappings or unit.symbolOwnership (disjoint SCIP symbol ids + single includeRemainder owner) when splitting one source across units.',
      'Target write paths must be strictly disjoint across units. Leave decomposition and estimates to the runtime.',
      `Reserve test files matching the target patterns: ${proposal.testPatterns.join(', ')}.`,
      'Reserve Markdown docs under docs/ or use README.md, ARCHITECTURE.md, API.md, MIGRATION.md or migration-notes.md.',
    ].join('\n') : '';
  return { instructions, sources: [], obligations: [], ranges: undefined };
}

function repairBrief(plan: Plan, target: { scope: readonly string[]; findings: readonly Issue[] }) {
  const affected = target.findings.flatMap(finding => finding.obligations);
  const sources = new Set<string>();
  for (const [source, mapped] of Object.entries(plan.fileMappings ?? {})) {
    if (target.scope.some(path => overlap(mapped, path))) sources.add(source);
  }
  if (!sources.size) return mappedBrief(plan, { paths: target.scope, affected });
  const tasks = selectTasks(plan, { paths: target.scope, affected }).flatMap(task => {
    const selected = task.sources.filter(source => sources.has(source));
    return selected.length ? [{
      ...task, sources: selected,
      ...(task.ranges ? { ranges: task.ranges.filter(range => sources.has(range.path)) } : {}),
    }] : [];
  });
  if (!tasks.length) return mappedBrief(plan, { paths: target.scope, affected });
  return mappedBrief(plan, { tasks, affected });
}

function finalizationBrief(source: Extract<RoleInputs['source'], 'test-owners' | 'verified-examples'>,
  plan: Plan, brief: Brief, spec: Spec) {
  const tasks = finalizationTasks(plan, spec);
  return mappedBrief(plan, { tasks, details: finalizationFacts(source, spec, plan, tasks, brief.finalization) });
}

function scaffoldBrief(plan: Plan, brief: Brief, spec: Spec) {
  const pack = language(spec, spec.target.language);
  const { scaffold, ...details } = brief.selection?.details ?? {};
  const merged = { ...pack.commands, ...spec.target.commands };
  const commands = merged.lint?.includes('{unit}') ? { ...merged, lint: undefined } : merged;
  return {
    sources: [],
    ranges: undefined,
    obligations: [],
    instructions: canonical({
      ...details,
      scaffold: {
        ...scaffold,
        gitignore: pack.gitignore,
        lockfiles: pack.lockfiles,
        workspaceDependencies: Boolean(pack.manifest?.supportsWorkspaceDependencies),
        offlineVerify: spec.verification.offlineVerify,
      },
      commands,
      units: plan.units.map(({ id, root, contract, dependsOn, packageName, tasks }) => ({
        id, root, contract, dependsOn: dependsOn.toSorted(), packageName,
        paths: tasks.flatMap(task => task.paths),
      })),
      finalization: plan.finalization,
    }),
  };
}

export function jobContext(job: AgentJob, source: RoleInputs['source'], brief: Brief,
  target: { scope: readonly string[]; findings: readonly Issue[] }, spec: Spec) {
  if (job === 'proposal') return proposalBrief(brief);
  const plan = brief.design;
  if (!plan) throw new Error('Missing context plan');
  switch (job) {
    case 'scaffold':
      return scaffoldBrief(plan, brief, spec);
    case 'replan':
    case 'task':
    case 'integrate':
    case 'audit':
    case 'confirmation':
    case 'discovery':
    case 'verdict':
      return mappedBrief(plan, brief.selection);
    case 'workspace':
    case 'repair':
      return repairBrief(plan, target);
    case 'test':
    case 'docs':
      if (source !== 'test-owners' && source !== 'verified-examples') throw new Error(`Invalid finalization source: ${source}`);
      return finalizationBrief(source, plan, brief, spec);
  }
}

export function finalizationTasks(plan: Plan, spec: Spec) {
  return plan.units.flatMap(unit => unit.tasks.filter(task =>
    unit.publicBoundary || unit.externalContract || task.obligations.length || task.sources.some(s => spec.source.entryPoints.includes(s))));
}

export function taskSelection(task: Task): Selection {
  return { tasks: [task], details: { task: { id: task.id, description: task.description, dependsOn: task.dependsOn.toSorted() } } };
}

export function reviewSelection(units: readonly Unit[], details?: SelectionDetails): Selection {
  return {
    tasks: units.flatMap(unit => unit.tasks),
    details: {
      ...details,
      units: units.map(({ id, tasks }) => ({
        id, tasks: tasks.map(({ id, description, paths, dependsOn, obligations }) =>
          ({ id, description, paths, dependsOn: dependsOn.toSorted(), obligations })),
      })),
    },
  };
}

export function workspaceEvidence(tree: string, gates: readonly { gate: string; exitCode?: number; subject: string; log: string }[],
  patch: string): TreeEvidence {
  return { kind: 'workspace', tree, content: JSON.stringify({ gates, patch }) };
}

export function repairEvidence(tree: string, patch: string | undefined, observations: readonly unknown[],
  protectedPaths: readonly string[]): TreeEvidence {
  return { kind: 'repair', tree, content: JSON.stringify({ patch, observations, protectedPaths }) };
}

function summarizeGates(checks: readonly Gate[]) {
  return checks.map(gate => ({
    gate: gate.name,
    passed: gate.passed,
    ...(gate.exitCode !== undefined ? { exitCode: gate.exitCode } : {}),
    ...(gate.waiver ? { waiver: gate.waiver } : {}),
    ...(gate.passed && gate.diagnostics.startsWith('Skipped:') ? { skipped: true } : {}),
  }));
}

export function auditGateEvidence(tree: string, checks: readonly Gate[]): TreeEvidence {
  return { kind: 'gates', tree, content: JSON.stringify({ gates: summarizeGates(checks) }) };
}

export function causalEvidence(tree: string, deltas: readonly { finding?: string; base: string; path: string; before: string | null; after: string | null }[],
  patches: readonly string[], observations: readonly unknown[], checks: readonly Gate[] = []): TreeEvidence {
  return { kind: 'causal', tree, content: JSON.stringify({ deltas, patches, observations, gates: summarizeGates(checks) }) };
}

export function parityEvidence(tree: string, entries: string, changes: readonly ParityChange[]): TreeEvidence {
  return { kind: 'parity', tree, content: [entries, ...changes.map(change => JSON.stringify(change))].join('\n') };
}
