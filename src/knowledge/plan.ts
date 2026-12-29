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
  type SourceDeclaration,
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
  leafDeclarations,
  rangesContainSpan,
  resolveSymbolSelector,
  resolveUnitOwnedLeafIds,
  resolveUnitSymbolRanges,
  rollupUncoveredFiles,
  validateCrossUnitEdges,
  validateInboundRefsForSkips,
  validateSharedFileSymbolCoverage,
  validateSkippedSymbolsInScope,
} from './plan-audit.ts';

const GLOB_META = /[*?[{!]/;

interface CompiledPatternSet {
  readonly literals: Set<string>;
  readonly prefixes: string[];
  readonly globs: string[];
}

export interface MergePlanPatchOptions {
  readonly allFiles?: readonly string[];
  readonly fileLines?: ReadonlyMap<string, number>;
  readonly budgets?: Pick<Spec['budgets'], 'maxUnitFiles' | 'maxUnitLines'>;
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
  declsByFile?: ReadonlyMap<string, readonly SourceDeclaration[]>,
): Unit {
  const sources = expandUnitScopes(candidateFiles, partition.sourceScopes, knownFileSet);
  if (!sources.length) {
    problems.push(`Unit ${partition.id} sourceScopes matched zero source files`);
  }
  const resolvedRanges = partition.sourceSymbols?.length && declsByFile
    ? resolveUnitSymbolRanges(declsByFile, partition.sourceSymbols)
    : undefined;
  const sourceLines = computeUnitSourceLines(sources, resolvedRanges, source.lines);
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
    ...(partition.sourceSymbols
      ? { sourceSymbols: partition.sourceSymbols.map(s => ({ path: s.path, symbols: [...s.symbols] })) }
      : {}),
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
  const otherUnits = plan.units.filter(candidate => candidate.id !== unit.id);
  const otherOwnedFiles = new Set(otherUnits.flatMap(other => other.sources));
  const unitSlicedFiles = new Set((unit.sourceSymbols ?? []).map(sel => sel.path));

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
    if (unitSlicedFiles.has(skipped.path) || otherOwnedFiles.has(skipped.path)) {
      problems.push(
        `Shared/sliced file ${skipped.path} in unit ${unit.id} cannot be skipped as a whole file; use skippedSymbols`,
      );
      continue;
    }
    skippedFiles.add(skipped.path);
  }

  const filesNeedingDecls = new Set<string>(unitSlicedFiles);
  for (const sym of parsed.skippedSymbols) {
    if (unitSourceSet.has(sym.path)) filesNeedingDecls.add(sym.path);
  }
  for (const task of parsed.tasks) {
    for (const range of task.ranges ?? []) {
      if (unitSourceSet.has(range.path)) filesNeedingDecls.add(range.path);
    }
  }

  const declsByFile = filesNeedingDecls.size
    ? await source.declarationsFor([...filesNeedingDecls].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const unitOwnedLeafIdsByFile = resolveUnitOwnedLeafIds(declsByFile, unit.sourceSymbols);
  const unitRangesByFile = new Map<string, SourceRange[]>();
  for (const range of resolveUnitSymbolRanges(declsByFile, unit.sourceSymbols)) {
    const list = unitRangesByFile.get(range.path);
    if (list) list.push(range);
    else unitRangesByFile.set(range.path, [range]);
  }

  const { skippedByFile: skippedSymsByFile, skippedLeafIdsByFile } = validateSkippedSymbolsInScope({
    skippedSymbols: parsed.skippedSymbols,
    allowedFiles: unitSourceSet,
    unknownFileMessage: filePath => `Skipped symbol file ${filePath} is not owned by unit ${unit.id}`,
    skippedFiles,
    entryPoints,
    declsByFile,
    restrictedOwnedLeafIds: unitOwnedLeafIdsByFile.size ? unitOwnedLeafIdsByFile : undefined,
    exceedsMessage: sym => `Skipped symbol ${sym.symbol} in ${sym.path} exceeds unit ${unit.id} sourceSymbols`,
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
        problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceSymbols`);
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
      if (task.ranges?.length && !explicitForFile && !ownedRanges?.length && maxLine > 0) {
        problems.push(`Task ${task.id} specifies ranges but omits range for source ${file}`);
      }
      const effective = explicitForFile
        ?? (ownedRanges?.length ? ownedRanges : maxLine > 0 ? [{ path: file, start: 1, end: maxLine }] : []);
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
    skippedSymbols: parsed.skippedSymbols,
    existingSkippedFiles: new Set(plan.skippedSources.map(item => item.path)),
    existingSkippedSymbols: plan.skippedSymbols,
    source,
    problems,
  });

  const checkableFiles = [...filesNeedingSymbolCheck]
    .filter(file => unitSourceSet.has(file) && !skippedFiles.has(file))
    .sort(compareText);
  if (checkableFiles.length) {
    const missing = checkableFiles.filter(file => !declsByFile.has(file));
    const extra = missing.length
      ? await source.declarationsFor(missing)
      : new Map<string, readonly SourceDeclaration[]>();
    const fullDecls = extra.size
      ? new Map<string, readonly SourceDeclaration[]>([...declsByFile, ...extra])
      : declsByFile;
    for (const file of checkableFiles) {
      const allLeaves = leafDeclarations(fullDecls.get(file) ?? []);
      const ownedIds = unitOwnedLeafIdsByFile.get(file);
      const targetLeaves = ownedIds ? allLeaves.filter(leaf => ownedIds.has(leaf.id)) : allLeaves;
      const coveredRanges = taskRangesByFile.get(file) ?? [];
      const skippedIds = skippedLeafIdsByFile.get(file) ?? new Set<string>();
      for (const leaf of targetLeaves) {
        const covered = rangesContainSpan(coveredRanges, leaf.startLine, leaf.endLine);
        const skipped = skippedIds.has(leaf.id);
        const label = leaf.qualifiedName ?? leaf.name;
        if (covered && skipped) {
          problems.push(
            `Symbol ${label} in ${file}:${leaf.startLine}-${leaf.endLine} is both covered by tasks and listed in skippedSymbols`,
          );
        } else if (!covered && !skipped) {
          problems.push(
            `Unit ${unit.id} tasks do not cover symbol ${label} (${leaf.kind}) in ${file}:${leaf.startLine}-${leaf.endLine}`,
          );
        }
      }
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
  const symbolFiles = new Set<string>();
  for (const partition of parsed.units) {
    for (const sel of partition.sourceSymbols ?? []) {
      if (allFileSet.has(sel.path)) symbolFiles.add(sel.path);
    }
  }
  const symbolDecls = symbolFiles.size
    ? await source.declarationsFor([...symbolFiles].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const units = parsed.units.map(partition =>
    materializeUnitFromPartition(spec, source, partition, source.files, problems, allFileSet, symbolDecls),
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
  const knownFiles = new Set(source.files);

  const initialSymbolFiles = new Set<string>();
  for (const unit of parsed.units) {
    for (const sel of unit.sourceSymbols ?? []) {
      if (knownFiles.has(sel.path)) initialSymbolFiles.add(sel.path);
    }
  }
  const initialSymbolDecls = initialSymbolFiles.size
    ? await source.declarationsFor([...initialSymbolFiles].sort(compareText))
    : new Map<string, readonly SourceDeclaration[]>();

  const plan: Plan = {
    ...parsed,
    units: parsed.units.map(unit => {
      const sources = unit.sources.length
        ? [...new Set(unit.sources)].sort(compareText)
        : [...new Set(unit.tasks.flatMap(task => task.sources))].sort(compareText);
      const resolvedRanges = unit.sourceSymbols?.length
        ? resolveUnitSymbolRanges(initialSymbolDecls, unit.sourceSymbols)
        : undefined;
      const sourceLines = computeUnitSourceLines(sources, resolvedRanges, source.lines);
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
  const effectiveTaskRangesByUnit = new Map<string, Map<string, SourceRange[]>>();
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
    for (const range of resolveUnitSymbolRanges(initialSymbolDecls, unit.sourceSymbols)) {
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
          problems.push(`Range in task ${task.id} for ${range.path} exceeds unit ${unit.id} sourceSymbols`);
        }
      }
    }
    if (unit.tasks.length > 0) {
      const missingInTasks = unit.sources.filter(file => !skippedFiles.has(file) && !taskCoveredFiles.has(file));
      if (missingInTasks.length) {
        problems.push(`Unit ${unit.id} has uncovered source files: ${missingInTasks.join(', ')}`);
      }
      const perFile = new Map<string, SourceRange[]>();
      for (const file of taskCoveredFiles) {
        const explicit: SourceRange[] = [];
        let hasWholeTask = false;
        for (const task of unit.tasks) {
          if (!task.sources.includes(file)) continue;
          const matched = (task.ranges ?? []).filter(r => r.path === file);
          if (matched.length) {
            for (const r of matched) explicit.push(r);
          } else {
            hasWholeTask = true;
          }
        }
        if (explicit.length && !hasWholeTask) {
          perFile.set(file, explicit);
        }
      }
      if (perFile.size) effectiveTaskRangesByUnit.set(unit.id, perFile);
    }
  }

  const uncovered = source.files.filter(file => !assignedFiles.has(file) && !skippedFiles.has(file));
  if (uncovered.length) {
    problems.push(rollupUncoveredFiles(uncovered));
  }

  const effectiveUnits = plan.units.map(unit => {
    if (!unit.tasks.length) return unit;
    const taskSources = [...new Set(unit.tasks.flatMap(task => task.sources))].sort(compareText);
    return { ...unit, sources: taskSources };
  });

  const preloadedDecls = await validateSharedFileSymbolCoverage({
    units: effectiveUnits,
    skippedSymbols: plan.skippedSymbols,
    source,
    entryPoints,
    skippedFiles,
    effectiveTaskRangesByUnit: effectiveTaskRangesByUnit.size ? effectiveTaskRangesByUnit : undefined,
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
      const unitSourceSet = new Set(unit.sources);
      const hasTaskRanges = unit.tasks.some(t => Boolean(t.ranges?.length));
      const hasSkippedSym = plan.skippedSymbols.some(s => unitSourceSet.has(s.path));
      if (!unit.sourceSymbols?.length && !hasTaskRanges && !hasSkippedSym) continue;
      const unitSkippedSources = plan.skippedSources.filter(s => unitSourceSet.has(s.path));
      const unitSkippedSymbols = plan.skippedSymbols.filter(s => unitSourceSet.has(s.path));
      const unitOwnedLeafIds = resolveUnitOwnedLeafIds(preloadedDecls, unit.sourceSymbols);
      const effectiveSkippedSymbols = unitOwnedLeafIds.size
        ? unitSkippedSymbols.filter(sym => {
            const ownedIds = unitOwnedLeafIds.get(sym.path);
            if (!ownedIds) return true;
            const resolved = resolveSymbolSelector(preloadedDecls.get(sym.path) ?? [], sym.symbol);
            return resolved.ok && resolved.leaves.every(leaf => ownedIds.has(leaf.id));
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

export function mergePlanPatch(current: Plan, patch: PlanPatch, options?: MergePlanPatchOptions): Plan {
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
    let sources: string[];
    if (replacement.sourceScopes?.length) {
      if (!options?.allFiles) {
        throw new Error(`Unit ${replacement.id} uses sourceScopes but source file list was not provided`);
      }
      const expanded = expandUnitScopes(options.allFiles, replacement.sourceScopes);
      if (!expanded.length) {
        throw new Error(`Unit ${replacement.id} sourceScopes matched zero source files`);
      }
      sources = replacement.sources?.length
        ? [...new Set([...expanded, ...replacement.sources])].sort(compareText)
        : expanded;
    } else if (replacement.sources?.length) {
      sources = [...new Set(replacement.sources)].sort(compareText);
    } else if (replacement.tasks.length) {
      sources = [...new Set(replacement.tasks.flatMap(t => t.sources))].sort(compareText);
    } else if (prev) {
      sources = [...prev.sources];
    } else {
      sources = [];
    }

    const sourceLines = options?.fileLines
      ? computeUnitSourceLines(sources, undefined, options.fileLines)
      : (prev?.sourceLines ?? 0);
    const nextPlanState: PlanState = replacement.tasks.length > 0
      ? 'planned'
      : options?.budgets && isOversizedUnit(options.budgets, {
          atomicReason: replacement.atomicReason,
          sources,
          sourceLines,
        })
        ? 'coarse'
        : 'leaf';
    const normalized: Unit = {
      id: replacement.id,
      root: replacement.root,
      contract: replacement.contract,
      dependsOn: [...replacement.dependsOn],
      tasks: structuredClone(replacement.tasks),
      ...(replacement.packageName ? { packageName: replacement.packageName } : {}),
      sources,
      ...(replacement.sourceSymbols ? { sourceSymbols: structuredClone(replacement.sourceSymbols) } : {}),
      sourceLines,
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
      throw new Error(`Cannot remove unknown skipped symbol: ${target.path}:${target.symbol}`);
    }
    removedSymKeys.add(key);
  }
  for (const item of patch.skippedSymbols) {
    const key = skippedSymbolKey(item);
    if (removedSymKeys.has(key)) {
      throw new Error(`Skipped symbol cannot be both removed and updated: ${item.path}:${item.symbol}`);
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
