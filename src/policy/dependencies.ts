import type { Spec } from '../configuration.ts';

export function dependencyGuidance(policy: Spec['policy']) {
  const external = policy.allowExternalDependencies
    ? 'External dependencies are allowed; allowedDependencies is not a restriction.'
    : policy.allowedDependencies.length
      ? 'Only external dependencies named in allowedDependencies are permitted.'
      : 'No external dependencies are permitted.';
  return `${external} This applies to direct and resolved external dependencies, not workspace-local dependencies. ` +
    'prohibitedDependencies always takes precedence, including for local dependencies and aliases.';
}
