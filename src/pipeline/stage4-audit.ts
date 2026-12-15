/**
 * Stage 4 Sharded Seam Cross-Unit Audit + Per-Shard Staged Causal Freeze.
 *
 * Deterministically partitions multi-unit workspaces into seam shards
 * (`public-boundary`, `integrator-seam`, `workspace-seam`), runs only
 * unresolved or watched-path-invalidated shards in parallel, and applies a
 * staged per-shard causal freeze (`discovery` -> `relaxed-causal` -> `strict-frozen`).
 *
 * @module pipeline/stage4-audit
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { AuditorOutput } from '../agents/index.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  GateFinding,
  GateResult,
  ObligationRecord,
  Stage4AuditShardSnapshot,
  Stage4FindingRecord,
} from '../spec/contracts.js';
import { resolveSourceAssetRole, type MigrationSpec } from '../spec/schema.js';
import {
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  auditFindingToWaiverTarget,
  computeFindingId,
  enforcePositiveEvidence,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  findMatchingObligationWaiver,
  hasStrictDiffHunkProof,
  normalizeDiagnosticMessage,
  type ChangedDiffInfo,
} from '../verification/index.js';
import {
  auditorOutputToGateResult,
  buildStage4WorkspaceUnitPrefix,
  isPathInsidePrefix,
  runWithSpan,
  type PipelineContext,
} from './types.js';

const MAX_SHARD_RETRIES = 1;
const MAX_SHARD_OBLIGATIONS_IN_PROMPT = 60;
const LARGE_WORKSPACE_UNIT_THRESHOLD = 10;
export const MIN_STRICT_FROZEN_REGRESSIONS_PER_SHARD = 4;
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_STRING_MAP: ReadonlyMap<string, string> = new Map();
const LEAF_EXCLUSION_RULE =
  '- Do NOT re-litigate internal algorithms of already-certified leaf units unless a public boundary export, ABI contract, interface implementation, or cross-unit seam is broken.';
const RETRYABLE_ERROR_KINDS = new Set([
  'schema',
  'semantic',
  'timeout',
  'transport',
  'cli',
  'safety-refusal',
]);
const SEVERITY_RANK: Readonly<Record<GateFinding['severity'], number>> = {
  critical: 3,
  major: 2,
  minor: 1,
};

export type Stage4AuditShardKind = 'workspace' | 'public-boundary' | 'integrator-seam' | 'workspace-seam';
export type Stage4CausalPhase = 'discovery' | 'relaxed-causal' | 'strict-frozen';

export interface Stage4CrossUnitAuditShard {
  readonly id: string;
  readonly kind: Stage4AuditShardKind;
  readonly label: string;
  readonly unitId?: string;
  readonly targetPath?: string;
  /** Normalized workspace-relative path prefixes whose edits invalidate a clean shard (`'*'` watches all paths). */
  readonly watchedPaths: readonly string[];
  /** When true, changes to files outside all unit `targetPath`s invalidate this shard. */
  readonly watchWorkspaceRoot: boolean;
  readonly scopeInstructions: string;
  readonly routedObligations: readonly ObligationRecord[];
}

export interface Stage4AuditShardState {
  sweepsRun: number;
  lastAuditedTree?: string;
  /** Immutable original `F_0` findings from discovery/relaxed sweeps (frozen once in `strict-frozen`). */
  readonly frozenQueue: Map<string, GateFinding>;
  /** Diff-proven regressions admitted during `strict-frozen`, kept active until verified resolved. */
  readonly activeRegressions: Map<string, GateFinding>;
  /** Total new regressions admitted during `strict-frozen` across this shard's lifetime. */
  strictFrozenRegressionsAdded: number;
  /** Snapshot of `frozenQueue.size` when this shard first entered `strict-frozen`. */
  strictFrozenBaselineSize?: number;
  lastPassed: boolean;
  lastCheckedFiles: readonly string[];
  lastCheckedSymbols: readonly string[];
}

export interface Stage4CrossUnitAuditState {
  readonly freezeAfterSweeps: number;
  readonly shards: readonly Stage4CrossUnitAuditShard[];
  readonly shardStates: Map<string, Stage4AuditShardState>;
  readonly allUnitTargetPaths: readonly string[];
}

export interface ApplyStage4ShardCausalFilterInput {
  readonly sweepNumber: number;
  readonly freezeAfterSweeps: number;
  readonly findings: readonly GateFinding[];
  readonly frozenQueueIds?: ReadonlySet<string>;
  readonly frozenQueue?: ReadonlyMap<string, GateFinding>;
  readonly activeRegressions?: ReadonlyMap<string, GateFinding>;
  readonly strictFrozenRegressionBudgetRemaining?: number;
  readonly changedFiles: ReadonlySet<string>;
  readonly changedDiffInfo?: ChangedDiffInfo;
}

export interface ApplyStage4ShardCausalFilterResult {
  readonly phase: Stage4CausalPhase;
  readonly retainedFindings: readonly GateFinding[];
  readonly droppedFindings: readonly GateFinding[];
  readonly droppedUmbrellaDriftFindings: readonly GateFinding[];
  readonly droppedBudgetExceededFindings: readonly GateFinding[];
  readonly addedToFrozenQueue: readonly GateFinding[];
  readonly addedToActiveRegressions: readonly GateFinding[];
  readonly relocatedQueuePaths: ReadonlyMap<string, string>;
}

export interface Stage4AuditShardEvidence {
  readonly id: string;
  readonly kind: Stage4AuditShardKind;
  readonly label: string;
  readonly unitId?: string;
  readonly skippedClean: boolean;
  readonly sweep: number;
  readonly phase: Stage4CausalPhase | 'skipped-clean';
  readonly passed: boolean;
  readonly findingCount: number;
  readonly droppedUnlinkedCount: number;
  readonly droppedUmbrellaDriftCount?: number;
  readonly droppedBudgetExceededCount?: number;
  readonly frozenQueueSize: number;
  readonly activeRegressionCount?: number;
  readonly durationMs: number;
  readonly auditorInvocationFailed?: boolean;
  readonly disputedCount?: number;
  readonly dismissedCount?: number;
}

export interface RunShardedCrossUnitAuditInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly auditState: Stage4CrossUnitAuditState;
  readonly operatorOraclePassed: boolean;
  readonly attempt: number;
  readonly auditSpanId?: string;
  /** Validated disputed audit findings requiring targeted auditor adjudication. */
  readonly disputedFindings?: readonly Stage4FindingRecord[];
  /** True when re-auditing on an unchanged tree solely to adjudicate disputed findings. */
  readonly disputeOnlyReaudit?: boolean;
}

interface PlannedShard {
  readonly shard: Stage4CrossUnitAuditShard;
  readonly state: Stage4AuditShardState;
  readonly active: boolean;
  readonly carryForwardFailed: boolean;
  readonly changedFiles: ReadonlySet<string>;
  readonly disputedFindings: readonly Stage4FindingRecord[];
}

interface ShardRunContext extends RunShardedCrossUnitAuditInput {
  readonly gateName: string;
  readonly generation: number;
}

interface ShardLaunchOutcome {
  readonly effectiveOutput?: AuditorOutput;
  readonly errorMessage?: string;
}

