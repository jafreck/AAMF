import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  compareText,
  deduplicateSkippedSymbols,
  inScope,
  mergeSkippedSources,
  pathsOverlap,
  unitSplitSchema,
  type DependencyBreak,
  type Plan,
  type Source,
  type SourceDeclaration,
  type SourceRange,
  type Unit,
  type UnitSplit,
} from '../contracts.ts';
import {
  assertUnique,
  buildAncestorsMap,
  buildOwnershipIndex,
  edgeOriginatesInSkipped,
  edgeTargetsSkipped,
  groupSkippedSymbolsByFile,
  rangesContainSpan,
  resolveEdgeSourceUnits,
  resolveEdgeTargetUnits,
  rollupUncoveredFiles,
  validateCrossUnitEdges,
  validateInboundRefsForSkips,
  validateSharedFileSymbolCoverage,
} from './plan-audit.ts';
import { expandSkippedScopes, materializeUnitFromPartition, validateUnitTasks } from './plan.ts';

export interface SpliceSplitResult {
  readonly children: readonly Unit[];
  readonly rewiredDeps: ReadonlyMap<string, readonly string[]>;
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
  const children = parsed.units.map(partition =>
    materializeUnitFromPartition(spec, source, partition, parent.sources, problems, parentSourceSet),
  );

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(parent.sources, parsed.skippedScopes, parentSourceSet);
  const otherOwnedFiles = new Set(otherUnits.flatMap(other => other.sources));
  for (const pattern of unmatched) {
    problems.push(`Split skippedScope matched zero files in parent ${parentId}: ${pattern}`);
  }
  for (const file of skippedByFile.keys()) {
    if (entryPoints.has(file)) {
      problems.push(`Entry point cannot be skipped: ${file}`);
    }
    if (otherOwnedFiles.has(file)) {
      problems.push(`Shared file ${file} is also owned by another unit and cannot be skipped by split of ${parentId}; use skippedSymbols`);
    }
  }

  if (parsed.units.length < 2 && skippedByFile.size === 0 && !parsed.units.some(u => u.atomicReason)) {
    problems.push(`Split of ${parentId} must produce at least 2 child units, skip files, or provide atomicReason`);
  }

  const parentRangesByFile = new Map<string, SourceRange[]>();
  for (const range of parent.sourceRanges ?? []) {
    const list = parentRangesByFile.get(range.path);
    if (list) list.push(range);
    else parentRangesByFile.set(range.path, [range]);
  }

