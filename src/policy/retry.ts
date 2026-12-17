import type { FrozenPlan, ObligationRecord, PromotionReceipt, SafePointRecord } from '../spec/contracts.js';
import type { TreeDiffEntry, TreeEntry } from '../workspace/git-repo.js';

export interface ActiveReceipt { readonly commitOid: string; readonly receipt: PromotionReceipt }

export interface RetryInvalidation {
  readonly tasks: Set<string>;
  readonly units: Set<string>;
  readonly paths: Set<string>;
  readonly firstBadIndex: number;
  readonly touches: (receipt: PromotionReceipt) => boolean;
}

export function retryInvalidation(plan: FrozenPlan, targetId: string, receipts: readonly ActiveReceipt[]): RetryInvalidation {
  const taskById = new Map(plan.tasks.map((task) => [task.id, task]));
  const unitById = new Map(plan.units.map((unit) => [unit.id, unit]));
  const tasks = new Set<string>();
  if (taskById.has(targetId)) tasks.add(targetId);
  else if (unitById.has(targetId)) {
    for (const task of plan.tasks) if (task.unitId === targetId) tasks.add(task.id);
  } else throw new Error(`Retry target "${targetId}" matches neither a task nor a unit in frozen plan`);
  const units = new Set<string>([...tasks].map((id) => taskById.get(id)?.unitId).filter((id): id is string => Boolean(id)));
  if (unitById.has(targetId)) units.add(targetId);
  const paths = new Set<string>();
  const touches = (receipt: PromotionReceipt): boolean => {
    if (!['task', 'repair', 'unit-publish', 'api-evolution'].includes(receipt.kind)) return false;
    if (receipt.taskId && tasks.has(receipt.taskId)) return true;
    if (receipt.unitId && units.has(receipt.unitId)) return true;
    const changed = [...receipt.authoredDelta.added, ...receipt.authoredDelta.modified, ...receipt.authoredDelta.deleted, ...receipt.wiringPaths];
    if (changed.some((path) => paths.has(path))) return true;
    for (const unitId of units) {
      const unit = unitById.get(unitId);
      if (unit && changed.some((path) => pathInsideUnit(path, unit.targetPath))) return true;
    }
    return false;
  };
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const task of plan.tasks) {
      if (tasks.has(task.id)) continue;
      if (task.dependsOn.some((dep) => tasks.has(dep)) || units.has(task.unitId)) {
        tasks.add(task.id); units.add(task.unitId); expanded = true;
      }
    }
    for (const unit of plan.units) {
      if (units.has(unit.id)) continue;
      if (unit.dependsOn.some((dep) => units.has(dep))) {
        units.add(unit.id);
        for (const task of plan.tasks) if (task.unitId === unit.id) tasks.add(task.id);
        expanded = true;
      }
    }
    for (const entry of receipts) {
      const receipt = entry.receipt;
      if (!((receipt.taskId && tasks.has(receipt.taskId)) || (receipt.unitId && units.has(receipt.unitId)))) continue;
      for (const path of [...receipt.authoredDelta.added, ...receipt.authoredDelta.modified, ...receipt.authoredDelta.deleted, ...receipt.wiringPaths]) {
        if (!paths.has(path)) { paths.add(path); expanded = true; }
      }
    }
    let sawInvalidated = false;
    for (const entry of receipts) {
      const receipt = entry.receipt;
      if (touches(receipt)) {
        sawInvalidated = true;
        if (receipt.taskId && taskById.has(receipt.taskId) && !tasks.has(receipt.taskId)) { tasks.add(receipt.taskId); expanded = true; }
        if (receipt.unitId && unitById.has(receipt.unitId) && !units.has(receipt.unitId)) { units.add(receipt.unitId); expanded = true; }
        continue;
      }
      if (!sawInvalidated) continue;
      const changed = [...receipt.authoredDelta.added, ...receipt.authoredDelta.modified, ...receipt.authoredDelta.deleted, ...receipt.wiringPaths];
      if (changed.some((path) => paths.has(path))) {
        if (receipt.taskId && taskById.has(receipt.taskId) && !tasks.has(receipt.taskId)) { tasks.add(receipt.taskId); expanded = true; }
        if (receipt.unitId && unitById.has(receipt.unitId) && !units.has(receipt.unitId)) { units.add(receipt.unitId); expanded = true; }
      }
    }
  }
  return { tasks, units, paths, firstBadIndex: receipts.findIndex((entry) => touches(entry.receipt)), touches };
}

