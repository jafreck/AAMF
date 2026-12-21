import { createHash } from 'node:crypto';
import { planDag } from '@cadre-dev/framework/flow';
import { proposal, type Plan, type Source, type SourceRange, type Task, type Unit } from '../contracts.ts';
import { isBuildArtifact, isSharedPath, isTestPath, language } from '../languages/index.ts';
import type { Spec } from '../spec.ts';

export interface Evidence {
  lines: Map<string, number>;
  declarations: Map<string, number[]>;
  edges: { from: string; to: string | null; kind: string; name: string; line: number }[];
}

export function seamId(edge: Pick<Evidence['edges'][number], 'from' | 'to' | 'kind' | 'name'>) {
  return createHash('sha256').update(JSON.stringify([edge.from, edge.to, edge.kind, edge.name])).digest('hex').slice(0, 12);
}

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

export function overlap(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a);
}

function disjoint(paths: string[], label: string) {
  const seen: string[] = [];
  for (const path of paths) {
    if (seen.some(other => overlap(path, other))) throw new Error(`Overlapping ${label}: ${path}`);
    seen.push(path);
  }
}

function checkScopes(unit: Unit) {
  const dag = planDag({ nodes: unit.tasks, label: `Tasks in ${unit.id}` });
  disjoint(unit.spine, 'spine paths');
  for (const file of Object.keys(unit.wiring)) {
    if (!unit.spine.includes(file)) throw new Error(`Wiring outside spine: ${file}`);
  }
  for (const file of [...unit.spine, ...unit.tasks.flatMap(task => task.paths)]) {
    if (!contains(unit.root, file)) throw new Error(`Path outside unit ${unit.id}: ${file}`);
  }
  const owners: Task[] = [];
  for (const task of unit.tasks) {
    unique(task.paths, 'task path');
    unique(task.dependsOn, 'task dependency');
    if (task.paths.some(file => unit.spine.some(other => overlap(file, other)))) {
      throw new Error(`Task ${task.id} conflicts with shared spine`);
    }
    for (const prior of owners) {
      if (!task.paths.some(file => prior.paths.some(other => overlap(file, other)))) continue;
      if (!(dag.nodes.get(prior.id)!.downstreamIds.includes(task.id)
        || dag.nodes.get(task.id)!.downstreamIds.includes(prior.id))) {
        throw new Error(`Conflicting task paths: ${prior.id} and ${task.id}`);
      }
    }
    owners.push(task);
  }
}

function cover(file: string, ranges: { start: number; end: number }[], size: number) {
  let next = 1;
  for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
    if (range.start !== next) throw new Error(`Gap or overlap in source ranges for ${file} at line ${next}`);
    next = range.end + 1;
  }
  if (next !== size + 1) throw new Error(`Invalid source coverage for ${file}: expected ${size} lines`);
}

