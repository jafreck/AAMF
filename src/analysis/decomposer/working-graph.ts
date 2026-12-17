/**
 * Provisional task-graph construction: declaration-only folding, file chunking,
 * MFAS intra-unit chunk SCC ordering, cross-unit dependencies, and coalescing.
 *
 * @module analysis/decomposer/working-graph
 */

import { findStronglyConnectedComponents, type SymbolRow } from '@jafreck/lore';
import { resolveLanguageMetadata } from '../../languages/metadata.js';
import type { LanguagePackMetadata } from '../../languages/types.js';
import type { CompilationUnitSpec, MigrationSpec } from '../../spec/index.js';
import { topologicalOrderOrThrow } from '../migration-scheduling.js';
import { isReliableCallEdge, isStrongTypeEdge, normalizeSourcePath, type SourceGraphSnapshot } from '../source-index.js';
import {
  clusterRemainingFiles,
  coalesceUnitTasks,
  computeMfasOrder,
  computeOversizedUnitSccs,
  defaultTargetPath,
  findSymbolTask,
  splitLargeFile,
} from './task-splitting.js';
import {
  DEFAULT_MAX_FILES_PER_TASK,
  DEFAULT_MAX_LINES,
  DEFAULT_MIN_LINES,
  SCC_STRONG_EDGE_MIN_SHARE,
  SCC_STRONG_EDGE_MIN_WEIGHT,
  canReach,
  cmp,
  estimateLines,
  norm,
  pushMap,
  stemOf,
  transitiveReachability,
  type ArchitectureProposal,
  type DraftChunk,
  type FreezePlanOptions,
  type OversizedSccCut,
  type ProposedUnit,
  type SubmoduleSplit,
  type WorkingTask,
} from './types.js';

export interface ProvisionalWorkingGraph {
  readonly units: readonly CompilationUnitSpec[];
  readonly unitById: ReadonlyMap<string, ProposedUnit>;
  readonly unitRank: ReadonlyMap<string, number>;
  readonly unitReachable: ReadonlyMap<string, Set<string>>;
  readonly downstreamUnitCountById: ReadonlyMap<string, number>;
  readonly working: WorkingTask[];
  readonly depsView: Map<string, Set<string>>;
  readonly pack: LanguagePackMetadata;
  readonly maxLines: number;
}

interface DeclOnlyInfo {
  readonly syms: readonly SymbolRow[];
  readonly defFiles: ReadonlySet<string>;
  readonly symDefs: readonly { readonly name: string; readonly defFile: string }[];
}

function addWeightedEdge(
  byUnit: Map<string, Map<string, Map<string, number>>>,
  unitId: string,
  fromId: string,
  toId: string,
  delta: number,
): void {
  let unitMap = byUnit.get(unitId);
  if (!unitMap) {
    unitMap = new Map<string, Map<string, number>>();
    byUnit.set(unitId, unitMap);
  }
  let inner = unitMap.get(fromId);
  if (!inner) {
    inner = new Map<string, number>();
    unitMap.set(fromId, inner);
  }
  inner.set(toId, (inner.get(toId) ?? 0) + delta);
}

