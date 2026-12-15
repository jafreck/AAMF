/**
 * Stage 5 Sharded Seam Cross-Unit Audit, Per-Shard Staged Causal Freeze, and
 * Targeted Zero-Edit Dispute Adjudication.
 *
 * Deterministically partitions multi-unit workspaces into seam shards
 * (`public-boundary`, `integrator-seam`, `workspace-seam`), runs only
 * unresolved or watched-path-invalidated shards in parallel, applies a staged
 * per-shard causal freeze (`discovery` -> `relaxed-causal` -> `strict-frozen`)
 * with permanent pre-filtering of adjudicated dismissals, and adjudicates
 * architect/resolver disputes on owning shards without advancing `sweepsRun`.
 *
 * @module pipeline/stage5-audit
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import {
  Stage5DisputeAdjudicationSchema,
  type AuditorOutput,
  type OutputSchemaOverride,
  type Stage5DisputeAdjudication,
} from '../agents/index.js';
import type {
  CompilationUnitSpec,
  DisputedFinding,
  FrozenPlan,
  GateFinding,
  GateResult,
  ObligationRecord,
  RemediationFindingAttempt,
  Stage5AuditShardSnapshot,
} from '../spec/contracts.js';
import { resolveSourceAssetRole, type MigrationSpec } from '../spec/schema.js';
import {
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  auditFindingToWaiverTarget,
  enforcePositiveEvidence,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  findMatchingObligationWaiver,
  hasStrictDiffHunkProof,
  type ChangedDiffInfo,
} from '../verification/index.js';
import { MAX_FINDING_HISTORY_ENTRIES } from './remediation-batch.js';
import { matchPathToCompilationUnit } from './stage4-waves.js';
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

export const STAGE5_DISPUTE_ADJUDICATION_OUTPUT_SCHEMA: OutputSchemaOverride<Stage5DisputeAdjudication> =
  Object.freeze({
    key: 'stage5-dispute-adjudication',
    schema: Stage5DisputeAdjudicationSchema,
  });

export type Stage5AuditShardKind = 'workspace' | 'public-boundary' | 'integrator-seam' | 'workspace-seam';
export type Stage5CausalPhase = 'discovery' | 'relaxed-causal' | 'strict-frozen';

export interface Stage5CrossUnitAuditShard {
  readonly id: string;
  readonly kind: Stage5AuditShardKind;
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

export interface Stage5AuditShardState {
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

export interface Stage5CrossUnitAuditState {
  readonly freezeAfterSweeps: number;
  readonly shards: readonly Stage5CrossUnitAuditShard[];
  readonly shardStates: Map<string, Stage5AuditShardState>;
  readonly allUnitTargetPaths: readonly string[];
}

export interface ApplyStage5ShardCausalFilterInput {
  readonly shardId?: string;
  readonly sweepNumber: number;
  readonly freezeAfterSweeps: number;
  readonly findings: readonly GateFinding[];
  readonly dismissedFindingIds?: ReadonlySet<string>;
  readonly frozenQueueIds?: ReadonlySet<string>;
  readonly frozenQueue?: ReadonlyMap<string, GateFinding>;
  readonly activeRegressions?: ReadonlyMap<string, GateFinding>;
  readonly strictFrozenRegressionBudgetRemaining?: number;
  readonly changedFiles: ReadonlySet<string>;
  readonly changedDiffInfo?: ChangedDiffInfo;
}

export interface ApplyStage5ShardCausalFilterResult {
  readonly phase: Stage5CausalPhase;
  readonly retainedFindings: readonly GateFinding[];
  readonly droppedFindings: readonly GateFinding[];
  readonly droppedDismissedFindings: readonly GateFinding[];
  readonly droppedUmbrellaDriftFindings: readonly GateFinding[];
  readonly droppedBudgetExceededFindings: readonly GateFinding[];
  readonly addedToFrozenQueue: readonly GateFinding[];
  readonly addedToActiveRegressions: readonly GateFinding[];
  readonly relocatedQueuePaths: ReadonlyMap<string, string>;
}

export interface Stage5AuditShardEvidence {
  readonly id: string;
  readonly kind: Stage5AuditShardKind;
  readonly label: string;
  readonly unitId?: string;
  readonly skippedClean: boolean;
  readonly sweep: number;
  readonly phase: Stage5CausalPhase | 'skipped-clean';
  readonly passed: boolean;
  readonly findingCount: number;
  readonly droppedUnlinkedCount: number;
  readonly droppedDismissedCount?: number;
  readonly droppedUmbrellaDriftCount?: number;
  readonly droppedBudgetExceededCount?: number;
  readonly frozenQueueSize: number;
  readonly activeRegressionCount?: number;
  readonly durationMs: number;
  readonly auditorInvocationFailed?: boolean;
}

export interface RunShardedCrossUnitAuditInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly operatorOraclePassed: boolean;
  readonly attempt: number;
  readonly dismissedFindingIds?: ReadonlySet<string>;
  readonly handoffFindings?: readonly GateFinding[];
  readonly auditSpanId?: string;
}

export interface FindingShardOwner {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly state: Stage5AuditShardState;
  readonly rawFindingId: string;
  readonly finding: GateFinding;
}

export interface RunStage5DisputeAdjudicationInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly auditState: Stage5CrossUnitAuditState;
  readonly disputes: readonly DisputedFinding[];
  readonly dismissedFindingIds: Set<string>;
  readonly disputeCounts: Record<string, number>;
  readonly findingHistory: Record<string, RemediationFindingAttempt[]>;
  readonly parentSpanId?: string;
}

export interface RunStage5DisputeAdjudicationResult {
  readonly dismissedCount: number;
  readonly upheldCount: number;
  readonly errorCount: number;
  readonly adjudicatedCount: number;
  readonly synthesizedPassingAuditGate?: GateResult;
}

interface PlannedShard {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly state: Stage5AuditShardState;
  readonly active: boolean;
  readonly changedFiles: ReadonlySet<string>;
  readonly handoffFindings: readonly GateFinding[];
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
  readonly shard: Stage5CrossUnitAuditShard;
  readonly findings: readonly GateFinding[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly evidence: Stage5AuditShardEvidence;
}

function normalizeRelPath(p: string): string {
  const norm = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function isBlockingFinding(f: GateFinding): boolean {
  return f.severity === 'critical' || f.severity === 'major';
}

function causalPhaseForSweep(sweep: number, freezeAfterSweeps: number): Stage5CausalPhase {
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
  shard: Stage5CrossUnitAuditShard,
  fields: Omit<Stage5AuditShardEvidence, 'id' | 'kind' | 'label' | 'unitId'>,
): Stage5AuditShardEvidence {
  return { id: shard.id, kind: shard.kind, label: shard.label, ...(shard.unitId ? { unitId: shard.unitId } : {}), ...fields };
}

export function dismissedFindingKey(shardId: string, rawFindingId: string): string {
  return `${shardId}::${rawFindingId}`;
}

function isDismissedForShard(
  findingId: string,
  shardId: string | undefined,
  dismissedFindingIds: ReadonlySet<string> | undefined,
): boolean {
  if (!dismissedFindingIds || dismissedFindingIds.size === 0) return false;
  if (dismissedFindingIds.has(findingId)) return true;
  if (shardId && dismissedFindingIds.has(dismissedFindingKey(shardId, findingId))) return true;
  return false;
}

/**
 * Resolve effective Stage 5 cross-unit audit freeze threshold:
 * explicit `verification.auditFreezeAfterSweeps`, or `1` (<10 units) / `2` (>=10 units).
 */
