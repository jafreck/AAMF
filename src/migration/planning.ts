import {
  SemanticCorrection,
  type Plan,
  type PlanPatch,
  type Result,
  type Revision,
  type Unit,
} from '../contracts.ts';
import { copyAssets, deliverables } from '../knowledge/assets.ts';
import { applyPlanPatch, sourceManifest, validatePlan } from '../knowledge/index.ts';
import { language } from '../languages/index.ts';
import { reviewSelection } from '../policy/context.ts';
import { gateDiagnostics } from '../policy/repair.ts';
import { canonical } from '../spec.ts';
import {
  activatePlan,
  activePlan,
  checkpoint,
  hasCheckpoint,
  latestCheckpoint,
  listPlans,
  proposedPlan,
  recordCheckpoint,
  recordProposal,
  recordSource,
  type PlanRecord,
} from '../state/checkpoints.ts';
import {
  completeStep,
  failStep,
  listUnitStates,
  recordGateRuns,
  resetUnitForReplan,
  startStep,
} from '../state/execution.ts';
import { launchStageAgent, type RetryPrevious } from './invocation.ts';
import { pathsOverlap } from './locks.ts';
import { classifyGates, formatAndReconcile } from './repair.ts';
import { ReplanBudgetExhaustedError, type Services } from './services.ts';

export type PlanDiffDisposition = 'unchanged' | 'reverify' | 'rebuild';

function unitCodeSignature(unit: Unit, plan: Plan): string {
  const obligations = new Map(plan.obligations.map(item => [item.id, item.description]));
  const referenced = [...new Set(unit.tasks.flatMap(task => task.obligations))].sort()
    .map(id => [id, obligations.get(id) ?? null]);
  const tasks = [...unit.tasks]
    .map(task => ({
      sources: [...task.sources].sort(),
      ranges: task.ranges
        ? [...task.ranges].sort((a, b) => a.path.localeCompare(b.path) || a.start - b.start || a.end - b.end)
        : undefined,
      obligations: [...task.obligations].sort(),
      paths: [...task.paths].sort(),
    }))
    .sort((a, b) => canonical(a).localeCompare(canonical(b)));
  return canonical({
    root: unit.root,
    packageName: unit.packageName ?? null,
    contract: unit.contract,
    externalContract: unit.externalContract ?? null,
    publicBoundary: unit.publicBoundary ?? false,
    symbolOwnership: unit.symbolOwnership ?? null,
    obligations: referenced,
    tasks,
  });
}

function sortedDeps(unit: Unit): string[] {
  return [...unit.dependsOn].sort();
}

export function diffPlans(prev: Plan, next: Plan): Map<string, PlanDiffDisposition> {
  const prevById = new Map(prev.units.map(unit => [unit.id, unit]));
  const nextById = new Map(next.units.map(unit => [unit.id, unit]));
  const memo = new Map<string, PlanDiffDisposition>();
  const visiting = new Set<string>();

  function resolve(id: string): PlanDiffDisposition {
    const cached = memo.get(id);
    if (cached) return cached;
    if (visiting.has(id)) return 'rebuild';
    visiting.add(id);
    const nextUnit = nextById.get(id)!;
    const prevUnit = prevById.get(id);
    let disposition: PlanDiffDisposition;
    if (!prevUnit || unitCodeSignature(prevUnit, prev) !== unitCodeSignature(nextUnit, next)) {
      disposition = 'rebuild';
    } else if (canonical(sortedDeps(prevUnit)) !== canonical(sortedDeps(nextUnit))) {
      disposition = 'reverify';
    } else {
      disposition = nextUnit.dependsOn.some(dep => resolve(dep) !== 'unchanged') ? 'reverify' : 'unchanged';
    }
    visiting.delete(id);
    memo.set(id, disposition);
    return disposition;
  }

  for (const unit of next.units) resolve(unit.id);
  return memo;
}

function prepare(s: Services, input: Plan) {
  const validated = (s.validatePlan ?? validatePlan)(s.spec, s.source, input);
  const assets = deliverables(s.spec);
  return { plan: validated, assets };
}

function validateProposalOutput(s: Services, output: Result) {
  if (output.status !== 'pass' || output.findings.length || !output.plan) return;
  try {
    prepare(s, output.plan);
  } catch (error) {
    throw new SemanticCorrection(error instanceof Error ? error.message : String(error), output);
  }
}

