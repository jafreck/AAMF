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
} from '../spec/contracts.js';
import { resolveSourceAssetRole, type MigrationSpec } from '../spec/schema.js';
import {
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  auditFindingToWaiverTarget,
  enforcePositiveEvidence,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  findMatchingObligationWaiver,
  isTestFilePath,
  type ChangedDiffInfo,
} from '../verification/index.js';
import {
  auditorOutputToGateResult,
  buildStage4WorkspaceUnitPrefix,
  isPathInsidePrefix,
  runWithSpan,
  type PipelineContext,
} from './types.js';
import type { TreeDiffEntry } from '../workspace/index.js';

const MAX_SHARD_RETRIES = 1;
const MAX_SHARD_OBLIGATIONS_IN_PROMPT = 60;
const LARGE_WORKSPACE_UNIT_THRESHOLD = 10;
const MAX_SOURCE_FILES_PER_UNIT = 20;
const MAX_TOTAL_SOURCE_FILES = 40;
const MAX_BOUNDARY_CONTRACTS = 10;
const MAX_DIFF_AUDIT_FILES_LISTED = 40;
const MAX_DIFF_AUDIT_PATCH_CHARS = 16_000;
const DIFF_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const GIT_C_ESCAPES: Readonly<Record<string, number>> = {
  a: 0x07,
  b: 0x08,
  t: 0x09,
  n: 0x0a,
  v: 0x0b,
  f: 0x0c,
  r: 0x0d,
  '"': 0x22,
  '\\': 0x5c,
};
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
  readonly frozenQueue: Map<string, GateFinding>;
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
        { sweepsRun: 0, frozenQueue: new Map(), lastPassed: false, lastCheckedFiles: [], lastCheckedSymbols: [] },
      ]),
    ),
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
 * - Sweep `> freezeAfterSweeps` (`strict-frozen`): retain only `F_0` + proven diff regressions.
 */
