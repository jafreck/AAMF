import { dirname as posixDirname } from 'node:path/posix';
import type { LiveObservation } from '../state/live.ts';
import type { RunAvailability, RunFacts } from '../state/read-model.ts';
import type { DashboardSnapshot, DashboardTask, DashboardUnit } from './model.ts';

function computeSourcePrefixes(sources: readonly string[]): string[] {
  const prefixes = new Set<string>();
  for (const file of sources) {
    const dir = posixDirname(file);
    prefixes.add(dir === '.' ? file : dir);
  }
  return [...prefixes].sort();
}

export function emptySnapshot(availability: RunAvailability): DashboardSnapshot {
  return {
    availability,
    marker: null,
    run: null,
    live: { active: false, phase: null, detail: null },
    units: [],
    tasks: [],
    guidance: [],
    attempts: [],
    checkpoints: [],
    events: [],
    totals: { calls: 0, inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
  };
}

export function projectFacts(facts: RunFacts, live?: LiveObservation): DashboardSnapshot {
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
    const list = tasksByUnit.get(t.unitId);
    if (list) list.push(item);
    else tasksByUnit.set(t.unitId, [item]);
    return item;
  });

  const attemptStats = new Map<string, { count: number; cost: number }>();
  for (const a of facts.attempts) {
    if (!a.unitId) continue;
    const current = attemptStats.get(a.unitId) ?? { count: 0, cost: 0 };
    current.count++;
    current.cost += a.cost ?? 0;
    attemptStats.set(a.unitId, current);
  }

  const units: DashboardUnit[] = facts.units.map(u => {
    const unitTasks = tasksByUnit.get(u.id) ?? [];
    const stats = attemptStats.get(u.id) ?? { count: 0, cost: 0 };
    const effectiveSources = u.sources.length
      ? u.sources
      : [...new Set(unitTasks.flatMap(t => t.sources))];
    return {
      id: u.id,
      root: u.root,
      packageName: u.packageName,
      contract: u.contract,
      planState: u.planState,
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
      cost: stats.cost,
    };
  });

  return {
    availability: 'ready',
    marker: facts.marker,
    run: {
      id: facts.run.id,
      name: facts.run.name,
      status: facts.run.status,
      headCommit: facts.run.headCommit,
      architecture: facts.run.architecture,
      dependencyBreaks: facts.run.dependencyBreaks,
      error: facts.run.error,
      createdAt: facts.run.createdAt,
      updatedAt: facts.run.updatedAt,
    },
    live: {
      active: live?.active === true,
      phase: live?.status?.phase ?? null,
      detail: live?.status?.detail ?? null,
    },
    units,
    tasks,
    guidance: facts.guidance,
    attempts: facts.attempts,
    checkpoints: facts.checkpoints,
    events: facts.events,
    totals: facts.totals,
  };
}
