/**
 * Stage 4 Sharded Seam Cross-Unit Audit + Per-Shard Staged Causal Freeze.
 *
 * Deterministically partitions multi-unit workspaces into focused seam shards
 * (`public-boundary`, `integrator-seam`, and `workspace-seam`), executes only
 * unresolved or watched-path-invalidated shards in parallel, and applies a
 * staged per-shard causal freeze (`discovery` -> `relaxed-causal` ->
 * `strict-frozen`) using the shared `filterCausalReauditFindings` and
 * `extractChangedDiffInfo` primitives so Stage 4 converges cleanly without
 * moving-goalpost churn.
 *
 * 100% repository- and language-agnostic.
 *
 * @module pipeline/stage4-audit
 */

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type {
  CompilationUnitSpec,
  FrozenPlan,
  GateFinding,
  GateResult,
  ObligationRecord,
} from '../spec/contracts.js';
import { resolveSourceAssetRole, type MigrationSpec } from '../spec/schema.js';
import {
  GateRunner,
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  enforcePositiveEvidence,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  type ChangedDiffInfo,
} from '../verification/index.js';
import {
  auditorOutputToGateResult,
  runWithSpan,
  type PipelineContext,
} from './types.js';

const MAX_SHARD_RETRIES = 1;
const LARGE_WORKSPACE_UNIT_THRESHOLD = 10;

export type Stage4AuditShardKind =
  | 'workspace'
  | 'public-boundary'
  | 'integrator-seam'
  | 'workspace-seam';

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
  readonly shardId: string;
  sweepsRun: number;
  lastAuditedTree?: string;
  readonly frozenQueue: Map<string, GateFinding>;
  lastFindings: readonly GateFinding[];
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
  readonly frozenQueueIds: ReadonlySet<string>;
  readonly changedFiles: ReadonlySet<string>;
  readonly changedDiffInfo?: ChangedDiffInfo;
}

