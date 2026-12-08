import { basename, relative, resolve } from 'node:path';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';
import { isProtectedManifestFilename } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import {
  computeEpochPlanFingerprint,
  type CheckpointState,
  type IntegratedReceipt,
  type OpenEpochRecoveryState,
  type VerifiedEpochAnchor,
} from './checkpoint.js';
import { RecoveryAnchorIntegrityError, type TargetChangeSetManager } from './target-change-set.js';
import { isDedicatedTestPath } from './production-diff.js';

export function historicalTaskIds(state: CheckpointState, epochIndex: number): string[] {
  if (!state.completedTasks.length) return [];
  const anchor = state.verifiedEpochAnchor, plan = state.frozenEpochPlan;
  const current = new Set(plan?.find(e => e.index === epochIndex)?.taskIds);
  const ids = state.completedTasks.filter(id => !current.has(id));
  if (!ids.length) return [];
  const prior = new Set(plan?.filter(ep => ep.index < epochIndex && ep.index <= (anchor?.epochIndex ?? -1)).flatMap(ep => ep.taskIds));
  if (!anchor || !plan || anchor.planFingerprint !== computeEpochPlanFingerprint(plan) || ids.some(id => !prior.has(id))) {
    throw new RecoveryAnchorIntegrityError('Missing verified history for previously completed tasks. Restore a matching frozen plan and boundary before dispatch.');
  }
  return [...new Set(ids)].sort();
}

/** Older WALs promised exhaustive parity; a new WAL must explicitly account for every deferred proof. */
export function assertHistoricalPartition(ids: readonly string[], proven: readonly string[], deferred: readonly string[]): void {
  const all = [...proven, ...deferred];
  const seen = new Set(all);
  if (all.length !== ids.length || seen.size !== ids.length || ids.some(id => !seen.has(id))) {
    throw new RecoveryAnchorIntegrityError('Incomplete historical task validation; restore a matching checkpoint or rewind the open epoch.');
  }
}

export function historicalProof(state: CheckpointState, epochIndex: number, releasedTree?: string) {
  const ids = historicalTaskIds(state, epochIndex);
  const open = state.openEpochRecovery;
  if (!ids.length || (!open && releasedTree && releasedTree === state.verifiedEpochAnchor?.treeOid)) return { ids, proven: ids, deferred: [] };
  if (open?.epochIndex === epochIndex && open.epochBaselineTreeOid === state.verifiedEpochAnchor?.treeOid) {
    if (open.integratedTreeOid === open.epochBaselineTreeOid) return { ids, proven: ids, deferred: [] };
    const evidence = open.historicalValidation;
    if (evidence?.treeOid === open.integratedTreeOid) {
      const deferred = evidence.deferredTaskIds ?? [];
      assertHistoricalPartition(ids, evidence.taskIds, deferred);
      return { ids, proven: [...evidence.taskIds], deferred: [...deferred] };
    }
  }
  throw new RecoveryAnchorIntegrityError('Historical task parity is not proven on this integrated tree; use --resume=epoch to rewind and revalidate before releasing dependents.');
}

export function touchesValidationInput(inputs: readonly string[], delta: readonly string[]): boolean {
  return inputs.some(p => delta.some(d => d === p || d.startsWith(`${p}/`) || p.startsWith(`${d}/`)));
}

/** Compare to the original proof image, not just the previous promotion (a selector may have changed what was read). */
export async function reusableHistoricalInputs(
  inputs: VerifiedEpochAnchor['validationInputs'], tree: string, manager: TargetChangeSetManager,
): Promise<Set<string>> {
  const reusable = new Set<string>();
  const deltas = new Map<string, string[]>();
  for (const [id, proof] of Object.entries(inputs ?? {})) {
    let delta = deltas.get(proof.treeOid);
    if (!delta) {
      delta = (await manager.diffTrees(proof.treeOid, tree)).allChanged;
      deltas.set(proof.treeOid, delta);
    }
    if (!touchesValidationInput(proof.paths, delta)) reusable.add(id);
  }
  return reusable;
}

