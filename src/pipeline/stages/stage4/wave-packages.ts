import { buildDiagnosticPack, computeFindingId } from '../../../verification/index.js';
import type { GateFinding, GateResult, RemediationBatch, RemediationPackage } from '../../../spec/contracts.js';
import type { RemediationContext } from '../../convergence/repair-planning.js';
import type { PipelineContext } from '../../runtime/context.js';
import type { Stage4LoopStateHolder } from './convergence-loop.js';
import {
  filterFindingsForCluster,
  mergeOwnershipBlockedFindings,
  resolveClusterPathBoundaries,
  validateOwnershipBlockedFindings,
  type Stage4FailureCluster,
} from './wave-clustering.js';

/** Freeze the Stage 4 cluster assignment, including ownership, before any worker starts. */
export function createWavePackages(
  ctx: PipelineContext,
  clusters: readonly Stage4FailureCluster[],
  results: readonly GateResult[],
): { findings: GateFinding[]; packages: RemediationPackage[] } {
  const boundaries = resolveClusterPathBoundaries(clusters, ctx.frozenPlan?.units);
  const diagnostics = buildDiagnosticPack(results, { maxFindings: Number.MAX_SAFE_INTEGER }).findings;
  const exactFindings = new Map(results.filter((gate) => !gate.passed).flatMap((gate) =>
    gate.findings.map((finding) => [computeFindingId(gate.gateName, finding), finding] as const)));
  const findings = new Map<string, GateFinding>();
  const packages = clusters.map((cluster): RemediationPackage => {
    const { ownedPaths, siblingOwnedPaths } = boundaries.get(cluster.clusterIndex)!;
    const assigned = filterFindingsForCluster(diagnostics, cluster, ownedPaths, siblingOwnedPaths);
    const ownershipFindings: NonNullable<RemediationPackage['ownership']>['findings'] = [];
    for (const { id, rawId, gateName, tier: _tier, occurrences: _count, ...diagnostic } of assigned) {
      findings.set(id, { ...(exactFindings.get(id) ?? diagnostic), id });
      ownershipFindings.push({ id, rawId, gateName });
    }
    for (const item of cluster.items) {
      const id = item.diagnosticFindingId ?? item.findingId ?? item.subject;
      if (!findings.has(id)) findings.set(id, {
        id, severity: 'critical', category: 'verification-failure', message: item.reason,
        filePath: item.filePath, repairPaths: item.repairPaths ? [...item.repairPaths] : undefined,
      });
      ownershipFindings.push({ id, rawId: item.findingId, gateName: item.gateName, subject: item.subject });
    }
    return {
      id: cluster.clusterId,
      title: cluster.label,
      findingIds: [...new Set(ownershipFindings.map(({ id }) => id))],
      targetUnits: [...cluster.targetUnits],
      affectedPaths: [...ownedPaths],
      designBrief: cluster.summary,
      antiPatterns: ['Do not edit sibling-owned paths or weaken tests to hide parity failures.'],
      verificationHint: 'Prefer a focused reproduction, then ensure build, lint and tests pass.',
      status: 'pending',
      ownership: { siblingPaths: [...siblingOwnedPaths], findings: ownershipFindings, families: [...cluster.families], itemCount: cluster.items.length },
    };
  });
  return { findings: [...findings.values()], packages };
}

export function ownershipReportValidator(ctx: PipelineContext): NonNullable<RemediationContext['validateOwnershipReport']> {
  return (pkg, output) => {
    if (!pkg.ownership) return [];
    const result = validateOwnershipBlockedFindings({
      output,
      cluster: {
        clusterId: pkg.id,
        label: pkg.title,
        items: pkg.ownership.findings.flatMap(({ id, rawId, gateName, subject }) => subject === undefined ? [] :
          [{ diagnosticFindingId: id, findingId: rawId, gateName, subject }]),
      },
      clusterFindings: pkg.ownership.findings,
      boundaries: { ownedPaths: pkg.affectedPaths, siblingOwnedPaths: pkg.ownership.siblingPaths },
    });
    if (result.rejectedReasons.length) {
      ctx.logger.warn(`Stage 4 wave ${pkg.id} ignored invalid ownership reports: ${result.rejectedReasons.join('; ')}`);
    }
    return result.accepted;
  };
}

export function recordOwnershipHandoff(
  ctx: PipelineContext, holder: Stage4LoopStateHolder, scopeLabel: string, batch: RemediationBatch,
): void {
  const reported = batch.packages.flatMap((pkg) => pkg.ownershipBlocked ?? []);
  if (reported.length === 0) return;
  holder.pendingSerialHandoff = ctx.ledger.saveStage4PendingHandoff(ctx.getGeneration(), {
    scopeLabel, sourceRound: batch.sourceRound, baseTreeOid: batch.lastPromotedTree,
    blockedFindings: mergeOwnershipBlockedFindings([holder.pendingSerialHandoff?.blockedFindings, reported]),
  });
}
