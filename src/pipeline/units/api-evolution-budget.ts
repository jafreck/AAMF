/**
 * API evolution budget tracking, transitive dependent discovery, and in-flight
 * WIP dependent compatibility probing.
 *
 * @module pipeline/units/api-evolution-budget
 */

import { randomUUID } from 'node:crypto';
import type { ApiChangeRequest } from '../../agents/role-schemas.js';
import { buildUnitWiringDepConstraints } from '../../languages/wiring.js';
import type { CompilationUnitSpec, FrozenPlan, UnitWipState } from '../../spec/contracts.js';
import { withVerificationTree } from '../../verification/index.js';
import { verificationService } from '../../verification/workspace/gates.js';
import { CandidateWorkspace } from '../../workspace/index.js';
import { overlayScopedDelta } from '../../workspace/paths.js';
import type { ApiEvolutionContext } from '../runtime/capabilities.js';
import { applyTemporaryUnitWiring } from './wiring.js';

const MAX_CONSECUTIVE_FAILED_EVOLUTIONS = 2;

export function computeUnitApiEvolutionCeiling(
  unit: Pick<CompilationUnitSpec, 'dependsOn'>,
  override?: number,
): number {
  return override ?? Math.max(8, unit.dependsOn.length * 2);
}

export interface ApiEvolutionBudgetCheck {
  readonly allowed: boolean;
  readonly reason?: string;
}

export class ApiEvolutionBudget {
  private used = 0;
  private readonly consecutiveFailuresByScope = new Map<string, number>();
  private readonly seenKeys = new Set<string>();
  readonly unitId: string;
  readonly maxEvolutions: number;

  constructor(unitId: string, maxEvolutions: number) {
    this.unitId = unitId;
    this.maxEvolutions = maxEvolutions;
  }

  static normalizeKey(req: Pick<ApiChangeRequest, 'targetUnit' | 'proposedApi'>): string {
    return `${req.targetUnit.trim()}\0${req.proposedApi.replace(/\r\n/g, '\n').trim()}`;
  }

  get count(): number {
    return this.used;
  }

  getConsecutiveFailedCount(scopeId = 'default'): number {
    return this.consecutiveFailuresByScope.get(scopeId) ?? 0;
  }

  isExhaustedOrStalled(scopeId = 'default'): boolean {
    return (
      this.used >= this.maxEvolutions
      || this.getConsecutiveFailedCount(scopeId) >= MAX_CONSECUTIVE_FAILED_EVOLUTIONS
    );
  }

  tryAcquire(
    req: Pick<ApiChangeRequest, 'targetUnit' | 'proposedApi'>,
    scopeId = 'default',
  ): ApiEvolutionBudgetCheck {
    const key = ApiEvolutionBudget.normalizeKey(req);
    if (this.seenKeys.has(key)) {
      return {
        allowed: false,
        reason: `Duplicate API evolution request for unit "${this.unitId}" targeting "${req.targetUnit}" did not converge`,
      };
    }
    const consecutiveFailures = this.getConsecutiveFailedCount(scopeId);
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILED_EVOLUTIONS) {
      return {
        allowed: false,
        reason: `API evolution stalled for unit "${this.unitId}" after ${consecutiveFailures} consecutive failed evolutions (target "${req.targetUnit}")`,
      };
    }
    if (this.used >= this.maxEvolutions) {
      return {
        allowed: false,
        reason: `API evolution limit reached for unit "${this.unitId}" (${this.used}/${this.maxEvolutions}, target "${req.targetUnit}")`,
      };
    }
    this.seenKeys.add(key);
    this.used += 1;
    return { allowed: true };
  }

  recordOutcome(merged: boolean, scopeId = 'default'): void {
    if (merged) {
      this.consecutiveFailuresByScope.set(scopeId, 0);
    } else {
      this.consecutiveFailuresByScope.set(scopeId, this.getConsecutiveFailedCount(scopeId) + 1);
    }
  }

  /** Re-account a dispatched request recorded before a crash so resume consumes the same budget. */
  restore(req: Pick<ApiChangeRequest, 'targetUnit' | 'proposedApi'>, merged: boolean, scopeId = 'default'): void {
    const key = ApiEvolutionBudget.normalizeKey(req);
    if (this.seenKeys.has(key)) return;
    this.seenKeys.add(key);
    this.used += 1;
    this.recordOutcome(merged, scopeId);
  }
}

export interface LoadedWipDependent {
  readonly unit: CompilationUnitSpec;
  readonly wip: {
    readonly commitOid: string;
    readonly treeOid: string;
    readonly state: UnitWipState;
  };
}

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

