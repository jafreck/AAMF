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
import type {
  EffortLevel,
  MigrationSpec,
  ModelProfile,
  RoleModelOverride,
} from '../spec/schema.js';
import { ROLE_REGISTRY } from './roles.js';
import { RESOLVER_PROFILES, type ResolverProfile } from './role-schemas.js';

export type RetryKind = 'localized-fix' | 'full';

export interface ResolveModelOptions {
  readonly resolverProfile?: ResolverProfile;
  readonly repairOutputOnly?: boolean;
  /** Task difficulty used to route `implementer` across `fast` / `balanced` / `frontier`. */
  readonly difficulty?: TaskDifficulty;
  /** Caller-owned 1-based semantic attempt number (never incremented by transport retries). */
  readonly attempt?: number;
  /**
   * Optional retry classification for `implementer` retries:
   * - `'localized-fix'`: allows attempt 2 of a frontier-difficulty task to use the
   *   faster `balanced` coding tier with escalated effort for localized build/test
   *   or 1–2 finding fixes before escalating back to `frontier` on attempt >= 3.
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
  const baseTier: ModelTier = opts.repairOutputOnly ? 'fast'
    : role === 'implementer' && opts.difficulty !== undefined ? DIFFICULTY_TO_TIER[opts.difficulty]
      : role === 'resolver' && opts.resolverProfile !== undefined ? RESOLVER_PROFILES[opts.resolverProfile].tier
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

  // Localized attempt-2 fix optimization for frontier-routed implementer tasks:
  // when attempt === 2, retryKind === 'localized-fix', base difficulty routed to
  // frontier, and byRole.implementer did not explicitly pin a model, route to the
  // faster `balanced` coding tier with escalated effort; attempt >= 3 escalates
  // monotonically back up to `frontier`.
  const escalation = spec.agents.retryEscalation;
  if (
    role === 'implementer'
    && attempt === 2
    && opts.retryKind === 'localized-fix'
    && baseTier === 'frontier'
    && resolved.tier === 'frontier'
    && roleOverride?.model === undefined
  ) {
    const balancedProfile = spec.agents.tiers.balanced;
    const escalatedEffort = maxEffort(
      balancedProfile.effort,
      escalation?.effort ?? 'xhigh',
    );
    return {
      tier: 'balanced',
      model: balancedProfile.model,
      ...(escalatedEffort !== undefined ? { effort: escalatedEffort } : {}),
      ...(balancedProfile.context !== undefined ? { context: balancedProfile.context } : {}),
    };
  }

  // Step 1 (highest priority): monotonic retry escalation when `attempt >= onAttempt`.
  // Exempt `auditor` from retryEscalation: bounded re-audits verify an already-frozen
  // queue F_0, and escalating auditor effort (e.g. high -> xhigh) makes re-audits
  // slower and more adversarial than Sweep 1, impeding convergence.
  if (!opts.repairOutputOnly && role !== 'auditor' && escalation !== undefined && attempt >= escalation.onAttempt) {
    resolved = applyMonotonicEscalation(spec, resolved, escalation);
  }

  return resolved;
}
