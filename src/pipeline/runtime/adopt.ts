/**
 * Explicit operator commit/patch adoption verified through Tier 0–2 gates
 * inside an isolated verification worktree.
 *
 * @module pipeline/runtime/adopt
 */

import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../../logging/logger.js';
import type {
  AuthoredDelta,
  GateResult,
  MigrationSpec,
  SafePointRecord,
} from '../../spec/index.js';
import { resolvePolicySpec } from '../../spec/schema.js';
import {
  GateRunner,
  bindGate,
  stubAndFfiPolicyGate,
  type AuthoredFileContent,
} from '../../verification/index.js';
import { manifestPolicyGates, verificationService } from '../../verification/workspace/gates.js';
import { CandidateWorkspace, type WorkspaceGitRepo } from '../../workspace/index.js';
import { authoredDeltaFromDiffs } from '../../workspace/paths.js';
import { withRuntimeSession, type RuntimeResourceOptions } from './session.js';
import { runRecordedGateExecution } from '../../verification/workspace/ledger.js';

export interface AdoptOptions {
  readonly message?: string;
  readonly safePointName?: string;
  readonly signal?: AbortSignal;
}

export interface AdoptResult {
  readonly safePoint: SafePointRecord;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly authoredDelta: AuthoredDelta;
  readonly gateResults: readonly GateResult[];
}

export interface ExecuteAdoptInput {
  readonly runId: string;
  readonly refOrPatch: string;
  readonly spec: MigrationSpec;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly logger: Logger;
  readonly runtimeOptions: RuntimeResourceOptions;
  readonly options: AdoptOptions;
}

export async function resolveAdoptPatch(
  gitRepo: Pick<WorkspaceGitRepo, 'readCommitPatch'>,
  refOrPatch: string,
): Promise<string> {
  if (/^--- /m.test(refOrPatch) && /^\+\+\+ /m.test(refOrPatch)) return refOrPatch;

  const patch = await gitRepo.readCommitPatch(refOrPatch);
  if (patch !== undefined) {
    if (!patch.trim()) throw new Error(`Commit "${refOrPatch}" produces an empty diff`);
    return patch;
  }

  try {
    const st = await stat(refOrPatch);
    if (st.isFile()) {
      return await readFile(refOrPatch, 'utf-8');
    }
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR'))) throw error;
  }
  throw new Error(
    `adopt() input "${refOrPatch.slice(0, 80)}" is neither a valid Git commit ref, an existing patch file, nor a unified diff`,
  );
}

export async function executeAdoptOperation(input: ExecuteAdoptInput): Promise<AdoptResult> {
  const { runId, refOrPatch, spec, stateDir, dbPath, logger, runtimeOptions, options } = input;

  return withRuntimeSession(
    {
      command: 'adopt',
      runId,
      spec,
      stateDir,
      dbPath,
      logger,
      runtimeOptions,
      signal: options.signal,
    },
    async ({ resources, session }) => {
      await resources.gitRepo.reconcile(resources.ledger);
      const generation = resources.ctx.getGeneration();
      const safePointName = options.safePointName ?? `adopted-${randomUUID()}`;
      if (resources.ledger.getSafePoint(safePointName)) {
        throw new Error(`Adoption safe point "${safePointName}" already exists`);
      }
      const tipCommit = await resources.gitRepo.getTipCommit();
      const tipTree = await resources.gitRepo.getCommitTree(tipCommit);

      const patchText = await resolveAdoptPatch(resources.gitRepo, refOrPatch);

      const lease = await resources.worktreePool.acquire(tipCommit, {
        leaseId: `adopt-${randomUUID().slice(0, 8)}`,
        cacheSeed: resources.ctx.languagePack.cacheSeed,
      });

      try {
        await resources.gitRepo.applyPatch(lease.path, patchText);

        const adoptedTree = await resources.gitRepo.writeTreeFromDir(
          lease.path,
          resources.ctx.excludeMatcher,
        );
        const diffs = await resources.gitRepo.diffTrees(tipTree, adoptedTree);
        const authoredDelta = authoredDeltaFromDiffs(diffs);

        const policy = resolvePolicySpec(spec.policy);
        const changedFiles: AuthoredFileContent[] = [];
        for (const p of [...authoredDelta.added, ...authoredDelta.modified]) {
          try {
            changedFiles.push({ path: p, content: await readFile(join(lease.path, p), 'utf-8') });
          } catch {
            // Skip binary/unreadable
          }
        }
        const candidate = new CandidateWorkspace(
          resources.gitRepo,
          lease.path,
          resources.ctx.excludeMatcher,
          adoptedTree,
        );
        const manifests = await candidate.readManifests(resources.ctx.languagePack);
        const frozenPlan = resources.ledger.getActivePlan();
        const workspacePackageNames = frozenPlan?.units.map((unit) => unit.packageName ?? unit.id);

        const steps = [
          ...manifestPolicyGates(resources.ctx, adoptedTree, manifests, workspacePackageNames),
          bindGate(
            stubAndFfiPolicyGate,
            {
              treeOid: adoptedTree,
              files: changedFiles,
              languagePack: resources.ctx.languagePack,
              policy,
            },
            { gateKind: 'static' },
          ),
          ...verificationService(resources.ctx).workspace(lease, adoptedTree, 'adopt', lease.env, {
            waiverScope: 'adopt',
            tiers: { build: 1, lint: 2, test: 2 },
          }),
        ];

        const runner = new GateRunner({ waivers: policy.waivers });
        const summary = await runRecordedGateExecution(resources.ctx, generation,
          { stage: null, kind: 'adopt', id: safePointName, treeOid: adoptedTree }, () => runner.runAll(adoptedTree, steps));

        if (!summary.passed) {
          const reasons = summary.failedResults
            .flatMap((r) => r.findings.map((f) => f.message))
            .join('; ');
          throw new Error(`Adopt rejected: verification gates failed (${reasons})`);
        }

        const opId = randomUUID();
        const existingCerts = resources.ledger.listUnits().flatMap(unit => unit.cert ? [unit.cert] : []);
        resources.ledger.reservePromotionCut(generation, opId, safePointName, existingCerts);
        const promoted = await resources.gitRepo.promote(resources.ledger, {
          opId,
          generation,
          planHash: resources.ctx.getRunPlanHash(),
          kind: 'adopt',
          expectedParentCommit: tipCommit,
          resultTreeOid: adoptedTree,
          authoredDelta,
          gateEvidence: summary.results,
          subject: options.message ?? `aamf: adopt ${refOrPatch.slice(0, 60)}`,
        });

        const safePoint = await resources.gitRepo.recordSafePoint(resources.ledger, {
          generation,
          name: safePointName,
          kind: 'adopted',
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          unitCerts: existingCerts,
        });
        resources.ledger.finishPromotionCut(generation, opId);

        session.end('completed');
        return {
          safePoint,
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          authoredDelta,
          gateResults: summary.results,
        };
      } finally {
        await lease.release();
      }
    },
  );
}