interface ShardExecutionOutcome {
  readonly shard: Stage4CrossUnitAuditShard;
  readonly findings: readonly GateFinding[];
  readonly dismissedFindingIds: readonly string[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly evidence: Stage4AuditShardEvidence;
}

function normalizeRelPath(p: string): string {
  const norm = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function isBlockingFinding(f: GateFinding): boolean {
  return f.severity === 'critical' || f.severity === 'major';
}

function causalPhaseForSweep(sweep: number, freezeAfterSweeps: number): Stage4CausalPhase {
  return sweep <= 1 ? 'discovery' : sweep <= freezeAfterSweeps ? 'relaxed-causal' : 'strict-frozen';
}

function readStringArrayEvidence(evidence: Record<string, unknown> | undefined, key: string): string[] {
  const raw = evidence?.[key];
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function pushGrouped(map: Map<string, string[]>, key: string, value: string): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function makeShardEvidence(
  shard: Stage4CrossUnitAuditShard,
  fields: Omit<Stage4AuditShardEvidence, 'id' | 'kind' | 'label' | 'unitId'>,
): Stage4AuditShardEvidence {
  return { id: shard.id, kind: shard.kind, label: shard.label, ...(shard.unitId ? { unitId: shard.unitId } : {}), ...fields };
}

/**
 * Resolve effective Stage 4 cross-unit audit freeze threshold:
 * explicit `verification.stage4AuditFreezeAfterSweeps`, or `1` (<10 units) / `2` (>=10 units).
 */
export function resolveStage4AuditFreezeAfterSweeps(
  spec: MigrationSpec,
  plan?: Pick<FrozenPlan, 'units'>,
): number {
  return (
    spec.verification.stage4AuditFreezeAfterSweeps
    ?? ((plan?.units.length ?? 0) >= LARGE_WORKSPACE_UNIT_THRESHOLD ? 2 : 1)
  );
}

/**
 * Deterministically partition a workspace into seam-scoped Stage 4 cross-unit
 * audit shards (`public-boundary`, `integrator-seam`, and `workspace-seam`),
 * falling back to a single `'workspace'` shard for missing/single-unit plans.
 */
export function buildStage4CrossUnitAuditShards(
  plan: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'> | undefined,
  spec: MigrationSpec,
  routedAuditObs: readonly ObligationRecord[],
): readonly Stage4CrossUnitAuditShard[] {
  if (!plan || plan.units.length <= 1) {
    return [{
      id: 'workspace',
      kind: 'workspace',
      label: 'cross-unit',
      watchedPaths: [],
      watchWorkspaceRoot: true,
      scopeInstructions: 'Audit cross-unit boundaries, build profiles, assets, and end-to-end parity.',
      routedObligations: [...routedAuditObs],
    }];
  }

  const sortedUnits = [...plan.units].sort((a, b) => a.id.localeCompare(b.id));
  const unitById = new Map<string, CompilationUnitSpec>(sortedUnits.map((u) => [u.id, u]));
  const boundaryContractsByUnit = new Map<string, string[]>();
  for (const bc of plan.boundaryContracts ?? []) {
    pushGrouped(boundaryContractsByUnit, bc.unitId, bc.contract);
  }
  const cycleBreaksByUnit = new Map<string, string[]>();
  for (const cb of plan.cycleBreaks ?? []) {
    const desc = `${cb.fromUnit} -> ${cb.toUnit}: ${cb.contract}`;
    for (const uid of new Set([cb.fromUnit, cb.toUnit, ...(cb.units ?? [])])) {
      pushGrouped(cycleBreaksByUnit, uid, desc);
    }
  }

  const assignedObsIds = new Set<string>();
  const profileNames = spec.source.buildProfiles.map((p) => p.name);
  const shards: Stage4CrossUnitAuditShard[] = [];

  const addUnitSeamShard = (
    unit: CompilationUnitSpec,
    kind: 'public-boundary' | 'integrator-seam',
    prefix: string,
    headerLine: string,
    extraLines: readonly string[],
  ): void => {
    const normTarget = normalizeRelPath(unit.targetPath);
    const watched = new Set<string>(normTarget ? [normTarget] : []);
    for (const depId of unit.dependsOn) {
      const normDep = normalizeRelPath(unitById.get(depId)?.targetPath ?? '');
      if (normDep) watched.add(normDep);
    }
    const unitObs = routedAuditObs.filter((o) => o.unitId === unit.id);
    for (const o of unitObs) assignedObsIds.add(o.id);

    const contracts = boundaryContractsByUnit.get(unit.id);
    const id = `${prefix}:${unit.id}`;
    shards.push({
      id,
      kind,
      label: id,
      unitId: unit.id,
      targetPath: normTarget || unit.targetPath,
      watchedPaths: [...watched].sort((a, b) => a.localeCompare(b)),
      watchWorkspaceRoot: !normTarget,
      scopeInstructions: [
        headerLine,
        ...extraLines,
        ...(contracts?.length ? [`- Boundary contract(s): ${contracts.join('; ')}`] : []),
        LEAF_EXCLUSION_RULE,
      ].join('\n'),
      routedObligations: unitObs,
    });
  };

  for (const unit of sortedUnits) {
    if (unit.isPublicBoundary !== true) continue;
    addUnitSeamShard(
      unit,
      'public-boundary',
      'public-boundary',
      `Audit public-boundary unit \`${unit.id}\` (\`${unit.targetPath}\`) for public boundary, ABI, and export completeness against declared interfaces.`,
      [
        ...(unit.externalContract ? [`- Declared external contract: ${unit.externalContract}`] : []),
        ...(unit.dependsOn.length > 0
          ? [`- Direct upstream dependencies: ${unit.dependsOn.map((d) => `\`${d}\``).join(', ')}`]
          : []),
        ...(profileNames.length > 0
          ? [`- Verify build-profile feature flags are wired at this boundary: ${profileNames.map((n) => `\`${n}\``).join(', ')}`]
          : []),
      ],
    );
  }

  for (const unit of sortedUnits) {
    if (unit.isPublicBoundary === true || unit.dependsOn.length < 2) continue;
    const cycleBreaks = cycleBreaksByUnit.get(unit.id);
    addUnitSeamShard(
      unit,
      'integrator-seam',
      'integrator',
      `Audit integrator unit \`${unit.id}\` (\`${unit.targetPath}\`) for cross-unit wiring and live dependency host implementations across upstream units: ${unit.dependsOn.map((d) => `\`${d}\``).join(', ')}.`,
      cycleBreaks?.length ? [`- Cycle-break seam(s): ${cycleBreaks.join('; ')}`] : [],
    );
  }

  const hasUnitShards = shards.length > 0;
  const deliverableAssets = spec.source.assets.filter((a) => resolveSourceAssetRole(a) === 'deliverable');
  const remainingRouted = routedAuditObs.filter((o) => !assignedObsIds.has(o.id));
  const workspaceWatched = new Set<string>(hasUnitShards ? [] : ['*']);
  if (hasUnitShards) {
    for (const asset of deliverableAssets) {
      const norm = asset.targetPath ? normalizeRelPath(asset.targetPath) : '';
      if (norm) workspaceWatched.add(norm);
    }
    for (const ob of remainingRouted) {
      const norm = ob.unitId ? normalizeRelPath(unitById.get(ob.unitId)?.targetPath ?? '') : '';
      if (norm) workspaceWatched.add(norm);
    }
  }

  shards.push({
    id: 'workspace-seam',
    kind: 'workspace-seam',
    label: 'workspace-seam',
    watchedPaths: [...workspaceWatched].sort((a, b) => a.localeCompare(b)),
    watchWorkspaceRoot: true,
    scopeInstructions: [
      hasUnitShards
        ? 'Audit workspace-level integration: deliverable assets, workspace manifest/build-profile alignment, and remaining workspace-level routed obligations.'
        : `Audit cross-unit boundaries across all units (${sortedUnits.map((u) => `\`${u.id}\` (\`${u.targetPath}\`)`).join(', ')}), build-profile alignment, deliverable assets, and routed obligations.`,
      ...(deliverableAssets.length > 0
        ? [`- Deliverable assets: ${deliverableAssets.map((a) => `\`${a.targetPath ?? a.path}\``).join(', ')}`]
        : []),
      ...(profileNames.length > 0
        ? [`- Build profiles to verify alignment across workspace manifests: ${profileNames.map((n) => `\`${n}\``).join(', ')}`]
        : []),
      '- Do NOT emit `critical`/`major` findings solely for toolchain-managed auto-generated root lockfiles (such as `Cargo.lock`, `package-lock.json`, or `go.sum`) when offline workspace build, tests, and oracle verification already pass.',
      ...(hasUnitShards
        ? [`- Do NOT duplicate public-boundary or integrator unit seam audits owned by dedicated unit shards. ${LEAF_EXCLUSION_RULE.slice(2)}`]
        : []),
    ].join('\n'),
    routedObligations: remainingRouted,
  });

  return shards;
}

/**
 * Resolve total new diff-proven regression admissions permitted for a shard
 * across its entire `strict-frozen` phase (`Math.max(4, frozenBaselineSize)`),
 * guaranteeing finite convergence while still catching genuine regressions.
 */
export function resolveStrictFrozenRegressionBudget(frozenBaselineSize: number): number {
  return Math.max(MIN_STRICT_FROZEN_REGRESSIONS_PER_SHARD, Math.max(0, frozenBaselineSize));
}

/**
 * Initialize per-shard Stage 4 cross-unit audit state for a convergence loop,
 * optionally hydrating persisted shard snapshots from `RunLedger` across
 * `aamf resume` so shards never reset back to Sweep 1 (`discovery`) or lose
 * `F_0` / strict-frozen regression tracking.
 */
export function createStage4CrossUnitAuditState(input: {
  readonly plan?: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'>;
  readonly spec: MigrationSpec;
  readonly routedAuditObs: readonly ObligationRecord[];
  readonly persistedShards?: readonly Stage4AuditShardSnapshot[];
  readonly dismissedFindingIds?: ReadonlySet<string>;
}): Stage4CrossUnitAuditState {
  const shards = buildStage4CrossUnitAuditShards(input.plan, input.spec, input.routedAuditObs);
  const allUnitTargetPaths = [
    ...new Set((input.plan?.units ?? []).map((u) => normalizeRelPath(u.targetPath)).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  const persistedByShardId = new Map(
    (input.persistedShards ?? []).map((snap) => [snap.shardId, snap]),
  );
  const dismissed = input.dismissedFindingIds;

  return {
    freezeAfterSweeps: resolveStage4AuditFreezeAfterSweeps(input.spec, input.plan),
    shards,
    shardStates: new Map<string, Stage4AuditShardState>(
      shards.map((shard): [string, Stage4AuditShardState] => {
        const snap = persistedByShardId.get(shard.id);
        if (!snap) {
          return [
            shard.id,
            {
              sweepsRun: 0,
              frozenQueue: new Map(),
              activeRegressions: new Map(),
              strictFrozenRegressionsAdded: 0,
              lastPassed: false,
              lastCheckedFiles: [],
              lastCheckedSymbols: [],
            },
          ];
        }
        const frozenQueue = new Map<string, GateFinding>();
        for (const f of snap.frozenFindings) {
          if (dismissed?.has(f.id)) continue;
          frozenQueue.set(f.id, f);
        }
        const activeRegressions = new Map<string, GateFinding>();
        for (const reg of snap.activeRegressions ?? []) {
          if (dismissed?.has(reg.id) || frozenQueue.has(reg.id)) continue;
          activeRegressions.set(reg.id, reg);
        }
        return [
          shard.id,
          {
            sweepsRun: snap.sweepsRun,
            ...(snap.lastAuditedTree ? { lastAuditedTree: snap.lastAuditedTree } : {}),
            frozenQueue,
            activeRegressions,
            strictFrozenRegressionsAdded: snap.strictFrozenRegressionsAdded ?? 0,
            ...(snap.strictFrozenBaselineSize !== undefined
              ? { strictFrozenBaselineSize: snap.strictFrozenBaselineSize }
              : {}),
            lastPassed: snap.lastPassed,
            lastCheckedFiles: [...snap.lastCheckedFiles],
            lastCheckedSymbols: [...snap.lastCheckedSymbols],
          },
        ];
      }),
    ),
    allUnitTargetPaths,
  };
}

/**
 * Serialize in-memory `Stage4CrossUnitAuditState` into durable per-shard
 * snapshots suitable for `RunLedger.saveStage4AuditShards(...)`.
 */
export function snapshotStage4CrossUnitAuditState(
  scopeLabel: string,
  auditState: Stage4CrossUnitAuditState,
): readonly Omit<Stage4AuditShardSnapshot, 'generation' | 'updatedAt'>[] {
  return auditState.shards.map((shard) => {
    const st = auditState.shardStates.get(shard.id)!;
    return {
      scopeLabel,
      shardId: shard.id,
      sweepsRun: st.sweepsRun,
      ...(st.lastAuditedTree ? { lastAuditedTree: st.lastAuditedTree } : {}),
      lastPassed: st.lastPassed,
      lastCheckedFiles: [...st.lastCheckedFiles],
      lastCheckedSymbols: [...st.lastCheckedSymbols],
      frozenFindings: [...st.frozenQueue.values()],
      activeRegressions: [...st.activeRegressions.values()],
      strictFrozenRegressionsAdded: st.strictFrozenRegressionsAdded,
      ...(st.strictFrozenBaselineSize !== undefined
        ? { strictFrozenBaselineSize: st.strictFrozenBaselineSize }
        : {}),
    };
  });
}

/**
 * Return true iff any file in `changedFiles` falls within `shard`'s watched
 * paths or (when `shard.watchWorkspaceRoot` is true) outside all unit target paths.
 */
export function didChangesInvalidateShard(
  shard: Stage4CrossUnitAuditShard,
  changedFiles: ReadonlySet<string>,
  allUnitTargetPaths: readonly string[],
): boolean {
  if (changedFiles.size === 0) return false;
  if (shard.kind === 'workspace' || shard.watchedPaths.includes('*')) return true;
  for (const file of changedFiles) {
    if (shard.watchedPaths.some((prefix) => isPathInsidePrefix(file, prefix))) return true;
    if (shard.watchWorkspaceRoot && !allUnitTargetPaths.some((up) => isPathInsidePrefix(file, up))) {
      return true;
    }
  }
  return false;
}

/**
 * Pure per-shard staged causal filter:
 * - Sweep 1 (`discovery`): retain all findings; blocking findings establish `F_0`.
 * - Sweep `2..freezeAfterSweeps` (`relaxed-causal`): retain `F_0` + causally-linked
 *   regressions + brand-new blocking findings in `STRUCTURAL_BLOCKING_AUDIT_CATEGORIES`.
 * - Sweep `> freezeAfterSweeps` (`strict-frozen`): `F_0` never grows. Retain only
 *   unresolved `F_0` (guarded against cross-file umbrella ID drift), already-admitted
 *   `activeRegressions`, and newly diff-hunk-proven regressions up to the shard's
 *   bounded `strictFrozenRegressionBudgetRemaining`.
 */
export function applyStage4ShardCausalFilter(
  input: ApplyStage4ShardCausalFilterInput,
): ApplyStage4ShardCausalFilterResult {
  const {
    sweepNumber,
    freezeAfterSweeps,
    findings,
    frozenQueueIds,
    frozenQueue,
    activeRegressions,
    strictFrozenRegressionBudgetRemaining,
    changedFiles,
    changedDiffInfo,
  } = input;

  if (sweepNumber <= 1) {
    return {
      phase: 'discovery',
      retainedFindings: [...findings],
      droppedFindings: [],
      droppedUmbrellaDriftFindings: [],
      droppedBudgetExceededFindings: [],
      addedToFrozenQueue: findings.filter(isBlockingFinding),
      addedToActiveRegressions: [],
      relocatedQueuePaths: EMPTY_STRING_MAP,
    };
  }

  const effectiveFrozenIds = new Set<string>([
    ...(frozenQueueIds ?? []),
    ...(frozenQueue?.keys() ?? []),
  ]);
  const phase = causalPhaseForSweep(sweepNumber, freezeAfterSweeps);

  if (phase === 'relaxed-causal') {
    const causal = filterCausalReauditFindings(
      findings,
      effectiveFrozenIds,
      changedFiles,
      changedDiffInfo?.changedSymbols ?? EMPTY_STRING_SET,
      changedDiffInfo?.changedLinesByFile,
    );
    const retainedFindings = [...causal.retainedFindings];
    const droppedFindings: GateFinding[] = [];
    for (const f of causal.droppedUnlinkedFindings) {
      if (isBlockingFinding(f) && STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has(f.category)) {
        retainedFindings.push(f);
      } else {
        droppedFindings.push(f);
      }
    }
    return {
      phase,
      retainedFindings,
      droppedFindings,
      droppedUmbrellaDriftFindings: [],
      droppedBudgetExceededFindings: [],
      addedToFrozenQueue: retainedFindings.filter((f) => isBlockingFinding(f) && !effectiveFrozenIds.has(f.id)),
      addedToActiveRegressions: [],
      relocatedQueuePaths: EMPTY_STRING_MAP,
    };
  }

  // `strict-frozen`: F_0 is strictly immutable/frozen; guard against umbrella file-jump drift
  // and require strict diff-hunk proof + bounded regression budget for new blocking findings.
  const knownIds = new Set<string>([
    ...effectiveFrozenIds,
    ...(activeRegressions?.keys() ?? []),
  ]);
  const causallyLinked = new Set(
    filterCausalReauditFindings(
      findings,
      EMPTY_STRING_SET,
      changedFiles,
      changedDiffInfo?.changedSymbols ?? EMPTY_STRING_SET,
      changedDiffInfo?.changedLinesByFile,
    ).retainedFindings,
  );
  const hasHunkOrSymbolEvidence =
    changedDiffInfo !== undefined
    && (changedDiffInfo.changedLinesByFile.size > 0 || changedDiffInfo.changedSymbols.size > 0);
  const isStrictDiffProven = (finding: GateFinding): boolean =>
    causallyLinked.has(finding) && (!hasHunkOrSymbolEvidence || hasStrictDiffHunkProof(finding, changedDiffInfo));

  // Step 1: prioritize critical over major regressions when allocating remaining strict-frozen budget.
  const budget = Math.max(0, strictFrozenRegressionBudgetRemaining ?? Number.POSITIVE_INFINITY);
  const admittedNewIds = new Set<string>();
  const newBlockingCandidates = findings
    .filter((f) => !knownIds.has(f.id) && isBlockingFinding(f) && isStrictDiffProven(f))
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  for (const candidate of newBlockingCandidates) {
    if (admittedNewIds.size >= budget) break;
    admittedNewIds.add(candidate.id);
  }

  // Step 2: partition findings in original order.
  const retainedFindings: GateFinding[] = [];
  const droppedFindings: GateFinding[] = [];
  const droppedUmbrellaDriftFindings: GateFinding[] = [];
  const droppedBudgetExceededFindings: GateFinding[] = [];
  const addedToActiveRegressions: GateFinding[] = [];
  const relocatedQueuePaths = new Map<string, string>();
  const recordedNewIds = new Set<string>();

  for (const finding of findings) {
    if (knownIds.has(finding.id)) {
      const original = frozenQueue?.get(finding.id) ?? activeRegressions?.get(finding.id);
      const origPath = original?.filePath ? normalizeRelPath(original.filePath) : '';
      const currPath = finding.filePath ? normalizeRelPath(finding.filePath) : '';
      const jumpedFile = origPath.length > 0 && currPath.length > 0 && origPath !== currPath;
      if (jumpedFile && !isStrictDiffProven(finding)) {
        droppedUmbrellaDriftFindings.push(finding);
        droppedFindings.push(finding);
      } else {
        retainedFindings.push(finding);
        if (jumpedFile) relocatedQueuePaths.set(finding.id, currPath);
      }
      continue;
    }

    if (!isStrictDiffProven(finding)) {
      droppedFindings.push(finding);
    } else if (!isBlockingFinding(finding)) {
      retainedFindings.push(finding);
    } else if (admittedNewIds.has(finding.id)) {
      retainedFindings.push(finding);
      if (!recordedNewIds.has(finding.id)) {
        recordedNewIds.add(finding.id);
        addedToActiveRegressions.push(finding);
      }
    } else {
      droppedBudgetExceededFindings.push(finding);
      droppedFindings.push(finding);
    }
  }

  return {
    phase,
    retainedFindings,
    droppedFindings,
    droppedUmbrellaDriftFindings,
    droppedBudgetExceededFindings,
    addedToFrozenQueue: [],
    addedToActiveRegressions,
    relocatedQueuePaths,
  };
}

function formatQueuedFindingLine(f: GateFinding): string {
  const loc = f.filePath ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})` : '';
  return `- \`${f.id}\` [${f.severity}/${f.category}]${loc}: ${f.message}`;
}

/**
 * Assemble prompt `extraSections` for a single Stage 4 cross-unit audit shard.
 */
export function buildStage4AuditShardPromptSections(input: {
  readonly shard: Stage4CrossUnitAuditShard;
  readonly treeOid: string;
  readonly sweepNumber: number;
  readonly freezeAfterSweeps: number;
  readonly operatorOraclePassed: boolean;
  readonly unresolvedFrozenFindings: readonly GateFinding[];
  readonly unresolvedActiveRegressions?: readonly GateFinding[];
  readonly strictFrozenRegressionBudgetRemaining?: number;
  readonly changedFiles: ReadonlySet<string>;
  readonly disputedFindings?: readonly Stage4FindingRecord[];
  readonly retryFeedback?: string;
}): Record<string, string> {
  const {
    shard,
    treeOid,
    sweepNumber,
    freezeAfterSweeps,
    operatorOraclePassed,
    unresolvedFrozenFindings,
    unresolvedActiveRegressions,
    strictFrozenRegressionBudgetRemaining,
    changedFiles,
    disputedFindings,
    retryFeedback,
  } = input;
  const scopeLines =
    shard.kind === 'workspace'
      ? [`${shard.scopeInstructions} (exact tree \`${treeOid}\`)`]
      : [
          `Shard \`${shard.label}\` (${shard.kind}) on exact tree \`${treeOid}\`:`,
          shard.scopeInstructions,
          ...(shard.watchedPaths.length > 0 && !shard.watchedPaths.includes('*')
            ? [`Watched paths: ${shard.watchedPaths.map((p) => `\`${p}\``).join(', ')}`]
            : []),
        ];

  if (sweepNumber <= 1) {
    scopeLines.push(
      'Finding atomicity: emit one atomic, concrete finding per distinct defect (never bundle multiple unrelated missing symbols or behaviors into a single catch-all umbrella finding such as "Examples span ...").',
    );
  }

  const sections: Record<string, string> = { 'Cross-Unit Final Audit Scope': scopeLines.join('\n') };

  if (operatorOraclePassed) {
    sections['External Oracle Status'] = [
      `The external verification and differential oracle suite has already PASSED on this exact tree (\`${treeOid.slice(0, 12)}\`).`,
      'Do NOT duplicate external oracle checks or demand in-crate copies of external oracle harnesses; do NOT flag toolchain-managed auto-generated root lockfiles (e.g. `Cargo.lock`, `package-lock.json`, `go.sum`) as blocking defects when offline workspace build/test/oracle already pass; focus strictly on cross-unit seams, public boundary completeness, build-profile feature flags, deliverable assets, and routed obligations.',
    ].join('\n');
  }

  if (sweepNumber >= 2 || (disputedFindings && disputedFindings.length > 0)) {
    const isStrict = sweepNumber > freezeAfterSweeps || (changedFiles.size === 0 && Boolean(disputedFindings?.length));
    const reauditLines = [
      isStrict
        ? `Sweep ${sweepNumber} (strict frozen causal mode): the \`F_0\` finding queue is FROZEN. Verify unresolved queued findings below and ONLY report a new finding if the resolver's recent diff directly BROKE existing behavior — NEVER report pre-existing unimplemented features or edge cases that already existed before this diff. Any new regression MUST carry a concrete \`causedByChange\` link (e.g. \`path/to/file::symbol\`) matching a modified symbol or line hunk; unlinked new findings will be mechanically dropped.`
        : `Sweep ${sweepNumber} (relaxed causal mode): verify unresolved queued findings below, report any regressions with a concrete \`causedByChange\` link, and report new unlinked findings ONLY for structural blocking defects (${[...STRUCTURAL_BLOCKING_AUDIT_CATEGORIES].map((c) => `\`${c}\``).join(', ')}). Non-structural nits will be mechanically dropped.`,
    ];
    if (unresolvedFrozenFindings.length > 0 || (unresolvedActiveRegressions?.length ?? 0) > 0) {
      reauditLines.push(
        'For every unresolved queued finding below, verify ONLY the specific defect originally stated. Once the originally stated defect is fixed, mark that ID resolved — NEVER reuse an existing queued/`F_0` ID to report different symbols, files, or newly noticed edge cases.',
      );
    }
    if (isStrict && strictFrozenRegressionBudgetRemaining === 0) {
      reauditLines.push(
        'Strict-frozen new-regression budget for this shard is exhausted: ONLY verify the unresolved queued findings below (any newly introduced finding IDs will be mechanically dropped).',
      );
    }
    if (unresolvedFrozenFindings.length > 0) {
      reauditLines.push('Unresolved frozen queue findings (`F_0`):');
      for (const f of unresolvedFrozenFindings) {
        reauditLines.push(formatQueuedFindingLine(f));
      }
    }
    if (unresolvedActiveRegressions && unresolvedActiveRegressions.length > 0) {
      reauditLines.push('Unresolved diff-proven regressions still pending fix:');
      for (const f of unresolvedActiveRegressions) {
        reauditLines.push(formatQueuedFindingLine(f));
      }
    }
    if (changedFiles.size > 0) {
      const sorted = [...changedFiles].sort((a, b) => a.localeCompare(b));
      reauditLines.push(
        `Files modified since this shard was last audited (${sorted.length}): ${sorted.slice(0, 25).map((f) => `\`${f}\``).join(', ')}${sorted.length > 25 ? ` ... (+${sorted.length - 25} more)` : ''}`,
      );
    }
    sections['Re-Audit Causal Scope'] = reauditLines.join('\n');
  }

  if (disputedFindings && disputedFindings.length > 0) {
    const disputeLines = [
      'The resolver formally disputed the following finding(s) in this shard with concrete evidence.',
      'For each disputed finding below, inspect the cited file(s)/symbol(s)/policy and either:',
      '1. **Dismiss** it if the resolver is right (omit it from `findings` AND include its ID in `dismissedFindingIds`), OR',
      '2. **Reaffirm** it in `findings` with concrete counter-evidence refuting the resolver\'s claim.',
      '',
    ];
    for (const d of disputedFindings) {
      const displayId = d.rawFindingId ?? d.findingId;
      const loc = d.finding.filePath
        ? ` (${d.finding.filePath}${d.finding.line !== undefined ? `:${d.finding.line}` : ''})`
        : '';
      disputeLines.push(
        `- \`${displayId}\`${loc} — dispute reason: \`${d.disputeReason ?? 'invalid'}\``,
        `  - Original finding: ${d.finding.message}`,
        `  - Resolver evidence: ${d.disputeEvidence ?? '(no evidence provided)'}`,
      );
    }
    sections['Disputed Findings Requiring Adjudication'] = disputeLines.join('\n');
  }