export async function initialize(s: Services): Promise<void> {
  if (hasCheckpoint(s.writer.db, 'init', s.writer.generation)) return;
  const first = await s.git.initial();
  await s.git.pin(first);
  const initStep = startStep(s.writer, { stage: 0, kind: 'init', name: 'init', base: first });
  recordSource(s.writer, {
    fingerprint: s.source.fingerprint,
    baseline: s.baseline ?? null,
    manifest: sourceManifest(s.source) ?? null,
    overview: s.source.overview,
  });
  completeStep(s.writer, initStep.id, { result: first, summary: 'Source indexed' });
  recordCheckpoint(s.writer, { name: 'init', stage: 0, revision: first, stepId: initStep.id });
}

export async function plan(s: Services, signal: AbortSignal): Promise<void> {
  if (hasCheckpoint(s.writer.db, 'plan', s.writer.generation)) return;
  const initCp = checkpoint(s.writer.db, 'init', s.writer.generation) ?? latestCheckpoint(s.writer.db, s.writer.generation);
  if (!initCp) throw new Error('Planning requires init checkpoint');
  const base: Revision = { commit: initCp.commit, tree: initCp.tree };
  const maxAttempts = 1 + s.spec.verification.maxUnitVerifyRepairs;
  let lastError: string | undefined;
  let previous: RetryPrevious | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted();
    const planStep = startStep(s.writer, { stage: 1, kind: 'plan', name: 'plan', base });
    try {
      const response = await s.git.checkout(base, cwd => launchStageAgent(s, {
        step: planStep,
        role: 'planner',
        target: base,
        cwd,
        signal,
        scope: [],
        planId: null,
        previous,
        brief: {
          job: 'proposal',
          contextScope: { kind: 'run' },
          proposal: { testPatterns: language(s.spec, s.spec.target.language).testPatterns },
        },
        validate: output => validateProposalOutput(s, output),
      }));
      const { output } = response;
      if (output.status !== 'pass' || output.findings.length || !output.plan) {
        lastError = output.summary || 'Planner returned failed status';
        previous = {
          error: lastError,
          summary: output.summary,
          findings: output.findings.length ? output.findings : undefined,
          proposal: output.plan,
        };
        failStep(s.writer, planStep.id, lastError, { result: base, summary: output.summary });
        continue;
      }
      const { plan: validated } = prepare(s, output.plan);
      recordProposal(s.writer, {
        plan: validated,
        requirements: s.spec.requirements,
        guidance: s.spec.guidance,
      });
      completeStep(s.writer, planStep.id, { result: base, summary: output.summary });
      recordCheckpoint(s.writer, {
        name: 'plan',
        stage: 1,
        revision: base,
        parent: initCp.id,
        stepId: planStep.id,
      });
      return;
    } catch (error) {
      if (error instanceof SemanticCorrection) {
        lastError = error.message;
        const rejected = error.response && typeof error.response === 'object' && 'plan' in error.response
          ? (error.response as Result).plan
          : undefined;
        previous = { error: lastError, proposal: rejected };
        failStep(s.writer, planStep.id, lastError, { result: base });
        continue;
      }
      failStep(s.writer, planStep.id, String(error), { result: base });
      throw error;
    }
  }
  throw new Error(`No valid plan: ${lastError ?? 'no attempts'}`);
}

async function verifyProtectedUnchanged(
  s: Services,
  base: Revision,
  candidate: Revision,
  protectedPaths: readonly string[],
): Promise<string | undefined> {
  if (!protectedPaths.length) return undefined;
  const before = await s.git.entries(base);
  const after = await s.git.entries(candidate);
  for (const guard of protectedPaths) {
    for (const file of new Set([...before.keys(), ...after.keys()])) {
      if (!pathsOverlap(guard, file)) continue;
      const a = before.get(file);
      const b = after.get(file);
      if (a?.blob !== b?.blob || a?.mode !== b?.mode) return file;
    }
  }
  return undefined;
}

