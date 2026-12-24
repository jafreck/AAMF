import type { Spec } from '../configuration.ts';
import type { Plan, RoleInputs, Task } from '../contracts.ts';
import { isTestPath, language } from '../languages/index.ts';

export interface FinalizationEvidence {
  files: ReadonlyMap<string, unknown>;
  scenarios?: readonly string[];
  checks?: readonly { name: string; waiver: string | null }[];
}

function workspaceCommands(spec: Spec, files: FinalizationEvidence['files'] | undefined) {
  const pack = language(spec, spec.target.language);
  const { build, test, testRunner } = { ...pack.commands, ...spec.target.commands };
  const paths = pack.environment.lockCommand && files ? [...files.keys()] : [];
  const resolve = (command?: string) => command ? pack.environment.lockCommand?.(command, paths) ?? command : null;
  return { build: resolve(build), test: resolve(test), testRunner: testRunner ?? null };
}

export function finalizationFacts(source: Extract<RoleInputs['source'], 'test-owners' | 'verified-examples'>,
  spec: Spec, plan: Plan, tasks: readonly Task[], evidence?: FinalizationEvidence) {
  const { entryPoints, assets } = spec.source;
  const workspace = workspaceCommands(spec, evidence?.files);
  if (source === 'test-owners') {
    const owners = tasks.filter(task => task.obligations.length).map(({ obligations, paths }) =>
      ({ obligations, paths: paths.filter(path => !isTestPath(spec, path)) })).filter(owner => owner.paths.length);
    return {
      entryPoints, workspace, owners,
      assets: assets.map(({ role, kind, notes, path, targetPath }) => ({
        role, kind, notes, path, targetPath: role === 'deliverable' ? targetPath : undefined,
      })),
      oracle: spec.oracle ? {
        scenarios: evidence?.scenarios ?? [], verify: spec.oracle.verifyCommand,
        differential: spec.oracle.differentialCommand ?? null,
      } : null,
    };
  }
  return {
    entryPoints, workspace,
    deliverables: assets.filter(asset => asset.role === 'deliverable' && asset.targetPath && evidence?.files.has(asset.targetPath)),
    tests: plan.finalization.tests.filter(path => evidence?.files.has(path)),
    workspaceChecks: evidence?.checks ?? [],
  };
}