  if (shard.routedObligations.length > 0) {
    sections['Routed Out-of-Unit Findings Requiring Verification'] = shard.routedObligations
      .map((o) => `- \`${o.id}\`${o.unitId ? ` (unit: ${o.unitId})` : ''}: ${o.subject}`)
      .join('\n');
  }
  if (retryFeedback) {
    sections['Previous Auditor Invocation Feedback'] = retryFeedback;
  }
  return sections;
}

function auditShardObligationPriority(ob: ObligationRecord): number {
  if (ob.id.startsWith('routed-audit:')) return 0;
  switch (ob.kind) {
    case 'boundary-contract':
      return 1;
    case 'build-profile':
      return 2;
    case 'entry-point':
      return 3;
    case 'skeleton-placeholder':
      return 4;
    case 'non-code-asset':
      return 5;
    case 'source-file':
      return 6;
    case 'audit-debt':
      return 7;
    default:
      return 8;
  }
}

/**
 * Select only genuinely open, shard-relevant obligations for a Stage 4
 * cross-unit audit shard. Excludes already-discharged/waived obligations and
 * (when the external operator oracle passed) non-routed Stage 3 audit-debt,
 * prioritizing routed/boundary/profile obligations before capping so large
 * repositories never overflow the Layer 3 dynamic budget or crowd out
 * shard-critical obligations.
 */
