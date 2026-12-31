import type { FileUnitOwnership, GuidanceRecord } from '../contracts.ts';
import { generateReport, type ReportJson } from '../reporting/index.ts';
import {
  readAttemptById,
  readAttemptsList,
  readAttemptsPage,
  readCheckpointsList,
  readCostTotals,
  readEventsList,
  readFacts,
  readFailedAttempts,
  readGuidanceList,
  readLiveObservation,
  readLoreRunState,
  readReadyRun,
  readRunSummary,
  readTasksList,
  readUnitsList,
  readUnitsPage,
  type AttemptSummaryRecord,
  type CachedLoreRunState,
  type CostTotals,
  type LoreRunState,
  type PageResult,
  type RunAvailability,
  type RunSummary,
} from '../state/read-model.ts';
import type { AttemptRecord, CheckpointRecord, EventRecord, TaskRecord, UnitRecord } from '../state/store.ts';
import type { DashboardCapabilities, DashboardSnapshot, RunInvalidation } from './model.ts';
import { emptySnapshot, projectFacts } from './projection.ts';

export const inspectViews = [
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

export interface LiveRunSummary {
  readonly availability: RunAvailability;
  readonly live: DashboardSnapshot['live'];
  readonly summary: RunSummary | null;
}

export interface InspectViewMap {
  readonly units: readonly UnitRecord[];
  readonly tasks: readonly TaskRecord[];
  readonly guidance: readonly GuidanceRecord[];
  readonly checkpoints: readonly CheckpointRecord[];
  readonly cost: CostTotals;
  readonly failures: readonly AttemptRecord[];
  readonly events: readonly EventRecord[];
  readonly attempts: readonly AttemptRecord[];
}

export type InspectViewEntry = {
  [V in InspectView]: { readonly view: V; readonly data: InspectViewMap[V] };
}[InspectView];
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

function ownershipFromUnits(units: readonly UnitRecord[]): FileUnitOwnership[] {
  const ownership: FileUnitOwnership[] = [];
  for (const unit of units) {
    const rangesByFile = unit.ranges?.length ? Map.groupBy(unit.ranges, range => range.path) : undefined;
    for (const file of unit.sources) {
      const fileRanges = rangesByFile?.get(file);
      ownership.push({
        unitId: unit.id,
        file,
        ranges: fileRanges?.length ? fileRanges.map(r => ({ start: r.start, end: r.end })) : null,
      });
    }
  }
  return ownership;
}

export class RunObservations {
  readonly dbPath: string;
  private readonly capabilities?: DashboardCapabilities;
  private cachedLoreState: CachedLoreRunState | null = null;

  constructor(dbPath: string, capabilities?: DashboardCapabilities) {
    this.dbPath = dbPath;
    this.capabilities = capabilities;
  }

  private readRequired<T>(fn: (db: Parameters<typeof readFacts>[0]) => T): T {
    const res = readReadyRun(this.dbPath, db => fn(db));
    if (res.availability !== 'ready') throw new Error(`Run ledger is ${res.availability}: ${this.dbPath}`);
    return res.value;
  }

  summary(): LiveRunSummary {
    const res = readReadyRun(this.dbPath, db => readRunSummary(db));
    if (res.availability !== 'ready') {
      return {
        availability: res.availability,
        live: { active: false, phase: null, detail: null, check: null },
        summary: null,
      };
    }
    if (!res.value) {
      return {
        availability: 'uninitialized',
        live: { active: false, phase: null, detail: null, check: null },
        summary: null,
      };
    }
    const liveObs = readLiveObservation(this.dbPath, { runId: res.value.run.id, owner: res.value.run.owner });
    return {
      availability: 'ready',
      live: {
        active: liveObs.active === true,
        phase: liveObs.status?.phase ?? null,
        detail: liveObs.status?.detail ?? null,
        check: liveObs.status?.check ?? null,
      },
      summary: res.value,
    };
  }

  unitsPage(options: { readonly status?: string; readonly limit?: number; readonly offset?: number } = {}): PageResult<UnitRecord> {
    const res = readReadyRun(this.dbPath, db => readUnitsPage(db, options));
    return res.availability === 'ready' ? res.value : { items: [], total: 0, hasMore: false };
  }

  attemptsPage(options: {
    readonly unitId?: string;
    readonly taskId?: string;
    readonly status?: string;
    readonly limit?: number;
    readonly offset?: number;
  } = {}): PageResult<AttemptSummaryRecord> {
    const res = readReadyRun(this.dbPath, db => readAttemptsPage(db, options));
    return res.availability === 'ready' ? res.value : { items: [], total: 0, hasMore: false };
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
        ownership: ownershipFromUnits(facts.units),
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

  inspectEntry(view: InspectView): InspectViewEntry {
    switch (view) {
      case 'units':
        return { view, data: this.readRequired(readUnitsList) };
      case 'tasks':
        return { view, data: this.readRequired(readTasksList) };
      case 'guidance':
        return { view, data: this.readRequired(readGuidanceList) };
      case 'checkpoints':
        return { view, data: this.readRequired(readCheckpointsList) };
      case 'cost': {
        const totals = this.readRequired(readCostTotals);
        return {
          view,
          data: {
            calls: totals.calls,
            inputTokens: totals.inputTokens,
            outputTokens: totals.outputTokens,
            cacheRead: totals.cacheRead,
            cacheWrite: totals.cacheWrite,
            cost: totals.cost,
          },
        };
      }
      case 'failures':
        return { view, data: this.readRequired(readFailedAttempts) };
      case 'events':
        return { view, data: this.readRequired(readEventsList) };
      case 'attempts':
        return { view, data: this.readRequired(readAttemptsList) };
    }
  }

  inspect<V extends InspectView>(view: V): InspectViewMap[V];
  inspect(view: InspectView): InspectViewMap[InspectView] {
    return this.inspectEntry(view).data;
  }

  report(format: 'json'): ReportJson;
  report(format?: 'markdown'): string;
  report(format: 'json' | 'markdown' = 'markdown'): ReportJson | string {
    const summary = this.readRequired(db => readRunSummary(db));
    if (!summary) throw new Error(`Run ledger is empty: ${this.dbPath}`);
    return format === 'json' ? generateReport(summary, 'json') : generateReport(summary, 'markdown');
  }
}

export function createObservations(dbPath: string, capabilities?: DashboardCapabilities): RunObservations {
  return new RunObservations(dbPath, capabilities);
}
