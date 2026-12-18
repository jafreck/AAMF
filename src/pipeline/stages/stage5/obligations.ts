/**
 * Stage 5 attributable obligation settlement, tree-bound re-verification,
 * and finalization rollback restoration.
 *
 * @module pipeline/stages/stage5/obligations
 */

import { isDeepStrictEqual } from 'node:util';
import type { ObligationLedger } from '../../../verification/obligation-ledger.js';
import type {
  ObligationRecord,
  ObligationWitness,
  Stage5AuditShardSnapshot,
  Stage5ObligationVerdictEvidence,
} from '../../../spec/contracts.js';
import { resolveSourceAssetRole } from '../../../spec/schema.js';
import {
  findMatchingObligationWaiver,
  isPassingBehavioralOracle,
} from '../../../verification/index.js';
import { normalizeGitPath } from '../../../workspace/paths.js';
import { verificationProfileId } from '../../convergence/helpers.js';
import type { PipelineContext } from '../../runtime/context.js';
import { createSourceParityEvidenceCheck } from './source-parity.js';

function matchTreeArtifacts(
  treeEntries: ReadonlyMap<string, { readonly oid: string }>,
  rawPath: string,
): { readonly paths: readonly string[]; readonly blobOids: Readonly<Record<string, string>> } | undefined {
  const normalized = normalizeGitPath(rawPath);
  if (!normalized) return undefined;
  const exact = treeEntries.get(normalized);
  if (exact) {
    return { paths: [normalized], blobOids: { [normalized]: exact.oid } };
  }
  const prefix = `${normalized}/`;
  const matchedPaths: string[] = [];
  const blobOids: Record<string, string> = {};
  for (const [entryPath, entry] of treeEntries) {
    if (entryPath.startsWith(prefix)) {
      matchedPaths.push(entryPath);
      blobOids[entryPath] = entry.oid;
    }
  }
  if (matchedPaths.length === 0) return undefined;
  matchedPaths.sort((a, b) => a.localeCompare(b));
  return { paths: matchedPaths, blobOids };
}

