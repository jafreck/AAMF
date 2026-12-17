/**
 * Stage 2 FrozenPlan construction, difficulty scoring, parallel width
 * calculation, and canonical SHA-256 `planHash` computation.
 *
 * @module analysis/decomposer/plan-freezer
 */

import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  FrozenPlanSchema,
  type BoundaryContract,
  type CompilationUnitSpec,
  type CycleBreak,
  type MigrationSpec,
  type TaskDifficulty,
  type TaskSpec,
} from '../../spec/index.js';
import { isPathInsidePrefix } from '../../workspace/paths.js';
import { computeEffectiveParallelWidth } from '../migration-scheduling.js';
import type { LoreDatabase, SourceGraphSnapshot } from '../source-index.js';
import { validateArchitectureProposal } from './proposal-validation.js';
import { findSymbolTask } from './task-splitting.js';
import {
  canReach,
  cmp,
  estimateLines,
  norm,
  pushMap,
  type ArchitectureProposal,
  type FreezePlanOptions,
  type FreezePlanResult,
  type WorkingTask,
} from './types.js';
import { buildProvisionalWorkingGraph } from './working-graph.js';

const CONCURRENCY_UNSAFE_RE =
  /(?:^|[^a-z0-9]|_)(?:mutex|rwlock|spinlock|condvar|atomic|pthread|thread|semaphore|futex|channel|mpsc|async|await|spawn|unsafe|extern|asm|volatile|transmute|raw_ptr|mmap|ioctl|syscall|sigaction|lock_guard)(?:$|[^a-z0-9]|_)/i;
const WIRE_FORMAT_RE =
  /(?:^|[^a-z0-9]|_)(?:varint|endian|big_?endian|little_?endian|be16|be32|be64|le16|le32|le64|get2byte|put2byte|get4byte|put4byte|checksum|cksum|crc\d*|serializ|deserializ|marshal|unmarshal|wire_?format|pack|unpack|bitstream|huffman|codec|frame_?hdr|page_?hdr|wal_?frame)(?:$|[^a-z0-9]|_)/i;

interface DifficultyMetricsInput {
  readonly estimatedLines: number;
  readonly execLines: number;
  readonly maxLines: number;
  readonly maxCyclomatic: number;
  readonly scoreMaxCyclomatic: number;
  readonly branchPoints: number;
  readonly maxNesting: number;
  readonly crossUnitFanIn: number;
  readonly crossUnitFanOut: number;
  readonly touchesConcurrencyOrUnsafe: boolean;
  readonly heavyConcurrency: boolean;
  readonly wireFns: number;
  readonly touchesPublicApi: boolean;
  readonly isTerminalPublic: boolean;
  readonly execFnCount: number;
  readonly sourceFileCount: number;
  readonly deferredCycleDepCount: number;
}

function classifyDifficulty(input: DifficultyMetricsInput): {
  readonly difficulty: TaskDifficulty;
  readonly difficultyScore: number;
} {
  const effLines = input.execLines > 0
    ? input.execLines + 0.45 * Math.max(0, input.estimatedLines - input.execLines)
    : input.estimatedLines;
  const sizeRatio = effLines / Math.max(1, input.maxLines);

  const complexityScore =
    Math.min(22, (22 * Math.log1p(Math.max(0, input.scoreMaxCyclomatic - 1))) / Math.log1p(200))
    + Math.min(13, (13 * Math.log1p(Math.max(0, input.branchPoints))) / Math.log1p(800));

  const sizeScore = Math.min(22, 20 * Math.min(1, sizeRatio) + (sizeRatio > 1 ? 2 : 0));

  const couplingScore =
    Math.min(9, (9 * Math.log1p(input.crossUnitFanOut)) / Math.log1p(250))
    + Math.min(9, (9 * Math.log1p(input.crossUnitFanIn)) / Math.log1p(300));

  const hazardScore = Math.min(
    25,
    (input.heavyConcurrency ? 13 : input.touchesConcurrencyOrUnsafe ? 10 : 0)
    + (input.wireFns >= 2 ? 5 : 0)
    + (input.isTerminalPublic ? 12 : input.touchesPublicApi ? 4 : 0)
    + (input.maxNesting >= 7 ? 4 : 0)
    + (input.sourceFileCount >= 3 && input.deferredCycleDepCount > 0 ? 4 : 0),
  );

  const difficultyScore = Math.min(
    100,
    Math.max(0, Math.round((complexityScore + sizeScore + couplingScore + hazardScore) * 10) / 10),
  );

  const difficulty: TaskDifficulty =
    difficultyScore >= 65
    || input.maxCyclomatic >= 150
    || sizeRatio > 1.25
    || input.isTerminalPublic
    || (input.heavyConcurrency && sizeRatio >= 0.3)
      ? 'high'
      : difficultyScore >= 30
        || (input.touchesConcurrencyOrUnsafe && input.execFnCount <= 2 && difficultyScore >= 15)
        ? 'medium'
        : 'low';

  return { difficulty, difficultyScore };
}

