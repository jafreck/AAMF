/**
 * Oversized intra-unit SCC breaking, file-to-task chunking, range slicing,
 * and DAG-safe same-unit small-task coalescing.
 *
 * @module analysis/decomposer/task-splitting
 */

import {
  clusterSymbols,
  findStronglyConnectedComponents,
  type SymbolRow,
} from '@jafreck/lore';
import type { LoreDatabase, SourceGraphSnapshot } from '../source-index.js';
import {
  DEFAULT_MAX_FILES_PER_TASK,
  SCC_SMALL_CLUSTER_MERGE_FLOOR,
  SCC_STRONG_EDGE_MIN_SHARE,
  SCC_STRONG_EDGE_MIN_WEIGHT,
  canReach,
  cmp,
  estimateLines,
  norm,
  stemOf,
  type DraftChunk,
  type OversizedSccBrokenEdge,
  type OversizedSccCluster,
  type OversizedSccCut,
  type OversizedSccCutResult,
  type OversizedSccKeptEdge,
  type OversizedSccSeam,
  type ProposedUnit,
  type WorkingTask,
} from './types.js';

function buildFileCallWeights(graph: SourceGraphSnapshot): Map<string, Map<string, number>> {
  const weights = new Map<string, Map<string, number>>();
  for (const e of graph.callEdges) {
    if (e.callee_id === null || !e.callee_file_path || e.caller_file_path === e.callee_file_path) continue;
    let inner = weights.get(e.caller_file_path);
    if (!inner) {
      inner = new Map<string, number>();
      weights.set(e.caller_file_path, inner);
    }
    inner.set(e.callee_file_path, (inner.get(e.callee_file_path) ?? 0) + 1);
  }
  return weights;
}

function clusterPairWeight(
  fromFiles: readonly string[],
  toFiles: readonly string[],
  fileWeights: ReadonlyMap<string, ReadonlyMap<string, number>>,
): number {
  let sum = 0;
  for (const f of fromFiles) {
    const out = fileWeights.get(f);
    if (!out) continue;
    for (const t of toFiles) {
      sum += out.get(t) ?? 0;
    }
  }
  return sum;
}

export function computeMfasOrder(
  nodeKeys: readonly string[],
  weightMatrix: readonly (readonly number[])[],
): number[] {
  const k = nodeKeys.length;
  if (k <= 1) return k === 1 ? [0] : [];

  const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
  const s1: number[] = [];
  const s2: number[] = [];
  const keyOf = (idx: number): string => nodeKeys[idx] ?? '';

  while (remaining.size > 0) {
    const remArr = [...remaining].sort((a, b) => cmp(keyOf(a), keyOf(b)));
    const inW = new Map<number, number>();
    const outW = new Map<number, number>();
    for (const u of remArr) {
      let iSum = 0;
      let oSum = 0;
      for (const v of remArr) {
        if (v === u) continue;
        iSum += weightMatrix[v]![u]!;
        oSum += weightMatrix[u]![v]!;
      }
      inW.set(u, iSum);
      outW.set(u, oSum);
    }

    let drained = false;
    for (const u of remArr) {
      if (outW.get(u) === 0) {
        s1.push(u);
        remaining.delete(u);
        drained = true;
      }
    }
    if (drained) continue;

    for (const u of remArr) {
      if (inW.get(u) === 0) {
        s2.unshift(u);
        remaining.delete(u);
        drained = true;
      }
    }
    if (drained) continue;

    let bestU = remArr[0]!;
    let bestAbs = -1;
    let bestDelta = -Infinity;
    for (const u of remArr) {
      const delta = inW.get(u)! - outW.get(u)!;
      const absDelta = Math.abs(delta);
      if (
        absDelta > bestAbs
        || (absDelta === bestAbs && delta > bestDelta)
        || (absDelta === bestAbs && delta === bestDelta && cmp(keyOf(u), keyOf(bestU)) < 0)
      ) {
        bestAbs = absDelta;
        bestDelta = delta;
        bestU = u;
      }
    }
    if (bestDelta >= 0) s1.push(bestU);
    else s2.unshift(bestU);
    remaining.delete(bestU);
  }

  let order = [...s1, ...s2];

  if (k <= 64) {
    const maxPasses = k * 4;
    for (let pass = 0; pass < maxPasses; pass++) {
      let improved = false;
      for (let i = 0; i < k; i++) {
        const node = order[i]!;
        const nodeRow = weightMatrix[node]!;
        const without = [...order.slice(0, i), ...order.slice(i + 1)];

        let curNodeCost = 0;
        let origNodeCost = 0;
        for (let p = 0; p < without.length; p++) {
          const elem = without[p]!;
          curNodeCost += nodeRow[elem]!;
          origNodeCost += p < i ? weightMatrix[elem]![node]! : nodeRow[elem]!;
        }

        let bestPos = i;
        let bestNodeCost = origNodeCost;
        for (let pos = 0; pos < k; pos++) {
          if (pos !== i && curNodeCost < bestNodeCost) {
            bestNodeCost = curNodeCost;
            bestPos = pos;
          }
          if (pos < without.length) {
            const elem = without[pos]!;
            curNodeCost += weightMatrix[elem]![node]! - nodeRow[elem]!;
          }
        }
        if (bestPos !== i) {
          order = [...without.slice(0, bestPos), node, ...without.slice(bestPos)];
          improved = true;
        }
      }
      if (!improved) break;
    }
  }

  return order;
}