/** Paths in a receipt modified by worker/repair code rather than solely by deterministic runtime module wiring. */
export function authoredChangedPaths(receipt: Pick<IntegratedReceipt, 'changedPaths' | 'wiringPaths'>): string[] {
  if (!receipt.wiringPaths?.length) return receipt.changedPaths;
  const wiring = new Set(receipt.wiringPaths);
  return receipt.changedPaths.filter(p => !wiring.has(p));
}

/**
 * Positive impact inputs for `EpochContractScope.affected` / `promotionChecks`
 * merging historical anchor inputs with active open-epoch receipts' authored
 * paths and validation paths. Never pass to `reusableHistoricalInputs`.
 */
export function openEpochScopedInputs(
  open: OpenEpochRecoveryState | undefined,
  anchor?: VerifiedEpochAnchor,
): NonNullable<VerifiedEpochAnchor['validationInputs']> {
  const scopedInputs: NonNullable<VerifiedEpochAnchor['validationInputs']> = {
    ...(anchor?.validationInputs ?? {}),
  };
  for (const r of open?.receipts ?? []) {
    if (r.kind !== 'task' || r.stale) continue;
    const paths = [...new Set([...authoredChangedPaths(r), ...(r.validationPaths ?? [])])];
    if (!paths.length) continue;
    const treeOid = r.validatedTreeOid ?? r.integratedTreeOid;
    for (const id of r.taskIds) {
      const existing = scopedInputs[id];
      scopedInputs[id] = existing
        ? { treeOid, paths: [...new Set([...existing.paths, ...paths])] }
        : { treeOid, paths };
    }
  }
  return scopedInputs;
}

/** Return the contiguous open-epoch receipts transitioning `fromTreeOid -> toTreeOid`, or undefined if unproven. */
export function receiptsBetweenTrees(
  open: OpenEpochRecoveryState | undefined,
  fromTreeOid: string,
  toTreeOid: string,
): IntegratedReceipt[] | undefined {
  if (fromTreeOid === toTreeOid) return [];
  if (!open || open.integratedTreeOid !== toTreeOid) return undefined;
  let startIdx = fromTreeOid === open.epochBaselineTreeOid ? 0 : -1;
  if (startIdx < 0) {
    for (let i = 0; i < open.receipts.length; i++) {
      if (open.receipts[i]!.integratedTreeOid === fromTreeOid) startIdx = i + 1;
    }
  }
  if (startIdx < 0) return undefined;
  const slice = open.receipts.slice(startIdx);
  let cursor = fromTreeOid;
  for (const r of slice) {
    if (r.baseTreeOid !== cursor) return undefined;
    cursor = r.integratedTreeOid;
  }
  return cursor === toTreeOid ? slice : undefined;
}

/**
 * Separate deterministic runtime-wired barrel edits from worker/repair-authored changes across a receipt range,
 * and flag unsafe concurrent drift (repairs, unknown-ownership tasks, or unproven lineage).
 */
export function analyzeReceiptDrift(
  open: OpenEpochRecoveryState | undefined,
  fromTreeOid: string,
  toTreeOid: string,
  delta: readonly string[],
  contractScope?: EpochContractScope,
  candidateWiringPaths: readonly string[] = [],
  candidateAuthoredPaths: readonly string[] = [],
): { authoredPaths: string[]; wiringOnlyPaths: string[]; hasUnsafeDrift: boolean } {
  const slice = receiptsBetweenTrees(open, fromTreeOid, toTreeOid);
  if (slice === undefined) {
    return { authoredPaths: [...delta], wiringOnlyPaths: [], hasUnsafeDrift: true };
  }
  const hasUnsafeDrift = slice.some(
    r => r.kind !== 'task' || !contractScope || r.taskIds.length === 0 ||
      r.taskIds.some(id => contractScope.hasUnknownOwnership(id)),
  );
  const authoredSet = new Set<string>(candidateAuthoredPaths);
  const wiredSet = new Set<string>(candidateWiringPaths);
  for (const r of slice) {
    if (r.kind === 'task') {
      for (const p of authoredChangedPaths(r)) authoredSet.add(p);
      for (const p of r.wiringPaths ?? []) wiredSet.add(p);
    } else {
      for (const p of r.changedPaths) authoredSet.add(p);
    }
  }
  const wiringOnlySet = new Set<string>();
  for (const p of wiredSet) {
    if (!authoredSet.has(p)) wiringOnlySet.add(p);
  }
  const wiringOnlyPaths = [...wiringOnlySet].sort();
  const authoredPaths = wiringOnlySet.size ? delta.filter(p => !wiringOnlySet.has(p)) : [...delta];
  return { authoredPaths, wiringOnlyPaths, hasUnsafeDrift };
}

