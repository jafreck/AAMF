import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  compareText,
  inScope,
  mergeSkippedSources,
  pathsOverlap,
  unitSplitSchema,
  type DependencyBreak,
  type Plan,
  type Source,
  type Unit,
  type UnitSplit,
} from '../contracts.ts';
import {
  assertUnique,
  buildAncestorsMap,
  buildFileOwnerMap,
  expandSkippedScopes,
  materializeUnitFromPartition,
  validateInboundRefsForSkips,
  validatePlanCore,
  validateWholeFileCoverage,
} from './plan.ts';

export interface SpliceSplitResult {
  readonly children: readonly Unit[];
  readonly atomicUnitIds: ReadonlySet<string>;
  readonly nextPlan: Plan;
}

export function remapDependencyBreaks(
  existing: readonly DependencyBreak[],
  added: readonly DependencyBreak[],
  parentId: string,
  childIds: readonly string[],
  childrenReferencingOther: ReadonlyMap<string, ReadonlySet<string>>,
  childrenReferencedByOther: ReadonlyMap<string, ReadonlySet<string>>,
): DependencyBreak[] {
  const byKey = new Map<string, DependencyBreak>();
  const put = (item: DependencyBreak, overwrite = false) => {
    const key = `${item.fromUnit}->${item.toUnit}`;
    if (overwrite || !byKey.has(key)) byKey.set(key, item);
  };
  for (const item of existing) {
    if (item.fromUnit === parentId) {
      const matched = childrenReferencingOther.get(item.toUnit);
      const targets = matched?.size ? [...matched].sort(compareText) : [...childIds];
      for (const childId of targets) put({ fromUnit: childId, toUnit: item.toUnit, reason: item.reason });
    } else if (item.toUnit === parentId) {
      const matched = childrenReferencedByOther.get(item.fromUnit);
      const targets = matched?.size ? [...matched].sort(compareText) : [...childIds];
      for (const childId of targets) put({ fromUnit: item.fromUnit, toUnit: childId, reason: item.reason });
    } else {
      put(item);
    }
  }
  for (const item of added) put(item, true);
  return [...byKey.values()].sort((a, b) =>
    compareText(a.fromUnit, b.fromUnit) || compareText(a.toUnit, b.toUnit),
  );
}

