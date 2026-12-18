import type { GateFinding, GateResult, UnitAuditWip } from '../../../spec/index.js';
import {
  buildDiagnosticPack,
  determineUnitCertificationStatus,
  getStructuralBlockingAuditFindings,
  partitionUnitAuditRepairs,
} from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { buildConflictComponents, effectiveRepairPaths, isPathInsidePrefix, normalizeUnitTargetPath, overlayScopedDelta } from '../../../workspace/paths.js';
import { runStage3FanOut } from './ready-units.js';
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
    ctx, unit, ensureLease, releaseLease, acquireOrYieldSlot, releaseSlot,
    workerPool, schedulePriorities, runDeterministicGates, withIsolatedLease,
  } = runtime;

  let triggeredApiEvoRebase = false;
  let landedAnyChunk = landedFindingIds.size > 0;
  const waveBase = runtime.activeTreeOid;
  const groupId = (group: readonly GateFinding[]): string => group.map((f) => f.id).sort().join('+');

  let auditWip = params.initialAuditWip;
  let findingChunks: GateFinding[][];
  if (auditWip?.round === round && auditWip.groups.length > 0) {
    const byId = new Map(remainingFindings.map(finding => [finding.id, finding]));
    findingChunks = auditWip.groups.map(group => group.findingIds.map(id => {
      const finding = byId.get(id);
      if (!finding) throw new Error(`Unit "${unit.id}" audit group "${group.id}" has no recorded finding "${id}"`);
      return finding;
    }));
    for (const group of auditWip.groups) {
      if (group.status === 'landed') {
        for (const id of group.findingIds) landedFindingIds.add(id);
      }
    }
    landedAnyChunk = landedAnyChunk || landedFindingIds.size > 0;
  } else {
    findingChunks = partitionUnitAuditRepairs(activeBatch, unit.targetPath, ctx.languagePack);
    const priorGroups = auditWip?.groups ?? [];
    auditWip = {
      round,
      checkpointTree: waveBase,
      frozenFindings: [...frozenQueue],
      remainingFindings: [...remainingFindings],
      waveBaseTree: waveBase,
      groups: findingChunks.map((chunk) => {
        const id = groupId(chunk);
        const group = {
          id,
          findingIds: chunk.map(finding => finding.id),
          repairPaths: [...new Set(chunk.flatMap(effectiveRepairPaths))],
          status: 'pending' as const,
        };
        const failed = priorGroups.find((prior) => prior.id === id && prior.status === 'failed');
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

  const runGroup = async (chunkIdx: number, base: string, lease?: WorktreeLease, signal?: AbortSignal) => {
    const chunkLabel =
      findingChunks.length > 1
        ? ` (round ${round}/${maxAuditRounds}, chunk ${chunkIdx + 1}/${findingChunks.length})`
        : ` (round ${round}/${maxAuditRounds})`;
    const execution = signal ? { ...runtime, ctx: { ...ctx, signal } } : runtime;
    return resolveAuditFindingChunk(execution, findingChunks[chunkIdx]!, round, chunkLabel, true, lease !== undefined, base, lease);
  };

  const unitPath = normalizeUnitTargetPath(unit.targetPath);
  const pending = auditWip.groups.flatMap((group, index) => {
    if (group.status === 'landed') return [];
    const writePaths = findingChunks[index]!.flatMap(finding =>
      ctx.migrationPolicy.unit.repairPaths(unit, effectiveRepairPaths(finding)));
    const scoped = unitPath !== undefined && writePaths.every(path =>
      path !== unitPath && isPathInsidePrefix(path, unitPath));
    return [{ index, writePaths, scoped }];
  });
  const scoped = pending.filter(group => group.scoped);
  // A bounded chunk can be part of a larger conflicting repair. Those chunks
  // must run on the evolving unit tree, not independently on the wave base.
  const independent = buildConflictComponents(scoped, { paths: group => group.writePaths })
    .flatMap(component => component.length === 1 ? component : []);
  const results = new Map<number, ChunkResolutionOutcome>();
  if (independent.length > 1) {
    await releaseLease();
    releaseSlot();
    await runStage3FanOut(independent.map(({ index }) => ({ key: `repair-${index}`, payload: index })), async (idx, signal) => {
      const outcome = await withIsolatedLease(waveBase, lease => runGroup(idx, waveBase, lease, signal));
      results.set(idx, outcome);
    }, {
      flowName: `Unit "${unit.id}" audit repairs`,
      signal: ctx.signal,
      admission: {
        workerPool,
        getPriority: idx => schedulePriorities.getUnitGatePriority(unit.id, `audit-group:${round}:${idx}`),
      },
    });
  }
  if (pending.length > 0) {
    await acquireOrYieldSlot(schedulePriorities.getUnitGatePriority(unit.id, `audit-repair:${round}`), releaseLease);
  }

  const ordered = [...scoped, ...pending.filter(group => !group.scoped)].map(({ index }) => index).sort(
    (a, b) => Number(results.get(a)?.status === 'api-pending') - Number(results.get(b)?.status === 'api-pending'),
  );
  for (const idx of ordered) {
    const chunkLabel = ` (round ${round}/${maxAuditRounds}, chunk ${idx + 1}/${findingChunks.length})`;
    let base = results.has(idx) ? waveBase : runtime.activeTreeOid;
    let outcome = results.get(idx) ?? await runGroup(idx, base);
    if (outcome.status === 'api-pending') {
      const evo = await dispatchUnitGateApiEvolution(runtime, outcome.request, round, `audit group ${idx + 1}`);
      if (evo.merged && evo.rebasedTreeOid) {
        runtime.activeTreeOid = evo.rebasedTreeOid;
        let overlayPassed = false;
        if (outcome.candidateTree) {
          const candidate = await overlayScopedDelta(
            ctx.gitRepo, base, outcome.candidateTree, runtime.activeTreeOid, outcome.paths,
          );
          const lease = await ensureLease(candidate);
          await ctx.gitRepo.materializeTreeToDir(candidate, lease.path);
          const det = await runDeterministicGates(lease.path, candidate, lease.env, lease.cacheDir);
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
      base = runtime.activeTreeOid;
      outcome = await runGroup(idx, base);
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
      const combined = await ctx.gitRepo.mergeTrees(base, runtime.activeTreeOid, outcome.treeOid);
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
  const policyEngine = ctx.migrationPolicy;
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