/**
 * Deterministically break oversized multi-file intra-unit call SCCs (`> maxLines`)
 * into cohesion-clustered, MFAS-ordered, strong-edge-pruned sub-clusters and
 * concrete cut seam symbols for Stage 2 executable plan freezing.
 */
export function computeOversizedUnitSccs(
  units: readonly ProposedUnit[],
  graph: SourceGraphSnapshot,
  maxLines: number,
  maxFilesPerTask: number = DEFAULT_MAX_FILES_PER_TASK,
  excludedFiles?: ReadonlySet<string>,
): OversizedSccCutResult {
  const fileWeights = buildFileCallWeights(graph);
  const cutsByUnit = new Map<string, OversizedSccCut[]>();
  const allCuts: OversizedSccCut[] = [];
  const softTargetLines = Math.floor(maxLines * 0.55);

  for (const unit of units) {
    const nonSplitFiles = [...new Set(unit.sourceFiles.map(norm))]
      .filter((sf) => {
        if (excludedFiles?.has(sf)) return false;
        const syms = graph.symbolsByFile.get(sf) ?? [];
        if (estimateLines(syms) > maxLines && syms.length > 1) return false;
        return true;
      })
      .sort(cmp);

    if (nonSplitFiles.length <= 1) continue;
    const fileSet = new Set(nonSplitFiles);
    const adj = new Map<string, string[]>(
      nonSplitFiles.map((f) => [f, (graph.fileCallAdjacency.get(f) ?? []).filter((n) => fileSet.has(n))]),
    );

    const sccs = findStronglyConnectedComponents(nonSplitFiles, adj, { includeSelfLoops: false })
      .map((scc) => [...scc].sort(cmp))
      .filter((scc) => scc.length > 1)
      .sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

    const unitCuts: OversizedSccCut[] = [];
    for (const scc of sccs) {
      const sccSymbols = scc.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
      const totalLines = estimateLines(sccSymbols);
      if (totalLines <= maxLines) continue;

      const subClusters = scc.map((f) => ({
        files: [f],
        lines: estimateLines(graph.symbolsByFile.get(f) ?? []),
      }));

      const mergeBestPair = (): boolean => {
        let bestI = -1;
        let bestJ = -1;
        let bestBidir = -1;
        let bestTotal = -1;
        let bestIFirst = '';
        let bestJFirst = '';

        for (let i = 0; i < subClusters.length; i++) {
          const ci = subClusters[i]!;
          for (let j = i + 1; j < subClusters.length; j++) {
            const cj = subClusters[j]!;
            const combinedFiles = ci.files.length + cj.files.length;
            const combinedLines = ci.lines + cj.lines;
            if (combinedFiles > maxFilesPerTask || combinedLines > maxLines) continue;
            if (
              combinedLines > softTargetLines
              && Math.min(ci.lines, cj.lines) >= SCC_SMALL_CLUSTER_MERGE_FLOOR
            ) {
              continue;
            }
            const wij = clusterPairWeight(ci.files, cj.files, fileWeights);
            const wji = clusterPairWeight(cj.files, ci.files, fileWeights);
            const totalW = wij + wji;
            if (totalW === 0) continue;
            const bidir = Math.min(wij, wji);
            const iFirst = ci.files[0] ?? '';
            const jFirst = cj.files[0] ?? '';

            const isBetter =
              bidir > bestBidir
              || (bidir === bestBidir && totalW > bestTotal)
              || (bidir === bestBidir && totalW === bestTotal && (cmp(iFirst, bestIFirst) < 0 || (iFirst === bestIFirst && cmp(jFirst, bestJFirst) < 0)));

            if (isBetter) {
              bestI = i;
              bestJ = j;
              bestBidir = bidir;
              bestTotal = totalW;
              bestIFirst = iFirst;
              bestJFirst = jFirst;
            }
          }
        }

        if (bestI < 0 || bestJ < 0) return false;
        const target = subClusters[bestI]!;
        const source = subClusters[bestJ]!;
        target.files = [...target.files, ...source.files].sort(cmp);
        target.lines += source.lines;
        subClusters.splice(bestJ, 1);
        return true;
      };
      while (mergeBestPair()) {
        // Each merge changes the set of pairs to score.
      }

      subClusters.sort((a, b) => cmp(a.files[0] ?? '', b.files[0] ?? ''));

      const k = subClusters.length;
      const weightMatrix: number[][] = Array.from({ length: k }, (_, i) =>
        Array.from({ length: k }, (_, j) =>
          i === j ? 0 : clusterPairWeight(subClusters[i]!.files, subClusters[j]!.files, fileWeights),
        ),
      );
      const order = computeMfasOrder(
        subClusters.map((c) => c.files[0] ?? ''),
        weightMatrix,
      );
      const orderedClusters: OversizedSccCluster[] = order.map((origIdx, pos) => ({
        index: pos,
        files: [...subClusters[origIdx]!.files],
        estimatedLines: Math.max(1, subClusters[origIdx]!.lines),
      }));

      const keptEdges: OversizedSccKeptEdge[] = [];
      const brokenEdges: OversizedSccBrokenEdge[] = [];
      for (let a = 0; a < k; a++) {
        const origA = order[a]!;
        let sccOut = 0;
        for (let b = 0; b < k; b++) {
          if (b !== a) sccOut += weightMatrix[origA]![order[b]!]!;
        }
        for (let b = 0; b < k; b++) {
          if (b === a) continue;
          const w = weightMatrix[origA]![order[b]!]!;
          if (w === 0) continue;
          if (b > a) {
            brokenEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w, kind: 'back-edge' });
          } else if (
            w >= SCC_STRONG_EDGE_MIN_WEIGHT
            || (sccOut > 0 && w / sccOut >= SCC_STRONG_EDGE_MIN_SHARE)
          ) {
            keptEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w });
          } else {
            brokenEdges.push({ fromClusterIndex: a, toClusterIndex: b, weight: w, kind: 'weak-forward' });
          }
        }
      }

      const brokenFilePairs = new Set<string>();
      for (const be of brokenEdges) {
        for (const ff of orderedClusters[be.fromClusterIndex]!.files) {
          for (const tf of orderedClusters[be.toClusterIndex]!.files) {
            brokenFilePairs.add(`${ff}\0${tf}`);
          }
        }
      }
      const seenSeams = new Set<string>();
      const seams: OversizedSccSeam[] = [];
      for (const e of graph.callEdges) {
        if (e.callee_id === null || !e.callee_file_path) continue;
        if (!brokenFilePairs.has(`${e.caller_file_path}\0${e.callee_file_path}`)) continue;
        const seamKey = `${e.caller_file_path}\0${e.callee_file_path}\0${e.callee_name}`;
        if (seenSeams.has(seamKey)) continue;
        seenSeams.add(seamKey);
        const sig = graph.symbolById.get(e.callee_id)?.signature ?? undefined;
        seams.push({
          fromFile: e.caller_file_path,
          toFile: e.callee_file_path,
          calleeName: e.callee_name,
          ...(sig ? { signature: sig } : {}),
        });
      }
      seams.sort((a, b) => cmp(a.fromFile, b.fromFile) || cmp(a.toFile, b.toFile) || cmp(a.calleeName, b.calleeName));

      const cut: OversizedSccCut = {
        unitId: unit.id,
        sccFiles: scc,
        totalLines,
        clusters: orderedClusters,
        keptEdges,
        brokenEdges,
        seams,
      };
      unitCuts.push(cut);
      allCuts.push(cut);
    }

    if (unitCuts.length > 0) {
      cutsByUnit.set(unit.id, unitCuts);
    }
  }

  return { cutsByUnit, allCuts };
}

