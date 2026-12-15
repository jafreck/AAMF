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
import type { LanguagePackMetadata } from '../languages/types.js';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  GateFinding,
  GateResult,
  ObligationRecord,
  Stage4AuditShardSnapshot,
} from '../spec/contracts.js';
import { resolveSourceAssetRole, type MigrationSpec } from '../spec/schema.js';
import {
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  auditFindingToWaiverTarget,
  detectProductionDiffHardRisk,
  enforcePositiveEvidence,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  findMatchingObligationWaiver,
  hasStrictDiffHunkProof,
  isTestFilePath,
  type ChangedDiffInfo,
} from '../verification/index.js';
import type { TreeDiffEntry } from '../workspace/index.js';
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
const MAX_SOURCE_FILES_PER_UNIT = 20;
const MAX_TOTAL_SOURCE_FILES = 40;
const MAX_BOUNDARY_CONTRACTS = 10;
const MAX_DIFF_AUDIT_FILES_LISTED = 40;
const MAX_DIFF_AUDIT_PATCH_CHARS = 16_000;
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
}

interface PlannedShard {
  readonly shard: Stage4CrossUnitAuditShard;
  readonly state: Stage4AuditShardState;
  readonly active: boolean;
  readonly changedFiles: ReadonlySet<string>;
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
 * Initialize per-shard Stage 4 cross-unit audit state for a single convergence loop.
 */
export function createStage4CrossUnitAuditState(input: {
  readonly plan?: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'>;
  readonly spec: MigrationSpec;
  readonly routedAuditObs: readonly ObligationRecord[];
}): Stage4CrossUnitAuditState {
  const shards = buildStage4CrossUnitAuditShards(input.plan, input.spec, input.routedAuditObs);
  const allUnitTargetPaths = [
    ...new Set((input.plan?.units ?? []).map((u) => normalizeRelPath(u.targetPath)).filter(Boolean)),
  ].sort((a, b) => a.localeCompare(b));
  return {
    freezeAfterSweeps: resolveStage4AuditFreezeAfterSweeps(input.spec, input.plan),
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
 * Serialize mutable per-shard Stage 4 cross-unit audit state for durable
 * persistence across crashes and `aamf resume`.
 */
export function serializeStage4AuditState(
  state: Stage4CrossUnitAuditState,
): Stage4AuditShardSnapshot[] {
  const snapshots: Stage4AuditShardSnapshot[] = [];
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
 * Hydrate persisted per-shard Stage 4 cross-unit audit snapshots back into
 * `state`, matching by `shard.id` and safely ignoring removed shard IDs.
 */
export function hydrateStage4AuditState(
  state: Stage4CrossUnitAuditState,
  snapshots: readonly Stage4AuditShardSnapshot[],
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
  const { shard, state: st, changedFiles } = planItem;
  const { effectiveOutput, errorMessage } = outcome;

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
      `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) waived ${waivedCount} finding(s) via policy.waivers`,
    );
  }

  const strictFrozenBudget = resolveStrictFrozenRegressionBudget(
    st.strictFrozenBaselineSize ?? st.frozenQueue.size,
  );
  const strictFrozenBudgetRemaining = Math.max(0, strictFrozenBudget - st.strictFrozenRegressionsAdded);

  const filtered = applyStage4ShardCausalFilter({
    sweepNumber: nextSweep,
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

  if (!enforcedShard.findings.some((f) => f.id.startsWith('positive-evidence:'))) {
    st.sweepsRun = nextSweep;
    st.lastAuditedTree = treeOid;
    if (filtered.phase === 'strict-frozen' && st.strictFrozenBaselineSize === undefined) {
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
      aggregatedFindings.push(finalId === f.id ? f : { ...f, id: finalId });
    }
    for (const cf of outcome.checkedFiles) checkedFilesSet.add(cf);
    for (const cs of outcome.checkedSymbols) checkedSymbolsSet.add(cs);
  }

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
        ...(anyInvocationFailed ? { auditorInvocationFailed: true } : {}),
      },
    },
    { expectedTreeOid: treeOid, gateKind: 'semantic-audit', waivers: ctx.spec.policy.waivers },
  );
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
      return { shard, state, active, changedFiles };
    }),
  );

  const skippedIds = planned.filter((p) => !p.active).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit (${scopeLabel}) skipping ${skippedIds.length} clean untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const lease = planned.some((p) => p.active)
    ? await ctx.worktreePool.acquire(commitOid, { leaseId: `stage4-audit-${scopeLabel}-${randomUUID().slice(0, 8)}` })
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
          stage: 4,
          kind: 'stage4-audit-shard',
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