function ownership(plan: Plan, source: Source, evidence?: Evidence) {
  const files = new Set(source.files);
  const owners = new Map<string, Unit>();
  const ranges = new Map<string, SourceRange[]>();
  const splits = plan.submoduleSplits ?? {};
  const mappings = new Map(Object.entries(plan.fileMappings ?? {}));
  for (const file of [...mappings.keys(), ...Object.keys(splits)]) {
    if (!files.has(file)) throw new Error(`Unknown mapped source: ${file}`);
  }
  for (const [file, parts] of Object.entries(splits)) {
    if (mappings.has(file)) throw new Error(`Ambiguous file and submodule mappings: ${file}`);
    const size = evidence?.lines.get(file);
    if (!size) throw new Error(`Cannot split without an indexed range: ${file}`);
    cover(file, parts, size);
    disjoint(parts.map(p => p.targetPath), 'split targets');
    parts.sort((a, b) => a.start - b.start);
  }
  for (const unit of plan.units) {
    for (const task of unit.tasks) {
      const inputs = unique(task.sources, 'source');
      if (task.ranges?.some(r => !inputs.has(r.path))) throw new Error(`Unassigned source range in ${task.id}`);
      for (const [i, file] of task.sources.entries()) {
        const prior = owners.get(file);
        if (!files.has(file) || (prior && (prior !== unit || !task.ranges || !ranges.has(file)))) {
          throw new Error(`Unknown or duplicate source in ${task.id}: ${file}`);
        }
        owners.set(file, unit);
        const size = evidence?.lines.get(file);
        if (!size && task.ranges) throw new Error(`Unindexed range in ${task.id}: ${file}`);
        const assigned = task.ranges?.filter(range => range.path === file);
        if (assigned && !assigned.length) throw new Error(`Missing source range for ${file}`);
        if (size) {
          const slices = assigned ?? [{ path: file, start: 1, end: size }];
          ranges.set(file, [...(ranges.get(file) ?? []), ...slices]);
          if (!splits[file] && !mappings.has(file)) {
            mappings.set(file, task.paths.length === task.sources.length ? task.paths[i] : task.paths[0]);
          }
        }
        const targets = splits[file]?.filter(part => !assigned || assigned.some(range =>
          range.start <= part.end && range.end >= part.start)).map(part => part.targetPath)
          ?? (mappings.has(file) ? [mappings.get(file)!] : []);
        for (const target of targets) {
          if (!task.paths.some(scope => contains(scope, target))) throw new Error(`Mapping outside task ${task.id}: ${target}`);
        }
      }
    }
  }
  const missing = source.files.filter(file => !owners.has(file));
  if (missing.length) throw new Error(`Uncovered source files: ${missing.join(', ')}`);
  for (const [file, assigned] of ranges) cover(file, assigned, evidence!.lines.get(file)!);
  const targets = Object.values(splits).flatMap(parts => parts.map(p => p.targetPath));
  disjoint(targets, 'split targets');
  for (const target of mappings.values()) {
    if (targets.some(split => overlap(split, target))) throw new Error(`Split and file mappings overlap: ${target}`);
  }
  if (mappings.size) plan.fileMappings = Object.fromEntries(mappings);
  return owners;
}

function contracts(spec: Spec, plan: Plan, owners: Map<string, Unit>, evidence?: Evidence) {
  const obligations = new Map(plan.obligations.map(o => [o.id, o.description]));
  function requireReview(unit: Unit, id: string, description: string) {
    if (obligations.has(id) && obligations.get(id) !== description) throw new Error(`Conflicting review obligation: ${id}`);
    if (!obligations.has(id)) {
      plan.obligations.push({ id, description });
      obligations.set(id, description);
    }
    if (!unit.tasks.some(t => t.obligations.includes(id))) unit.tasks.at(-1)!.obligations.push(id);
  }
  const pack = language(spec, spec.target.language);
  for (const unit of plan.units) {
    if (!unit.contract.trim()) throw new Error(`Missing contract: ${unit.id}`);
    if (unit.publicBoundary || unit.externalContract) {
      if (!(spec.target.commands.unitBoundaryCheck ?? pack.commands.unitBoundaryCheck)?.trim()) {
        throw new Error(`Missing executable unitBoundaryCheck for ${unit.id}`);
      }
      requireReview(unit, `contract-${unit.id}`, [unit.contract, unit.externalContract].filter(Boolean).join('\n'));
    }
  }
  if (spec.policy.apiCompatibility === 'contract-defined' && !plan.units.some(unit => unit.externalContract)) {
    throw new Error('Contract-defined compatibility requires an external contract');
  }
  if (spec.policy.apiCompatibility === 'strict') {
    for (const unit of plan.units) requireReview(unit, `compatibility-${unit.id}`, `Preserve API exactly: ${unit.contract}`);
  }
  for (const requirement of spec.requirements) {
    for (const unit of plan.units) requireReview(unit, requirement.id, requirement.description);
  }
  const units = new Map(plan.units.map(unit => [unit.id, unit]));
  const broken = new Map<string, string>();
  const breakObligations = new Set<string>();
  for (const item of plan.seamBreaks ?? []) {
    const consumer = units.get(item.from);
    const key = `${item.from}:${item.to}`;
    if (!consumer || !units.has(item.to)) throw new Error(`Unknown seam break units: ${key}`);
    if (item.from === item.to) throw new Error(`Self seam break: ${key}`);
    if (!consumer.tasks.some(t => t.obligations.includes(item.obligation))) {
      throw new Error(`Missing seam obligation ${item.obligation} in ${consumer.id}`);
    }
    if (breakObligations.has(item.obligation)) throw new Error(`Duplicate seam obligation: ${item.obligation}`);
    breakObligations.add(item.obligation);
    for (const id of item.seams) {
      if (broken.has(id)) throw new Error(`Duplicate seam break: ${id}`);
      broken.set(id, key);
    }
  }
  if (plan.seamBreaks?.length && !evidence) throw new Error('Seam breaks require SCIP evidence');
  const used = new Set<string>();
  const unresolved = new Set<Unit>();
  const providers = new Set<Unit>();
  for (const edge of evidence?.edges ?? []) {
    const consumer = owners.get(edge.from);
    if (!consumer) throw new Error(`Unindexed edge source: ${edge.from}`);
    if (!edge.to) {
      unresolved.add(consumer);
      continue;
    }
    const provider = owners.get(edge.to);
    if (!provider) {
      unresolved.add(consumer);
      continue;
    }
    if (consumer === provider) continue;
    providers.add(provider);
    const id = seamId(edge);
    const key = `${consumer.id}:${provider.id}`;
    const declared = broken.get(id);
    if (declared !== undefined) {
      if (declared !== key) throw new Error(`Seam ${id} belongs to ${key}, not ${declared}`);
      used.add(id);
      continue;
    }
    if (consumer.dependsOn.includes(provider.id)) continue;
    const inverted = provider.dependsOn.includes(consumer.id) ? 'inverted' : 'missing';
    throw new Error(`${inverted} dependency ${key} (${edge.kind} ${edge.name} at ${edge.from}:${edge.line}); add an edge or seamBreaks obligation for seam ${id}`);
  }
  if (evidence) for (const [id, key] of broken) {
    if (!used.has(id)) throw new Error(`Seam break ${key} references unknown seam ${id}`);
  }
  for (const unit of providers) {
    requireReview(unit, `contract-${unit.id}`, [unit.contract, unit.externalContract].filter(Boolean).join('\n'));
  }
  for (const unit of unresolved) {
    requireReview(unit, `seams-${unit.id}`, `Review unresolved SCIP calls and type references in ${unit.id} against the source`);
  }
}

