import { dirname } from 'node:path';
import type { ApiChangeRequest } from '../../../agents/index.js';
import { isBlockingFinding } from '../../../policy/repair.js';
import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult } from '../../../spec/index.js';
import {
  buildUnitAuditShards, partitionSinglePassUnitAuditFiles,
  type AuditFileInfo, type ChangedDiffInfo, type UnitAuditShard,
} from '../../../verification/index.js';
import { CandidateWorkspace } from '../../../workspace/index.js';
import { effectiveRepairPaths, isPathInsidePrefix, normalizeRelPath, pathsOverlapHierarchy } from '../../../workspace/paths.js';
import type { UnitAuditSweepContext } from '../../runtime/capabilities.js';
import { runWithSpan } from '../../runtime/context.js';
import { readAuditFile, runStage3Audits, type AuditAdmission, type UnitAudit } from './audit.js';
import { deferredAuditFileIdentity, deferredTaskAuditPaths } from './deferred-audit.js';

interface AuditSweepOptions extends AuditAdmission {
  readonly stableShards?: readonly UnitAuditShard[];
  readonly activeFindings?: readonly GateFinding[];
  readonly changes?: ChangedDiffInfo;
  readonly auditedFileBlobs?: Readonly<Record<string, string>>;
}

export interface AuditSweepResult {
  readonly shards: readonly UnitAuditShard[];
  readonly gateResults: readonly GateResult[];
  readonly inUnitBlockingFindings: readonly GateFinding[];
  readonly apiChangeRequests: readonly ApiChangeRequest[];
}

/** Preserve shard identities across repairs, assigning new files to a sibling's shard when possible. */
function repairShards(files: readonly AuditFileInfo[], stable?: readonly UnitAuditShard[]): UnitAuditShard[] {
  if (!stable?.length) return buildUnitAuditShards(files);
  const unassigned = new Set(files.map(f => f.path));
  const shards = stable.map(shard => ({ ...shard, files: shard.files.filter(path => unassigned.delete(path)) }));
  for (const path of unassigned) {
    const sibling = shards.find(shard => shard.files.some(file => dirname(file) === dirname(path)));
    (sibling ?? shards[0]!).files.push(path);
  }
  return shards;
}