export async function validateAndSpliceSplit(
  spec: Spec,
  source: Source,
  currentPlan: Plan,
  parentId: string,
  input: UnitSplit,
): Promise<SpliceSplitResult> {
  const parsed = unitSplitSchema.parse(input);
  const parent = currentPlan.units.find(unit => unit.id === parentId);
  if (!parent) throw new Error(`Unknown parent unit to split: ${parentId}`);

  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);
  const otherUnits = currentPlan.units.filter(unit => unit.id !== parentId);
  const existingIds = new Set<string>(currentPlan.units.map(u => u.id));
  for (const unit of otherUnits) {
    for (const task of unit.tasks) existingIds.add(task.id);
  }

  const childIds = assertUnique(parsed.units.map(u => u.id), `child unit ID in split of ${parentId}`, problems);
  for (const childId of childIds) {
    if (existingIds.has(childId)) {
      problems.push(`Child unit ID collides with existing work ID: ${childId}`);
    }
  }

  const oldAncestors = buildAncestorsMap(currentPlan.units);
  const parentAncestors = oldAncestors.get(parentId) ?? new Set<string>();
  const childRoots: string[] = [];
  for (const child of parsed.units) {
    if (!inScope([parent.root], child.root)) {
      problems.push(`Child unit ${child.id} root ${child.root} is outside parent root ${parent.root}`);
    }
    if (childRoots.some(other => pathsOverlap(child.root, other))) {
      problems.push(`Overlapping child unit root: ${child.root}`);
    }
    if (otherUnits.some(other => pathsOverlap(child.root, other.root))) {
      problems.push(`Child unit ${child.id} root ${child.root} overlaps sibling unit root`);
    }
    childRoots.push(child.root);
    assertUnique(child.dependsOn, `dependency in child unit ${child.id}`, problems);
    for (const dep of child.dependsOn) {
      if (!childIds.has(dep) && !parentAncestors.has(dep)) {
        problems.push(`Child unit ${child.id} depends on ${dep}, which is neither a sibling child nor an ancestor of ${parentId}`);
      }
    }
  }

  try {
    planDag({
      nodes: parsed.units.map(child => ({
        id: child.id,
        dependsOn: child.dependsOn.filter(dep => childIds.has(dep)),
      })),
      label: `Split children of ${parentId}`,
    });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const parentSourceSet = new Set(parent.sources);
  const atomicUnitIds = new Set<string>();
  const children = parsed.units.map(partition => {
    const { unit, atomic } = materializeUnitFromPartition(spec, source, partition, parent.sources, problems, parentSourceSet);
    if (atomic) atomicUnitIds.add(unit.id);
    return unit;
  });

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(parent.sources, parsed.skippedScopes, parentSourceSet);
  for (const pattern of unmatched) {
    problems.push(`Split skippedScope matched zero files in parent ${parentId}: ${pattern}`);
  }
  for (const file of skippedByFile.keys()) {
    if (entryPoints.has(file)) problems.push(`Entry point cannot be skipped: ${file}`);
  }

  if (parsed.units.length < 2 && skippedByFile.size === 0 && atomicUnitIds.size === 0) {
    problems.push(`Split of ${parentId} must produce at least 2 child units, skip files, or provide atomicReason`);
  }

  const splitSkippedFileSet = new Set(skippedByFile.keys());
  validateWholeFileCoverage({
    units: children,
    candidateFiles: parent.sources,
    skippedFiles: splitSkippedFileSet,
    problems,
    uncoveredPrefix: `Split of ${parentId}`,
  });

  const mergedSkippedSources = mergeSkippedSources(
    currentPlan.skippedSources,
    [...skippedByFile.entries()].map(([file, scope]) => ({ path: file, reason: scope.reason })),
  );
  const mergedSkippedFileSet = new Set(mergedSkippedSources.map(item => item.path));

  await validateInboundRefsForSkips({
    subjectLabel: `Split of ${parentId}`,
    otherUnits,
    skippedFiles: splitSkippedFileSet,
    skippedSymbols: [],
    existingSkippedFiles: new Set(currentPlan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: currentPlan.skippedSymbols,
    source,
    problems,
  });

  const childDepSet = new Set(children.flatMap(child => child.dependsOn));
  const terminalChildren = children.filter(child => !childDepSet.has(child.id)).map(child => child.id).sort(compareText);
  const fallbackChildren = terminalChildren.length ? terminalChildren : children.map(child => child.id).sort(compareText);

  const childOwnerByFile = buildFileOwnerMap(children);
  const otherOwnerByFile = buildFileOwnerMap(otherUnits);
  const fileEdges = await source.fileGraph();

  const childrenReferencedByOther = new Map<string, Set<string>>();
  const childrenReferencingOther = new Map<string, Set<string>>();
  for (const edge of fileEdges) {
    if (mergedSkippedFileSet.has(edge.from) || mergedSkippedFileSet.has(edge.to)) continue;
    const fromOther = otherOwnerByFile.get(edge.from);
    const toChild = childOwnerByFile.get(edge.to);
    if (fromOther && toChild) {
      const set = childrenReferencedByOther.get(fromOther) ?? new Set<string>();
      set.add(toChild);
      childrenReferencedByOther.set(fromOther, set);
    }
    const fromChild = childOwnerByFile.get(edge.from);
    const toOther = otherOwnerByFile.get(edge.to);
    if (fromChild && toOther) {
      const set = childrenReferencingOther.get(toOther) ?? new Set<string>();
      set.add(fromChild);
      childrenReferencingOther.set(toOther, set);
    }
  }

  const draftUnits: Unit[] = [];
  for (const unit of currentPlan.units) {
    if (unit.id === parentId) {
      for (const child of children) draftUnits.push(child);
      continue;
    }
    if (unit.dependsOn.includes(parentId)) {
      const matched = childrenReferencedByOther.get(unit.id);
      const descendantRefs = otherUnits.some(
        descendant => oldAncestors.get(descendant.id)?.has(unit.id)
          && (childrenReferencedByOther.get(descendant.id)?.size ?? 0) > 0,
      );
      const replacement = matched?.size ? [...matched].sort(compareText) : descendantRefs ? [] : fallbackChildren;
      const nextDeps = [...new Set(unit.dependsOn.flatMap(dep => (dep === parentId ? replacement : [dep])))]
        .sort(compareText);
      draftUnits.push({ ...unit, dependsOn: nextDeps });
    } else {
      draftUnits.push(unit);
    }
  }

  const draftIndexById = new Map(draftUnits.map((unit, index) => [unit.id, index]));
  let draftAncestors = buildAncestorsMap(draftUnits);
  const descendantsInOrder = otherUnits
    .filter(unit => oldAncestors.get(unit.id)?.has(parentId))
    .sort((a, b) => (oldAncestors.get(a.id)?.size ?? 0) - (oldAncestors.get(b.id)?.size ?? 0) || compareText(a.id, b.id));

  for (const descendant of descendantsInOrder) {
    const referencedChildren = childrenReferencedByOther.get(descendant.id);
    if (!referencedChildren?.size) continue;
    const currentAncestors = draftAncestors.get(descendant.id) ?? new Set<string>();
    const missing = [...referencedChildren].filter(childId => !currentAncestors.has(childId)).sort(compareText);
    if (!missing.length) continue;
    const idx = draftIndexById.get(descendant.id)!;
    const currentUnit = draftUnits[idx]!;
    draftUnits[idx] = { ...currentUnit, dependsOn: [...new Set([...currentUnit.dependsOn, ...missing])].sort(compareText) };
    draftAncestors = buildAncestorsMap(draftUnits);
  }

  assertUnique(
    parsed.dependencyBreaks.map(item => `${item.fromUnit}->${item.toUnit}`),
    `dependencyBreak in split of ${parentId}`,
    problems,
  );

  const nextBreaks = remapDependencyBreaks(
    currentPlan.dependencyBreaks,
    parsed.dependencyBreaks,
    parentId,
    children.map(child => child.id),
    childrenReferencingOther,
    childrenReferencedByOther,
  );

  const nextPlan: Plan = {
    architecture: currentPlan.architecture,
    units: draftUnits,
    skippedSources: mergedSkippedSources,
    skippedSymbols: [...currentPlan.skippedSymbols],
    dependencyBreaks: nextBreaks,
  };

  if (!problems.length) {
    await validatePlanCore(spec, source, nextPlan, problems);
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return { children, atomicUnitIds, nextPlan };
}
