import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { OwnershipBlocker } from '../../agents/scenarios/common.js';
import type { MigrationTask } from '../../agents/types.js';
import type { TreeEntry } from '../../core/target-change-set.js';
import { isProtectedManifestFilename } from '../../languages/metadata.js';
import { isPathInsideRoot } from '../../util/fs.js';
import type { MigrationFlowContext } from '../context.js';

/** Translate the verifier's private paths back to the planner's namespace before comparing grants. */
export function canonicalBlocker(blocker: OwnershipBlocker, root: string, privateRoot: string): OwnershipBlocker {
  const file = (path: string) => {
    const planned = isAbsolute(path) && isPathInsideRoot(privateRoot, path)
      ? resolve(root, relative(privateRoot, path)) : resolve(root, path);
    return isPathInsideRoot(root, planned) ? relative(root, planned).split(sep).join('/') : planned;
  };
  return { ...blocker, facadeFile: file(blocker.facadeFile), ...(blocker.relatedFiles && { relatedFiles: blocker.relatedFiles.map(file) }) };
}

/** Grant exact managed paths, never a directory or an agent-selected unit. */
export function ownershipRepairFiles(
  ctx: MigrationFlowContext,
  task: MigrationTask,
  blocker: OwnershipBlocker,
  before: ReadonlyMap<string, TreeEntry>,
): string[] {
  const graph = ctx.phase4TaskGraph;
  const unit = graph?.compilationUnits.find(u => u.id === task.compilationUnit);
  if (!graph || !unit) throw new Error(`No declared compilation unit for ownership repair of ${task.id}`);
  const root = resolve(ctx.config.target.outputPath);
  const abs = (file: string) => resolve(root, file);
  const unitRoot = abs(unit.targetPath);
  const facade = abs(blocker.facadeFile);
  if (!isPathInsideRoot(root, unitRoot) || !task.facadeFiles?.some(f => abs(f) === facade)) {
    throw new Error(`Undeclared repair facade for ${task.id}: ${blocker.facadeFile}`);
  }
  const state = ctx.checkpoint.getState();
  const prior = new Set([...state.completedTasks, ...(state.openEpochRecovery?.integratedTaskIds ?? [])]);
  // Legacy integrated resumes have no receipts. Require both the native
  // migration execution and its batch acceptance, not just a dependency edge.
  const snapshot = state.subflowCheckpoints?.['phase-4']?.snapshot;
  const epoch = state.frozenEpochPlan?.find(e => e.taskIds.includes(task.id));
  if (!state.openEpochRecovery && state.acceptedWorkingTreeOid && snapshot && epoch) {
    const ids = new Set(snapshot.completedExecutionIds);
    const prefix = `${snapshot.flowId}/epoch-${epoch.index}-tasks-batch-`;
    for (const id of ids) {
      if (!id.startsWith(prefix) || !/^\d+-accept$/.test(id.slice(prefix.length))) continue;
      const migrateId = `${id.slice(0, -'accept'.length)}migrate`;
      for (const dep of task.dependencies) {
        if (epoch.taskIds.includes(dep) && ids.has(`${migrateId}/${dep}/${dep}/migrate`) &&
            !ctx.checkpoint.isTaskQuarantined(dep)) prior.add(dep);
      }
    }
  }
  const siblings = new Set(graph.tasks.filter(t => t.compilationUnit === unit.id && prior.has(t.id) && !t.name.startsWith('[stubs]'))
    .flatMap(t => t.targetFiles.map(abs)));
  const targets = new Set(task.targetFiles.map(abs));
  for (const related of blocker.relatedFiles ?? []) {
    const file = abs(related);
    if (!siblings.has(file) && !targets.has(file)) throw new Error(`Undeclared same-unit repair dependency for ${task.id}: ${related}`);
    targets.add(file);
  }
  targets.add(facade);
  for (const file of targets) {
    const key = relative(root, file).split(sep).join('/');
    const entry = before.get(key);
    if (file === unitRoot || !isPathInsideRoot(unitRoot, file) || !entry || entry.mode === '120000' ||
        isProtectedManifestFilename(basename(file), ctx.config.languages)) {
      throw new Error(`Ownership repair requires an existing managed implementation file inside ${unit.id}: ${file}`);
    }
  }
  return [...targets];
}

export function checkOwnershipRepairDiff(
  root: string,
  allowed: readonly string[],
  before: ReadonlyMap<string, TreeEntry>,
  after: ReadonlyMap<string, TreeEntry>,
): string[] {
  const files = new Set(allowed.map(file => relative(root, file).split(sep).join('/')));
  const changed: string[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(path), current = after.get(path);
    if (old?.sha === current?.sha && old?.mode === current?.mode) continue;
    if (!files.has(path) || !old || !current || current.mode !== old.mode || current.mode === '120000') {
      throw new Error(`Ownership repair made an unauthorized target change: ${path}`);
    }
    changed.push(path);
  }
  return changed.sort();
}
