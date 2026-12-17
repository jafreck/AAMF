/**
 * Explicit operator commit/patch adoption verified through Tier 0–2 gates
 * inside an isolated verification worktree.
 *
 * @module pipeline/runtime/adopt
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '../../logging/logger.js';
import type {
  AuthoredDelta,
  FrozenPlan,
  GateResult,
  MigrationSpec,
  SafePointRecord,
  UnitCertificate,
} from '../../spec/index.js';
import { resolvePolicySpec } from '../../spec/schema.js';
import { fileExists, readJson } from '../../util/fs.js';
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

const execFileAsync = promisify(execFile);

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
  gitRepo: WorkspaceGitRepo,
  refOrPatch: string,
): Promise<string> {
  // 1. Explicit Git commit / ref inside target repo
  const gitDir = await gitRepo.getGitDir();
  try {
    const { stdout: resolvedCommit } = await execFileAsync(
      'git',
      [`--git-dir=${gitDir}`, 'rev-parse', '--verify', '--quiet', `${refOrPatch}^{commit}`],
      { encoding: 'utf-8' },
    );
    if (resolvedCommit.trim().length > 0) {
      const { stdout: diff } = await execFileAsync(
        'git',
        [`--git-dir=${gitDir}`, 'diff-tree', '-p', '--no-commit-id', '--root', resolvedCommit.trim()],
        { encoding: 'utf-8' },
      );
      if (!diff.trim()) {
        throw new Error(`Commit "${refOrPatch}" produces an empty diff`);
      }
      return diff;
    }
  } catch {
    // Not a commit ref — try patch file or inline diff
  }

  // 2. Patch file path on disk
  try {
    const st = await stat(refOrPatch);
    if (st.isFile()) {
      return await readFile(refOrPatch, 'utf-8');
    }
  } catch {
    // Not a file — treat as raw unified patch text
  }

  if (refOrPatch.includes('--- ') && refOrPatch.includes('+++ ')) {
    return refOrPatch;
  }
  throw new Error(
    `adopt() input "${refOrPatch.slice(0, 80)}" is neither a valid Git commit ref, an existing patch file, nor a unified diff`,
  );
}

export async function executeAdoptOperation(input: ExecuteAdoptInput): Promise<AdoptResult> {
  const { runId, refOrPatch, spec, stateDir, dbPath, logger, runtimeOptions, options } = input;

  return withRuntimeSession(
    {
      runId,
      spec,
      stateDir,
      dbPath,
      logger,
      runtimeOptions,
      signal: options.signal,
    },
    async ({ resources, beginSession }) => {
      await resources.gitRepo.reconcile(resources.ledger);
      const session = beginSession({ command: 'adopt' });
      const generation = resources.ctx.getGeneration();
      const tipCommit = await resources.gitRepo.getTipCommit();
      const tipTree = await resources.gitRepo.getCommitTree(tipCommit);

      const patchText = await resolveAdoptPatch(resources.gitRepo, refOrPatch);

      const lease = await resources.worktreePool.acquire(tipCommit, {
        leaseId: `adopt-${randomUUID().slice(0, 8)}`,
        cacheSeed: resources.ctx.languagePack.cacheSeed,
      });

      try {
        const applyProc = execFileAsync('git', ['apply', '--whitespace=nowarn', '-'], {
          cwd: lease.path,
          encoding: 'utf-8',
        });
        applyProc.child.stdin?.end(patchText, 'utf-8');
        await applyProc;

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
        const frozenPlanPath = join(stateDir, 'plan', 'frozen-plan.json');
        const frozenPlan = (await fileExists(frozenPlanPath))
          ? await readJson<FrozenPlan>(frozenPlanPath)
          : undefined;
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
        const summary = await runner.runAll(adoptedTree, steps);
        for (const r of summary.results) {
          resources.ledger.recordGateResult(generation, {
            id: `adopt:${r.gateName}:${randomUUID().slice(0, 8)}`,
            scopeKind: 'adopt',
            scopeId: options.safePointName ?? 'adopted',
            gateName: r.gateName,
            treeOid: r.treeOid,
            passed: r.passed,
            findings: r.findings,
            evidence: r.evidence,
            deferred: r.deferred,
            deferralReason: r.deferralReason,
            durationMs: r.durationMs,
            sessionId: resources.ctx.sessionId,
          });
        }

        if (!summary.passed) {
          const reasons = summary.failedResults
            .flatMap((r) => r.findings.map((f) => f.message))
            .join('; ');
          throw new Error(`Adopt rejected: verification gates failed (${reasons})`);
        }

        const promoted = await resources.gitRepo.promote(resources.ledger, {
          generation,
          planHash: resources.ctx.getRunPlanHash(),
          kind: 'adopt',
          expectedParentCommit: tipCommit,
          resultTreeOid: adoptedTree,
          authoredDelta,
          gateEvidence: summary.results,
          subject: options.message ?? `aamf: adopt ${refOrPatch.slice(0, 60)}`,
        });

        const existingCerts = resources.ledger
          .listUnits()
          .map((u) => u.cert)
          .filter((c): c is UnitCertificate => c !== undefined);

        const safePointName = options.safePointName ?? `adopted-${Date.now()}`;
        const safePoint = await resources.gitRepo.recordSafePoint(resources.ledger, {
          generation,
          name: safePointName,
          kind: 'adopted',
          commitOid: promoted.commitOid,
          treeOid: promoted.treeOid,
          unitCerts: existingCerts,
        });

        if (frozenPlan) resources.ctx.progress.setPlanSummary(frozenPlan);
        resources.ctx.progress.hydrateFromLedger(resources.ledger);
        await resources.ctx.progress.writeSnapshot(stateDir);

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