/** Ownership and DAG edges are positive impact signals, never a claim that verifier reads were bounded. */
export class EpochContractScope {
  private readonly paths = new Map<string, Set<string>>();
  private readonly ownedPaths = new Set<string>();
  private readonly unknownOwnership = new Set<string>();
  private readonly dependencies = new Map<string | symbol, Set<string | symbol>>();
  private readonly dependents = new Map<string | symbol, Set<string | symbol>>();
  private readonly ids: Set<string>;
  private readonly stubs = new Set<string>();

  constructor(
    tasks: readonly Pick<MigrationTask, 'id' | 'name' | 'dependencies' | 'targetFiles' | 'facadeFiles' | 'compilationUnit'>[],
    targetRoot: string, private readonly customPacks?: LanguagePackOverrides,
    units: readonly CompilationUnit[] = [],
  ) {
    this.ids = new Set(tasks.map(t => t.id));
    // Virtual unit nodes preserve unit dependencies without a quadratic expansion into task pairs.
    const gates = new Map(units.map(u => [u.id, Symbol(u.id)]));
    const upstream = new Map(units.map(u => [u.id, u.dependsOn.flatMap(dep => gates.has(dep) ? [gates.get(dep)!] : [])]));
    const edge = (from: string | symbol, to: string | symbol) => {
      this.add(this.dependencies, from, to);
      this.add(this.dependents, to, from);
    };
    const normalize = (raw: string): string | undefined => {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.includes('\0')) return undefined;
      const rel = relative(targetRoot, resolve(targetRoot, trimmed.replaceAll('\\', '/'))).replaceAll('\\', '/').replace(/^\.\//, '');
      if (!rel || rel === '.' || rel === '..' || rel.startsWith('../') || rel === '.git' || rel.startsWith('.git/')) return undefined;
      return rel;
    };
    for (const [unit, parents] of upstream) for (const parent of parents) edge(gates.get(unit)!, parent);
    for (const task of tasks) {
      if (task.name.startsWith('[stubs]')) this.stubs.add(task.id);
      for (const id of task.dependencies) edge(task.id, id);
      const gate = task.compilationUnit && gates.get(task.compilationUnit);
      if (gate && task.compilationUnit) {
        edge(gate, task.id);
        for (const parent of upstream.get(task.compilationUnit) ?? []) edge(task.id, parent);
      }
      let ownedCount = 0;
      for (const path of task.targetFiles) {
        const rel = normalize(path);
        if (!rel) continue;
        ownedCount++;
        this.ownedPaths.add(rel);
        this.add(this.paths, rel, task.id);
      }
      if (ownedCount === 0) this.unknownOwnership.add(task.id);
      for (const path of task.facadeFiles ?? []) {
        const rel = normalize(path);
        if (rel) this.add(this.paths, rel, task.id);
      }
    }
  }

  hasUnknownOwnership(id: string): boolean {
    return !this.ids.has(id) || this.unknownOwnership.has(id);
  }

