/**
 * Surgical task/unit retry with transitive invalidation and preimage-checked
 * delta replay.
 *
 * @module pipeline/runtime/retry
 */

import type { Logger } from '../../logging/logger.js';
import { getMigrationPolicy } from '../../policy/index.js';
import type { MigrationSpec, UnitCertificate } from '../../spec/index.js';
import { bestEffortCleanup } from '../../util/error-policy.js';
import type { ObligationRecord } from '../../spec/contracts.js';
import { ObligationLedger } from '../../verification/obligation-ledger.js';
import type { RecoveryIntent, TreeEntry } from '../../workspace/index.js';
import { runStage3 } from '../stages/stage3/index.js';
import { collectActiveLineReceipts } from './checkpoint-adapter.js';
import type { PipelineContext } from './context.js';
import { hydratePersistedState } from './recovery.js';
import { withRuntimeSession, type RuntimeResourceOptions } from './session.js';

export interface RetryOptions {
  readonly guidance?: string;
  readonly model?: string;
  readonly signal?: AbortSignal;
}

export interface RequiresRewindResult {
  readonly status: 'requires-rewind';
  readonly targetId: string;
  readonly invalidatedTaskIds: readonly string[];
  readonly invalidatedUnitIds: readonly string[];
  readonly nearestSafePoint: string;
  readonly reason: string;
}

export interface RetryCompletedResult {
  readonly status: 'completed';
  readonly targetId: string;
  readonly generation: number;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly invalidatedTaskIds: readonly string[];
  readonly preservedTaskIds: readonly string[];
}

export type RetryResult = RetryCompletedResult | RequiresRewindResult;

export interface ExecuteRetryInput {
  readonly runId: string;
  readonly targetId: string;
  readonly spec: MigrationSpec;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly flowId: string;
  readonly logger: Logger;
  readonly runtimeOptions: RuntimeResourceOptions;
  readonly options: RetryOptions;
}

export function applyModelOverrideToSpec(spec: MigrationSpec, model?: string): MigrationSpec {
  if (!model) return spec;
  return {
    ...spec,
    agents: {
      ...spec.agents,
      byRole: {
        ...spec.agents.byRole,
        implementer: {
          ...spec.agents.byRole?.implementer,
          model,
        },
      },
    },
  };
}

function cleanupRetryObligations(
  ctx: PipelineContext,
  invalidatedUnits: ReadonlySet<string>,
  recoveryId?: string,
): void {
  if (!ctx.frozenPlan) throw new Error('Cannot clean retry obligations without a frozen plan');
  const policy = getMigrationPolicy(ctx);
  const sourceFiles = policy.retry.sourceFiles(ctx.frozenPlan, invalidatedUnits);
  const existing = ctx.obligationLedger.list();
  const pending = new ObligationLedger({ initialRecords: existing });
  const reopened: ObligationRecord[] = [];
  const retired: string[] = [];
  for (const ob of existing) {
    const action = policy.retry.obligationAction(ob, invalidatedUnits, sourceFiles);
    if (action === 'retire') {
      retired.push(ob.id);
    } else if (action === 'reopen') {
      reopened.push(pending.reopen(ob.id));
    }
  }
  if (!ctx.ledger.applyRetryObligationCleanup(ctx.getGeneration(), reopened, retired, recoveryId)) return;
  for (const id of retired) ctx.obligationLedger.remove(id);
  for (const ob of reopened) ctx.obligationLedger.reopen(ob.id);
}

export function finishPendingRetryCleanup(ctx: PipelineContext, recovery: RecoveryIntent | undefined): void {
  if (recovery?.kind === 'retry' && recovery.generation === ctx.getGeneration()
    && recovery.invalidatedUnits && !recovery.retryObligationsCleaned) {
    cleanupRetryObligations(ctx, new Set(recovery.invalidatedUnits), recovery.id);
  }
}

