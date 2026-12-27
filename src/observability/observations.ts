import { ReportGenerator, type ReportJson } from '../reporting/index.ts';
import { queryRun, readFacts, readHeadMarker, readLiveObservation, runAvailability, type RunFacts } from '../state/read-model.ts';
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
    if (availability !== 'ready') {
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
    const marker = queryRun(this.dbPath, readHeadMarker);
    if (!marker) {
      return {
        revision: 0,
        runId: null,
        availability: 'uninitialized',
        liveActive: false,
        livePhase: null,
        liveDetail: null,
        liveCheck: null,
      };
    }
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
    return queryRun(this.dbPath, readFacts)?.attempts.find(item => item.id === id);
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
