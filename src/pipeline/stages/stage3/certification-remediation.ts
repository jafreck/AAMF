import { getMigrationPolicy } from '../../../policy/index.js';
import type { GateFinding, GateResult, UnitAuditWip } from '../../../spec/index.js';
import {
  buildDiagnosticPack,
  determineUnitCertificationStatus,
  getStructuralBlockingAuditFindings,
  partitionUnitAuditRepairs,
  recordGateResultsToLedger,
} from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { isPathInsidePrefix, overlayScopedDelta } from '../../../workspace/paths.js';
import { bestEffortObservability } from '../../../util/error-policy.js';
import { normPath } from './shared.js';
import {
  dispatchUnitGateApiEvolution,
  verifyRetainedTree,
  type UnitGateOutcome,
  type UnitGateRuntime,
} from './certification-deterministic.js';
import {
  resolveAuditFindingChunk,
  type ChunkResolutionOutcome,
} from './certification-chunk.js';

export async function runAuditRemediationRound(params: {
  readonly runtime: UnitGateRuntime;
  readonly round: number;
  readonly maxAuditRounds: number;
  readonly activeBatch: readonly GateFinding[];
  readonly frozenQueue: readonly GateFinding[];
  readonly remainingFindings: readonly GateFinding[];
  readonly latestAuditResults: readonly GateResult[];
  readonly landedFindingIds: Set<string>;
  readonly initialAuditWip?: UnitAuditWip;
}): Promise<{
  readonly auditWip: UnitAuditWip;
  readonly triggeredApiEvoRebase: boolean;
  readonly landedAnyChunk: boolean;
}> {
  const {
    runtime, round, maxAuditRounds, activeBatch, frozenQueue,
    remainingFindings, latestAuditResults, landedFindingIds,
  } = params;
  const {
    ctx, unit, generation, ensureLease, releaseLease, acquireOrYieldSlot,
    workerPool, schedulePriorities, runDeterministicGates,
  } = runtime;

  const findingChunks = partitionUnitAuditRepairs(activeBatch, unit.targetPath);
  let triggeredApiEvoRebase = false;
  let landedAnyChunk = landedFindingIds.size > 0;
  const waveBase = runtime.activeTreeOid;
  const groupId = (group: readonly GateFinding[]): string => group.map((f) => f.id).sort().join('+');
  const groups = findingChunks.map((group) => ({
    id: groupId(group),
    findingIds: group.map((f) => f.id),
    repairPaths: [...new Set(group.flatMap((f) => f.repairPaths?.length ? f.repairPaths : f.filePath ? [f.filePath] : []))],
    status: 'pending' as const,
  }));

  let auditWip = params.initialAuditWip;
  if (auditWip?.round === round && auditWip.groups.length > 0) {
    for (const group of auditWip.groups) {
      if (group.status === 'landed') {
        for (const id of group.findingIds) landedFindingIds.add(id);
      }
    }
    landedAnyChunk = landedAnyChunk || landedFindingIds.size > 0;
  } else {
    const priorGroups = auditWip?.groups ?? [];
    auditWip = {
      round,
      checkpointTree: waveBase,
      frozenFindings: [...frozenQueue],
      remainingFindings: [...remainingFindings],
      waveBaseTree: waveBase,
      groups: groups.map((group) => {
        const failed = priorGroups.find((prior) => prior.id === group.id && prior.status === 'failed');
        return failed
          ? { ...group, ...(failed.candidateTree ? { candidateTree: failed.candidateTree } : {}), ...(failed.failure ? { failure: failed.failure } : {}) }
          : group;
      }),
      shardReceipts: [...latestAuditResults],
      shardAssignments: auditWip?.shardAssignments,
      pendingApiChangeRequests: [],
    };
    await runtime.saveAuditWip?.(auditWip);
  }

  if (findingChunks.length > 1) {
    ctx.logger.info(
      `Stage 3 unit "${unit.id}" audit round ${round}/${maxAuditRounds}: resolving ${activeBatch.length} finding(s) in ${findingChunks.length} repair-footprint group(s)`,
    );
  }

  const runGroup = async (chunkIdx: number, isolated: boolean, lease?: WorktreeLease, base = waveBase) => {
    const chunkLabel =
      findingChunks.length > 1
        ? ` (round ${round}/${maxAuditRounds}, chunk ${chunkIdx + 1}/${findingChunks.length})`
        : ` (round ${round}/${maxAuditRounds})`;
    return resolveAuditFindingChunk(runtime, findingChunks[chunkIdx]!, round, chunkLabel, true, isolated, base, lease);
  };

  const pendingIndexes = findingChunks.map((_, idx) => idx).filter((idx) =>
    !auditWip?.groups.some((group) => group.id === groupId(findingChunks[idx]!) && group.status === 'landed'),
  );
  const unscoped = pendingIndexes.filter((idx) =>
    findingChunks[idx]!.some((f) => !(f.repairPaths?.length ? f.repairPaths : f.filePath ? [f.filePath] : []).length),
  );
  const scoped = pendingIndexes.filter((idx) => !unscoped.includes(idx));
  await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, `audit-repair:${round}`), releaseLease);

  const conflicts = (left: readonly GateFinding[], right: readonly GateFinding[]): boolean =>
    left.some((a) => right.some((b) => {
      const ap = a.repairPaths?.length ? a.repairPaths : a.filePath ? [a.filePath] : [];
      const bp = b.repairPaths?.length ? b.repairPaths : b.filePath ? [b.filePath] : [];
      return ap.some((p) => bp.some((q) => normPath(p) === normPath(q) || isPathInsidePrefix(p, q) || isPathInsidePrefix(q, p)));
    }));

  const results = new Map<number, ChunkResolutionOutcome>();
  const baseByIdx = new Map<number, string>();
  const scheduled = new Set<number>();
  while (scheduled.size < scoped.length) {
    const spare = ctx.spec.agents.concurrency - workerPool.activeCount + 1;
    const parallel = workerPool.pendingCount === 0 ? Math.min(4, spare, scoped.length) : 1;
    const first = scoped.find((idx) => !scheduled.has(idx))!;
    const batch = [first];
    const remaining = scoped.filter((idx) => !scheduled.has(idx) && idx !== first);
    for (const idx of remaining) {
      if (batch.some((other) => conflicts(findingChunks[other]!, findingChunks[idx]!))) continue;
      if (batch.length >= Math.max(1, parallel)) break;
      batch.push(idx);
    }
    for (const idx of batch) scheduled.add(idx);
    for (const idx of scoped.filter((idx) => !scheduled.has(idx) && batch.some((other) => conflicts(findingChunks[other]!, findingChunks[idx]!)))) {
      scheduled.add(idx);
    }
    const settled = await Promise.allSettled(batch.map(async (idx, position) => {
      baseByIdx.set(idx, waveBase);
      if (batch.length === 1 || !runtime.withIsolatedLease) {
        results.set(idx, await runGroup(idx, false));
        return;
      }
      const run = async () => runtime.withIsolatedLease!(waveBase, async (lease) => runGroup(idx, true, lease));
      if (position === 0) results.set(idx, await run());
      else {
        const slot = await workerPool.acquire(schedulePriorities.getUnitGatePriority(unit.id, `audit-group:${round}:${idx}`), ctx.signal);
        try { results.set(idx, await run()); } finally { slot.release(); }
      }
    }));
    const failed = settled.find((entry) => entry.status === 'rejected');
    if (failed) throw failed.reason;
  }

  const ordered = [...scoped, ...unscoped].sort(
    (a, b) => Number(results.get(a)?.status === 'api-pending') - Number(results.get(b)?.status === 'api-pending'),
  );
  for (const idx of ordered) {
    const chunkLabel = ` (round ${round}/${maxAuditRounds}, chunk ${idx + 1}/${findingChunks.length})`;
    if (!results.has(idx)) {
      baseByIdx.set(idx, runtime.activeTreeOid);
      results.set(idx, await runGroup(idx, false, undefined, runtime.activeTreeOid));
    }
    let outcome = results.get(idx)!;
    if (outcome.status === 'api-pending') {
      const evo = await dispatchUnitGateApiEvolution(runtime, outcome.request, round, `audit group ${idx + 1}`);
      if (evo.merged && evo.rebasedTreeOid) {
        runtime.activeTreeOid = evo.rebasedTreeOid;
        let overlayPassed = false;
        if (outcome.candidateTree) {
          const candidate = await overlayScopedDelta(
            ctx.gitRepo, baseByIdx.get(idx) ?? waveBase, outcome.candidateTree, runtime.activeTreeOid, outcome.paths,
          );
          const lease = await ensureLease(candidate);
          await ctx.gitRepo.materializeTreeToDir(candidate, lease.path);
          const det = await runDeterministicGates(lease.path, candidate, lease.env, lease.cacheDir);
          recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);
          if (det.passed) {
            overlayPassed = true;
            runtime.activeTreeOid = candidate;
            runtime.detResults = det.results;
            runtime.evidenceClass = det.evidenceClass;
          } else {
            auditWip = {
              ...auditWip,
              groups: auditWip.groups.map((g) =>
                g.id === groupId(findingChunks[idx]!) ? { ...g, status: 'failed', candidateTree: candidate, failure: buildDiagnosticPack(det.failedResults).summary } : g,
              ),
            };
            await runtime.saveAuditWip?.(auditWip);
          }
        }
        if (!overlayPassed) await verifyRetainedTree(runtime, runtime.activeTreeOid);
        await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-audit-rebase');
        triggeredApiEvoRebase = true;
        break;
      }
      outcome = await runGroup(idx, false, undefined, runtime.activeTreeOid);
    }

    if (outcome.status === 'rebased') {
      runtime.activeTreeOid = outcome.treeOid;
      if (outcome.detResults && outcome.evidenceClass) {
        runtime.detResults = outcome.detResults;
        runtime.evidenceClass = outcome.evidenceClass;
      } else {
        await verifyRetainedTree(runtime, runtime.activeTreeOid);
      }
      await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-audit-rebase');
      triggeredApiEvoRebase = true;
      break;
    }

    if (outcome.status === 'skipped') {
      auditWip = {
        ...auditWip,
        groups: auditWip.groups.map((g) =>
          g.id === groupId(findingChunks[idx]!) ? { ...g, status: 'failed', failure: 'Resolver produced no verified candidate' } : g,
        ),
      };
      await runtime.saveAuditWip?.(auditWip);
      continue;
    }

    if (outcome.status === 'landed') {
      const combined = await ctx.gitRepo.mergeTrees(baseByIdx.get(idx) ?? waveBase, runtime.activeTreeOid, outcome.treeOid);
      if (!combined.clean || !combined.treeOid) {
        ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} conflicts; preserving candidate ${outcome.treeOid}`);
        auditWip = {
          ...auditWip,
          groups: auditWip.groups.map((g) =>
            g.id === groupId(findingChunks[idx]!) ? { ...g, status: 'failed', candidateTree: outcome.treeOid, failure: combined.conflictedPaths.join(', ') } : g,
          ),
        };
        await runtime.saveAuditWip?.(auditWip);
        continue;
      }
      const mergedTree = combined.treeOid;
      if (mergedTree !== runtime.activeTreeOid) {
        const lease = await ensureLease(mergedTree);
        await ctx.gitRepo.materializeTreeToDir(mergedTree, lease.path);
        const mergedDet = await runDeterministicGates(lease.path, mergedTree, lease.env, lease.cacheDir);
        recordGateResultsToLedger(ctx, generation, 'unit', unit.id, mergedDet.results);
        if (!mergedDet.passed) {
          ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} regressed combined verification; preserving candidate ${outcome.treeOid}`);
          auditWip = {
            ...auditWip,
            groups: auditWip.groups.map((g) =>
              g.id === groupId(findingChunks[idx]!) ? { ...g, status: 'failed', candidateTree: outcome.treeOid, failure: buildDiagnosticPack(mergedDet.failedResults).summary } : g,
            ),
          };
          await runtime.saveAuditWip?.(auditWip);
          await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, lease.path);
          continue;
        }
        runtime.detResults = mergedDet.results;
        runtime.evidenceClass = mergedDet.evidenceClass;
      }
      for (const id of outcome.resolvedIds) landedFindingIds.add(id);
      runtime.activeTreeOid = mergedTree;
      landedAnyChunk = true;
      auditWip = {
        ...auditWip,
        checkpointTree: runtime.activeTreeOid,
        groups: auditWip.groups.map((g) =>
          g.id === groupId(findingChunks[idx]!) ? { ...g, status: 'landed', candidateTree: outcome.treeOid } : g,
        ),
      };
      await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-audit-resolver', auditWip);
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" landed audit resolver chunk${chunkLabel}: resolved ${outcome.resolvedIds.length} finding(s), ${outcome.changedPaths.length} file(s) changed`,
      );
    }
  }

  return { auditWip, triggeredApiEvoRebase, landedAnyChunk };
}