export function resolveStage5AuditFreezeAfterSweeps(
  spec: MigrationSpec,
  plan?: Pick<FrozenPlan, 'units'>,
): number {
  return (
    spec.verification.auditFreezeAfterSweeps
    ?? ((plan?.units.length ?? 0) >= LARGE_WORKSPACE_UNIT_THRESHOLD ? 2 : 1)
  );
}

/**
 * Deterministically partition a workspace into seam-scoped Stage 5 cross-unit
 * audit shards (`public-boundary`, `integrator-seam`, and `workspace-seam`),
 * falling back to a single `'workspace'` shard for missing/single-unit plans.
 */
export function buildStage5CrossUnitAuditShards(
  plan: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'> | undefined,
  spec: MigrationSpec,
  routedAuditObs: readonly ObligationRecord[],
): readonly Stage5CrossUnitAuditShard[] {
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
  const shards: Stage5CrossUnitAuditShard[] = [];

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
 * across its entire `strict-frozen` phase (`Math.max(4, frozenBaselineSize)`).
 */
export function resolveStrictFrozenRegressionBudget(frozenBaselineSize: number): number {
  return Math.max(MIN_STRICT_FROZEN_REGRESSIONS_PER_SHARD, Math.max(0, frozenBaselineSize));
}

/**
 * Initialize per-shard Stage 5 cross-unit audit state for a convergence loop.
 */
export function createStage5CrossUnitAuditState(input: {
  readonly plan?: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'>;
  readonly spec: MigrationSpec;
  readonly routedAuditObs: readonly ObligationRecord[];
}): Stage5CrossUnitAuditState {
  const shards = buildStage5CrossUnitAuditShards(input.plan, input.spec, input.routedAuditObs);
  const allUnitTargetPaths = [
    ...new Set((input.plan?.units ?? []).map((u) => normalizeRelPath(u.targetPath)).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  return {
    freezeAfterSweeps: resolveStage5AuditFreezeAfterSweeps(input.spec, input.plan),
    shards,
    shardStates: new Map(
      shards.map((shard) => [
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
      ]),
    ),
    allUnitTargetPaths,
  };
}

/**
 * Serialize mutable per-shard Stage 5 cross-unit audit state for durable
 * persistence across crashes and `aamf resume`.
 */
export function serializeStage5AuditState(
  state: Stage5CrossUnitAuditState,
): Stage5AuditShardSnapshot[] {
  const snapshots: Stage5AuditShardSnapshot[] = [];
  for (const shard of state.shards) {
    const st = state.shardStates.get(shard.id);
    if (!st) continue;
    snapshots.push({
      shardId: shard.id,
      sweepsRun: st.sweepsRun,
      ...(st.lastAuditedTree !== undefined ? { lastAuditedTree: st.lastAuditedTree } : {}),
      frozenQueue: [...st.frozenQueue.values()],
      activeRegressions: [...st.activeRegressions.values()],
      strictFrozenRegressionsAdded: st.strictFrozenRegressionsAdded,
      ...(st.strictFrozenBaselineSize !== undefined
        ? { strictFrozenBaselineSize: st.strictFrozenBaselineSize }
        : {}),
      lastPassed: st.lastPassed,
      lastCheckedFiles: [...st.lastCheckedFiles],
      lastCheckedSymbols: [...st.lastCheckedSymbols],
    });
  }
  return snapshots;
}

/**
 * Hydrate persisted per-shard Stage 5 cross-unit audit snapshots back into
 * `state`, matching by `shard.id` and safely ignoring removed shard IDs.
 */
export function hydrateStage5AuditState(
  state: Stage5CrossUnitAuditState,
  snapshots: readonly Stage5AuditShardSnapshot[],
): void {
  const byId = new Map(snapshots.map((snap) => [snap.shardId, snap]));
  for (const shard of state.shards) {
    const snap = byId.get(shard.id);
    const st = state.shardStates.get(shard.id);
    if (!snap || !st) continue;
    st.sweepsRun = snap.sweepsRun;
    st.lastAuditedTree = snap.lastAuditedTree;
    st.frozenQueue.clear();
    for (const f of snap.frozenQueue) {
      st.frozenQueue.set(f.id, f);
    }
    st.activeRegressions.clear();
    for (const reg of snap.activeRegressions) {
      st.activeRegressions.set(reg.id, reg);
    }
    st.strictFrozenRegressionsAdded = snap.strictFrozenRegressionsAdded;
    st.strictFrozenBaselineSize = snap.strictFrozenBaselineSize;
    st.lastPassed = snap.lastPassed;
    st.lastCheckedFiles = [...snap.lastCheckedFiles];
    st.lastCheckedSymbols = [...snap.lastCheckedSymbols];
  }
}

/**
 * Return true iff any file in `changedFiles` falls within `shard`'s watched
 * paths or (when `shard.watchWorkspaceRoot` is true) outside all unit target paths.
 */
export function didChangesInvalidateShard(
  shard: Stage5CrossUnitAuditShard,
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
 * Route Stage 4 diff-audit handoff findings to the Stage 5 audit shard(s)
 * whose `watchedPaths` or `unitId` match the finding's paths, falling back to
 * `workspace-seam` (or `workspace`) for unmatched findings.
 */
export function partitionHandoffFindingsByShard(
  shards: readonly Stage5CrossUnitAuditShard[],
  handoffFindings: readonly GateFinding[] | undefined,
  units: readonly CompilationUnitSpec[] | undefined,
): Map<string, GateFinding[]> {
  const byShard = new Map<string, GateFinding[]>();
  for (const shard of shards) byShard.set(shard.id, []);
  if (!handoffFindings || handoffFindings.length === 0 || shards.length === 0) {
    return byShard;
  }

  const fallbackShard =
    shards.find((s) => s.id === 'workspace-seam')
    ?? shards.find((s) => s.kind === 'workspace')
    ?? shards[shards.length - 1]!;

  for (const finding of handoffFindings) {
    const rawPaths = [
      ...(finding.filePath ? [finding.filePath] : []),
      ...(finding.repairPaths ?? []),
    ]
      .map((p) => normalizeRelPath(p.replace(/:\d+(?::\d+)?$/, '').trim()))
      .filter(Boolean);
    const matchedUnitIds = new Set(
      rawPaths
        .map((p) => matchPathToCompilationUnit(p, units)?.id)
        .filter((id): id is string => Boolean(id)),
    );

    const matchedShards = shards.filter((shard) => {
      if (shard.kind === 'workspace') return true;
      if (shard.unitId && matchedUnitIds.has(shard.unitId)) return true;
      if (shard.watchedPaths.includes('*')) return false;
      return rawPaths.some((rp) => shard.watchedPaths.some((wp) => isPathInsidePrefix(rp, wp)));
    });

    const targets = matchedShards.length > 0 ? matchedShards : [fallbackShard];
    for (const target of targets) {
      byShard.get(target.id)!.push(finding);
    }
  }

  return byShard;
}

function findingDupKey(f: GateFinding): string {
  return `${f.id}\0${f.filePath ? normalizeRelPath(f.filePath) : ''}\0${f.line ?? ''}\0${f.category}`;
}

/**
 * Resolve all Stage 5 audit shards that currently own `findingId` in their
 * `frozenQueue` or `activeRegressions`. Handles direct raw IDs, cross-shard
 * deduplicated IDs (multiple owners matching the first owner's `dupKey`), and
 * shard-prefixed IDs (`${shardId}:${rawId}` or `${shardId}:${rawId}:${suffix}`).
 */
export function resolveFindingShardOwners(
  auditState: Stage5CrossUnitAuditState,
  findingId: string,
): FindingShardOwner[] {
  const owners: FindingShardOwner[] = [];
  const seenKeys = new Set<string>();
  let unprefixedDupKey: string | undefined;

  const tryAdd = (
    shard: Stage5CrossUnitAuditShard,
    state: Stage5AuditShardState,
    rawId: string,
    isUnprefixed: boolean,
  ): void => {
    const finding = state.frozenQueue.get(rawId) ?? state.activeRegressions.get(rawId);
    if (!finding) return;
    if (isUnprefixed) {
      const dupKey = findingDupKey(finding);
      if (unprefixedDupKey === undefined) {
        unprefixedDupKey = dupKey;
      } else if (dupKey !== unprefixedDupKey) {
        return;
      }
    }
    const key = dismissedFindingKey(shard.id, rawId);
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    owners.push({ shard, state, rawFindingId: rawId, finding });
  };

  for (const shard of auditState.shards) {
    const st = auditState.shardStates.get(shard.id);
    if (!st) continue;
    tryAdd(shard, st, findingId, true);

    const prefix = `${shard.id}:`;
    if (findingId.startsWith(prefix)) {
      const stripped = findingId.slice(prefix.length);
      tryAdd(shard, st, stripped, false);
      const suffixStripped = stripped.replace(/:\d+$/, '');
      if (suffixStripped !== stripped) {
        tryAdd(shard, st, suffixStripped, false);
      }
    }
  }

  return owners;
}

/**
 * Pure per-shard staged causal filter with pre-filtering of permanently
 * dismissed adjudicated findings (`dismissedFindingIds`):
 * - Any finding in `dismissedFindingIds` is immediately dropped before phase logic.
 * - Sweep 1 (`discovery`): retain all non-dismissed findings; blocking establish `F_0`.
 * - Sweep `2..freezeAfterSweeps` (`relaxed-causal`): retain `F_0` + causally-linked
 *   regressions + brand-new blocking findings in `STRUCTURAL_BLOCKING_AUDIT_CATEGORIES`.
 * - Sweep `> freezeAfterSweeps` (`strict-frozen`): `F_0` never grows. Retain only
 *   unresolved `F_0` (guarded against umbrella ID drift), already-admitted
 *   `activeRegressions`, and newly diff-hunk-proven regressions up to the shard's
 *   bounded `strictFrozenRegressionBudgetRemaining`.
 */
export function applyStage5ShardCausalFilter(
  input: ApplyStage5ShardCausalFilterInput,
): ApplyStage5ShardCausalFilterResult {
  const {
    shardId,
    sweepNumber,
    freezeAfterSweeps,
    findings,
    dismissedFindingIds,
    frozenQueueIds,
    frozenQueue,
    activeRegressions,
    strictFrozenRegressionBudgetRemaining,
    changedFiles,
    changedDiffInfo,
  } = input;

  const droppedDismissedFindings: GateFinding[] = [];
  const activeFindings: GateFinding[] = [];
  for (const f of findings) {
    if (isDismissedForShard(f.id, shardId, dismissedFindingIds)) {
      droppedDismissedFindings.push(f);
    } else {
      activeFindings.push(f);
    }
  }

  if (sweepNumber <= 1) {
    return {
      phase: 'discovery',
      retainedFindings: [...activeFindings],
      droppedFindings: [...droppedDismissedFindings],
      droppedDismissedFindings,
      droppedUmbrellaDriftFindings: [],
      droppedBudgetExceededFindings: [],
      addedToFrozenQueue: activeFindings.filter(isBlockingFinding),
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
      activeFindings,
      effectiveFrozenIds,
      changedFiles,
      changedDiffInfo?.changedSymbols ?? EMPTY_STRING_SET,
      changedDiffInfo?.changedLinesByFile,
    );
    const retainedFindings = [...causal.retainedFindings];
    const droppedFindings: GateFinding[] = [...droppedDismissedFindings];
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
      droppedDismissedFindings,
      droppedUmbrellaDriftFindings: [],
      droppedBudgetExceededFindings: [],
      addedToFrozenQueue: retainedFindings.filter((f) => isBlockingFinding(f) && !effectiveFrozenIds.has(f.id)),
      addedToActiveRegressions: [],
      relocatedQueuePaths: EMPTY_STRING_MAP,
    };
  }

  const knownIds = new Set<string>([
    ...effectiveFrozenIds,
    ...(activeRegressions?.keys() ?? []),
  ]);
  const causallyLinked = new Set(
    filterCausalReauditFindings(
      activeFindings,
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

  const budget = Math.max(0, strictFrozenRegressionBudgetRemaining ?? Number.POSITIVE_INFINITY);
  const admittedNewIds = new Set<string>();
  const newBlockingCandidates = activeFindings
    .filter((f) => !knownIds.has(f.id) && isBlockingFinding(f) && isStrictDiffProven(f))
    .sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]);
  for (const candidate of newBlockingCandidates) {
    if (admittedNewIds.size >= budget) break;
    admittedNewIds.add(candidate.id);
  }

  const retainedFindings: GateFinding[] = [];
  const droppedFindings: GateFinding[] = [...droppedDismissedFindings];
  const droppedUmbrellaDriftFindings: GateFinding[] = [];
  const droppedBudgetExceededFindings: GateFinding[] = [];
  const addedToActiveRegressions: GateFinding[] = [];
  const relocatedQueuePaths = new Map<string, string>();
  const recordedNewIds = new Set<string>();

  for (const finding of activeFindings) {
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
    droppedDismissedFindings,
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
 * Assemble prompt `extraSections` for a single Stage 5 cross-unit audit shard.
 */
export function buildStage5AuditShardPromptSections(input: {
  readonly shard: Stage5CrossUnitAuditShard;
  readonly treeOid: string;
  readonly sweepNumber: number;
  readonly freezeAfterSweeps: number;
  readonly operatorOraclePassed: boolean;
  readonly unresolvedFrozenFindings: readonly GateFinding[];
  readonly unresolvedActiveRegressions?: readonly GateFinding[];
  readonly strictFrozenRegressionBudgetRemaining?: number;
  readonly changedFiles: ReadonlySet<string>;
  readonly handoffFindings?: readonly GateFinding[];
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
    handoffFindings,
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
      'Do NOT duplicate external oracle checks or demand in-crate copies of external oracle harnesses; focus strictly on cross-unit seams, public boundary completeness, build-profile feature flags, deliverable assets, and routed obligations.',
    ].join('\n');
  }

  if (sweepNumber <= 1 && handoffFindings && handoffFindings.length > 0) {
    sections['Stage 4 Diff-Audit Handoff Findings'] = [
      'Stage 4 incremental diff-scoped parity audits flagged the following blocking finding(s) on oracle-fixing edits before `safe/oracle` was certified. Verify whether each finding still exists on this tree and report any that remain unresolved:',
      ...handoffFindings.map(formatQueuedFindingLine),
    ].join('\n');
  }

  if (sweepNumber >= 2) {
    const isStrict = sweepNumber > freezeAfterSweeps;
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
 * Select only genuinely open, shard-relevant obligations for a Stage 5
 * cross-unit audit shard.
 */
export function selectStage5AuditShardObligations(
  allObligations: readonly ObligationRecord[],
  shard: Stage5CrossUnitAuditShard,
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
  const { shard, state: st, changedFiles, handoffFindings } = planItem;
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
  const shardObligations = selectStage5AuditShardObligations(
    ctx.obligationLedger.list(),
    shard,
    operatorOraclePassed,
  );
  let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;

  for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
    if (ctx.signal?.aborted) {
      throw new Error(`Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) cancelled`);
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
        extraSections: buildStage5AuditShardPromptSections({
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
          ...(handoffFindings.length > 0 ? { handoffFindings } : {}),
          ...(retryFeedback ? { retryFeedback } : {}),
        }),
      },
    });

    ctx.progress.notify();
    launched = await ctx.launcher.launch({
      role: 'auditor',
      stage: 'stage5',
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
        `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) cancelled: ${launched.error}`,
      );
    }
    if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
    ctx.logger.warn(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) attempt ${attempt} returned ${launched.errorKind} error (${launched.error}); retrying shard once`,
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
  expectedPhase: Stage5CausalPhase,
  diffInfo: ChangedDiffInfo | undefined,
  shardDurationMs: number,
  outcome: ShardLaunchOutcome,
): ShardExecutionOutcome {
  const { ctx, auditState, gateName, scopeLabel, treeOid, dismissedFindingIds } = env;
  const { shard, state: st, changedFiles } = planItem;
  const { effectiveOutput, errorMessage } = outcome;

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
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}) waived ${waivedCount} finding(s) via policy.waivers`,
    );
  }

  const strictFrozenBudget = resolveStrictFrozenRegressionBudget(
    st.strictFrozenBaselineSize ?? st.frozenQueue.size,
  );
  const strictFrozenBudgetRemaining = Math.max(0, strictFrozenBudget - st.strictFrozenRegressionsAdded);

  const filtered = applyStage5ShardCausalFilter({
    shardId: shard.id,
    sweepNumber: nextSweep,
    freezeAfterSweeps: auditState.freezeAfterSweeps,
    findings: unwaivedFindings,
    dismissedFindingIds,
    frozenQueue: st.frozenQueue,
    activeRegressions: st.activeRegressions,
    strictFrozenRegressionBudgetRemaining: strictFrozenBudgetRemaining,
    changedFiles,
    changedDiffInfo: diffInfo,
  });

  if (filtered.droppedDismissedFindings.length > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}) pre-filtered ${filtered.droppedDismissedFindings.length} previously dismissed finding(s): ${filtered.droppedDismissedFindings.map((f) => f.id).join(', ')}`,
    );
  }
  if (filtered.droppedUmbrellaDriftFindings.length > 0) {
    const driftDetails = filtered.droppedUmbrellaDriftFindings
      .map((f) => {
        const orig = st.frozenQueue.get(f.id) ?? st.activeRegressions.get(f.id);
        return `${f.id} (${orig?.filePath ?? '?'} -> ${f.filePath ?? '?'})`;
      })
      .join(', ');
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) dropped ${filtered.droppedUmbrellaDriftFindings.length} umbrella-drifted queued finding(s): ${driftDetails}`,
    );
  }
  if (filtered.droppedBudgetExceededFindings.length > 0) {
    const usedAfter = st.strictFrozenRegressionsAdded + filtered.addedToActiveRegressions.length;
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) dropped ${filtered.droppedBudgetExceededFindings.length} new regression(s) after exhausting strict-frozen regression budget (${usedAfter}/${strictFrozenBudget}): ${filtered.droppedBudgetExceededFindings.map((f) => f.id).join(', ')}`,
    );
  }
  const excludedSpecialDrops = new Set<GateFinding>([
    ...filtered.droppedDismissedFindings,
    ...filtered.droppedUmbrellaDriftFindings,
    ...filtered.droppedBudgetExceededFindings,
  ]);
  const otherDropped = filtered.droppedFindings.filter((f) => !excludedSpecialDrops.has(f));
  if (otherDropped.length > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) mechanically dropped ${otherDropped.length} unlinked finding(s): ${otherDropped.map((f) => f.id).join(', ')}`,
    );
  }

  const blockingRetained = filtered.retainedFindings.filter(isBlockingFinding);
  const passedBeforeEvidence =
    rawShardGate.findings.length === 0 ? rawShardGate.passed : blockingRetained.length === 0;

  let checkedFiles = readStringArrayEvidence(rawShardGate.evidence, 'checkedFiles');
  const checkedSymbols = readStringArrayEvidence(rawShardGate.evidence, 'checkedSymbols');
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

  if (!enforcedShard.findings.some((f) => f.id.startsWith('positive-evidence:'))) {
    st.sweepsRun = nextSweep;
    st.lastAuditedTree = treeOid;
    if (filtered.phase === 'strict-frozen' && st.strictFrozenBaselineSize === undefined) {
      st.strictFrozenBaselineSize = st.frozenQueue.size;
    }
    for (const added of filtered.addedToFrozenQueue) {
      if (!st.frozenQueue.has(added.id)) st.frozenQueue.set(added.id, added);
    }
    for (const reg of filtered.addedToActiveRegressions) {
      if (!st.activeRegressions.has(reg.id) && !st.frozenQueue.has(reg.id)) {
        st.activeRegressions.set(reg.id, reg);
        st.strictFrozenRegressionsAdded += 1;
      }
    }
    for (const [id, newPath] of filtered.relocatedQueuePaths) {
      const f0 = st.frozenQueue.get(id);
      if (f0) st.frozenQueue.set(id, { ...f0, filePath: newPath });
      const reg = st.activeRegressions.get(id);
      if (reg) st.activeRegressions.set(id, { ...reg, filePath: newPath });
    }
    const stillBlockingIds = new Set(enforcedShard.findings.filter(isBlockingFinding).map((f) => f.id));
    for (const fid of [...st.frozenQueue.keys()]) {
      if (!stillBlockingIds.has(fid)) st.frozenQueue.delete(fid);
    }
    for (const rid of [...st.activeRegressions.keys()]) {
      if (!stillBlockingIds.has(rid)) st.activeRegressions.delete(rid);
    }
    st.lastPassed = enforcedShard.passed;
    st.lastCheckedFiles = checkedFiles;
    st.lastCheckedSymbols = checkedSymbols;
  } else {
    st.lastPassed = false;
  }

  return {
    shard,
    findings: enforcedShard.findings,
    checkedFiles,
    checkedSymbols,
    evidence: makeShardEvidence(shard, {
      skippedClean: false,
      sweep: nextSweep,
      phase: filtered.phase,
      passed: enforcedShard.passed,
      findingCount: enforcedShard.findings.length,
      droppedUnlinkedCount: filtered.droppedFindings.length,
      ...(filtered.droppedDismissedFindings.length > 0
        ? { droppedDismissedCount: filtered.droppedDismissedFindings.length }
        : {}),
      ...(filtered.droppedUmbrellaDriftFindings.length > 0
        ? { droppedUmbrellaDriftCount: filtered.droppedUmbrellaDriftFindings.length }
        : {}),
      ...(filtered.droppedBudgetExceededFindings.length > 0
        ? { droppedBudgetExceededCount: filtered.droppedBudgetExceededFindings.length }
        : {}),
      frozenQueueSize: st.frozenQueue.size,
      ...(st.activeRegressions.size > 0 ? { activeRegressionCount: st.activeRegressions.size } : {}),
      durationMs: shardDurationMs,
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
  const dedupIndex = new Map<string, number>();
  const usedIds = new Set<string>();
  const checkedFilesSet = new Set<string>();
  const checkedSymbolsSet = new Set<string>();
  let anyInvocationFailed = false;
  let allPassed = true;

  for (const outcome of outcomes) {
    if (!outcome.evidence.passed) allPassed = false;
    if (outcome.evidence.auditorInvocationFailed) anyInvocationFailed = true;
    for (const f of outcome.findings) {
      const dupKey = findingDupKey(f);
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
      aggregatedFindings.push(finalId === f.id ? f : { ...f, id: finalId });
    }
    for (const cf of outcome.checkedFiles) checkedFilesSet.add(cf);
    for (const cs of outcome.checkedSymbols) checkedSymbolsSet.add(cs);
  }

  const activeCount = outcomes.filter((o) => !o.evidence.skippedClean).length;
  const passed = allPassed && !anyInvocationFailed;
  const totalDismissed = outcomes.reduce((sum, o) => sum + (o.evidence.droppedDismissedCount ?? 0), 0);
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
        ...(totalDismissed > 0 ? { droppedDismissedCount: totalDismissed } : {}),
        ...(totalUmbrellaDrift > 0 ? { droppedUmbrellaDriftCount: totalUmbrellaDrift } : {}),
        ...(totalBudgetExceeded > 0 ? { droppedBudgetExceededCount: totalBudgetExceeded } : {}),
        shards: outcomes.map((o) => o.evidence),
        ...(anyInvocationFailed ? { auditorInvocationFailed: true } : {}),
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers: ctx.spec.policy.waivers },
  );
}