export function selectStage4AuditShardObligations(
  allObligations: readonly ObligationRecord[],
  shard: Stage4CrossUnitAuditShard,
  operatorOraclePassed: boolean,
): readonly ObligationRecord[] {
  const openRelevant = allObligations.filter((ob) => {
    if (ob.status !== 'open') return false;
    if (operatorOraclePassed && ob.kind === 'audit-debt' && !ob.id.startsWith('routed-audit:')) {
      return false;
    }
    return true;
  });

  let scoped: ObligationRecord[];
  if (shard.unitId) {
    scoped = openRelevant.filter(
      (ob) =>
        ob.unitId === shard.unitId
        || ob.kind === 'build-profile'
        || (ob.kind === 'boundary-contract' && ob.unitId === undefined),
    );
  } else if (shard.kind === 'workspace-seam' && !shard.watchedPaths.includes('*')) {
    const routedIds = new Set(shard.routedObligations.map((ob) => ob.id));
    scoped = openRelevant.filter((ob) => ob.unitId === undefined || routedIds.has(ob.id));
  } else {
    scoped = openRelevant;
  }

  return scoped
    .sort(
      (a, b) =>
        auditShardObligationPriority(a) - auditShardObligationPriority(b)
        || a.id.localeCompare(b.id),
    )
    .slice(0, MAX_SHARD_OBLIGATIONS_IN_PROMPT);
}

