import { isDeepStrictEqual } from 'node:util';
import type {
  ObligationRecord, ObligationWitness, Stage5AuditShardSnapshot, Stage5ObligationVerdictEvidence,
  UnitCertificate,
} from '../../../spec/contracts.js';
import { resolveSourceAssetRole, type OperatorWaiver } from '../../../spec/schema.js';
import {
  evaluateAuditDebt, evaluateObligationClosure, findMatchingObligationWaiver,
  formatObligationClosureReason, isPassingBehavioralOracle,
} from '../../../verification/index.js';
import { normalizeGitPath } from '../../../workspace/paths.js';
import { verificationProfileId } from '../../convergence/helpers.js';
import type { PipelineContext } from '../../runtime/context.js';
import { createSourceParityEvidenceCheck } from './source-parity.js';

function matchTreeArtifacts(entries: ReadonlyMap<string, { readonly oid: string }>, rawPath: string) {
  const path = normalizeGitPath(rawPath);
  if (!path) return;
  const paths = entries.has(path) ? [path] : [...entries.keys()]
    .filter(file => file.startsWith(`${path}/`)).sort((a, b) => a.localeCompare(b));
  if (paths.length) return { paths, blobOids: Object.fromEntries(paths.map(file => [file, entries.get(file)!.oid])) };
}

export async function settleRemainingObligations(
  ctx: PipelineContext,
  treeOid: string,
  auditShards: readonly Stage5AuditShardSnapshot[],
  reverifyIds?: ReadonlySet<string>,
): Promise<void> {
  const generation = ctx.getGeneration();
  const profile = verificationProfileId(ctx.spec);
  const subject = { treeOid, verificationProfileId: profile };
  const gates = ctx.ledger.listEffectiveGateResults(generation, treeOid).filter(g =>
    g.passed && !g.deferred && g.evidence?.['verificationProfileId'] === profile);
  const oracle = gates.findLast(isPassingBehavioralOracle);
  const executable = gates.findLast(g => g.evidence?.['gateKind'] === 'build' || g.evidence?.['gateKind'] === 'test');
  const profiles = new Map(ctx.spec.source.buildProfiles.map(p => [p.name, p]));
  const assets = new Map(ctx.spec.source.assets.map(a => [normalizeGitPath(a.path) ?? a.path.trim(), a]));
  const checkParity = createSourceParityEvidenceCheck(ctx, treeOid);
  const verdicts = new Map<string, Stage5ObligationVerdictEvidence & { shardId: string }>();
  for (const shard of auditShards) {
    if (!shard.lastPassed) continue;
    for (const [id, verdict] of Object.entries(shard.obligationVerdicts ?? {})) {
      if (verdict.treeOid !== treeOid) continue;
      if (verdicts.has(id)) throw new Error(`Multiple verdict owners for obligation ${id} on ${treeOid}`);
      verdicts.set(id, { ...verdict, shardId: shard.shardId });
    }
  }

  let entries: Awaited<ReturnType<typeof ctx.gitRepo.readTreeEntries>> | undefined;
  async function evidenceFor(ob: ObligationRecord): Promise<ObligationWitness | { unavailable: string } | undefined> {
    const verdict = verdicts.get(ob.id);
    const audit = verdict && {
      ...subject, kind: 'auditor-verdict' as const, shardId: verdict.shardId, verdict: verdict.status,
      evidenceText: verdict.evidence, summary: verdict.evidence,
    };
    if (ob.kind === 'stage4-source-parity') {
      const sourceParity = await checkParity(ob, verdict);
      return audit && sourceParity ? { ...audit, sourceParity } : undefined;
    }
    if (ob.kind === 'audit-debt') {
      if (!audit || ob.id.startsWith('routed-audit:')) return audit;
      if (!oracle) return;
      const commands = oracle.evidence?.['commandsRun'];
      if (!Array.isArray(commands)) throw new Error(`Oracle ${oracle.gateName} has no recorded commands`);
      return {
        ...subject, kind: 'behavioral-oracle', gateName: oracle.gateName,
        commandsRun: commands.filter((c): c is string => typeof c === 'string' && !!c.trim()),
        provenance: `auditor-shard:${audit.shardId}`,
        summary: `${audit.evidenceText} (confirmed by oracle "${oracle.gateName}")`,
      };
    }
    if (ob.kind === 'build-profile' || ob.kind === 'boundary-contract') {
      const build = ob.kind === 'build-profile';
      const platform = build && profiles.get(ob.subject)?.platform;
      if (platform && platform !== process.platform) {
        return { unavailable: `Build profile "${ob.subject}" targets platform "${platform}", unavailable on host "${process.platform}"` };
      }
      const gate = gates.findLast(g => build
        ? g.evidence?.['gateKind'] === 'build' && g.evidence['buildProfile'] === ob.subject
        : ob.unitId !== undefined && g.evidence?.['gateKind'] === 'contract-witness' && g.evidence['boundaryId'] === ob.unitId);
      if (gate) {
        const command = gate.evidence?.[build ? 'effectiveCommand' : 'witnessCommand'];
        return {
          ...subject, kind: 'command', gateName: gate.gateName, exitCode: 0, passed: true,
          ...(typeof command === 'string' ? { command } : {}),
          provenance: build ? (audit ? `auditor-shard:${audit.shardId}` : `build-profile:${ob.subject}`) : `boundary:${ob.unitId}`,
          summary: build
            ? `Build profile "${ob.subject}" verified on host "${process.platform}" via passing profile build "${gate.gateName}"`
            : `Boundary contract "${ob.subject}" verified by passing witness "${gate.gateName}" for boundary "${ob.unitId}"`,
        };
      }
      if (build && !ctx.spec.target.commands.build) {
        return { unavailable: `Build profile "${ob.subject}" has no profile build witness because target.commands.build is not configured` };
      }
    }
    if (ob.kind === 'non-code-asset') {
      const asset = assets.get(normalizeGitPath(ob.subject) ?? ob.subject.trim());
      entries ??= await ctx.gitRepo.readTreeEntries(treeOid);
      const matched = matchTreeArtifacts(entries, asset?.targetPath ?? ob.subject);
      if (matched) {
        const preview = matched.paths.slice(0, 3).join(', ');
        const suffix = matched.paths.length > 3 ? ` (+${matched.paths.length - 3} more)` : '';
        return {
          kind: 'verified-artifact', treeOid, ...matched, provenance: `git-tree:${treeOid.slice(0, 12)}`,
          summary: `Verified non-code asset "${ob.subject}" in candidate tree at ${preview}${suffix}`,
        };
      }
      const role = asset && resolveSourceAssetRole(asset);
      if (!audit || !role || role === 'deliverable') return;
      const summary = `Non-deliverable ${role} asset "${ob.subject}" audited by shard "${audit.shardId}": ${audit.evidenceText}`;
      return { ...audit, summary, evidenceText: summary, provenance: `asset-role:${role}` };
    }
    if (audit && executable && (ob.kind === 'entry-point' || ob.kind === 'boundary-contract')) {
      const label = ob.kind === 'entry-point' ? 'Entry point' : 'Boundary contract';
      const summary = `${label} "${ob.subject}" verified by passing shard "${audit.shardId}" and gate "${executable.gateName}": ${audit.evidenceText}`;
      return { ...audit, summary, evidenceText: summary, provenance: `gate:${executable.gateName}` };
    }
  }

  // Read asynchronous Git evidence before entering the synchronous, generation-fenced edit.
  const candidates = ctx.obligationLedger.list().filter(ob => ob.status === 'open' || ob.kind === 'stage4-source-parity'
    || (ob.status === 'discharged' && reverifyIds?.has(ob.id)));
  const decisions: Array<{
    ob: ObligationRecord;
    waiver?: OperatorWaiver;
    evidence?: ObligationWitness | { unavailable: string };
  }> = [];
  for (const ob of candidates) {
    const waiver = ob.kind === 'stage4-source-parity' ? undefined : findMatchingObligationWaiver(ctx.spec.policy.waivers, ob);
    decisions.push({ ob, waiver, evidence: waiver ? undefined : await evidenceFor(ob) });
  }
  ctx.obligationLedger.edit(generation, draft => {
    for (const { ob, waiver, evidence } of decisions) {
      if (!isDeepStrictEqual(draft.get(ob.id), ob)) throw new Error(`Obligation ${ob.id} changed during settlement`);
      if (waiver) draft.waive(ob.id, waiver);
      else if (evidence && 'unavailable' in evidence) draft.markUnverified(ob.id, evidence.unavailable);
      else if (evidence) draft.discharge(ob.id, evidence);
      else if (ob.status === 'discharged' || ob.kind === 'stage4-source-parity') draft.reopen(ob.id);
    }
  });
}

