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
 * @module pipeline/api-evolution
 */

import { randomUUID } from 'node:crypto';
import pLimit from 'p-limit';
import type { ApiChangeRequest } from '../agents/role-schemas.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  GateResult,
  UnitCertificate,
} from '../spec/contracts.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  createCommandGate,
  type BoundGateStep,
} from '../verification/index.js';
import {
  expandUnitCommand,
  resolveUnitPackageName,
  type PipelineContext,
} from './types.js';

export interface ApiEvolutionResult {
  readonly merged: boolean;
  readonly targetUnit: string;
  readonly newVersion?: number;
  readonly commitOid?: string;
  readonly treeOid?: string;
  readonly path?: 'fast' | 'co-evolution';
  readonly brokenDependents?: readonly string[];
  readonly upgradedDependents?: readonly string[];
  readonly changelogDiff?: string;
  readonly error?: string;
}

function getTransitiveAncestors(plan: FrozenPlan, unitId: string): Set<string> {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  const ancestors = new Set<string>();
  const visit = (id: string): void => {
    for (const dep of unitById.get(id)?.dependsOn ?? []) {
      if (!ancestors.has(dep)) {
        ancestors.add(dep);
        visit(dep);
      }
    }
  };
  visit(unitId);
  return ancestors;
}

/**
 * Compute all already-certified or provisional transitive dependents of
 * `upstreamUnitId` in topological order.
 */