export interface ApplyStage4ShardCausalFilterResult {
  readonly phase: Stage4CausalPhase;
  readonly retainedFindings: readonly GateFinding[];
  readonly droppedFindings: readonly GateFinding[];
  readonly addedToFrozenQueue: readonly GateFinding[];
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
  readonly frozenQueueSize: number;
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

function normalizeRelPath(p: string): string {
  const norm = posix.normalize(p.replaceAll('\\', '/').replace(/^\.\//, '')).replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

function isPathMatchingPrefix(filePath: string, prefix: string): boolean {
  if (prefix === '*') return true;
  const nf = normalizeRelPath(filePath);
  const np = normalizeRelPath(prefix);
  if (!np) return true;
  return nf === np || nf.startsWith(`${np}/`);
}

function isBlockingFinding(finding: GateFinding): boolean {
  return finding.severity === 'critical' || finding.severity === 'major';
}

function readStringArrayEvidence(evidence: Record<string, unknown> | undefined, key: string): string[] {
  const raw = evidence?.[key];
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Resolve effective Stage 4 cross-unit audit freeze threshold:
 * explicit `verification.stage4AuditFreezeAfterSweeps` if set, otherwise
 * `1` for workspaces with `< 10` units and `2` for workspaces with `>= 10` units.
 */
export function resolveStage4AuditFreezeAfterSweeps(
  spec: MigrationSpec,
  plan?: Pick<FrozenPlan, 'units'>,
): number {
  if (spec.verification.stage4AuditFreezeAfterSweeps !== undefined) {
    return spec.verification.stage4AuditFreezeAfterSweeps;
  }
  return (plan?.units.length ?? 0) >= LARGE_WORKSPACE_UNIT_THRESHOLD ? 2 : 1;
}

/**
 * Deterministically partition a workspace into seam-scoped Stage 4 cross-unit
 * audit shards.
 *
 * - Single-unit or missing plan: emits a single `'workspace'` fallback shard.
 * - Multi-unit plan (`units.length >= 2`):
 *   1. One `'public-boundary'` shard per unit with `isPublicBoundary === true`.
 *   2. One `'integrator-seam'` shard per non-public-boundary unit with `dependsOn.length >= 2`.
 *   3. One `'workspace-seam'` shard covering deliverable assets, build-profile
 *      alignment, and remaining workspace-level routed obligations (or all
 *      cross-unit boundaries when no unit-scoped shards exist).
 */
export function buildStage4CrossUnitAuditShards(
  plan: Pick<FrozenPlan, 'units' | 'boundaryContracts' | 'cycleBreaks'> | undefined,
  spec: MigrationSpec,
  routedAuditObs: readonly ObligationRecord[],
): readonly Stage4CrossUnitAuditShard[] {
  if (!plan || plan.units.length <= 1) {
    return [
      {
        id: 'workspace',
        kind: 'workspace',
        label: 'cross-unit',
        watchedPaths: [],
        watchWorkspaceRoot: true,
        scopeInstructions:
          'Audit cross-unit boundaries, build profiles, assets, and end-to-end parity.',
        routedObligations: [...routedAuditObs],
      },
    ];
  }

  const sortedUnits = [...plan.units].sort((a, b) => a.id.localeCompare(b.id));
  const unitById = new Map<string, CompilationUnitSpec>(sortedUnits.map((u) => [u.id, u]));
  const boundaryContractsByUnit = new Map<string, string[]>();
  for (const bc of plan.boundaryContracts ?? []) {
    const list = boundaryContractsByUnit.get(bc.unitId);
    if (list) list.push(bc.contract);
    else boundaryContractsByUnit.set(bc.unitId, [bc.contract]);
  }
  const cycleBreaksByUnit = new Map<string, string[]>();
  for (const cb of plan.cycleBreaks ?? []) {
    const desc = `${cb.fromUnit} -> ${cb.toUnit}: ${cb.contract}`;
    const involved = new Set([cb.fromUnit, cb.toUnit, ...(cb.units ?? [])]);
    for (const uid of involved) {
      const list = cycleBreaksByUnit.get(uid);
      if (list) list.push(desc);
      else cycleBreaksByUnit.set(uid, [desc]);
    }
  }

  const collectWatchedPaths = (unit: CompilationUnitSpec): string[] => {
    const set = new Set<string>();
    const own = normalizeRelPath(unit.targetPath);
    if (own) set.add(own);
    for (const depId of unit.dependsOn) {
      const depPath = unitById.get(depId)?.targetPath;
      if (depPath) {
        const normDep = normalizeRelPath(depPath);
        if (normDep) set.add(normDep);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  };

  const assignedObsIds = new Set<string>();
  const claimUnitObligations = (unitId: string): ObligationRecord[] => {
    const matched = routedAuditObs.filter((o) => o.unitId === unitId);
    for (const o of matched) assignedObsIds.add(o.id);
    return matched;
  };

  const profileNames = spec.source.buildProfiles.map((p) => p.name);
  const shards: Stage4CrossUnitAuditShard[] = [];

  // 1. Public-boundary shard(s)
  for (const unit of sortedUnits) {
    if (unit.isPublicBoundary !== true) continue;
    const normTarget = normalizeRelPath(unit.targetPath);
    const watchedPaths = collectWatchedPaths(unit);
    const unitObs = claimUnitObligations(unit.id);
    const lines: string[] = [
      `Audit public-boundary unit \`${unit.id}\` (\`${unit.targetPath}\`) for public boundary, ABI, and export completeness against declared interfaces.`,
    ];
    if (unit.externalContract) {
      lines.push(`- Declared external contract: ${unit.externalContract}`);
    }
    const contracts = boundaryContractsByUnit.get(unit.id);
    if (contracts && contracts.length > 0) {
      lines.push(`- Boundary contract(s): ${contracts.join('; ')}`);
    }
    if (unit.dependsOn.length > 0) {
      lines.push(`- Direct upstream dependencies: ${unit.dependsOn.map((d) => `\`${d}\``).join(', ')}`);
    }
    if (profileNames.length > 0) {
      lines.push(`- Verify build-profile feature flags are wired at this boundary: ${profileNames.map((n) => `\`${n}\``).join(', ')}`);
    }
    lines.push(
      '- Do NOT re-litigate internal algorithms or test style of already-certified leaf units unless a public boundary export, ABI contract, or cross-unit seam is broken.',
    );

    shards.push({
      id: `public-boundary:${unit.id}`,
      kind: 'public-boundary',
      label: `public-boundary:${unit.id}`,
      unitId: unit.id,
      targetPath: normTarget || unit.targetPath,
      watchedPaths,
      watchWorkspaceRoot: !normTarget,
      scopeInstructions: lines.join('\n'),
      routedObligations: unitObs,
    });
  }

  // 2. Integrator-seam shard(s)
  for (const unit of sortedUnits) {
    if (unit.isPublicBoundary === true || unit.dependsOn.length < 2) continue;
    const normTarget = normalizeRelPath(unit.targetPath);
    const watchedPaths = collectWatchedPaths(unit);
    const unitObs = claimUnitObligations(unit.id);
    const lines: string[] = [
      `Audit integrator unit \`${unit.id}\` (\`${unit.targetPath}\`) for cross-unit wiring and live dependency host implementations across upstream units: ${unit.dependsOn.map((d) => `\`${d}\``).join(', ')}.`,
    ];
    const contracts = boundaryContractsByUnit.get(unit.id);
    if (contracts && contracts.length > 0) {
      lines.push(`- Boundary contract(s): ${contracts.join('; ')}`);
    }
    const cycleBreaks = cycleBreaksByUnit.get(unit.id);
    if (cycleBreaks && cycleBreaks.length > 0) {
      lines.push(`- Cycle-break seam(s): ${cycleBreaks.join('; ')}`);
    }
    lines.push(
      '- Do NOT re-litigate internal algorithms of already-certified leaf units unless a cross-unit seam, interface implementation, or shared contract is broken.',
    );

    shards.push({
      id: `integrator:${unit.id}`,
      kind: 'integrator-seam',
      label: `integrator:${unit.id}`,
      unitId: unit.id,
      targetPath: normTarget || unit.targetPath,
      watchedPaths,
      watchWorkspaceRoot: !normTarget,
      scopeInstructions: lines.join('\n'),
      routedObligations: unitObs,
    });
  }

  // 3. Workspace / build-profile / deliverable-assets shard
  const hasUnitShards = shards.length > 0;
  const deliverableAssets = spec.source.assets.filter(
    (a) => resolveSourceAssetRole(a) === 'deliverable',
  );
  const remainingRouted = routedAuditObs.filter((o) => !assignedObsIds.has(o.id));
  const workspaceWatched = new Set<string>();
  if (!hasUnitShards) {
    workspaceWatched.add('*');
  } else {
    for (const asset of deliverableAssets) {
      if (asset.targetPath) {
        const normAsset = normalizeRelPath(asset.targetPath);
        if (normAsset) workspaceWatched.add(normAsset);
      }
    }
    for (const ob of remainingRouted) {
      if (ob.unitId) {
        const unitPath = unitById.get(ob.unitId)?.targetPath;
        if (unitPath) {
          const normUnit = normalizeRelPath(unitPath);
          if (normUnit) workspaceWatched.add(normUnit);
        }
      }
    }
  }

  const workspaceLines: string[] = hasUnitShards
    ? [
        'Audit workspace-level integration: deliverable assets, workspace manifest/build-profile alignment, and remaining workspace-level routed obligations.',
      ]
    : [
        `Audit cross-unit boundaries across all units (${sortedUnits.map((u) => `\`${u.id}\` (\`${u.targetPath}\`)`).join(', ')}), build-profile alignment, deliverable assets, and routed obligations.`,
      ];
  if (deliverableAssets.length > 0) {
    workspaceLines.push(
      `- Deliverable assets: ${deliverableAssets.map((a) => `\`${a.targetPath ?? a.path}\``).join(', ')}`,
    );
  }
  if (profileNames.length > 0) {
    workspaceLines.push(
      `- Build profiles to verify alignment across workspace manifests: ${profileNames.map((n) => `\`${n}\``).join(', ')}`,
    );
  }
  if (hasUnitShards) {
    workspaceLines.push(
      '- Do NOT duplicate public-boundary or integrator unit seam audits owned by dedicated unit shards, and do NOT re-litigate internal algorithms of already-certified leaf units.',
    );
  }

  shards.push({
    id: 'workspace-seam',
    kind: 'workspace-seam',
    label: 'workspace-seam',
    watchedPaths: [...workspaceWatched].sort((a, b) => a.localeCompare(b)),
    watchWorkspaceRoot: true,
    scopeInstructions: workspaceLines.join('\n'),
    routedObligations: remainingRouted,
  });

  return shards;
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
  const freezeAfterSweeps = resolveStage4AuditFreezeAfterSweeps(input.spec, input.plan);
  const allUnitTargetPaths = [
    ...new Set(
      (input.plan?.units ?? [])
        .map((u) => normalizeRelPath(u.targetPath))
        .filter((p) => p.length > 0),
    ),
  ].sort((a, b) => a.localeCompare(b));

  const shardStates = new Map<string, Stage4AuditShardState>();
  for (const shard of shards) {
    shardStates.set(shard.id, {
      shardId: shard.id,
      sweepsRun: 0,
      frozenQueue: new Map(),
      lastFindings: [],
      lastPassed: false,
      lastCheckedFiles: [],
      lastCheckedSymbols: [],
    });
  }

  return {
    freezeAfterSweeps,
    shards,
    shardStates,
    allUnitTargetPaths,
  };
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
  if (shard.kind === 'workspace') return true;
  if (shard.watchedPaths.includes('*')) return true;

  for (const file of changedFiles) {
    if (shard.watchedPaths.some((prefix) => isPathMatchingPrefix(file, prefix))) {
      return true;
    }
    if (
      shard.watchWorkspaceRoot
      && !allUnitTargetPaths.some((unitPath) => isPathMatchingPrefix(file, unitPath))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Pure per-shard staged causal filter:
 * - Sweep 1 (`discovery`): retain all findings; blocking findings establish `F_0`.
 * - Sweep `2..freezeAfterSweeps` (`relaxed-causal`): retain `F_0` + causally-linked
 *   regressions (via `filterCausalReauditFindings`) + brand-new critical/major
 *   findings in `STRUCTURAL_BLOCKING_AUDIT_CATEGORIES`; drop non-structural nits.
 * - Sweep `> freezeAfterSweeps` (`strict-frozen`): strictly apply
 *   `filterCausalReauditFindings` (retain only `F_0` + proven diff regressions).
 */
export function applyStage4ShardCausalFilter(
  input: ApplyStage4ShardCausalFilterInput,
): ApplyStage4ShardCausalFilterResult {
  const {
    sweepNumber,
    freezeAfterSweeps,
    findings,
    frozenQueueIds,
    changedFiles,
    changedDiffInfo,
  } = input;

  if (sweepNumber <= 1) {
    return {
      phase: 'discovery',
      retainedFindings: [...findings],
      droppedFindings: [],
      addedToFrozenQueue: findings.filter(isBlockingFinding),
    };
  }

  const causal = filterCausalReauditFindings(
    findings,
    frozenQueueIds,
    changedFiles,
    changedDiffInfo?.changedSymbols ?? new Set<string>(),
    changedDiffInfo?.changedLinesByFile,
  );

  if (sweepNumber <= freezeAfterSweeps) {
    const retainedFindings: GateFinding[] = [...causal.retainedFindings];
    const droppedFindings: GateFinding[] = [];
    for (const f of causal.droppedUnlinkedFindings) {
      if (isBlockingFinding(f) && STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has(f.category)) {
        retainedFindings.push(f);
      } else {
        droppedFindings.push(f);
      }
    }
    const addedToFrozenQueue = retainedFindings.filter(
      (f) => isBlockingFinding(f) && !frozenQueueIds.has(f.id),
    );
    return {
      phase: 'relaxed-causal',
      retainedFindings,
      droppedFindings,
      addedToFrozenQueue,
    };
  }

  const addedToFrozenQueue = causal.retainedFindings.filter(
    (f) => isBlockingFinding(f) && !frozenQueueIds.has(f.id),
  );
  return {
    phase: 'strict-frozen',
    retainedFindings: [...causal.retainedFindings],
    droppedFindings: [...causal.droppedUnlinkedFindings],
    addedToFrozenQueue,
  };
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
    changedFiles,
    retryFeedback,
  } = input;

  const shortTree = treeOid.slice(0, 12);
  const scopeLines: string[] = [
    shard.kind === 'workspace'
      ? `Audit cross-unit boundaries, build profiles, assets, and end-to-end parity on exact tree ${treeOid}`
      : `Shard \`${shard.label}\` (${shard.kind}) on exact tree \`${treeOid}\`:`,
  ];
  if (shard.kind !== 'workspace') {
    scopeLines.push(shard.scopeInstructions);
    if (shard.watchedPaths.length > 0 && !shard.watchedPaths.includes('*')) {
      scopeLines.push(`Watched paths: ${shard.watchedPaths.map((p) => `\`${p}\``).join(', ')}`);
    }
  }

  const sections: Record<string, string> = {
    'Cross-Unit Final Audit Scope': scopeLines.join('\n'),
  };

  if (operatorOraclePassed) {
    sections['External Oracle Status'] = [
      `The external verification and differential oracle suite has already PASSED on this exact tree (\`${shortTree}\`).`,
      'Do NOT duplicate external oracle checks or demand in-crate copies of external oracle harnesses; focus strictly on cross-unit seams, public boundary completeness, build-profile feature flags, deliverable assets, and routed obligations.',
    ].join('\n');
  }

  if (sweepNumber >= 2) {
    const isStrict = sweepNumber > freezeAfterSweeps;
    const reauditLines: string[] = [
      isStrict
        ? `Sweep ${sweepNumber} (strict frozen causal mode): the finding queue is FROZEN. Verify unresolved queued findings below and report ONLY new regressions proven to be caused by the recent edits with a concrete \`causedByChange\` link (e.g. \`path/to/file::symbol\`). Unlinked new findings will be mechanically dropped.`
        : `Sweep ${sweepNumber} (relaxed causal mode): verify unresolved queued findings below, report any regressions with a concrete \`causedByChange\` link, and report new unlinked findings ONLY for structural blocking defects (${[...STRUCTURAL_BLOCKING_AUDIT_CATEGORIES].map((c) => `\`${c}\``).join(', ')}). Non-structural nits will be mechanically dropped.`,
    ];
    if (unresolvedFrozenFindings.length > 0) {
      reauditLines.push('Unresolved frozen queue findings (`F_0`):');
      for (const f of unresolvedFrozenFindings) {
        const loc = f.filePath ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})` : '';
        reauditLines.push(`- \`${f.id}\` [${f.severity}/${f.category}]${loc}: ${f.message}`);
      }
    }
    if (changedFiles.size > 0) {
      const sortedChanged = [...changedFiles].sort((a, b) => a.localeCompare(b));
      reauditLines.push(
        `Files modified since this shard was last audited (${sortedChanged.length}): ${sortedChanged.slice(0, 25).map((f) => `\`${f}\``).join(', ')}${sortedChanged.length > 25 ? ` ... (+${sortedChanged.length - 25} more)` : ''}`,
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

interface ShardExecutionOutcome {
  readonly shard: Stage4CrossUnitAuditShard;
  readonly skippedClean: boolean;
  readonly passed: boolean;
  readonly findings: readonly GateFinding[];
  readonly checkedFiles: readonly string[];
  readonly checkedSymbols: readonly string[];
  readonly evidence: Stage4AuditShardEvidence;
  readonly invocationFailed: boolean;
}

function isRetryableShardFailure(errorKind: string): boolean {
  return (
    errorKind === 'schema'
    || errorKind === 'semantic'
    || errorKind === 'timeout'
    || errorKind === 'transport'
    || errorKind === 'cli'
  );
}

/**
 * Execute all active Stage 4 cross-unit audit shards in parallel (bounded by
 * `AgentLauncher`'s semaphore), apply per-shard staged causal freeze filtering,
 * and fan-in deterministically into ONE aggregated `${scopeLabel}-cross-unit-audit`
 * `GateResult` enforced via `GateRunner`.
 */
export async function runShardedCrossUnitAudit(
  input: RunShardedCrossUnitAuditInput,
): Promise<GateResult> {
  const {
    ctx,
    commitOid,
    treeOid,
    scopeLabel,
    auditState,
    operatorOraclePassed,
    attempt,
    auditSpanId,
  } = input;

  const generation = ctx.getGeneration();
  const gateName = `${scopeLabel}-cross-unit-audit`;
  const overallStart = Date.now();

  // Memoize git diffs by `lastAuditedTree` across shards sharing the same prior tree.
  const changedFilesCache = new Map<string, ReadonlySet<string>>();
  const diffInfoCache = new Map<string, ChangedDiffInfo | undefined>();

  const getChangedFilesSince = async (prevTree: string | undefined): Promise<ReadonlySet<string>> => {
    if (!prevTree || prevTree === treeOid) return new Set<string>();
    const cached = changedFilesCache.get(prevTree);
    if (cached) return cached;
    const diffs = await ctx.gitRepo.diffTrees(prevTree, treeOid);
    const files = new Set(diffs.map((d) => normalizeRelPath(d.path)));
    changedFilesCache.set(prevTree, files);
    return files;
  };

  const getChangedDiffInfoSince = async (
    prevTree: string | undefined,
  ): Promise<ChangedDiffInfo | undefined> => {
    if (!prevTree || prevTree === treeOid) return undefined;
    if (diffInfoCache.has(prevTree)) return diffInfoCache.get(prevTree);
    const patch = await ctx.gitRepo.diffTreesPatch(prevTree, treeOid).catch(() => '');
    const info = patch ? extractChangedDiffInfo(patch) : undefined;
    diffInfoCache.set(prevTree, info);
    return info;
  };

  // Plan active vs skipped-clean shards deterministically in shard order.
  interface PlannedShard {
    readonly shard: Stage4CrossUnitAuditShard;
    readonly state: Stage4AuditShardState;
    readonly active: boolean;
    readonly changedFiles: ReadonlySet<string>;
  }

  const planned: PlannedShard[] = [];
  for (const shard of auditState.shards) {
    const st = auditState.shardStates.get(shard.id)!;
    const changedFiles = await getChangedFilesSince(st.lastAuditedTree);
    const needsRun =
      st.sweepsRun === 0
      || !st.lastPassed
      || didChangesInvalidateShard(shard, changedFiles, auditState.allUnitTargetPaths);
    planned.push({ shard, state: st, active: needsRun, changedFiles });
  }

  const skippedIds = planned.filter((p) => !p.active).map((p) => p.shard.id);
  if (skippedIds.length > 0) {
    ctx.logger.info(
      `Stage 4 cross-unit audit (${scopeLabel}) skipping ${skippedIds.length} clean untouched shard(s): ${skippedIds.join(', ')}`,
    );
  }

  const hasActiveShards = planned.some((p) => p.active);
  const lease = hasActiveShards
    ? await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage4-audit-${scopeLabel}-${randomUUID().slice(0, 8)}`,
      })
    : undefined;

