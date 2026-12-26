import { createHash } from 'node:crypto';
import { planDag } from '@cadre-dev/framework/flow';
import { proposal, type Plan, type PlanPatch, type Source, type SourceRange, type Task, type Unit } from '../contracts.ts';
import { isBuildArtifact, isTestPath, language } from '../languages/index.ts';
import type { Spec } from '../spec.ts';

export interface IndexedSymbol {
  id: string;
  name: string;
  kind: string;
  signature: string | null;
  startLine: number;
  endLine: number;
}

export interface Evidence {
  lines: Map<string, number>;
  declarations: Map<string, IndexedSymbol[]>;
  edges: { from: string; to: string | null; kind: string; name: string; line: number }[];
}

export function symbolId(file: string, symbol: Pick<IndexedSymbol, 'kind' | 'name' | 'signature' | 'startLine'>) {
  return createHash('sha256')
    .update(JSON.stringify([file, symbol.kind, symbol.name, symbol.signature ?? '', symbol.startLine]))
    .digest('hex').slice(0, 12);
}

export function remainderRanges(size: number, symbols: readonly IndexedSymbol[]): { start: number; end: number }[] {
  if (size <= 0) return [];
  const intervals = symbols
    .map(symbol => ({ start: Math.max(1, symbol.startLine), end: Math.min(size, symbol.endLine) }))
    .filter(interval => interval.end >= interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const interval of intervals) {
    const prior = merged.at(-1);
    if (prior && interval.start <= prior.end + 1) prior.end = Math.max(prior.end, interval.end);
    else merged.push({ ...interval });
  }
  const remainder: { start: number; end: number }[] = [];
  let cursor = 1;
  for (const interval of merged) {
    if (interval.start > cursor) remainder.push({ start: cursor, end: interval.start - 1 });
    cursor = Math.max(cursor, interval.end + 1);
  }
  if (cursor <= size) remainder.push({ start: cursor, end: size });
  return remainder;
}

export function seamId(edge: Pick<Evidence['edges'][number], 'from' | 'to' | 'kind' | 'name'>) {
  return createHash('sha256').update(JSON.stringify([edge.from, edge.to, edge.kind, edge.name])).digest('hex').slice(0, 12);
}

function retiredSourceKey(file: string, symId?: string) {
  return symId === undefined ? file : `${file}:${symId}`;
}