// ─── Stage 4 Source Grounding & Incremental Diff-Scoped Parity Audit ─────────

export interface BuildStage4SourceContextOptions {
  readonly targetUnitIds?: readonly string[];
  readonly findings?: readonly GateFinding[];
  readonly extraPaths?: readonly string[];
}

export interface Stage4DiffAuditTriggerResult {
  readonly shouldAudit: boolean;
  readonly reasons: readonly string[];
  readonly changedProductionFiles: readonly string[];
}

export interface RunStage4DiffAuditInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly changedProductionFiles: readonly string[];
  readonly triggerReasons: readonly string[];
  readonly patch: string;
  readonly parentSpanId?: string;
}

export interface RunStage4DiffAuditResult {
  readonly blockingFindings: readonly GateFinding[];
  readonly gateResult?: GateResult;
}

function cleanPathForUnitMatch(rawPath: string): string {
  return rawPath.replace(/:\d+(?::\d+)?$/, '').trim();
}

/**
 * Build a concise Markdown `'Upstream Source Context'` section mapping affected
 * Stage 4 compilation units to bounded upstream `sourceFiles` (up to 20/unit,
 * 40 total) and relevant `boundaryContracts` (up to 10), paired with explicit
 * behavioral parity preservation rules.
 */
export function buildStage4SourceContextSection(
  ctx: { readonly frozenPlan?: Pick<FrozenPlan, 'units' | 'boundaryContracts'> },
  options: BuildStage4SourceContextOptions,
): string | undefined {
  const plan = ctx.frozenPlan;
  if (!plan || plan.units.length === 0) return undefined;

  const unitById = new Map<string, CompilationUnitSpec>(plan.units.map((u) => [u.id, u]));
  const matchedUnitIds = new Set<string>();

  for (const unitId of options.targetUnitIds ?? []) {
    if (unitById.has(unitId)) matchedUnitIds.add(unitId);
  }
  const addMatchedPath = (rawPath: string): void => {
    const matched = matchPathToCompilationUnit(cleanPathForUnitMatch(rawPath), plan.units);
    if (matched) matchedUnitIds.add(matched.id);
  };
  for (const finding of options.findings ?? []) {
    if (finding.filePath) addMatchedPath(finding.filePath);
    for (const repairPath of finding.repairPaths ?? []) addMatchedPath(repairPath);
  }
  for (const extraPath of options.extraPaths ?? []) {
    addMatchedPath(extraPath);
  }

  if (matchedUnitIds.size === 0) return undefined;

  const matchedUnits = [...matchedUnitIds]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => unitById.get(id)!);

  const lines: string[] = ['Mapped upstream source files for the affected target unit(s):'];
  let remainingBudget = MAX_TOTAL_SOURCE_FILES;

  for (const unit of matchedUnits) {
    const uniqueFiles = [...new Set(unit.sourceFiles)];
    if (uniqueFiles.length === 0) {
      lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): *(no mapped source files)*`);
      continue;
    }
    const allowed = Math.min(MAX_SOURCE_FILES_PER_UNIT, remainingBudget);
    const shown = uniqueFiles.slice(0, allowed);
    remainingBudget -= shown.length;
    const omitted = uniqueFiles.length - shown.length;
    const fileList = shown.map((f) => `\`${f}\``).join(', ');
    const overflow =
      omitted > 0
        ? `${shown.length > 0 ? ', ' : ''}... (+${omitted} more; use Lore MCP to inspect)`
        : '';
    lines.push(`- \`${unit.id}\` (\`${unit.targetPath}\`): ${fileList}${overflow}`);
  }

  const relevantContracts = (plan.boundaryContracts ?? []).filter((bc) =>
    matchedUnitIds.has(bc.unitId),
  );
  if (relevantContracts.length > 0) {
    lines.push('', 'Relevant boundary contracts:');
    for (const bc of relevantContracts.slice(0, MAX_BOUNDARY_CONTRACTS)) {
      const typesSuffix = bc.sharedTypes?.length
        ? ` (shared types: ${bc.sharedTypes.join(', ')})`
        : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${typesSuffix}`);
    }
    if (relevantContracts.length > MAX_BOUNDARY_CONTRACTS) {
      lines.push(
        `- ... (+${relevantContracts.length - MAX_BOUNDARY_CONTRACTS} more boundary contract(s))`,
      );
    }
  }

  lines.push(
    '',
    'Compare failing target behavior directly against the mapped upstream source files and boundary contracts before editing. Fix the true behavioral root cause cleanly across units — never introduce stubs, test-specific special cases, or weaken clean cross-unit invariants just to turn an oracle test green.',
    'Use Lore MCP (`aamf-kb`) to inspect additional upstream symbols or call sites when needed.',
  );

  return lines.join('\n');
}

function stripTestFileDiffSections(patch: string): string {
  if (!patch.includes('diff --git ')) return patch;
  const kept: string[] = [];
  let skipping = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/.exec(line);
      const rawPath = m?.[2] && m[2] !== 'dev/null' ? m[2] : m?.[1];
      const filePath = rawPath ? normalizeRelPath(rawPath) : undefined;
      skipping = filePath !== undefined && isTestFilePath(filePath);
    }
    if (!skipping) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

function truncateDiffPatch(patch: string, maxChars: number): string {
  const productionPatch = stripTestFileDiffSections(patch);
  if (productionPatch.length <= maxChars) return productionPatch;
  let cut = maxChars;
  if (cut > 0) {
    const lastCode = productionPatch.charCodeAt(cut - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut -= 1;
    }
  }
  return `${productionPatch.slice(0, cut)}\n... [truncated ${productionPatch.length - cut} chars]`;
}

/**
 * Pure deterministic structural + hard-risk trigger for Stage 4 incremental
 * diff-scoped parity audits on non-deleted production file changes.
 */
export function evaluateStage4DiffAuditTrigger(
  diffs: readonly Pick<TreeDiffEntry, 'path' | 'status'>[],
  diffText: string,
  units?: readonly CompilationUnitSpec[],
  languagePack?: Pick<LanguagePackMetadata, 'policyPatterns'>,
): Stage4DiffAuditTriggerResult {
  const prodDiffs = diffs
    .map((d) => ({ path: normalizeRelPath(d.path), status: d.status }))
    .filter((d) => d.status !== 'D' && d.path.length > 0 && !isTestFilePath(d.path));

  const changedProductionFiles = [...new Set(prodDiffs.map((d) => d.path))].sort((a, b) =>
    a.localeCompare(b),
  );
  if (changedProductionFiles.length === 0) {
    return { shouldAudit: false, reasons: [], changedProductionFiles: [] };
  }

  const reasons: string[] = [];

  if (prodDiffs.some((d) => d.status === 'A')) {
    reasons.push('new-production-file');
  }

  const touchedUnits = new Map<string, CompilationUnitSpec>();
  for (const filePath of changedProductionFiles) {
    const matched = matchPathToCompilationUnit(filePath, units);
    if (matched) touchedUnits.set(matched.id, matched);
  }
  if (touchedUnits.size >= 2) {
    reasons.push('cross-unit-seam-edit');
  }
  if ([...touchedUnits.values()].some((u) => u.isPublicBoundary === true)) {
    reasons.push('public-boundary-edit');
  }

  if (diffText.trim().length > 0) {
    const diffRisk = detectProductionDiffHardRisk(diffText, languagePack);
    if (diffRisk.hasWireOrAbi) {
      reasons.push('wire-format-or-external-abi');
    }
    if (diffRisk.hasConcurrencyUnsafeOrPlatform) {
      reasons.push('concurrency-unsafe-or-platform');
    }
  }

  return {
    shouldAudit: reasons.length > 0,
    reasons,
    changedProductionFiles,
  };
}

/**
 * Format blocking diff-scoped parity audit findings from the previous round
 * into a concise prompt section for the next round's remediation.
 */
export function formatDiffAuditFindingsSection(
  findings: readonly GateFinding[],
): string | undefined {
  if (findings.length === 0) return undefined;
  const lines = [
    "An incremental diff-scoped parity audit of the previous round's promoted production diff flagged the following blocking defect(s). Address them directly while resolving the remaining failures:",
    ...findings.map((f) => {
      const loc = f.filePath
        ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})`
        : '';
      const repairHint =
        f.repairPaths && f.repairPaths.length > 0
          ? ` [repair: ${f.repairPaths.join(', ')}]`
          : '';
      const fix = f.suggestedFix ? ` — Suggested fix: ${f.suggestedFix}` : '';
      return `- [${f.severity.toUpperCase()}/${f.category}] \`${f.id}\`${loc}${repairHint}: ${f.message}${fix}`;
    }),
  ];
  return lines.join('\n');
}