  const assignedFiles = new Set<string>();
  for (const child of children) {
    for (const file of child.sources) {
      if (skippedByFile.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to child unit ${child.id}`);
        continue;
      }
      assignedFiles.add(file);
    }
    for (const range of child.sourceRanges ?? []) {
      const parentRanges = parentRangesByFile.get(range.path);
      if (parentRanges?.length && !rangesContainSpan(parentRanges, range.start, range.end)) {
        problems.push(`Child unit ${child.id} sourceRange for ${range.path} exceeds parent ${parentId} sourceRanges`);
      }
    }
    for (const [file] of parentRangesByFile) {
      if (child.sources.includes(file) && !(child.sourceRanges?.some(r => r.path === file))) {
        problems.push(`Child unit ${child.id} must specify sourceRanges for parent-sliced file ${file}`);
      }
    }
  }

  const uncovered = parent.sources.filter(file => !assignedFiles.has(file) && !skippedByFile.has(file));
  if (uncovered.length) {
    problems.push(`Split of ${parentId} left ${rollupUncoveredFiles(uncovered)}`);
  }

  const splitSkippedFileSet = new Set(skippedByFile.keys());
  const mergedSkippedSources = mergeSkippedSources(
    currentPlan.skippedSources,
    [...skippedByFile.entries()].map(([file, scope]) => ({ path: file, reason: scope.reason })),
  );
  const mergedSkippedFileSet = new Set(mergedSkippedSources.map(item => item.path));
  const combinedSkippedSymbols = deduplicateSkippedSymbols([...currentPlan.skippedSymbols, ...parsed.skippedSymbols]);
  const combinedSkippedSymsByFile = groupSkippedSymbolsByFile(combinedSkippedSymbols);

  const splitDecls = await validateSharedFileSymbolCoverage({
    units: children,
    skippedSymbols: parsed.skippedSymbols,
    source,
    entryPoints,
    allowedFiles: parentSourceSet,
    skippedFiles: splitSkippedFileSet,
    restrictedOwnedRanges: parentRangesByFile.size ? parentRangesByFile : undefined,
    problems,
  });

  await validateInboundRefsForSkips({
    subjectLabel: `Split of ${parentId}`,
    otherUnits,
    skippedFiles: splitSkippedFileSet,
    skippedSymsByFile: groupSkippedSymbolsByFile(parsed.skippedSymbols),
    existingSkippedFiles: new Set(currentPlan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: currentPlan.skippedSymbols,
    source,
    problems,
  });

  const childDepSet = new Set(children.flatMap(child => child.dependsOn));
  const terminalChildren = children.filter(child => !childDepSet.has(child.id)).map(child => child.id).sort(compareText);
  const fallbackChildren = terminalChildren.length ? terminalChildren : children.map(child => child.id).sort(compareText);

  const { wholeOwners: childWhole, slicedOwners: childSliced } = buildOwnershipIndex(children);
  const { wholeOwners: otherWhole, slicedOwners: otherSliced } = buildOwnershipIndex(otherUnits);
  const sharedWithOther = parent.sources.filter(file => otherWhole.has(file) || otherSliced.has(file));
  const crossEdges = await source.incidentEdgesFor(parent.sources);
  const sameFileEdges = sharedWithOther.length ? await source.sameFileEdgesFor(sharedWithOther) : [];
  const edges = sameFileEdges.length ? [...crossEdges, ...sameFileEdges] : crossEdges;

  const extraDeclFiles = new Set<string>();
  for (const file of otherSliced.keys()) {
    if (!splitDecls.has(file)) extraDeclFiles.add(file);
  }
  for (const file of combinedSkippedSymsByFile.keys()) {
    if (!splitDecls.has(file)) extraDeclFiles.add(file);
  }
  const extraOtherDecls = extraDeclFiles.size
    ? await source.declarationsFor([...extraDeclFiles].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();
  const allDecls = new Map<string, readonly SourceDeclaration[]>([...splitDecls, ...extraOtherDecls]);

  const childrenReferencedByOther = new Map<string, Set<string>>();
  const childrenReferencingOther = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edgeOriginatesInSkipped(edge, mergedSkippedFileSet, combinedSkippedSymsByFile)) continue;
    if (edgeTargetsSkipped(edge, mergedSkippedFileSet, combinedSkippedSymsByFile, allDecls)) continue;
    const fromOthers = resolveEdgeSourceUnits(edge, otherWhole, otherSliced);
    const toChildren = resolveEdgeTargetUnits(edge, childWhole, childSliced, allDecls);
    for (const otherId of fromOthers) {
      for (const childId of toChildren) {
        const set = childrenReferencedByOther.get(otherId) ?? new Set<string>();
        set.add(childId);
        childrenReferencedByOther.set(otherId, set);
      }
    }
    const fromChildren = resolveEdgeSourceUnits(edge, childWhole, childSliced);
    const toOthers = resolveEdgeTargetUnits(edge, otherWhole, otherSliced, allDecls);
    for (const childId of fromChildren) {
      for (const otherId of toOthers) {
        const set = childrenReferencingOther.get(otherId) ?? new Set<string>();
        set.add(childId);
        childrenReferencingOther.set(otherId, set);
      }
    }
  }

  const rewiredDeps = new Map<string, string[]>();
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
      const replacement = matched?.size
        ? [...matched].sort(compareText)
        : descendantRefs
          ? []
          : fallbackChildren;
      const nextDeps = [...new Set(unit.dependsOn.flatMap(dep => (dep === parentId ? replacement : [dep])))]
        .sort(compareText);
      rewiredDeps.set(unit.id, nextDeps);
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
    const nextDeps = [...new Set([...currentUnit.dependsOn, ...missing])].sort(compareText);
    rewiredDeps.set(descendant.id, nextDeps);
    draftUnits[idx] = { ...currentUnit, dependsOn: nextDeps };
    draftAncestors = buildAncestorsMap(draftUnits);
  }

  const splicedUnits = draftUnits;

  try {
    planDag({ nodes: splicedUnits, label: 'Spliced units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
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

  if (!problems.length) {
    await validateCrossUnitEdges({
      units: splicedUnits,
      dependencyBreaks: nextBreaks,
      skippedFiles: mergedSkippedFileSet,
      skippedSymbols: combinedSkippedSymbols,
      source,
      preloadedDecls: allDecls,
      problems,
    });
  }

  const nextPlan: Plan = {
    architecture: currentPlan.architecture,
    units: splicedUnits,
    skippedSources: mergedSkippedSources,
    skippedSymbols: combinedSkippedSymbols,
    dependencyBreaks: nextBreaks,
  };

  if (!problems.length) {
    for (const child of children) {
      if (child.planState === 'planned' && child.tasks.length > 0) {
        try {
          await validateUnitTasks(spec, source, nextPlan, child, {
            tasks: child.tasks,
            skippedSources: [],
            skippedSymbols: [],
          });
        } catch (error) {
          problems.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return { children, rewiredDeps, nextPlan };
}
