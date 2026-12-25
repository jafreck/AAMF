import { inScope, type AgentJobId, type Role } from '../../src/contracts.ts';
import type { Spec } from '../../src/configuration.ts';

export type LiveRuntime = Exclude<Spec['agents']['runtime'], 'replay'>;

export interface LiveSelector {
  readonly role?: Role;
  readonly job?: AgentJobId;
  readonly stage?: number;
  readonly scope?: string;
}

export function liveModeBlocked(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI);
}

function scopeMatches(root: string, selected: string): boolean {
  return inScope([root], selected) || inScope([selected], root);
}

export function liveMatches(selector: LiveSelector | undefined, work: {
  readonly role: Role;
  readonly job?: AgentJobId;
  readonly stage?: number;
  readonly scope: readonly string[];
}): boolean {
  if (!selector) return true;
  if (selector.role !== undefined && selector.role !== work.role) return false;
  if (selector.job !== undefined && selector.job !== work.job) return false;
  if (selector.stage !== undefined && selector.stage !== work.stage) return false;
  if (selector.scope !== undefined && !work.scope.some(root => scopeMatches(root, selector.scope!))) return false;
  return true;
}