export async function finalizeUnitCertification(
  runtime: UnitGateRuntime,
  remainingFindings: readonly GateFinding[],
  latestAuditResults: readonly GateResult[],
): Promise<UnitGateOutcome> {
  const { ctx, unit, generation } = runtime;
  const policyEngine = getMigrationPolicy(ctx);
  const certStatus = determineUnitCertificationStatus({
    deterministicPassed: true,
    remainingAuditFindings: remainingFindings,
    auditRoundsExhausted: true,
    waivers: ctx.spec.policy.waivers,
    unitId: unit.id,
  });
  const settlement = policyEngine.unit.decideAuditSettlement({ certStatus, remainingFindings });

  if (settlement.kind === 'block') {
    const structuralBlockers = getStructuralBlockingAuditFindings(
      settlement.remainingFindings,
      ctx.spec.policy.waivers,
      unit.id,
    );
    const details = (structuralBlockers.length > 0 ? structuralBlockers : settlement.remainingFindings)
      .map((f) => `[${f.severity}/${f.category}] ${f.id}: ${f.message}`)
      .join('; ');
    ctx.ledger.upsertUnit(generation, {
      unitId: unit.id,
      packageName: unit.packageName,
      targetPath: unit.targetPath,
      status: 'blocked',
    });
    ctx.progress.onUnitFailed(unit.id);
    await bestEffortObservability(
      `Stage 3 audit block progress snapshot for unit ${unit.id}`,
      () => ctx.progress.writeSnapshot(ctx.stateDir),
      ctx.logger,
    );
    throw new Error(
      `Unit "${unit.id}" blocked on structural completeness audit finding(s) (cannot certify as provisional): ${details}`,
    );
  }

  return {
    certStatus: settlement.kind,
    evidenceClass: runtime.evidenceClass,
    treeOid: runtime.activeTreeOid,
    checks: [...runtime.detResults, ...latestAuditResults],
    openAuditDebt: settlement.openAuditDebt,
  };
}
