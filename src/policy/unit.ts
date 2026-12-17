import type { CompilationUnitSpec, TaskSpec } from '../spec/contracts.js';
import { isPathInsidePrefix, normalizeRepoRelativePath, normalizeUnitTargetPath } from '../workspace/paths.js';

export type UnitMode = 'stateful-unit-branch' | 'wide-unit';
export type UnitTransition = 'spine' | 'leaves' | 'integrate' | 'certify';
export type UnitResumeAction = 'rebase-and-health' | 'health' | 'skip';

export function resolveUnitMode(scheduled: UnitMode, loaded?: UnitMode): UnitMode {
  return loaded ?? scheduled;
}

export function unitResumeAction(input: {
  readonly liveTip: string;
  readonly forkCommit: string;
  readonly completedTaskCount: number;
  readonly spineDone: boolean;
  readonly integrateDone: boolean;
}): UnitResumeAction {
  if (input.liveTip !== input.forkCommit) return 'rebase-and-health';
  if ((input.completedTaskCount > 0 || input.spineDone) && !input.integrateDone) return 'health';
  return 'skip';
}

export function unitTransitions(input: {
  readonly mode: UnitMode;
  readonly tasks: readonly TaskSpec[];
  readonly completedTasks: ReadonlySet<string>;
  readonly spineDone: boolean;
  readonly integrateDone: boolean;
}): readonly UnitTransition[] {
  if (input.mode === 'stateful-unit-branch') return input.tasks.some((task) => !input.completedTasks.has(task.id))
    ? ['leaves', 'certify'] : ['certify'];
  const transitions: UnitTransition[] = [];
  if (!input.spineDone) transitions.push('spine');
  if (input.tasks.some((task) => !input.completedTasks.has(task.id))) transitions.push('leaves');
  if (!input.integrateDone) transitions.push('integrate');
  transitions.push('certify');
  return transitions;
}

export function canSkipWideIntegration(input: {
  readonly zeroSpine: boolean;
  readonly raceNotes: readonly string[];
  readonly hasModuleSync: boolean;
  readonly languageId: string;
}): boolean {
  return input.zeroSpine && input.raceNotes.length === 0 && input.hasModuleSync
    && input.languageId !== 'typescript' && input.languageId !== 'javascript';
}

export function unitRepairPaths(unit: Pick<CompilationUnitSpec, 'targetPath'>, paths: readonly string[]): readonly string[] {
  const prefix = normalizeUnitTargetPath(unit.targetPath);
  const scoped = paths.map(normalizeRepoRelativePath);
  if (prefix && scoped.length > 0 && scoped.every((path): path is string => path !== undefined && isPathInsidePrefix(path, prefix))) {
    return [...new Set(scoped)];
  }
  return [unit.targetPath];
}

export const unitPolicy = { resolveMode: resolveUnitMode, resume: unitResumeAction, transitions: unitTransitions, skipWideIntegration: canSkipWideIntegration, repairPaths: unitRepairPaths };