export async function runShardedUnitAuditSweep(
  ctx: UnitAuditSweepContext, plan: FrozenPlan, unit: CompilationUnitSpec, worktreePath: string,
  treeOid: string, attempt: number, options: AuditSweepOptions,
): Promise<AuditSweepResult> {
  return runWithSpan(ctx, {
    stage: 3, kind: 'unit-gate-audit', unitId: unit.id,
    label: `Unit audit sweep ${attempt}: ${unit.id}`, meta: { attempt },
  }, async parentSpanId => {
    const generation = ctx.getGeneration();
    const { changes, activeFindings = [] } = options;
    const candidate = new CandidateWorkspace(ctx.gitRepo, worktreePath, ctx.excludeMatcher, treeOid);
    const entries = await candidate.entries();
    const deferred = deferredTaskAuditPaths(ctx, unit.id);
    const auditFiles: AuditFileInfo[] = [];
    for (const path of [...entries.keys()].sort()) {
      const text = await readAuditFile(ctx, plan, unit, candidate, path);
      if (text !== undefined) auditFiles.push({ path, estimatedLines: text.split(/\r?\n/).length });
      else if (deferred.has(path)) {
        throw new Error(`Deferred task audit requires downstream coverage of "${path}" on ${treeOid}, but this file cannot be audited`);
      }
    }
    const obligations = ctx.obligationLedger.list({ unitId: unit.id, status: 'open' });
    const { fullAuditFiles, skippedCleanAuditedFiles: skipped } = partitionSinglePassUnitAuditFiles({
      planHash: plan.planHash, unit, auditFiles, entries, deferred, auditedFileBlobs: options.auditedFileBlobs,
      unitRootBarrels: ctx.languagePack.unitRootBarrels, openUnitObligations: obligations,
    });
    const shards = skipped.length && !fullAuditFiles.length ? [] : repairShards(fullAuditFiles, options.stableShards);
    const totalShards = shards.length + Number(skipped.length > 0);
    const gate = `unit-audit:${unit.id}`;
    const scope = `compilation unit "${unit.id}" (${unit.name}) at \`${unit.targetPath}\``;
    const prior = activeFindings.map(finding => ({ finding, paths: effectiveRepairPaths(finding) }));
    // A possible repair footprint isn't a change. Read the symptom and actual changed shards,
    // then require the exact repair paths within each selected shard.
    const affected = changes && activeFindings.every(f => f.filePath)
      ? shards.filter(shard => shard.files.some(file => deferred.has(file) || changes.changedFiles.has(file)
        || activeFindings.some(f => pathsOverlapHierarchy(file, normalizeRelPath(f.filePath!)))))
      : [];
    const selected = affected.length ? affected : shards;
    const jobs: UnitAudit[] = selected.map(shard => {
      const gateName = totalShards === 1 ? gate : `${gate}:shard-${shard.shardIndex + 1}`;
      // A protocol failure did not review any part of the original assignment.
      const unchecked = prior.some(({ finding }) => finding.category === 'audit-error' && finding.id === `${gateName}:error`);
      const required = new Set(shard.files.filter(path => !changes || unchecked || deferred.has(path) || changes.changedFiles.has(path)));
      const assigned: GateFinding[] = [];
      for (const { finding, paths } of prior) {
        if (finding.category === 'audit-error') continue;
        const matches = shard.files.filter(file => paths.some(path => isPathInsidePrefix(file, path)));
        if (!paths.length || matches.length || selected.length === 1) {
          assigned.push(finding);
          for (const file of matches) required.add(file);
        }
      }
      const files = shard.files.filter(file => required.has(file));
      return {
        gateName, files, assigned, obligations, shard: { ...shard, totalShards },
        deferred: Object.fromEntries(files.filter(file => deferred.has(file))
          .map(file => [file, deferredAuditFileIdentity(entries.get(file)!)])),
        scope: [
          `Audit ${scope} — shard ${shard.label} on pinned tree ${treeOid}.`,
          `Inspect ONLY files inside \`${unit.targetPath}\`.`,
          ...(changes ? [] : ['Sweep 1: inspect EVERY assigned shard file and report EVERY genuine critical/major defect in this shard together in one complete batch.']),
        ].join('\n'),
      };
    });
    if (skipped.length) {
      ctx.logger.info(
        `Stage 3 unit "${unit.id}" Sweep 1 single-pass partition: ${fullAuditFiles.length} file(s) in full audit, ${skipped.length} unchanged task-audited file(s) covered by Seam Audit (+15% recall sample)`,
      );
      jobs.push({
        gateName: `${gate}:seam`, files: [], assigned: [], deferred: {}, obligations,
        shard: {
          shardIndex: shards.length, totalShards, label: `integration-seam (${totalShards}/${totalShards})`,
          files: [unit.targetPath], estimatedLines: 0,
        },
        scope: [
          `Cross-Task Integration & Seam Audit for ${scope} on pinned tree ${treeOid}.`,
          `The following ${skipped.length} file(s) already passed immediate task-level audit unchanged: ${skipped.join(', ')}.`,
          'Focus strictly on cross-module integration seams, public barrel re-exports, shared types/state consistency across sibling files, wiring completeness, and any unit-wide contract gaps rather than repeating single-file line-by-line reviews.',
        ].join('\n'),
      });
    }
    if (jobs.length > 1) ctx.logger.info(`Stage 3 unit "${unit.id}" running ${jobs.length} audit shard(s) concurrently`);
    else if (totalShards > 1) ctx.logger.info(`Stage 3 unit "${unit.id}" re-auditing 1/${totalShards} affected shard (${jobs[0]!.shard.label})`);
    const results = await runStage3Audits(ctx, { unit, plan, worktreePath, treeOid, generation, attempt, changes },
      { ...options, jobs, parentSpanId });

    const unreviewed = new Map(activeFindings.map(finding => [finding.id, finding]));
    const blocking = new Map<string, GateFinding>();
    const apiChangeRequests: ApiChangeRequest[] = [];
    const retain = (finding: GateFinding) => {
      if (!blocking.has(finding.id)) blocking.set(finding.id, finding);
    };
    for (const [i, { review, results: [result], passed }] of results.entries()) {
      const { gateName, assigned } = jobs[i]!;
      if (review?.request) apiChangeRequests.push(review.request);
      if (review) review.blocking.forEach(retain);
      else if (!assigned.length) result!.findings.forEach(retain);

      // A shared finding needs a passing verdict from every shard assigned to check it.
      if (passed && review?.checkedFiles.length) {
        for (const finding of assigned) unreviewed.delete(finding.id);
        if (unreviewed.get(`${gateName}:error`)?.category === 'audit-error') unreviewed.delete(`${gateName}:error`);
      } else assigned.forEach(retain);
    }
    unreviewed.forEach(retain);

    ctx.obligationLedger.edit(generation, draft => {
      for (const { finding, owningUnitId } of results.flatMap(result => result.review?.outOfUnitFindings ?? [])) {
        if (!isBlockingFinding(finding)) continue;
        const id = `routed-audit:${owningUnitId ? `owning-unit:${owningUnitId}` : 'workspace'}:${finding.id}`;
        if (!draft.get(id)) draft.seed([{
          id, kind: 'audit-debt', subject: `${finding.filePath ?? 'workspace'}: ${finding.message}`,
          targetPath: finding.filePath, unitId: owningUnitId,
        }]);
      }
    });
    return {
      shards, gateResults: results.flatMap(result => result.results),
      inUnitBlockingFindings: [...blocking.values()], apiChangeRequests,
    };
  });
}
