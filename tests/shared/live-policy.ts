import { z } from 'zod';
import type { Spec } from '../../src/config.ts';
import type { AgentAssignment, AgentJob, Role } from '../../src/contracts.ts';

export type LiveRuntime = Exclude<Spec['agents']['runtime'], 'replay'>;

export const PRIMARY_LIVE_RUNTIME: LiveRuntime = 'antigravity';

export const liveRuntimeSchema = z.enum(['antigravity', 'copilot', 'claude-code', 'deepseek']);

export interface LiveSelector {
  readonly role?: Role;
  readonly job?: AgentJob;
  readonly unitId?: string;
  readonly scope?: string;
}

export interface LiveStats {
  routed: number;
  physicalCalls: number;
  inputTokens: number;
  outputTokens: number;
  cost: number;
}

export interface ResolvedLiveEnv {
  readonly blocked: boolean;
  readonly authorized: boolean;
  readonly runtime: LiveRuntime;
  readonly model?: string;
  readonly cliCommand?: string;
}

export class LiveBudgetExceededError extends Error {
  readonly maxCalls: number;

  constructor(maxCalls: number) {
    super(`Live agent call budget exhausted (maxCalls=${maxCalls})`);
    this.name = 'LiveBudgetExceededError';
    this.maxCalls = maxCalls;
  }
}

export function liveModeBlocked(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.CI);
}

export function resolveLiveRuntime(raw?: string): LiveRuntime {
  if (!raw?.trim()) return PRIMARY_LIVE_RUNTIME;
  return liveRuntimeSchema.parse(raw.trim());
}

export function resolveLiveEnv(env: NodeJS.ProcessEnv): ResolvedLiveEnv {
  const blocked = liveModeBlocked(env);
  const authorized = !blocked && (env.AAMF_LIVE_AUTHORIZE === '1' || env.AAMF_LIVE_AUTHORIZE === 'true');
  const runtime = resolveLiveRuntime(env.AAMF_LIVE_RUNTIME);
  const model = env.AAMF_LIVE_MODEL?.trim() || undefined;
  const cliCommand = env.AAMF_LIVE_CLI?.trim() || undefined;
  return { blocked, authorized, runtime, model, cliCommand };
}

export function liveMatches(
  selector: LiveSelector | undefined,
  assignment: Pick<AgentAssignment, 'role' | 'job' | 'unit' | 'scope'>,
): boolean {
  if (!selector) return true;
  if (selector.role !== undefined && selector.role !== assignment.role) return false;
  if (selector.job !== undefined && selector.job !== assignment.job) return false;
  if (selector.unitId !== undefined && selector.unitId !== assignment.unit?.id) return false;
  if (selector.scope !== undefined && !assignment.scope.some(item => item === selector.scope || item.startsWith(`${selector.scope}/`) || selector.scope!.startsWith(`${item}/`))) {
    return false;
  }
  return true;
}