export function defaultTargetPath(
  unit: ProposedUnit,
  sourceFile: string,
  ext: string,
  usesSrc: boolean,
  fileMappings: Readonly<Record<string, string>>,
  skeletonFiles: readonly string[],
): string {
  if (fileMappings[sourceFile]) return norm(fileMappings[sourceFile]!);
  const stem = stemOf(sourceFile);
  const matched = skeletonFiles.find((f) => stemOf(f) === stem);
  if (matched) return norm(matched);
  const base = norm(unit.targetPath).replace(/\/+$/, '');
  return norm(`${usesSrc ? `${base}/src` : base}/${stem}${ext}`);
}

export function splitLargeFile(
  unit: ProposedUnit,
  sourceFile: string,
  syms: readonly SymbolRow[],
  maxLines: number,
  ext: string,
  usesSrc: boolean,
): DraftChunk[] {
  const top = syms.filter((s) => s.parent_symbol_id == null);
  const ordered = [...(top.length > 0 ? top : syms)].sort(
    (a, b) => (a.start_line - b.start_line) || (a.end_line - b.end_line) || cmp(a.name, b.name),
  );
  const groups: SymbolRow[][] = [];
  let cur: SymbolRow[] = [];
  for (const s of ordered) {
    if (cur.length > 0 && estimateLines([...cur, s]) > maxLines) {
      groups.push(cur);
      cur = [s];
    } else {
      cur.push(s);
    }
  }
  if (cur.length > 0) groups.push(cur);

  const base = norm(unit.targetPath).replace(/\/+$/, '');
  const stem = stemOf(sourceFile);
  return groups.map((group, idx) => ({
    unitId: unit.id,
    name: `${unit.name}: ${stem} part ${idx + 1}`,
    sourceFiles: [sourceFile],
    symbols: group,
    ownedPaths: [norm(`${usesSrc ? `${base}/src` : base}/${stem}/part_${String(idx + 1).padStart(2, '0')}${ext}`)],
    estimatedLines: Math.max(1, estimateLines(group)),
  }));
}

