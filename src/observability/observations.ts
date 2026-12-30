import { ReportGenerator, type ReportJson } from '../reporting/index.ts';
import {
  readAttemptById,
  readFacts,
  readLiveObservation,
  readLoreRunState,
  readReadyRun,
  readUnitSourceOwnership,
  type CachedLoreRunState,
  type LoreRunState,
  type RunFacts,
} from '../state/read-model.ts';
import type { AttemptRecord } from '../state/store.ts';
import type { DashboardCapabilities, DashboardSnapshot, RunInvalidation } from './model.ts';
import { emptySnapshot, projectFacts } from './projection.ts';

export const inspectViews = [
  'overview',
  'units',
  'tasks',
  'guidance',
  'checkpoints',
  'cost',
  'failures',
  'events',
  'attempts',
] as const;

export type InspectView = (typeof inspectViews)[number];

function inactiveInvalidation(availability: RunInvalidation['availability']): RunInvalidation {
  return {
    revision: 0,
    runId: null,
    availability,
    liveActive: false,
    livePhase: null,
    liveDetail: null,
    liveCheck: null,
  };
}

export class RunObservations {
  readonly dbPath: string;
  private readonly capabilities?: DashboardCapabilities;
  private readonly reporter = new ReportGenerator();
  private cachedLoreState: CachedLoreRunState | null = null;

  constructor(dbPath: string, capabilities?: DashboardCapabilities) {
    this.dbPath = dbPath;
    this.capabilities = capabilities;
  }

  private read(): RunFacts {
    const res = readReadyRun(this.dbPath, db => readFacts(db));
    if (res.availability !== 'ready') throw new Error(`Run ledger is ${res.availability}: ${this.dbPath}`);
    if (!res.value) throw new Error(`Run ledger is empty: ${this.dbPath}`);
    return res.value;
  }

  snapshot(): DashboardSnapshot {
    const res = readReadyRun(this.dbPath, db => readFacts(db));
    if (res.availability !== 'ready') return emptySnapshot(res.availability, this.capabilities);
    if (!res.value) return emptySnapshot('uninitialized', this.capabilities);
    const live = readLiveObservation(this.dbPath, { runId: res.value.run.id, owner: res.value.run.owner });
    return projectFacts(res.value, live, this.capabilities);
  }

  snapshotWithLoreState(): { readonly snapshot: DashboardSnapshot; readonly loreState: LoreRunState } {
    const res = readReadyRun(this.dbPath, db => {
      const facts = readFacts(db);
      if (!facts) return null;
      const state: LoreRunState = {
        ownership: readUnitSourceOwnership(db),
        skippedPaths: facts.run.skippedSources.map(item => item.path),
      };
      return { facts, state };
    });
    if (res.availability !== 'ready') {
      this.cachedLoreState = null;
      return { snapshot: emptySnapshot(res.availability, this.capabilities), loreState: { ownership: [], skippedPaths: [] } };
    }
    if (!res.value) {
      this.cachedLoreState = null;
      return { snapshot: emptySnapshot('uninitialized', this.capabilities), loreState: { ownership: [], skippedPaths: [] } };
    }
    const { facts, state } = res.value;
    this.cachedLoreState = { marker: facts.marker, state };
    const live = readLiveObservation(this.dbPath, { runId: facts.run.id, owner: facts.run.owner });
    return { snapshot: projectFacts(facts, live, this.capabilities), loreState: state };
  }

  loreRunState(): LoreRunState {
    const result = readLoreRunState(this.dbPath, this.cachedLoreState);
    this.cachedLoreState = result.marker ? { marker: result.marker, state: result.state } : null;
    return result.state;
  }

  invalidation(): RunInvalidation {
    const res = readReadyRun(this.dbPath, (_db, marker) => marker);
    if (res.availability !== 'ready') return inactiveInvalidation(res.availability);
    const marker = res.value;
    const live = readLiveObservation(this.dbPath, { runId: marker.runId, owner: marker.owner });
    return {
      revision: marker.revision,
      runId: marker.runId,
      availability: 'ready',
      liveActive: live.active === true,
      livePhase: live.status?.phase ?? null,
      liveDetail: live.status?.detail ?? null,
      liveCheck: live.status?.check ?? null,
    };
  }

  attempt(id: number): AttemptRecord | undefined {
    const res = readReadyRun(this.dbPath, db => readAttemptById(db, id));
    return res.availability === 'ready' ? res.value : undefined;
  }

  inspect(view: InspectView): unknown {
    const facts = this.read();
    switch (view) {
      case 'overview':
        return this.reporter.generate(facts, 'json');
      case 'units':
        return facts.units;
      case 'tasks':
        return facts.tasks;
      case 'guidance':
        return facts.guidance;
      case 'checkpoints':
        return facts.checkpoints;
      case 'cost':
        return facts.totals;
      case 'failures':
        return facts.attempts.filter(a => a.status === 'failed' || a.status === 'paused');
      case 'events':
        return facts.events;
      case 'attempts':
        return facts.attempts;
    }
  }

  report(format: 'json'): ReportJson;
  report(format?: 'markdown'): string;
  report(format: 'json' | 'markdown' = 'markdown'): ReportJson | string {
    const facts = this.read();
    return format === 'json' ? this.reporter.generate(facts, 'json') : this.reporter.generate(facts, 'markdown');
  }
}

export function createObservations(dbPath: string, capabilities?: DashboardCapabilities): RunObservations {
  return new RunObservations(dbPath, capabilities);
}