async function runScaffoldAttempt(
  s: Services,
  options: {
    stage: number;
    name: string;
    base: Revision;
    plan: Plan;
    mode: 'initial' | 'replan';
    deliverablePaths?: readonly string[];
    addedUnits?: readonly string[];
    removedUnits?: readonly string[];
    preservedUnits?: readonly string[];
    protectedPaths: readonly string[];
  },
  signal: AbortSignal,
): Promise<{ revision: Revision; stepId: number }> {
  const maxAttempts = 1 + s.spec.verification.maxUnitVerifyRepairs;
  let previous: RetryPrevious | undefined;
  let lastError: string | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted();
    const scaffoldStep = startStep(s.writer, {
      stage: options.stage,
      kind: 'scaffold',
      name: options.name,
      base: options.base,
    });
    try {
      const candidate = await s.git.checkout(options.base, async cwd => {
        const { output } = await launchStageAgent(s, {
          step: scaffoldStep,
          role: 'implementer',
          target: options.base,
          cwd,
          signal,
          scope: ['.'],
          ownedPaths: ['.'],
          previous,
          brief: {
            design: options.plan,
            job: 'scaffold',
            contextScope: { kind: 'workspace' },
            selection: {
              details: {
                scaffold: {
                  mode: options.mode,
                  ...(options.deliverablePaths ? { deliverables: options.deliverablePaths } : {}),
                  ...(options.addedUnits ? { addedUnits: options.addedUnits } : {}),
                  ...(options.removedUnits ? { removedUnits: options.removedUnits } : {}),
                  ...(options.preservedUnits ? { preservedUnits: options.preservedUnits } : {}),
                },
              },
            },
          },
        });
        if (output.status !== 'pass') {
          return { ok: false as const, error: output.summary || 'Scaffold returned failed status', summary: output.summary };
        }
        const captured = await s.git.captureEdits(cwd, options.base, ['.'], options.name);
        await s.git.pin(captured.revision);
        return { ok: true as const, revision: captured.revision, summary: output.summary };
      });

      if (!candidate.ok) {
        lastError = candidate.error;
        previous = { error: lastError, summary: candidate.summary };
        failStep(s.writer, scaffoldStep.id, lastError, { result: options.base, summary: candidate.summary });
        continue;
      }

      const violated = await verifyProtectedUnchanged(s, options.base, candidate.revision, options.protectedPaths);
      if (violated) {
        lastError = `Scaffold modified protected path: ${violated}`;
        previous = { error: lastError, base: options.base, edited: candidate.revision };
        failStep(s.writer, scaffoldStep.id, lastError, { result: candidate.revision });
        continue;
      }

      const changed = await s.git.changed(options.base, candidate.revision);
      const formatted = await formatAndReconcile(
        s,
        candidate.revision,
        changed.length ? changed : ['.'],
        `${options.name}:format`,
        signal,
      );

      const gates = await s.git.checkout(formatted, cwd => s.pool.run(
        0,
        () => s.verify({
          cwd,
          sourceRoot: s.source.root,
          baseline: s.baseline,
          stage: options.stage,
          signal,
          scope: 'scaffold',
          units: options.plan.units,
          tree: formatted.tree,
          profile: s.writer.profile,
        }),
        signal,
      ));

      const classified = classifyGates(gates, 'scaffold', options.stage, {
        subject: formatted.tree,
        fallbackPaths: ['.'],
        fallbackId: `${options.name}-verify`,
      });
      recordGateRuns(s.writer, scaffoldStep.id, 'scaffold', classified.gates, null);

      if (!classified.passed) {
        lastError = gateDiagnostics(classified.hard);
        previous = { error: lastError, summary: candidate.summary, base: options.base, edited: formatted };
        failStep(s.writer, scaffoldStep.id, lastError, { result: formatted });
        continue;
      }

      completeStep(s.writer, scaffoldStep.id, { result: formatted, summary: candidate.summary });
      return { revision: formatted, stepId: scaffoldStep.id };
    } catch (error) {
      failStep(s.writer, scaffoldStep.id, String(error), { result: options.base });
      throw error;
    }
  }
  throw new Error(`Scaffold failed for ${options.name}: ${lastError ?? 'no attempts'}`);
}

export async function scaffold(s: Services, signal: AbortSignal): Promise<void> {
  if (hasCheckpoint(s.writer.db, 'skeleton', s.writer.generation)) return;
  const planRecord = proposedPlan(s.writer.db, s.writer.generation) ?? activePlan(s.writer.db, s.writer.generation);
  if (!planRecord) throw new Error('Scaffolding requires a proposed plan');
  const planCp = checkpoint(s.writer.db, 'plan', s.writer.generation) ?? latestCheckpoint(s.writer.db, s.writer.generation);
  if (!planCp) throw new Error('Scaffolding requires plan checkpoint');
  const { plan: validated, assets } = prepare(s, planRecord.plan);
  const deliverablePaths = assets.map(asset => asset.target);
  let base: Revision = { commit: planCp.commit, tree: planCp.tree };

  if (assets.length) {
    base = await s.git.checkout(base, async cwd => {
      await copyAssets(s.source, assets, cwd, signal);
      const captured = await s.git.captureEdits(cwd, base, deliverablePaths, 'skeleton:deliverables');
      await s.git.pin(captured.revision);
      return captured.revision;
    });
  }

  const result = await runScaffoldAttempt(
    s,
    {
      stage: 2,
      name: 'skeleton',
      base,
      plan: validated,
      mode: 'initial',
      deliverablePaths,
      protectedPaths: deliverablePaths,
    },
    signal,
  );

  activatePlan(s.writer, planRecord.revision);
  recordCheckpoint(s.writer, {
    name: 'skeleton',
    stage: 2,
    revision: result.revision,
    parent: planCp.id,
    stepId: result.stepId,
  });
}

