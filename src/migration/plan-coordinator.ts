import type { Plan, Unit } from '../contracts.ts';
import { overlap } from '../knowledge/plan.ts';
import { canonical } from '../spec.ts';
import { recordPlanRevision } from '../state/plan-revisions.ts';
import type { Writer } from '../state/schema.ts';

export type UnitState = 'pending' | 'running' | 'replanning' | 'stale' | 'done' | 'failed';
export type PlanDiffDisposition = 'unchanged' | 'reverify' | 'rebuild';

export interface UnitLease {
  readonly unit: string;
  readonly planRevision: number;
  readonly baseCommit: string;
  readonly leasedPaths: readonly string[];
}

export interface UnitRuntimeRecord {
  readonly id: string;
  state: UnitState;
  commit: string | null;
  replanCount: number;
  apiRoundCount: number;
  lease: UnitLease | null;
}

export interface ApiChangeItem {
  readonly requester: string;
  readonly upstream: string;
  readonly reason: string;
}

export class ReplanBudgetExhausted extends Error {}
export class ApiEvolutionBudgetExhausted extends Error {}

function unitCodeSignature(unit: Unit): string {
  const tasks = [...unit.tasks]
    .map(task => ({
      sources: [...task.sources].sort(),
      ranges: task.ranges ? [...task.ranges].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.end - b.end) : undefined,
      obligations: [...task.obligations].sort(),
      paths: [...task.paths].sort(),
    }))
    .sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return canonical({
    root: unit.root,
    contract: unit.contract,
    externalContract: unit.externalContract ?? null,
    publicBoundary: unit.publicBoundary ?? false,
    symbolOwnership: unit.symbolOwnership ?? null,
    tasks,
  });
}

function sortedDeps(unit: Unit): string[] {
  return [...unit.dependsOn].sort();
}

export function diffPlans(prev: Plan, next: Plan): Map<string, PlanDiffDisposition> {
  const prevById = new Map(prev.units.map(unit => [unit.id, unit]));
  const nextById = new Map(next.units.map(unit => [unit.id, unit]));
  const memo = new Map<string, PlanDiffDisposition>();
  const visiting = new Set<string>();

  function resolve(id: string): PlanDiffDisposition {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return 'rebuild';
    visiting.add(id);
    const nextUnit = nextById.get(id)!;
    const prevUnit = prevById.get(id);
    let disposition: PlanDiffDisposition;
    if (!prevUnit) {
      disposition = 'rebuild';
    } else if (unitCodeSignature(prevUnit) !== unitCodeSignature(nextUnit)) {
      disposition = 'rebuild';
    } else if (canonical(sortedDeps(prevUnit)) !== canonical(sortedDeps(nextUnit))) {
      disposition = 'reverify';
    } else {
      const depsChanged = nextUnit.dependsOn.some(dep => resolve(dep) !== 'unchanged');
      disposition = depsChanged ? 'reverify' : 'unchanged';
    }
    visiting.delete(id);
    memo.set(id, disposition);
    return disposition;
  }

  for (const unit of next.units) resolve(unit.id);
  return memo;
}

export interface CoordinatorOptions {
  readonly maxReplansPerUnit?: number;
  readonly maxGlobalReplans?: number;
  readonly maxApiEvolutionsPerUnit?: number;
  readonly canaryFanOutThreshold?: number;
  readonly canaryCount?: number;
  readonly writer?: Writer;
}

function transitiveDependents(plan: Plan, rootId: string): Set<string> {
  const result = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const current = queue.shift()!;
    for (const unit of plan.units) {
      if (unit.dependsOn.includes(current) && !result.has(unit.id)) {
        result.add(unit.id);
        queue.push(unit.id);
      }
    }
  }
  return result;
}

export function detectBlastRadius(plan: Plan, upstreamId: string, brokenPaths: readonly string[]): string[] {
  if (!brokenPaths.length) return [];
  const downstream = transitiveDependents(plan, upstreamId);
  const candidates = plan.units
    .filter(unit => downstream.has(unit.id))
    .sort((a, b) => b.root.split('/').length - a.root.split('/').length || b.root.length - a.root.length);
  const affected = new Set<string>();
  for (const file of brokenPaths) {
    const owner = candidates.find(unit => unit.root === '.' || file === unit.root || file.startsWith(`${unit.root}/`));
    if (owner) affected.add(owner.id);
  }
  return [...affected].sort();
}