function length(range: SourceRange) {
  return range.end - range.start + 1;
}

function split(plan: Plan, task: Task, evidence: Evidence, limit: number): Task[] {
  const ranges = task.ranges ?? task.sources.map(path => ({ path, start: 1, end: evidence.lines.get(path)! }));
  const groups: { ranges: SourceRange[]; paths: string[]; size: number; split: boolean }[] = [];
  for (const range of ranges) {
    const file = range.path;
    const parts = plan.submoduleSplits?.[file];
    const targets = parts ?? [{ ...range, targetPath: plan.fileMappings?.[file] ?? task.paths[0] }];
    for (const target of targets) {
      let start = Math.max(range.start, target.start);
      const stop = Math.min(range.end, target.end);
      while (start <= stop) {
        let end = Math.min(stop, start + limit - 1);
        if (end < stop) {
          const next = evidence.declarations.get(file)?.findLast(line => line > start && line <= end + 1);
          if (next) end = next - 1;
        }
        const slice = { path: file, start, end };
        let current = groups.at(-1);
        if (!current || parts || current.split || current.size + length(slice) > limit) {
          current = { ranges: [], paths: [], size: 0, split: Boolean(parts) };
          groups.push(current);
        }
        current.ranges.push(slice);
        current.size += length(slice);
        if (!current.paths.includes(target.targetPath)) current.paths.push(target.targetPath);
        start = end + 1;
      }
    }
  }
  const targets = groups.flatMap(group => group.paths);
  const remaining = task.paths.filter(path => !targets.some(target => contains(path, target)));
  const parts: Task[] = [];
  for (const [i, group] of groups.entries()) {
    const last = i === groups.length - 1;
    const paths = groups.length === 1 ? task.paths : [...group.paths, ...(last ? remaining : [])];
    const previous = parts.findLast(part => paths.some(path => part.paths.some(other => overlap(path, other))));
    parts.push({
      ...task, id: last ? task.id : `${task.id}.part-${i + 1}`, paths,
      sources: [...new Set(group.ranges.map(range => range.path))],
      ranges: group.ranges, estimatedLines: group.size, obligations: last ? task.obligations : [],
      dependsOn: previous ? [previous.id] : task.dependsOn,
    });
  }
  return parts;
}

