import type { Assignment, Issue, Plan, RoleInputs, Task, Unit } from '../contracts.ts';
import { overlap } from '../knowledge/plan.ts';
import { finalizationFacts, type FinalizationEvidence } from '../policy/finalization.ts';
import type { Spec } from '../spec.ts';

export interface Brief {
  readonly design?: Plan;
  readonly instructions?: string;
  readonly job?: Assignment['job'];
  readonly evidence?: Partial<Record<NonNullable<RoleInputs['evidence']>, string>>;
  readonly priority?: number;
  readonly selection?: Selection;
  readonly finalization?: FinalizationEvidence;
}

interface Selection {
  tasks?: Task[];
  paths?: readonly string[];
  obligations?: readonly string[];
  affected?: readonly string[];
  details?: object;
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
  const selected = new Set(tasks);
  const owners = plan.units.filter(unit => unit.tasks.some(task => selected.has(task)) ||
    selection.paths?.some(path => overlap(unit.root, path)));
  const upstream = plan.units.filter(unit => !owners.includes(unit) && owners.some(owner => owner.dependsOn.includes(unit.id)));
  const sources = [...new Set(tasks.flatMap(task => task.sources))];
  const ranges = tasks.flatMap(task => task.ranges ?? []);
  const obligations = new Set(selection.obligations ?? tasks.flatMap(task => task.obligations));
  if (!selection.obligations && !selection.tasks && !selection.paths) {
    for (const obligation of plan.obligations) obligations.add(obligation.id);
  }
  const mappings = Object.fromEntries(sources.map(file => {
    const targets = plan.submoduleSplits?.[file]?.filter(part => ranges.some(range =>
      range.path === file && range.start <= part.end && range.end >= part.start));
    return [file, targets ?? plan.fileMappings?.[file]];
  }));
  return {
    architecture: [plan.architecture, plan.charter].filter(Boolean).join('\n'),
    sources, ranges: ranges.length ? ranges : undefined, obligations: [...obligations],
    instructions: JSON.stringify({
      ...selection.details, mappings, contracts: owners.map(unitContract),
      upstream: upstream.length ? upstream.map(unitContract) : undefined,
      requirements: plan.obligations.filter(item => obligations.has(item.id)),
    }),
  };
}

export function selectBrief(source: RoleInputs['source'], { design: plan, selection, instructions, finalization }: Brief,
  target: { scope: readonly string[]; findings: readonly Issue[] }, spec: Spec) {
  if (source === 'overview') return { instructions: instructions ?? '', sources: [], obligations: [], ranges: undefined, architecture: undefined };
  if (!plan) throw new Error('Missing context plan');
  if (source === 'assigned') return mappedBrief(plan, selection);
  if (source === 'repair') {
    return mappedBrief(plan, { paths: target.scope, affected: target.findings.flatMap(finding => finding.obligations) });
  }
  const tasks = plan.units.flatMap(unit => unit.tasks.filter(task =>
    unit.publicBoundary || unit.externalContract || task.obligations.length || task.sources.some(s => spec.source.entryPoints.includes(s))));
  return mappedBrief(plan, { tasks, details: finalizationFacts(source, spec, plan, tasks, finalization) });
}