export async function executeRetryOperation(input: ExecuteRetryInput): Promise<RetryResult> {
  const { runId, targetId, spec, stateDir, dbPath, flowId, logger, runtimeOptions, options } = input;
  const effectiveSpec = applyModelOverrideToSpec(spec, options.model);

  return withRuntimeSession(
    {
      runId,
      spec: effectiveSpec,
      stateDir,
      dbPath,
      logger,
      runtimeOptions,
      signal: options.signal,
      taskGuidanceOverrides: options.guidance ? { [targetId]: options.guidance } : undefined,
    },
    async ({ resources, beginSession }) => {
      await resources.gitRepo.reconcile(resources.ledger);
      await resources.worktreePool.cleanupOrphans();
      const session = beginSession({ command: 'retry' });
      await hydratePersistedState(resources.ctx, { flowId });

      const plan = resources.ctx.frozenPlan;
      if (!plan) {
        throw new Error('Cannot retry: no frozen plan exists in stateDir');
      }

      const taskById = new Map(plan.tasks.map((t) => [t.id, t]));
      const { receipts } = await collectActiveLineReceipts(resources.gitRepo);
      const policy = getMigrationPolicy(resources.ctx);
      const invalidation = policy.retry.invalidation(plan, targetId, receipts);
      const invalidatedTasks = invalidation.tasks;
      const invalidatedUnits = invalidation.units;
      const receiptTouchesInvalidated = invalidation.touches;
      const firstBadIdx = invalidation.firstBadIndex;
      const recovery = resources.ledger.getRecovery();
      const durableInvalidatedUnits =
        recovery?.kind === 'retry'
        && recovery.target === targetId
        && recovery.generation === resources.ctx.getGeneration()
          ? new Set(recovery.invalidatedUnits ?? [])
          : new Set<string>();
      finishPendingRetryCleanup(resources.ctx, recovery);
      if (durableInvalidatedUnits.size > 0 && recovery?.retryObligationsCleaned) {
        cleanupRetryObligations(resources.ctx, durableInvalidatedUnits);
      }

      const safePoints = resources.ledger.listSafePoints();
      const nearestSafePoint = policy.retry.nearestSafePoint(safePoints);

      if (firstBadIdx < 0) {
        // Target was never integrated; clear any unpublished WIP refs & reopen
        // placeholder obligations for invalidated units so retry + guidance always execute.
        const currentGen = resources.ctx.getGeneration();
        for (const uid of new Set([...invalidatedUnits, ...durableInvalidatedUnits])) {
          await bestEffortCleanup(
            `clear unpublished WIP ref for unit ${uid}`,
            () => resources.gitRepo.clearUnitWip(uid, currentGen),
            logger,
          );
          for (const ob of resources.ctx.obligationLedger.list({ kind: 'skeleton-placeholder', unitId: uid })) {
            if (ob.status !== 'open') {
              const reopened = resources.ctx.obligationLedger.reopen(ob.id);
              resources.ledger.upsertObligation(currentGen, reopened);
            }
          }
        }
        resources.ctx.progress.hydrateFromLedger(resources.ledger);
        await runStage3(resources.ctx);
        const tip = await resources.gitRepo.getTipCommit();
        const tree = await resources.gitRepo.getCommitTree(tip);
        session.end('completed');
        return {
          status: 'completed',
          targetId,
          generation: resources.ctx.getGeneration(),
          commitOid: tip,
          treeOid: tree,
          invalidatedTaskIds: [...invalidatedTasks].sort(),
          preservedTaskIds: plan.tasks
            .map((t) => t.id)
            .filter((id) => !invalidatedTasks.has(id))
            .sort(),
        };
      }

      const firstBadCommit = receipts[firstBadIdx]!.commitOid;
      const badParents = await resources.gitRepo.getCommitParents(firstBadCommit);
      const cleanAncestor = badParents[0];
      if (!cleanAncestor) {
        const reason = `No clean ancestor commit precedes earliest invalidated commit ${firstBadCommit}`;
        session.end('stopped', reason);
        return {
          status: 'requires-rewind',
          targetId,
          invalidatedTaskIds: [...invalidatedTasks].sort(),
          invalidatedUnitIds: [...invalidatedUnits].sort(),
          nearestSafePoint,
          reason,
        };
      }

      // Attempt deterministic preimage-checked replay of reusable post-ancestor receipts
      const ancestorTree = await resources.gitRepo.getCommitTree(cleanAncestor);
      const entries = new Map<string, TreeEntry>(
        await resources.gitRepo.readTreeEntries(ancestorTree),
      );
      const preservedTasks = new Set<string>();
      for (const entry of receipts.slice(0, firstBadIdx)) {
        for (const taskId of policy.retry.preservedTasks(plan, entry.receipt)) {
          preservedTasks.add(taskId);
        }
      }

      for (const entry of receipts.slice(firstBadIdx + 1)) {
        const r = entry.receipt;
        if (receiptTouchesInvalidated(r) || !policy.retry.replayableReceipt(r)) {
          continue;
        }

        const parents = await resources.gitRepo.getCommitParents(entry.commitOid);
        const pTree = parents[0]
          ? await resources.gitRepo.getCommitTree(parents[0])
          : await resources.gitRepo.getEmptyTreeOid();
        const cTree = await resources.gitRepo.getCommitTree(entry.commitOid);
        const diffs = await resources.gitRepo.diffTrees(pTree, cTree);

        const conflict = policy.retry.preimageConflict(entries, diffs);
        if (conflict) {
          const reason = conflict.kind === 'conflict'
            ? `Cannot surgically replay ${r.taskId ?? entry.commitOid}: preimage conflict at ${conflict.path}`
            : `Cannot surgically replay ${r.taskId ?? entry.commitOid}: preimage mismatch at ${conflict.path}`;
          session.end('stopped', reason);
          return {
            status: 'requires-rewind',
            targetId,
            invalidatedTaskIds: [...invalidatedTasks].sort(),
            invalidatedUnitIds: [...invalidatedUnits].sort(),
            nearestSafePoint,
            reason,
          };
        }
        policy.retry.applyDiffs(entries, diffs);
        for (const taskId of policy.retry.preservedTasks(plan, r)) preservedTasks.add(taskId);
      }

      const reconstructedTree = await resources.gitRepo.buildTreeFromEntries(entries);
      const preservedUnitCerts: UnitCertificate[] = resources.ledger
        .listUnits()
        .filter((u) => u.cert !== undefined && !invalidatedUnits.has(u.unitId))
        .map((u) => u.cert!);

      const tipCommit = await resources.gitRepo.getTipCommit();
      let nextGen: number;
      let rewindCommit: string | undefined;
      let recoveryId: string | undefined;
      if (resources.gitRepo.beginRecovery && resources.gitRepo.finishRecovery) {
        const recoveryRecord = await resources.gitRepo.beginRecovery(resources.ledger, {
          id: `retry:${targetId}:${resources.ctx.getGeneration()}:${tipCommit}`,
          kind: 'retry',
          target: targetId,
          reason: `surgical retry of ${targetId}`,
          oldTip: tipCommit,
          oldGeneration: resources.ctx.getGeneration(),
          targetCommit: cleanAncestor,
          treeOid: reconstructedTree,
          preservedUnitCerts,
          invalidatedUnits: [...invalidatedUnits],
          preservedTasks: [...preservedTasks].sort().flatMap((taskId) => {
            const task = taskById.get(taskId);
            return task
              ? [{ taskId, unitId: task.unitId, ownedPaths: task.ownedPaths, dependsOn: task.dependsOn }]
              : [];
          }),
        });
        const finished = await resources.gitRepo.finishRecovery(resources.ledger, recoveryRecord);
        nextGen = finished.generation!;
        rewindCommit = finished.commitOid;
        recoveryId = finished.id;
      } else {
        nextGen = resources.ledger.bumpGeneration(tipCommit, `surgical retry of ${targetId}`, {
          preservedUnitCerts,
          preservedTaskIds: preservedTasks,
        });
        await bestEffortCleanup(
          'clear unit WIP refs after generation bump',
          () => resources.gitRepo.clearAllUnitWipRefs(),
          logger,
        );
      }

      cleanupRetryObligations(resources.ctx, invalidatedUnits, recoveryId);

      const rewindPromoted = rewindCommit
        ? { commitOid: rewindCommit }
        : await resources.gitRepo.promote(resources.ledger, {
            generation: nextGen,
            planHash: resources.ctx.getRunPlanHash(),
            kind: 'rewind',
            expectedParentCommit: tipCommit,
            resultTreeOid: reconstructedTree,
            prerequisiteReceipts: [cleanAncestor],
            subject: `aamf: surgical retry baseline for ${targetId}`,
          });

      let currentParent = rewindPromoted.commitOid;
      for (const preservedId of rewindCommit ? [] : [...preservedTasks].sort()) {
        const tSpec = taskById.get(preservedId);
        if (!tSpec) continue;
        const promotedPreserved = await resources.gitRepo.promote(resources.ledger, {
          generation: nextGen,
          planHash: resources.ctx.getRunPlanHash(),
          kind: 'task',
          taskId: preservedId,
          unitId: tSpec.unitId,
          expectedParentCommit: currentParent,
          candidateTreeOid: reconstructedTree,
          resultTreeOid: reconstructedTree,
          prerequisiteReceipts: [rewindPromoted.commitOid],
          subject: `aamf: preserve reusable task ${preservedId}`,
          onProject: ({ commitOid }) => {
            resources.ledger.upsertTask(nextGen, {
              taskId: preservedId,
              unitId: tSpec.unitId,
              ownedPaths: tSpec.ownedPaths,
              dependsOn: tSpec.dependsOn,
              status: 'integrated',
              integratedCommit: commitOid,
              authoredTree: reconstructedTree,
            });
          },
        });
        currentParent = promotedPreserved.commitOid;
      }

      resources.ctx.progress.hydrateFromLedger(resources.ledger);
      await runStage3(resources.ctx);

      const finalTip = await resources.gitRepo.getTipCommit();
      const finalTree = await resources.gitRepo.getCommitTree(finalTip);
      session.end('completed');
      return {
        status: 'completed',
        targetId,
        generation: nextGen,
        commitOid: finalTip,
        treeOid: finalTree,
        invalidatedTaskIds: [...invalidatedTasks].sort(),
        preservedTaskIds: [...preservedTasks].sort(),
      };
    },
  );
}
