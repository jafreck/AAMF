/**
 * Optimistic-concurrency merge queue for integrating unit branches and
 * versioned cross-unit API evolutions.
 *
 * Expensive composition, rebase, builds, tests, and audits run strictly
 * OUTSIDE `writerLock`. The `pLimit(1)` `writerLock` wraps ONLY the fast
 * (<50ms) tip/dependency-vector check, 4-step Git CAS promotion, unit-ref
 * updates, and atomic safe-cut recording.
 *
 * @module workspace/merge-queue
 */

import { basename, extname } from 'node:path';
import { randomUUID } from 'node:crypto';
import pLimit from 'p-limit';
import type { GateResult, PromotionReceipt, UnitCertificate } from '../spec/contracts.js';
import { asCommitOid, asTreeOid, asUnitId, type TreeOid } from '../spec/ids.js';
import type { LanguagePack } from '../languages/types.js';
import {
  assertVerifiedCandidate,
  authoredCandidate,
  certifyCandidate,
  publishCandidate,
  type PublishedCandidate,
  type VerifiedCandidate,
} from './candidate.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, normalizeRelPath } from './paths.js';
export { isPathInsidePrefix, overlayScopedDelta } from './paths.js';
import {
  CasConflictError,
  type TreeDiffEntry,
  type TreeEntry,
  type WorkspaceGitRepo,
} from './git-repo.js';
import {
  MaxRebaseAttemptsError,
  OwnershipViolationError,
  PreimageConflictError,
  StaleUnitEpochError,
  type MergeQueueMetrics,
  type MergeQueueOptions,
  type PublicationValidation,
  type UnitBranchMergeCandidate,
  type UnitBranchMergeResult,
  type UnitLocalTip,
  type UnitRebaseVerifyContext,
  type UnitRebaseVerifyResult,
  type VerifiedUnitBranchMergeCandidate,
} from './merge-queue-types.js';
import { StaleGenerationError, type RunLedger } from './run-ledger.js';
import { UnitLocalMergeQueue } from './unit-local-merge-queue.js';
import type { WorkspaceWorktreePool } from './worktree-pool.js';

export {
  MaxRebaseAttemptsError,
  OwnershipViolationError,
  PreimageConflictError,
  StaleUnitEpochError,
  UnitLocalMergeQueue,
};
export type {
  MergeQueueMetrics,
  MergeQueueOptions,
  UnitBranchMergeCandidate,
  UnitBranchMergeResult,
  UnitLocalTip,
  UnitRebaseVerifyContext,
  UnitRebaseVerifyResult,
  VerifiedUnitBranchMergeCandidate,
};

const matchesOwnedPath = isPathInsidePrefix;

function isProtectedRootManifest(filePath: string, pack?: LanguagePack): boolean {
  if (!pack) return false;
  const normalized = normalizeRelPath(filePath);
  const base = basename(normalized);
  if (pack.manifestNames.includes(base)) return true;
  const ext = extname(base);
  return ext.length > 0 && pack.manifestExtensions.includes(ext);
}

function findStaleUpstreams(
  pinned: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): string[] {
  const expected = Object.keys(pinned).sort();
  const actual = Object.keys(current).sort();
  if (expected.length !== actual.length || expected.some((key, index) => key !== actual[index])) {
    const missing = expected.filter((key) => !Object.hasOwn(current, key));
    const extra = actual.filter((key) => !Object.hasOwn(pinned, key));
    throw new Error(`Dependency ref key set mismatch: missing [${missing.join(', ')}], unexpected [${extra.join(', ')}]`);
  }
  const stale: string[] = [];
  for (const [unitId, currentOid] of Object.entries(current)) {
    if (!currentOid || !pinned[unitId]) throw new Error(`Dependency ref disappeared: ${unitId}`);
    if (pinned[unitId] !== currentOid) {
      stale.push(unitId);
    }
  }
  return stale.sort();
}

async function readCurrentUpstreams(
  gitRepo: WorkspaceGitRepo,
  getter: () => Promise<Readonly<Record<string, string>>>,
  pinned: Readonly<Record<string, string>>,
): Promise<Readonly<Record<string, string>> | undefined> {
  const current = await getter();
  findStaleUpstreams(pinned, current);
  let moved = false;
  for (const [unitId, oid] of Object.entries(current)) {
    const actual = await gitRepo.getUnitTip(unitId);
    if (!actual) throw new Error(`Dependency ref disappeared: ${unitId}`);
    if (actual !== oid) moved = true;
  }
  return moved ? undefined : current;
}

