import { planDag } from '@cadre-dev/framework/flow';
import { proposal, type Plan, type Source, type Task, type Unit } from '../contracts.ts';
import type { Spec } from '../spec.ts';

function unique(values: string[], label: string): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`Duplicate ${label}: ${value}`);
    seen.add(value);
  }
  return seen;
}

function contains(root: string, file: string): boolean {
  return root === '.' || file === root || file.startsWith(`${root}/`);
}

function overlap(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a);
}

function checkScopes(unit: Unit) {
  const dag = planDag({ nodes: unit.tasks, label: `Tasks in ${unit.id}` });
  const spine = unique(unit.spine, 'spine path');
  for (const file of Object.keys(unit.wiring)) {
    if (!spine.has(file)) throw new Error(`Wiring outside spine: ${file}`);
  }
  for (const file of [...spine, ...unit.tasks.flatMap(task => task.paths)]) {
    if (!contains(unit.root, file)) throw new Error(`Path outside unit ${unit.id}: ${file}`);
  }
  const owners: Task[] = [];
  for (const task of unit.tasks) {
    unique(task.paths, 'task path');
    unique(task.dependsOn, 'task dependency');
    if (unit.mode === 'wide' && task.dependsOn.length) {
      throw new Error(`Wide task ${task.id} must be an independent leaf`);
    }
    if (task.paths.some(file => unit.spine.some(other => overlap(file, other)))) {
      throw new Error(`Task ${task.id} conflicts with shared spine`);
    }
    for (const prior of owners) {
      if (!task.paths.some(file => prior.paths.some(other => overlap(file, other)))) continue;
      if (unit.mode === 'wide' || !(dag.nodes.get(prior.id)!.downstreamIds.includes(task.id)
        || dag.nodes.get(task.id)!.downstreamIds.includes(prior.id))) {
        throw new Error(`Conflicting task paths: ${prior.id} and ${task.id}`);
      }
    }
    owners.push(task);
  }
}

function split(unit: Unit, task: Task, sizes: ReadonlyMap<string, number>, limit: number): Task[] {
  const groups: string[][] = [];
  let lines = 0;
  for (const file of task.sources) {
    const size = sizes.get(file) ?? 0;
    if (!groups.length || lines + size > limit) {
      groups.push([]);
      lines = 0;
    }
    groups.at(-1)!.push(file);
    lines += size;
  }
  if (groups.length === 1) return [task];
  if (unit.mode === 'wide') {
    throw new Error(`Wide task ${task.id} exceeds maxLinesPerTask; assign disjoint paths to smaller leaves`);
  }
  // Preserve the terminal ID so existing downstream dependencies wait for every part.
  let dependsOn = task.dependsOn;
  return groups.map((sources, index) => {
    const last = index === groups.length - 1;
    const id = last ? task.id : `${task.id}.part-${index + 1}`;
    const part = {
      ...task, id, sources, dependsOn, obligations: last ? task.obligations : [],
      description: `${task.description} (part ${index + 1}/${groups.length}; port only the assigned files)`,
    };
    dependsOn = [id];
    return part;
  });
}

export function validate(
  spec: Spec, source: Source, input: Plan, sizes: ReadonlyMap<string, number>,
): Plan {
  const plan = proposal.parse(input);
  const { tests, documentation } = plan.finalization;
  const owned = plan.units.flatMap(u => [...u.spine, ...u.tasks.flatMap(t => t.paths)]);
  for (const file of tests) {
    if (documentation.some(other => overlap(file, other))) throw new Error(`Overlapping finalization scopes: ${file}`);
  }
  for (const file of [...tests, ...documentation]) {
    if (owned.some(other => overlap(file, other))) throw new Error(`Finalization overlaps implementation: ${file}`);
  }
  const obligations = unique(plan.obligations.map(item => item.id), 'obligation');
  const assigned = new Set<string>();
  const uncovered = new Set(source.files);
  const ids = () => unique(plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]), 'work ID');
  ids();
  planDag({ nodes: plan.units, label: 'Units' });
  const roots: string[] = [];
  const evolutions = new Map<string, number>();
  for (const unit of plan.units) {
    unique(unit.dependsOn, 'unit dependency');
    for (const key of unique(unit.evolves ?? [], 'API evolution')) {
      if (!unit.dependsOn.includes(key)) throw new Error(`API evolution requires a direct dependency on ${key}`);
      const count = (evolutions.get(key) ?? 0) + 1;
      if (count > spec.verification.maxApiEvolutionsPerUnit) throw new Error(`API evolution budget exceeded: ${key}`);
      evolutions.set(key, count);
    }
    if (roots.some(root => overlap(root, unit.root))) throw new Error(`Overlapping unit root: ${unit.root}`);
    roots.push(unit.root);
    checkScopes(unit);
    for (const task of unit.tasks) {
      for (const file of task.sources) {
        if (!uncovered.delete(file)) throw new Error(`Unknown or duplicate source in ${task.id}: ${file}`);
      }
      for (const id of unique(task.obligations, 'task obligation')) {
        if (!obligations.has(id)) throw new Error(`Unknown obligation in ${task.id}: ${id}`);
        assigned.add(id);
      }
    }
    unit.tasks = unit.tasks.flatMap(task => split(unit, task, sizes, spec.pipeline.maxLinesPerTask));
  }
  ids();
  if (uncovered.size) throw new Error(`Uncovered source files: ${[...uncovered].join(', ')}`);
  for (const id of obligations) {
    if (!assigned.has(id)) throw new Error(`Unassigned obligation: ${id}`);
  }
  return plan;
}
