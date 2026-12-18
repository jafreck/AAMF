import { join } from 'node:path';
import { runWithSpan, type PipelineContext } from '../../runtime/context.js';
import type { ApiEvolutionBudget, ApiEvolutionCoordinator } from '../../units/api-evolution.js';
import { launchUnitResolver } from '../../units/repair.js';
import { applyUnitEditWiring } from '../../units/wiring.js';
import type { Stage3SchedulePriorities, WorkPriorityKey } from '../../../analysis/index.js';
import type { ApiChangeRequest, DiagnosticPack } from '../../../agents/index.js';
import type { DeclarativeWiringOptions } from '../../../languages/wiring.js';
import type {
  CompilationUnitSpec,
  EvidenceClass,
  FrozenPlan,
  GateFinding,
  GateResult,
  UnitAuditWip,
} from '../../../spec/index.js';
import { buildDiagnosticPack } from '../../../verification/index.js';
import { unavailableCertificationEvidence } from '../../../verification/workspace/gates.js';
import { CandidateWorkspace, type WorktreeLease } from '../../../workspace/index.js';
import { overlayScopedDelta } from '../../../workspace/paths.js';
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
  readonly withIsolatedLease: <T>(baseTreeOid: string, fn: (lease: WorktreeLease) => Promise<T>) => Promise<T>;
  readonly workspacePackageNames: readonly string[];
  readonly workerPool: Stage3WorkerPool;
  readonly schedulePriorities: Stage3SchedulePriorities;
  readonly apiEvolutionNotes: string[];
  readonly runDeterministicGates: (lease: WorktreeLease, treeOid: string) => Promise<UnitGateResults>;
  activeTreeOid: string;
  detResults: readonly GateResult[];
  evidenceClass: EvidenceClass;
}

export const UNIT_GATE_BUDGET_SCOPE = 'unit-gate';

/** Local follow-ups edit the previous candidate, but must validate the cumulative delta against the original base. */
export async function resolveUnitEdit(
  runtime: UnitGateRuntime, lease: WorktreeLease, baseTreeOid: string, allowedPaths: readonly string[],
  dispatch: {
    readonly diagnosticPack: DiagnosticPack;
    readonly label: string;
    readonly meta: { phase: 'deterministic'; attempt: number } | { phase: 'audit'; round: number }
      | { phase: 'audit-det-repair'; round: number; repairAttempt: number };
    readonly isolated: boolean;
    readonly subjectTree: string;
  },
) {
  const { ctx, unit, generation, wiringOptions, apiEvolutionNotes } = runtime;
  const { subjectTree, diagnosticPack, label, meta, isolated } = dispatch;
  const local = meta.phase === 'audit-det-repair';
  const mode = local ? 'bounded' : meta.phase === 'audit' ? 'audit' : 'unit';
  const extraSections: Record<string, string> | undefined = local
    ? { 'Preserve Semantic Fixes': 'Your semantic audit fixes are already materialized in this worktree.' }
    : apiEvolutionNotes.length ? { 'API Evolution Constraints': apiEvolutionNotes.map(n => `- ${n}`).join('\n') } : undefined;
  const prompt = await ctx.promptAssembler.assemble({
    role: 'resolver', resolverProfile: local ? 'scoped-local' : 'scoped', unitId: unit.id,
    taskContext: { targetFiles: allowedPaths, ...(extraSections ? { extraSections } : {}) },
    diagnosticPack,
  });
  const resolved = await launchUnitResolver({
    ctx, subjectTree, unitId: unit.id, generation, prompt,
    worktreePath: lease.path, cacheDir: lease.cacheDir, env: lease.env,
    attempt: diagnosticPack.attempt, label, meta,
    writablePaths: isolated ? allowedPaths.map(path => join(lease.path, path)) : undefined,
  });
  const disposition = ctx.migrationPolicy.repair.disposition({ ...resolved, cancelled: ctx.signal?.aborted, mode, isolated });
  if (disposition === 'cancelled') {
    const role = local ? 'deterministic repair' : mode === 'audit' ? 'audit resolver' : 'resolver';
    throw new Error(`Unit "${unit.id}" ${role} cancelled: ${resolved.ok ? 'cancelled' : resolved.error}`);
  }
  if (disposition === 'skip' || disposition === 'reject-api') {
    await ctx.gitRepo.materializeTreeToDir(subjectTree, lease.path);
    return { skipped: true as const, error: resolved.ok ? 'Resolver skipped' : resolved.error };
  }
  const output = resolved.output!;
  await applyUnitEditWiring(ctx, lease.path, unit.targetPath, output.wiringDelta, wiringOptions);
  const candidate = new CandidateWorkspace(ctx.gitRepo, lease.path, ctx.excludeMatcher);
  const edit = await candidate.snapshotScoped(unit.id, baseTreeOid, allowedPaths, ctx.languagePack);
  const changed = !edit.violation && edit.treeOid !== baseTreeOid;
  if (disposition === 'defer-api' || (edit.violation && !output.apiChangeRequest)) {
    await ctx.gitRepo.materializeTreeToDir(subjectTree, lease.path);
  }
  return { skipped: false as const, disposition, resolved, output, edit, changed };
}

