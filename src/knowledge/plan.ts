import { matchesGlob } from 'node:path/posix';
import { planDag } from '@cadre-dev/framework/graph';
import type { Spec } from '../config.ts';
import {
  architecturePlanSchema,
  compareText,
  deduplicateSkippedSymbols,
  pathsOverlap,
  planSchema,
  skippedSymbolKey,
  unitTaskPlanSchema,
  type ArchitecturePlan,
  type DependencyBreak,
  type Plan,
  type PlanPatch,
  type PlanState,
  type SkippedScope,
  type SkippedSource,
  type Source,
  type SourceRange,
  type SourceScope,
  type Unit,
  type UnitPartition,
  type UnitTaskPlan,
} from '../contracts.ts';
import {
  assertUnique,
  checkUnitTaskDagAndPaths,
  computeUnitSourceLines,
  isOversizedUnit,
  rangesContainSpan,
  rollupUncoveredFiles,
  validateCrossUnitEdges,
  validateInboundRefsForSkips,
  validateLeafCoverageInRanges,
  validateSharedFileSymbolCoverage,
  validateSkippedSymbolsInScope,
} from './plan-audit.ts';

const GLOB_META = /[*?[{!]/;

interface CompiledPatternSet {
  readonly literals: Set<string>;
  readonly prefixes: string[];
  readonly globs: string[];
}

function compilePatternSet(patterns: readonly string[]): CompiledPatternSet {
  const literals = new Set<string>();
  const prefixes: string[] = [];
  const globs: string[] = [];
  for (const pattern of patterns) {
    if (!GLOB_META.test(pattern)) {
      literals.add(pattern);
    } else if (pattern.endsWith('/**')) {
      const dir = pattern.slice(0, -3);
      if (dir.length > 0 && !GLOB_META.test(dir)) {
        prefixes.push(`${dir}/`);
      } else {
        globs.push(pattern);
      }
    } else {
      globs.push(pattern);
    }
  }
  return { literals, prefixes, globs };
}

function matchesPrefixGlob(file: string, prefix: string): boolean {
  return file.startsWith(prefix)
    && file.charCodeAt(prefix.length) !== 46
    && !file.includes('/.', prefix.length);
}

function matchesCompiledSet(file: string, compiled: CompiledPatternSet): boolean {
  if (compiled.literals.has(file)) return true;
  for (const prefix of compiled.prefixes) {
    if (matchesPrefixGlob(file, prefix)) return true;
  }
  for (const pattern of compiled.globs) {
    if (matchesGlob(file, pattern)) return true;
  }
  return false;
}

function isSortedFiles(files: readonly string[]): boolean {
  for (let i = 1; i < files.length; i++) {
    if (files[i - 1]! > files[i]!) return false;
  }
  return true;
}

function lowerBound(sortedFiles: readonly string[], prefix: string): number {
  let lo = 0;
  let hi = sortedFiles.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedFiles[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export function expandUnitScopes(
  allFiles: readonly string[],
  scopes: readonly SourceScope[],
  knownFileSet?: ReadonlySet<string>,
): string[] {
  const compiledScopes = scopes.map(scope => ({
    include: compilePatternSet(scope.include),
    exclude: compilePatternSet(scope.exclude),
  }));
  const alreadySorted = isSortedFiles(allFiles);
  const hasGeneralGlobs = compiledScopes.some(scope => scope.include.globs.length > 0);

  if (!hasGeneralGlobs) {
    const known = knownFileSet ?? new Set(allFiles);
    const matched = new Set<string>();
    for (const scope of compiledScopes) {
      for (const literal of scope.include.literals) {
        if (known.has(literal) && !matchesCompiledSet(literal, scope.exclude)) {
          matched.add(literal);
        }
      }
      if (scope.include.prefixes.length > 0) {
        if (alreadySorted) {
          for (const prefix of scope.include.prefixes) {
            for (let i = lowerBound(allFiles, prefix); i < allFiles.length; i++) {
              const file = allFiles[i]!;
              if (!file.startsWith(prefix)) break;
              if (matchesPrefixGlob(file, prefix) && !matchesCompiledSet(file, scope.exclude)) {
                matched.add(file);
              }
            }
          }
        } else {
          for (const file of allFiles) {
            if (
              scope.include.prefixes.some(prefix => matchesPrefixGlob(file, prefix))
              && !matchesCompiledSet(file, scope.exclude)
            ) {
              matched.add(file);
            }
          }
        }
      }
    }
    return [...matched].sort(compareText);
  }

  const matched: string[] = [];
  for (const file of allFiles) {
    const included = compiledScopes.some(scope =>
      matchesCompiledSet(file, scope.include) && !matchesCompiledSet(file, scope.exclude),
    );
    if (included) matched.push(file);
  }
  return alreadySorted ? matched : matched.sort(compareText);
}

export function expandSkippedScopes(
  allFiles: readonly string[],
  skippedScopes: readonly SkippedScope[],
  knownFileSet?: ReadonlySet<string>,
): { readonly byFile: Map<string, SkippedScope>; readonly unmatched: string[] } {
  const byFile = new Map<string, SkippedScope>();
  const unmatched: string[] = [];
  if (!skippedScopes.length) return { byFile, unmatched };

  const alreadySorted = isSortedFiles(allFiles);
  let known = knownFileSet;

  for (const item of skippedScopes) {
    let hits = 0;
    if (!GLOB_META.test(item.pattern)) {
      known ??= new Set(allFiles);
      if (known.has(item.pattern)) {
        hits = 1;
        if (!byFile.has(item.pattern)) byFile.set(item.pattern, item);
      }
    } else if (item.pattern.endsWith('/**') && !GLOB_META.test(item.pattern.slice(0, -3)) && item.pattern.length > 3) {
      const prefix = `${item.pattern.slice(0, -3)}/`;
      if (alreadySorted) {
        for (let i = lowerBound(allFiles, prefix); i < allFiles.length; i++) {
          const file = allFiles[i]!;
          if (!file.startsWith(prefix)) break;
          if (matchesPrefixGlob(file, prefix)) {
            hits += 1;
            if (!byFile.has(file)) byFile.set(file, item);
          }
        }
      } else {
        for (const file of allFiles) {
          if (matchesPrefixGlob(file, prefix)) {
            hits += 1;
            if (!byFile.has(file)) byFile.set(file, item);
          }
        }
      }
    } else {
      for (const file of allFiles) {
        if (matchesGlob(file, item.pattern)) {
          hits += 1;
          if (!byFile.has(file)) byFile.set(file, item);
        }
      }
    }
    if (hits === 0) unmatched.push(item.pattern);
  }
  return { byFile, unmatched };
}

export function materializeUnitFromPartition(
  spec: Spec,
  source: Source,
  partition: UnitPartition,
  candidateFiles: readonly string[],
  problems: string[],
  knownFileSet?: ReadonlySet<string>,
): Unit {
  const sources = expandUnitScopes(candidateFiles, partition.sourceScopes, knownFileSet);
  if (!sources.length) {
    problems.push(`Unit ${partition.id} sourceScopes matched zero source files`);
  }
  const sourceLines = computeUnitSourceLines(sources, partition.sourceRanges, source.lines);
  const oversized = isOversizedUnit(spec.budgets, {
    atomicReason: partition.atomicReason,
    sources,
    sourceLines,
  });
  let planState: PlanState;
  if (partition.tasks?.length) {
    if (oversized) {
      problems.push(
        `Oversized unit ${partition.id} (${sources.length} files, ${sourceLines} lines) cannot include inline tasks; omit tasks to split first`,
      );
      planState = 'coarse';
    } else {
      planState = 'planned';
    }
  } else {
    planState = oversized ? 'coarse' : 'leaf';
  }
  return {
    id: partition.id,
    root: partition.root,
    contract: partition.contract,
    dependsOn: [...partition.dependsOn],
    ...(partition.packageName ? { packageName: partition.packageName } : {}),
    sources,
    ...(partition.sourceRanges ? { sourceRanges: [...partition.sourceRanges] } : {}),
    sourceLines,
    planState,
    ...(partition.atomicReason ? { atomicReason: partition.atomicReason } : {}),
    tasks: partition.tasks ? [...partition.tasks] : [],
  };
}

export async function validateUnitTasks(
  spec: Spec,
  source: Source,
  plan: Plan,
  unit: Unit,
  input: UnitTaskPlan,
): Promise<UnitTaskPlan> {
  const parsed = unitTaskPlanSchema.parse(input);
  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  const existingIds = new Set<string>();
  for (const otherUnit of plan.units) {
    existingIds.add(otherUnit.id);
    if (otherUnit.id === unit.id) continue;
    for (const task of otherUnit.tasks) existingIds.add(task.id);
  }
  const localTaskIds = assertUnique(parsed.tasks.map(t => t.id), `task ID in unit ${unit.id}`, problems);
  for (const taskId of localTaskIds) {
    if (existingIds.has(taskId)) {
      problems.push(`Duplicate work ID: ${taskId}`);
    }
  }

  checkUnitTaskDagAndPaths(spec, unit, parsed.tasks, problems);

  const unitSourceSet = new Set(unit.sources);
  const unitRangesByFile = new Map<string, SourceRange[]>();
  for (const range of unit.sourceRanges ?? []) {
    const list = unitRangesByFile.get(range.path);
    if (list) list.push(range);
    else unitRangesByFile.set(range.path, [range]);
  }

  const otherUnits = plan.units.filter(candidate => candidate.id !== unit.id);
  const otherOwnedFiles = new Set(otherUnits.flatMap(other => other.sources));

  const skippedFiles = new Set<string>();
  for (const skipped of parsed.skippedSources) {
    if (!unitSourceSet.has(skipped.path)) {
      problems.push(`Skipped source ${skipped.path} is not owned by unit ${unit.id}`);
      continue;
    }
    if (skippedFiles.has(skipped.path)) {
      problems.push(`Duplicate skipped source in unit ${unit.id}: ${skipped.path}`);
      continue;
    }
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    if (unitRangesByFile.has(skipped.path) || otherOwnedFiles.has(skipped.path)) {
      problems.push(
        `Shared/sliced file ${skipped.path} in unit ${unit.id} cannot be skipped as a whole file; use skippedSymbols`,
      );
      continue;
    }
    skippedFiles.add(skipped.path);
  }

  const skippedSymsByFile = validateSkippedSymbolsInScope({
    skippedSymbols: parsed.skippedSymbols,
    allowedFiles: unitSourceSet,
    unknownFileMessage: filePath => `Skipped symbol file ${filePath} is not owned by unit ${unit.id}`,
    skippedFiles,
    entryPoints,
    fileLines: source.lines,
    restrictedOwnedRanges: unitRangesByFile.size ? unitRangesByFile : undefined,
    rangeExceedsMessage: sym => `Skipped symbol ${sym.name} in ${sym.path} exceeds unit ${unit.id} sourceRanges`,
    problems,
  });

  const assignedFiles = new Set<string>();
  const taskRangesByFile = new Map<string, SourceRange[]>();
  const filesNeedingSymbolCheck = new Set<string>([...unitRangesByFile.keys(), ...skippedSymsByFile.keys()]);

  for (const task of parsed.tasks) {
    const taskSourceSet = new Set(task.sources);
    const localRangesByFile = new Map<string, SourceRange[]>();
    for (const range of task.ranges ?? []) {
      if (!taskSourceSet.has(range.path)) {
        problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        continue;
      }
      const maxLine = source.lines.get(range.path);
      if (maxLine !== undefined && range.end > maxLine) {
        problems.push(`Range in task ${task.id} exceeds line count (${maxLine}) of ${range.path}`);
      }
      const ownedRanges = unitRangesByFile.get(range.path);
      if (ownedRanges?.length && !rangesContainSpan(ownedRanges, range.start, range.end)) {
        problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceRanges`);
      }
      const list = localRangesByFile.get(range.path);
      if (list) list.push(range);
      else localRangesByFile.set(range.path, [range]);
      filesNeedingSymbolCheck.add(range.path);
    }

    for (const file of task.sources) {
      if (!unitSourceSet.has(file)) {
        problems.push(`Source ${file} in task ${task.id} is not owned by unit ${unit.id}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
        continue;
      }
      assignedFiles.add(file);
      const maxLine = source.lines.get(file) ?? 0;
      const ownedRanges = unitRangesByFile.get(file);
      const explicitForFile = localRangesByFile.get(file);
      if (task.ranges?.length && !explicitForFile && maxLine > 0) {
        problems.push(`Task ${task.id} specifies ranges but omits range for source ${file}`);
      }
      if (ownedRanges?.length && !explicitForFile && maxLine > 0) {
        problems.push(`Task ${task.id} must specify ranges for sliced source ${file}`);
      }
      const effective = explicitForFile
        ?? (maxLine > 0 ? [{ path: file, start: 1, end: maxLine }] : []);
      const bucket = taskRangesByFile.get(file);
      if (bucket) {
        for (const range of effective) bucket.push(range);
      } else {
        taskRangesByFile.set(file, [...effective]);
      }
    }
  }

  const uncoveredFiles = unit.sources.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncoveredFiles.length) {
    problems.push(`Unit ${unit.id} has uncovered source files: ${uncoveredFiles.join(', ')}`);
  }

  await validateInboundRefsForSkips({
    subjectLabel: `Unit ${unit.id}`,
    otherUnits,
    skippedFiles,
    skippedSymsByFile,
    existingSkippedFiles: new Set(plan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: plan.skippedSymbols,
    source,
    problems,
  });

  const checkableFiles = [...filesNeedingSymbolCheck]
    .filter(file => unitSourceSet.has(file) && !skippedFiles.has(file))
    .sort(compareText);
  if (checkableFiles.length) {
    const declsByFile = await source.declarationsFor(checkableFiles);
    for (const file of checkableFiles) {
      validateLeafCoverageInRanges({
        declarations: declsByFile.get(file) ?? [],
        ownerRangeSets: [taskRangesByFile.get(file) ?? []],
        skippedSymbols: skippedSymsByFile.get(file) ?? [],
        restrictedRanges: unitRangesByFile.get(file),
        bothMessage: leaf =>
          `Symbol ${leaf.name} in ${file}:${leaf.startLine}-${leaf.endLine} is both covered by tasks and listed in skippedSymbols`,
        uncoveredMessage: leaf =>
          `Unit ${unit.id} tasks do not cover symbol ${leaf.name} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`,
        problems,
      });
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return parsed;
}

export async function validateUnitPartition(
  spec: Spec,
  source: Source,
  input: ArchitecturePlan,
): Promise<Plan> {
  const parsed = architecturePlanSchema.parse(input);
  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  assertUnique(parsed.units.map(unit => unit.id), 'unit ID', problems);
  const roots: string[] = [];
  for (const unit of parsed.units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
  }

  try {
    planDag({ nodes: parsed.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const allFileSet = new Set(source.files);
  const units = parsed.units.map(partition =>
    materializeUnitFromPartition(spec, source, partition, source.files, problems, allFileSet),
  );

  const { byFile: skippedByFile, unmatched } = expandSkippedScopes(source.files, parsed.skippedScopes, allFileSet);
  for (const pattern of unmatched) {
    problems.push(`Skipped scope matched zero source files: ${pattern}`);
  }
  for (const file of skippedByFile.keys()) {
    if (entryPoints.has(file)) {
      problems.push(`Entry point cannot be skipped: ${file}`);
    }
  }

  const assignedFiles = new Set<string>();
  for (const unit of units) {
    for (const file of unit.sources) {
      if (skippedByFile.has(file)) {
        problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
        continue;
      }
      assignedFiles.add(file);
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedByFile.has(file));
  if (uncovered.length) {
    problems.push(rollupUncoveredFiles(uncovered));
  }

  const skippedFileSet = new Set(skippedByFile.keys());
  const preloadedDecls = await validateSharedFileSymbolCoverage({
    units,
    skippedSymbols: parsed.skippedSymbols,
    source,
    entryPoints,
    skippedFiles: skippedFileSet,
    problems,
  });

  if (!problems.length) {
    await validateCrossUnitEdges({
      units,
      dependencyBreaks: parsed.dependencyBreaks,
      skippedFiles: skippedFileSet,
      skippedSymbols: parsed.skippedSymbols,
      source,
      preloadedDecls,
      problems,
    });
  }

  const skippedSources: SkippedSource[] = [...skippedByFile.entries()]
    .map(([file, scope]) => ({ path: file, reason: scope.reason }))
    .sort((a, b) => compareText(a.path, b.path));

  const plan: Plan = {
    architecture: parsed.architecture,
    units,
    skippedSources,
    skippedSymbols: [...parsed.skippedSymbols],
    dependencyBreaks: [...parsed.dependencyBreaks],
  };

  if (!problems.length) {
    for (const unit of plan.units) {
      if (unit.planState === 'planned' && unit.tasks.length > 0) {
        try {
          await validateUnitTasks(spec, source, plan, unit, {
            tasks: unit.tasks,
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
  return plan;
}

export async function validate(spec: Spec, source: Source, input: Plan): Promise<Plan> {
  const parsed = planSchema.parse(input);
  const plan: Plan = {
    ...parsed,
    units: parsed.units.map(unit => {
      const sources = unit.sources.length
        ? [...new Set(unit.sources)].sort(compareText)
        : [...new Set(unit.tasks.flatMap(task => task.sources))].sort(compareText);
      const sourceLines = computeUnitSourceLines(sources, unit.sourceRanges, source.lines);
      const planState: PlanState = unit.tasks.length > 0 ? 'planned' : unit.planState;
      return { ...unit, sources, sourceLines, planState };
    }),
  };

  const problems: string[] = [];
  const entryPoints = new Set(spec.source.entryPoints);

  assertUnique(
    plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]),
    'work ID',
    problems,
  );

  const roots: string[] = [];
  for (const unit of plan.units) {
    if (roots.some(other => pathsOverlap(unit.root, other))) {
      problems.push(`Overlapping unit root: ${unit.root}`);
    }
    roots.push(unit.root);
    assertUnique(unit.dependsOn, `dependency in unit ${unit.id}`, problems);
    if (unit.planState === 'planned' && unit.tasks.length === 0) {
      problems.push(`Unit ${unit.id} is marked planned but has zero tasks`);
    }
    if (unit.tasks.length) checkUnitTaskDagAndPaths(spec, unit, unit.tasks, problems);
  }

  try {
    planDag({ nodes: plan.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }

  const knownFiles = new Set(source.files);
  const skippedFiles = new Set<string>();
  for (const skipped of plan.skippedSources) {
    if (!knownFiles.has(skipped.path)) {
      problems.push(`Unknown skipped source: ${skipped.path}`);
      continue;
    }
    if (skippedFiles.has(skipped.path)) {
      problems.push(`Duplicate skipped source: ${skipped.path}`);
      continue;
    }
    if (entryPoints.has(skipped.path)) {
      problems.push(`Entry point cannot be skipped: ${skipped.path}`);
    }
    skippedFiles.add(skipped.path);
  }

  const assignedFiles = new Set<string>();
  for (const unit of plan.units) {
    const unitSourceSet = new Set(unit.sources);
    const taskCoveredFiles = new Set<string>();
    for (const file of unit.sources) {
      if (!knownFiles.has(file)) {
        problems.push(`Unknown source in unit ${unit.id}: ${file}`);
        continue;
      }
      if (skippedFiles.has(file)) {
        if (unit.planState !== 'planned' || unit.tasks.some(task => task.sources.includes(file))) {
          problems.push(`Source ${file} is both skipped and assigned to unit ${unit.id}`);
          continue;
        }
        continue;
      }
      assignedFiles.add(file);
    }
    const unitRangesByFile = new Map<string, SourceRange[]>();
    for (const range of unit.sourceRanges ?? []) {
      const list = unitRangesByFile.get(range.path);
      if (list) list.push(range);
      else unitRangesByFile.set(range.path, [range]);
    }
    for (const task of unit.tasks) {
      const taskSources = new Set(task.sources);
      for (const file of task.sources) {
        if (!knownFiles.has(file)) {
          problems.push(`Unknown source in task ${task.id}: ${file}`);
          continue;
        }
        if (!unitSourceSet.has(file)) {
          problems.push(`Source ${file} in task ${task.id} is not owned by unit ${unit.id}`);
          continue;
        }
        if (skippedFiles.has(file)) {
          problems.push(`Source ${file} is both skipped and assigned to task ${task.id}`);
          continue;
        }
        assignedFiles.add(file);
        taskCoveredFiles.add(file);
      }
      for (const range of task.ranges ?? []) {
        if (!taskSources.has(range.path)) {
          problems.push(`Range in task ${task.id} references unassigned source ${range.path}`);
        }
        const totalLines = source.lines.get(range.path);
        if (totalLines !== undefined && range.end > totalLines) {
          problems.push(`Range in task ${task.id} exceeds line count (${totalLines}) of ${range.path}`);
        }
        const ownedRanges = unitRangesByFile.get(range.path);
        if (ownedRanges?.length && !rangesContainSpan(ownedRanges, range.start, range.end)) {
          problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceRanges`);
        }
      }
    }
    if (unit.tasks.length > 0) {
      const missingInTasks = unit.sources.filter(file => !skippedFiles.has(file) && !taskCoveredFiles.has(file));
      if (missingInTasks.length) {
        problems.push(`Unit ${unit.id} has uncovered source files: ${missingInTasks.join(', ')}`);
      }
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(rollupUncoveredFiles(uncovered));
  }

  const effectiveUnits = plan.units.map(unit => {
    if (!unit.tasks.length) return unit;
    const taskSources = [...new Set(unit.tasks.flatMap(task => task.sources))].sort(compareText);
    const ranges: SourceRange[] = [];
    let hasAnyTaskRange = false;
    for (const file of taskSources) {
      const explicit: SourceRange[] = [];
      let hasWholeTask = false;
      for (const task of unit.tasks) {
        if (!task.sources.includes(file)) continue;
        const matched = (task.ranges ?? []).filter(r => r.path === file);
        if (matched.length) {
          hasAnyTaskRange = true;
          for (const r of matched) explicit.push(r);
        } else {
          hasWholeTask = true;
        }
      }
      if (hasWholeTask) {
        const count = source.lines.get(file) ?? 0;
        if (count > 0) ranges.push({ path: file, start: 1, end: count });
      } else {
        for (const r of explicit) ranges.push(r);
      }
    }
    return {
      ...unit,
      sources: taskSources,
      sourceRanges: hasAnyTaskRange || unit.sourceRanges?.length ? ranges : undefined,
    };
  });

  const preloadedDecls = await validateSharedFileSymbolCoverage({
    units: effectiveUnits,
    skippedSymbols: plan.skippedSymbols,
    source,
    entryPoints,
    skippedFiles,
    problems,
  });

  if (!problems.length) {
    await validateCrossUnitEdges({
      units: effectiveUnits,
      dependencyBreaks: plan.dependencyBreaks,
      skippedFiles,
      skippedSymbols: plan.skippedSymbols,
      source,
      preloadedDecls,
      problems,
    });
  }

  if (!problems.length) {
    for (const unit of plan.units) {
      if (!unit.tasks.length) continue;
      const hasRanges = Boolean(unit.sourceRanges?.length) || unit.tasks.some(t => Boolean(t.ranges?.length));
      if (!hasRanges) continue;
      const unitSourceSet = new Set(unit.sources);
      const unitSkippedSources = plan.skippedSources.filter(s => unitSourceSet.has(s.path));
      const unitSkippedSymbols = plan.skippedSymbols.filter(s => unitSourceSet.has(s.path));
      const effectiveSkippedSymbols = unit.sourceRanges?.length
        ? unitSkippedSymbols.filter(sym => {
            const ranges = unit.sourceRanges!.filter(r => r.path === sym.path);
            return !ranges.length || rangesContainSpan(ranges, sym.startLine, sym.endLine);
          })
        : unitSkippedSymbols;
      try {
        await validateUnitTasks(spec, source, plan, unit, {
          tasks: unit.tasks,
          skippedSources: unitSkippedSources,
          skippedSymbols: effectiveSkippedSymbols,
        });
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }

  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return plan;
}

function dependencyBreakKey(item: Pick<DependencyBreak, 'fromUnit' | 'toUnit'>): string {
  return `${item.fromUnit}->${item.toUnit}`;
}

export function mergePlanPatch(current: Plan, patch: PlanPatch): Plan {
  const next = structuredClone(current);
  if (patch.architecture) next.architecture = patch.architecture;

  const removed = new Set(patch.removeUnits);
  for (const unitId of removed) {
    if (!next.units.some(unit => unit.id === unitId)) {
      throw new Error(`Cannot remove unknown unit: ${unitId}`);
    }
  }
  for (const replacement of patch.units) {
    if (removed.has(replacement.id)) {
      throw new Error(`Unit cannot be both removed and updated: ${replacement.id}`);
    }
  }
  next.units = next.units.filter(unit => !removed.has(unit.id));

  for (const replacement of patch.units) {
    const index = next.units.findIndex(unit => unit.id === replacement.id);
    const prev = index >= 0 ? next.units[index] : undefined;
    const sources = replacement.sources?.length
      ? [...new Set(replacement.sources)].sort(compareText)
      : replacement.tasks.length
        ? [...new Set(replacement.tasks.flatMap(t => t.sources))].sort(compareText)
        : prev
          ? [...prev.sources]
          : [];
    const nextPlanState: PlanState = replacement.tasks.length > 0 ? 'planned' : 'leaf';
    const normalized: Unit = {
      id: replacement.id,
      root: replacement.root,
      contract: replacement.contract,
      dependsOn: [...replacement.dependsOn],
      tasks: structuredClone(replacement.tasks),
      ...(replacement.packageName ? { packageName: replacement.packageName } : {}),
      sources,
      ...(replacement.sourceRanges ? { sourceRanges: structuredClone(replacement.sourceRanges) } : {}),
      sourceLines: prev?.sourceLines ?? 0,
      planState: nextPlanState,
      ...(replacement.atomicReason ? { atomicReason: replacement.atomicReason } : {}),
    };
    if (index >= 0) next.units[index] = normalized;
    else next.units.push(normalized);
  }

  const skippedByPath = new Map(next.skippedSources.map(item => [item.path, item]));
  const removedSkipped = new Set(patch.removeSkippedSources);
  for (const removedPath of removedSkipped) {
    if (!skippedByPath.has(removedPath)) {
      throw new Error(`Cannot remove unknown skipped source: ${removedPath}`);
    }
  }
  for (const item of patch.skippedSources) {
    if (removedSkipped.has(item.path)) {
      throw new Error(`Skipped source cannot be both removed and updated: ${item.path}`);
    }
  }
  for (const removedPath of removedSkipped) {
    skippedByPath.delete(removedPath);
  }
  for (const item of patch.skippedSources) {
    skippedByPath.set(item.path, item);
  }
  next.skippedSources = [...skippedByPath.values()].sort((a, b) => compareText(a.path, b.path));

  const skippedSymByKey = new Map(next.skippedSymbols.map(item => [skippedSymbolKey(item), item]));
  const removedSymKeys = new Set<string>();
  for (const target of patch.removeSkippedSymbols) {
    const key = skippedSymbolKey(target);
    if (!skippedSymByKey.has(key)) {
      throw new Error(
        `Cannot remove unknown skipped symbol: ${target.path}:${target.name}:${target.startLine}-${target.endLine}`,
      );
    }
    removedSymKeys.add(key);
  }
  for (const item of patch.skippedSymbols) {
    const key = skippedSymbolKey(item);
    if (removedSymKeys.has(key)) {
      throw new Error(
        `Skipped symbol cannot be both removed and updated: ${item.path}:${item.name}:${item.startLine}-${item.endLine}`,
      );
    }
  }
  for (const key of removedSymKeys) {
    skippedSymByKey.delete(key);
  }
  for (const item of patch.skippedSymbols) {
    skippedSymByKey.set(skippedSymbolKey(item), item);
  }
  next.skippedSymbols = deduplicateSkippedSymbols([...skippedSymByKey.values()]);

  const breakByKey = new Map(next.dependencyBreaks.map(item => [dependencyBreakKey(item), item]));
  const removedBreakKeys = new Set<string>();
  for (const target of patch.removeDependencyBreaks) {
    const key = dependencyBreakKey(target);
    if (!breakByKey.has(key)) {
      throw new Error(`Cannot remove unknown dependencyBreak: ${key}`);
    }
    removedBreakKeys.add(key);
  }
  for (const item of patch.dependencyBreaks) {
    const key = dependencyBreakKey(item);
    if (removedBreakKeys.has(key)) {
      throw new Error(`Dependency break cannot be both removed and updated: ${key}`);
    }
  }
  for (const key of removedBreakKeys) {
    breakByKey.delete(key);
  }
  if (removed.size) {
    for (const [key, item] of breakByKey) {
      if (removed.has(item.fromUnit) || removed.has(item.toUnit)) {
        breakByKey.delete(key);
      }
    }
  }
  for (const item of patch.dependencyBreaks) {
    breakByKey.set(dependencyBreakKey(item), item);
  }
  next.dependencyBreaks = [...breakByKey.values()].sort((a, b) =>
    compareText(a.fromUnit, b.fromUnit) || compareText(a.toUnit, b.toUnit),
  );

  return next;
}