export class MergeQueue {
  private readonly gitRepo: WorkspaceGitRepo;
  private readonly ledger: RunLedger;
  private readonly worktreePool: WorkspaceWorktreePool;
  private readonly languagePack?: LanguagePack;
  private readonly maxRebaseAttempts: number;
  private readonly onPublished?: (receipt: PromotionReceipt) => Promise<void> | void;
  private readonly writerLock = pLimit(1);

  private mergeQueueWaitMs = 0;
  private rebaseRetries = 0;
  private discardedCandidates = 0;
  private mergedCount = 0;

  constructor(options: MergeQueueOptions) {
    this.gitRepo = options.gitRepo;
    this.ledger = options.ledger;
    this.worktreePool = options.worktreePool;
    this.languagePack = options.languagePack;
    this.maxRebaseAttempts = options.maxRebaseAttempts ?? 5;
    this.onPublished = options.onPublished;
  }

  getMetrics(): MergeQueueMetrics {
    return {
      mergeQueueWaitMs: this.mergeQueueWaitMs,
      rebaseRetries: this.rebaseRetries,
      discardedCandidates: this.discardedCandidates,
      mergedCount: this.mergedCount,
    };
  }

  /**
   * Publish a `VerifiedCandidate` onto `integration`, enforcing both the
   * compile-time and runtime verification boundary.
   */
  async submitVerifiedCandidate(candidate: VerifiedUnitBranchMergeCandidate): Promise<UnitBranchMergeResult> {
    assertVerifiedCandidate(candidate.candidate);
    return this.submitUnitBranch(candidate);
  }

