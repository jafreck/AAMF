/**
 * First-Class Versioned Cross-Unit API Evolution Coordinator (Pillar 3).
 *
 * Replaces global-lock contract amendments with per-unit serialized upstream
 * maintenance, language-generic Empirical Compatibility Verification, a zero-LLM
 * Fast Path for empirically compatible changes, and a single scoped Co-Evolution
 * Path when downstream certified/provisional dependents break.
 *
 * All LLM calls, builds, and tests run strictly OUTSIDE `MergeQueue.writerLock`;
 * publication uses `MergeQueue.submitUnitBranch` for <50ms atomic Git CAS +
 * SQLite projection and atomic dependent `UnitCertificate` upgrades.
 *
 * @module pipeline/units/api-evolution
 */

import { launchStageAgent } from '../runtime/context.js';
import type { ApiEvolutionContext } from '../runtime/capabilities.js';
import { verificationService } from '../../verification/workspace/gates.js';
import { createHash, randomUUID } from 'node:crypto';
import pLimit from 'p-limit';
import type { ApiChangeRequest } from '../../agents/role-schemas.js';
import { asTreeOid } from '../../spec/ids.js';
import type {
  CompilationUnitSpec, FrozenPlan, GateResult, UnitCertificate,
} from '../../spec/contracts.js';
import { CandidateWorkspace, authoredCandidate, certifyCandidate } from '../../workspace/index.js';
import {
  ApiEvolutionBudget,
  computeUnitApiEvolutionCeiling,
  findActiveTransitiveDependents,
  getTransitiveAncestors,
  loadActiveWipDependents,
  verifyWipDependents,
  type ApiEvolutionBudgetCheck,
  type ApiEvolutionResult,
  type LoadedWipDependent,
} from './api-evolution-budget.js';

export {
  ApiEvolutionBudget,
  computeUnitApiEvolutionCeiling,
  findActiveTransitiveDependents,
  type ApiEvolutionBudgetCheck,
  type ApiEvolutionResult,
};

/**
 * Per-unit serialized API Evolution Coordinator.
 *
 * Requests targeting the same upstream unit `U` serialize on `unitLock(U)` while
 * requests targeting distinct upstream units execute concurrently.
 */
export class ApiEvolutionCoordinator {
  private readonly ctx: ApiEvolutionContext;
  private readonly plan: FrozenPlan;
  private readonly unitLocks = new Map<string, ReturnType<typeof pLimit>>();
  private readonly maxMaintainerRounds: number;

  constructor(ctx: ApiEvolutionContext, plan: FrozenPlan, maxMaintainerRounds = 2) {
    this.ctx = ctx;
    this.plan = plan;
    this.maxMaintainerRounds = Math.max(1, maxMaintainerRounds);
  }

  private getUnitLock(unitId: string): ReturnType<typeof pLimit> {
    let lock = this.unitLocks.get(unitId);
    if (!lock) {
      lock = pLimit(1);
      this.unitLocks.set(unitId, lock);
    }
    return lock;
  }