function decompose(spec: Spec, plan: Plan, unit: Unit, evidence: Evidence) {
  const { maxLinesPerTask: limit, coalesceSmallTasks, wideUnit } = spec.pipeline;
  const parts = new Map(unit.tasks.map(task => [task.id, split(plan, task, evidence, limit)]));
  const expanded = unit.tasks.flatMap(task => parts.get(task.id)!.map(part => ({
    ...part, dependsOn: part.dependsOn.flatMap(id => parts.get(id)?.map(previous => previous.id) ?? [id]),
  })));
  const dag = planDag({ nodes: expanded.map(task => ({ ...task, weight: task.estimatedLines })) });
  const lines = expanded.reduce((sum, task) => sum + task.estimatedLines!, 0);
  const pack = language(spec, spec.target.language);
  const eligible = dag.effectiveParallelWidth >= wideUnit.minParallelWidth && lines >= wideUnit.minEstimatedLines;
  unit.mode = eligible && !expanded.some(t => t.paths.some(p => isSharedPath(pack, unit.root, p))) ? 'wide' : 'serial';
  unit.tasks = [];
  const dependencies = new Set(expanded.flatMap(task => task.dependsOn));
  for (const task of expanded) {
    const prior = unit.tasks.at(-1);
    if (prior && coalesceSmallTasks && unit.mode === 'serial'
      && !dependencies.has(prior.id) && !dependencies.has(task.id)
      && !prior.dependsOn.length && !task.dependsOn.length
      && prior.estimatedLines! + task.estimatedLines! <= limit
      && ![...prior.sources, ...task.sources].some(file => plan.submoduleSplits?.[file])) {
      prior.sources.push(...task.sources);
      prior.description += `\n${task.description}`;
      prior.paths.push(...task.paths);
      prior.ranges!.push(...task.ranges!);
      prior.estimatedLines! += task.estimatedLines!;
      prior.obligations = [...new Set([...prior.obligations, ...task.obligations])];
    } else unit.tasks.push(task);
  }
  checkScopes(unit);
}

export function validate(spec: Spec, source: Source, input: Plan, evidence?: Evidence): Plan {
  const plan = proposal.parse(input);
  const { tests, documentation } = plan.finalization;
  const pack = language(spec, spec.target.language);
  for (const file of tests) {
    if (!isTestPath(spec, file) || isBuildArtifact(pack, file)) {
      throw new Error(`Expected a ${pack.id} test file outside build outputs: ${file}`);
    }
  }
  for (const file of documentation) {
    if (!/^(?:(?:README|ARCHITECTURE|API|MIGRATION|migration-notes)|docs\/.+)\.md$/.test(file) ||
        isBuildArtifact(pack, file)) {
      throw new Error(`Invalid documentation target: ${file}`);
    }
  }
  const owned = plan.units.flatMap(u => [...u.spine, ...u.tasks.flatMap(t => t.paths)]);
  const assets = spec.source.assets.filter(a => a.role === 'deliverable').map(a => a.targetPath!);
  disjoint([...tests, ...documentation, ...assets], 'finalization or asset scopes');
  for (const file of [...tests, ...documentation, ...assets]) {
    if (owned.some(other => overlap(file, other))) throw new Error(`Finalization or asset overlaps implementation: ${file}`);
  }
  const obligations = unique(plan.obligations.map(item => item.id), 'obligation');
  const assigned = new Set<string>();
  const ids = () => unique(plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]), 'work ID');
  ids();
  planDag({ nodes: plan.units, label: 'Units' });
  disjoint(plan.units.map(unit => unit.root), 'unit roots');
  const evolutions = new Map<string, number>();
  for (const unit of plan.units) {
    unique(unit.dependsOn, 'unit dependency');
    for (const key of unique(unit.evolves ?? [], 'API evolution')) {
      if (!unit.dependsOn.includes(key)) throw new Error(`API evolution requires a direct dependency on ${key}`);
      const count = (evolutions.get(key) ?? 0) + 1;
      if (count > spec.verification.maxApiEvolutionsPerUnit) throw new Error(`API evolution budget exceeded: ${key}`);
      evolutions.set(key, count);
    }
    checkScopes(unit);
    for (const task of unit.tasks) {
      for (const id of unique(task.obligations, 'task obligation')) {
        if (!obligations.has(id)) throw new Error(`Unknown obligation in ${task.id}: ${id}`);
        assigned.add(id);
      }
    }
  }
  const owners = ownership(plan, source, evidence);
  for (const id of obligations) {
    if (!assigned.has(id)) throw new Error(`Unassigned obligation: ${id}`);
  }
  contracts(spec, plan, owners, evidence);
  if (evidence) for (const unit of plan.units) decompose(spec, plan, unit, evidence);
  ids();
  return proposal.parse(plan);
}