export async function settleRemainingObligations(
  ctx: PipelineContext,
  targetTreeOid: string,
  operatorOraclePassed: boolean,
  auditShards: readonly Stage5AuditShardSnapshot[],
  options?: { readonly reverifyIds?: ReadonlySet<string> },
): Promise<void> {
  const generation = ctx.getGeneration();
  const profileId = verificationProfileId(ctx.spec);
  const profileByName = new Map(ctx.spec.source.buildProfiles.map((p) => [p.name, p]));
  const assetByPath = new Map(
    ctx.spec.source.assets.map((asset) => [normalizeGitPath(asset.path) ?? asset.path.trim(), asset]),
  );

  const passingGates = ctx.ledger
    .listEffectiveGateResults(generation, targetTreeOid)
    .filter((row) => row.passed && !row.deferred);
  const findLastGate = (pred: (row: (typeof passingGates)[number]) => boolean) => {
    for (let i = passingGates.length - 1; i >= 0; i--) {
      if (pred(passingGates[i]!)) return passingGates[i]!;
    }
    return undefined;
  };
  const currentProfile = (row: (typeof passingGates)[number]): boolean =>
    row.evidence?.['verificationProfileId'] === profileId;
  const passingOracleGate = findLastGate((g) => isPassingBehavioralOracle(g) && currentProfile(g));
  const executableGate = findLastGate(
    (g) => (g.evidence?.['gateKind'] === 'build' || g.evidence?.['gateKind'] === 'test') && currentProfile(g),
  );
  const findProfileBuildGate = (profileName: string) => findLastGate(
    (g) => g.evidence?.['gateKind'] === 'build' && g.evidence['buildProfile'] === profileName && currentProfile(g),
  );
  const findBoundaryWitnessGate = (boundaryId: string | undefined) => boundaryId === undefined ? undefined : findLastGate(
    (g) => g.evidence?.['gateKind'] === 'contract-witness' && g.evidence['boundaryId'] === boundaryId && currentProfile(g),
  );

  const passingShards = auditShards.filter((s) => s.lastPassed);
  const verdictByObId = new Map<string, Stage5ObligationVerdictEvidence & { readonly shardId: string }>();
  for (const shard of passingShards) {
    for (const [obId, verdict] of Object.entries(shard.obligationVerdicts ?? {})) {
      if (verdict.treeOid === targetTreeOid && !verdictByObId.has(obId)) {
        verdictByObId.set(obId, { ...verdict, shardId: shard.shardId });
      }
    }
  }

  let treeEntriesCache: ReadonlyMap<string, { readonly oid: string }> | undefined;
  const getTreeEntries = async (): Promise<ReadonlyMap<string, { readonly oid: string }>> => {
    if (!treeEntriesCache) {
      treeEntriesCache = await ctx.gitRepo.readTreeEntries(targetTreeOid);
    }
    return treeEntriesCache;
  };

  const reverifyIds = options?.reverifyIds;
  const checkParityEvidence = createSourceParityEvidenceCheck(ctx, targetTreeOid);
  const candidates = ctx.obligationLedger
    .list()
    .filter((ob) => ob.status === 'open' || ob.kind === 'stage4-source-parity'
      || (reverifyIds?.has(ob.id) === true && ob.status === 'discharged'));
  const changes: Array<(draft: ObligationLedger) => void> = [];

  const dischargeWithWitness = (ob: ObligationRecord, witness: ObligationWitness): void => {
    changes.push(draft => { draft.discharge(ob.id, witness); });
  };

  const failReverifyIfNeeded = (ob: ObligationRecord): void => {
    if (ob.status === 'discharged' && reverifyIds?.has(ob.id)) {
      changes.push(draft => { draft.reopen(ob.id); });
    }
  };

  for (const ob of candidates) {
    const coveringVerdict = verdictByObId.get(ob.id);
    if (ob.kind === 'stage4-source-parity') {
      const sourceParity = await checkParityEvidence(ob, coveringVerdict);
      if (coveringVerdict && sourceParity) {
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict', treeOid: targetTreeOid, shardId: coveringVerdict.shardId,
          verdict: 'confirmed-fixed', evidenceText: coveringVerdict.evidence, summary: coveringVerdict.evidence,
          sourceParity, verificationProfileId: profileId,
        });
      } else {
        changes.push(draft => { draft.reopen(ob.id); });
      }
      continue;
    }
    const matchingWaiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, ob);
    if (matchingWaiver) {
      changes.push(draft => { draft.waive(ob.id, matchingWaiver); });
      continue;
    }

    if (ob.kind === 'audit-debt') {
      if (coveringVerdict && (operatorOraclePassed || ob.id.startsWith('routed-audit:'))) {
        if (!ob.id.startsWith('routed-audit:') && operatorOraclePassed && passingOracleGate) {
          const rawCmds = passingOracleGate.evidence?.['commandsRun'];
          const commandsRun = Array.isArray(rawCmds)
            ? rawCmds.filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            : [];
          dischargeWithWitness(ob, {
            kind: 'behavioral-oracle',
            treeOid: targetTreeOid,
            gateName: passingOracleGate.gateName,
            commandsRun: commandsRun.length > 0 ? commandsRun : ['verify'],
            verificationProfileId: profileId,
            provenance: `auditor-shard:${coveringVerdict.shardId}`,
            summary: `${coveringVerdict.evidence} (confirmed by oracle "${passingOracleGate.gateName}")`,
          });
        } else {
          dischargeWithWitness(ob, {
            kind: 'auditor-verdict',
            treeOid: targetTreeOid,
            shardId: coveringVerdict.shardId,
            verdict: coveringVerdict.status,
            evidenceText: coveringVerdict.evidence,
            verificationProfileId: profileId,
            summary: coveringVerdict.evidence,
          });
        }
      } else {
        failReverifyIfNeeded(ob);
      }
      continue;
    }

    if (ob.kind === 'build-profile') {
      const profile = profileByName.get(ob.subject);
      if (profile?.platform && profile.platform !== process.platform) {
        changes.push(draft => { draft.markUnverified(
          ob.id,
          `Build profile "${ob.subject}" targets platform "${profile.platform}", unavailable on host "${process.platform}"`,
        ); });
        continue;
      }
      const profileBuildGate = findProfileBuildGate(ob.subject);
      if (profileBuildGate) {
        const effectiveCommand =
          typeof profileBuildGate.evidence?.['effectiveCommand'] === 'string'
            ? profileBuildGate.evidence['effectiveCommand']
            : undefined;
        dischargeWithWitness(ob, {
          kind: 'command',
          treeOid: targetTreeOid,
          gateName: profileBuildGate.gateName,
          ...(effectiveCommand ? { command: effectiveCommand } : {}),
          exitCode: 0,
          passed: true,
          verificationProfileId: profileId,
          provenance: coveringVerdict ? `auditor-shard:${coveringVerdict.shardId}` : `build-profile:${ob.subject}`,
          summary: `Build profile "${ob.subject}" verified on host "${process.platform}" via passing profile build "${profileBuildGate.gateName}"`,
        });
        continue;
      }
      if (!ctx.spec.target.commands.build) {
        changes.push(draft => { draft.markUnverified(
          ob.id,
          `Build profile "${ob.subject}" has no profile build witness because target.commands.build is not configured`,
        ); });
      } else {
        failReverifyIfNeeded(ob);
      }
      continue;
    }

    if (ob.kind === 'non-code-asset') {
      const assetKey = normalizeGitPath(ob.subject) ?? ob.subject.trim();
      const asset = assetByPath.get(assetKey);
      const role = asset ? resolveSourceAssetRole(asset) : 'deliverable';
      const expectedTargetPath = asset?.targetPath ?? ob.subject;
      const treeEntries = await getTreeEntries();
      const matched = matchTreeArtifacts(treeEntries, expectedTargetPath);
      if (matched) {
        const preview = matched.paths.slice(0, 3).join(', ');
        const suffix = matched.paths.length > 3 ? ` (+${matched.paths.length - 3} more)` : '';
        dischargeWithWitness(ob, {
          kind: 'verified-artifact',
          treeOid: targetTreeOid,
          paths: [...matched.paths],
          blobOids: { ...matched.blobOids },
          provenance: `git-tree:${targetTreeOid.slice(0, 12)}`,
          summary: `Verified non-code asset "${ob.subject}" in candidate tree at ${preview}${suffix}`,
        });
        continue;
      }
      if (role !== 'deliverable' && coveringVerdict) {
        const evidenceText = `Non-deliverable ${role} asset "${ob.subject}" audited by shard "${coveringVerdict.shardId}": ${coveringVerdict.evidence}`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringVerdict.shardId,
          verdict: coveringVerdict.status,
          evidenceText,
          verificationProfileId: profileId,
          provenance: `asset-role:${role}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
      continue;
    }

    if (ob.kind === 'boundary-contract') {
      const boundaryGate = findBoundaryWitnessGate(ob.unitId);
      if (boundaryGate) {
        const witnessCommand =
          typeof boundaryGate.evidence?.['witnessCommand'] === 'string'
            ? boundaryGate.evidence['witnessCommand']
            : undefined;
        dischargeWithWitness(ob, {
          kind: 'command',
          treeOid: targetTreeOid,
          gateName: boundaryGate.gateName,
          ...(witnessCommand ? { command: witnessCommand } : {}),
          exitCode: 0,
          passed: true,
          verificationProfileId: profileId,
          provenance: `boundary:${ob.unitId}`,
          summary: `Boundary contract "${ob.subject}" verified by passing witness "${boundaryGate.gateName}" for boundary "${ob.unitId}"`,
        });
        continue;
      }
      if (coveringVerdict && executableGate) {
        const evidenceText = `Boundary contract "${ob.subject}" verified by passing shard "${coveringVerdict.shardId}" and gate "${executableGate.gateName}": ${coveringVerdict.evidence}`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringVerdict.shardId,
          verdict: coveringVerdict.status,
          evidenceText,
          verificationProfileId: profileId,
          provenance: `gate:${executableGate.gateName}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
      continue;
    }

    if (ob.kind === 'entry-point') {
      if (coveringVerdict && executableGate) {
        const evidenceText = `Entry point "${ob.subject}" verified by passing shard "${coveringVerdict.shardId}" and gate "${executableGate.gateName}": ${coveringVerdict.evidence}`;
        dischargeWithWitness(ob, {
          kind: 'auditor-verdict',
          treeOid: targetTreeOid,
          shardId: coveringVerdict.shardId,
          verdict: coveringVerdict.status,
          evidenceText,
          verificationProfileId: profileId,
          provenance: `gate:${executableGate.gateName}`,
          summary: evidenceText,
        });
        continue;
      }
      failReverifyIfNeeded(ob);
    }
  }
  ctx.obligationLedger.edit(generation, draft => {
    for (const before of candidates) {
      if (!isDeepStrictEqual(draft.get(before.id), before)) {
        throw new Error(`Obligation ${before.id} changed during settlement`);
      }
    }
    for (const change of changes) change(draft);
  });
}

export function restoreObligationSnapshot(
  ctx: PipelineContext,
  generation: number,
  snapshot: readonly ObligationRecord[],
): void {
  ctx.obligationLedger.edit(generation, draft => {
    for (const orig of snapshot) {
      if (orig.status === 'open') {
        draft.reopen(orig.id);
      } else if (orig.status === 'discharged' && orig.evidenceTreeOid) {
        if (orig.witness) draft.discharge(orig.id, orig.witness);
        else draft.discharge(orig.id, orig.evidenceTreeOid, orig.evidence);
      } else if (orig.status === 'unverified' && orig.evidence) {
        draft.markUnverified(orig.id, orig.evidence);
      } else if (orig.status === 'waived') {
        const waiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, orig);
        if (waiver) draft.waive(orig.id, waiver);
      }
    }
  });
}
