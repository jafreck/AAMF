import { dirname as posixDirname } from 'node:path/posix';
import type { LiveObservation } from '../state/live.ts';
import type { RunAvailability, RunFacts } from '../state/read-model.ts';
import type {
  DashboardCapabilities,
  DashboardSnapshot,
  DashboardTask,
  DashboardUnit,
} from './model.ts';
import { buildFinalization, buildSetup, emptyFinalization, emptySetup } from './stage-projection.ts';

function computeSourcePrefixes(sources: readonly string[]): string[] {
  const prefixes = new Set<string>();
  for (const file of sources) {
    const dir = posixDirname(file);
    prefixes.add(dir === '.' ? file : dir);
  }
  return [...prefixes].sort();
}

export function emptySnapshot(
  availability: RunAvailability,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  return {
    availability,
    marker: null,
    run: null,
    live: { active: false, phase: null, detail: null, check: null },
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

export function projectFacts(
  facts: RunFacts,
  live?: LiveObservation,
  capabilities?: DashboardCapabilities,
): DashboardSnapshot {
  const tasksByUnit = new Map<string, DashboardTask[]>();
  const tasks: DashboardTask[] = facts.tasks.map(t => {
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

  const units: DashboardUnit[] = facts.units.map(u => {
    const unitTasks = tasksByUnit.get(u.id) ?? [];
    const stats = attemptsByUnit.get(u.id) ?? { count: 0, cost: 0, priced: false };
    const effectiveSources = u.sources.length
      ? u.sources
      : [...new Set(unitTasks.flatMap(t => t.sources))];
    return {
      id: u.id,
      root: u.root,
      packageName: u.packageName,
      contract: u.contract,
      sourceCount: effectiveSources.length,
      sourceLines: u.sourceLines,
      sourcePrefixes: computeSourcePrefixes(effectiveSources),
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

  const setupAttempts = facts.attempts.filter(a => a.scope === 'setup');
  const finalizationAttempts = facts.attempts.filter(a => a.scope === 'finalization');

  return {
    availability: 'ready',
    marker: facts.marker,
    run: {
      id: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      architecture: facts.run.architecture,
      skippedSources: facts.run.skippedSources,
      dependencyBreaks: facts.run.dependencyBreaks,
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
    setup: buildSetup(facts, live, setupAttempts),
    finalization: buildFinalization(facts, live, capabilities, finalizationAttempts),
    units,
    tasks,
    guidance: facts.guidance,
    attempts: facts.attempts,
    checkpoints: facts.checkpoints,
    events: facts.events,
    totals: facts.totals,
  };
}
