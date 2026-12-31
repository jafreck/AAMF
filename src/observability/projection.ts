import type { LiveObservation } from '../state/live.ts';
import type { RunAvailability, RunFacts } from '../state/read-model.ts';
import {
  isUnitJitPending,
  type DashboardCapabilities,
  type DashboardSnapshot,
  type DashboardTask,
  type DashboardUnit,
} from './model.ts';
import {
  buildFinalization,
  buildOracleStage,
  buildSetup,
  emptyFinalization,
  emptyOracleStage,
  emptySetup,
} from './stage-projection.ts';

export function emptySnapshot(
  availability: RunAvailability,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  return {
    availability,
    marker: null,
    run: null,
    live: { active: false, phase: null, detail: null, check: null },
    oracle: emptyOracleStage(),
    setup: emptySetup(),
    finalization: emptyFinalization(capabilities),
    units: [],
    tasks: [],
    guidance: [],
    attempts: [],
    checkpoints: [],
    events: [],
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cost: null },
  };
}

function projectUnitsAndTasks(
  rawUnits: RunFacts['units'],
  rawTasks: RunFacts['tasks'],
  attemptsByUnit: ReadonlyMap<string, { readonly count: number; readonly cost: number; readonly priced: boolean }>,
): { readonly units: readonly DashboardUnit[]; readonly tasks: readonly DashboardTask[] } {
  const unitIds = new Set(rawUnits.map(u => u.id));
  const tasksByUnit = new Map<string, DashboardTask[]>();
  const tasks: DashboardTask[] = rawTasks
    .filter(t => unitIds.has(t.unitId))
    .map(t => {
      const item: DashboardTask = {
        id: t.id,
        unitId: t.unitId,
        description: t.description,
        sources: t.sources,
        paths: t.paths,
        status: t.status,
        dependsOn: t.dependsOn,
        baseCommit: t.baseCommit,
        commitSha: t.commitSha,
        attempts: t.attempts,
      };
      const bucket = tasksByUnit.get(t.unitId);
      if (bucket) bucket.push(item);
      else tasksByUnit.set(t.unitId, [item]);
      return item;
    });

  const units: DashboardUnit[] = rawUnits.map(u => {
    const unitTasks = tasksByUnit.get(u.id) ?? [];
    const stats = attemptsByUnit.get(u.id) ?? { count: 0, cost: 0, priced: false };
    return {
      id: u.id,
      root: u.root,
      packageName: u.packageName,
      contract: u.contract,
      sources: u.sources,
      sourceLines: u.sourceLines,
      jitPending: isUnitJitPending(unitTasks.length > 0, u.status),
      status: u.status,
      dependsOn: u.dependsOn,
      baseCommit: u.baseCommit,
      branchCommit: u.branchCommit,
      mergedCommit: u.mergedCommit,
      needsReverify: u.needsReverify,
      repairAttempts: u.repairAttempts,
      reviewRounds: u.reviewRounds,
      taskTotal: unitTasks.length,
      taskDone: unitTasks.filter(t => t.status === 'done').length,
      attemptCount: stats.count,
      cost: stats.priced ? stats.cost : null,
    };
  });

  return { units, tasks };
}

export function projectFacts(
  facts: RunFacts,
  live?: LiveObservation,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  const attemptsByUnit = new Map<string, { count: number; cost: number; priced: boolean }>();
  for (const attempt of facts.attempts) {
    if (!attempt.unitId) continue;
    const entry = attemptsByUnit.get(attempt.unitId) ?? { count: 0, cost: 0, priced: false };
    entry.count++;
    if (attempt.cost !== null) {
      entry.cost += attempt.cost;
      entry.priced = true;
    }
    attemptsByUnit.set(attempt.unitId, entry);
  }

  const migration = projectUnitsAndTasks(
    facts.units.filter(u => u.stage === 'migration'),
    facts.tasks,
    attemptsByUnit,
  );
  const oracleProjected = projectUnitsAndTasks(
    facts.units.filter(u => u.stage === 'oracle'),
    facts.tasks,
    attemptsByUnit,
  );

  const setupAttempts = facts.attempts.filter(a => a.scope === 'setup');
  const oracleAttempts = facts.attempts.filter(a => a.scope === 'oracle' || a.scope === 'oracle-unit');
  const finalizationAttempts = facts.attempts.filter(a => a.scope === 'finalization');

  return {
    availability: 'ready',
    marker: facts.marker,
    run: {
      id: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      oracleHeadCommit: facts.run.oracleHeadCommit,
      oracleDigest: facts.run.oracleDigest,
      sourceFingerprint: facts.run.sourceFingerprint,
      architecture: facts.run.architecture,
      skippedSources: facts.run.skippedSources,
      error: facts.run.error,
      createdAt: facts.run.createdAt,
      updatedAt: facts.run.updatedAt,
    },
    live: {
      active: live?.active === true,
      phase: live?.status?.phase ?? null,
      detail: live?.status?.detail ?? null,
      check: live?.status?.check ?? null,
    },
    oracle: buildOracleStage(facts, live, oracleProjected.units, oracleProjected.tasks, oracleAttempts),
    setup: buildSetup(facts, live, setupAttempts),
    finalization: buildFinalization(facts, live, capabilities, finalizationAttempts),
    units: migration.units,
    tasks: migration.tasks,
    guidance: facts.guidance,
    attempts: facts.attempts,
    checkpoints: facts.checkpoints,
    events: facts.events,
    totals: facts.totals,
  };
}