export interface InstallRevisionOptions {
  readonly reason: string;
  readonly triggerUnit?: string;
  readonly validate: (candidate: Plan) => Plan;
}

export class PlanCoordinator {
  private currentRevision = 1;
  private currentPlan: Plan;
  private readonly history = new Map<number, Plan>();
  private readonly units = new Map<string, UnitRuntimeRecord>();
  private readonly apiQueue = new Map<string, ApiChangeItem[]>();
  private globalReplans = 0;
  private readonly maxReplansPerUnit: number;
  private readonly maxGlobalReplans: number;
  private readonly maxApiEvolutionsPerUnit: number;
  private readonly canaryFanOutThreshold: number;
  private readonly canaryCount: number;
  private readonly writer?: Writer;

  constructor(initialPlan: Plan, options: CoordinatorOptions = {}) {
    this.currentPlan = structuredClone(initialPlan);
    this.maxReplansPerUnit = options.maxReplansPerUnit ?? 2;
    this.maxGlobalReplans = options.maxGlobalReplans ?? 10;
    this.maxApiEvolutionsPerUnit = options.maxApiEvolutionsPerUnit ?? 2;
    this.canaryFanOutThreshold = options.canaryFanOutThreshold ?? 4;
    this.canaryCount = options.canaryCount ?? 1;
    this.writer = options.writer;
    this.history.set(1, this.currentPlan);
    for (const unit of this.currentPlan.units) {
      this.units.set(unit.id, {
        id: unit.id,
        state: 'pending',
        commit: null,
        replanCount: 0,
        apiRoundCount: 0,
        lease: null,
      });
    }
    if (this.writer) {
      recordPlanRevision(this.writer, { plan: this.currentPlan, reason: 'initial' });
    }
  }

  get revision(): number {
    return this.currentRevision;
  }

  get plan(): Plan {
    return this.currentPlan;
  }

  get globalReplanCount(): number {
    return this.globalReplans;
  }

  record(unitId: string): UnitRuntimeRecord {
    const entry = this.units.get(unitId);
    if (!entry) throw new Error(`Unknown unit: ${unitId}`);
    return entry;
  }

  state(unitId: string): UnitState {
    return this.record(unitId).state;
  }

  hydrateDone(unitId: string, commit: string): void {
    const entry = this.record(unitId);
    entry.state = 'done';
    entry.commit = commit;
    entry.lease = null;
  }

  releaseLease(lease: UnitLease): void {
    const entry = this.units.get(lease.unit);
    if (entry && entry.lease === lease) {
      entry.lease = null;
      if (entry.state === 'running') entry.state = 'pending';
    }
  }

  readyUnits(): Unit[] {
    const blockedRoots = this.currentPlan.units
      .filter(unit => {
        const state = this.units.get(unit.id)?.state;
        return state === 'running' || state === 'replanning';
      })
      .map(unit => unit.root);
    const paused = new Set<string>();
    for (const [upstreamId, queued] of this.apiQueue) {
      if (!queued.length) continue;
      for (const dep of transitiveDependents(this.currentPlan, upstreamId)) paused.add(dep);
    }
    const directDependents = new Map<string, Unit[]>();
    for (const unit of this.currentPlan.units) {
      for (const dep of unit.dependsOn) {
        const list = directDependents.get(dep) ?? [];
        list.push(unit);
        directDependents.set(dep, list);
      }
    }
    const canaryRemaining = new Map<string, number>();
    for (const [upstreamId, dependents] of directDependents) {
      if (dependents.length < this.canaryFanOutThreshold) continue;
      const doneCount = dependents.filter(unit => this.units.get(unit.id)?.state === 'done').length;
      if (doneCount >= this.canaryCount) continue;
      const runningCount = dependents.filter(unit => this.units.get(unit.id)?.state === 'running').length;
      canaryRemaining.set(upstreamId, Math.max(0, this.canaryCount - doneCount - runningCount));
    }
    const ready: Unit[] = [];
    for (const unit of this.currentPlan.units) {
      const entry = this.units.get(unit.id);
      if (!entry || entry.state !== 'pending') continue;
      if (paused.has(unit.id)) continue;
      if (!unit.dependsOn.every(dep => this.units.get(dep)?.state === 'done')) continue;
      if (blockedRoots.some(root => overlap(root, unit.root))) continue;
      if (unit.dependsOn.some(dep => {
        const remaining = canaryRemaining.get(dep);
        return remaining !== undefined && remaining <= 0;
      })) continue;
      for (const dep of unit.dependsOn) {
        const remaining = canaryRemaining.get(dep);
        if (remaining !== undefined) canaryRemaining.set(dep, remaining - 1);
      }
      ready.push(unit);
    }
    return ready;
  }

