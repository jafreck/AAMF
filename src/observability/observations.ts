import { ReportGenerator, type ReportJson } from '../reporting/index.ts';
import { queryRun, readAttemptById, readFacts, readHeadMarker, readLiveObservation, runAvailability, type RunFacts } from '../state/read-model.ts';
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

  constructor(dbPath: string, capabilities?: DashboardCapabilities) {
    this.dbPath = dbPath;
    this.capabilities = capabilities;
  }

  private read(): RunFacts {
    const availability = runAvailability(this.dbPath);
    if (availability !== 'ready') throw new Error(`Run ledger is ${availability}: ${this.dbPath}`);
    const facts = queryRun(this.dbPath, readFacts);
    if (!facts) throw new Error(`Run ledger is empty: ${this.dbPath}`);
    return facts;
  }

  snapshot(): DashboardSnapshot {
    const availability = runAvailability(this.dbPath);
    if (availability !== 'ready') return emptySnapshot(availability, this.capabilities);
    const facts = queryRun(this.dbPath, readFacts);
    if (!facts) return emptySnapshot('uninitialized', this.capabilities);
    const live = readLiveObservation(this.dbPath, { runId: facts.run.id, owner: facts.run.owner });
    return projectFacts(facts, live, this.capabilities);
  }

  invalidation(): RunInvalidation {
    const availability = runAvailability(this.dbPath);
    if (availability !== 'ready') return inactiveInvalidation(availability);
    const marker = queryRun(this.dbPath, readHeadMarker);
    if (!marker) return inactiveInvalidation('uninitialized');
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
    const availability = runAvailability(this.dbPath);
    if (availability !== 'ready') return undefined;
    return queryRun(this.dbPath, db => readAttemptById(db, id));
  }

  fileOwners(): ReadonlyMap<string, readonly string[]> {
    const availability = runAvailability(this.dbPath);
    if (availability !== 'ready') return new Map();
    const facts = queryRun(this.dbPath, readFacts);
    if (!facts) return new Map();
    const byFile = new Map<string, Set<string>>();
    const addOwner = (file: string, unitId: string) => {
      let owners = byFile.get(file);
      if (!owners) {
        owners = new Set<string>();
        byFile.set(file, owners);
      }
      owners.add(unitId);
    };
    for (const unit of facts.units) {
      for (const file of unit.sources) addOwner(file, unit.id);
    }
    for (const task of facts.tasks) {
      for (const file of task.sources) addOwner(file, task.unitId);
    }
    return new Map([...byFile.entries()].map(([file, owners]) => [file, [...owners].sort()]));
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