export function normalizeRetryPath(path: string): string {
  return path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function pathInsideUnit(file: string, prefix: string): boolean {
  const normalized = normalizeRetryPath(file);
  const root = normalizeRetryPath(prefix);
  return !root || root === '.' || normalized === root || normalized.startsWith(`${root}/`);
}

export function preimageConflict(entries: ReadonlyMap<string, TreeEntry>, diffs: readonly TreeDiffEntry[]): { readonly path: string; readonly kind: 'conflict' | 'mismatch' } | undefined {
  for (const diff of diffs) {
    const current = entries.get(diff.path);
    if (diff.status === 'A' && current) return { path: diff.path, kind: 'conflict' };
    if ((diff.status === 'M' || diff.status === 'T' || diff.status === 'D') && (!current || current.oid !== diff.oldOid)) return { path: diff.path, kind: 'mismatch' };
  }
  return undefined;
}

export function applyRetryDiffs(entries: Map<string, TreeEntry>, diffs: readonly TreeDiffEntry[]): void {
  for (const diff of diffs) {
    if (diff.status === 'D') entries.delete(diff.path);
    else entries.set(diff.path, { mode: diff.newMode, oid: diff.newOid });
  }
}

export function retryObligationAction(obligation: ObligationRecord, units: ReadonlySet<string>, sourceFiles: ReadonlySet<string>): 'retire' | 'reopen' | 'none' {
  const belongs = (obligation.unitId !== undefined && units.has(obligation.unitId))
    || (obligation.kind === 'source-file' && sourceFiles.has(normalizeRetryPath(obligation.subject)));
  if (!belongs) return 'none';
  if (obligation.kind === 'audit-debt') return 'retire';
  if (obligation.kind === 'source-file' || obligation.kind === 'skeleton-placeholder') return 'reopen';
  return 'none';
}

export function preservedReceiptTasks(plan: FrozenPlan, receipt: PromotionReceipt): string[] {
  if (receipt.kind === 'task' && receipt.taskId) return [receipt.taskId];
  if (receipt.kind === 'unit-publish' && receipt.unitId) return plan.tasks.filter((task) => task.unitId === receipt.unitId).map((task) => task.id);
  return [];
}

export function replayableRetryReceipt(receipt: PromotionReceipt): boolean {
  return receipt.kind === 'task' || receipt.kind === 'repair' || receipt.kind === 'unit-publish' || receipt.kind === 'api-evolution';
}

export function nearestRetrySafePoint(safePoints: readonly SafePointRecord[]): string {
  return [...safePoints].reverse().find((point) => point.kind === 'cut' || point.name === 'skeleton' || point.name === 'init')?.name ?? 'skeleton';
}

export function retrySourceFiles(plan: FrozenPlan, units: ReadonlySet<string>): Set<string> {
  return new Set(plan.units.filter((unit) => units.has(unit.id)).flatMap((unit) => unit.sourceFiles.map(normalizeRetryPath)));
}

export const retryPolicy = { invalidation: retryInvalidation, preimageConflict, applyDiffs: applyRetryDiffs, obligationAction: retryObligationAction, preservedTasks: preservedReceiptTasks, normalizePath: normalizeRetryPath, replayableReceipt: replayableRetryReceipt, nearestSafePoint: nearestRetrySafePoint, sourceFiles: retrySourceFiles };