export function clusterRemainingFiles(
  unit: ProposedUnit,
  files: readonly string[],
  graph: SourceGraphSnapshot,
  maxLines: number,
  minLines: number,
  ext: string,
  usesSrc: boolean,
  fileMappings: Readonly<Record<string, string>>,
  skeletonFiles: readonly string[],
  db?: LoreDatabase,
): DraftChunk[] {
  if (files.length === 0) return [];
  const fileSet = new Set(files);
  const assigned = new Set<string>();
  const groups: string[][] = [];

  if (db) {
    for (const cluster of clusterSymbols(db, {
      maxLinesPerCluster: maxLines,
      minClusterLines: minLines,
      branch: graph.branch || undefined,
    })) {
      const cf = [
        ...new Set(
          cluster.fileIds
            .map((id) => graph.pathByFileId.get(id))
            .filter((p): p is string => p !== undefined && fileSet.has(p) && !assigned.has(p)),
        ),
      ].sort(cmp);
      if (cf.length === 0) continue;
      for (const f of cf) assigned.add(f);
      groups.push(cf);
    }
  }

  const left = files.filter((f) => !assigned.has(f)).sort(cmp);
  if (left.length > 0) {
    const leftSet = new Set(left);
    const adj = new Map<string, string[]>(
      left.map((f) => [f, (graph.fileCallAdjacency.get(f) ?? []).filter((n) => leftSet.has(n))]),
    );
    const inScc = new Set<string>();
    const atoms: string[][] = [];
    for (const scc of findStronglyConnectedComponents(left, adj, { includeSelfLoops: false })) {
      const sorted = [...scc].sort(cmp);
      for (const f of sorted) inScc.add(f);
      atoms.push(sorted);
    }
    for (const f of left) if (!inScc.has(f)) atoms.push([f]);
    atoms.sort((a, b) => cmp(a[0] ?? '', b[0] ?? ''));

    const linesOf = (fs: readonly string[]) => estimateLines(fs.flatMap((f) => graph.symbolsByFile.get(f) ?? []));
    const packed: string[][] = [];
    for (const atom of atoms) {
      const last = packed[packed.length - 1];
      const linked =
        last !== undefined
        && atom.some((f) =>
          last.some(
            (lf) =>
              (graph.fileCallAdjacency.get(f)?.includes(lf) ?? false)
              || (graph.fileCallAdjacency.get(lf)?.includes(f) ?? false),
          ),
        );
      if (last && linked && linesOf(atom) < minLines && linesOf([...last, ...atom]) <= maxLines) {
        last.push(...atom);
        last.sort(cmp);
      } else {
        packed.push([...atom]);
      }
    }
    groups.push(...packed);
  }

  return groups.map((fs) => {
    const sorted = [...fs].sort(cmp);
    const symbols = sorted.flatMap((f) => graph.symbolsByFile.get(f) ?? []);
    const ownedPaths = [
      ...new Set(sorted.map((f) => defaultTargetPath(unit, f, ext, usesSrc, fileMappings, skeletonFiles))),
    ].sort(cmp);
    const label = sorted.length === 1 ? stemOf(sorted[0]!) : `${stemOf(sorted[0]!)} (+${sorted.length - 1})`;
    return {
      unitId: unit.id,
      name: `${unit.name}: ${label}`,
      sourceFiles: sorted,
      symbols,
      ownedPaths,
      estimatedLines: estimateLines(symbols),
    };
  });
}