  hasUnownedPath(changed: readonly string[]): boolean {
    return changed.some(path => !this.ownedPaths.has(path.replaceAll('\\', '/').replace(/^\.\//, '')));
  }

  /** True when `rawPath` is declared in any task's `targetFiles` or `facadeFiles`, or is a protected manifest. */
  isTrackedPath(rawPath: string): boolean {
    const norm = rawPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (isProtectedManifestFilename(basename(norm), this.customPacks)) return true;
    if (this.paths.has(norm)) return true;
    for (const tracked of this.paths.keys()) {
      if (norm.startsWith(`${tracked}/`) || tracked.startsWith(`${norm}/`)) return true;
    }
    return false;
  }

  /** True when `changed` directly touches a declared targetFile or facadeFile of `taskId`, or a protected manifest. */
  ownsOrUsesFacade(taskId: string, changed: readonly string[]): boolean {
    if (changed.some(path => isProtectedManifestFilename(basename(path), this.customPacks))) return true;
    for (const raw of changed) {
      const norm = raw.replaceAll('\\', '/').replace(/^\.\//, '');
      const owners = this.paths.get(norm);
      if (owners?.has(taskId)) return true;
      for (const [trackedPath, trackedOwners] of this.paths) {
        if (!trackedOwners.has(taskId)) continue;
        if (norm.startsWith(`${trackedPath}/`) || trackedPath.startsWith(`${norm}/`)) return true;
      }
    }
    return false;
  }

  prerequisites(id: string): Set<string> {
    const result = this.closure(this.dependencies, this.dependencies.get(id) ?? []);
    result.delete(id);
    return result;
  }

  affected(changed: readonly string[], inputs?: VerifiedEpochAnchor['validationInputs']): Set<string> {
    if (changed.some(path => isProtectedManifestFilename(basename(path), this.customPacks))) return new Set(this.ids);
    const seeds = new Set<string>();
    for (const [id, proof] of Object.entries(inputs ?? {})) if (touchesValidationInput(proof.paths, changed)) seeds.add(id);
    for (const path of changed) for (const owner of this.paths.get(path) ?? []) seeds.add(owner);
    return this.closure(this.dependents, seeds);
  }

  promotionChecks(taskId: string, changed: readonly string[], inputs?: VerifiedEpochAnchor['validationInputs']): Set<string> {
    const affected = this.affected(changed, inputs);
    for (const id of this.prerequisites(taskId)) if (this.stubs.has(id)) affected.add(id);
    return affected;
  }

  async affectedSince(anchor: VerifiedEpochAnchor, tree: string, manager: TargetChangeSetManager): Promise<Set<string>> {
    return this.affected((await manager.diffTrees(anchor.treeOid, tree)).allChanged, anchor.validationInputs);
  }

  private closure(edges: Map<string | symbol, Set<string | symbol>>, initial: Iterable<string | symbol>): Set<string> {
    const seen = new Set(initial);
    for (const id of seen) for (const next of edges.get(id) ?? []) seen.add(next);
    return new Set([...seen].filter((id): id is string => typeof id === 'string'));
  }

  private add<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
    const values = map.get(key) ?? new Set<V>();
    values.add(value);
    map.set(key, values);
  }
}

/**
 * Returns `true` ONLY when `relPath` is a dedicated test path outside production
 * source AND is not tracked in any task's `targetFiles`/`facadeFiles`, any
 * active open-epoch receipt's authored or validation paths, or any historical
 * `anchor.validationInputs`.
 */
export function isExcludableUnownedTestPath(
  relPath: string,
  scope: EpochContractScope,
  open: OpenEpochRecoveryState | undefined,
  anchor: VerifiedEpochAnchor | undefined,
): boolean {
  if (!isDedicatedTestPath(relPath)) return false;
  if (!scope.hasUnownedPath([relPath]) || scope.isTrackedPath(relPath)) return false;
  for (const proof of Object.values(anchor?.validationInputs ?? {})) {
    if (touchesValidationInput(proof.paths, [relPath])) return false;
  }
  for (const receipt of open?.receipts ?? []) {
    if (receipt.stale || receipt.kind !== 'task') continue;
    if (touchesValidationInput(authoredChangedPaths(receipt), [relPath])) return false;
    if (receipt.validationPaths && touchesValidationInput(receipt.validationPaths, [relPath])) return false;
  }
  return true;
}
