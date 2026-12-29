import type { Plan, RoleInputs } from '../contracts.ts';
import type { Spec } from '../configuration.ts';
import { dependencyGuidance } from './dependencies.ts';

function ffiGuidance(policy: Spec['policy']) {
  if (policy.ffi === 'forbid') {
    return 'FFI and unsafe native code are forbidden across all first-party modules and crates.';
  }
  if (policy.ffi === 'allow-internal') {
    return 'Internal FFI or unsafe code is permitted only when narrowly isolated inside dedicated internal platform or OS boundary modules behind safe APIs; keep core logic, parsers, codecs, and public interfaces strictly safe. Prohibited dependencies remain forbidden.';
  }
  return 'FFI and unsafe native code are permitted subject to prohibitedDependencies and project requirements.';
}

export function projectConstraints(spec: Spec, planning: boolean) {
  const { source, target, policy } = spec;
  return {
    project: spec.projectName,
    ...(planning ? { guidance: spec.guidance, maxApiEvolutionsPerUnit: spec.verification.maxApiEvolutionsPerUnit } : {}),
    requirements: spec.requirements, dependencyGuidance: dependencyGuidance(policy), ffiGuidance: ffiGuidance(policy),
    policy: { ...policy, allowedDependencies: policy.allowedDependencies.toSorted(), prohibitedDependencies: policy.prohibitedDependencies.toSorted() },
    source: {
      language: source.language, languages: source.languages.toSorted(),
      buildProfiles: source.buildProfiles.map(profile => ({ ...profile, defines: profile.defines.toSorted() })),
    },
    target: { language: target.language, commands: target.commands },
    maxLinesPerTask: spec.pipeline.maxLinesPerTask,
  };
}

export function frozenArchitecture(plan: Plan | undefined) {
  return plan?.architecture ?? '';
}

export interface TreeEvidence {
  readonly tree: string;
  readonly kind: NonNullable<RoleInputs['evidence']>;
  readonly content: string;
}

export function targetEvidence(kind: RoleInputs['evidence'], tree: string, evidence?: TreeEvidence) {
  if (!kind) return;
  if (evidence?.kind !== kind || !evidence.content) throw new Error(`Missing ${kind} evidence`);
  if (evidence.tree !== tree) throw new Error(`Stale ${kind} evidence for target tree ${tree}`);
  return evidence.content;
}