/**
 * Build canonical `FreezePlanOptions` from `MigrationSpec` so Stage 1 dry-run
 * projections and Stage 2 actual DAG freezes use identical parameters.
 */
export function buildFreezePlanOptions(
  spec: MigrationSpec,
  overrides: { readonly createdAt?: string; readonly db?: LoreDatabase } = {},
): FreezePlanOptions {
  return {
    maxLinesPerTask: spec.pipeline.maxLinesPerTask,
    coalesceSmallTasks: spec.pipeline.coalesceSmallTasks,
    ...(overrides.db !== undefined ? { db: overrides.db } : {}),
    ...(overrides.createdAt !== undefined ? { createdAt: overrides.createdAt } : {}),
  };
}

function normalizeCycleBreaks(cycleBreaks?: readonly CycleBreak[]): CycleBreak[] {
  if (!cycleBreaks || cycleBreaks.length === 0) return [];
  const seen = new Set<string>();
  const out: CycleBreak[] = [];
  for (const cb of cycleBreaks) {
    const units = cb.units && cb.units.length > 0 ? [...new Set(cb.units)].sort(cmp) : undefined;
    const key = `${cb.fromUnit}\0${cb.toUnit}\0${cb.contract}\0${units?.join(',') ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      fromUnit: cb.fromUnit,
      toUnit: cb.toUnit,
      contract: cb.contract,
      ...(units ? { units } : {}),
    });
  }
  return out.sort(
    (a, b) =>
      cmp(a.fromUnit, b.fromUnit)
      || cmp(a.toUnit, b.toUnit)
      || cmp(a.contract, b.contract),
  );
}

function normalizeBoundaryContracts(
  proposal: ArchitectureProposal,
  units: readonly CompilationUnitSpec[],
): BoundaryContract[] {
  const seen = new Set<string>();
  const out: BoundaryContract[] = [];
  for (const bc of proposal.boundaryContracts ?? []) {
    const sharedTypes = bc.sharedTypes && bc.sharedTypes.length > 0
      ? [...new Set(bc.sharedTypes)].sort(cmp)
      : undefined;
    const key = `${bc.unitId}\0${bc.contract}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      unitId: bc.unitId,
      contract: bc.contract,
      ...(sharedTypes ? { sharedTypes } : {}),
    });
  }
  for (const unit of units) {
    if (!unit.externalContract) continue;
    const key = `${unit.id}\0${unit.externalContract}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      unitId: unit.id,
      contract: unit.externalContract,
    });
  }
  return out.sort((a, b) => cmp(a.unitId, b.unitId) || cmp(a.contract, b.contract));
}

/**
 * Deterministically freeze an executable task DAG directly from the validated
 * Stage 1 ArchitectureProposal and Lore SourceGraphSnapshot, returning a
 * validated FrozenPlan with canonical SHA-256 planHash and width report.
 */
export function freezeExecutablePlan(
  proposal: ArchitectureProposal,
  graph: SourceGraphSnapshot,
  spec: MigrationSpec,
  options: FreezePlanOptions = {},
): FreezePlanResult {
  const targetViolations = validateArchitectureProposal(proposal, graph, spec).violations
    .filter((v) => v.code === 'invalid-target-ownership' || v.code === 'target-path-collision');
  if (targetViolations.length > 0) {
    throw new Error(`Invalid target ownership: ${targetViolations.map((v) => v.message).join('; ')}`);
  }
  const built = buildProvisionalWorkingGraph(proposal, graph, spec, options);
  const {
    units,
    unitById,
    unitRank,
    unitReachable,
    downstreamUnitCountById,
    working,
    depsView,
    pack,
    maxLines,
  } = built;
  const barrels = new Set(pack.unitRootBarrels.map(norm));

  const postCoalesceById = new Map(working.map((w) => [w.id, w]));
  const addPostCoalesceAcyclicDep = (from: string, to: string): boolean => {
    if (from === to || canReach(to, from, depsView)) return false;
    const fromU = postCoalesceById.get(from)!.unitId;
    const toU = postCoalesceById.get(to)!.unitId;
    if (fromU !== toU && !unitReachable.get(fromU)?.has(toU)) return false;
    depsView.get(from)!.add(to);
    return true;
  };

  const ownersByTarget = new Map<string, WorkingTask[]>();
  for (const w of working) {
    const root = unitById.get(w.unitId)!.targetPath;
    for (const p of w.chunk.ownedPaths) {
      if (!isPathInsidePrefix(p, root) || /^(?:\/|[A-Za-z]:\/|\.\.(?:\/|$))/.test(norm(p))) {
        throw new Error(`Invalid target ownership: generated target "${p}" is outside unit "${w.unitId}".`);
      }
      pushMap(ownersByTarget, p, w);
    }
  }
  const sharedPaths = new Set<string>();
  for (const [p, owners] of ownersByTarget) {
    if (owners.length <= 1) continue;
    sharedPaths.add(p);
    const ordered = [...owners].sort((a, b) => {
      if (canReach(b.id, a.id, depsView)) return -1;
      if (canReach(a.id, b.id, depsView)) return 1;
      return ((unitRank.get(a.unitId) ?? 0) - (unitRank.get(b.unitId) ?? 0)) || cmp(a.id, b.id);
    });
    for (let i = 1; i < ordered.length; i++) {
      addPostCoalesceAcyclicDep(ordered[i]!.id, ordered[i - 1]!.id);
    }
  }

  const finalTaskBySym = new Map<number, WorkingTask[]>();
  for (const w of working) {
    for (const sid of w.symbolIds) pushMap(finalTaskBySym, sid, w);
  }
  const ownerUnitByFile = new Map<string, string>();
  for (const u of units) {
    for (const sf of u.sourceFiles) ownerUnitByFile.set(sf, u.id);
  }

  const outboundByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitFanInByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitFanOutByTask = new Map<string, Set<string>>(working.map((w) => [w.id, new Set()]));
  const crossUnitExportedSymsByTask = new Map<string, Set<number>>(working.map((w) => [w.id, new Set()]));
  const outgoingCallsByTask = new Map<string, { callerId: number; targetText: string }[]>(
    working.map((w) => [w.id, []]),
  );

  for (const e of graph.callEdges) {
    const callerTask = findSymbolTask(finalTaskBySym, e.caller_id, e.call_line);
    const calleeTask = e.callee_id !== null ? findSymbolTask(finalTaskBySym, e.callee_id) : undefined;
    const callerUnit = callerTask?.unitId ?? ownerUnitByFile.get(e.caller_file_path);
    const calleeUnit = calleeTask?.unitId ?? (e.callee_file_path ? ownerUnitByFile.get(e.callee_file_path) : undefined);

    if (callerTask && (e.callee_id === null || !callerTask.symbolIds.has(e.callee_id))) {
      outboundByTask.get(callerTask.id)!.add(
        e.callee_id !== null ? `sym:${e.callee_id}` : `name:${e.callee_name}`,
      );
      const calleeSym = e.callee_id !== null ? graph.symbolById.get(e.callee_id) : undefined;
      outgoingCallsByTask.get(callerTask.id)!.push({
        callerId: e.caller_id,
        targetText: calleeSym ? `${calleeSym.name} ${calleeSym.signature ?? ''}` : e.callee_name,
      });
    }

    if (callerUnit && calleeUnit && callerUnit !== calleeUnit && e.callee_id !== null) {
      const edgeKey = `call:${e.caller_id}->${e.callee_id}`;
      if (callerTask) crossUnitFanOutByTask.get(callerTask.id)!.add(edgeKey);
      if (calleeTask) {
        crossUnitFanInByTask.get(calleeTask.id)!.add(edgeKey);
        const calleeSym = graph.symbolById.get(e.callee_id);
        if (calleeSym?.is_exported === 1) {
          crossUnitExportedSymsByTask.get(calleeTask.id)!.add(e.callee_id);
        }
      }
    }
  }

  for (const r of graph.typeRefs) {
    if (r.symbol_id === null) continue;
    const srcTask = findSymbolTask(finalTaskBySym, r.symbol_id, r.ref_line);
    const dstTask = r.type_id !== null ? findSymbolTask(finalTaskBySym, r.type_id) : undefined;
    const srcUnit = srcTask?.unitId ?? (r.symbol_file_path ? ownerUnitByFile.get(r.symbol_file_path) : undefined);
    const dstUnit = dstTask?.unitId ?? (r.type_file_path ? ownerUnitByFile.get(r.type_file_path) : undefined);

    if (srcTask && (r.type_id === null || !srcTask.symbolIds.has(r.type_id))) {
      outboundByTask.get(srcTask.id)!.add(
        r.type_id !== null ? `type:${r.type_id}` : `typeName:${r.type_name}`,
      );
    }

    if (srcUnit && dstUnit && srcUnit !== dstUnit && r.type_id !== null) {
      const edgeKey = `type:${r.symbol_id}->${r.type_id}`;
      if (srcTask) crossUnitFanOutByTask.get(srcTask.id)!.add(edgeKey);
      if (dstTask) {
        crossUnitFanInByTask.get(dstTask.id)!.add(edgeKey);
        const dstSym = graph.symbolById.get(r.type_id);
        if (dstSym?.is_exported === 1) {
          crossUnitExportedSymsByTask.get(dstTask.id)!.add(r.type_id);
        }
      }
    }
  }

  const hasSymbolMetrics = graph.symbolMetricsById.size > 0;

  const tasks: TaskSpec[] = working.map((w) => {
    const unit = unitById.get(w.unitId)!;
    const fanOut = outboundByTask.get(w.id)!.size;
    const crossUnitFanIn = crossUnitFanInByTask.get(w.id)!.size;
    const crossUnitFanOut = crossUnitFanOutByTask.get(w.id)!.size;
    const crossUnitExportedRefs = crossUnitExportedSymsByTask.get(w.id)!.size;

    const isBarrel = w.chunk.ownedPaths.some((p) => {
      const b = posix.basename(p);
      return barrels.has(b) || barrels.has(`src/${b}`) || b === 'mod.rs' || b === 'index.ts' || b === '__init__.py';
    });
    const downstreamUnitCount = downstreamUnitCountById.get(w.unitId) ?? 0;
    const isTerminalPublic = unit.isPublicBoundary === true && downstreamUnitCount === 0;
    const touchesPublicApi =
      isBarrel
      || isTerminalPublic
      || (unit.isPublicBoundary === true && crossUnitExportedRefs >= 10);

    const execFns = w.chunk.symbols.filter((s) => {
      if (s.kind !== 'function' && s.kind !== 'method') return false;
      const metrics = graph.symbolMetricsById.get(s.id);
      const lineCount = metrics?.line_count ?? (s.end_line - s.start_line + 1);
      return lineCount >= 3;
    });
    const execFnIds = new Set(execFns.map((s) => s.id));
    const concFns = execFns.filter((s) =>
      CONCURRENCY_UNSAFE_RE.test(`${s.name} ${s.signature ?? ''}`),
    ).length;
    let concCalls = 0;
    for (const call of outgoingCallsByTask.get(w.id)!) {
      if (execFnIds.has(call.callerId) && CONCURRENCY_UNSAFE_RE.test(call.targetText)) {
        concCalls += 1;
      }
    }
    const touchesConcurrencyOrUnsafe =
      concFns >= 2
      || (execFns.length > 0 && concFns >= 1 && concFns / execFns.length >= 0.25)
      || concCalls >= 3;
    const heavyConcurrency = concFns >= 6 || concCalls >= 5;
    const wireFns = execFns.filter((s) =>
      WIRE_FORMAT_RE.test(`${s.name} ${s.signature ?? ''}`),
    ).length;

    let maxCyclomatic = 0;
    let scoreMaxCyclomatic = 0;
    let branchPoints = 0;
    let maxNesting = 0;
    if (hasSymbolMetrics) {
      for (const s of execFns) {
        const m = graph.symbolMetricsById.get(s.id);
        const cyc = m?.cyclomatic ?? 1;
        if (cyc > maxCyclomatic) maxCyclomatic = cyc;
        branchPoints += Math.max(0, cyc - 1);
        if ((m?.max_nesting ?? 0) > maxNesting) maxNesting = m!.max_nesting;
      }
      scoreMaxCyclomatic = maxCyclomatic;
    } else if (execFns.length > 0) {
      for (const s of execFns) {
        const spanLines = Math.max(1, s.end_line - s.start_line + 1);
        const estCyc = Math.max(1, Math.round(1 + spanLines / 15));
        if (estCyc > scoreMaxCyclomatic) scoreMaxCyclomatic = estCyc;
        branchPoints += Math.max(0, estCyc - 1);
      }
    }

    const execLines = estimateLines(execFns);
    const isFacadeOrShared = isBarrel || w.chunk.ownedPaths.some((p) => sharedPaths.has(p));
    const deferredCycleDeps = [...w.deferredCycleDeps]
      .filter((d) => d !== w.id && !canReach(w.id, d, depsView))
      .sort(cmp);

    const { difficulty, difficultyScore } = classifyDifficulty({
      estimatedLines: w.chunk.estimatedLines,
      execLines,
      maxLines,
      maxCyclomatic,
      scoreMaxCyclomatic,
      branchPoints,
      maxNesting,
      crossUnitFanIn,
      crossUnitFanOut,
      touchesConcurrencyOrUnsafe,
      heavyConcurrency,
      wireFns,
      touchesPublicApi,
      isTerminalPublic,
      execFnCount: execFns.length,
      sourceFileCount: w.chunk.sourceFiles.length,
      deferredCycleDepCount: deferredCycleDeps.length,
    });

    return {
      id: w.id,
      unitId: w.unitId,
      name: w.chunk.name,
      description: `Migrate ${w.chunk.sourceFiles.join(', ')} into ${w.chunk.ownedPaths.join(', ')}`,
      sourceFiles: [...w.chunk.sourceFiles],
      ...(w.chunk.sourceRanges ? { sourceRanges: w.chunk.sourceRanges } : {}),
      symbolNames: [...new Set(w.chunk.symbols.map((s) => s.name))].sort(cmp),
      ...(w.chunk.symbols.length > 0 ? { symbolIds: [...new Set(w.chunk.symbols.map((s) => s.id))].sort((a, b) => a - b) } : {}),
      ownedPaths: [...w.chunk.ownedPaths],
      dependsOn: [...w.deps].sort(cmp),
      difficulty,
      difficultyScore,
      maxCyclomatic,
      crossUnitFanIn,
      crossUnitFanOut,
      ...(deferredCycleDeps.length > 0 ? { deferredCycleDeps } : {}),
      estimatedLines: w.chunk.estimatedLines,
      acceptanceCriteria: [
        `Implement assigned symbols in ${w.chunk.ownedPaths.join(', ')} without leaving placeholder stubs.`,
        `Satisfy unit compilation and tests for unit "${w.unitId}".`,
      ],
      isFacadeOrShared,
      touchesPublicApi,
      touchesConcurrencyOrUnsafe,
      fanOut,
    };
  });

  const widthReport = computeEffectiveParallelWidth(tasks);
  const cycleBreaks = normalizeCycleBreaks(proposal.cycleBreaks);
  const boundaryContracts = normalizeBoundaryContracts(proposal, units);
  const planHash = createHash('sha256')
    .update(
      JSON.stringify({
        units,
        tasks,
        ...(cycleBreaks.length > 0 ? { cycleBreaks } : {}),
        ...(boundaryContracts.length > 0 ? { boundaryContracts } : {}),
        effectiveParallelWidth: widthReport.effectiveParallelWidth,
        serializationRatio: widthReport.serializationRatio,
      }),
    )
    .digest('hex');

  const plan = FrozenPlanSchema.parse({
    planHash,
    units,
    tasks,
    cycleBreaks,
    ...(boundaryContracts.length > 0 ? { boundaryContracts } : {}),
    effectiveParallelWidth: widthReport.effectiveParallelWidth,
    serializationRatio: widthReport.serializationRatio,
    createdAt: options.createdAt ?? new Date().toISOString(),
  });

  return { plan, widthReport };
}