async function launchShardWithRetry(
  env: ShardRunContext,
  planItem: PlannedShard,
  leasePath: string,
  nextSweep: number,
): Promise<ShardLaunchOutcome> {
  const { ctx, scopeLabel, treeOid, generation, attempt, auditState, operatorOraclePassed } = env;
  const { shard, state: st, changedFiles } = planItem;
  const unresolvedFrozenFindings = [...st.frozenQueue.values()];
  const unresolvedActiveRegressions = [...st.activeRegressions.values()];
  const strictFrozenRegressionBudgetRemaining =
    nextSweep > auditState.freezeAfterSweeps
      ? Math.max(
          0,
          resolveStrictFrozenRegressionBudget(st.strictFrozenBaselineSize ?? st.frozenQueue.size)
            - st.strictFrozenRegressionsAdded,
        )
      : undefined;
  const workspaceUnit = shard.unitId ? undefined : buildStage4WorkspaceUnitPrefix(ctx);
  const shardObligations = selectStage4AuditShardObligations(
    ctx.obligationLedger.list(),
    shard,
    operatorOraclePassed,
  );
  let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;

  for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
    if (ctx.signal?.aborted) {
      throw new Error(`Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) cancelled`);
    }

    const retryFeedback =
      retry > 0 && launched && !launched.ok
        ? launched.errorKind === 'schema'
          ? `Previous audit attempt failed schema validation (${launched.error}). Emit a complete, schema-valid \`aamf-json\` audit report.`
          : launched.errorKind === 'semantic'
            ? `Previous audit attempt returned status "failed" (${launched.error}). Use status "completed" with \`passed: false\` and structured \`findings\` when reporting audit defects.`
            : launched.errorKind === 'safety-refusal'
              ? 'Previous invocation could not be completed by the model provider. Proceed normally with this benign, authorized first-party source-to-target code review and return a valid `aamf-json` audit report.'
              : `Previous audit attempt failed (${launched.error}). Complete the seam audit cleanly and return a valid \`aamf-json\` report.`
        : undefined;

    const prompt = await ctx.promptAssembler.assemble({
      role: 'auditor',
      ...(shard.unitId ? { unitId: shard.unitId } : workspaceUnit ? { unit: workspaceUnit } : {}),
      taskContext: {
        ...(shardObligations.length > 0 ? { obligations: shardObligations } : {}),
        extraSections: buildStage4AuditShardPromptSections({
          shard,
          treeOid,
          sweepNumber: nextSweep,
          freezeAfterSweeps: auditState.freezeAfterSweeps,
          operatorOraclePassed,
          unresolvedFrozenFindings,
          ...(unresolvedActiveRegressions.length > 0 ? { unresolvedActiveRegressions } : {}),
          ...(strictFrozenRegressionBudgetRemaining !== undefined
            ? { strictFrozenRegressionBudgetRemaining }
            : {}),
          changedFiles,
          ...(planItem.disputedFindings.length > 0 ? { disputedFindings: planItem.disputedFindings } : {}),
          ...(retryFeedback ? { retryFeedback } : {}),
        }),
      },
    });

    ctx.progress.notify();
    launched = await ctx.launcher.launch({
      role: 'auditor',
      stage: 'stage4',
      generation,
      ...(shard.unitId ? { unitId: shard.unitId } : {}),
      prompt,
      cwd: leasePath,
      readOnlyDirs: [leasePath, ctx.spec.source.path],
      attempt: attempt + retry,
      mcpServers: ctx.getMcpServers(),
      signal: ctx.signal,
    });

    if (launched.ok) break;
    if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
      throw new Error(
        `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) cancelled: ${launched.error}`,
      );
    }
    if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
    ctx.logger.warn(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) attempt ${attempt} returned ${launched.errorKind} error (${launched.error}); retrying shard once`,
    );
  }

  if (launched?.ok) return { effectiveOutput: launched.output };
  if (launched && launched.errorKind === 'semantic' && launched.output && !launched.output.passed && launched.output.findings.length > 0) {
    return { effectiveOutput: launched.output };
  }
  return {
    errorMessage: launched && !launched.ok ? launched.error : 'Auditor invocation failed without output',
  };
}

function evaluateShardOutput(
  env: ShardRunContext,
  planItem: PlannedShard,
  nextSweep: number,
  expectedPhase: Stage4CausalPhase,
  diffInfo: ChangedDiffInfo | undefined,
  shardDurationMs: number,
  outcome: ShardLaunchOutcome,
): ShardExecutionOutcome {
  const { ctx, auditState, gateName, scopeLabel, treeOid } = env;
  const { shard, state: st, changedFiles, disputedFindings } = planItem;
  const { effectiveOutput, errorMessage } = outcome;
  const isZeroEditDisputePass = disputedFindings.length > 0 && changedFiles.size === 0 && st.sweepsRun > 0;

  // Fail closed on unrecovered invocation error without mutating F_0 or sweepsRun.
  if (!effectiveOutput) {
    st.lastPassed = false;
    return {
      shard,
      findings: [{
        id: auditState.shards.length === 1 ? `${gateName}:error` : `${gateName}:${shard.id}:error`,
        severity: 'critical',
        category: 'audit-error',
        message: errorMessage ?? 'Auditor invocation failed without output',
        ...(shard.targetPath ? { filePath: shard.targetPath } : {}),
      }],
      dismissedFindingIds: [],
      checkedFiles: [],
      checkedSymbols: [],
      evidence: makeShardEvidence(shard, {
        skippedClean: false,
        sweep: st.sweepsRun,
        phase: expectedPhase,
        passed: false,
        findingCount: 1,
        droppedUnlinkedCount: 0,
        frozenQueueSize: st.frozenQueue.size,
        ...(st.activeRegressions.size > 0 ? { activeRegressionCount: st.activeRegressions.size } : {}),
        durationMs: shardDurationMs,
        auditorInvocationFailed: true,
        ...(disputedFindings.length > 0 ? { disputedCount: disputedFindings.length } : {}),
      }),
    };
  }

  const rawShardGate = auditorOutputToGateResult(
    auditState.shards.length === 1 ? gateName : `${gateName}:${shard.id}`,
    3,
    treeOid,
    shardDurationMs,
    effectiveOutput,
  );

  const waivers = ctx.spec.policy.waivers;
  const unwaivedFindings = rawShardGate.findings.filter(
    (f) => findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(f, shard.unitId)) === undefined,
  );
  const waivedCount = rawShardGate.findings.length - unwaivedFindings.length;
  if (waivedCount > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) waived ${waivedCount} finding(s) via policy.waivers`,
    );
  }

  const strictFrozenBudget = resolveStrictFrozenRegressionBudget(
    st.strictFrozenBaselineSize ?? st.frozenQueue.size,
  );
  const strictFrozenBudgetRemaining = Math.max(0, strictFrozenBudget - st.strictFrozenRegressionsAdded);
  const filterSweepNumber = isZeroEditDisputePass
    ? Math.max(nextSweep, auditState.freezeAfterSweeps + 1)
    : nextSweep;

  const filtered = applyStage4ShardCausalFilter({
    sweepNumber: filterSweepNumber,
    freezeAfterSweeps: auditState.freezeAfterSweeps,
    findings: unwaivedFindings,
    frozenQueue: st.frozenQueue,
    activeRegressions: st.activeRegressions,
    strictFrozenRegressionBudgetRemaining: strictFrozenBudgetRemaining,
    changedFiles,
    changedDiffInfo: diffInfo,
  });

  if (filtered.droppedUmbrellaDriftFindings.length > 0) {
    const driftDetails = filtered.droppedUmbrellaDriftFindings
      .map((f) => {
        const orig = st.frozenQueue.get(f.id) ?? st.activeRegressions.get(f.id);
        return `${f.id} (${orig?.filePath ?? '?'} -> ${f.filePath ?? '?'})`;
      })
      .join(', ');
    ctx.logger.info(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) dropped ${filtered.droppedUmbrellaDriftFindings.length} umbrella-drifted queued finding(s): ${driftDetails}`,
    );
  }
  if (filtered.droppedBudgetExceededFindings.length > 0) {
    const usedAfter = st.strictFrozenRegressionsAdded + filtered.addedToActiveRegressions.length;
    ctx.logger.info(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) dropped ${filtered.droppedBudgetExceededFindings.length} new regression(s) after exhausting strict-frozen regression budget (${usedAfter}/${strictFrozenBudget}): ${filtered.droppedBudgetExceededFindings.map((f) => f.id).join(', ')}`,
    );
  }
  const excludedSpecialDrops = new Set<GateFinding>([
    ...filtered.droppedUmbrellaDriftFindings,
    ...filtered.droppedBudgetExceededFindings,
  ]);
  const otherDropped = filtered.droppedFindings.filter((f) => !excludedSpecialDrops.has(f));
  if (otherDropped.length > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) mechanically dropped ${otherDropped.length} unlinked finding(s): ${otherDropped.map((f) => f.id).join(', ')}`,
    );
  }

  const blockingRetained = filtered.retainedFindings.filter(isBlockingFinding);
  const passedBeforeEvidence =
    rawShardGate.findings.length === 0 ? rawShardGate.passed : blockingRetained.length === 0;

  let checkedFiles = readStringArrayEvidence(rawShardGate.evidence, 'checkedFiles');
  const checkedSymbols = readStringArrayEvidence(rawShardGate.evidence, 'checkedSymbols');
  // Avoid spurious empty-coverage failure when waivers, causal drops, or minor-only findings cleared a failed raw report.
  if (passedBeforeEvidence && !rawShardGate.passed && checkedFiles.length === 0 && checkedSymbols.length === 0) {
    const fromFindings = rawShardGate.findings.map((f) => f.filePath).filter((p): p is string => Boolean(p));
    const concreteWatched = shard.watchedPaths.filter((p) => p !== '*');
    checkedFiles = fromFindings.length > 0 ? [...new Set(fromFindings)] : concreteWatched.length > 0 ? concreteWatched : [shard.targetPath ?? shard.label];
  }

  const enforcedShard = enforcePositiveEvidence(
    {
      ...rawShardGate,
      passed: passedBeforeEvidence,
      findings: [...filtered.retainedFindings],
      evidence: {
        ...(rawShardGate.evidence ?? {}),
        gateKind: 'semantic-audit',
        status: passedBeforeEvidence ? 'passed' : 'failed',
        checkedFiles,
        checkedSymbols,
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers },
  );

  // Resolve auditor-dismissed finding IDs (never allowing a finding reaffirmed as blocking to be dismissed).
  const idLookup = new Map<string, { readonly rawKey: string; readonly canonicalKey?: string }>();
  for (const f of st.frozenQueue.values()) {
    idLookup.set(f.id, { rawKey: f.id });
    const diagId = computeFindingId(gateName, f.category, f.filePath, normalizeDiagnosticMessage(f.message));
    idLookup.set(diagId, { rawKey: f.id });
  }
  for (const rec of disputedFindings) {
    const rawKey = rec.rawFindingId ?? rec.findingId;
    const entry = { rawKey, canonicalKey: rec.findingId };
    idLookup.set(rec.findingId, entry);
    idLookup.set(rawKey, entry);
    const diagId = computeFindingId(
      rec.gateName,
      rec.finding.category,
      rec.finding.filePath,
      normalizeDiagnosticMessage(rec.finding.message),
    );
    idLookup.set(diagId, entry);
  }

  const stillBlockingIds = new Set(enforcedShard.findings.filter(isBlockingFinding).map((f) => f.id));
  const dismissedSet = new Set<string>();
  const dismissedRawKeys = new Set<string>();

  for (const rawDismissed of effectiveOutput.dismissedFindingIds ?? []) {
    const resolved = idLookup.get(rawDismissed);
    const rawKey = resolved?.rawKey ?? rawDismissed;
    if (stillBlockingIds.has(rawKey) || stillBlockingIds.has(rawDismissed)) continue;
    dismissedSet.add(rawKey);
    dismissedRawKeys.add(rawKey);
    if (resolved?.canonicalKey) dismissedSet.add(resolved.canonicalKey);
  }

  // On a zero-edit dispute adjudication pass, any disputed finding omitted from blocking findings
  // was withdrawn by the auditor even if omitted from `dismissedFindingIds`.
  if (isZeroEditDisputePass) {
    for (const rec of disputedFindings) {
      const rawKey = rec.rawFindingId ?? rec.findingId;
      if (!stillBlockingIds.has(rawKey) && !stillBlockingIds.has(rec.findingId)) {
        dismissedSet.add(rawKey);
        dismissedSet.add(rec.findingId);
        dismissedRawKeys.add(rawKey);
      }
    }
  }

  if (!enforcedShard.findings.some((f) => f.id.startsWith('positive-evidence:'))) {
    if (!isZeroEditDisputePass) {
      st.sweepsRun = nextSweep;
    }
    st.lastAuditedTree = treeOid;
    if (!isZeroEditDisputePass && filtered.phase === 'strict-frozen' && st.strictFrozenBaselineSize === undefined) {
      st.strictFrozenBaselineSize = st.frozenQueue.size;
    }
    // Preserve original immutable F_0 entries; never overwrite an existing ID's message.
    for (const added of filtered.addedToFrozenQueue) {
      if (!st.frozenQueue.has(added.id)) st.frozenQueue.set(added.id, added);
    }
    // Track strict-frozen diff-proven regressions separately without expanding F_0.
    for (const reg of filtered.addedToActiveRegressions) {
      if (!st.activeRegressions.has(reg.id) && !st.frozenQueue.has(reg.id)) {
        st.activeRegressions.set(reg.id, reg);
        st.strictFrozenRegressionsAdded += 1;
      }
    }
    // Update tracked filePath when a queued finding relocates with diff-hunk proof (keeping message immutable).
    for (const [id, newPath] of filtered.relocatedQueuePaths) {
      const f0 = st.frozenQueue.get(id);
      if (f0) st.frozenQueue.set(id, { ...f0, filePath: newPath });
      const reg = st.activeRegressions.get(id);
      if (reg) st.activeRegressions.set(id, { ...reg, filePath: newPath });
    }
    for (const fid of [...st.frozenQueue.keys()]) {
      if (!stillBlockingIds.has(fid) || dismissedRawKeys.has(fid)) {
        st.frozenQueue.delete(fid);
      }
    }
    for (const rid of [...st.activeRegressions.keys()]) {
      if (!stillBlockingIds.has(rid) || dismissedRawKeys.has(rid)) {
        st.activeRegressions.delete(rid);
      }
    }
    st.lastPassed = enforcedShard.passed;
    st.lastCheckedFiles = checkedFiles;
    st.lastCheckedSymbols = checkedSymbols;
  } else {
    st.lastPassed = false;
  }

  const dismissedFindingIds = [...dismissedSet].sort();
  if (dismissedFindingIds.length > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) dismissed ${dismissedFindingIds.length} disputed finding(s): ${dismissedFindingIds.join(', ')}`,
    );
  }

  return {
    shard,
    findings: enforcedShard.findings,
    dismissedFindingIds,
    checkedFiles,
    checkedSymbols,
    evidence: makeShardEvidence(shard, {
      skippedClean: false,
      sweep: st.sweepsRun,
      phase: filtered.phase,
      passed: enforcedShard.passed,
      findingCount: enforcedShard.findings.length,
      droppedUnlinkedCount: filtered.droppedFindings.length,
      ...(filtered.droppedUmbrellaDriftFindings.length > 0
        ? { droppedUmbrellaDriftCount: filtered.droppedUmbrellaDriftFindings.length }
        : {}),
      ...(filtered.droppedBudgetExceededFindings.length > 0
        ? { droppedBudgetExceededCount: filtered.droppedBudgetExceededFindings.length }
        : {}),
      frozenQueueSize: st.frozenQueue.size,
      ...(st.activeRegressions.size > 0 ? { activeRegressionCount: st.activeRegressions.size } : {}),
      durationMs: shardDurationMs,
      ...(disputedFindings.length > 0 ? { disputedCount: disputedFindings.length } : {}),
      ...(dismissedFindingIds.length > 0 ? { dismissedCount: dismissedFindingIds.length } : {}),
    }),
  };
}

