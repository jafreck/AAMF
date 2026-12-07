import { basename, relative, resolve } from 'node:path';
import type { CompilationUnit, MigrationTask } from '../agents/types.js';
import { isProtectedManifestFilename } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import { computeEpochPlanFingerprint, type CheckpointState, type VerifiedEpochAnchor } from './checkpoint.js';
import { RecoveryAnchorIntegrityError, type TargetChangeSetManager } from './target-change-set.js';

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

/** Ownership and DAG edges are positive impact signals, never a claim that verifier reads were bounded. */
export class EpochContractScope {
  private readonly paths = new Map<string, Set<string>>();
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
    for (const [unit, parents] of upstream) for (const parent of parents) edge(gates.get(unit)!, parent);
    for (const task of tasks) {
      if (task.name.startsWith('[stubs]')) this.stubs.add(task.id);
      for (const id of task.dependencies) edge(task.id, id);
      const gate = task.compilationUnit && gates.get(task.compilationUnit);
      if (gate && task.compilationUnit) {
        edge(gate, task.id);
        for (const parent of upstream.get(task.compilationUnit) ?? []) edge(task.id, parent);
      }
      for (const path of [...task.targetFiles, ...(task.facadeFiles ?? [])]) {
        this.add(this.paths, relative(targetRoot, resolve(targetRoot, path.replaceAll('\\', '/'))).replaceAll('\\', '/'), task.id);
      }
    }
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
