import type { Plan, RoleInputs } from '../contracts.ts';
import type { Spec } from '../configuration.ts';
import { dependencyGuidance } from './dependencies.ts';

export function projectConstraints(spec: Spec, hints: readonly string[]) {
  const { source, target, policy } = spec;
  return {
    project: spec.projectName, guidance: spec.guidance, hints, dependencyGuidance: dependencyGuidance(policy),
    policy: { ...policy, allowedDependencies: policy.allowedDependencies.toSorted(), prohibitedDependencies: policy.prohibitedDependencies.toSorted() },
    source: {
      language: source.language, languages: source.languages.toSorted(),
      buildProfiles: source.buildProfiles.map(profile => ({ ...profile, defines: profile.defines.toSorted() })),
    },
    target: { language: target.language, framework: target.framework, commands: target.commands },
    maxLinesPerTask: spec.pipeline.maxLinesPerTask,
  };
}

export function frozenArchitecture(plan: Plan | undefined, charter?: string) {
  if (!plan) return '';
  return [...new Set([plan.architecture, plan.charter])].filter(text => text && text !== charter).join('\n');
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