function aggregateShardOutcomes(
  env: ShardRunContext,
  outcomes: readonly ShardExecutionOutcome[],
  durationMs: number,
): GateResult {
  const { ctx, gateName, treeOid, auditState } = env;
  const aggregatedFindings: GateFinding[] = [];
  const findingShardIds: Record<string, string> = {};
  const dedupIndex = new Map<string, number>();
  const usedIds = new Set<string>();
  const checkedFilesSet = new Set<string>();
  const checkedSymbolsSet = new Set<string>();
  const dismissedSet = new Set<string>();
  let anyInvocationFailed = false;
  let allPassed = true;

  for (const outcome of outcomes) {
    if (!outcome.evidence.passed) allPassed = false;
    if (outcome.evidence.auditorInvocationFailed) anyInvocationFailed = true;
    for (const did of outcome.dismissedFindingIds) dismissedSet.add(did);
    for (const f of outcome.findings) {
      const dupKey = `${f.id}\0${f.filePath ? normalizeRelPath(f.filePath) : ''}\0${f.line ?? ''}\0${f.category}`;
      const existingIdx = dedupIndex.get(dupKey);
      if (existingIdx !== undefined) {
        const existing = aggregatedFindings[existingIdx]!;
        const mergedRepairPaths =
          existing.repairPaths || f.repairPaths
            ? [...new Set([...(existing.repairPaths ?? []), ...(f.repairPaths ?? [])])].sort()
            : undefined;
        if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.severity]) {
          aggregatedFindings[existingIdx] = {
            ...f,
            id: existing.id,
            ...(mergedRepairPaths && mergedRepairPaths.length > 0 ? { repairPaths: mergedRepairPaths } : {}),
          };
        } else if (mergedRepairPaths && mergedRepairPaths.length > 0) {
          aggregatedFindings[existingIdx] = { ...existing, repairPaths: mergedRepairPaths };
        }
        continue;
      }
      let finalId = f.id;
      if (usedIds.has(finalId)) {
        finalId = `${outcome.shard.id}:${f.id}`;
        let suffix = 2;
        while (usedIds.has(finalId)) finalId = `${outcome.shard.id}:${f.id}:${suffix++}`;
      }
      usedIds.add(finalId);
      dedupIndex.set(dupKey, aggregatedFindings.length);
      findingShardIds[finalId] = outcome.shard.id;
      aggregatedFindings.push(finalId === f.id ? f : { ...f, id: finalId });
    }
    for (const cf of outcome.checkedFiles) checkedFilesSet.add(cf);
    for (const cs of outcome.checkedSymbols) checkedSymbolsSet.add(cs);
  }

  // Never mark a finding dismissed globally if another shard reaffirmed it as blocking.
  const activeBlockingIds = new Set(aggregatedFindings.filter(isBlockingFinding).map((f) => f.id));
  for (const activeId of activeBlockingIds) dismissedSet.delete(activeId);
  const dismissedFindingIds = [...dismissedSet].sort();

  const activeCount = outcomes.filter((o) => !o.evidence.skippedClean).length;
  const passed = allPassed && !anyInvocationFailed;
  const totalUmbrellaDrift = outcomes.reduce((sum, o) => sum + (o.evidence.droppedUmbrellaDriftCount ?? 0), 0);
  const totalBudgetExceeded = outcomes.reduce((sum, o) => sum + (o.evidence.droppedBudgetExceededCount ?? 0), 0);

  return enforcePositiveEvidence(
    {
      gateName,
      tier: 3,
      passed,
      treeOid,
      durationMs,
      findings: aggregatedFindings,
      evidence: {
        gateKind: 'semantic-audit',
        status: passed ? 'passed' : 'failed',
        checkedFiles: [...checkedFilesSet],
        checkedSymbols: [...checkedSymbolsSet],
        freezeAfterSweeps: auditState.freezeAfterSweeps,
        activeShardCount: activeCount,
        skippedShardCount: outcomes.length - activeCount,
        droppedUnlinkedCount: outcomes.reduce((sum, o) => sum + o.evidence.droppedUnlinkedCount, 0),
        ...(totalUmbrellaDrift > 0 ? { droppedUmbrellaDriftCount: totalUmbrellaDrift } : {}),
        ...(totalBudgetExceeded > 0 ? { droppedBudgetExceededCount: totalBudgetExceeded } : {}),
        shards: outcomes.map((o) => o.evidence),
        ...(Object.keys(findingShardIds).length > 0 ? { findingShardIds } : {}),
        ...(dismissedFindingIds.length > 0 ? { dismissedFindingIds } : {}),
        ...(anyInvocationFailed ? { auditorInvocationFailed: true } : {}),
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers: ctx.spec.policy.waivers },
  );
}