/**
 * Run a focused, resilient, advisory diff-scoped Stage 4 parity audit on a
 * newly promoted high-risk or seam-spanning oracle-fix diff.
 */
export async function runStage4DiffAudit(
  input: RunStage4DiffAuditInput,
): Promise<RunStage4DiffAuditResult> {
  const {
    ctx,
    commitOid,
    treeOid,
    scopeLabel,
    round,
    changedProductionFiles,
    triggerReasons,
    patch,
    parentSpanId,
  } = input;

  if (ctx.signal?.aborted) {
    throw new Error(`Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) cancelled`);
  }

  const reasonList = triggerReasons.join(', ') || 'production-diff';

  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-diff-audit',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Diff-scoped parity audit (${scopeLabel}, round ${round})`,
      meta: {
        scopeLabel,
        round,
        triggerReasons: [...triggerReasons],
        changedProductionFileCount: changedProductionFiles.length,
      },
    },
    async () => {
      const start = Date.now();
      const gateName = `${scopeLabel}-diff-audit`;
      ctx.logger.info(
        `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) triggered by [${reasonList}] across ${changedProductionFiles.length} production file(s)`,
      );
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage4-diff-audit-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
      });

      try {
        const listedFiles = changedProductionFiles.slice(0, MAX_DIFF_AUDIT_FILES_LISTED);
        const omittedFiles = changedProductionFiles.length - listedFiles.length;
        const boundedPatch = truncateDiffPatch(patch, MAX_DIFF_AUDIT_PATCH_CHARS);

        const extraSections: Record<string, string> = {
          'Diff-Scoped Stage 4 Parity Audit Scope': [
            `Incremental diff-scoped Stage 4 parity audit of ${changedProductionFiles.length} changed production file(s) on tree \`${treeOid}\` (round ${round}; triggered by: ${reasonList}).`,
            `Changed production files: ${listedFiles.map((f) => `\`${f}\``).join(', ')}${omittedFiles > 0 ? `, ... (+${omittedFiles} more)` : ''}`,
            'Inspect **strictly** for critical or major parity/correctness regressions introduced by this diff:',
            '- Behavioral divergence from the mapped upstream source files or boundary contracts.',
            '- Test-specific special cases, stubs, or silent error / no-op fallback defaults masking real behavior.',
            '- Missing production hooks, registrations, or cross-unit seam wiring.',
            '- Lock/mutex deadlocks, re-entrancy hazards, resource leaks, or unchecked panics on reachable inputs.',
            'Do NOT re-audit untouched code or report minor style nits.',
            '',
            '```diff',
            boundedPatch,
            '```',
          ].join('\n'),
        };

        const sourceContext = buildStage4SourceContextSection(ctx, {
          extraPaths: changedProductionFiles,
        });
        if (sourceContext) {
          extraSections['Upstream Source Context'] = sourceContext;
        }

        const workspaceUnit = buildStage4WorkspaceUnitPrefix(ctx);
        const prompt = await ctx.promptAssembler.assemble({
          role: 'auditor',
          ...(workspaceUnit ? { unit: workspaceUnit } : {}),
          taskContext: {
            targetFiles: [...changedProductionFiles],
            extraSections,
          },
        });

        ctx.progress.notify();
        let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>>;
        try {
          launched = await ctx.launcher.launch({
            role: 'auditor',
            stage: 'stage4',
            generation: ctx.getGeneration(),
            taskId: `stage4-diff-audit-${scopeLabel}-r${round}`,
            prompt,
            cwd: lease.path,
            readOnlyDirs: [lease.path, ctx.spec.source.path],
            attempt: round,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
          });
        } catch (err) {
          if (ctx.signal?.aborted) throw err;
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) threw transiently (${err instanceof Error ? err.message : String(err)}); continuing convergence`,
          );
          return { blockingFindings: [] };
        }

        if (!launched.ok && (launched.errorKind === 'cancelled' || ctx.signal?.aborted)) {
          throw new Error(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) cancelled: ${launched.error}`,
          );
        }

        const effectiveOutput = launched.ok
          ? launched.output
          : launched.errorKind === 'semantic'
              && launched.output
              && !launched.output.passed
              && launched.output.findings.length > 0
            ? launched.output
            : undefined;

        if (!effectiveOutput) {
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) failed transiently (${launched.ok ? 'no output' : launched.error}); continuing convergence`,
          );
          return { blockingFindings: [] };
        }

        const durationMs = Date.now() - start;
        const rawGate = auditorOutputToGateResult(gateName, 3, treeOid, durationMs, effectiveOutput);
        const waivers = ctx.spec.policy.waivers;

        const unwaivedFindings = rawGate.findings.filter((f) => {
          const matchedUnitId = f.filePath
            ? matchPathToCompilationUnit(cleanPathForUnitMatch(f.filePath), ctx.frozenPlan?.units)?.id
            : undefined;
          return (
            findMatchingObligationWaiver(waivers, auditFindingToWaiverTarget(f, matchedUnitId))
            === undefined
          );
        });
        const waivedCount = rawGate.findings.length - unwaivedFindings.length;
        if (waivedCount > 0) {
          ctx.logger.info(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) waived ${waivedCount} finding(s) via policy.waivers`,
          );
        }

        const blockingFindings = unwaivedFindings.filter(isBlockingFinding);
        const passed = blockingFindings.length === 0;

        if (blockingFindings.length > 0) {
          ctx.logger.warn(
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}, triggers: ${reasonList}) flagged ${blockingFindings.length} blocking finding(s) across ${changedProductionFiles.length} production file(s); forwarding to next round`,
          );
        }

        const gateResult: GateResult = {
          ...rawGate,
          passed,
          findings: blockingFindings,
          evidence: {
            ...(rawGate.evidence ?? {}),
            gateKind: 'diff-audit',
            status: passed ? 'passed' : 'failed',
            round,
            triggerReasons: [...triggerReasons],
            changedProductionFiles: [...changedProductionFiles],
            waivedCount,
          },
        };

        return { blockingFindings, gateResult };
      } finally {
        await lease.release();
      }
    },
  );
}