export function findSymbolTask(
  tasksBySymbol: ReadonlyMap<number, readonly WorkingTask[]>,
  symbolId: number,
  line?: number,
): WorkingTask | undefined {
  return tasksBySymbol.get(symbolId)?.find((task) =>
    line === undefined
    || !task.chunk.explicitSplit
    || task.chunk.symbols.some((symbol) =>
      symbol.id === symbolId && symbol.start_line <= line && symbol.end_line >= line,
    ),
  );
}

function canMergeAcyclically(
  aId: string,
  bId: string,
  depsView: ReadonlyMap<string, Set<string>>,
): boolean {
  for (const dep of depsView.get(aId) ?? []) {
    if (dep !== bId && canReach(dep, bId, depsView)) return false;
  }
  for (const dep of depsView.get(bId) ?? []) {
    if (dep !== aId && canReach(dep, aId, depsView)) return false;
  }
  return true;
}

function combinedUniqueCount(a: readonly string[], b: readonly string[]): number {
  const s = new Set<string>(a);
  for (const x of b) s.add(x);
  return s.size;
}

function mergeWorkingTasks(
  keep: WorkingTask,
  absorb: WorkingTask,
  working: WorkingTask[],
  depsView: Map<string, Set<string>>,
  unitName: string,
): void {
  const mergedFiles = [...new Set([...keep.chunk.sourceFiles, ...absorb.chunk.sourceFiles])].sort(cmp);
  const symById = new Map<number, SymbolRow>();
  for (const s of keep.chunk.symbols) symById.set(s.id, s);
  for (const s of absorb.chunk.symbols) symById.set(s.id, s);
  const mergedSymbols = [...symById.values()].sort(
    (a, b) => (a.file_id - b.file_id) || (a.start_line - b.start_line) || (a.id - b.id),
  );
  const mergedOwned = [...new Set([...keep.chunk.ownedPaths, ...absorb.chunk.ownedPaths])].sort(cmp);
  const mergedLines = mergedSymbols.length > 0
    ? estimateLines(mergedSymbols)
    : keep.chunk.estimatedLines + absorb.chunk.estimatedLines;
  const label = mergedFiles.length === 1
    ? stemOf(mergedFiles[0]!)
    : `${stemOf(mergedFiles[0]!)} (+${mergedFiles.length - 1})`;

  const mergedExtraSymIds = [
    ...new Set([...(keep.chunk.extraSymbolIds ?? []), ...(absorb.chunk.extraSymbolIds ?? [])]),
  ];
  keep.chunk = {
    unitId: keep.unitId,
    name: `${unitName}: ${label}`,
    sourceFiles: mergedFiles,
    symbols: mergedSymbols,
    ...(mergedExtraSymIds.length > 0 ? { extraSymbolIds: mergedExtraSymIds } : {}),
    ownedPaths: mergedOwned,
    estimatedLines: Math.max(1, mergedLines),
    ...(keep.chunk.fromBrokenScc || absorb.chunk.fromBrokenScc ? { fromBrokenScc: true } : {}),
  };
  for (const sid of absorb.symbolIds) keep.symbolIds.add(sid);

  for (const d of absorb.deps) {
    if (d !== keep.id && d !== absorb.id) keep.deps.add(d);
  }
  keep.deps.delete(absorb.id);
  keep.deps.delete(keep.id);

  for (const d of absorb.deferredCycleDeps) {
    if (d !== keep.id && d !== absorb.id) keep.deferredCycleDeps.add(d);
  }
  keep.deferredCycleDeps.delete(absorb.id);
  keep.deferredCycleDeps.delete(keep.id);

  for (const node of working) {
    if (node.id === absorb.id) continue;
    if (node.deps.delete(absorb.id) && node.id !== keep.id) {
      node.deps.add(keep.id);
    }
    if (node.deferredCycleDeps.delete(absorb.id) && node.id !== keep.id) {
      node.deferredCycleDeps.add(keep.id);
    }
  }

  depsView.delete(absorb.id);
  const idx = working.indexOf(absorb);
  if (idx >= 0) working.splice(idx, 1);
}