export async function syncWorkspace(
  s: Services,
  prevPlan: Plan,
  nextPlan: Plan,
  revision: number,
  doneUnits: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Revision | undefined> {
  const prevRoots = new Set(prevPlan.units.map(u => `${u.id}:${u.root}`));
  const nextRoots = new Set(nextPlan.units.map(u => `${u.id}:${u.root}`));
  const rootsChanged = prevRoots.size !== nextRoots.size || [...nextRoots].some(entry => !prevRoots.has(entry));
  if (!rootsChanged) return undefined;

  const syncName = `sync:r${revision}`;
  if (hasCheckpoint(s.writer.db, syncName, s.writer.generation)) {
    const existing = checkpoint(s.writer.db, syncName, s.writer.generation)!;
    return { commit: existing.commit, tree: existing.tree };
  }

  const headCp = latestCheckpoint(s.writer.db, s.writer.generation);
  if (!headCp) throw new Error('Workspace sync requires an active checkpoint');
  const addedUnits = nextPlan.units.filter(u => !prevRoots.has(`${u.id}:${u.root}`)).map(u => u.id);
  const removedUnits = prevPlan.units.filter(u => !nextPlan.units.some(next => next.id === u.id)).map(u => u.id);
  const preservedUnits = [...doneUnits].sort();
  const protectedPaths = preservedUnits
    .map(id => nextPlan.units.find(u => u.id === id)?.root)
    .filter((root): root is string => Boolean(root && root !== '.'));

  const result = await runScaffoldAttempt(
    s,
    {
      stage: 3,
      name: syncName,
      base: { commit: headCp.commit, tree: headCp.tree },
      plan: nextPlan,
      mode: 'replan',
      addedUnits,
      removedUnits,
      preservedUnits,
      protectedPaths,
    },
    signal,
  );

  recordCheckpoint(s.writer, {
    name: syncName,
    stage: 3,
    revision: result.revision,
    parent: headCp.id,
    stepId: result.stepId,
  });
  return result.revision;
}

export interface ReplanOutcome {
  readonly planRecord: PlanRecord;
  readonly patch: PlanPatch;
  readonly dispositions: ReadonlyMap<string, PlanDiffDisposition>;
}

export async function replanUnit(
  s: Services,
  triggerUnit: Unit,
  reason: string,
  signal: AbortSignal,
): Promise<ReplanOutcome> {
  const { db } = s.writer;
  const { maxReplansPerUnit, maxGlobalReplans, maxUnitVerifyRepairs } = s.spec.verification;
  const plans = listPlans(db, s.writer.generation);
  const currentRecord = activePlan(db, s.writer.generation);
  if (!currentRecord) throw new Error('Replan requires an active plan');

  const globalReplans = plans.filter(entry => entry.parentRevision !== null).length;
  if (globalReplans >= maxGlobalReplans) {
    throw new ReplanBudgetExhaustedError(`Global replan budget exhausted (${maxGlobalReplans})`, maxGlobalReplans);
  }
  const unitReplans = plans.filter(entry => entry.parentRevision !== null && entry.triggerUnit === triggerUnit.id).length;
  if (unitReplans >= maxReplansPerUnit) {
    throw new ReplanBudgetExhaustedError(
      `Unit ${triggerUnit.id} replan budget exhausted (${maxReplansPerUnit})`,
      maxReplansPerUnit,
      triggerUnit.id,
    );
  }

  const currentPlan = currentRecord.plan;
  const doneUnits = new Set(
    currentPlan.units
      .filter(u => hasCheckpoint(db, `unit:${u.id}`, s.writer.generation))
      .map(u => u.id),
  );
  const headCp = latestCheckpoint(db, s.writer.generation);
  if (!headCp) throw new Error('Replan requires an active checkpoint');
  const base: Revision = { commit: headCp.commit, tree: headCp.tree };

  const entries = await s.git.entries(base);
  const upstreamUnits = currentPlan.units.filter(u => triggerUnit.dependsOn.includes(u.id));
  const upstreamFiles = [...entries.keys()]
    .filter(file => upstreamUnits.some(u => pathsOverlap(u.root, file)))
    .sort();
  const unitStateById = new Map(listUnitStates(db, s.writer.generation).map(u => [u.unitId, u.phase]));
  const unitStates = currentPlan.units.map(u => ({
    id: u.id,
    root: u.root,
    contract: u.contract,
    dependsOn: u.dependsOn,
    state: u.id === triggerUnit.id ? 'replanning' : doneUnits.has(u.id) ? 'done' : unitStateById.get(u.id) ?? 'pending',
  }));

  const validatePatch = (patch: PlanPatch): Plan => {
    const candidate = applyPlanPatch(s.spec, s.source, currentPlan, patch);
    const dispositions = diffPlans(currentPlan, candidate);
    for (const existing of currentPlan.units) {
      if (!doneUnits.has(existing.id)) continue;
      if (dispositions.get(existing.id) !== 'unchanged') {
        throw new Error(`Cannot remove or modify completed unit ${existing.id}`);
      }
    }
    return candidate;
  };

  const maxAttempts = 1 + maxUnitVerifyRepairs;
  let lastError: string | undefined;
  let previous: RetryPrevious | undefined;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal.throwIfAborted();
    const replanStep = startStep(s.writer, {
      stage: 3,
      kind: 'replan',
      name: `replan:${triggerUnit.id}:r${currentRecord.revision}`,
      unitId: triggerUnit.id,
      base,
    });
    try {
      const { output } = await s.git.checkout(base, cwd => launchStageAgent(s, {
        step: replanStep,
        role: 'planner',
        target: base,
        cwd,
        signal,
        scope: [],
        previous,
        brief: {
          design: currentPlan,
          unit: triggerUnit,
          job: 'replan',
          contextScope: { kind: 'unit', unitId: triggerUnit.id },
          selection: reviewSelection([triggerUnit], {
            replan: {
              triggerUnit: triggerUnit.id,
              reason,
              revision: currentRecord.revision,
              unitStates,
              upstreamFiles,
            },
          }),
        },
        validate: candidateOutput => {
          if (candidateOutput.status !== 'pass' || !candidateOutput.planPatch) return;
          try {
            validatePatch(candidateOutput.planPatch);
          } catch (error) {
            throw new SemanticCorrection(error instanceof Error ? error.message : String(error), candidateOutput);
          }
        },
      }));

      if (output.status !== 'pass' || !output.planPatch) {
        lastError = output.summary || 'Replan did not return a planPatch';
        previous = { error: lastError, summary: output.summary };
        failStep(s.writer, replanStep.id, lastError, { result: base });
        continue;
      }

      const nextPlan = validatePatch(output.planPatch);
      const dispositions = diffPlans(currentPlan, nextPlan);
      const proposed = recordProposal(s.writer, {
        plan: nextPlan,
        requirements: s.spec.requirements,
        guidance: s.spec.guidance,
        parentRevision: currentRecord.revision,
        reason,
        triggerUnit: triggerUnit.id,
      });
      const active = activatePlan(s.writer, proposed.revision);
      const synced = await syncWorkspace(s, currentPlan, nextPlan, active.revision, doneUnits, signal);
      const resetBase = synced ?? base;

      for (const existing of currentPlan.units) {
        if (doneUnits.has(existing.id)) continue;
        if (dispositions.get(existing.id) !== 'unchanged') {
          resetUnitForReplan(s.writer, existing.id, resetBase);
        }
      }
      for (const added of nextPlan.units) {
        if (!currentPlan.units.some(u => u.id === added.id)) {
          resetUnitForReplan(s.writer, added.id, resetBase);
        }
      }

      completeStep(s.writer, replanStep.id, { result: resetBase, summary: output.summary });
      return { planRecord: active, patch: output.planPatch, dispositions };
    } catch (error) {
      if (error instanceof SemanticCorrection) {
        lastError = error.message;
        previous = { error: lastError };
        failStep(s.writer, replanStep.id, lastError, { result: base });
        continue;
      }
      failStep(s.writer, replanStep.id, String(error), { result: base });
      throw error;
    }
  }

  throw new Error(`Replan failed for ${triggerUnit.id}: ${lastError ?? 'no attempts'}`);
}