/**
 * Execute all active Stage 5 cross-unit audit shards in parallel, apply
 * per-shard staged causal freeze filtering (with permanent pre-filtering of
 * dismissed findings), and fan-in deterministically into ONE aggregated
 * `${scopeLabel}-cross-unit-audit` `GateResult`.
 */
export async function runShardedCrossUnitAudit(
  input: RunShardedCrossUnitAuditInput,
): Promise<GateResult> {
  const { ctx, commitOid, treeOid, scopeLabel, auditState, attempt, auditSpanId } = input;
  const env: ShardRunContext = { ...input, gateName: `${scopeLabel}-cross-unit-audit`, generation: ctx.getGeneration() };
  const overallStart = Date.now();
  const changedFilesCache = new Map<string, ReadonlySet<string>>();
  const diffInfoCache = new Map<string, ChangedDiffInfo | undefined>();
  const handoffByShard = partitionHandoffFindingsByShard(
    auditState.shards,
    input.handoffFindings,
    ctx.frozenPlan?.units,
  );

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
      const active =
        state.sweepsRun === 0
        || !state.lastPassed
        || didChangesInvalidateShard(shard, changedFiles, auditState.allUnitTargetPaths);
      return {
        shard,
        state,
        active,
        changedFiles,
        handoffFindings: state.sweepsRun === 0 ? (handoffByShard.get(shard.id) ?? []) : [],
      };
    }),
  );

  const skippedIds = planned.filter((p) => !p.active).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 5 cross-unit audit (${scopeLabel}) skipping ${skippedIds.length} clean untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const lease = planned.some((p) => p.active)
    ? await ctx.worktreePool.acquire(commitOid, { leaseId: `stage5-audit-${scopeLabel}-${randomUUID().slice(0, 8)}` })
    : undefined;

  try {
    const executeShard = async (planItem: PlannedShard): Promise<ShardExecutionOutcome> => {
      const { shard, state: st, active } = planItem;
      if (!active) {
        return {
          shard,
          findings: [],
          checkedFiles: [...st.lastCheckedFiles],
          checkedSymbols: [...st.lastCheckedSymbols],
          evidence: makeShardEvidence(shard, {
            skippedClean: true,
            sweep: st.sweepsRun,
            phase: 'skipped-clean',
            passed: true,
            findingCount: 0,
            droppedUnlinkedCount: 0,
            frozenQueueSize: st.frozenQueue.size,
            durationMs: 0,
          }),
        };
      }

      const shardStart = Date.now();
      const nextSweep = st.sweepsRun + 1;
      const expectedPhase = causalPhaseForSweep(nextSweep, auditState.freezeAfterSweeps);

      return runWithSpan(
        ctx,
        {
          stage: 5,
          kind: 'stage5-audit-shard',
          ...(auditSpanId ? { parentSpanId: auditSpanId } : {}),
          ...(shard.unitId ? { unitId: shard.unitId } : {}),
          label: `Cross-unit audit shard: ${shard.label}`,
          meta: { scopeLabel, shardId: shard.id, shardKind: shard.kind, sweep: nextSweep, phase: expectedPhase, attempt },
        },
        async () => {
          const diffInfo = nextSweep >= 2 ? await getChangedDiffInfoSince(st.lastAuditedTree) : undefined;
          const launchOutcome = await launchShardWithRetry(env, planItem, lease!.path, nextSweep);
          return evaluateShardOutput(env, planItem, nextSweep, expectedPhase, diffInfo, Date.now() - shardStart, launchOutcome);
        },
      );
    };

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

// ─── Stage 5 Targeted Zero-Edit Dispute Adjudication ─────────────────────────

interface ShardDisputeItem {
  readonly dispute: DisputedFinding;
  readonly rawFindingId: string;
  readonly finding: GateFinding;
}

/**
 * Run targeted, strictly read-only Stage 5 Dispute Adjudication on ONLY the
 * owning shard(s) for each disputed finding.
 *
 * Never mutates `sweepsRun` or causal phase. Retries once on retryable errors,
 * fails closed on unrecovered errors or omitted verdicts (still incrementing
 * `disputeCounts` to guarantee termination), and synthesizes a passing
 * `${scopeLabel}-cross-unit-audit` `GateResult` if dismissals clear every shard.
 */
export async function runStage5DisputeAdjudication(
  input: RunStage5DisputeAdjudicationInput,
): Promise<RunStage5DisputeAdjudicationResult> {
  const {
    ctx,
    commitOid,
    treeOid,
    scopeLabel,
    round,
    auditState,
    disputes,
    dismissedFindingIds,
    disputeCounts,
    findingHistory,
    parentSpanId,
  } = input;

  if (disputes.length === 0) {
    return { dismissedCount: 0, upheldCount: 0, errorCount: 0, adjudicatedCount: 0 };
  }

  const itemsByShard = new Map<
    string,
    { shard: Stage5CrossUnitAuditShard; state: Stage5AuditShardState; items: ShardDisputeItem[] }
  >();

  for (const dispute of disputes) {
    const owners = resolveFindingShardOwners(auditState, dispute.findingId);
    for (const owner of owners) {
      let bucket = itemsByShard.get(owner.shard.id);
      if (!bucket) {
        bucket = { shard: owner.shard, state: owner.state, items: [] };
        itemsByShard.set(owner.shard.id, bucket);
      }
      if (!bucket.items.some((item) => item.rawFindingId === owner.rawFindingId)) {
        bucket.items.push({
          dispute,
          rawFindingId: owner.rawFindingId,
          finding: owner.finding,
        });
      }
    }
  }

  if (itemsByShard.size === 0) {
    return { dismissedCount: 0, upheldCount: 0, errorCount: 0, adjudicatedCount: 0 };
  }

  return runWithSpan(
    ctx,
    {
      stage: 5,
      kind: 'stage5-dispute',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Stage 5 dispute adjudication (${scopeLabel}, round ${round})`,
      meta: {
        scopeLabel,
        round,
        disputeCount: disputes.length,
        shardCount: itemsByShard.size,
      },
    },
    async () => {
      const generation = ctx.getGeneration();
      const overallStart = Date.now();
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage5-dispute-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
      });

      let dismissedCount = 0;
      let upheldCount = 0;
      let errorCount = 0;
      let adjudicatedCount = 0;
      const adjudicatedDismissals: Array<{ shardId: string; findingId: string; rationale: string }> = [];
      const incrementedDisputeKeys = new Set<string>();

      const bumpDisputeCount = (disputeFindingId: string): void => {
        if (!incrementedDisputeKeys.has(disputeFindingId)) {
          incrementedDisputeKeys.add(disputeFindingId);
          disputeCounts[disputeFindingId] = (disputeCounts[disputeFindingId] ?? 0) + 1;
        }
      };

      const appendHistory = (
        disputeFindingId: string,
        outcome: 'dispute-upheld' | 'dispute-error',
        summary: string,
        failureReason?: string,
      ): void => {
        const entry: RemediationFindingAttempt = {
          round,
          workPackageId: 'dispute-adjudication',
          outcome,
          summary,
          modifiedFiles: [],
          ...(failureReason ? { failureReason } : {}),
        };
        const prev = findingHistory[disputeFindingId] ?? [];
        findingHistory[disputeFindingId] = [...prev, entry].slice(-MAX_FINDING_HISTORY_ENTRIES);
      };

      try {
        for (const { shard, state: st, items } of itemsByShard.values()) {
          const workspaceUnit = shard.unitId ? undefined : buildStage4WorkspaceUnitPrefix(ctx);
          const disputeBlocks = items.map(({ dispute, rawFindingId, finding }) => {
            const loc = finding.filePath
              ? ` (${finding.filePath}${finding.line !== undefined ? `:${finding.line}` : ''})`
              : '';
            const cited =
              dispute.citedFiles.length > 0
                ? dispute.citedFiles.map((p) => `\`${p}\``).join(', ')
                : 'none';
            return [
              `#### Finding \`${rawFindingId}\`${dispute.findingId !== rawFindingId ? ` (aggregated ID: \`${dispute.findingId}\`)` : ''}`,
              `- Original finding [${finding.severity}/${finding.category}]${loc}: ${finding.message}`,
              ...(finding.suggestedFix ? [`- Original suggestedFix: ${finding.suggestedFix}`] : []),
              `- Dispute reason: \`${dispute.reason}\``,
              `- Dispute evidence: ${dispute.evidence}`,
              `- Cited files: ${cited}`,
            ].join('\n');
          });

          let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor', Stage5DisputeAdjudication>>> | undefined;

          for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
            if (ctx.signal?.aborted) {
              throw new Error(`Stage 5 dispute adjudication (${scopeLabel}, shard "${shard.id}") cancelled`);
            }
            const extraSections: Record<string, string> = {
              'Stage 5 Dispute Adjudication Scope': [
                `You are adjudicating ${items.length} disputed audit finding(s) for shard \`${shard.label}\` on exact tree \`${treeOid}\`.`,
                'Inspect every cited file, symbol, upstream source mapping, and active migration policy objectively.',
                'For EACH disputed finding ID listed below, return one verdict in `verdicts`:',
                '- `decision: "dismissed"` ONLY if the evidence proves the finding is already fixed, factually false, verified against upstream source parity, out of scope, or contradicts active policy.',
                '- `decision: "upheld"` if the defect genuinely persists on this tree; explain concretely in `rationale` what remains wrong so the resolver fixes it cleanly.',
                'Do NOT report new findings during dispute adjudication. Always include non-empty `coverage` (`checkedFiles` / `checkedSymbols`).',
              ].join('\n'),
              'Disputed Findings to Adjudicate': disputeBlocks.join('\n\n'),
            };
            if (retry > 0 && launched && !launched.ok) {
              extraSections['Previous Adjudication Attempt Feedback'] =
                `Previous adjudication attempt failed (${launched.error}). Return a schema-valid \`aamf-json\` block with non-empty \`coverage\` and a verdict for every listed finding ID.`;
            }

            const prompt = await ctx.promptAssembler.assemble({
              role: 'auditor',
              ...(shard.unitId ? { unitId: shard.unitId } : workspaceUnit ? { unit: workspaceUnit } : {}),
              outputSchema: STAGE5_DISPUTE_ADJUDICATION_OUTPUT_SCHEMA,
              taskContext: { extraSections },
            });

            ctx.progress.notify();
            launched = await ctx.launcher.launch({
              role: 'auditor',
              stage: 'stage5',
              generation,
              ...(shard.unitId ? { unitId: shard.unitId } : {}),
              taskId: `stage5-dispute-${shard.id}-r${round}`,
              prompt,
              cwd: lease.path,
              readOnlyDirs: [lease.path, ctx.spec.source.path],
              attempt: round + retry,
              mcpServers: ctx.getMcpServers(),
              signal: ctx.signal,
              outputSchema: STAGE5_DISPUTE_ADJUDICATION_OUTPUT_SCHEMA,
            });

            if (launched.ok) break;
            if (launched.errorKind === 'cancelled' || ctx.signal?.aborted) {
              throw new Error(
                `Stage 5 dispute adjudication (${scopeLabel}, shard "${shard.id}") cancelled: ${launched.error}`,
              );
            }
            if (!RETRYABLE_ERROR_KINDS.has(launched.errorKind) || retry >= MAX_SHARD_RETRIES) break;
            ctx.logger.warn(
              `Stage 5 dispute adjudication shard "${shard.id}" (${scopeLabel}) returned ${launched.errorKind} (${launched.error}); retrying once`,
            );
          }

          if (!launched || !launched.ok) {
            const errMsg = launched && !launched.ok ? launched.error : 'Adjudication returned no output';
            ctx.logger.warn(
              `Stage 5 dispute adjudication shard "${shard.id}" (${scopeLabel}) failed closed (${errMsg}); keeping ${items.length} disputed finding(s) open`,
            );
            for (const { dispute } of items) {
              bumpDisputeCount(dispute.findingId);
              appendHistory(
                dispute.findingId,
                'dispute-error',
                `Dispute adjudication failed closed: ${errMsg}`,
                errMsg,
              );
              errorCount += 1;
              adjudicatedCount += 1;
            }
            continue;
          }

          const output = launched.output;
          const verdictById = new Map(output.verdicts.map((v) => [v.findingId.trim(), v]));
          const mergedCheckedFiles = [...new Set([...st.lastCheckedFiles, ...output.coverage.checkedFiles])];
          const mergedCheckedSymbols = [...new Set([...st.lastCheckedSymbols, ...output.coverage.checkedSymbols])];
          st.lastCheckedFiles = mergedCheckedFiles;
          st.lastCheckedSymbols = mergedCheckedSymbols;

          for (const { dispute, rawFindingId } of items) {
            bumpDisputeCount(dispute.findingId);
            adjudicatedCount += 1;
            const verdict = verdictById.get(rawFindingId) ?? verdictById.get(dispute.findingId);
            if (!verdict) {
              const errMsg = `Auditor omitted verdict for disputed finding ${rawFindingId}`;
              appendHistory(
                dispute.findingId,
                'dispute-error',
                errMsg,
                errMsg,
              );
              errorCount += 1;
              continue;
            }

            if (verdict.decision === 'dismissed') {
              dismissedFindingIds.add(dismissedFindingKey(shard.id, rawFindingId));
              st.frozenQueue.delete(rawFindingId);
              st.activeRegressions.delete(rawFindingId);
              dismissedCount += 1;
              adjudicatedDismissals.push({
                shardId: shard.id,
                findingId: rawFindingId,
                rationale: verdict.rationale,
              });
              ctx.logger.info(
                `Stage 5 dispute adjudication (${scopeLabel}): DISMISSED \`${rawFindingId}\` on shard "${shard.id}" — ${verdict.rationale}`,
              );
            } else {
              appendHistory(
                dispute.findingId,
                'dispute-upheld',
                verdict.rationale,
              );
              upheldCount += 1;
              ctx.logger.info(
                `Stage 5 dispute adjudication (${scopeLabel}): UPHELD \`${rawFindingId}\` on shard "${shard.id}" — ${verdict.rationale}`,
              );
            }
          }

          if (
            st.lastAuditedTree === treeOid
            && st.frozenQueue.size === 0
            && st.activeRegressions.size === 0
            && st.sweepsRun > 0
          ) {
            st.lastPassed = true;
          }
        }

        // If adjudication caused ALL shards to pass on `treeOid`, synthesize a
        // passing cross-unit audit GateResult carrying forward positive evidence.
        let synthesizedPassingAuditGate: GateResult | undefined;
        const allShardsPassed =
          dismissedCount > 0
          && auditState.shards.length > 0
          && auditState.shards.every((shard) => {
            const st = auditState.shardStates.get(shard.id);
            return (
              st !== undefined
              && st.sweepsRun > 0
              && st.lastPassed
              && st.lastAuditedTree === treeOid
            );
          });

        if (allShardsPassed) {
          const checkedFiles = new Set<string>();
          const checkedSymbols = new Set<string>();
          const shardEvidences: Stage5AuditShardEvidence[] = [];
          for (const shard of auditState.shards) {
            const st = auditState.shardStates.get(shard.id)!;
            for (const f of st.lastCheckedFiles) checkedFiles.add(f);
            for (const s of st.lastCheckedSymbols) checkedSymbols.add(s);
            shardEvidences.push(
              makeShardEvidence(shard, {
                skippedClean: false,
                sweep: st.sweepsRun,
                phase: causalPhaseForSweep(st.sweepsRun, auditState.freezeAfterSweeps),
                passed: true,
                findingCount: 0,
                droppedUnlinkedCount: 0,
                frozenQueueSize: 0,
                durationMs: 0,
              }),
            );
          }
          synthesizedPassingAuditGate = enforcePositiveEvidence(
            {
              gateName: `${scopeLabel}-cross-unit-audit`,
              tier: 3,
              passed: true,
              treeOid,
              durationMs: Date.now() - overallStart,
              findings: [],
              evidence: {
                gateKind: 'semantic-audit',
                status: 'passed',
                checkedFiles: [...checkedFiles],
                checkedSymbols: [...checkedSymbols],
                freezeAfterSweeps: auditState.freezeAfterSweeps,
                adjudicatedDismissals,
                shards: shardEvidences,
              },
            },
            {
              expectedTreeOid: treeOid,
              gateKind: 'semantic-audit',
              waivers: ctx.spec.policy.waivers,
            },
          );
        }

        return {
          dismissedCount,
          upheldCount,
          errorCount,
          adjudicatedCount,
          ...(synthesizedPassingAuditGate ? { synthesizedPassingAuditGate } : {}),
        };
      } finally {
        await lease.release();
      }
    },
  );
}