  /**
   * Evolve upstream unit `request.targetUnit` on behalf of `requestingUnitId`
   * using empirical compatibility verification (Fast Path vs. Breaking Co-Evolution).
   */
  async evolve(
    requestingUnitId: string,
    request: ApiChangeRequest,
    attempt = 1,
    options?: { readonly replayable?: boolean },
  ): Promise<ApiEvolutionResult> {
    const unitById = new Map(this.plan.units.map((u) => [u.id, u]));
    const targetUnit = unitById.get(request.targetUnit);
    if (!targetUnit) {
      return {
        merged: false,
        targetUnit: request.targetUnit,
        error: `Unknown targetUnit "${request.targetUnit}" in apiChangeRequest`,
      };
    }

    const ancestors = getTransitiveAncestors(this.plan, requestingUnitId);
    if (!ancestors.has(targetUnit.id)) {
      return {
        merged: false,
        targetUnit: targetUnit.id,
        error: `Unit "${requestingUnitId}" may only request API evolution on its upstream prerequisite units; "${targetUnit.id}" is not an ancestor`,
      };
    }

    // Serialize strictly per target upstream unit (never globally across unrelated units!)
    return this.getUnitLock(targetUnit.id)(async () => {
      const generation = this.ctx.getGeneration();
      const runPlanHash = this.ctx.getRunPlanHash();
      const maxOuterCompatRetries = 2;
      const requestId = options?.replayable
        ? createHash('sha256').update(JSON.stringify([requestingUnitId, ApiEvolutionBudget.normalizeKey(request)])).digest('hex')
        : undefined;
      if (requestId) {
        // Resume reconciles Git promotions into the ledger before Stage 3 runs.
        const published = this.ctx.ledger.getCommittedReceipts(generation).find(({ receipt }) =>
          receipt.kind === 'api-evolution' && receipt.unitId === targetUnit.id && receipt.planHash === runPlanHash &&
          receipt.unitMeta?.apiRequestId === requestId,
        );
        if (published) {
          return {
            merged: true,
            targetUnit: targetUnit.id,
            newVersion: published.receipt.unitMeta?.unitVersion,
            commitOid: published.commitOid,
            treeOid: published.receipt.resultTreeOid,
          };
        }
      }

      this.ctx.logger.info(
        `ApiEvolutionCoordinator starting evolution of "${targetUnit.id}" requested by "${requestingUnitId}" (kind=${request.kind})`,
      );

      for (let outerAttempt = 1; outerAttempt <= maxOuterCompatRetries; outerAttempt++) {
        const existingRow = this.ctx.ledger.getUnit(targetUnit.id);
        const nextVersion = await this.ctx.gitRepo.nextUnitVersion(targetUnit.id, existingRow?.unitVersion);

        const baseCommit = await this.ctx.gitRepo.getTipCommit();
        const baseTreeOid = await this.ctx.gitRepo.getCommitTree(baseCommit);

        // Snapshot pinned upstream dependency tips immediately alongside baseCommit (zero TOCTOU!)
        const pinnedUpstreams: Record<string, string> = {};
        for (const depId of targetUnit.dependsOn) {
          const tip = await this.ctx.gitRepo.getUnitTip(depId);
          if (tip) pinnedUpstreams[depId] = tip;
        }

        const wipDependents = await loadActiveWipDependents(
          this.ctx,
          this.plan,
          targetUnit.id,
          generation,
          runPlanHash,
        );
        const wipSignature = (wip: readonly LoadedWipDependent[]): string =>
          JSON.stringify(wip.map(({ unit, wip: state }) => [unit.id, state.commitOid]).sort((a, b) => a[0]!.localeCompare(b[0]!)));
        const verifiedWipSignature = wipSignature(wipDependents);

        const lease = await this.ctx.worktreePool.acquire(baseCommit, {
          leaseId: `api-evo-${targetUnit.id}-v${nextVersion}-${randomUUID().slice(0, 6)}`,
          cacheSeed: this.ctx.languagePack.cacheSeed,
          cacheKey: this.ctx.cacheKey,
        });

        try {
          // 1. Run upstream maintainer (resolver) strictly within targetUnit.targetPath
          let candidateTreeOid = baseTreeOid;
          let maintainerOk = false;
          let lastErr = 'unknown error';
          let lastWipRegressed: string[] = [];
          let maintainerResults: readonly GateResult[] = [];

          for (let round = 1; round <= this.maxMaintainerRounds; round++) {
            const prompt = await this.ctx.promptAssembler.assemble({
              role: 'resolver',
              unitId: targetUnit.id,
              taskContext: {
                targetFiles: [targetUnit.targetPath],
                extraSections: {
                  'Upstream API Evolution Request': [
                    `- **Target Upstream Unit**: \`${targetUnit.id}\` (\`${targetUnit.targetPath}\`)`,
                    `- **Requested By Downstream Unit**: \`${requestingUnitId}\``,
                    `- **Change Kind**: \`${request.kind}\``,
                    `- **Reason**: ${request.reason}`,
                    `- **Proposed API**: ${request.proposedApi}`,
                    `Edit strictly inside \`${targetUnit.targetPath}\`. Prefer additive backwards-compatible APIs whenever feasible so already-certified dependents keep compiling unchanged.`,
                    ...(wipDependents.length > 0
                      ? [
                          `- **Active In-Flight WIP Dependents (MUST Stay Backwards-Compatible)**: ${wipDependents.map((w) => `\`${w.unit.id}\``).join(', ')}. These units are currently in flight and CANNOT be co-evolved; your evolution MUST be backwards-compatible with them (e.g., default method, extension interface/trait, new overload, or optional parameter).`,
                        ]
                      : []),
                  ].join('\n'),
                },
              },
              ...(round > 1
                ? {
                    diagnosticPack: {
                      attempt: round,
                      reason: `Upstream API evolution candidate for "${targetUnit.id}" failed verification: ${lastErr}`,
                    },
                  }
                : {}),
            });

            const launched = await launchStageAgent(this.ctx, {
              role: 'resolver',
              stage: 3,
              generation,
              prompt,
              workspace: lease,
              unitId: targetUnit.id,
              attempt: attempt + round - 1,
            });

            if (!launched.ok) {
              lastErr = launched.error;
              continue;
            }

            const candidate = new CandidateWorkspace(this.ctx.gitRepo, lease.path, this.ctx.excludeMatcher);
            candidateTreeOid = await candidate.snapshot({
              baseTreeOid, manifestPack: this.ctx.languagePack,
              lockfiles: { ownedPaths: [targetUnit.targetPath], expectedPaths: [targetUnit.targetPath] },
            });

            // Step (a): Verify unitBuild(U) + unitTest(U) + unitLint(U)
            const unitCheck = await verificationService(this.ctx).unit({
              ctx: this.ctx,
              unit: targetUnit,
              worktreePath: lease.path,
              treeOid: candidateTreeOid,
              readUnitFile: (path) => candidate.readUnitFile(targetUnit.targetPath, path),
              env: lease.env,
              cacheDir: lease.cacheDir,
              namePrefix: 'api-evo',
              tier: 2,
              includeLint: true,
            });
            maintainerResults = unitCheck.results;
            if (!unitCheck.passed) {
              lastWipRegressed = [];
              lastErr = unitCheck.summary;
              continue;
            }

            if (wipDependents.length > 0) {
              const wipCheck = await verifyWipDependents(
                this.ctx,
                this.plan,
                baseCommit,
                baseTreeOid,
                candidateTreeOid,
                wipDependents,
              );
              if (!wipCheck.passed) {
                lastWipRegressed = [...wipCheck.regressedUnits];
                lastErr = `Candidate evolution broke active in-flight WIP dependent(s) [${wipCheck.regressedUnits.join(', ')}] (cannot be co-evolved; refine "${targetUnit.id}" to be backwards-compatible):\n\n${wipCheck.diagnostics.join('\n\n')}`;
                this.ctx.logger.info(
                  `ApiEvolutionCoordinator("${targetUnit.id}") round ${round}/${this.maxMaintainerRounds}: WIP dependent(s) regressed (${wipCheck.regressedUnits.join(', ')}); retrying with backwards-compatible guidance`,
                );
                continue;
              }
            }

            lastWipRegressed = [];
            maintainerOk = true;
            break;
          }

          if (!maintainerOk) {
            if (lastWipRegressed.length > 0) {
              this.ctx.logger.info(
                `ApiEvolutionCoordinator("${targetUnit.id}") rejected: WIP dependent(s) remained broken (${lastWipRegressed.join(', ')}) after ${this.maxMaintainerRounds} round(s)`,
              );
              return {
                merged: false,
                targetUnit: targetUnit.id,
                brokenDependents: lastWipRegressed,
                error: `Upstream API evolution for "${targetUnit.id}" broke active in-flight WIP dependent(s) [${lastWipRegressed.join(', ')}]: ${lastErr}`,
              };
            }
            return {
              merged: false,
              targetUnit: targetUnit.id,
              error: `Upstream maintainer for "${targetUnit.id}" failed verification: ${lastErr}`,
            };
          }

          // Step (b) & (c): Empirical Compatibility Gate across already-certified/provisional dependents (zero LLM calls!)
          const getActiveDependentsNow = (): CompilationUnitSpec[] =>
            findActiveTransitiveDependents(this.plan, targetUnit.id, (uid) => {
              const row = this.ctx.ledger.getUnit(uid);
              return row?.status === 'certified' || row?.status === 'provisional';
            });

          const activeDependents = getActiveDependentsNow();
          const verifiedDependentIds = new Set(activeDependents.map((d) => d.id));

          const brokenDependents: CompilationUnitSpec[] = [];
          const brokenDiagnostics: string[] = [];

          for (const depUnit of activeDependents) {
            const candidate = new CandidateWorkspace(this.ctx.gitRepo, lease.path, this.ctx.excludeMatcher, candidateTreeOid);
            const depCheck = await verificationService(this.ctx).unit({
              ctx: this.ctx,
              unit: depUnit,
              worktreePath: lease.path,
              treeOid: candidateTreeOid,
              readUnitFile: (path) => candidate.readUnitFile(depUnit.targetPath, path),
              env: lease.env,
              cacheDir: lease.cacheDir,
              namePrefix: 'api-evo',
              tier: 2,
              includeLint: false,
            });
            if (!depCheck.passed) {
              brokenDependents.push(depUnit);
              brokenDiagnostics.push(`### Dependent \`${depUnit.id}\` (\`${depUnit.targetPath}\`)\n${depCheck.summary}`);
            }
          }

          // Step (d) vs Step (e): Fast Path vs. Scoped Co-Evolution Path
          let evolutionPath: 'fast' | 'co-evolution' = 'fast';
          const ownedUnitPaths = [targetUnit.targetPath];
          const additionalUnitRefUpdates: Array<{ readonly unitId: string; readonly version: number }> = [];

          if (brokenDependents.length > 0) {
            evolutionPath = 'co-evolution';
            for (const broken of brokenDependents) {
              ownedUnitPaths.push(broken.targetPath);
            }

            let coEvoOk = false;
            let coEvoErr = brokenDiagnostics.join('\n\n');

            const verifyCoEvolvedUnits = async (
              units: readonly CompilationUnitSpec[],
              candidate: CandidateWorkspace,
              treeOid: string,
            ): Promise<{ failures: string[]; results: GateResult[] }> => {
              const failures: string[] = [];
              const results: GateResult[] = [];
              for (const checkUnit of units) {
                const checkRes = await verificationService(this.ctx).unit({
                  ctx: this.ctx,
                  unit: checkUnit,
                  worktreePath: lease.path,
                  treeOid,
                  readUnitFile: (path) => candidate.readUnitFile(checkUnit.targetPath, path),
                  env: lease.env,
                  cacheDir: lease.cacheDir,
                  namePrefix: 'api-evo',
                  tier: 2,
                  includeLint: checkUnit.id === targetUnit.id,
                });
                results.push(...checkRes.results);
                if (!checkRes.passed) {
                  failures.push(`Unit \`${checkUnit.id}\`: ${checkRes.summary}`);
                }
              }
              return { failures, results };
            };

            for (let round = 1; round <= this.maxMaintainerRounds; round++) {
              const preCoEvoTree = candidateTreeOid;
              const coPrompt = await this.ctx.promptAssembler.assemble({
                role: 'resolver',
                unitId: targetUnit.id,
                taskContext: {
                  targetFiles: ownedUnitPaths,
                  extraSections: {
                    'Breaking API Co-Evolution Scope': [
                      `Candidate evolution of \`${targetUnit.id}\` broke ${brokenDependents.length} active dependent unit(s): ${brokenDependents.map((d) => `\`${d.id}\``).join(', ')}.`,
                      `You own \`${ownedUnitPaths.join('`, `')}\` together. Update call sites in the broken dependent(s) (or refine \`${targetUnit.id}\`) so ALL affected units build and pass tests together.`,
                    ].join('\n'),
                  },
                },
                diagnosticPack: {
                  attempt: round,
                  reason: `Co-evolution required for [${targetUnit.id}, ${brokenDependents.map((d) => d.id).join(', ')}]`,
                  commandOutput: coEvoErr,
                },
              });

              const coLaunched = await launchStageAgent(this.ctx, {
                role: 'resolver',
                stage: 3,
                generation,
                prompt: coPrompt,
                workspace: lease,
                unitId: targetUnit.id,
                attempt: attempt + round,
              });

              if (!coLaunched.ok) {
                coEvoErr = coLaunched.error;
                continue;
              }

              const candidate = new CandidateWorkspace(this.ctx.gitRepo, lease.path, this.ctx.excludeMatcher);
              candidateTreeOid = await candidate.snapshot({
                baseTreeOid, manifestPack: this.ctx.languagePack,
                lockfiles: { ownedPaths: ownedUnitPaths, expectedPaths: ownedUnitPaths },
              });

              // Check whether targetUnit itself changed during co-evolution; if so, re-verify
              // ALL activeDependents (not only brokenDependents) so initially-passing dependents
              // cannot silently break!
              const coDiffs = await this.ctx.gitRepo.diffTrees(preCoEvoTree, candidateTreeOid);
              const normTarget = targetUnit.targetPath.replaceAll('\\', '/').replace(/\/+$/, '');
              const targetUnitChanged = coDiffs.some(
                (d) => d.path === normTarget || d.path.startsWith(`${normTarget}/`),
              );
              const unitsToVerify = targetUnitChanged
                ? [targetUnit, ...activeDependents]
                : [targetUnit, ...brokenDependents];

              const { failures, results: coEvoResults } = await verifyCoEvolvedUnits(unitsToVerify, candidate, candidateTreeOid);
              const wipCheck = wipDependents.length > 0
                ? await verifyWipDependents(
                  this.ctx,
                  this.plan,
                  baseCommit,
                  baseTreeOid,
                  candidateTreeOid,
                  wipDependents,
                )
                : undefined;
              if (wipCheck && !wipCheck.passed) {
                this.ctx.logger.info(
                  `ApiEvolutionCoordinator("${targetUnit.id}") co-evolution round ${round}/${this.maxMaintainerRounds}: WIP dependent(s) regressed (${wipCheck.regressedUnits.join(', ')})`,
                );
                failures.push(...wipCheck.diagnostics);
              }
              if (failures.length === 0) {
                maintainerResults = coEvoResults;
                coEvoOk = true;
                break;
              }
              coEvoErr = failures.join('\n\n');
            }

            if (!coEvoOk) {
              return {
                merged: false,
                targetUnit: targetUnit.id,
                path: 'co-evolution',
                brokenDependents: brokenDependents.map((d) => d.id),
                error: `Co-evolution failed for [${targetUnit.id}, ${brokenDependents.map((d) => d.id).join(', ')}]: ${coEvoErr}`,
              };
            }

            for (const broken of brokenDependents) {
              const nextDepVer = await this.ctx.gitRepo.nextUnitVersion(broken.id, this.ctx.ledger.getUnit(broken.id)?.unitVersion);
              additionalUnitRefUpdates.push({ unitId: broken.id, version: nextDepVer });
            }
          }

          // Compute compact API changelog diff for any concurrent in-flight dependents
          const changelogDiff = await this.ctx.gitRepo.diffTreesPatch(
            baseTreeOid,
            candidateTreeOid,
            [targetUnit.targetPath],
          );

          const brokenIdSet = new Set(brokenDependents.map((d) => d.id));
          const versionByBrokenId = new Map(additionalUnitRefUpdates.map((u) => [u.unitId, u.version]));

          const verifiedCandidate = certifyCandidate(
            authoredCandidate(asTreeOid(candidateTreeOid), asTreeOid(baseTreeOid)),
            maintainerResults,
          );

          const publish = await this.ctx.mergeQueue.submitVerifiedCandidate({
            generation,
            planHash: runPlanHash,
            kind: 'api-evolution',
            unitId: targetUnit.id,
            unitVersion: nextVersion,
            baseCommit,
            candidate: verifiedCandidate,
            ownedUnitPaths,
            pinnedDependencyVersions: pinnedUpstreams,
            additionalUnitRefUpdates,
            cacheKey: this.ctx.cacheKey,
            subject: `aamf: api-evolution ${targetUnit.id}@v${nextVersion} (${evolutionPath})`,
            getCurrentUpstreamTips: async () => {
              const tips: Record<string, string> = {};
              for (const depId of targetUnit.dependsOn) {
                const tip = await this.ctx.gitRepo.getUnitTip(depId);
                if (tip) tips[depId] = tip;
              }
              return tips;
            },
            reverifyAfterRebase: async (rebaseCtx) => {
              const results: GateResult[] = [];
              for (const checkUnit of [targetUnit, ...activeDependents]) {
                const candidate = new CandidateWorkspace(this.ctx.gitRepo, rebaseCtx.worktreePath, this.ctx.excludeMatcher, rebaseCtx.treeOid);
                const checkRes = await verificationService(this.ctx).unit({
                  ctx: this.ctx,
                  unit: checkUnit,
                  worktreePath: rebaseCtx.worktreePath,
                  treeOid: rebaseCtx.treeOid,
                  readUnitFile: (path) => candidate.readUnitFile(checkUnit.targetPath, path),
                  env: rebaseCtx.env,
                  cacheDir: rebaseCtx.cacheDir,
                  namePrefix: 'api-evo',
                  tier: 2,
                  includeLint: checkUnit.id === targetUnit.id,
                });
                results.push(...checkRes.results);
                if (!checkRes.passed) {
                  return { passed: false, gateResults: results, summary: checkRes.summary };
                }
              }
              return { passed: true, gateResults: results };
            },
            validateBeforePublication: async () => {
              const liveWip = await loadActiveWipDependents(this.ctx, this.plan, targetUnit.id, generation, runPlanHash);
              return wipSignature(liveWip) === verifiedWipSignature
                ? { ok: true }
                : { ok: false, retryable: false, reason: `wip-dependents-changed:${targetUnit.id}` };
            },
            validateUnderWriterLock: () => {
              const liveActive = getActiveDependentsNow();
              const newDependents = liveActive
                .map((d) => d.id)
                .filter((id) => !verifiedDependentIds.has(id));
              if (newDependents.length > 0) {
                return {
                  ok: false,
                  retryable: false,
                  reason: `active-dependents-changed:${newDependents.join(',')}`,
                };
              }
              return { ok: true };
            },
            buildUnitMeta: ({ dependencyVersions }) => ({
              status: existingRow?.cert?.status ?? 'certified',
              unitVersion: nextVersion,
              dependencyVersions: { ...dependencyVersions },
              ...(existingRow?.cert?.profileFingerprint !== undefined
                ? { profileFingerprint: existingRow.cert.profileFingerprint }
                : {}),
              evidenceClass: existingRow?.cert?.evidenceClass ?? 'unit-tests-only',
              ...(existingRow?.cert?.openAuditDebt && existingRow.cert.openAuditDebt.length > 0
                ? { openAuditDebt: [...existingRow.cert.openAuditDebt] }
                : {}),
              prerequisiteContracts: existingRow?.cert?.prerequisiteContracts ?? {},
              ...(requestId ? { apiRequestId: requestId } : {}),
              upgradedDependents: activeDependents.map((d) => ({
                unitId: d.id,
                coEvolved: brokenIdSet.has(d.id),
                ...(brokenIdSet.has(d.id)
                  ? { unitVersion: versionByBrokenId.get(d.id) ?? 2 }
                  : {}),
              })),
            }),
            onProject: ({ commitOid, treeOid, receipt, dependencyVersions }) => {
              const publishedVersion = receipt.unitMeta?.unitVersion ?? nextVersion;
              const publishedDependentVersions = new Map(
                (receipt.unitMeta?.upgradedDependents ?? []).flatMap((dependent) =>
                  dependent.unitVersion === undefined ? [] : [[dependent.unitId, dependent.unitVersion] as const]),
              );
              // Atomically upgrade targetUnit's certificate and all active dependents' dependencyVectors
              const upgradedTarget = this.ctx.ledger.upgradeUnitCertificate(
                generation,
                targetUnit.id,
                (existing): UnitCertificate => ({
                  ...existing,
                  unitVersion: publishedVersion,
                  commitOid,
                  treeOid,
                  dependencyVersions: { ...dependencyVersions },
                  checks: [...existing.checks, ...receipt.gateEvidence],
                  certifiedAt: new Date().toISOString(),
                }),
              );
              if (!upgradedTarget) {
                this.ctx.ledger.upsertUnit(generation, {
                  unitId: targetUnit.id,
                  packageName: existingRow?.packageName ?? targetUnit.packageName,
                  targetPath: targetUnit.targetPath,
                  status: existingRow?.status ?? 'certified',
                  unitVersion: publishedVersion,
                  unitCommit: commitOid,
                  certCommit: existingRow?.certCommit,
                  certTree: existingRow?.certTree,
                  cert: existingRow?.cert,
                });
              }

              for (const depUnit of activeDependents) {
                this.ctx.ledger.upgradeUnitCertificate(
                  generation,
                  depUnit.id,
                  (existing): UnitCertificate => ({
                    ...existing,
                    ...(brokenIdSet.has(depUnit.id)
                      ? {
                          unitVersion: publishedDependentVersions.get(depUnit.id) ?? versionByBrokenId.get(depUnit.id) ?? existing.unitVersion + 1,
                          commitOid,
                          treeOid,
                        }
                      : {}),
                    dependencyVersions: {
                      ...existing.dependencyVersions,
                      [targetUnit.id]: commitOid,
                    },
                    prerequisiteContracts: {
                      ...existing.prerequisiteContracts,
                      [targetUnit.id]: treeOid,
                    },
                    certifiedAt: new Date().toISOString(),
                  }),
                );
              }
            },
          });

          if (publish.status !== 'merged') {
            if (
              (publish.reason.startsWith('active-dependents-changed:') || publish.reason.startsWith('wip-dependents-changed:'))
              && outerAttempt < maxOuterCompatRetries
            ) {
              this.ctx.logger.info(
                `ApiEvolutionCoordinator("${targetUnit.id}") detected changed dependents (${publish.reason}); retrying compatibility checks`,
              );
              continue;
            }
            return {
              merged: false,
              targetUnit: targetUnit.id,
              path: evolutionPath,
              error: publish.reason,
            };
          }

          const publishedVersion = publish.receipt.unitMeta?.unitVersion ?? nextVersion;
          this.ctx.logger.info(
            `ApiEvolutionCoordinator evolved "${targetUnit.id}" to v${publishedVersion} (${evolutionPath}, commit=${publish.commitOid.slice(0, 8)}, upgraded=${activeDependents.length}, wipChecked=${wipDependents.length})`,
          );

          return {
            merged: true,
            targetUnit: targetUnit.id,
            newVersion: publishedVersion,
            commitOid: publish.commitOid,
            treeOid: publish.treeOid,
            path: evolutionPath,
            brokenDependents: brokenDependents.map((d) => d.id),
            upgradedDependents: activeDependents.map((d) => d.id),
            changelogDiff,
          };
        } finally {
          await lease.release();
        }
      }

      return {
        merged: false,
        targetUnit: targetUnit.id,
        error: `API evolution for "${targetUnit.id}" exhausted concurrent active-dependent retries`,
      };
    });
  }
}