export async function dispatchUnitGateApiEvolution(
  runtime: UnitGateRuntime,
  req: ApiChangeRequest,
  attempt: number,
  sourceLabel: string,
  replayable = false,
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
    () => replayable
      ? runtime.apiEvolution.evolve(unit.id, req, attempt, { replayable })
      : runtime.apiEvolution.evolve(unit.id, req, attempt),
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
  const { ctx, unit, ensureLease, runDeterministicGates } = runtime;
  const lease = await ensureLease(tree);
  await ctx.gitRepo.materializeTreeToDir(tree, lease.path);
  const det = await runDeterministicGates(lease, tree);
  if (!det.passed) {
    throw new Error(`Unit "${unit.id}" failed verification after API rebase: ${buildDiagnosticPack(det.failedResults).summary}`);
  }
  runtime.detResults = det.results;
  runtime.evidenceClass = det.evidenceClass;
}

/** A rejected API request does not discard valid local work. A merged request changes its verification subject. */
export async function evolveResolverEdit(
  runtime: UnitGateRuntime, request: ApiChangeRequest, attempt: number, source: string, editTree?: string,
) {
  const { ctx, unit, activeTreeOid, ensureLease, runDeterministicGates } = runtime;
  const { rebasedTreeOid, note } = await dispatchUnitGateApiEvolution(runtime, request, attempt, source);
  if (!editTree) return { rebasedTreeOid, note };
  if (rebasedTreeOid) {
    const lease = await ensureLease(rebasedTreeOid);
    const overlay = await overlayScopedDelta(ctx.gitRepo, activeTreeOid, editTree, rebasedTreeOid, [unit.targetPath]);
    await ctx.gitRepo.materializeTreeToDir(overlay, lease.path);
    return { rebasedTreeOid, overlay, lease };
  }
  const recheck = await runDeterministicGates(await ensureLease(editTree), editTree);
  return { note, recheck };
}

export async function dispatchPendingAuditRequests(
  runtime: UnitGateRuntime,
  checkpoint: UnitAuditWip,
): Promise<UnitAuditWip> {
  let state = checkpoint;
  const requests = checkpoint.pendingApiChangeRequests ?? [];
  for (const [index, request] of requests.entries()) {
    const { round } = checkpoint;
    const source = round === 1 ? 'Sweep 1 auditor' : `re-audit round ${round - 1} auditor`;
    const evo = await dispatchUnitGateApiEvolution(runtime, request, round, source, true);
    const rebasedTree = evo.merged ? evo.rebasedTreeOid : undefined;
    const stopped = !rebasedTree && runtime.unitApiBudget.isExhaustedOrStalled(UNIT_GATE_BUDGET_SCOPE);
    state = { ...state, pendingApiChangeRequests: stopped ? [] : requests.slice(index + 1) };
    if (rebasedTree) {
      runtime.activeTreeOid = rebasedTree;
      await verifyRetainedTree(runtime, runtime.activeTreeOid);
    }
    if (rebasedTree && runtime.onUnitTreeUpdated) {
      await runtime.onUnitTreeUpdated(runtime.activeTreeOid, 'unit-gate-audit-rebase', state);
    } else {
      await runtime.saveAuditWip?.(state);
    }
    if (stopped) break;
  }
  return state;
}