export function requireClosedObligations(
  ctx: PipelineContext, boundary: 'verified' | 'final', treeOid: string, unitCertificates: readonly UnitCertificate[],
): void {
  const obligations = ctx.obligationLedger.list();
  const closure = evaluateObligationClosure({
    obligations, expectedTreeOid: treeOid, unitCertificates, safePoints: ctx.ledger.listSafePoints(),
  });
  if (!closure.closed) {
    throw new Error(`Stage 5 Obligation Ledger not closed before safe/${boundary}: ${formatObligationClosureReason(closure)}`);
  }
  const { openAuditDebtUnits: unsettled } = evaluateAuditDebt(unitCertificates, obligations, treeOid);
  if (unsettled.length) {
    throw new Error(`Stage 5 cannot certify safe/${boundary} while provisional unit(s) carry unwaived open audit debt: ${unsettled.join(', ')}`);
  }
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
        draft.discharge(orig.id, orig.evidenceTreeOid, orig.witness ?? orig.evidence);
      } else if (orig.status === 'unverified' && orig.evidence) {
        draft.markUnverified(orig.id, orig.evidence);
      } else if (orig.status === 'waived') {
        const waiver = findMatchingObligationWaiver(ctx.spec.policy.waivers, orig);
        if (waiver) draft.waive(orig.id, waiver);
      }
    }
  });
}