export function buildProvisionalWorkingGraph(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  options: Pick<FreezePlanOptions, 'maxLinesPerTask' | 'minLinesPerTask' | 'coalesceSmallTasks' | 'maxFilesPerTask' | 'db'> = {},
): ProvisionalWorkingGraph {
  const maxLines = options.maxLinesPerTask ?? spec.pipeline.maxLinesPerTask ?? DEFAULT_MAX_LINES;
  const minLines = options.minLinesPerTask ?? DEFAULT_MIN_LINES;
  const shouldCoalesce = options.coalesceSmallTasks ?? spec.pipeline.coalesceSmallTasks ?? true;
  const maxFilesPerTask = options.maxFilesPerTask ?? DEFAULT_MAX_FILES_PER_TASK;
  const pack = resolveLanguageMetadata(spec.target.language, spec.languages);

  const fileMappings: Record<string, string> = {};
  for (const [k, v] of Object.entries(proposal.fileMappings ?? {})) fileMappings[norm(k)] = norm(v);
  const splitsByFile = new Map<string, readonly SubmoduleSplit[]>();
  for (const [k, v] of Object.entries(proposal.submoduleSplits ?? {})) {
    splitsByFile.set(norm(k), [...v].sort((a, b) => (a.startLine - b.startLine) || (a.endLine - b.endLine)));
  }

  const unitById = new Map<string, ProposedUnit>(proposal.units.map((u) => [u.id, u]));
  const unitDepsMap = new Map<string, readonly string[]>(
    proposal.units.map((u) => [u.id, [...new Set(u.dependsOn)].sort(cmp)]),
  );
  const unitTopo = topologicalOrderOrThrow(
    proposal.units.map((u) => u.id),
    unitDepsMap,
    'Unit DAG',
  );
  const unitRank = new Map<string, number>(unitTopo.map((id, i) => [id, i]));
  const unitReachable = transitiveReachability(unitTopo, unitDepsMap);
  const downstreamUnitCountById = new Map<string, number>();
  for (const id of unitTopo) {
    let count = 0;
    for (const other of unitTopo) {
      if (other !== id && unitReachable.get(other)?.has(id)) count += 1;
    }
    downstreamUnitCountById.set(id, count);
  }

  const units: CompilationUnitSpec[] = unitTopo.map((id) => {
    const u = unitById.get(id)!;
    return {
      id: u.id,
      name: u.name,
      targetPath: norm(u.targetPath),
      ...(u.packageName ? { packageName: u.packageName } : {}),
      sourceFiles: [...new Set(u.sourceFiles.map(norm))].sort(cmp),
      dependsOn: [...new Set(u.dependsOn)].sort(cmp),
      ...(u.externalContract ? { externalContract: u.externalContract } : {}),
      ...(u.isPublicBoundary !== undefined ? { isPublicBoundary: u.isPublicBoundary } : {}),
    };
  });

  const declOnlyByUnit = new Map<string, Map<string, DeclOnlyInfo>>();
  const allDeclOnlyFiles = new Set<string>();
  for (const unit of units) {
    const unitFileSet = new Set(unit.sourceFiles);
    const candidates = new Map<string, DeclOnlyInfo>();
    for (const sf of unit.sourceFiles) {
      if (splitsByFile.has(sf)) continue;
      const syms = graph.symbolsByFile.get(sf) ?? [];
      if (syms.length === 0) continue;
      const defFiles = new Set<string>();
      const symDefs: { name: string; defFile: string }[] = [];
      let allOutOfLineInUnit = true;
      for (const s of syms) {
        if (!s.definition_path) {
          allOutOfLineInUnit = false;
          break;
        }
        const defFile = normalizeSourcePath(s.definition_path, graph.rootDir);
        if (!defFile || defFile === sf || !unitFileSet.has(defFile)) {
          allOutOfLineInUnit = false;
          break;
        }
        defFiles.add(defFile);
        symDefs.push({ name: s.name, defFile });
      }
      if (allOutOfLineInUnit && defFiles.size > 0) {
        candidates.set(sf, { syms, defFiles, symDefs });
      }
    }
    for (const [sf, info] of [...candidates.entries()]) {
      if ([...info.defFiles].some((df) => candidates.has(df))) {
        candidates.delete(sf);
      }
    }
    if (candidates.size > 0) {
      declOnlyByUnit.set(unit.id, candidates);
      for (const sf of candidates.keys()) allDeclOnlyFiles.add(sf);
    }
  }

  const excludedForScc = new Set<string>([...splitsByFile.keys(), ...allDeclOnlyFiles]);
  const oversizedSccs = computeOversizedUnitSccs(
    units,
    graph,
    maxLines,
    maxFilesPerTask,
    excludedForScc,
  );
  const cutByKey = new Map<string, OversizedSccCut>();

  const chunks: DraftChunk[] = [];
  for (const unit of units) {
    const proposed = unitById.get(unit.id)!;
    const unitDeclOnly = declOnlyByUnit.get(unit.id) ?? new Map<string, DeclOnlyInfo>();
    const unitChunks: DraftChunk[] = [];
    const remaining: string[] = [];

    for (const sf of unit.sourceFiles) {
      if (unitDeclOnly.has(sf)) continue;
      const explicit = splitsByFile.get(sf);
      const syms = graph.symbolsByFile.get(sf) ?? [];
      if (explicit && explicit.length > 0) {
        explicit.forEach((sp, i) => {
          const spSyms = syms
            .filter((s) =>
              s.start_line <= sp.endLine && s.end_line >= sp.startLine
              && (!sp.symbols?.length || sp.symbols.includes(s.name)),
            )
            .map((s) => ({
              ...s,
              start_line: Math.max(s.start_line, sp.startLine),
              end_line: Math.min(s.end_line, sp.endLine),
            }));
          unitChunks.push({
            unitId: unit.id,
            name: sp.name ?? `${unit.name}: ${stemOf(sf)} split ${i + 1}`,
            sourceFiles: [sf],
            sourceRanges: [{ filePath: sf, startLine: sp.startLine, endLine: sp.endLine }],
            symbols: spSyms,
            ownedPaths: [norm(sp.targetPath)],
            estimatedLines: sp.endLine - sp.startLine + 1,
            explicitSplit: true,
          });
        });
      } else if (estimateLines(syms) > maxLines && syms.length > 1) {
        unitChunks.push(...splitLargeFile(proposed, sf, syms, maxLines, pack.sourceExtension, pack.usesSrcSubdir));
      } else {
        remaining.push(sf);
      }
    }

    const unitCuts = oversizedSccs.cutsByUnit.get(unit.id) ?? [];
    const cutFileSet = new Set<string>();
    unitCuts.forEach((cut, cutIdx) => {
      const sccCutKey = `${unit.id}:scc:${cutIdx}`;
      cutByKey.set(sccCutKey, cut);
      for (const f of cut.sccFiles) cutFileSet.add(f);
      for (const cluster of cut.clusters) {
        const sorted = [...cluster.files].sort(cmp);
        const symbols = sorted.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
        const ownedPaths = [...new Set(sorted.map((f) => defaultTargetPath(proposed, f, pack.sourceExtension, pack.usesSrcSubdir, fileMappings, [])))].sort(cmp);
        const label = sorted.length === 1 ? stemOf(sorted[0]!) : `${stemOf(sorted[0]!)} (+${sorted.length - 1})`;
        unitChunks.push({
          unitId: unit.id,
          name: `${unit.name}: ${label}`,
          sourceFiles: sorted,
          symbols,
          ownedPaths,
          estimatedLines: Math.max(1, cluster.estimatedLines),
          fromBrokenScc: true,
          sccCutKey,
          sccClusterIndex: cluster.index,
        });
      }
    });

    const nonCutRemaining = remaining.filter((f) => !cutFileSet.has(f));
    unitChunks.push(
      ...clusterRemainingFiles(
        proposed,
        nonCutRemaining,
        graph,
        maxLines,
        minLines,
        pack.sourceExtension,
        pack.usesSrcSubdir,
        fileMappings,
        [],
        options.db,
      ),
    );

    const unfoldedDeclFiles: string[] = [];
    for (const [declFile, info] of [...unitDeclOnly.entries()].sort(([a], [b]) => cmp(a, b))) {
      let bestIdx = -1;
      let bestSymMatches = 0;
      let bestFileMatches = 0;
      for (let i = 0; i < unitChunks.length; i++) {
        const chunk = unitChunks[i]!;
        const chunkFiles = new Set(chunk.sourceFiles);
        let fileMatches = 0;
        for (const df of info.defFiles) if (chunkFiles.has(df)) fileMatches += 1;
        if (fileMatches === 0) continue;
        const chunkSymNames = new Set(chunk.symbols.map((s) => s.name));
        let symMatches = 0;
        for (const sd of info.symDefs) {
          if (chunkFiles.has(sd.defFile) && chunkSymNames.has(sd.name)) symMatches += 1;
        }
        if (
          bestIdx < 0
          || symMatches > bestSymMatches
          || (symMatches === bestSymMatches && fileMatches > bestFileMatches)
        ) {
          bestIdx = i;
          bestSymMatches = symMatches;
          bestFileMatches = fileMatches;
        }
      }
      if (bestIdx >= 0) {
        const target = unitChunks[bestIdx]!;
        const mergedSourceFiles = [...new Set([...target.sourceFiles, declFile])].sort(cmp);
        const mergedExtra = [...new Set([...(target.extraSymbolIds ?? []), ...info.syms.map((s) => s.id)])];
        unitChunks[bestIdx] = {
          ...target,
          sourceFiles: mergedSourceFiles,
          extraSymbolIds: mergedExtra,
        };
      } else {
        unfoldedDeclFiles.push(declFile);
      }
    }
    if (unfoldedDeclFiles.length > 0) {
      unitChunks.push(
        ...clusterRemainingFiles(
          proposed,
          unfoldedDeclFiles,
          graph,
          maxLines,
          minLines,
          pack.sourceExtension,
          pack.usesSrcSubdir,
          fileMappings,
          [],
          options.db,
        ),
      );
    }

    chunks.push(...unitChunks);
  }

  const counters = new Map<string, number>();
  const working: WorkingTask[] = chunks.map((chunk) => {
    const idx = (counters.get(chunk.unitId) ?? 0) + 1;
    counters.set(chunk.unitId, idx);
    return {
      id: `${chunk.unitId}-t${String(idx).padStart(2, '0')}`,
      unitId: chunk.unitId,
      chunk,
      symbolIds: new Set([...chunk.symbols.map((s) => s.id), ...(chunk.extraSymbolIds ?? [])]),
      deps: new Set<string>(),
      deferredCycleDeps: new Set<string>(),
    };
  });

  const workingById = new Map(working.map((w) => [w.id, w]));
  const depsView = new Map(working.map((w) => [w.id, w.deps]));
  const taskBySym = new Map<number, WorkingTask[]>();
  for (const w of working) for (const sid of w.symbolIds) pushMap(taskBySym, sid, w);

  const addAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    const fromU = workingById.get(from)!.unitId;
    const toU = workingById.get(to)!.unitId;
    if (fromU !== toU && !unitReachable.get(fromU)?.has(toU)) return false;
    depsView.get(from)!.add(to);
    return true;
  };

  const sccClusterTaskMap = new Map<string, Map<number, string>>();
  for (const w of working) {
    if (w.chunk.sccCutKey !== undefined && w.chunk.sccClusterIndex !== undefined) {
      let inner = sccClusterTaskMap.get(w.chunk.sccCutKey);
      if (!inner) {
        inner = new Map<number, string>();
        sccClusterTaskMap.set(w.chunk.sccCutKey, inner);
      }
      inner.set(w.chunk.sccClusterIndex, w.id);
    }
  }
  const keptCutWeightsByUnit = new Map<string, Map<string, Map<string, number>>>();
  for (const [sccCutKey, cut] of cutByKey) {
    const clusterToTask = sccClusterTaskMap.get(sccCutKey);
    if (!clusterToTask) continue;
    for (const ke of cut.keptEdges) {
      const fromTask = clusterToTask.get(ke.fromClusterIndex);
      const toTask = clusterToTask.get(ke.toClusterIndex);
      if (fromTask && toTask && addAcyclicDep(fromTask, toTask)) {
        addWeightedEdge(keptCutWeightsByUnit, cut.unitId, fromTask, toTask, ke.weight);
      }
    }
    for (const be of cut.brokenEdges) {
      const fromTask = clusterToTask.get(be.fromClusterIndex);
      const toTask = clusterToTask.get(be.toClusterIndex);
      if (fromTask && toTask && fromTask !== toTask) {
        workingById.get(fromTask)!.deferredCycleDeps.add(toTask);
      }
    }
  }

  const crossUnitEdges = new Set<string>();
  const intraWeightsByUnit = new Map<string, Map<string, Map<string, number>>>();
  const recordDirectedEdge = (a: string | undefined, b: string | undefined): void => {
    if (!a || !b || a === b) return;
    const taskA = workingById.get(a)!;
    const taskB = workingById.get(b)!;
    if (taskA.unitId !== taskB.unitId) {
      if (unitReachable.get(taskA.unitId)?.has(taskB.unitId)) {
        crossUnitEdges.add(`${a}\0${b}`);
      }
      return;
    }
    const aCut = taskA.chunk.sccCutKey;
    const bCut = taskB.chunk.sccCutKey;
    if (aCut !== undefined && aCut === bCut) return;
    addWeightedEdge(intraWeightsByUnit, taskA.unitId, a, b, 1);
  };

  for (const e of graph.callEdges) {
    if (e.callee_id === null || !isReliableCallEdge(e)) continue;
    recordDirectedEdge(
      findSymbolTask(taskBySym, e.caller_id, e.call_line)?.id,
      findSymbolTask(taskBySym, e.callee_id)?.id,
    );
  }
  for (const r of graph.typeRefs) {
    if (r.symbol_id === null || r.type_id === null || !isStrongTypeEdge({ refKind: r.ref_kind, targetKind: r.type_kind, method: r.resolution_method })) continue;
    recordDirectedEdge(
      findSymbolTask(taskBySym, r.symbol_id, r.ref_line)?.id,
      findSymbolTask(taskBySym, r.type_id)?.id,
    );
  }

  const workingIdsByUnit = new Map<string, string[]>();
  for (const w of working) pushMap(workingIdsByUnit, w.unitId, w.id);

  for (const unitId of unitTopo) {
    const intraWeights = intraWeightsByUnit.get(unitId);
    if (!intraWeights || intraWeights.size === 0) continue;
    const unitTaskIds = (workingIdsByUnit.get(unitId) ?? []).slice().sort(cmp);
    const keptCutWeights = keptCutWeightsByUnit.get(unitId);

    const combinedWeight = (fromId: string, toId: string): number =>
      (intraWeights.get(fromId)?.get(toId) ?? 0) + (keptCutWeights?.get(fromId)?.get(toId) ?? 0);

    const adjSets = new Map<string, Set<string>>(unitTaskIds.map((id) => [id, new Set<string>()]));
    for (const [fromId, targets] of intraWeights) {
      const set = adjSets.get(fromId);
      if (!set) continue;
      for (const toId of targets.keys()) if (adjSets.has(toId)) set.add(toId);
    }
    if (keptCutWeights) {
      for (const [fromId, targets] of keptCutWeights) {
        const set = adjSets.get(fromId);
        if (!set) continue;
        for (const toId of targets.keys()) if (adjSets.has(toId)) set.add(toId);
      }
    }
    const sccAdj = new Map<string, string[]>(
      unitTaskIds.map((id) => [id, [...(adjSets.get(id) ?? [])].sort(cmp)]),
    );

    const chunkSccs = findStronglyConnectedComponents(unitTaskIds, sccAdj, { includeSelfLoops: false })
      .map((scc) => [...scc].sort(cmp))
      .filter((scc) => scc.length > 1)
      .sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

    const sccIndexByTask = new Map<string, number>();
    chunkSccs.forEach((scc, idx) => {
      for (const id of scc) sccIndexByTask.set(id, idx);
    });

    for (const members of chunkSccs) {
      const k = members.length;
      const weightMatrix: number[][] = Array.from({ length: k }, (_, i) =>
        Array.from({ length: k }, (_, j) => (i === j ? 0 : combinedWeight(members[i]!, members[j]!))),
      );
      const order = computeMfasOrder(members, weightMatrix);
      const strongForwardEdges: { fromId: string; toId: string; weight: number }[] = [];

      for (let a = 0; a < k; a++) {
        const origA = order[a]!;
        const fromId = members[origA]!;
        const fromCut = workingById.get(fromId)!.chunk.sccCutKey;
        let sccOut = 0;
        for (let b = 0; b < k; b++) if (b !== a) sccOut += weightMatrix[origA]![order[b]!]!;
        for (let b = 0; b < k; b++) {
          if (b === a) continue;
          const origB = order[b]!;
          const toId = members[origB]!;
          const toCut = workingById.get(toId)!.chunk.sccCutKey;
          if (fromCut !== undefined && fromCut === toCut) continue;
          const w = intraWeights.get(fromId)?.get(toId) ?? 0;
          if (w === 0) continue;
          if (b > a) {
            workingById.get(fromId)!.deferredCycleDeps.add(toId);
          } else if (
            w >= SCC_STRONG_EDGE_MIN_WEIGHT
            || (sccOut > 0 && w / sccOut >= SCC_STRONG_EDGE_MIN_SHARE)
          ) {
            strongForwardEdges.push({ fromId, toId, weight: w });
          } else {
            workingById.get(fromId)!.deferredCycleDeps.add(toId);
          }
        }
      }

      strongForwardEdges.sort(
        (x, y) => (y.weight - x.weight) || cmp(x.fromId, y.fromId) || cmp(x.toId, y.toId),
      );
      for (const edge of strongForwardEdges) {
        if (!addAcyclicDep(edge.fromId, edge.toId)) {
          workingById.get(edge.fromId)!.deferredCycleDeps.add(edge.toId);
        }
      }
    }

    const nonSccEdges: { fromId: string; toId: string; weight: number }[] = [];
    for (const [fromId, targets] of intraWeights) {
      const fromScc = sccIndexByTask.get(fromId);
      for (const [toId, weight] of targets) {
        const toScc = sccIndexByTask.get(toId);
        if (fromScc !== undefined && fromScc === toScc) continue;
        nonSccEdges.push({ fromId, toId, weight });
      }
    }
    nonSccEdges.sort(
      (x, y) => (y.weight - x.weight) || cmp(x.fromId, y.fromId) || cmp(x.toId, y.toId),
    );
    for (const edge of nonSccEdges) {
      if (!addAcyclicDep(edge.fromId, edge.toId)) {
        workingById.get(edge.fromId)!.deferredCycleDeps.add(edge.toId);
      }
    }
  }

  for (const key of [...crossUnitEdges].sort(cmp)) {
    const sep = key.indexOf('\0');
    addAcyclicDep(key.slice(0, sep), key.slice(sep + 1));
  }

  if (shouldCoalesce) {
    const parallelFloorCap = Math.max(1, spec.agents.concurrency);
    coalesceUnitTasks(working, depsView, unitById, maxLines, minLines, maxFilesPerTask, parallelFloorCap);
  }

  return {
    units,
    unitById,
    unitRank,
    unitReachable,
    downstreamUnitCountById,
    working,
    depsView,
    pack,
    maxLines,
  };
}