export function getTransitiveAncestors(plan: FrozenPlan, unitId: string): Set<string> {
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

export async function loadActiveWipDependents(
  ctx: ApiEvolutionContext,
  plan: FrozenPlan,
  targetUnitId: string,
  generation: number,
  planHash: string,
): Promise<LoadedWipDependent[]> {
  const nonActiveDependents = findActiveTransitiveDependents(plan, targetUnitId, (uid) => {
    const row = ctx.ledger.getUnit(uid);
    return row?.status !== 'certified' && row?.status !== 'provisional';
  });
  const loaded: LoadedWipDependent[] = [];
  for (const depUnit of nonActiveDependents) {
    const wip = await ctx.gitRepo.loadUnitWip(depUnit.id, { generation, planHash });
    if (!wip) continue;
    if (wip.state.completedTaskIds.length === 0 && !wip.state.spineDone) continue;
    loaded.push({ unit: depUnit, wip });
  }
  return loaded;
}

export async function verifyWipDependents(
  ctx: ApiEvolutionContext,
  plan: FrozenPlan,
  baseCommit: string,
  baseTreeOid: string,
  candidateTreeOid: string,
  wipDependents: readonly LoadedWipDependent[],
): Promise<{
  readonly passed: boolean;
  readonly regressedUnits: readonly string[];
  readonly diagnostics: readonly string[];
}> {
  if (wipDependents.length === 0) {
    return { passed: true, regressedUnits: [], diagnostics: [] };
  }

  const regressedUnits: string[] = [];
  const diagnostics: string[] = [];

  for (const { unit: depUnit, wip } of wipDependents) {
    const scratchLease = await ctx.worktreePool.acquire(baseCommit, {
      leaseId: `api-evo-wip-${depUnit.id.replace(/[^A-Za-z0-9._-]+/g, '_')}-${randomUUID().slice(0, 6)}`,
      cacheSeed: ctx.languagePack.cacheSeed,
      cacheKey: ctx.cacheKey,
    });
    try {
      const runOverlayCheck = async (ontoTreeOid: string) => {
        const overlaidTreeOid = await overlayScopedDelta(
          ctx.gitRepo,
          wip.state.forkTreeOid,
          wip.treeOid,
          ontoTreeOid,
          [depUnit.targetPath],
        );
        const candidate = new CandidateWorkspace(ctx.gitRepo, scratchLease.path, ctx.excludeMatcher, overlaidTreeOid);
        await candidate.restore();
        if (wip.state.mode === 'wide-unit' && !wip.state.integrateDone) {
          await candidate.snapshotVerificationView(() => applyTemporaryUnitWiring({
            ctx,
            worktreePath: scratchLease.path,
            unitTargetPath: depUnit.targetPath,
            treeOid: overlaidTreeOid,
            wiringDeltas: wip.state.wiringDeltas.map((e) => e.delta),
            options: buildUnitWiringDepConstraints(plan, depUnit),
          }));
        }
        const check = await verificationService(ctx).unit({
          ctx,
          unit: depUnit,
          worktreePath: scratchLease.path,
          treeOid: overlaidTreeOid,
          readUnitFile: (path) => candidate.readUnitFile(depUnit.targetPath, path, 'wired'),
          env: scratchLease.env,
          cacheDir: scratchLease.cacheDir,
          namePrefix: 'api-evo',
          tier: 2,
          includeLint: false,
        });
        return {
          ...check,
          results: check.results.map((r) => withVerificationTree(r, candidate.wiredTreeOid)),
          failedResults: check.failedResults.map((r) => withVerificationTree(r, candidate.wiredTreeOid)),
        };
      };

      const candidateCheck = await runOverlayCheck(candidateTreeOid);
      if (!candidateCheck.passed) {
        const baselineCheck = await runOverlayCheck(baseTreeOid);
        if (baselineCheck.passed) {
          regressedUnits.push(depUnit.id);
          diagnostics.push(
            `### In-Flight WIP Dependent \`${depUnit.id}\` (\`${depUnit.targetPath}\`)\n${candidateCheck.summary}`,
          );
        } else {
          ctx.logger.debug(
            `ApiEvolutionCoordinator: WIP dependent "${depUnit.id}" already failed on baseTreeOid (${baseTreeOid.slice(0, 8)}); not treating as an evolution regression`,
          );
        }
      }
    } finally {
      await scratchLease.release();
    }
  }

  return {
    passed: regressedUnits.length === 0,
    regressedUnits,
    diagnostics,
  };
}