export async function runUnitDeterministicGatePhase(runtime: UnitGateRuntime): Promise<void> {
  const {
    ctx, unit, generation, ensureLease, releaseLease, acquireOrYieldSlot,
    schedulePriorities, runDeterministicGates,
  } = runtime;
  const maxDeterministicAttempts = 1 + ctx.spec.verification.maxUnitRetries;
  let lastDetError = `Unit deterministic gates failed for "${unit.id}"`;

  deterministicAttempts: for (let attempt = 1; attempt <= maxDeterministicAttempts; attempt++) {
    if (attempt > 1) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-gate:${attempt}`),
        releaseLease,
      );
    }
    const detLease = await ensureLease(runtime.activeTreeOid);
    const det = await runDeterministicGates(detLease, runtime.activeTreeOid);
    runtime.detResults = det.results;
    runtime.evidenceClass = det.evidenceClass;

    if (det.passed) return;

    const pack = buildDiagnosticPack(det.failedResults);
    const unavailable = unavailableCertificationEvidence(det.failedResults);
    lastDetError = unavailable ? `${pack.summary}: ${unavailable.message}` : pack.summary;
    if (unavailable || attempt >= maxDeterministicAttempts) break;

    for (let constraintRetry = 0; constraintRetry < 2; constraintRetry++) {
      await acquireOrYieldSlot(
        schedulePriorities.getUnitGatePriority(unit.id, `det-resolver:${attempt}:${constraintRetry}`),
        releaseLease,
      );
      const resolverLease = await ensureLease(runtime.activeTreeOid);
      const result = await resolveUnitEdit(runtime, resolverLease, runtime.activeTreeOid, [unit.targetPath], {
        subjectTree: runtime.activeTreeOid, isolated: false,
        label: `Unit deterministic resolver: ${unit.id} (attempt ${attempt})`,
        meta: { attempt, phase: 'deterministic' },
        diagnosticPack: {
          attempt, reason: `Unit "${unit.id}" deterministic gate failure`,
          commandOutput: pack.commandOutput ?? pack.summary, findings: pack.findings,
        },
      });
      if (result.skipped) {
        lastDetError = result.error;
        break;
      }
      const { output, resolved, edit, changed } = result;
      if (result.disposition === 'dispatch-api' && output.apiChangeRequest) {
        const evo = await evolveResolverEdit(
          runtime, output.apiChangeRequest, attempt, `deterministic resolver (attempt ${attempt})`, changed ? edit.treeOid : undefined,
        );
        if (evo.rebasedTreeOid) {
          if (evo.overlay) {
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver preserved and rebased ${edit.diffs.length} scoped file edit(s) onto evolved upstream`,
            );
          }
          runtime.activeTreeOid = evo.overlay ?? evo.rebasedTreeOid;
          await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-rebase');
          break;
        }
        if (evo.note) lastDetError = evo.note;
        const recheckDet = evo.recheck;
        if (recheckDet) {
          const unavailableOnRecheck = unavailableCertificationEvidence(recheckDet.failedResults);
          if (unavailableOnRecheck) {
            runtime.detResults = recheckDet.results;
            lastDetError = unavailableOnRecheck.message;
            break deterministicAttempts;
          }
          if (recheckDet.passed) {
            runtime.activeTreeOid = edit.treeOid;
            runtime.detResults = recheckDet.results;
            runtime.evidenceClass = recheckDet.evidenceClass;
            await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-resolver');
            ctx.logger.info(
              `Unit "${unit.id}" deterministic resolver apiChangeRequest rejected, but ${edit.diffs.length} valid compiling scoped edit(s) passed gates — preserving edits`,
            );
            return;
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

      if (changed) {
        runtime.activeTreeOid = edit.treeOid;
        await runtime.onUnitTreeUpdated?.(runtime.activeTreeOid, 'unit-gate-det-resolver');
        if (!resolved.ok) {
          ctx.logger.info(
            `Unit "${unit.id}" deterministic resolver reported partial progress on attempt ${attempt}; preserving ${edit.diffs.length} scoped file edit(s) for next round`,
          );
        }
      } else if (!edit.violation && !resolved.ok) {
        lastDetError = resolved.error;
      }
      break;
    }
  }

  ctx.ledger.upsertUnit(generation, {
    unitId: unit.id,
    packageName: unit.packageName,
    targetPath: unit.targetPath,
    status: 'blocked',
  });
  throw new Error(`Unit "${unit.id}" blocked on deterministic gate failure: ${lastDetError}`);
}