export function retiredSourceObligationId(file: string, symId?: string) {
  const key = symId === undefined ? file : JSON.stringify([file, symId]);
  return `retired-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function retiredSourceDescription(file: string, reason: string, symId?: string) {
  return symId === undefined
    ? `Verify retired source ${file} is intentionally omitted without dead shims: ${reason}`
    : `Verify retired symbol ${symId} in ${file} is intentionally omitted without dead shims: ${reason}`;
}

function unique(values: string[], label: string, problems: string[]): Set<string> {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) problems.push(`Duplicate ${label}: ${value}`);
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

function disjoint(paths: string[], label: string, problems: string[]) {
  const seen: string[] = [];
  for (const path of paths) {
    if (seen.some(other => overlap(path, other))) problems.push(`Overlapping ${label}: ${path}`);
    seen.push(path);
  }
}

function checkScopes(unit: Unit, problems: string[]) {
  let dag: ReturnType<typeof planDag>;
  try {
    dag = planDag({ nodes: unit.tasks, label: `Tasks in ${unit.id}` });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
    return;
  }
  for (const file of unit.tasks.flatMap(task => task.paths)) {
    if (!contains(unit.root, file)) problems.push(`Path outside unit ${unit.id}: ${file}`);
  }
  const owners: Task[] = [];
  for (const task of unit.tasks) {
    unique(task.paths, 'task path', problems);
    unique(task.dependsOn, 'task dependency', problems);
    for (const prior of owners) {
      if (!task.paths.some(file => prior.paths.some(other => overlap(file, other)))) continue;
      if (!(dag.nodes.get(prior.id)!.downstreamIds.includes(task.id)
        || dag.nodes.get(task.id)!.downstreamIds.includes(prior.id))) {
        problems.push(`Conflicting task paths: ${prior.id} and ${task.id}`);
      }
    }
    owners.push(task);
  }
}

function cover(file: string, ranges: { start: number; end: number }[], size: number, problems: string[]) {
  let next = 1;
  for (const range of ranges.toSorted((a, b) => a.start - b.start)) {
    if (range.start !== next) problems.push(`Gap or overlap in source ranges for ${file} at line ${next}`);
    next = range.end + 1;
  }
  if (next !== size + 1) problems.push(`Invalid source coverage for ${file}: expected ${size} lines`);
}

interface OwnershipMap {
  fileOwners: Map<string, Unit>;
  symbolOwners: Map<string, Map<string, Unit>>;
  remainderOwners: Map<string, Unit>;
  rangeOwners: Map<string, { start: number; end: number; unit: Unit }[]>;
  retiredFiles: Map<string, string>;
  retiredSymbols: Map<string, Map<string, string>>;
}

function mergeIntervals(intervals: readonly { start: number; end: number }[]) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const interval of sorted) {
    const prior = merged.at(-1);
    if (prior && interval.start <= prior.end + 1) prior.end = Math.max(prior.end, interval.end);
    else merged.push({ ...interval });
  }
  return merged;
}

function coverExact(
  file: string,
  unitId: string,
  owned: readonly { start: number; end: number }[],
  assigned: readonly { start: number; end: number }[],
  problems: string[],
) {
  const sorted = [...assigned].sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i].start <= sorted[i - 1].end) {
      problems.push(`Overlapping source ranges in ${unitId} for ${file} at line ${sorted[i].start}`);
      return;
    }
  }
  const expected = mergeIntervals(owned);
  const actual = mergeIntervals(sorted);
  if (expected.length !== actual.length
    || expected.some((interval, index) => interval.start !== actual[index].start || interval.end !== actual[index].end)) {
    problems.push(`Invalid source coverage in ${unitId} for ${file}`);
  }
}

function unitOwnedRanges(file: string, unit: Unit, evidence: Evidence | undefined): SourceRange[] {
  const entry = unit.symbolOwnership?.[file];
  if (!entry || !evidence) return [];
  if (entry.ranges?.length) return entry.ranges.filter(range => range.path === file);
  const size = evidence.lines.get(file) ?? 0;
  const symbols = evidence.declarations.get(file) ?? [];
  const byId = new Map(symbols.map(symbol => [symbol.id, symbol]));
  const result: SourceRange[] = [];
  for (const id of entry.symbols) {
    const symbol = byId.get(id);
    if (symbol) result.push({ path: file, start: symbol.startLine, end: symbol.endLine });
  }
  if (entry.includeRemainder) {
    for (const range of remainderRanges(size, symbols)) {
      result.push({ path: file, start: range.start, end: range.end });
    }
  }
  return result.sort((a, b) => a.start - b.start || a.end - b.end);
}

function nonRetiredOwnedRanges(
  file: string,
  size: number,
  symbols: readonly IndexedSymbol[],
  retired: ReadonlyMap<string, string>,
): SourceRange[] {
  if (size <= 0) return [];
  const intervals = symbols
    .filter(symbol => !retired.has(symbol.id))
    .map(symbol => ({ start: Math.max(1, symbol.startLine), end: Math.min(size, symbol.endLine) }))
    .filter(interval => interval.end >= interval.start)
    .concat(remainderRanges(size, symbols));
  return mergeIntervals(intervals).map(interval => ({ path: file, start: interval.start, end: interval.end }));
}

function checkNoRetiredOverlap(
  file: string,
  size: number,
  tasksForFile: readonly Task[],
  owned: readonly SourceRange[],
  indexed: readonly IndexedSymbol[],
  retired: ReadonlyMap<string, string>,
  problems: string[],
): boolean {
  const mergedOwned = mergeIntervals(owned);
  const byId = new Map(indexed.map(symbol => [symbol.id, symbol]));
  let hit = false;
  for (const task of tasksForFile) {
    for (const range of task.ranges?.filter(entry => entry.path === file) ?? []) {
      for (const symId of retired.keys()) {
        const symbol = byId.get(symId);
        if (!symbol) continue;
        const start = Math.max(range.start, Math.max(1, symbol.startLine));
        const end = Math.min(range.end, Math.min(size, symbol.endLine));
        if (start > end) continue;
        if (!mergedOwned.some(interval => interval.start <= start && end <= interval.end)) {
          problems.push(`Retired symbol cannot be assigned to ${task.id}: ${file}:${symId}`);
          hit = true;
        }
      }
    }
  }
  return hit;
}

function parseRetiredSources(
  plan: Plan,
  files: ReadonlySet<string>,
  mappings: ReadonlyMap<string, string>,
  evidence: Evidence | undefined,
  problems: string[],
) {
  const retiredFiles = new Map<string, string>();
  const retiredSymbols = new Map<string, Map<string, string>>();
  unique((plan.retiredSources ?? []).map(item => retiredSourceKey(item.path, item.symbolId)), 'retired source', problems);
  for (const item of plan.retiredSources ?? []) {
    if (!files.has(item.path)) {
      problems.push(`Unknown retired source: ${retiredSourceKey(item.path, item.symbolId)}`);
      continue;
    }
    if (item.symbolId === undefined) {
      if (mappings.has(item.path)) {
        problems.push(`Retired source cannot have a file mapping: ${item.path}`);
      }
      if (!retiredFiles.has(item.path)) retiredFiles.set(item.path, item.reason);
      continue;
    }
    const size = evidence?.lines.get(item.path);
    const indexed = evidence?.declarations.get(item.path);
    if (!size || !indexed) {
      problems.push(`Retired symbol requires SCIP index for ${item.path}`);
      continue;
    }
    if (!indexed.some(symbol => symbol.id === item.symbolId)) {
      problems.push(`Unknown retired symbol ${item.symbolId} in ${item.path}`);
      continue;
    }
    const bySymbol = retiredSymbols.get(item.path) ?? new Map<string, string>();
    retiredSymbols.set(item.path, bySymbol);
    if (!bySymbol.has(item.symbolId)) bySymbol.set(item.symbolId, item.reason);
  }
  for (const [file, bySymbol] of retiredSymbols) {
    if (retiredFiles.has(file)) {
      problems.push(`Retired source cannot also retire individual symbols: ${file}`);
      continue;
    }
    const indexed = evidence?.declarations.get(file);
    if (indexed?.length && indexed.every(symbol => bySymbol.has(symbol.id))) {
      problems.push(`All symbols in ${file} are retired; retire the whole file instead`);
    }
  }
  return { retiredFiles, retiredSymbols };
}

function collectSymbolOwnership(
  plan: Plan,
  files: ReadonlySet<string>,
  mappings: ReadonlyMap<string, string>,
  retiredFiles: ReadonlyMap<string, string>,
  retiredSymbols: ReadonlyMap<string, ReadonlyMap<string, string>>,
  evidence: Evidence | undefined,
  problems: string[],
) {
  const symbolOwners = new Map<string, Map<string, Unit>>();
  const remainderOwners = new Map<string, Unit>();
  const rangeOwners = new Map<string, { start: number; end: number; unit: Unit }[]>();
  const symbolSplitFiles = new Set<string>();
  const splitMode = new Map<string, Set<'symbols' | 'ranges'>>();
  const ranges = new Map<string, SourceRange[]>();
  for (const unit of plan.units) {
    for (const [file, entry] of Object.entries(unit.symbolOwnership ?? {})) {
      if (!files.has(file)) {
        problems.push(`Unknown symbol-owned source in ${unit.id}: ${file}`);
        continue;
      }
      if (retiredFiles.has(file)) {
        problems.push(`Retired source cannot have symbol ownership: ${file}`);
        continue;
      }
      if (mappings.has(file)) {
        problems.push(`Ambiguous file and symbol ownership: ${file}`);
      }
      symbolSplitFiles.add(file);
      const size = evidence?.lines.get(file);
      const indexed = evidence?.declarations.get(file);
      if (!size || !indexed) {
        problems.push(`Symbol ownership requires SCIP index for ${file}`);
        continue;
      }
      const hasRanges = Boolean(entry.ranges?.length);
      const hasSymbols = entry.symbols.length > 0 || entry.includeRemainder === true;
      const modes = splitMode.get(file) ?? new Set<'symbols' | 'ranges'>();
      splitMode.set(file, modes);
      if (hasRanges) modes.add('ranges');
      if (hasSymbols) modes.add('symbols');
      if (hasRanges && hasSymbols) {
        problems.push(`Mixed symbol and range ownership in ${unit.id} for ${file}`);
        continue;
      }
      if (hasRanges) {
        if (retiredSymbols.has(file)) {
          problems.push(`Retired symbols cannot be combined with range ownership in ${unit.id} for ${file}`);
          continue;
        }
        if (entry.ranges!.some(range => range.path !== file)) {
          problems.push(`Mismatched range path in symbolOwnership for ${unit.id}: ${file}`);
        }
        const matching = entry.ranges!.filter(range => range.path === file);
        ranges.set(file, [...(ranges.get(file) ?? []), ...matching]);
        const owned = rangeOwners.get(file) ?? [];
        for (const range of matching) owned.push({ start: range.start, end: range.end, unit });
        rangeOwners.set(file, owned);
        continue;
      }
      const validIds = new Set(indexed.map(symbol => symbol.id));
      const retiredForFile = retiredSymbols.get(file);
      const claimed = symbolOwners.get(file) ?? new Map<string, Unit>();
      symbolOwners.set(file, claimed);
      for (const id of entry.symbols) {
        if (!validIds.has(id)) {
          problems.push(`Unknown symbol ${id} in ${unit.id} for ${file}`);
          continue;
        }
        if (retiredForFile?.has(id)) {
          problems.push(`Retired symbol cannot be owned by ${unit.id}: ${file}:${id}`);
          continue;
        }
        if (claimed.has(id)) {
          problems.push(`Duplicate symbol owner for ${file}:${id}`);
          continue;
        }
        claimed.set(id, unit);
      }
      if (entry.includeRemainder) {
        if (remainderOwners.has(file)) problems.push(`Duplicate remainder owner for ${file}`);
        else remainderOwners.set(file, unit);
      }
    }
  }
  for (const file of symbolSplitFiles) {
    const size = evidence?.lines.get(file);
    const indexed = evidence?.declarations.get(file);
    if (!size || !indexed) continue;
    const modes = splitMode.get(file);
    if (modes && modes.size > 1) {
      problems.push(`Mixed symbol and range ownership across units for ${file}`);
      continue;
    }
    if (modes?.has('ranges')) continue;
    const claimed = symbolOwners.get(file) ?? new Map<string, Unit>();
    const retiredForFile = retiredSymbols.get(file);
    for (const symbol of indexed) {
      if (!claimed.has(symbol.id) && !retiredForFile?.has(symbol.id)) {
        problems.push(`Uncovered symbol ${symbol.id} (${symbol.name}) in ${file}`);
      }
    }
    if (remainderRanges(size, indexed).length && !remainderOwners.has(file)) {
      problems.push(`Missing remainder owner for ${file}`);
    }
  }
  return { symbolOwners, remainderOwners, rangeOwners, symbolSplitFiles, ranges };
}

function assignTaskSources(
  plan: Plan,
  files: ReadonlySet<string>,
  mappings: Map<string, string>,
  retiredFiles: ReadonlyMap<string, string>,
  retiredSymbols: ReadonlyMap<string, ReadonlyMap<string, string>>,
  symbolSplitFiles: ReadonlySet<string>,
  ranges: Map<string, SourceRange[]>,
  evidence: Evidence | undefined,
  problems: string[],
) {
  const fileOwners = new Map<string, Unit>();
  const coveredSources = new Set<string>();
  const coveredSplitTasks = new Map<string, Map<string, Task[]>>();
  const recordSplitTask = (file: string, unitId: string, task: Task) => {
    const byUnit = coveredSplitTasks.get(file) ?? new Map<string, Task[]>();
    coveredSplitTasks.set(file, byUnit);
    byUnit.set(unitId, [...(byUnit.get(unitId) ?? []), task]);
  };
  for (const unit of plan.units) {
    for (const task of unit.tasks) {
      const inputs = unique(task.sources, 'source', problems);
      if (task.ranges?.some(r => !inputs.has(r.path))) problems.push(`Unassigned source range in ${task.id}`);
      for (const [i, file] of task.sources.entries()) {
        if (!files.has(file)) {
          problems.push(`Unknown or duplicate source in ${task.id}: ${file}`);
          continue;
        }
        if (retiredFiles.has(file)) {
          problems.push(`Retired source cannot be assigned to ${task.id}: ${file}`);
          continue;
        }
        if (symbolSplitFiles.has(file)) {
          if (!unit.symbolOwnership?.[file]) {
            problems.push(`Unit ${unit.id} references split source without symbolOwnership: ${file}`);
            continue;
          }
          if (task.ranges && !task.ranges.some(range => range.path === file)) {
            problems.push(`Missing source range for ${file}`);
            continue;
          }
          recordSplitTask(file, unit.id, task);
          coveredSources.add(file);
          continue;
        }
        const hasRetiredSymbols = retiredSymbols.has(file);
        const prior = fileOwners.get(file);
        if (prior && (prior !== unit || (!hasRetiredSymbols && (!task.ranges || !ranges.has(file))))) {
          problems.push(`Unknown or duplicate source in ${task.id}: ${file}`);
          continue;
        }
        fileOwners.set(file, unit);
        coveredSources.add(file);
        const size = evidence?.lines.get(file);
        if (!size && task.ranges) {
          problems.push(`Unindexed range in ${task.id}: ${file}`);
          continue;
        }
        const assigned = task.ranges?.filter(range => range.path === file);
        if (assigned && !assigned.length) {
          problems.push(`Missing source range for ${file}`);
          continue;
        }
        if (hasRetiredSymbols) {
          recordSplitTask(file, unit.id, task);
        } else if (size) {
          const slices = assigned ?? [{ path: file, start: 1, end: size }];
          ranges.set(file, [...(ranges.get(file) ?? []), ...slices]);
        }
        if (size && !assigned && !mappings.has(file)) {
          mappings.set(file, task.paths.length === task.sources.length ? task.paths[i] : task.paths[0]);
        }
        const target = mappings.get(file);
        if (target && !task.paths.some(scope => contains(scope, target))) {
          problems.push(`Mapping outside task ${task.id}: ${target}`);
        }
      }
    }
  }
  return { fileOwners, coveredSources, coveredSplitTasks };
}

function applyOwnedTaskRanges(
  plan: Plan,
  files: ReadonlySet<string>,
  fileOwners: ReadonlyMap<string, Unit>,
  retiredFiles: ReadonlyMap<string, string>,
  retiredSymbols: ReadonlyMap<string, ReadonlyMap<string, string>>,
  symbolSplitFiles: ReadonlySet<string>,
  coveredSplitTasks: ReadonlyMap<string, ReadonlyMap<string, Task[]>>,
  evidence: Evidence | undefined,
  problems: string[],
) {
  const deferredFiles = new Set<string>([...symbolSplitFiles, ...retiredSymbols.keys()]);
  const apply = (file: string, unit: Unit, tasksForFile: Task[], owned: SourceRange[], retired?: ReadonlyMap<string, string>) => {
    if (!owned.length) return;
    if (tasksForFile.length === 1 && !tasksForFile[0].ranges?.some(range => range.path === file)) {
      const task = tasksForFile[0];
      const additions = [...owned];
      for (const other of task.sources) {
        if (other === file || deferredFiles.has(other) || task.ranges?.some(range => range.path === other)) continue;
        const otherSize = evidence?.lines.get(other);
        if (otherSize) additions.push({ path: other, start: 1, end: otherSize });
        else problems.push(`Unindexed range in ${task.id}: ${other}`);
      }
      task.ranges = [...(task.ranges ?? []), ...additions];
      return;
    }
    const assigned: SourceRange[] = [];
    let complete = true;
    for (const task of tasksForFile) {
      const taskRanges = task.ranges?.filter(range => range.path === file) ?? [];
      if (!taskRanges.length) {
        problems.push(`Missing source range in ${task.id} for ${file}`);
        complete = false;
      } else assigned.push(...taskRanges);
    }
    if (!complete) return;
    const size = evidence?.lines.get(file);
    const indexed = evidence?.declarations.get(file);
    if (retired && size && indexed && checkNoRetiredOverlap(file, size, tasksForFile, owned, indexed, retired, problems)) return;
    coverExact(file, unit.id, owned, assigned, problems);
  };
  for (const unit of plan.units) {
    for (const file of Object.keys(unit.symbolOwnership ?? {})) {
      if (!files.has(file) || retiredFiles.has(file)) continue;
      const tasksForFile = coveredSplitTasks.get(file)?.get(unit.id) ?? [];
      if (!tasksForFile.length) {
        problems.push(`Uncovered symbol ownership in ${unit.id} for ${file}`);
        continue;
      }
      apply(file, unit, tasksForFile, unitOwnedRanges(file, unit, evidence));
    }
  }
  for (const [file, retiredForFile] of retiredSymbols) {
    if (retiredFiles.has(file) || symbolSplitFiles.has(file)) continue;
    const unit = fileOwners.get(file);
    const size = evidence?.lines.get(file);
    const indexed = evidence?.declarations.get(file);
    if (!unit || !size || !indexed) continue;
    apply(file, unit, coveredSplitTasks.get(file)?.get(unit.id) ?? [], nonRetiredOwnedRanges(file, size, indexed, retiredForFile), retiredForFile);
  }
}

function ownership(plan: Plan, source: Source, evidence: Evidence | undefined, problems: string[]): OwnershipMap {
  const files = new Set(source.files);
  const mappings = new Map(Object.entries(plan.fileMappings ?? {}));
  for (const file of mappings.keys()) {
    if (!files.has(file)) problems.push(`Unknown mapped source: ${file}`);
  }
  const { retiredFiles, retiredSymbols } = parseRetiredSources(plan, files, mappings, evidence, problems);
  const { symbolOwners, remainderOwners, rangeOwners, symbolSplitFiles, ranges } =
    collectSymbolOwnership(plan, files, mappings, retiredFiles, retiredSymbols, evidence, problems);
  const { fileOwners, coveredSources, coveredSplitTasks } =
    assignTaskSources(plan, files, mappings, retiredFiles, retiredSymbols, symbolSplitFiles, ranges, evidence, problems);
  applyOwnedTaskRanges(plan, files, fileOwners, retiredFiles, retiredSymbols, symbolSplitFiles, coveredSplitTasks, evidence, problems);
  const missing = source.files.filter(file => !coveredSources.has(file) && !retiredFiles.has(file));
  if (missing.length) problems.push(`Uncovered source files: ${missing.join(', ')}`);
  for (const [file, assigned] of ranges) cover(file, assigned, evidence!.lines.get(file)!, problems);
  if (mappings.size) plan.fileMappings = Object.fromEntries(mappings);
  return { fileOwners, symbolOwners, remainderOwners, rangeOwners, retiredFiles, retiredSymbols };
}

function resolveOwner(ownershipMap: OwnershipMap, evidence: Evidence, file: string, line?: number, name?: string): Unit | undefined {
  const direct = ownershipMap.fileOwners.get(file);
  if (direct) return direct;
  const indexed = evidence.declarations.get(file) ?? [];
  const byRange = ownershipMap.rangeOwners.get(file);
  if (byRange) {
    if (line !== undefined) {
      return byRange.find(entry => entry.start <= line && line <= entry.end)?.unit;
    }
    if (name !== undefined) {
      const matches = indexed.filter(symbol => symbol.name === name);
      if (matches.length === 1) {
        const start = matches[0].startLine;
        return byRange.find(entry => entry.start <= start && start <= entry.end)?.unit;
      }
    }
    return undefined;
  }
  const bySymbol = ownershipMap.symbolOwners.get(file);
  if (bySymbol && line !== undefined) {
    const containing = indexed.filter(symbol => symbol.startLine <= line && line <= symbol.endLine);
    if (containing.length) {
      const ownedMatch = containing.find(symbol => bySymbol.has(symbol.id));
      return ownedMatch ? bySymbol.get(ownedMatch.id) : undefined;
    }
    return ownershipMap.remainderOwners.get(file);
  }
  if (bySymbol && name !== undefined) {
    const matches = indexed.filter(symbol => symbol.name === name);
    if (matches.length === 1) return bySymbol.get(matches[0].id);
    if (matches.length > 1) return undefined;
  }
  return ownershipMap.remainderOwners.get(file);
}

function resolveTasks(unit: Unit, file: string, line: number): Task[] {
  const exact = unit.tasks.filter(task => task.sources.includes(file)
    && (!task.ranges?.length || task.ranges.some(range => range.path === file && range.start <= line && line <= range.end)));
  if (exact.length) return exact;
  const bySource = unit.tasks.filter(task => task.sources.includes(file));
  return bySource.length ? bySource : [unit.tasks.at(-1)!];
}

export function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function allRetiredEntries(owners: OwnershipMap): { file: string; symbolId?: string; reason: string }[] {
  const entries: { file: string; symbolId?: string; reason: string }[] = [
    ...[...owners.retiredFiles].map(([file, reason]) => ({ file, reason })),
    ...[...owners.retiredSymbols].flatMap(([file, bySymbol]) =>
      [...bySymbol].map(([symId, reason]) => ({ file, symbolId: symId, reason }))),
  ];
  entries.sort((a, b) => compareText(a.file, b.file) || compareText(a.symbolId ?? '', b.symbolId ?? ''));
  return entries;
}

function compatibilityDescription(contract: string) {
  return `Preserve API exactly: ${contract}`;
}

function contracts(spec: Spec, plan: Plan, owners: OwnershipMap, evidence: Evidence | undefined, problems: string[]) {
  const obligations = new Map(plan.obligations.map(o => [o.id, o.description]));
  function requireReview(unit: Unit, id: string, description: string) {
    if (obligations.has(id) && obligations.get(id) !== description) {
      problems.push(`Conflicting review obligation: ${id}`);
      return;
    }
    if (!obligations.has(id)) {
      plan.obligations.push({ id, description });
      obligations.set(id, description);
    }
    if (!unit.tasks.some(t => t.obligations.includes(id))) unit.tasks.at(-1)!.obligations.push(id);
  }
  const pack = language(spec, spec.target.language);
  for (const unit of plan.units) {
    if (!unit.contract.trim()) problems.push(`Missing contract: ${unit.id}`);
    if (unit.publicBoundary) {
      if (!(spec.target.commands.unitBoundaryCheck ?? pack.commands.unitBoundaryCheck)?.trim()) {
        problems.push(`Missing executable unitBoundaryCheck for ${unit.id}`);
      }
      requireReview(unit, `contract-${unit.id}`, unit.contract);
    }
  }
  if (spec.policy.apiCompatibility === 'contract-defined' && !plan.units.some(unit => unit.publicBoundary)) {
    problems.push('Contract-defined compatibility requires a publicBoundary unit');
  }
  if (spec.policy.apiCompatibility === 'strict') {
    for (const unit of plan.units) requireReview(unit, `compatibility-${unit.id}`, compatibilityDescription(unit.contract));
  }
  for (const requirement of spec.requirements) {
    if (requirement.scope === 'workspace') continue;
    for (const unit of plan.units) requireReview(unit, requirement.id, requirement.description);
  }
  const units = new Map(plan.units.map(unit => [unit.id, unit]));
  const broken = new Map<string, string>();
  const breakObligations = new Set<string>();
  for (const item of plan.seamBreaks ?? []) {
    const consumer = units.get(item.from);
    const key = `${item.from}:${item.to}`;
    if (!consumer || !units.has(item.to)) {
      problems.push(`Unknown seam break units: ${key}`);
      continue;
    }
    if (item.from === item.to) {
      problems.push(`Self seam break: ${key}`);
      continue;
    }
    let valid = true;
    if (!consumer.tasks.some(t => t.obligations.includes(item.obligation))) {
      problems.push(`Missing seam obligation ${item.obligation} in ${consumer.id}`);
      valid = false;
    }
    if (breakObligations.has(item.obligation)) {
      problems.push(`Duplicate seam obligation: ${item.obligation}`);
      valid = false;
    }
    if (!valid) continue;
    breakObligations.add(item.obligation);
    for (const id of item.seams) {
      if (broken.has(id)) {
        problems.push(`Duplicate seam break: ${id}`);
        continue;
      }
      broken.set(id, key);
    }
  }
  if (plan.seamBreaks?.length && !evidence) problems.push('Seam breaks require SCIP evidence');
  const unresolved = new Set<Unit>();
  const providers = new Set<Unit>();
  const retiredRefs = new Map<string, Map<Unit, Set<Task>>>();
  const retiredSeams = new Set<string>();
  const isRetiredEdgeSource = (file: string, line: number) => {
    if (owners.retiredFiles.has(file)) return true;
    const retired = owners.retiredSymbols.get(file);
    if (!retired || !evidence) return false;
    const containing = (evidence.declarations.get(file) ?? []).filter(symbol => symbol.startLine <= line && line <= symbol.endLine);
    return containing.length > 0 && containing.every(symbol => retired.has(symbol.id));
  };
  const retiredEdgeTarget = (file: string, name: string): { file: string; symbolIds?: string[] } | undefined => {
    if (owners.retiredFiles.has(file)) return { file };
    const retired = owners.retiredSymbols.get(file);
    if (!retired || !evidence) return undefined;
    const matches = (evidence.declarations.get(file) ?? []).filter(symbol => symbol.name === name);
    if (matches.length > 0 && matches.every(symbol => retired.has(symbol.id))) {
      return { file, symbolIds: matches.map(symbol => symbol.id) };
    }
    return undefined;
  };
  const fileOwningUnits = (file: string): Unit[] => {
    const found = new Set<Unit>();
    const direct = owners.fileOwners.get(file);
    if (direct) found.add(direct);
    for (const unit of owners.symbolOwners.get(file)?.values() ?? []) found.add(unit);
    const remainder = owners.remainderOwners.get(file);
    if (remainder) found.add(remainder);
    return [...found].sort((a, b) => compareText(a.id, b.id));
  };
  if (evidence) {
    const observed = new Map<string, { consumer: Unit; provider: Unit; edge: Evidence['edges'][number] }>();
    for (const edge of evidence.edges) {
      if (isRetiredEdgeSource(edge.from, edge.line)) {
        retiredSeams.add(seamId(edge));
        continue;
      }
      const consumer = resolveOwner(owners, evidence, edge.from, edge.line);
      if (!consumer) {
        problems.push(`Unindexed edge source: ${edge.from}`);
        continue;
      }
      if (!edge.to) {
        unresolved.add(consumer);
        continue;
      }
      const retiredTarget = retiredEdgeTarget(edge.to, edge.name);
      if (retiredTarget) {
        retiredSeams.add(seamId(edge));
        const keys = retiredTarget.symbolIds
          ? retiredTarget.symbolIds.map(symId => retiredSourceKey(retiredTarget.file, symId))
          : [retiredSourceKey(retiredTarget.file)];
        for (const key of keys) {
          const byUnit = retiredRefs.get(key) ?? new Map<Unit, Set<Task>>();
          retiredRefs.set(key, byUnit);
          const tasks = byUnit.get(consumer) ?? new Set<Task>();
          byUnit.set(consumer, tasks);
          for (const task of resolveTasks(consumer, edge.from, edge.line)) tasks.add(task);
        }
        continue;
      }
      const provider = resolveOwner(owners, evidence, edge.to, undefined, edge.name);
      if (!provider) {
        unresolved.add(consumer);
        continue;
      }
      if (consumer === provider) continue;
      providers.add(provider);
      observed.set(seamId(edge), { consumer, provider, edge });
    }
    for (const [id, key] of broken) {
      const seam = observed.get(id);
      if (!seam) {
        problems.push(retiredSeams.has(id)
          ? `Seam break ${key} references retired seam ${id}`
          : `Seam break ${key} references unknown seam ${id}`);
      } else if (`${seam.consumer.id}:${seam.provider.id}` !== key) {
        problems.push(`Seam ${id} belongs to ${seam.consumer.id}:${seam.provider.id}, not ${key}`);
      }
    }
    for (const [id, { consumer, provider, edge }] of observed) {
      const key = `${consumer.id}:${provider.id}`;
      if (broken.get(id) === key) continue;
      if (consumer.dependsOn.includes(provider.id)) continue;
      if (provider.dependsOn.includes(consumer.id)) {
        problems.push(`inverted dependency ${key} (${edge.kind} ${edge.name} at ${edge.from}:${edge.line}); seamBreak ${id} is required`);
        continue;
      }
      consumer.dependsOn.push(provider.id);
    }
  }
  for (const unit of providers) {
    requireReview(unit, `contract-${unit.id}`, unit.contract);
  }
  for (const unit of unresolved) {
    requireReview(unit, `seams-${unit.id}`, `Review unresolved SCIP calls and type references in ${unit.id} against the source`);
  }
  for (const { file, symbolId: symId, reason } of allRetiredEntries(owners)) {
    const id = retiredSourceObligationId(file, symId);
    const description = retiredSourceDescription(file, reason, symId);
    if (obligations.has(id) && obligations.get(id) !== description) {
      problems.push(`Conflicting review obligation: ${id}`);
      continue;
    }
    if (!obligations.has(id)) {
      plan.obligations.push({ id, description });
      obligations.set(id, description);
    }
    const targetUnits = new Map<Unit, Set<Task>>();
    if (symId !== undefined) {
      for (const unit of fileOwningUnits(file)) {
        const tasks = unit.tasks.filter(task => task.sources.includes(file));
        targetUnits.set(unit, new Set(tasks.length ? tasks : [unit.tasks.at(-1)!]));
      }
    }
    for (const [unit, tasks] of retiredRefs.get(retiredSourceKey(file, symId)) ?? []) {
      const existing = targetUnits.get(unit) ?? new Set<Task>();
      targetUnits.set(unit, existing);
      for (const task of tasks) existing.add(task);
    }
    for (const [unit, tasks] of [...targetUnits].sort(([a], [b]) => compareText(a.id, b.id))) {
      if (unit.tasks.some(task => task.obligations.includes(id))) continue;
      const target = [...tasks].sort((a, b) => compareText(a.id, b.id))[0];
      target.obligations.push(id);
    }
  }
}

function length(range: SourceRange) {
  return range.end - range.start + 1;
}

function split(plan: Plan, task: Task, evidence: Evidence, limit: number): Task[] {
  const ranges = task.ranges ?? task.sources.map(path => ({ path, start: 1, end: evidence.lines.get(path)! }));
  const groups: { ranges: SourceRange[]; paths: string[]; size: number }[] = [];
  for (const range of ranges) {
    const file = range.path;
    const targetPath = plan.fileMappings?.[file] ?? task.paths[0];
    let start = range.start;
    const stop = range.end;
    while (start <= stop) {
      let end = Math.min(stop, start + limit - 1);
      if (end < stop) {
        const next = evidence.declarations.get(file)?.map(symbol => symbol.startLine).findLast(line => line > start && line <= end + 1);
        if (next) end = next - 1;
      }
      const slice = { path: file, start, end };
      let current = groups.at(-1);
      if (!current || current.size + length(slice) > limit) {
        current = { ranges: [], paths: [], size: 0 };
        groups.push(current);
      }
      current.ranges.push(slice);
      current.size += length(slice);
      if (!current.paths.includes(targetPath)) current.paths.push(targetPath);
      start = end + 1;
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

function mergeRanges(existing: SourceRange[], incoming: SourceRange[]): SourceRange[] {
  const byPath = new Map<string, SourceRange[]>();
  for (const range of [...existing, ...incoming]) {
    const list = byPath.get(range.path);
    if (list) list.push(range);
    else byPath.set(range.path, [range]);
  }
  const merged: SourceRange[] = [];
  for (const list of byPath.values()) {
    list.sort((a, b) => a.start - b.start);
    for (const range of list) {
      const last = merged.at(-1);
      if (last && last.path === range.path && last.end + 1 === range.start) last.end = range.end;
      else merged.push({ ...range });
    }
  }
  return merged;
}

function mergeTask(target: Task, source: Task) {
  target.sources = [...new Set([...target.sources, ...source.sources])];
  target.description += `\n${source.description}`;
  target.paths = [...new Set([...target.paths, ...source.paths])];
  target.ranges = mergeRanges(target.ranges!, source.ranges!);
  target.estimatedLines! += source.estimatedLines!;
  target.obligations = [...new Set([...target.obligations, ...source.obligations])];
}

function splitSinks(parts: Task[]): string[] {
  const internal = new Set(parts.flatMap(part => part.dependsOn));
  return parts.filter(part => !internal.has(part.id)).map(part => part.id);
}

function coalesceTasks(tasks: Task[], limit: number): Task[] {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const dependents = new Map(tasks.map(task => [task.id, new Set<string>()]));
  for (const task of tasks) {
    for (const dep of task.dependsOn) dependents.get(dep)?.add(task.id);
  }
  const canMerge = (a: Task, b: Task) => a.estimatedLines! + b.estimatedLines! <= limit;
  const removed = new Set<string>();
  while (true) {
    let best: { task: Task; parent: Task } | undefined;
    for (const task of tasks) {
      if (removed.has(task.id) || task.dependsOn.length !== 1) continue;
      const parent = byId.get(task.dependsOn[0]);
      if (!parent || removed.has(parent.id) || !canMerge(parent, task)) continue;
      if (!best
        || task.estimatedLines! < best.task.estimatedLines!
        || (task.estimatedLines! === best.task.estimatedLines! && task.id < best.task.id)) {
        best = { task, parent };
      }
    }
    if (!best) break;
    const { task, parent } = best;
    mergeTask(parent, task);
    const parentOuts = dependents.get(parent.id)!;
    parentOuts.delete(task.id);
    for (const depId of dependents.get(task.id)!) {
      const downstream = byId.get(depId)!;
      downstream.dependsOn = [...new Set(downstream.dependsOn.map(dep => dep === task.id ? parent.id : dep))];
      parentOuts.add(depId);
    }
    dependents.get(task.id)!.clear();
    removed.add(task.id);
  }
  return tasks.filter(task => !removed.has(task.id));
}

function decompose(spec: Spec, plan: Plan, unit: Unit, evidence: Evidence, problems: string[]) {
  const { maxLinesPerTask: limit, coalesceSmallTasks } = spec.pipeline;
  const parts = new Map(unit.tasks.map(task => [task.id, split(plan, task, evidence, limit)]));
  const sinks = new Map(unit.tasks.map(task => [task.id, splitSinks(parts.get(task.id)!)]));
  const expanded = unit.tasks.flatMap(task => parts.get(task.id)!.map(part => ({
    ...part, dependsOn: part.dependsOn.flatMap(id => sinks.get(id) ?? [id]),
  })));
  unit.tasks = coalesceSmallTasks ? coalesceTasks(expanded, limit) : expanded;
  checkScopes(unit, problems);
}

export function mergePlanPatch(current: Plan, patch: PlanPatch): Plan {
  const next = structuredClone(current);
  const removed = new Set(patch.removeUnits ?? []);
  for (const unitId of removed) {
    if (!next.units.some(unit => unit.id === unitId)) throw new Error(`Cannot remove unknown unit: ${unitId}`);
  }
  const priorUnits = new Map(next.units.map(unit => [unit.id, unit]));
  const currentObligations = new Map(next.obligations.map(item => [item.id, item.description]));
  const removedRoots = next.units.filter(unit => removed.has(unit.id)).map(unit => unit.root);
  next.units = next.units.filter(unit => !removed.has(unit.id));
  for (const replacement of patch.units) {
    const index = next.units.findIndex(unit => unit.id === replacement.id);
    if (index >= 0) next.units[index] = structuredClone(replacement);
    else next.units.push(structuredClone(replacement));
  }
  const patchedObligations = new Set<string>();
  if (patch.obligations?.length) {
    for (const item of patch.obligations) {
      patchedObligations.add(item.id);
      const index = next.obligations.findIndex(existing => existing.id === item.id);
      if (index >= 0) next.obligations[index] = item;
      else next.obligations.push(item);
    }
  }
  const dropStaleObligations = new Set<string>();
  const dropIfMatching = (id: string, expected: string) => {
    if (!patchedObligations.has(id) && currentObligations.get(id) === expected) dropStaleObligations.add(id);
  };
  for (const replacement of patch.units) {
    const prior = priorUnits.get(replacement.id);
    if (!prior) continue;
    if (prior.contract !== replacement.contract) {
      dropIfMatching(`contract-${replacement.id}`, prior.contract);
      dropIfMatching(`compatibility-${replacement.id}`, compatibilityDescription(prior.contract));
    } else if (prior.publicBoundary && !replacement.publicBoundary) {
      dropIfMatching(`contract-${replacement.id}`, prior.contract);
    }
  }
  const dropRetiredObligations = new Set<string>();
  const retiredByKey = new Map((next.retiredSources ?? []).map(item => [retiredSourceKey(item.path, item.symbolId), item]));
  const patchedRetiredKeys = new Set<string>();
  const patchedWholeFiles = new Set<string>();
  const patchedSymbolFiles = new Set<string>();
  for (const item of patch.retiredSources ?? []) {
    const key = retiredSourceKey(item.path, item.symbolId);
    if (patchedRetiredKeys.has(key)) throw new Error(`Duplicate retired source: ${key}`);
    patchedRetiredKeys.add(key);
    if (item.symbolId === undefined) patchedWholeFiles.add(item.path);
    else patchedSymbolFiles.add(item.path);
    const prior = retiredByKey.get(key);
    if (prior && prior.reason !== item.reason) dropRetiredObligations.add(retiredSourceObligationId(item.path, item.symbolId));
    retiredByKey.set(key, item);
  }
  for (const item of patch.removeRetiredSources ?? []) {
    const key = retiredSourceKey(item.path, item.symbolId);
    if (patchedRetiredKeys.has(key)) throw new Error(`Conflicting retired source removal: ${key}`);
    if (!retiredByKey.has(key)) throw new Error(`Cannot remove unknown retired source: ${key}`);
    retiredByKey.delete(key);
    dropRetiredObligations.add(retiredSourceObligationId(item.path, item.symbolId));
  }
  for (const file of patchedWholeFiles) {
    if (patchedSymbolFiles.has(file)) continue;
    for (const [key, entry] of retiredByKey) {
      if (entry.path === file && entry.symbolId !== undefined) {
        retiredByKey.delete(key);
        dropRetiredObligations.add(retiredSourceObligationId(entry.path, entry.symbolId));
      }
    }
  }
  if (retiredByKey.size) next.retiredSources = [...retiredByKey.values()];
  else delete next.retiredSources;
  const keptRetiredObligations = new Set(
    [...retiredByKey.values()]
      .map(item => retiredSourceObligationId(item.path, item.symbolId))
      .filter(id => !dropRetiredObligations.has(id)),
  );
  if (removed.size) {
    const referenced = new Set(next.units.flatMap(unit => unit.tasks.flatMap(task => task.obligations)));
    next.obligations = next.obligations.filter(
      item => referenced.has(item.id) || patchedObligations.has(item.id) || keptRetiredObligations.has(item.id),
    );
  }
  if (dropRetiredObligations.size || dropStaleObligations.size) {
    const dropped = new Set([...dropRetiredObligations, ...dropStaleObligations]);
    next.obligations = next.obligations.filter(item => !dropped.has(item.id) || patchedObligations.has(item.id));
    for (const unit of next.units) {
      for (const task of unit.tasks) {
        task.obligations = task.obligations.filter(id => !dropped.has(id));
      }
    }
  }
  const patchedMappings = new Set(Object.keys(patch.fileMappings ?? {}));
  if (next.fileMappings && removedRoots.length) {
    for (const [file, target] of Object.entries(next.fileMappings)) {
      if (removedRoots.some(root => contains(root, target))) delete next.fileMappings[file];
    }
  }
  if (patch.fileMappings) {
    next.fileMappings = { ...next.fileMappings, ...patch.fileMappings };
  }
  const splitFiles = new Set(next.units.flatMap(unit => Object.keys(unit.symbolOwnership ?? {})));
  if (next.fileMappings) {
    for (const file of splitFiles) delete next.fileMappings[file];
    for (const item of retiredByKey.values()) {
      if (item.symbolId === undefined && !patchedMappings.has(item.path)) delete next.fileMappings[item.path];
    }
    if (!Object.keys(next.fileMappings).length) delete next.fileMappings;
  }
  if (next.seamBreaks?.length && removed.size) {
    next.seamBreaks = next.seamBreaks.filter(item => !removed.has(item.from) && !removed.has(item.to));
  }
  if (patch.seamBreaks?.length) {
    const byKey = new Map((next.seamBreaks ?? []).map(item => [`${item.from}:${item.to}:${item.obligation}`, item]));
    for (const item of patch.seamBreaks) byKey.set(`${item.from}:${item.to}:${item.obligation}`, item);
    next.seamBreaks = [...byKey.values()];
  }
  if (next.seamBreaks && !next.seamBreaks.length) delete next.seamBreaks;
  return next;
}

export function validate(spec: Spec, source: Source, input: Plan, evidence?: Evidence): Plan {
  const plan = proposal.parse(input);
  const problems: string[] = [];
  for (const requirement of spec.requirements) {
    const obligation = plan.obligations.find(item => item.id === requirement.id);
    if (obligation) obligation.description = requirement.description;
    else plan.obligations.push({ id: requirement.id, description: requirement.description });
  }
  const { tests } = plan.finalization;
  const pack = language(spec, spec.target.language);
  for (const file of tests) {
    if (!isTestPath(spec, file) || isBuildArtifact(pack, file)) {
      problems.push(`Expected a ${pack.id} test file outside build outputs: ${file}`);
    }
  }
  const owned = plan.units.flatMap(u => u.tasks.flatMap(t => t.paths));
  const assets = spec.source.assets.filter(a => a.role === 'deliverable').map(a => a.targetPath!);
  disjoint([...tests, ...assets], 'finalization or asset scopes', problems);
  for (const file of [...tests, ...assets]) {
    if (owned.some(other => overlap(file, other))) problems.push(`Finalization or asset overlaps implementation: ${file}`);
  }
  const obligations = unique(plan.obligations.map(item => item.id), 'obligation', problems);
  const ids = () => unique(plan.units.flatMap(unit => [unit.id, ...unit.tasks.map(task => task.id)]), 'work ID', problems);
  ids();
  disjoint(plan.units.map(unit => unit.root), 'unit roots', problems);
  for (const unit of plan.units) {
    checkScopes(unit, problems);
    for (const task of unit.tasks) {
      for (const id of unique(task.obligations, 'task obligation', problems)) {
        if (!obligations.has(id)) problems.push(`Unknown obligation in ${task.id}: ${id}`);
      }
    }
  }
  const owners = ownership(plan, source, evidence, problems);
  for (const entryPoint of spec.source.entryPoints) {
    if (owners.retiredFiles.has(entryPoint)) problems.push(`Entry point cannot be retired: ${entryPoint}`);
  }
  contracts(spec, plan, owners, evidence, problems);
  try {
    planDag({ nodes: plan.units, label: 'Units' });
  } catch (error) {
    problems.push(error instanceof Error ? error.message : String(error));
  }
  for (const unit of plan.units) {
    unique(unit.dependsOn, 'unit dependency', problems);
  }
  const assigned = new Set<string>();
  for (const unit of plan.units) for (const task of unit.tasks) {
    for (const id of task.obligations) if (obligations.has(id)) assigned.add(id);
  }
  const retiredObligations = new Set(
    allRetiredEntries(owners).map(item => retiredSourceObligationId(item.file, item.symbolId)),
  );
  const workspaceObligations = new Set(
    spec.requirements.filter(item => item.scope === 'workspace').map(item => item.id),
  );
  for (const id of obligations) {
    if (!assigned.has(id) && !retiredObligations.has(id) && !workspaceObligations.has(id)) {
      problems.push(`Unassigned obligation: ${id}`);
    }
  }
  if (evidence && problems.length === 0) {
    for (const unit of plan.units) {
      try {
        decompose(spec, plan, unit, evidence, problems);
      } catch (error) {
        problems.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  ids();
  if (problems.length) throw new Error([...new Set(problems)].join('\n'));
  return proposal.parse(plan);
}