  requestApiChange(requesterId: string, upstreamId: string, reason: string): void {
    const requester = this.currentPlan.units.find(unit => unit.id === requesterId);
    const upstream = this.units.get(upstreamId);
    if (!requester || !upstream || !requester.dependsOn.includes(upstreamId)) {
      throw new Error(`Unauthorized API request from ${requesterId} to ${upstreamId}: direct dependency required`);
    }
    if (upstream.apiRoundCount >= this.maxApiEvolutionsPerUnit) {
      throw new ApiEvolutionBudgetExhausted(`API evolution budget exhausted for ${upstreamId} (${this.maxApiEvolutionsPerUnit})`);
    }
    const list = this.apiQueue.get(upstreamId) ?? [];
    list.push({ requester: requesterId, upstream: upstreamId, reason });
    this.apiQueue.set(upstreamId, list);
    const reqRecord = this.record(requesterId);
    if (reqRecord.state === 'running') {
      reqRecord.state = 'pending';
      reqRecord.lease = null;
    }
  }

  pendingApiRequests(upstreamId: string): readonly ApiChangeItem[] {
    return this.apiQueue.get(upstreamId) ?? [];
  }

  readyForApiEvolution(upstreamId: string): boolean {
    const queued = this.apiQueue.get(upstreamId);
    if (!queued?.length) return false;
    const downstream = transitiveDependents(this.currentPlan, upstreamId);
    for (const unitId of downstream) {
      if (this.units.get(unitId)?.state === 'running') return false;
    }
    return true;
  }

  drainApiBatch(upstreamId: string): ApiChangeItem[] {
    if (!this.readyForApiEvolution(upstreamId)) {
      throw new Error(`Cannot drain API batch for ${upstreamId} while downstream units are still running`);
    }
    const upstream = this.record(upstreamId);
    if (upstream.apiRoundCount >= this.maxApiEvolutionsPerUnit) {
      throw new ApiEvolutionBudgetExhausted(`API evolution budget exhausted for ${upstreamId} (${this.maxApiEvolutionsPerUnit})`);
    }
    const batch = this.apiQueue.get(upstreamId) ?? [];
    this.apiQueue.delete(upstreamId);
    upstream.apiRoundCount++;
    upstream.state = 'replanning';
    return batch;
  }

  applyApiEvolution(upstreamId: string, nextCommit: string, brokenPaths: readonly string[]): string[] {
    const upstream = this.record(upstreamId);
    upstream.commit = nextCommit;
    upstream.state = 'done';
    const affected = detectBlastRadius(this.currentPlan, upstreamId, brokenPaths);
    const invalidated: string[] = [];
    for (const unitId of affected) {
      const entry = this.units.get(unitId);
      if (entry && entry.state === 'done') {
        entry.state = 'stale';
        invalidated.push(unitId);
      }
    }
    return invalidated;
  }

  lease(unitId: string, baseCommit: string): UnitLease {
    const ready = this.readyUnits();
    const unit = ready.find(candidate => candidate.id === unitId);
    if (!unit) throw new Error(`Unit ${unitId} is not ready for dispatch`);
    const entry = this.record(unitId);
    const lease: UnitLease = Object.freeze({
      unit: unitId,
      planRevision: this.currentRevision,
      baseCommit,
      leasedPaths: Object.freeze([unit.root]),
    });
    entry.state = 'running';
    entry.lease = lease;
    return lease;
  }