export function applyStage4ShardCausalFilter(
  input: ApplyStage4ShardCausalFilterInput,
): ApplyStage4ShardCausalFilterResult {
  const { sweepNumber, freezeAfterSweeps, findings, frozenQueueIds, changedFiles, changedDiffInfo } = input;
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

  const phase = causalPhaseForSweep(sweepNumber, freezeAfterSweeps);
  const retainedFindings = [...causal.retainedFindings];
  const droppedFindings: GateFinding[] = [];
  for (const f of causal.droppedUnlinkedFindings) {
    if (phase === 'relaxed-causal' && isBlockingFinding(f) && STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has(f.category)) {
      retainedFindings.push(f);
    } else {
      droppedFindings.push(f);
    }
  }

  return {
    phase,
    retainedFindings,
    droppedFindings,
    addedToFrozenQueue: retainedFindings.filter((f) => isBlockingFinding(f) && !frozenQueueIds.has(f.id)),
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
  const { shard, treeOid, sweepNumber, freezeAfterSweeps, operatorOraclePassed, unresolvedFrozenFindings, changedFiles, retryFeedback } = input;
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

  const filtered = applyStage4ShardCausalFilter({
    sweepNumber: nextSweep,
    freezeAfterSweeps: auditState.freezeAfterSweeps,
    findings: unwaivedFindings,
    frozenQueueIds: new Set(st.frozenQueue.keys()),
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
    for (const added of filtered.addedToFrozenQueue) st.frozenQueue.set(added.id, added);
    const stillBlockingIds = new Set(enforcedShard.findings.filter(isBlockingFinding).map((f) => f.id));
    for (const fid of [...st.frozenQueue.keys()]) {
      if (!stillBlockingIds.has(fid)) st.frozenQueue.delete(fid);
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
      frozenQueueSize: st.frozenQueue.size,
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
        if (SEVERITY_RANK[f.severity] > SEVERITY_RANK[existing.severity]) {
          aggregatedFindings[existingIdx] = { ...f, id: existing.id };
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

// ─── Stage 4 Source Grounding & Incremental Diff-Scoped Audit ────────────────

export interface BuildStage4SourceContextInput {
  readonly plan?: Pick<FrozenPlan, 'units' | 'boundaryContracts'>;
  readonly targetUnitIds?: readonly string[];
  readonly findings?: readonly GateFinding[];
  readonly changedPaths?: readonly string[];
}

export interface ChangedProductionLinesResult {
  readonly changedProductionLines: number;
  readonly changedProductionFiles: readonly string[];
}

export interface RunStage4DiffAuditInput {
  readonly ctx: PipelineContext;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly scopeLabel: string;
  readonly round: number;
  readonly changedProductionFiles: readonly string[];
  readonly changedProductionLines: number;
  readonly patch: string;
  readonly parentSpanId?: string;
}

export interface RunStage4DiffAuditResult {
  readonly blockingFindings: readonly GateFinding[];
  readonly gateResult?: GateResult;
}

function sortUnitsByTargetPathDesc(
  units: readonly CompilationUnitSpec[],
): readonly CompilationUnitSpec[] {
  return [...units].sort(
    (a, b) =>
      normalizeRelPath(b.targetPath).length - normalizeRelPath(a.targetPath).length
      || a.id.localeCompare(b.id),
  );
}

function findMostSpecificUnitForPath(
  filePath: string,
  unitsByPathDesc: readonly CompilationUnitSpec[],
): CompilationUnitSpec | undefined {
  const cleanPath = filePath.replace(/:\d+(?::\d+)?$/, '').trim();
  if (!cleanPath) return undefined;
  return unitsByPathDesc.find((unit) => isPathInsidePrefix(cleanPath, unit.targetPath));
}

/**
 * Build a concise Markdown `'Upstream Source Context'` section mapping matched
 * Stage 4 target compilation units to their read-only upstream `sourceFiles`
 * and relevant `boundaryContracts`.
 */
export function buildStage4SourceContextSection(
  input: BuildStage4SourceContextInput,
): string | undefined {
  const plan = input.plan;
  if (!plan || plan.units.length === 0) return undefined;

  const unitById = new Map<string, CompilationUnitSpec>(plan.units.map((u) => [u.id, u]));
  const unitsByPathDesc = sortUnitsByTargetPathDesc(plan.units);
  const matchedUnitIds = new Set<string>();

  for (const unitId of input.targetUnitIds ?? []) {
    if (unitById.has(unitId)) matchedUnitIds.add(unitId);
  }
  for (const finding of input.findings ?? []) {
    if (!finding.filePath) continue;
    const matched = findMostSpecificUnitForPath(finding.filePath, unitsByPathDesc);
    if (matched) matchedUnitIds.add(matched.id);
  }
  for (const changedPath of input.changedPaths ?? []) {
    const matched = findMostSpecificUnitForPath(changedPath, unitsByPathDesc);
    if (matched) matchedUnitIds.add(matched.id);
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
    'Verify behavior and edge cases directly against the mapped upstream source files above (mounted read-only) rather than improvising test-only shims or silent error/no-op defaults.',
    'Use Lore MCP to inspect additional upstream symbols or call sites when needed.',
  );

  return lines.join('\n');
}

function decodeGitCQuotedString(quoted: string): string {
  const inner = quoted.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && i + 1 < inner.length) {
      const oct = /^[0-7]{3}/.exec(inner.slice(i + 1));
      if (oct) {
        bytes.push(Number.parseInt(oct[0], 8) & 0xff);
        i += 3;
        continue;
      }
      const next = inner[i + 1]!;
      const mapped = GIT_C_ESCAPES[next];
      if (mapped !== undefined) {
        bytes.push(mapped);
      } else {
        for (const b of Buffer.from(next, 'utf8')) bytes.push(b);
      }
      i += 1;
      continue;
    }
    const code = inner.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < inner.length) {
      for (const b of Buffer.from(inner.slice(i, i + 2), 'utf8')) bytes.push(b);
      i += 1;
      continue;
    }
    for (const b of Buffer.from(inner[i]!, 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseGitHeaderPath(
  raw: string,
  prefix: 'a/' | 'b/',
  stripTimestamp = false,
): string | undefined {
  let token = raw;
  if (stripTimestamp) {
    const tabIdx = token.indexOf('\t');
    if (tabIdx >= 0) token = token.slice(0, tabIdx);
  }
  token = token.trim();
  if (!token) return undefined;
  const decoded =
    token.length >= 2 && token.startsWith('"') && token.endsWith('"')
      ? decodeGitCQuotedString(token)
      : token;
  if (decoded === '/dev/null' || decoded === 'dev/null') return undefined;
  const unprefixed = decoded.startsWith(prefix) ? decoded.slice(prefix.length) : decoded;
  if (unprefixed === '/dev/null' || unprefixed === 'dev/null') return undefined;
  const norm = normalizeRelPath(unprefixed);
  if (!norm || norm === '/dev/null' || norm === 'dev/null') return undefined;
  return norm;
}

function parseDiffGitHeader(
  line: string,
): { readonly oldPath?: string; readonly newPath?: string } | undefined {
  if (!line.startsWith('diff --git ')) return undefined;
  const rest = line.slice('diff --git '.length);
  let tokA: string;
  let tokB: string;

  if (rest.startsWith('"')) {
    let end = -1;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '\\') {
        i += 1;
        continue;
      }
      if (rest[i] === '"') {
        end = i;
        break;
      }
    }
    if (end < 0 || rest[end + 1] !== ' ') return undefined;
    tokA = rest.slice(0, end + 1);
    tokB = rest.slice(end + 2);
  } else if (rest.endsWith('"') && rest.includes(' "')) {
    const sep = rest.indexOf(' "');
    tokA = rest.slice(0, sep);
    tokB = rest.slice(sep + 1);
  } else {
    let sep = -1;
    if (rest.length % 2 === 1) {
      const mid = (rest.length - 1) / 2;
      if (
        rest[mid] === ' '
        && rest.startsWith('a/')
        && rest.slice(mid + 1).startsWith('b/')
        && rest.slice(2, mid) === rest.slice(mid + 3)
      ) {
        sep = mid;
      }
    }
    if (sep < 0) {
      sep = rest.endsWith(' /dev/null')
        ? rest.length - ' /dev/null'.length
        : rest.lastIndexOf(' b/');
    }
    if (sep < 0) return undefined;
    tokA = rest.slice(0, sep);
    tokB = rest.slice(sep + 1);
  }

  const oldPath = parseGitHeaderPath(tokA, 'a/');
  const newPath = parseGitHeaderPath(tokB, 'b/');
  return {
    ...(oldPath ? { oldPath } : {}),
    ...(newPath ? { newPath } : {}),
  };
}

function stripTestFileDiffSections(patch: string): string {
  if (!patch.includes('diff --git ')) return patch;
  const kept: string[] = [];
  let skipping = false;
  for (const line of patch.split(/\r?\n/)) {
    const header = parseDiffGitHeader(line);
    if (header) {
      const filePath = header.newPath ?? header.oldPath;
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
 * Count added and removed content lines across non-test production files in a
 * unified Git diff patch.
 */
export function countChangedProductionLines(
  patch: string,
  diffs?: readonly Pick<TreeDiffEntry, 'path'>[],
): ChangedProductionLinesResult {
  const productionFiles = new Set<string>();
  for (const d of diffs ?? []) {
    const norm = normalizeRelPath(d.path);
    if (norm && !isTestFilePath(norm)) {
      productionFiles.add(norm);
    }
  }

  let changedProductionLines = 0;
  let currentFile: string | undefined;
  let currentIsProduction = false;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;

  for (const line of patch.split(/\r?\n/)) {
    const diffHeader = parseDiffGitHeader(line);
    if (diffHeader) {
      inHunk = false;
      remainingOld = 0;
      remainingNew = 0;
      currentFile = diffHeader.newPath ?? diffHeader.oldPath;
      currentIsProduction = currentFile !== undefined && !isTestFilePath(currentFile);
      continue;
    }

    const hunkMatch = DIFF_HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      remainingOld = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      remainingNew = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      inHunk = remainingOld > 0 || remainingNew > 0;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith('--- ')) {
        const parsed = parseGitHeaderPath(line.slice(4), 'a/', true);
        if (parsed) {
          currentFile = parsed;
          currentIsProduction = !isTestFilePath(parsed);
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const parsed = parseGitHeaderPath(line.slice(4), 'b/', true);
        if (parsed) {
          currentFile = parsed;
          currentIsProduction = !isTestFilePath(parsed);
        }
        continue;
      }
      continue;
    }

    if (line.startsWith('\\')) {
      continue;
    }

    if (line.startsWith(' ') || line === '') {
      if (remainingOld > 0) remainingOld -= 1;
      if (remainingNew > 0) remainingNew -= 1;
      if (remainingOld === 0 && remainingNew === 0) inHunk = false;
      continue;
    }

    if (line.startsWith('-')) {
      if (remainingOld > 0) remainingOld -= 1;
      if (currentFile && currentIsProduction) {
        changedProductionLines += 1;
        productionFiles.add(currentFile);
      }
      if (remainingOld === 0 && remainingNew === 0) inHunk = false;
      continue;
    }

    if (line.startsWith('+')) {
      if (remainingNew > 0) remainingNew -= 1;
      if (currentFile && currentIsProduction) {
        changedProductionLines += 1;
        productionFiles.add(currentFile);
      }
      if (remainingOld === 0 && remainingNew === 0) inHunk = false;
    }
  }

  return {
    changedProductionLines,
    changedProductionFiles: [...productionFiles].sort((a, b) => a.localeCompare(b)),
  };
}

/**
 * Format blocking diff-scoped audit findings from the previous round into a
 * concise resolver prompt section.
 */
export function formatDiffAuditFindingsSection(
  findings: readonly GateFinding[],
): string | undefined {
  if (findings.length === 0) return undefined;
  const lines = [
    'The previous round promoted a substantial production diff and an incremental diff-scoped audit flagged the following blocking defect(s). Address them directly while resolving the remaining failures:',
    ...findings.map((f) => {
      const loc = f.filePath
        ? ` (${f.filePath}${f.line !== undefined ? `:${f.line}` : ''})`
        : '';
      const fix = f.suggestedFix ? ` — Suggested fix: ${f.suggestedFix}` : '';
      return `- [${f.severity.toUpperCase()}/${f.category}] \`${f.id}\`${loc}: ${f.message}${fix}`;
    }),
  ];
  return lines.join('\n');
}

/**
 * Run a focused, resilient, advisory diff-scoped Stage 4 audit on a newly
 * promoted substantial production edit so newly introduced seam bugs are
 * surfaced to the next convergence round while the diff is fresh.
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
    changedProductionLines,
    patch,
    parentSpanId,
  } = input;

  if (ctx.signal?.aborted) {
    throw new Error(`Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) cancelled`);
  }

  return runWithSpan(
    ctx,
    {
      stage: 4,
      kind: 'stage4-diff-audit',
      ...(parentSpanId ? { parentSpanId } : {}),
      label: `Diff-scoped audit (${scopeLabel}, round ${round})`,
      meta: {
        scopeLabel,
        round,
        changedProductionLines,
        changedProductionFileCount: changedProductionFiles.length,
      },
    },
    async () => {
      const start = Date.now();
      const gateName = `${scopeLabel}-diff-audit`;
      const lease = await ctx.worktreePool.acquire(commitOid, {
        leaseId: `stage4-diff-audit-${scopeLabel}-r${round}-${randomUUID().slice(0, 6)}`,
      });

      try {
        const listedFiles = changedProductionFiles.slice(0, MAX_DIFF_AUDIT_FILES_LISTED);
        const omittedFiles = changedProductionFiles.length - listedFiles.length;
        const boundedPatch = truncateDiffPatch(patch, MAX_DIFF_AUDIT_PATCH_CHARS);

        const extraSections: Record<string, string> = {
          'Diff-Scoped Stage 4 Audit Scope': [
            `Incremental diff-scoped Stage 4 audit of ${changedProductionLines} changed production line(s) across ${changedProductionFiles.length} non-test file(s) on tree \`${treeOid}\` (round ${round}).`,
            `Changed production files: ${listedFiles.map((f) => `\`${f}\``).join(', ')}${omittedFiles > 0 ? `, ... (+${omittedFiles} more)` : ''}`,
            'Inspect **strictly** for critical or major bugs introduced by this diff:',
            '- Missing production hooks, registrations, or cross-module wiring.',
            '- Silent error / `INTERNAL` / no-op fallback defaults masking real behavior.',
            '- Lock/mutex deadlocks, re-entrancy hazards, or resource leaks.',
            '- Unchecked panics, unwraps, or out-of-bounds accesses on reachable inputs.',
            '- Broken behavioral parity against the mapped upstream source files.',
            'Do NOT re-audit untouched code or report minor style nits.',
            '',
            '```diff',
            boundedPatch,
            '```',
          ].join('\n'),
        };

        const sourceContext = buildStage4SourceContextSection({
          plan: ctx.frozenPlan,
          changedPaths: changedProductionFiles,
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
            prompt,
            cwd: lease.path,
            readOnlyDirs: [lease.path, ctx.spec.source.path],
            attempt: round,
            mcpServers: ctx.getMcpServers(),
            signal: ctx.signal,
          });
        } catch (err) {
          if (ctx.signal?.aborted) {
            throw err;
          }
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
        const unitsByPathDesc = ctx.frozenPlan
          ? sortUnitsByTargetPathDesc(ctx.frozenPlan.units)
          : [];

        const unwaivedFindings = rawGate.findings.filter((f) => {
          const matchedUnitId = f.filePath
            ? findMostSpecificUnitForPath(f.filePath, unitsByPathDesc)?.id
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
            `Stage 4 diff-scoped audit (${scopeLabel}, round ${round}) flagged ${blockingFindings.length} blocking finding(s) in ${changedProductionLines} changed production line(s); forwarding to next round`,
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
            changedProductionLines,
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
