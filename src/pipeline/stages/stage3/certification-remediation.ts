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
  markAuditApiRequestApplied,
  persistAuditTree,
  queueAuditApiRequests,
  settleAuditApiRequest,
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
  const policyEngine = getMigrationPolicy(ctx);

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

  let auditWip: UnitAuditWip;
  const initialAuditWip = params.initialAuditWip;
  if (initialAuditWip?.round === round && initialAuditWip.groups.length > 0) {
    auditWip = initialAuditWip;
    for (const group of auditWip.groups) {
      if (group.status === 'landed') {
        for (const id of group.findingIds) landedFindingIds.add(id);
      }
    }
    landedAnyChunk = landedAnyChunk || landedFindingIds.size > 0;
  } else {
    const priorGroups = initialAuditWip?.groups ?? [];
    auditWip = {
      round,
      checkpointTree: waveBase,
      frozenFindings: [...frozenQueue],
      remainingFindings: [...remainingFindings],
      waveBaseTree: waveBase,
      groups: groups.map((group) => {
        const failed = priorGroups.find((prior) => prior.id === group.id && prior.status === 'failed');
        return failed
          ? {
              ...group,
              ...(failed.candidateTree ? { candidateTree: failed.candidateTree } : {}),
              ...(failed.candidateBaseTree ? { candidateBaseTree: failed.candidateBaseTree } : {}),
              ...(failed.failure ? { failure: failed.failure } : {}),
            }
          : group;
      }),
      shardReceipts: [...latestAuditResults],
      shardAssignments: initialAuditWip?.shardAssignments,
      apiRequests: initialAuditWip?.apiRequests ?? [],
    };
    await runtime.saveAuditWip?.(auditWip);
  }
  type AuditGroupState = UnitAuditWip['groups'][number];
  const groupState = (idx: number): AuditGroupState | undefined =>
    auditWip.groups.find((group) => group.id === groupId(findingChunks[idx]!));
  const updateGroup = (idx: number, patch: Partial<AuditGroupState>): void => {
    const id = groupId(findingChunks[idx]!);
    auditWip = { ...auditWip, groups: auditWip.groups.map((g) => g.id === id ? { ...g, ...patch } : g) };
  };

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
    return resolveAuditFindingChunk(runtime, findingChunks[chunkIdx]!, round, chunkLabel, isolated, base, lease);
  };

  const results = new Map<number, ChunkResolutionOutcome>();
  const baseByIdx = new Map<number, string>();
  // Same-round resume replays recorded API requests and verified-but-unlanded candidates without re-running the resolver.
  const replay = (idx: number): ChunkResolutionOutcome | undefined => {
    const group = groupState(idx);
    if (!group) return undefined;
    const resolvedIds = group.resolvedFindingIds ?? group.findingIds;
    const entry = group.apiRequestId ? auditWip.apiRequests.find((item) => item.id === group.apiRequestId) : undefined;
    if (entry) {
      baseByIdx.set(idx, group.candidateBaseTree ?? waveBase);
      return {
        status: 'api-pending',
        request: entry.request,
        paths: policyEngine.unit.repairPaths(unit, group.repairPaths),
        resolvedIds,
        ...(group.candidateTree ? { candidateTree: group.candidateTree } : {}),
      };
    }
    if (group.status !== 'failed' || !group.candidateTree) return undefined;
    baseByIdx.set(idx, group.candidateBaseTree ?? waveBase);
    return { status: 'landed', treeOid: group.candidateTree, changedPaths: group.repairPaths, resolvedIds };
  };

  const pendingIndexes = findingChunks.map((_, idx) => idx).filter((idx) => groupState(idx)?.status !== 'landed');
  const replayedIdx = new Set<number>();
  for (const idx of pendingIndexes) {
    const replayed = replay(idx);
    if (replayed) {
      results.set(idx, replayed);
      replayedIdx.add(idx);
    }
  }
  const unscoped = pendingIndexes.filter((idx) =>
    findingChunks[idx]!.some((f) => !(f.repairPaths?.length ? f.repairPaths : f.filePath ? [f.filePath] : []).length),
  );
  const scoped = pendingIndexes.filter((idx) => !unscoped.includes(idx));
  const scopedToRun = scoped.filter((idx) => !results.has(idx));
  await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, `audit-repair:${round}`), releaseLease);

  const conflicts = (left: readonly GateFinding[], right: readonly GateFinding[]): boolean =>
    left.some((a) => right.some((b) => {
      const ap = a.repairPaths?.length ? a.repairPaths : a.filePath ? [a.filePath] : [];
      const bp = b.repairPaths?.length ? b.repairPaths : b.filePath ? [b.filePath] : [];
      return ap.some((p) => bp.some((q) => normPath(p) === normPath(q) || isPathInsidePrefix(p, q) || isPathInsidePrefix(q, p)));
    }));

  const scheduled = new Set<number>();
  while (scheduled.size < scopedToRun.length) {
    const spare = ctx.spec.agents.concurrency - workerPool.activeCount + 1;
    const parallel = workerPool.pendingCount === 0 ? Math.min(4, spare, scopedToRun.length) : 1;
    const first = scopedToRun.find((idx) => !scheduled.has(idx))!;
    const batch = [first];
    const remaining = scopedToRun.filter((idx) => !scheduled.has(idx) && idx !== first);
    for (const idx of remaining) {
      if (batch.some((other) => conflicts(findingChunks[other]!, findingChunks[idx]!))) continue;
      if (batch.length >= Math.max(1, parallel)) break;
      batch.push(idx);
    }
    for (const idx of batch) scheduled.add(idx);
    for (const idx of scopedToRun.filter((idx) => !scheduled.has(idx) && batch.some((other) => conflicts(findingChunks[other]!, findingChunks[idx]!)))) {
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
  const overlayRebasedCandidate = async (
    idx: number,
    base: string,
    candidateTree: string,
    paths: readonly string[],
  ): Promise<boolean> => {
    const candidate = await overlayScopedDelta(ctx.gitRepo, base, candidateTree, runtime.activeTreeOid, paths);
    const lease = await ensureLease(candidate);
    await ctx.gitRepo.materializeTreeToDir(candidate, lease.path);
    const det = await runDeterministicGates(lease.path, candidate, lease.env, lease.cacheDir);
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);
    if (!det.passed) {
      updateGroup(idx, {
        status: 'failed',
        candidateTree: candidate,
        candidateBaseTree: runtime.activeTreeOid,
        failure: buildDiagnosticPack(det.failedResults).summary,
      });
      return false;
    }
    runtime.activeTreeOid = candidate;
    runtime.detResults = det.results;
    runtime.evidenceClass = det.evidenceClass;
    return true;
  };
  for (const idx of ordered) {
    const chunkLabel = ` (round ${round}/${maxAuditRounds}, chunk ${idx + 1}/${findingChunks.length})`;
    if (!results.has(idx)) {
      baseByIdx.set(idx, runtime.activeTreeOid);
      results.set(idx, await runGroup(idx, false, undefined, runtime.activeTreeOid));
    }
    let outcome = results.get(idx)!;
    let replayedCandidate = replayedIdx.has(idx) && outcome.status === 'landed';
    let retriedAfterRejection = false;
    const rerunGroup = async (): Promise<ChunkResolutionOutcome> => {
      await runtime.saveAuditWip?.(auditWip);
      baseByIdx.set(idx, runtime.activeTreeOid);
      return runGroup(idx, false, undefined, runtime.activeTreeOid);
    };
    for (;;) {
      if (outcome.status === 'api-pending') {
        const base = baseByIdx.get(idx) ?? waveBase;
        let requestId = groupState(idx)?.apiRequestId;
        if (!requestId) {
          auditWip = queueAuditApiRequests(auditWip, [outcome.request], `audit group ${idx + 1}`, groupId(findingChunks[idx]!));
          requestId = auditWip.apiRequests.at(-1)!.id;
          updateGroup(idx, {
            apiRequestId: requestId,
            resolvedFindingIds: [...outcome.resolvedIds],
            ...(outcome.candidateTree ? { candidateTree: outcome.candidateTree, candidateBaseTree: base } : {}),
          });
          await runtime.saveAuditWip?.(auditWip);
        }
        const settled = await settleAuditApiRequest(runtime, auditWip, requestId);
        auditWip = settled.state;
        if (settled.outcome !== 'rejected') {
          const overlayPassed = outcome.candidateTree
            ? await overlayRebasedCandidate(idx, base, outcome.candidateTree, outcome.paths)
            : false;
          if (!overlayPassed) await verifyRetainedTree(runtime, runtime.activeTreeOid);
          updateGroup(idx, { apiRequestId: undefined });
          auditWip = markAuditApiRequestApplied(auditWip, requestId, runtime.activeTreeOid);
          await persistAuditTree(runtime, auditWip, 'unit-gate-audit-rebase');
          triggeredApiEvoRebase = true;
          break;
        }
        updateGroup(idx, { apiRequestId: undefined });
        if (outcome.candidateTree) {
          outcome = { status: 'landed', treeOid: outcome.candidateTree, changedPaths: outcome.paths, resolvedIds: outcome.resolvedIds };
          continue;
        }
        if (retriedAfterRejection) {
          outcome = { status: 'skipped' };
          continue;
        }
        retriedAfterRejection = true;
        outcome = await rerunGroup();
        continue;
      }

      if (outcome.status === 'skipped') {
        updateGroup(idx, { status: 'failed', failure: 'Resolver produced no verified candidate' });
        await runtime.saveAuditWip?.(auditWip);
        break;
      }

      const candidateBaseTree = baseByIdx.get(idx) ?? waveBase;
      const landing = outcome;
      const combined = await ctx.gitRepo.mergeTrees(candidateBaseTree, runtime.activeTreeOid, landing.treeOid);
      let failure: string | undefined;
      if (!combined.clean || !combined.treeOid) {
        ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} conflicts; preserving candidate ${landing.treeOid}`);
        failure = combined.conflictedPaths.join(', ');
      } else if (combined.treeOid !== runtime.activeTreeOid) {
        const lease = await ensureLease(combined.treeOid);
        await ctx.gitRepo.materializeTreeToDir(combined.treeOid, lease.path);
        const mergedDet = await runDeterministicGates(lease.path, combined.treeOid, lease.env, lease.cacheDir);
        recordGateResultsToLedger(ctx, generation, 'unit', unit.id, mergedDet.results);
        if (mergedDet.passed) {
          runtime.detResults = mergedDet.results;
          runtime.evidenceClass = mergedDet.evidenceClass;
        } else {
          ctx.logger.warn(`Unit "${unit.id}" audit candidate ${chunkLabel} regressed combined verification; preserving candidate ${landing.treeOid}`);
          failure = buildDiagnosticPack(mergedDet.failedResults).summary;
          await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, lease.path);
        }
      }
      if (failure !== undefined) {
        updateGroup(idx, { status: 'failed', candidateTree: landing.treeOid, candidateBaseTree, failure });
        await runtime.saveAuditWip?.(auditWip);
        if (!replayedCandidate) break;
        // A replayed candidate that still does not land gets one fresh resolver pass on the current tree.
        replayedCandidate = false;
        outcome = await rerunGroup();
        continue;
      }
      for (const id of landing.resolvedIds) landedFindingIds.add(id);
      runtime.activeTreeOid = combined.treeOid!;
      landedAnyChunk = true;
      updateGroup(idx, { status: 'landed', candidateTree: landing.treeOid, candidateBaseTree });
      auditWip = { ...auditWip, checkpointTree: runtime.activeTreeOid };
      await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-audit-resolver', auditWip);
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" landed audit resolver chunk${chunkLabel}: resolved ${landing.resolvedIds.length} finding(s), ${landing.changedPaths.length} file(s) changed`,
      );
      break;
    }
    if (triggeredApiEvoRebase) break;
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