  canLand(lease: UnitLease): { allowed: true } | { allowed: false; reason: string } {
    const entry = this.units.get(lease.unit);
    if (!entry) return { allowed: false, reason: `Unit ${lease.unit} was removed in planRevision ${this.currentRevision}` };
    if (entry.state === 'replanning') {
      return { allowed: false, reason: `Unit ${lease.unit} is currently replanning` };
    }
    if (lease.planRevision === this.currentRevision) return { allowed: true };
    const leasedPlan = this.history.get(lease.planRevision);
    const leasedUnit = leasedPlan?.units.find(unit => unit.id === lease.unit);
    const currentUnit = this.currentPlan.units.find(unit => unit.id === lease.unit);
    if (!leasedUnit || !currentUnit) {
      return { allowed: false, reason: `Unit ${lease.unit} changed across planRevision ${lease.planRevision} -> ${this.currentRevision}` };
    }
    const sameCode = unitCodeSignature(leasedUnit) === unitCodeSignature(currentUnit);
    const sameDeps = canonical(sortedDeps(leasedUnit)) === canonical(sortedDeps(currentUnit));
    if (sameCode && sameDeps) return { allowed: true };
    return {
      allowed: false,
      reason: `Fenced lease from planRevision ${lease.planRevision}: unit ${lease.unit} contract, scope, or dependencies changed in planRevision ${this.currentRevision}`,
    };
  }

  complete(lease: UnitLease, commit: string): boolean {
    const check = this.canLand(lease);
    const entry = this.units.get(lease.unit);
    if (!check.allowed) {
      if (entry && entry.lease === lease) {
        entry.lease = null;
        if (entry.state === 'running') entry.state = 'stale';
      }
      return false;
    }
    if (!entry) return false;
    entry.state = 'done';
    entry.commit = commit;
    entry.lease = null;
    return true;
  }

  fail(unitId: string): void {
    const entry = this.record(unitId);
    entry.state = 'failed';
    entry.lease = null;
  }

  markReplanning(unitId: string): void {
    const entry = this.record(unitId);
    entry.state = 'replanning';
  }

  markStale(unitId: string): void {
    const entry = this.record(unitId);
    if (entry.state === 'done') entry.state = 'stale';
  }

  resolveStale(unitId: string, verifiedPassed: boolean): UnitState {
    const entry = this.record(unitId);
    if (entry.state !== 'stale') throw new Error(`Unit ${unitId} is not stale`);
    entry.state = verifiedPassed ? 'done' : 'pending';
    return entry.state;
  }

  installRevision(nextCandidate: Plan, options: InstallRevisionOptions): Map<string, PlanDiffDisposition> {
    if (this.globalReplans >= this.maxGlobalReplans) {
      throw new ReplanBudgetExhausted(`Global replan budget exhausted (${this.maxGlobalReplans})`);
    }
    if (options.triggerUnit) {
      const existing = this.units.get(options.triggerUnit);
      if (existing && existing.replanCount >= this.maxReplansPerUnit) {
        throw new ReplanBudgetExhausted(`Unit ${options.triggerUnit} replan budget exhausted (${this.maxReplansPerUnit})`);
      }
    }
    const validated = structuredClone(options.validate(nextCandidate));
    const dispositions = diffPlans(this.currentPlan, validated);
    const nextRevision = this.currentRevision + 1;
    this.currentPlan = validated;
    this.currentRevision = nextRevision;
    this.history.set(nextRevision, validated);
    this.globalReplans++;

    const nextUnits = new Map<string, UnitRuntimeRecord>();
    for (const unit of validated.units) {
      const prior = this.units.get(unit.id);
      const disposition = dispositions.get(unit.id) ?? 'rebuild';
      const replanCount = (prior?.replanCount ?? 0) + (options.triggerUnit === unit.id ? 1 : 0);
      if (!prior) {
        nextUnits.set(unit.id, {
          id: unit.id, state: 'pending', commit: null, replanCount, apiRoundCount: 0, lease: null,
        });
        continue;
      }
      let state: UnitState = prior.state;
      let commit = prior.commit;
      let lease = prior.lease;
      if (disposition === 'unchanged') {
        if (state === 'replanning') state = commit ? 'done' : 'pending';
      } else if (disposition === 'reverify') {
        if (state === 'done') state = 'stale';
        else if (state === 'replanning') state = commit ? 'stale' : 'pending';
      } else {
        commit = null;
        if (state !== 'running') {
          state = 'pending';
          lease = null;
        }
      }
      nextUnits.set(unit.id, {
        id: unit.id, state, commit, replanCount, apiRoundCount: prior.apiRoundCount, lease,
      });
    }
    this.units.clear();
    for (const [id, record] of nextUnits) this.units.set(id, record);
    if (this.writer) {
      recordPlanRevision(this.writer, {
        plan: validated,
        reason: options.reason,
        triggerUnit: options.triggerUnit,
      });
    }
    return dispositions;
  }
}