  try {
    const executeShard = async (planItem: PlannedShard): Promise<ShardExecutionOutcome> => {
      const { shard, state: st, active, changedFiles } = planItem;
      if (!active) {
        return {
          shard,
          skippedClean: true,
          passed: true,
          findings: [],
          checkedFiles: [...st.lastCheckedFiles],
          checkedSymbols: [...st.lastCheckedSymbols],
          invocationFailed: false,
          evidence: {
            id: shard.id,
            kind: shard.kind,
            label: shard.label,
            ...(shard.unitId ? { unitId: shard.unitId } : {}),
            skippedClean: true,
            sweep: st.sweepsRun,
            phase: 'skipped-clean',
            passed: true,
            findingCount: 0,
            droppedUnlinkedCount: 0,
            frozenQueueSize: st.frozenQueue.size,
            durationMs: 0,
          },
        };
      }

      const shardStart = Date.now();
      const nextSweep = st.sweepsRun + 1;
      const expectedPhase: Stage4CausalPhase =
        nextSweep <= 1
          ? 'discovery'
          : nextSweep <= auditState.freezeAfterSweeps
            ? 'relaxed-causal'
            : 'strict-frozen';

      const runOneShardBody = async (): Promise<ShardExecutionOutcome> => {
        const diffInfo = nextSweep >= 2 ? await getChangedDiffInfoSince(st.lastAuditedTree) : undefined;
        const unresolvedFrozen = [...st.frozenQueue.values()];

        let launched: Awaited<ReturnType<typeof ctx.launcher.launch<'auditor'>>> | undefined;
        for (let retry = 0; retry <= MAX_SHARD_RETRIES; retry++) {
          const retryFeedback =
            retry > 0 && launched && !launched.ok
              ? launched.errorKind === 'schema'
                ? `Previous audit attempt failed schema validation (${launched.error}). Emit a complete, schema-valid \`aamf-json\` audit report.`
                : launched.errorKind === 'semantic'
                  ? `Previous audit attempt returned status "failed" (${launched.error}). Use status "completed" with \`passed: false\` and structured \`findings\` when reporting audit defects.`
                  : `Previous audit attempt failed (${launched.error}). Complete the seam audit cleanly and return a valid \`aamf-json\` report.`
              : undefined;

          const extraSections = buildStage4AuditShardPromptSections({
            shard,
            treeOid,
            sweepNumber: nextSweep,
            freezeAfterSweeps: auditState.freezeAfterSweeps,
            operatorOraclePassed,
            unresolvedFrozenFindings: unresolvedFrozen,
            changedFiles,
            ...(retryFeedback ? { retryFeedback } : {}),
          });

          const prompt = await ctx.promptAssembler.assemble({
            role: 'auditor',
            ...(shard.unitId ? { unitId: shard.unitId } : {}),
            taskContext: {
              obligations: ctx.obligationLedger.list(),
              extraSections,
            },
          });

          ctx.progress.notify();
          launched = await ctx.launcher.launch({
            role: 'auditor',
            stage: 'stage4',
            generation,
            ...(shard.unitId ? { unitId: shard.unitId } : {}),
            prompt,
            cwd: lease!.path,
            readOnlyDirs: [lease!.path, ctx.spec.source.path],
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
          if (!isRetryableShardFailure(launched.errorKind) || retry >= MAX_SHARD_RETRIES) {
            break;
          }
          ctx.logger.warn(
            `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}) attempt ${attempt} returned ${launched.errorKind} error (${launched.error}); retrying shard once`,
          );
        }

        const recoverableSemanticOutput =
          !launched!.ok
          && launched!.errorKind === 'semantic'
          && launched!.output !== undefined
          && !launched!.output.passed
          && launched!.output.findings.length > 0
            ? launched!.output
            : undefined;

        const shardDurationMs = Date.now() - shardStart;
        const effectiveOutput = launched!.ok ? launched!.output : recoverableSemanticOutput;

        // Fail closed on unrecovered invocation error: NEVER mutate F_0 or pass audit-error through causal filter.
        if (!effectiveOutput) {
          const errorMessage = !launched!.ok
            ? launched!.error
            : 'Auditor invocation failed without output';
          const errorFinding: GateFinding = {
            id:
              auditState.shards.length === 1
                ? `${gateName}:error`
                : `${gateName}:${shard.id}:error`,
            severity: 'critical',
            category: 'audit-error',
            message: errorMessage,
            ...(shard.targetPath ? { filePath: shard.targetPath } : {}),
          };
          return {
            shard,
            skippedClean: false,
            passed: false,
            findings: [errorFinding],
            checkedFiles: [],
            checkedSymbols: [],
            invocationFailed: true,
            evidence: {
              id: shard.id,
              kind: shard.kind,
              label: shard.label,
              ...(shard.unitId ? { unitId: shard.unitId } : {}),
              skippedClean: false,
              sweep: st.sweepsRun,
              phase: expectedPhase,
              passed: false,
              findingCount: 1,
              droppedUnlinkedCount: 0,
              frozenQueueSize: st.frozenQueue.size,
              durationMs: shardDurationMs,
              auditorInvocationFailed: true,
            },
          };
        }

        const rawShardGate = auditorOutputToGateResult(
          auditState.shards.length === 1 ? gateName : `${gateName}:${shard.id}`,
          3,
          treeOid,
          shardDurationMs,
          effectiveOutput,
        );

        const frozenIds = new Set(st.frozenQueue.keys());
        const filtered = applyStage4ShardCausalFilter({
          sweepNumber: nextSweep,
          freezeAfterSweeps: auditState.freezeAfterSweeps,
          findings: rawShardGate.findings,
          frozenQueueIds: frozenIds,
          changedFiles,
          changedDiffInfo: diffInfo,
        });

        if (filtered.droppedFindings.length > 0) {
          ctx.logger.info(
            `Stage 4 cross-unit audit shard "${shard.id}" (${scopeLabel}, sweep ${nextSweep}, ${filtered.phase}) mechanically dropped ${filtered.droppedFindings.length} unlinked finding(s): ${filtered.droppedFindings.map((f) => f.id).join(', ')}`,
          );
        }

        const blockingRetained = filtered.retainedFindings.filter(isBlockingFinding);
        const passedBeforeEvidence =
          nextSweep <= 1
            ? rawShardGate.passed && blockingRetained.length === 0
            : rawShardGate.findings.length === 0
              ? rawShardGate.passed
              : blockingRetained.length === 0;

        let checkedFiles = readStringArrayEvidence(rawShardGate.evidence, 'checkedFiles');
        const checkedSymbols = readStringArrayEvidence(rawShardGate.evidence, 'checkedSymbols');
        // If causal filtering cleared all unlinked findings and flipped passed false -> true,
        // avoid a spurious empty-coverage failure when the auditor omitted checkedFiles.
        if (
          passedBeforeEvidence
          && !rawShardGate.passed
          && filtered.droppedFindings.length > 0
          && checkedFiles.length === 0
          && checkedSymbols.length === 0
        ) {
          const fromDropped = filtered.droppedFindings
            .map((f) => f.filePath)
            .filter((p): p is string => Boolean(p));
          checkedFiles =
            fromDropped.length > 0
              ? [...new Set(fromDropped)]
              : shard.watchedPaths.filter((p) => p !== '*').length > 0
                ? shard.watchedPaths.filter((p) => p !== '*')
                : [shard.targetPath ?? shard.label];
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
          {
            expectedTreeOid: treeOid,
            gateKind: 'semantic-audit',
            waivers: ctx.spec.policy.waivers,
          },
        );

        // Update persistent per-shard state cleanly after a valid positive-evidence evaluation.
        const hasPositiveEvidenceError = enforcedShard.findings.some((f) =>
          f.id.startsWith('positive-evidence:'),
        );
        if (!hasPositiveEvidenceError) {
          st.sweepsRun = nextSweep;
          st.lastAuditedTree = treeOid;
          for (const added of filtered.addedToFrozenQueue) {
            st.frozenQueue.set(added.id, added);
          }
          // Remove resolved F_0 items once the auditor no longer reports them on this tree.
          const stillReportedIds = new Set(enforcedShard.findings.map((f) => f.id));
          for (const fid of [...st.frozenQueue.keys()]) {
            if (!stillReportedIds.has(fid)) {
              st.frozenQueue.delete(fid);
            }
          }
          st.lastFindings = enforcedShard.findings;
          st.lastPassed = enforcedShard.passed;
          st.lastCheckedFiles = checkedFiles;
          st.lastCheckedSymbols = checkedSymbols;
        } else {
          st.lastFindings = enforcedShard.findings;
          st.lastPassed = false;
        }

        return {
          shard,
          skippedClean: false,
          passed: enforcedShard.passed,
          findings: enforcedShard.findings,
          checkedFiles,
          checkedSymbols,
          invocationFailed: false,
          evidence: {
            id: shard.id,
            kind: shard.kind,
            label: shard.label,
            ...(shard.unitId ? { unitId: shard.unitId } : {}),
            skippedClean: false,
            sweep: nextSweep,
            phase: filtered.phase,
            passed: enforcedShard.passed,
            findingCount: enforcedShard.findings.length,
            droppedUnlinkedCount: filtered.droppedFindings.length,
            frozenQueueSize: st.frozenQueue.size,
            durationMs: shardDurationMs,
          },
        };
      };

      if (auditState.shards.length > 1) {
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
            },
          },
          runOneShardBody,
        );
      }

      return runOneShardBody();
    };

