import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { UnitRepairEngine } from '../../units/repair.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import type { ApiChangeRequest } from '../../../agents/index.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import { getMigrationPolicy } from '../../../policy/index.js';
import type {
  CompilationUnitSpec,
  EvidenceClass,
  FrozenPlan,
  GateFinding,
  GateResult,
  UnitAuditApiRequest,
  UnitAuditWip,
} from '../../../spec/index.js';
import { buildDiagnosticPack, recordGateResultsToLedger } from '../../../verification/index.js';
import type { WorktreeLease } from '../../../workspace/index.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
import { bestEffortObservability } from '../../../util/error-policy.js';
import type { Stage3WorkerLease, Stage3WorkerPool } from './ready-units.js';

export interface UnitGateOutcome {
  readonly certStatus: 'certified' | 'provisional';
  readonly evidenceClass: EvidenceClass;
  readonly treeOid: string;
  readonly checks: readonly GateResult[];
  readonly openAuditDebt: readonly GateFinding[];
}

export interface UnitGateResults {
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly failedResults: readonly GateResult[];
  readonly evidenceClass: EvidenceClass;
}

export interface UnitGateRuntime {
  readonly ctx: PipelineContext;
  readonly plan: FrozenPlan;
  readonly unit: CompilationUnitSpec;
  readonly generation: number;
  readonly wiringOptions: DeclarativeWiringOptions;
  readonly ensureLease: (activeTreeOid: string) => Promise<WorktreeLease>;
  readonly releaseLease: () => Promise<void>;
  readonly acquireOrYieldSlot: (
    priority: WorkPriorityKey,
    onBeforeWait?: () => Promise<void> | void,
  ) => Promise<Stage3WorkerLease>;
  readonly releaseSlot: () => void;
  readonly apiEvolution: ApiEvolutionCoordinator;
  readonly unitApiBudget: ApiEvolutionBudget;
  readonly onUnitRebased: (activeTreeOid: string) => Promise<{ readonly rebasedTreeOid: string }>;
  readonly onUnitTreeUpdated?: (updatedTreeOid: string, reason: string, auditWip?: UnitAuditWip) => Promise<void>;
  readonly saveAuditWip?: (state: UnitAuditWip) => Promise<void>;
  readonly withIsolatedLease?: <T>(baseTreeOid: string, fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly apiEvolutionNotes: string[];
  readonly runDeterministicGates: (
    worktreePath: string,
    treeOid: string,
    env: Readonly<Record<string, string>>,
    cacheDir: string | undefined,
  ) => Promise<UnitGateResults>;
  activeTreeOid: string;
  detResults: readonly GateResult[];
  evidenceClass: EvidenceClass;
}

export const UNIT_GATE_BUDGET_SCOPE = 'unit-gate';

export function buildApiEvolutionConstraintSection(
  notes: readonly string[],
): { readonly extraSections: Readonly<Record<string, string>> } | Record<string, never> {
  return notes.length > 0
    ? { extraSections: { 'API Evolution Constraints': notes.map((n) => `- ${n}`).join('\n') } }
    : {};
}

export async function dispatchUnitGateApiEvolution(
  runtime: UnitGateRuntime,
  req: ApiChangeRequest,
  attempt: number,
  sourceLabel: string,
): Promise<{ readonly merged: boolean; readonly rebasedTreeOid?: string; readonly note?: string }> {
  const { ctx, unit, unitApiBudget, apiEvolutionNotes, acquireOrYieldSlot, releaseLease, schedulePriorities } = runtime;
  const check = unitApiBudget.tryAcquire(req, UNIT_GATE_BUDGET_SCOPE);
  if (!check.allowed) {
    const note = `${check.reason!}. Resolve remaining issues strictly inside "${unit.targetPath}" without re-requesting this upstream API evolution.`;
    ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel} apiChangeRequest not dispatched: ${check.reason}`);
    if (!apiEvolutionNotes.includes(note)) apiEvolutionNotes.push(note);
    return { merged: false, note };
  }

  await acquireOrYieldSlot(
    schedulePriorities.getUnitGatePriority(unit.id, `api-evo:${attempt}:${sourceLabel}`),
    releaseLease,
  );
  const evo = await runWithSpan(
    ctx,
    {
      stage: 3,
      kind: 'api-evolution',
      unitId: unit.id,
      label: `API evolution: ${unit.id} -> ${req.targetUnit}`,
      meta: { targetUnit: req.targetUnit, attempt, source: sourceLabel },
    },
    () => runtime.apiEvolution.evolve(unit.id, req, attempt),
  );
  unitApiBudget.recordOutcome(evo.merged, UNIT_GATE_BUDGET_SCOPE);
  if (evo.merged) {
    const rebased = await runtime.onUnitRebased(runtime.activeTreeOid);
    return { merged: true, rebasedTreeOid: rebased.rebasedTreeOid };
  }

  const note = `Upstream API evolution for "${req.targetUnit}" did not merge: ${evo.error ?? 'unknown error'}. Resolve remaining issues strictly inside "${unit.targetPath}".`;
  ctx.logger.warn(`Unit "${unit.id}" ${sourceLabel}: ${note}`);
  if (!apiEvolutionNotes.includes(note)) apiEvolutionNotes.push(note);
  return { merged: false, note };
}

export async function verifyRetainedTree(runtime: UnitGateRuntime, tree: string): Promise<void> {
  const { ctx, unit, generation, ensureLease, runDeterministicGates } = runtime;
  const lease = await ensureLease(tree);
  await ctx.gitRepo.materializeTreeToDir(tree, lease.path);
  const det = await runDeterministicGates(lease.path, tree, lease.env, lease.cacheDir);
  recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);
  if (!det.passed) {
    throw new Error(`Unit "${unit.id}" failed verification after API rebase: ${buildDiagnosticPack(det.failedResults).summary}`);
  }
  runtime.detResults = det.results;
  runtime.evidenceClass = det.evidenceClass;
}

function patchAuditApiRequest(
  state: UnitAuditWip,
  id: string,
  patch: Partial<Pick<UnitAuditApiRequest, 'status' | 'note'>>,
): UnitAuditWip {
  return { ...state, apiRequests: state.apiRequests.map((entry) => entry.id === id ? { ...entry, ...patch } : entry) };
}

/** Append API requests to the durable audit ledger; callers persist the returned state before dispatch. */
export function queueAuditApiRequests(
  state: UnitAuditWip,
  requests: readonly ApiChangeRequest[],
  source: string,
  groupId?: string,
): UnitAuditWip {
  const offset = state.apiRequests.length;
  return {
    ...state,
    apiRequests: [
      ...state.apiRequests,
      ...requests.map((request, index): UnitAuditApiRequest => ({
        id: `api-${offset + index + 1}`,
        request,
        round: state.round,
        source,
        ...(groupId ? { groupId } : {}),
        status: 'pending',
      })),
    ],
  };
}

/** Mark a merged request as rebased and verified; the caller persists the state with the new tree. */
export function markAuditApiRequestApplied(state: UnitAuditWip, id: string, checkpointTree: string): UnitAuditWip {
  return { ...patchAuditApiRequest(state, id, { status: 'applied' }), checkpointTree };
}

/** Re-account recorded dispositions after resume: budget usage and API Evolution Constraints notes. */
export function restoreAuditApiLedger(runtime: UnitGateRuntime, state: UnitAuditWip): void {
  for (const entry of state.apiRequests) {
    if (entry.status === 'merged' || entry.status === 'applied') {
      runtime.unitApiBudget.restore(entry.request, true, UNIT_GATE_BUDGET_SCOPE);
    } else if (entry.status === 'failed') {
      runtime.unitApiBudget.restore(entry.request, false, UNIT_GATE_BUDGET_SCOPE);
    }
    if (entry.note && !runtime.apiEvolutionNotes.includes(entry.note)) runtime.apiEvolutionNotes.push(entry.note);
  }
}

export async function persistAuditTree(runtime: UnitGateRuntime, state: UnitAuditWip, reason: string): Promise<void> {
  if (runtime.onUnitTreeUpdated) await runtime.onUnitTreeUpdated(runtime.activeTreeOid, reason, state);
  else await runtime.saveAuditWip?.(state);
}

/**
 * Drive one recorded audit API request to a durable disposition. Pending requests are
 * dispatched replayably (committed receipts dedupe), the disposition is persisted
 * before the unit rebases, and `merged` requests rebase the unit idempotently.
 */
export async function settleAuditApiRequest(
  runtime: UnitGateRuntime,
  checkpoint: UnitAuditWip,
  id: string,
): Promise<{ readonly state: UnitAuditWip; readonly outcome: 'merged' | 'applied' | 'rejected' }> {
  const { ctx, unit, unitApiBudget, apiEvolutionNotes, acquireOrYieldSlot, releaseLease, schedulePriorities } = runtime;
  let state = checkpoint;
  const entry = state.apiRequests.find((item) => item.id === id);
  if (!entry) throw new Error(`Unit "${unit.id}" audit API request "${id}" is not recorded`);
  if (entry.status === 'applied') return { state, outcome: 'applied' };
  if (entry.status === 'failed' || entry.status === 'refused') return { state, outcome: 'rejected' };
  const reject = async (status: 'failed' | 'refused', note: string) => {
    ctx.logger.warn(`Unit "${unit.id}" ${entry.source}: ${note}`);
    if (!apiEvolutionNotes.includes(note)) apiEvolutionNotes.push(note);
    state = patchAuditApiRequest(state, id, { status, note });
    await runtime.saveAuditWip?.(state);
    return { state, outcome: 'rejected' as const };
  };

  if (entry.status === 'pending') {
    const req = entry.request;
    const check = unitApiBudget.tryAcquire(req, UNIT_GATE_BUDGET_SCOPE);
    if (!check.allowed) {
      return reject('refused', `${check.reason!}. Resolve remaining issues strictly inside "${unit.targetPath}" without re-requesting this upstream API evolution.`);
    }
    await acquireOrYieldSlot(
      schedulePriorities.getUnitGatePriority(unit.id, `api-evo:${entry.round}:${entry.source}`),
      releaseLease,
    );
    const evo = await runWithSpan(
      ctx,
      {
        stage: 3,
        kind: 'api-evolution',
        unitId: unit.id,
        label: `API evolution: ${unit.id} -> ${req.targetUnit}`,
        meta: { targetUnit: req.targetUnit, attempt: entry.round, source: entry.source },
      },
      () => runtime.apiEvolution.evolve(unit.id, req, entry.round, { replayable: true }),
    );
    unitApiBudget.recordOutcome(evo.merged, UNIT_GATE_BUDGET_SCOPE);
    if (!evo.merged) {
      return reject('failed', `Upstream API evolution for "${req.targetUnit}" did not merge: ${evo.error ?? 'unknown error'}. Resolve remaining issues strictly inside "${unit.targetPath}".`);
    }
    state = patchAuditApiRequest(state, id, { status: 'merged' });
    await runtime.saveAuditWip?.(state);
  }

  const rebased = await runtime.onUnitRebased(runtime.activeTreeOid);
  runtime.activeTreeOid = rebased.rebasedTreeOid;
  return { state, outcome: 'merged' };
}

/** Settle auditor-emitted (non-group) audit API requests in ledger order. */
export async function dispatchPendingAuditRequests(
  runtime: UnitGateRuntime,
  checkpoint: UnitAuditWip,
): Promise<UnitAuditWip> {
  let state = checkpoint;
  for (const entry of checkpoint.apiRequests) {
    if (entry.groupId || (entry.status !== 'pending' && entry.status !== 'merged')) continue;
    const current = state.checkpointTree === runtime.activeTreeOid || entry.status === 'merged';
    const settled = await settleAuditApiRequest(runtime, state, entry.id);
    state = settled.state;
    if (settled.outcome !== 'merged') continue;
    await verifyRetainedTree(runtime, runtime.activeTreeOid);
    state = markAuditApiRequestApplied(state, entry.id, current ? runtime.activeTreeOid : state.checkpointTree);
    await persistAuditTree(runtime, state, 'unit-gate-audit-rebase');
  }
  return state;
}

export async function runUnitDeterministicGatePhase(runtime: UnitGateRuntime): Promise<void> {
  const {
    ctx, unit, generation, wiringOptions, ensureLease, releaseLease, acquireOrYieldSlot,
    schedulePriorities, apiEvolutionNotes, runDeterministicGates,
  } = runtime;
  const policyEngine = getMigrationPolicy(ctx);
  const maxDeterministicAttempts = 1 + ctx.spec.verification.maxUnitRetries;
  let lastDetError = `Unit deterministic gates failed for "${unit.id}"`;
  let detPassed = false;

  for (let attempt = 1; attempt <= maxDeterministicAttempts; attempt++) {
    if (attempt > 1) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-gate:${attempt}`),
        releaseLease,
      );
    }
    const detLease = await ensureLease(runtime.activeTreeOid);
    const det = await runDeterministicGates(detLease.path, runtime.activeTreeOid, detLease.env, detLease.cacheDir);
    runtime.detResults = det.results;
    runtime.evidenceClass = det.evidenceClass;
    recordGateResultsToLedger(ctx, generation, 'unit', unit.id, det.results);

    if (det.passed) {
      detPassed = true;
      break;
    }

    const pack = buildDiagnosticPack(det.failedResults);
    lastDetError = pack.summary;
    if (attempt >= maxDeterministicAttempts) break;

    for (let constraintRetry = 0; constraintRetry < 2; constraintRetry++) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-resolver:${attempt}:${constraintRetry}`),
        releaseLease,
      );
      const resolverLease = await ensureLease(runtime.activeTreeOid);
      const resolverPrompt = await ctx.promptAssembler.assemble({
        role: 'resolver',
        unitId: unit.id,
        taskContext: {
          targetFiles: [unit.targetPath],
          ...buildApiEvolutionConstraintSection(apiEvolutionNotes),
        },
        diagnosticPack: {
          attempt,
          reason: `Unit "${unit.id}" deterministic gate failure`,
          commandOutput: pack.commandOutput ?? pack.summary,
          findings: pack.findings,
        },
      });
      const resolved = await new UnitRepairEngine(ctx).launch({
        unitId: unit.id,
        generation,
        prompt: resolverPrompt,
        worktreePath: resolverLease.path,
        cacheDir: resolverLease.cacheDir,
        env: resolverLease.env,
        attempt,
        label: `Unit deterministic resolver: ${unit.id} (attempt ${attempt})`,
        meta: { attempt, phase: 'deterministic' },
      });

      const disposition = policyEngine.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode: 'unit' });
      if (disposition === 'cancelled') {
        throw new Error(`Unit "${unit.id}" resolver cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
      }
      if (disposition === 'skip') {
        lastDetError = resolved.ok ? 'Resolver skipped' : resolved.error;
        await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, resolverLease.path);
        break;
      }

      const resolverOut = resolved.ok ? resolved.output : resolved.output!;
      const finalized = await new UnitRepairEngine(ctx).finalize({
        unit,
        worktreePath: resolverLease.path,
        baseTreeOid: runtime.activeTreeOid,
        allowedPaths: [unit.targetPath],
        wiringDelta: resolverOut.wiringDelta,
        wiringOptions,
      });
      const hasValidScopedEdits =
        finalized.violation === undefined && finalized.treeOid !== runtime.activeTreeOid;

      if (disposition === 'dispatch-api' && resolverOut.apiChangeRequest) {
        const evo = await dispatchUnitGateApiEvolution(
          runtime,
          resolverOut.apiChangeRequest,
          attempt,
          `deterministic resolver (attempt ${attempt})`,
        );
        if (evo.merged && evo.rebasedTreeOid) {
          let nextTreeOid = evo.rebasedTreeOid;
          const postEvoLease = await ensureLease(evo.rebasedTreeOid);
          if (hasValidScopedEdits) {
            nextTreeOid = await overlayScopedDelta(
              ctx.gitRepo,
              runtime.activeTreeOid,
              finalized.treeOid,
              evo.rebasedTreeOid,
              [unit.targetPath],
            );
            await ctx.gitRepo.materializeTreeToDir(nextTreeOid, postEvoLease.path);
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver preserved and rebased ${finalized.diffs.length} scoped file edit(s) onto evolved upstream`,
            );
          }
          runtime.activeTreeOid = nextTreeOid;
          await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-rebase');
          break;
        }
        if (evo.note) lastDetError = evo.note;
        if (hasValidScopedEdits) {
          const postEvoLease = await ensureLease(finalized.treeOid);
          const recheckDet = await runDeterministicGates(
            postEvoLease.path, finalized.treeOid, postEvoLease.env, postEvoLease.cacheDir,
          );
          recordGateResultsToLedger(ctx, generation, 'unit', unit.id, recheckDet.results);
          if (recheckDet.passed) {
            runtime.activeTreeOid = finalized.treeOid;
            runtime.detResults = recheckDet.results;
            runtime.evidenceClass = recheckDet.evidenceClass;
            detPassed = true;
            await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-resolver');
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver apiChangeRequest rejected, but ${finalized.diffs.length} valid compiling scoped edit(s) passed gates — preserving edits`,
            );
            break;
          }
        }
        const resetLease = await ensureLease(runtime.activeTreeOid);
        await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, resetLease.path);
        if (constraintRetry === 0) {
          ctx.logger.info(
            `Unit "${unit.id}" retrying deterministic resolver (attempt ${attempt}) once with API Evolution Constraints injected`,
          );
          continue;
        }
        break;
      }

      if (finalized.violation === undefined) {
        if (finalized.treeOid !== runtime.activeTreeOid) {
          runtime.activeTreeOid = finalized.treeOid;
          await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-resolver');
          if (!resolved.ok) {
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver reported partial progress on attempt ${attempt}; preserving ${finalized.diffs.length} scoped file edit(s) for next round`,
            );
          }
        } else if (!resolved.ok) {
          lastDetError = resolved.error;
        }
      } else {
        await ctx.gitRepo.materializeTreeToDir(runtime.activeTreeOid, resolverLease.path);
      }
      break;
    }
    if (detPassed) break;
  }

  if (!detPassed) {
    ctx.ledger.upsertUnit(generation, {
      unitId: unit.id,
      packageName: unit.packageName,
      targetPath: unit.targetPath,
      status: 'blocked',
    });
    ctx.progress.onUnitFailed(unit.id);
    await bestEffortObservability(
      `Stage 3 deterministic block progress snapshot for unit ${unit.id}`,
      () => ctx.progress.writeSnapshot(ctx.stateDir),
      ctx.logger,
    );
    throw new Error(`Unit "${unit.id}" blocked on deterministic gate failure: ${lastDetError}`);
  }
}
