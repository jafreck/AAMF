/**
 * Single-pass model tier and profile router for AAMF.
 *
 * Resolution priority (highest to lowest):
 * 1. `spec.agents.retryEscalation` when `attempt >= onAttempt`
 * 2. `spec.agents.byRole[role]`
 * 3. Difficulty-routed tier for `implementer` (`low` → `fast`, `medium` → `balanced`,
 *    `high` → `frontier`) or the role's `defaultTier` in `ROLE_REGISTRY`, resolved
 *    against `spec.agents.tiers[tier]`.
 *
 * @module agents/model-router
 */

import type { AgentRole, ModelTier, TaskDifficulty } from '../spec/contracts.js';
import {
  mapClaudeEffort,
  type EffortLevel,
  type MigrationSpec,
  type ModelProfile,
  type RoleModelOverride,
} from '../spec/schema.js';
import { ROLE_REGISTRY } from './roles.js';

export type RetryKind = 'localized-fix' | 'full';

export interface ResolveModelOptions {
  /** Task difficulty used to route `implementer` across `fast` / `balanced` / `frontier`. */
  readonly difficulty?: TaskDifficulty;
  /** Caller-owned 1-based semantic attempt number (never incremented by transport retries). */
  readonly attempt?: number;
  /**
   * Optional retry classification for `implementer` retries:
   * - `'localized-fix'`: allows attempt 2 of a frontier-difficulty task to use the
   *   faster `balanced` coding tier when no configured escalation is active.
   * - `'full'` (or omitted): keeps standard strictly monotonic retry escalation.
   */
  readonly retryKind?: RetryKind;
}

export interface ResolvedModel {
  readonly model: string;
  readonly effort?: EffortLevel;
  readonly context?: string | null;
  readonly tier: ModelTier;
}

const DIFFICULTY_TO_TIER: Readonly<Record<TaskDifficulty, ModelTier>> = Object.freeze({
  low: 'fast',
  medium: 'balanced',
  high: 'frontier',
});

const TIER_RANK: Readonly<Record<ModelTier, number>> = Object.freeze({
  fast: 0,
  balanced: 1,
  frontier: 2,
});

const EFFORT_RANK: Readonly<Record<EffortLevel, number>> = Object.freeze({
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
});

function maxEffort(
  a: EffortLevel | undefined,
  b: EffortLevel | undefined,
): EffortLevel | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return EFFORT_RANK[b] > EFFORT_RANK[a] ? b : a;
}

function normalizeRuntimeEffort(spec: MigrationSpec, resolved: ResolvedModel): ResolvedModel {
  return spec.agents.runtime === 'claude-code' && resolved.effort !== undefined
    ? { ...resolved, effort: mapClaudeEffort(resolved.effort) }
    : resolved;
}

function applyOverride(
  spec: MigrationSpec,
  base: ResolvedModel,
  override: RoleModelOverride,
): ResolvedModel {
  const tier: ModelTier = override.tier ?? base.tier;
  const tierProfile: ModelProfile = spec.agents.tiers[tier];
  const fallback: ResolvedModel = override.tier !== undefined
    ? {
        tier,
        model: tierProfile.model,
        ...(tierProfile.effort !== undefined ? { effort: tierProfile.effort } : {}),
        ...(tierProfile.context !== undefined ? { context: tierProfile.context } : {}),
      }
    : base;

  const model = override.model ?? fallback.model;
  const effort = override.effort ?? fallback.effort;
  const context = override.context !== undefined ? override.context : fallback.context;

  return {
    tier,
    model,
    ...(effort !== undefined ? { effort } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

function applyMonotonicEscalation(
  spec: MigrationSpec,
  current: ResolvedModel,
  escalation: RoleModelOverride,
): ResolvedModel {
  const escalateTier =
    escalation.tier !== undefined && TIER_RANK[escalation.tier] > TIER_RANK[current.tier];
  const nextTier: ModelTier = escalateTier ? escalation.tier! : current.tier;
  const tierProfile: ModelProfile = spec.agents.tiers[nextTier];

  const canOverrideModel =
    escalation.model !== undefined
    && (
      escalateTier
      || (current.tier !== 'frontier' && (escalation.tier === undefined || TIER_RANK[escalation.tier] >= TIER_RANK[current.tier]))
      || (current.tier === 'frontier' && escalation.tier === 'frontier')
    );

  const model = canOverrideModel
    ? escalation.model!
    : escalateTier
      ? tierProfile.model
      : current.model;

  const tierEffort = escalateTier ? maxEffort(current.effort, tierProfile.effort) : current.effort;
  const effort = maxEffort(tierEffort, escalation.effort);

  const context = escalation.context !== undefined
    ? escalation.context
    : escalateTier && tierProfile.context !== undefined
      ? tierProfile.context
      : current.context;

  return {
    tier: nextTier,
    model,
    ...(effort !== undefined ? { effort } : {}),
    ...(context !== undefined ? { context } : {}),
  };
}

/**
 * Resolve the effective `{ model, effort?, context?, tier }` for an agent role
 * invocation in a single deterministic pass.
 */
export function resolveAgentModel(
  spec: MigrationSpec,
  role: AgentRole,
  opts: ResolveModelOptions = {},
): ResolvedModel {
  const attempt = opts.attempt ?? 1;

  // Step 3 (baseline): difficulty-routed tier for implementer, else role defaultTier
  const baseTier: ModelTier = role === 'implementer' && opts.difficulty !== undefined
    ? DIFFICULTY_TO_TIER[opts.difficulty]
    : ROLE_REGISTRY[role].defaultTier;
  const baseProfile = spec.agents.tiers[baseTier];

  let resolved: ResolvedModel = {
    tier: baseTier,
    model: baseProfile.model,
    ...(baseProfile.effort !== undefined ? { effort: baseProfile.effort } : {}),
    ...(baseProfile.context !== undefined ? { context: baseProfile.context } : {}),
  };

  // Step 2: per-role override (`spec.agents.byRole[role]`)
  const roleOverride = spec.agents.byRole?.[role];
  if (roleOverride !== undefined) {
    resolved = applyOverride(spec, resolved, roleOverride);
  }

  const escalation = spec.agents.retryEscalation;
  const escalationActive = role !== 'auditor' && escalation !== undefined && attempt >= escalation.onAttempt;

  // Configured escalation is authoritative; the localized optimization is only
  // a fallback for an attempt with no active configuration.
  if (escalationActive) {
    resolved = applyMonotonicEscalation(spec, resolved, escalation);
    return normalizeRuntimeEffort(spec, resolved);
  }

  if (
    role === 'implementer'
    && attempt === 2
    && opts.retryKind === 'localized-fix'
    && baseTier === 'frontier'
    && resolved.tier === 'frontier'
    && roleOverride?.model === undefined
  ) {
    const balancedProfile = spec.agents.tiers.balanced;
    const escalatedEffort = maxEffort(balancedProfile.effort, 'xhigh');
    return normalizeRuntimeEffort(spec, {
      tier: 'balanced',
      model: balancedProfile.model,
      ...(escalatedEffort !== undefined ? { effort: escalatedEffort } : {}),
      ...(balancedProfile.context !== undefined ? { context: balancedProfile.context } : {}),
    });
  }

  return normalizeRuntimeEffort(spec, resolved);
}