  /**
   * Publish a unit branch (or API evolution co-evolution branch) onto
   * `integration` and authoritative unit ref(s) with ZERO TOCTOU window:
   * - Validates full write ownership within `ownedUnitPaths` (disallowing
   *   symlinks and root workspace manifests outside `ownedUnitPaths`).
   * - Checks pinned `dependencyVersions` against current upstream unit tips;
   *   if any upstream unit evolved while this unit was in flight, rebases
   *   and runs `reverifyAfterRebase` OUTSIDE `writerLock`.
   * - Enters `writerLock` ONLY for the <50ms tip + dependency-vector check,
   *   4-step Git CAS promotion, unit ref updates, and atomic safe-cut recording.
   */
  async submitUnitBranch(candidate: UnitBranchMergeCandidate): Promise<UnitBranchMergeResult> {
    const unitId = asUnitId(candidate.unitId);
    const resolvedCandidate = this.resolvePublishableCandidate(candidate);
    this.assertGenerationCurrent(candidate.generation, `unit-branch:${unitId}`);

    let workingBaseCommit = candidate.baseCommit;
    let workingAuthoredTree: string = resolvedCandidate.pureTreeOid;
    let verifiedCandidate: VerifiedCandidate = resolvedCandidate.verified;
    let verifiedDeps: Record<string, string> = { ...candidate.pinnedDependencyVersions };
    let rebasedOnUpstreamEvolution = false;
    let allGateResults: GateResult[] = [...resolvedCandidate.initialGateResults];
    const opId = candidate.opId ?? randomUUID();
    let cutName: string | undefined;
    let wipRevisionReason: string | undefined;

    for (let attempt = 1; attempt <= this.maxRebaseAttempts; attempt++) {
      this.assertGenerationCurrent(candidate.generation, `unit-branch:${unitId}:a${attempt}`);

      const baseTreeOid = await this.gitRepo.getCommitTree(workingBaseCommit);
      const diffs = await this.gitRepo.diffTrees(baseTreeOid, workingAuthoredTree);
      this.validateUnitBranchDiffs(unitId, diffs, candidate.ownedUnitPaths);
      let authoredDelta = authoredDeltaFromDiffs(diffs);

      const snapshot = await this.writerLock(async () => {
        const tipCommit = await this.gitRepo.getTipCommit();
        const upstreamTips = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips, verifiedDeps);
        if (!upstreamTips || (await this.gitRepo.getTipCommit()) !== tipCommit) return undefined;
        return {
          tipCommit,
          tipTreeOid: await this.gitRepo.getCommitTree(tipCommit),
          upstreamTips,
        };
      });
      if (!snapshot) {
        this.rebaseRetries += 1;
        this.discardedCandidates += 1;
        continue;
      }
      const { tipCommit, tipTreeOid, upstreamTips: currentUpstreamTips } = snapshot;
      const staleUpstreams = findStaleUpstreams(verifiedDeps, currentUpstreamTips);

      // Compose unit's owned-path delta onto current integration tip (OUTSIDE writerLock).
      let resultTreeOid = await this.composeDeltaOntoTip(unitId, tipTreeOid, diffs);

      // If any upstream unit evolved while this unit was in flight, re-verify on the
      // rebased tree OUTSIDE writerLock (passing compact upstream API changelog diff).
      if (staleUpstreams.length > 0) {
        rebasedOnUpstreamEvolution = true;
        const changelogDiff = await this.gitRepo.diffTreesPatch(baseTreeOid, tipTreeOid);
        const freshDeps: Record<string, string> = { ...verifiedDeps, ...currentUpstreamTips };

        if (candidate.reverifyAfterRebase) {
          const lease = await this.worktreePool.acquire(tipCommit, {
            cacheSeed: this.languagePack?.cacheSeed,
            cacheKey: candidate.cacheKey,
          });
          try {
            await this.gitRepo.materializeTreeToDir(resultTreeOid, lease.path);
            const verifyRes = await candidate.reverifyAfterRebase({
              worktreePath: lease.path,
              treeOid: resultTreeOid,
              baseCommit: tipCommit,
              authoredDelta,
              staleUpstreamUnits: staleUpstreams,
              upstreamChangelogDiff: changelogDiff,
              freshDependencyVersions: freshDeps,
              env: lease.env,
              ...(lease.cacheDir !== undefined ? { cacheDir: lease.cacheDir } : {}),
            });
            allGateResults = [...allGateResults, ...verifyRes.gateResults];
            if (!verifyRes.passed) {
              this.discardedCandidates += 1;
              return {
                status: 'rejected',
                reason:
                  verifyRes.summary
                  ?? `Unit "${unitId}" failed re-verification after upstream evolution (${staleUpstreams.join(', ')})`,
                gateResults: allGateResults,
                rebaseAttempts: attempt - 1,
              };
            }
            if (verifyRes.resolvedTreeOid && verifyRes.resolvedTreeOid !== resultTreeOid) {
              const resolvedDiffs = await this.gitRepo.diffTrees(tipTreeOid, verifyRes.resolvedTreeOid);
              this.validateUnitBranchDiffs(unitId, resolvedDiffs, candidate.ownedUnitPaths);
              resultTreeOid = verifyRes.resolvedTreeOid;
              authoredDelta = authoredDeltaFromDiffs(resolvedDiffs);
            }
            verifiedCandidate = certifyCandidate(
              authoredCandidate(asTreeOid(resultTreeOid), asTreeOid(tipTreeOid)),
              verifyRes.gateResults,
              { allowProvisionalAuditDebt: candidate.allowProvisionalAuditDebt === true },
            );
          } finally {
            await lease.release();
          }
        }

        workingBaseCommit = tipCommit;
        workingAuthoredTree = resultTreeOid;
        verifiedDeps = freshDeps;
      }

      if (candidate.validateBeforePublication) {
        const ready = await this.writerLock(async () => {
          if (await this.gitRepo.getTipCommit() !== tipCommit) return false;
          const liveUpstreams = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips, verifiedDeps);
          return liveUpstreams !== undefined && findStaleUpstreams(verifiedDeps, liveUpstreams).length === 0;
        });
        if (!ready) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          continue;
        }
        let check: void | PublicationValidation;
        try {
          check = await candidate.validateBeforePublication();
        } catch (error) {
          if (!(error instanceof Error) || (error.name !== 'WipDependentsChangedError' && !error.message.startsWith('wip-dependents-changed:'))) throw error;
          wipRevisionReason = error.message.startsWith('wip-dependents-changed:') ? error.message : `wip-dependents-changed:${error.message}`;
          check = { ok: false, retryable: true, reason: wipRevisionReason };
        }
        if (check && !check.ok) {
          this.discardedCandidates += 1;
          if (check.retryable) {
            this.rebaseRetries += 1;
            if (wipRevisionReason && attempt === this.maxRebaseAttempts) {
              return { status: 'rejected', reason: wipRevisionReason, gateResults: allGateResults, rebaseAttempts: attempt - 1 };
            }
            continue;
          }
          return { status: 'rejected', reason: check.reason, gateResults: allGateResults, rebaseAttempts: attempt - 1 };
        }
      }

      // Fast tip + dependency-vector check + Git CAS + SQLite projection ONLY inside writerLock.
      const waitStart = Date.now();
      const publishOutcome = await this.writerLock(async () => {
        this.mergeQueueWaitMs += Date.now() - waitStart;

        const currentTip = await this.gitRepo.getTipCommit();
        if (currentTip !== tipCommit) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          return { retry: true as const };
        }
        const liveUpstreams = await readCurrentUpstreams(this.gitRepo, candidate.getCurrentUpstreamTips, verifiedDeps);
        if (!liveUpstreams || findStaleUpstreams(verifiedDeps, liveUpstreams).length > 0) {
          this.rebaseRetries += 1;
          this.discardedCandidates += 1;
          return { retry: true as const };
        }
        if (candidate.validateUnderWriterLock) {
          const check = await candidate.validateUnderWriterLock();
          if (!check.ok) {
            this.discardedCandidates += 1;
            if (check.retryable) {
              this.rebaseRetries += 1;
              return { retry: true as const };
            }
            return { retry: false as const, rejectedReason: check.reason };
          }
        }

        try {
          const kind = candidate.kind ?? 'unit-publish';
          const versionByUnit = new Map<string, number>();
          for (const unitId of new Set([
            candidate.unitId,
            ...(candidate.additionalUnitRefUpdates ?? []).map(({ unitId }) => unitId),
          ])) {
            versionByUnit.set(
              unitId,
              await this.gitRepo.nextUnitVersion(unitId, this.ledger.getUnit(unitId)?.unitVersion),
            );
          }
          const unitVersionRefs = [...versionByUnit].map(([unitId, version]) => ({ unitId, version }));
          const unitMetaInput = candidate.buildUnitMeta?.({
            dependencyVersions: verifiedDeps,
            resultTreeOid,
          });
          const unitMeta = unitMetaInput
            ? {
                ...unitMetaInput,
                unitVersion: versionByUnit.get(candidate.unitId)!,
                ...(unitMetaInput.upgradedDependents
                  ? {
                      upgradedDependents: unitMetaInput.upgradedDependents.map((dependent) => {
                        const version = versionByUnit.get(dependent.unitId);
                        return version === undefined ? dependent : { ...dependent, unitVersion: version };
                      }),
                    }
                  : {}),
              }
            : undefined;
          if (candidate.recordSafeCut && !cutName) {
            cutName = candidate.recordSafeCut.nextCutName();
            while (this.ledger.listPromotionCuts(candidate.generation).some((cut) => cut.name === cutName)
              || this.ledger.getSafePoint(cutName)) cutName = candidate.recordSafeCut.nextCutName();
            this.ledger.reservePromotionCut(candidate.generation, opId, cutName, this.ledger.listUnits().flatMap((unit) => unit.cert ? [unit.cert] : []));
          }
          const promoted = await this.gitRepo.promote(this.ledger, {
            opId,
            generation: candidate.generation,
            planHash: candidate.planHash,
            kind,
            unitId: candidate.unitId,
            expectedParentCommit: tipCommit,
            candidateTreeOid: resolvedCandidate.pureTreeOid,
            resultTreeOid,
            prerequisiteReceipts: candidate.prerequisiteReceipts,
            authoredDelta,
            wiringPaths: [],
            gateEvidence: allGateResults,
            ...(unitMeta !== undefined ? { unitMeta } : {}),
            unitVersionRefs,
            subject: candidate.subject ?? `aamf: ${kind} ${candidate.unitId}@v${versionByUnit.get(candidate.unitId)!}`,
            onProject: candidate.onProject
              ? ({ commitOid, treeOid, receipt }) =>
                  candidate.onProject?.({
                    commitOid,
                    treeOid,
                    receipt,
                    dependencyVersions: verifiedDeps,
                  })
              : undefined,
          });

          await this.gitRepo.updateUnitRef(
            candidate.unitId,
            promoted.commitOid,
            versionByUnit.get(candidate.unitId)!,
          );
          const updatedTargetCert = this.ledger.getUnit(candidate.unitId)?.cert;
          if (updatedTargetCert) {
            await this.gitRepo.recordUnitCertificate(this.ledger, {
              generation: candidate.generation,
              cert: updatedTargetCert,
            });
          }
          for (const extra of candidate.additionalUnitRefUpdates ?? []) {
            await this.gitRepo.updateUnitRef(extra.unitId, promoted.commitOid, versionByUnit.get(extra.unitId)!);
            const extraCert = this.ledger.getUnit(extra.unitId)?.cert;
            if (extraCert) {
              await this.gitRepo.recordUnitCertificate(this.ledger, {
                generation: candidate.generation,
                cert: extraCert,
              });
            }
          }

          if (candidate.recordSafeCut && cutName) {
            const allCerts: UnitCertificate[] = this.ledger
              .listUnits()
              .map((u) => u.cert)
              .filter((c): c is UnitCertificate => c !== undefined);
            const sp = await this.gitRepo.recordSafePoint(this.ledger, {
              generation: candidate.generation,
              name: cutName,
              kind: 'cut',
              commitOid: promoted.commitOid,
              treeOid: promoted.treeOid,
              unitCerts: allCerts,
            });
            candidate.recordSafeCut.onRecorded?.(sp);
            this.ledger.finishPromotionCut(candidate.generation, opId);
          }

          this.mergedCount += 1;
          return { retry: false as const, promoted };
        } catch (err) {
          if (err instanceof CasConflictError) {
            this.ledger.discardPromotionCut(candidate.generation, opId);
            cutName = undefined;
            this.rebaseRetries += 1;
            this.discardedCandidates += 1;
            return { retry: true as const };
          }
          throw err;
        }
      });

      if (publishOutcome.retry) {
        continue;
      }
      if ('rejectedReason' in publishOutcome && publishOutcome.rejectedReason !== undefined) {
        return {
          status: 'rejected',
          reason: publishOutcome.rejectedReason,
          gateResults: allGateResults,
          rebaseAttempts: attempt - 1,
        };
      }

      await this.onPublished?.(publishOutcome.promoted.receipt);
      const commitOid = asCommitOid(publishOutcome.promoted.commitOid);
      const treeOid = asTreeOid(publishOutcome.promoted.treeOid);
      const published: PublishedCandidate = treeOid === verifiedCandidate.pureTreeOid
        ? publishCandidate(verifiedCandidate, commitOid)
        : publishCandidate(verifiedCandidate, commitOid, treeOid);
      return {
        status: 'merged',
        commitOid,
        treeOid,
        published,
        receipt: publishOutcome.promoted.receipt,
        gateResults: allGateResults,
        dependencyVersions: verifiedDeps,
        rebasedOnUpstreamEvolution,
        rebaseAttempts: attempt - 1,
      };
    }

    throw new MaxRebaseAttemptsError(unitId, this.maxRebaseAttempts);
  }

  private resolvePublishableCandidate(candidate: UnitBranchMergeCandidate): {
    readonly pureTreeOid: TreeOid;
    readonly initialGateResults: readonly GateResult[];
    readonly verified: VerifiedCandidate;
  } {
    if ('wiredTreeOid' in candidate && candidate.wiredTreeOid !== undefined) {
      throw new Error('Cannot publish a WiredCandidate; only a pure authored tree or VerifiedCandidate is promotable');
    }
    if (candidate.candidate !== undefined) {
      assertVerifiedCandidate(candidate.candidate);
      const verified = candidate.candidate;
      const gates = [...verified.gates, ...(candidate.initialGateResults ?? [])];
      for (const gate of gates) {
        if (gate.evidence?.['verificationTreeOid'] === verified.pureTreeOid) {
          throw new Error(
            `Cannot publish temporary wired tree ${verified.pureTreeOid} (attested as verificationTreeOid by gate "${gate.gateName}")`,
          );
        }
      }
      return { pureTreeOid: verified.pureTreeOid, initialGateResults: gates, verified };
    }
    const rawTree = candidate.pureTreeOid ?? candidate.authoredTreeOid;
    if (rawTree === undefined) {
      throw new Error(`Unit branch candidate for "${candidate.unitId}" is missing pureTreeOid / verified candidate`);
    }
    const pureTreeOid = asTreeOid(rawTree);
    const gates = [...(candidate.initialGateResults ?? [])];
    for (const gate of gates) {
      if (gate.evidence?.['verificationTreeOid'] === pureTreeOid) {
        throw new Error(
          `Cannot publish temporary wired tree ${pureTreeOid} (attested as verificationTreeOid by gate "${gate.gateName}")`,
        );
      }
    }
    const verified = certifyCandidate(authoredCandidate(pureTreeOid), gates, {
      allowProvisionalAuditDebt: candidate.allowProvisionalAuditDebt === true,
    });
    return { pureTreeOid, initialGateResults: gates, verified };
  }

  private validateUnitBranchDiffs(
    unitId: string,
    diffs: readonly TreeDiffEntry[],
    ownedUnitPaths: readonly string[],
  ): void {
    const symlinkPaths: string[] = [];
    const rootManifestViolations: string[] = [];
    const unownedViolations: string[] = [];

    for (const d of diffs) {
      if (d.newMode === '120000' || d.oldMode === '120000') {
        symlinkPaths.push(d.path);
        continue;
      }
      const inOwned = ownedUnitPaths.some((owned) => matchesOwnedPath(d.path, owned));
      if (!inOwned) {
        if (isProtectedRootManifest(d.path, this.languagePack)) {
          rootManifestViolations.push(d.path);
        } else {
          unownedViolations.push(d.path);
        }
      }
    }

    if (symlinkPaths.length > 0) {
      throw new OwnershipViolationError(unitId, symlinkPaths, 'symlinks are prohibited in unit branch deltas');
    }
    if (rootManifestViolations.length > 0) {
      throw new OwnershipViolationError(
        unitId,
        rootManifestViolations,
        'root workspace manifests outside unit.targetPath are protected',
      );
    }
    if (unownedViolations.length > 0) {
      throw new OwnershipViolationError(unitId, unownedViolations, 'outside unit owned targetPath(s)');
    }
  }

  private assertGenerationCurrent(expectedGeneration: number, context: string): void {
    const meta = this.ledger.getRunMeta();
    if (!meta) {
      throw new Error(`RunLedger not initialized (${context})`);
    }
    if (meta.generation !== expectedGeneration) {
      throw new StaleGenerationError(expectedGeneration, meta.generation, context);
    }
  }

  private async composeDeltaOntoTip(
    unitId: string,
    tipTreeOid: string,
    diffs: readonly TreeDiffEntry[],
  ): Promise<string> {
    if (diffs.length === 0) return tipTreeOid;

    const tipEntries = await this.gitRepo.readTreeEntries(tipTreeOid);
    const nextEntries = new Map<string, TreeEntry>(tipEntries);

    for (const d of diffs) {
      const existing = tipEntries.get(d.path);
      if (d.status === 'A') {
        if (existing) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `file already exists at tip with oid=${existing.oid} mode=${existing.mode}`,
          );
        }
        nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
      } else if (d.status === 'D') {
        if (!existing) {
          throw new PreimageConflictError(unitId, d.path, 'file already deleted at tip');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `preimage mismatch before delete: expected ${d.oldMode}:${d.oldOid}, found ${existing.mode}:${existing.oid}`,
          );
        }
        nextEntries.delete(d.path);
      } else {
        if (!existing) {
          throw new PreimageConflictError(unitId, d.path, 'file missing at tip before modify');
        }
        if (existing.oid !== d.oldOid || existing.mode !== d.oldMode) {
          throw new PreimageConflictError(
            unitId,
            d.path,
            `preimage mismatch before modify: expected ${d.oldMode}:${d.oldOid}, found ${existing.mode}:${existing.oid}`,
          );
        }
        nextEntries.set(d.path, { mode: d.newMode, oid: d.newOid });
      }
    }

    return this.gitRepo.buildTreeFromEntries(nextEntries);
  }
}