export function findActiveTransitiveDependents(
  plan: FrozenPlan,
  upstreamUnitId: string,
  isUnitActive: (unitId: string) => boolean,
): CompilationUnitSpec[] {
  const dependentsByUnit = new Map<string, string[]>(plan.units.map((u) => [u.id, []]));
  for (const unit of plan.units) {
    for (const dep of unit.dependsOn) {
      dependentsByUnit.get(dep)?.push(unit.id);
    }
  }

  const visited = new Set<string>();
  const queue: string[] = [...(dependentsByUnit.get(upstreamUnitId) ?? [])].sort();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const next of dependentsByUnit.get(cur) ?? []) {
      if (!visited.has(next)) queue.push(next);
    }
  }

  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  return [...visited]
    .filter((id) => isUnitActive(id))
    .map((id) => unitById.get(id))
    .filter((u): u is CompilationUnitSpec => u !== undefined)
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function runUnitVerificationGates(
  ctx: PipelineContext,
  unit: CompilationUnitSpec,
  worktreePath: string,
  treeOid: string,
  env: Readonly<Record<string, string>>,
  cacheDir: string | undefined,
  includeLint: boolean,
): Promise<{ readonly passed: boolean; readonly results: readonly GateResult[]; readonly summary: string }> {
  const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
  const writableRoots = [worktreePath, ...(cacheDir ? [cacheDir] : [])];
  const offline = ctx.spec.verification.offlineVerify;
  const steps: BoundGateStep[] = [];

  const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
  if (buildTpl) {
    const cmd = applyOfflineVerifyFlag(
      ctx.spec.target.language,
      expandUnitCommand(buildTpl, unitPkg),
      offline,
      ctx.spec.languages,
    );
    steps.push(
      bindGate(
        createCommandGate({
          name: `api-evo-build:${unit.id}`,
          tier: 2,
          kind: 'build',
          command: cmd,
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'build' },
      ),
    );
  }

  const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
  if (testTpl) {
    const cmd = applyOfflineVerifyFlag(
      ctx.spec.target.language,
      expandUnitCommand(testTpl, unitPkg),
      offline,
      ctx.spec.languages,
    );
    steps.push(
      bindGate(
        createCommandGate({
          name: `api-evo-test:${unit.id}`,
          tier: 2,
          kind: 'test',
          command: cmd,
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'test', waiverScope: unit.id },
      ),
    );
  }

  if (includeLint && ctx.spec.target.commands.lint) {
    const cmd = applyOfflineVerifyFlag(
      ctx.spec.target.language,
      ctx.spec.target.commands.lint,
      offline,
      ctx.spec.languages,
    );
    steps.push(
      bindGate(
        createCommandGate({
          name: `api-evo-lint:${unit.id}`,
          tier: 2,
          kind: 'lint',
          command: cmd,
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
          unitPackageName: unitPkg,
          relaxDeadCode: !ctx.spec.policy.strictDeadCodeLint,
        }),
        { treeOid },
        { gateKind: 'lint' },
      ),
    );
  }

  if (steps.length === 0) {
    return { passed: true, results: [], summary: '' };
  }

  const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
  const summary = await runner.runAll(treeOid, steps);
  const pack = summary.passed ? undefined : buildDiagnosticPack(summary.failedResults);
  return {
    passed: summary.passed,
    results: summary.results,
    summary: pack?.commandOutput ?? pack?.summary ?? '',
  };
}

/**
 * Per-unit serialized API Evolution Coordinator.
 *
 * Requests targeting the same upstream unit `U` serialize on `unitLock(U)` while
 * requests targeting distinct upstream units execute concurrently.
 */
export class ApiEvolutionCoordinator {
  private readonly ctx: PipelineContext;
  private readonly plan: FrozenPlan;
  private readonly unitLocks = new Map<string, ReturnType<typeof pLimit>>();
  private readonly maxMaintainerRounds: number;

  constructor(ctx: PipelineContext, plan: FrozenPlan, maxMaintainerRounds = 2) {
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

      for (let outerAttempt = 1; outerAttempt <= maxOuterCompatRetries; outerAttempt++) {
        const existingRow = this.ctx.ledger.getUnit(targetUnit.id);
        const nextVersion = Math.max(1, (existingRow?.unitVersion ?? existingRow?.cert?.unitVersion ?? 0) + 1);

        const baseCommit = await this.ctx.gitRepo.getTipCommit();
        const baseTreeOid = await this.ctx.gitRepo.getCommitTree(baseCommit);

        // Snapshot pinned upstream dependency tips immediately alongside baseCommit (zero TOCTOU!)
        const pinnedUpstreams: Record<string, string> = {};
        for (const depId of targetUnit.dependsOn) {
          const tip = await this.ctx.gitRepo.getUnitTip(depId);
          if (tip) pinnedUpstreams[depId] = tip;
        }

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
                  ].join('\n'),
                },
              },
              ...(round > 1
                ? {
                    diagnosticPack: {
                      attempt: round,
                      reason: `Upstream API evolution candidate for "${targetUnit.id}" failed build/test/lint: ${lastErr}`,
                    },
                  }
                : {}),
            });

            const launched = await this.ctx.launcher.launch({
              role: 'resolver',
              stage: 'stage3',
              generation,
              prompt,
              cwd: lease.path,
              writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
              readOnlyDirs: [this.ctx.spec.source.path],
              unitId: targetUnit.id,
              attempt: attempt + round - 1,
              mcpServers: this.ctx.getMcpServers(),
              signal: this.ctx.signal,
              extraEnv: lease.env,
            });

            if (!launched.ok) {
              lastErr = launched.error;
              continue;
            }

            if (this.ctx.languagePack.syncModuleTree) {
              await this.ctx.languagePack.syncModuleTree(lease.path, this.ctx.logger);
            }

            candidateTreeOid = await this.ctx.gitRepo.writeTreeFromDir(
              lease.path,
              this.ctx.excludeMatcher,
            );

            // Step (a): Verify unitBuild(U) + unitTest(U) + unitLint(U)
            const unitCheck = await runUnitVerificationGates(
              this.ctx,
              targetUnit,
              lease.path,
              candidateTreeOid,
              lease.env,
              lease.cacheDir,
              true,
            );
            maintainerResults = unitCheck.results;
            if (unitCheck.passed) {
              maintainerOk = true;
              break;
            }
            lastErr = unitCheck.summary;
          }

          if (!maintainerOk) {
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
            const depCheck = await runUnitVerificationGates(
              this.ctx,
              depUnit,
              lease.path,
              candidateTreeOid,
              lease.env,
              lease.cacheDir,
              false,
            );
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

              const coLaunched = await this.ctx.launcher.launch({
                role: 'resolver',
                stage: 'stage3',
                generation,
                prompt: coPrompt,
                cwd: lease.path,
                writableDirs: [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])],
                readOnlyDirs: [this.ctx.spec.source.path],
                unitId: targetUnit.id,
                attempt: attempt + round,
                mcpServers: this.ctx.getMcpServers(),
                signal: this.ctx.signal,
                extraEnv: lease.env,
              });

              if (!coLaunched.ok) {
                coEvoErr = coLaunched.error;
                continue;
              }

              if (this.ctx.languagePack.syncModuleTree) {
                await this.ctx.languagePack.syncModuleTree(lease.path, this.ctx.logger);
              }

              candidateTreeOid = await this.ctx.gitRepo.writeTreeFromDir(
                lease.path,
                this.ctx.excludeMatcher,
              );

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

              const failures: string[] = [];
              for (const checkUnit of unitsToVerify) {
                const checkRes = await runUnitVerificationGates(
                  this.ctx,
                  checkUnit,
                  lease.path,
                  candidateTreeOid,
                  lease.env,
                  lease.cacheDir,
                  checkUnit.id === targetUnit.id,
                );
                if (!checkRes.passed) {
                  failures.push(`Unit \`${checkUnit.id}\`: ${checkRes.summary}`);
                }
              }
              if (failures.length === 0) {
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
              const bRow = this.ctx.ledger.getUnit(broken.id);
              const nextDepVer = Math.max(1, (bRow?.unitVersion ?? bRow?.cert?.unitVersion ?? 0) + 1);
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

          const publish = await this.ctx.mergeQueue.submitUnitBranch({
            generation,
            planHash: runPlanHash,
            kind: 'api-evolution',
            unitId: targetUnit.id,
            unitVersion: nextVersion,
            baseCommit,
            authoredTreeOid: candidateTreeOid,
            ownedUnitPaths,
            pinnedDependencyVersions: pinnedUpstreams,
            additionalUnitRefUpdates,
            initialGateResults: maintainerResults,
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
                const checkRes = await runUnitVerificationGates(
                  this.ctx,
                  checkUnit,
                  rebaseCtx.worktreePath,
                  rebaseCtx.treeOid,
                  rebaseCtx.env,
                  rebaseCtx.cacheDir,
                  checkUnit.id === targetUnit.id,
                );
                results.push(...checkRes.results);
                if (!checkRes.passed) {
                  return { passed: false, gateResults: results, summary: checkRes.summary };
                }
              }
              return { passed: true, gateResults: results };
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
              upgradedDependents: activeDependents.map((d) => ({
                unitId: d.id,
                coEvolved: brokenIdSet.has(d.id),
                ...(brokenIdSet.has(d.id)
                  ? { unitVersion: versionByBrokenId.get(d.id) ?? 2 }
                  : {}),
              })),
            }),
            onProject: ({ commitOid, treeOid, dependencyVersions }) => {
              // Atomically upgrade targetUnit's certificate and all active dependents' dependencyVectors
              const upgradedTarget = this.ctx.ledger.upgradeUnitCertificate(
                generation,
                targetUnit.id,
                (existing): UnitCertificate => ({
                  ...existing,
                  unitVersion: nextVersion,
                  commitOid,
                  treeOid,
                  dependencyVersions: { ...dependencyVersions },
                  checks: [...existing.checks, ...maintainerResults],
                  certifiedAt: new Date().toISOString(),
                }),
              );
              if (!upgradedTarget) {
                this.ctx.ledger.upsertUnit(generation, {
                  unitId: targetUnit.id,
                  packageName: existingRow?.packageName ?? targetUnit.packageName,
                  targetPath: targetUnit.targetPath,
                  status: existingRow?.status ?? 'certified',
                  unitVersion: nextVersion,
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
                          unitVersion: versionByBrokenId.get(depUnit.id) ?? existing.unitVersion + 1,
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
              publish.reason.startsWith('active-dependents-changed:')
              && outerAttempt < maxOuterCompatRetries
            ) {
              this.ctx.logger.info(
                `ApiEvolutionCoordinator("${targetUnit.id}") detected newly active dependent(s) (${publish.reason}); retrying empirical compatibility check`,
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

          return {
            merged: true,
            targetUnit: targetUnit.id,
            newVersion: nextVersion,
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