function assignDisputedFindingsToShards(
  auditState: Stage4CrossUnitAuditState,
  disputedFindings: readonly Stage4FindingRecord[] | undefined,
): Map<string, Stage4FindingRecord[]> {
  const byShard = new Map<string, Stage4FindingRecord[]>();
  if (!disputedFindings || disputedFindings.length === 0) return byShard;

  const pushToShard = (shardId: string, rec: Stage4FindingRecord): void => {
    const list = byShard.get(shardId);
    if (list) {
      if (!list.some((existing) => existing.findingId === rec.findingId)) {
        list.push(rec);
      }
    } else {
      byShard.set(shardId, [rec]);
    }
  };

  for (const rec of disputedFindings) {
    if (rec.shardId && auditState.shardStates.has(rec.shardId)) {
      pushToShard(rec.shardId, rec);
      continue;
    }

    const rawKey = rec.rawFindingId ?? rec.findingId;
    let matched = false;
    for (const shard of auditState.shards) {
      const st = auditState.shardStates.get(shard.id);
      if (
        st?.frozenQueue.has(rawKey)
        || st?.frozenQueue.has(rec.findingId)
        || st?.activeRegressions.has(rawKey)
        || st?.activeRegressions.has(rec.findingId)
      ) {
        pushToShard(shard.id, rec);
        matched = true;
      }
    }
    if (matched) continue;

    // Fallback: route by finding filePath/repairPaths against shard watched paths.
    const paths = new Set<string>([
      ...(rec.finding.filePath ? [normalizeRelPath(rec.finding.filePath)] : []),
      ...rec.repairPaths.map(normalizeRelPath),
    ]);
    for (const shard of auditState.shards) {
      if (didChangesInvalidateShard(shard, paths, auditState.allUnitTargetPaths)) {
        pushToShard(shard.id, rec);
        matched = true;
      }
    }
    if (!matched && auditState.shards.length > 0) {
      pushToShard(auditState.shards[auditState.shards.length - 1]!.id, rec);
    }
  }

  return byShard;
}

