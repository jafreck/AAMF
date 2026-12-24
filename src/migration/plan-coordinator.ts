import type { Plan, Unit } from '../contracts.ts';
import { overlap } from '../knowledge/plan.ts';
import { canonical } from '../spec.ts';
import { listPlanRevisions, recordPlanRevision } from '../state/plan-revisions.ts';
import type { Writer } from '../state/schema.ts';

export type PlanDiffDisposition = 'unchanged' | 'reverify' | 'rebuild';

export interface ApiChangeItem {
  readonly requester: string;
  readonly upstream: string;
  readonly reason: string;
}

export class ReplanBudgetExhausted extends Error {}

function unitCodeSignature(unit: Unit): string {
  const tasks = [...unit.tasks]
    .map(task => ({
      sources: [...task.sources].sort(),
      ranges: task.ranges ? [...task.ranges].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.end - b.end) : undefined,
      obligations: [...task.obligations].sort(),
      paths: [...task.paths].sort(),
    }))
    .sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return canonical({
    root: unit.root,
    contract: unit.contract,
    externalContract: unit.externalContract ?? null,
    publicBoundary: unit.publicBoundary ?? false,
    symbolOwnership: unit.symbolOwnership ?? null,
    tasks,
  });
}

function sortedDeps(unit: Unit): string[] {
  return [...unit.dependsOn].sort();
}

export function diffPlans(prev: Plan, next: Plan): Map<string, PlanDiffDisposition> {
  const prevById = new Map(prev.units.map(unit => [unit.id, unit]));
  const nextById = new Map(next.units.map(unit => [unit.id, unit]));
  const memo = new Map<string, PlanDiffDisposition>();
  const visiting = new Set<string>();

  function resolve(id: string): PlanDiffDisposition {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return 'rebuild';
    visiting.add(id);
    const nextUnit = nextById.get(id)!;
    const prevUnit = prevById.get(id);
    let disposition: PlanDiffDisposition;
    if (!prevUnit || unitCodeSignature(prevUnit) !== unitCodeSignature(nextUnit)) {
      disposition = 'rebuild';
    } else if (canonical(sortedDeps(prevUnit)) !== canonical(sortedDeps(nextUnit))) {
      disposition = 'reverify';
    } else {
      disposition = nextUnit.dependsOn.some(dep => resolve(dep) !== 'unchanged') ? 'reverify' : 'unchanged';
    }
    visiting.delete(id);
    memo.set(id, disposition);
    return disposition;
  }

  for (const unit of next.units) resolve(unit.id);
  return memo;
}

export function canLandUnit(leasedPlan: Plan, currentPlan: Plan, unitId: string): boolean {
  const leased = leasedPlan.units.find(unit => unit.id === unitId);
  const current = currentPlan.units.find(unit => unit.id === unitId);
  if (!leased || !current) return false;
  return unitCodeSignature(leased) === unitCodeSignature(current)
    && canonical(sortedDeps(leased)) === canonical(sortedDeps(current));
}

export function readyUnits(
  plan: Plan,
  done: ReadonlySet<string>,
  options: { canaryFanOutThreshold?: number; canaryCount?: number } = {},
): Unit[] {
  const threshold = options.canaryFanOutThreshold ?? 4;
  const canaryCount = options.canaryCount ?? 1;
  const directDependents = new Map<string, Unit[]>();
  for (const unit of plan.units) {
    for (const dep of unit.dependsOn) {
      const list = directDependents.get(dep) ?? [];
      list.push(unit);
      directDependents.set(dep, list);
    }
  }
  const canaryRemaining = new Map<string, number>();
  for (const [upstreamId, dependents] of directDependents) {
    if (dependents.length < threshold) continue;
    const doneCount = dependents.filter(unit => done.has(unit.id)).length;
    if (doneCount < canaryCount) canaryRemaining.set(upstreamId, canaryCount - doneCount);
  }
  const ready: Unit[] = [];
  for (const unit of plan.units) {
    if (done.has(unit.id)) continue;
    if (!unit.dependsOn.every(dep => done.has(dep))) continue;
    if (ready.some(selected => overlap(selected.root, unit.root))) continue;
    if (unit.dependsOn.some(dep => {
      const remaining = canaryRemaining.get(dep);
      return remaining !== undefined && remaining <= 0;
    })) continue;
    for (const dep of unit.dependsOn) {
      const remaining = canaryRemaining.get(dep);
      if (remaining !== undefined) canaryRemaining.set(dep, remaining - 1);
    }
    ready.push(unit);
  }
  return ready;
}

export interface InstallRevisionOptions {
  readonly reason: string;
  readonly triggerUnit?: string;
  readonly maxReplansPerUnit: number;
  readonly maxGlobalReplans: number;
  readonly validate: (candidate: Plan) => Plan;
}

export function installPlanRevision(
  writer: Writer,
  currentPlan: Plan,
  nextCandidate: Plan,
  options: InstallRevisionOptions,
) {
  const revisions = listPlanRevisions(writer.db);
  const globalReplans = revisions.filter(rev => rev.parentRevision !== null).length;
  if (globalReplans >= options.maxGlobalReplans) {
    throw new ReplanBudgetExhausted(`Global replan budget exhausted (${options.maxGlobalReplans})`);
  }
  if (options.triggerUnit) {
    const unitReplans = revisions.filter(rev => rev.parentRevision !== null && rev.triggerUnit === options.triggerUnit).length;
    if (unitReplans >= options.maxReplansPerUnit) {
      throw new ReplanBudgetExhausted(`Unit ${options.triggerUnit} replan budget exhausted (${options.maxReplansPerUnit})`);
    }
  }
  const validated = structuredClone(options.validate(nextCandidate));
  const dispositions = diffPlans(currentPlan, validated);
  const record = recordPlanRevision(writer, {
    plan: validated,
    reason: options.reason,
    triggerUnit: options.triggerUnit,
  });
  return { revision: record.revision, plan: validated, dispositions };
}
