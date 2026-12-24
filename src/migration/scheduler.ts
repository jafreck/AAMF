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

export class ReplanBudgetExhausted extends Error {}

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

export interface SchedulerOptions {
  readonly maxReplansPerUnit?: number;
  readonly maxGlobalReplans?: number;
  readonly writer?: Writer;
}

export interface InstallRevisionOptions {
  readonly reason: string;
  readonly triggerUnit?: string;
  readonly validate: (candidate: Plan) => Plan;
}

export class PlanScheduler {
  private currentRevision = 1;
  private currentPlan: Plan;
  private readonly history = new Map<number, Plan>();
  private readonly units = new Map<string, UnitRuntimeRecord>();
  private globalReplans = 0;
  private readonly maxReplansPerUnit: number;
  private readonly maxGlobalReplans: number;
  private readonly writer?: Writer;

  constructor(initialPlan: Plan, options: SchedulerOptions = {}) {
    this.currentPlan = structuredClone(initialPlan);
    this.maxReplansPerUnit = options.maxReplansPerUnit ?? 2;
    this.maxGlobalReplans = options.maxGlobalReplans ?? 10;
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

  readyUnits(): Unit[] {
    const blockedRoots = this.currentPlan.units
      .filter(unit => {
        const state = this.units.get(unit.id)?.state;
        return state === 'running' || state === 'replanning';
      })
      .map(unit => unit.root);
    const ready: Unit[] = [];
    for (const unit of this.currentPlan.units) {
      const entry = this.units.get(unit.id);
      if (!entry || entry.state !== 'pending') continue;
      if (!unit.dependsOn.every(dep => this.units.get(dep)?.state === 'done')) continue;
      if (blockedRoots.some(root => overlap(root, unit.root))) continue;
      ready.push(unit);
    }
    return ready;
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