/**
 * Deterministic, DAG-safe same-unit small-task coalescing fixed-point pass.
 */
export function coalesceUnitTasks(
  working: WorkingTask[],
  depsView: Map<string, Set<string>>,
  unitById: ReadonlyMap<string, ProposedUnit>,
  maxLines: number,
  minLines: number,
  maxFilesPerTask: number,
  parallelFloorCap: number,
): void {
  const smallThreshold = Math.max(minLines, Math.floor(maxLines * 0.5));
  const brokenSccMaxLines = Math.floor(maxLines * 0.65);

  const canPair = (a: WorkingTask, b: WorkingTask): boolean => {
    if (a.id === b.id || a.unitId !== b.unitId) return false;
    if (a.chunk.explicitSplit || b.chunk.explicitSplit) return false;
    const pairMaxLines = (a.chunk.fromBrokenScc || b.chunk.fromBrokenScc)
      ? brokenSccMaxLines
      : maxLines;
    if (a.chunk.estimatedLines + b.chunk.estimatedLines > pairMaxLines) return false;
    if (combinedUniqueCount(a.chunk.sourceFiles, b.chunk.sourceFiles) > maxFilesPerTask) return false;
    return canMergeAcyclically(a.id, b.id, depsView);
  };

  const sharesPathOrSource = (a: WorkingTask, b: WorkingTask): boolean =>
    a.chunk.ownedPaths.some((p) => b.chunk.ownedPaths.includes(p))
    || a.chunk.sourceFiles.some((f) => b.chunk.sourceFiles.includes(f));

  const directlyLinked = (a: WorkingTask, b: WorkingTask): boolean =>
    a.deps.has(b.id) || b.deps.has(a.id);

  const mergeFirstPair = (unitTasks: readonly WorkingTask[], pass: 1 | 2 | 3, unitName: string): boolean => {
    for (let i = 0; i < unitTasks.length; i++) {
      const a = unitTasks[i]!;
      if (pass === 3 && a.chunk.estimatedLines >= smallThreshold) continue;

      for (let j = i + 1; j < unitTasks.length; j++) {
        const b = unitTasks[j]!;
        if (pass === 1 && !sharesPathOrSource(a, b)) continue;
        if (pass === 2 && !directlyLinked(a, b)) continue;
        if (!canPair(a, b)) continue;

        const [keep, absorb] = cmp(a.id, b.id) <= 0 ? [a, b] : [b, a];
        mergeWorkingTasks(keep, absorb, working, depsView, unitName);
        return true;
      }
    }
    return false;
  };

  const unitIds = [...new Set(working.map((w) => w.unitId))];
  for (const unitId of unitIds) {
    const unitName = unitById.get(unitId)?.name ?? unitId;

    for (const pass of [1, 2, 3] as const) {
      let mergedAny = true;
      while (mergedAny) {
        const unitTasks = working
          .filter((w) => w.unitId === unitId)
          .sort((a, b) => (a.chunk.estimatedLines - b.chunk.estimatedLines) || cmp(a.id, b.id));

        if (pass === 3 && unitTasks.length <= parallelFloorCap) {
          break;
        }

        mergedAny = mergeFirstPair(unitTasks, pass, unitName);
      }
    }
  }

  const oldToNew = new Map<string, string>();
  const counters = new Map<string, number>();
  for (const w of working) {
    const idx = (counters.get(w.unitId) ?? 0) + 1;
    counters.set(w.unitId, idx);
    oldToNew.set(w.id, `${w.unitId}-t${String(idx).padStart(2, '0')}`);
  }
  depsView.clear();
  for (const w of working) {
    w.id = oldToNew.get(w.id)!;
    const remapped = new Set<string>();
    for (const d of w.deps) {
      const mapped = oldToNew.get(d);
      if (mapped && mapped !== w.id) remapped.add(mapped);
    }
    w.deps = remapped;
    const remappedDeferred = new Set<string>();
    for (const d of w.deferredCycleDeps) {
      const mapped = oldToNew.get(d);
      if (mapped && mapped !== w.id && !remapped.has(mapped)) remappedDeferred.add(mapped);
    }
    w.deferredCycleDeps = remappedDeferred;
    depsView.set(w.id, w.deps);
  }
}