    // Execute all active shards concurrently (bounded by AgentLauncher's semaphore),
    // then fan-in deterministically in shard order.
    const outcomes = await Promise.all(planned.map((item) => executeShard(item)));

    const aggregatedFindings: GateFinding[] = [];
    const seenFindingIds = new Set<string>();
    const checkedFilesSet = new Set<string>();
    const checkedSymbolsSet = new Set<string>();
    let anyInvocationFailed = false;
    let allPassed = true;

    for (const outcome of outcomes) {
      if (!outcome.passed) allPassed = false;
      if (outcome.invocationFailed) anyInvocationFailed = true;
      for (const f of outcome.findings) {
        if (seenFindingIds.has(f.id)) continue;
        seenFindingIds.add(f.id);
        aggregatedFindings.push(f);
      }
      for (const cf of outcome.checkedFiles) checkedFilesSet.add(cf);
      for (const cs of outcome.checkedSymbols) checkedSymbolsSet.add(cs);
    }

    const totalDropped = outcomes.reduce((sum, o) => sum + o.evidence.droppedUnlinkedCount, 0);
    const activeCount = outcomes.filter((o) => !o.skippedClean).length;
    const skippedCount = outcomes.length - activeCount;

    const aggregatedRaw: GateResult = {
      gateName,
      tier: 3,
      passed: allPassed && !anyInvocationFailed,
      treeOid,
      durationMs: Date.now() - overallStart,
      findings: aggregatedFindings,
      evidence: {
        gateKind: 'semantic-audit',
        status: allPassed && !anyInvocationFailed ? 'passed' : 'failed',
        checkedFiles: [...checkedFilesSet],
        checkedSymbols: [...checkedSymbolsSet],
        freezeAfterSweeps: auditState.freezeAfterSweeps,
        activeShardCount: activeCount,
        skippedShardCount: skippedCount,
        droppedUnlinkedCount: totalDropped,
        shards: outcomes.map((o) => o.evidence),
        ...(anyInvocationFailed ? { auditorInvocationFailed: true } : {}),
      },
    };

    const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
    const enforced = await runner.runAll(treeOid, [
      {
        name: aggregatedRaw.gateName,
        tier: 3,
        gateKind: 'semantic-audit',
        run: async () => aggregatedRaw,
      },
    ]);
    return enforced.results[0]!;
  } finally {
    if (lease) {
      await lease.release();
    }
  }
}