/**
 * Execute all active Stage 4 cross-unit audit shards in parallel (bounded by
 * `AgentLauncher`'s semaphore), apply per-shard staged causal freeze filtering,
 * and fan-in deterministically into ONE aggregated `${scopeLabel}-cross-unit-audit`
 * `GateResult` enforced via `enforcePositiveEvidence`.
 */
export async function runShardedCrossUnitAudit(
  input: RunShardedCrossUnitAuditInput,
): Promise<GateResult> {
  const { ctx, commitOid, treeOid, scopeLabel, auditState, attempt, auditSpanId } = input;
  const env: ShardRunContext = { ...input, gateName: `${scopeLabel}-cross-unit-audit`, generation: ctx.getGeneration() };
  const overallStart = Date.now();
  const changedFilesCache = new Map<string, ReadonlySet<string>>();
  const diffInfoCache = new Map<string, ChangedDiffInfo | undefined>();
  const disputedByShard = assignDisputedFindingsToShards(auditState, input.disputedFindings);
  const disputeOnlyReaudit = input.disputeOnlyReaudit === true && disputedByShard.size > 0;

  const getChangedFilesSince = async (prevTree?: string): Promise<ReadonlySet<string>> => {
    if (!prevTree || prevTree === treeOid) return new Set<string>();
    let files = changedFilesCache.get(prevTree);
    if (!files) {
      files = new Set((await ctx.gitRepo.diffTrees(prevTree, treeOid)).map((d) => normalizeRelPath(d.path)));
      changedFilesCache.set(prevTree, files);
    }
    return files;
  };

  const getChangedDiffInfoSince = async (prevTree?: string): Promise<ChangedDiffInfo | undefined> => {
    if (!prevTree || prevTree === treeOid) return undefined;
    if (diffInfoCache.has(prevTree)) return diffInfoCache.get(prevTree);
    const patch = await ctx.gitRepo.diffTreesPatch(prevTree, treeOid).catch(() => '');
    const info = patch ? extractChangedDiffInfo(patch) : undefined;
    diffInfoCache.set(prevTree, info);
    return info;
  };

  const planned: PlannedShard[] = await Promise.all(
    auditState.shards.map(async (shard) => {
      const state = auditState.shardStates.get(shard.id)!;
      const changedFiles = await getChangedFilesSince(state.lastAuditedTree);
      const shardDisputes = disputedByShard.get(shard.id) ?? [];
      if (disputeOnlyReaudit && shardDisputes.length === 0 && state.lastAuditedTree === treeOid && state.sweepsRun > 0) {
        return {
          shard,
          state,
          active: false,
          carryForwardFailed: !state.lastPassed,
          changedFiles,
          disputedFindings: [],
        };
      }
      const active =
        shardDisputes.length > 0
        || state.sweepsRun === 0
        || !state.lastPassed
        || didChangesInvalidateShard(shard, changedFiles, auditState.allUnitTargetPaths);
      return {
        shard,
        state,
        active,
        carryForwardFailed: false,
        changedFiles,
        disputedFindings: shardDisputes,
      };
    }),
  );

  const skippedIds = planned.filter((p) => !p.active).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit (${scopeLabel}) skipping ${skippedIds.length} untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const lease = planned.some((p) => p.active)
    ? await ctx.worktreePool.acquire(commitOid, { leaseId: `stage4-audit-${scopeLabel}-${randomUUID().slice(0, 8)}` })
    : undefined;

  try {
    const executeShard = async (planItem: PlannedShard): Promise<ShardExecutionOutcome> => {
      const { shard, state: st, active, carryForwardFailed } = planItem;
      if (!active) {
        const carriedFindings = carryForwardFailed
          ? [...st.frozenQueue.values(), ...st.activeRegressions.values()]
          : [];
        return {
          shard,
          findings: carriedFindings,
          dismissedFindingIds: [],
          checkedFiles: [...st.lastCheckedFiles],
          checkedSymbols: [...st.lastCheckedSymbols],
          evidence: makeShardEvidence(shard, {
            skippedClean: true,
            sweep: st.sweepsRun,
            phase: 'skipped-clean',
            passed: !carryForwardFailed,
            findingCount: carriedFindings.length,
            droppedUnlinkedCount: 0,
            frozenQueueSize: st.frozenQueue.size,
            ...(st.activeRegressions.size > 0 ? { activeRegressionCount: st.activeRegressions.size } : {}),
            durationMs: 0,
          }),
        };
      }

      const shardStart = Date.now();
      const nextSweep = st.sweepsRun + 1;
      const expectedPhase =
        planItem.disputedFindings.length > 0 && planItem.changedFiles.size === 0 && st.sweepsRun > 0
          ? 'strict-frozen'
          : causalPhaseForSweep(nextSweep, auditState.freezeAfterSweeps);

      return runWithSpan(
        ctx,
        {
          stage: 4,
          kind: 'stage4-audit-shard',
          ...(auditSpanId ? { parentSpanId: auditSpanId } : {}),
          ...(shard.unitId ? { unitId: shard.unitId } : {}),
          label: `Cross-unit audit shard: ${shard.label}`,
          meta: {
            scopeLabel,
            shardId: shard.id,
            shardKind: shard.kind,
            sweep: nextSweep,
            phase: expectedPhase,
            attempt,
            ...(planItem.disputedFindings.length > 0
              ? { disputedCount: planItem.disputedFindings.length }
              : {}),
          },
        },
        async () => {
          const diffInfo = nextSweep >= 2 ? await getChangedDiffInfoSince(st.lastAuditedTree) : undefined;
          const launchOutcome = await launchShardWithRetry(env, planItem, lease!.path, nextSweep);
          return evaluateShardOutput(env, planItem, nextSweep, expectedPhase, diffInfo, Date.now() - shardStart, launchOutcome);
        },
      );
    };

    // Settle all in-flight shards (closing child spans) before releasing the shared worktree lease.
    const settled = await Promise.allSettled(planned.map((item) => executeShard(item)));
    const firstRejection = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (firstRejection) throw firstRejection.reason;

    return aggregateShardOutcomes(
      env,
      settled.map((r) => (r as PromiseFulfilledResult<ShardExecutionOutcome>).value),
      Date.now() - overallStart,
    );
  } finally {
    if (lease) await lease.release();
  }
}
