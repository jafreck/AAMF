import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { OracleConfinement, Spec } from './config.ts';
import type { GuidanceRecord, GuidanceScope, Plan, Stop } from './contracts.ts';
import type { RewindResult, UndoPreview, UndoResult } from './migration/recovery.ts';
import type { DashboardCapabilities, TaskCodeFileResponse, TaskCodePayload } from './observability/model.ts';
import { errorCode } from './platform.ts';
import { createObservations, type RunObservations } from './observability/observations.ts';
import { preflight as runPreflight } from './preflight.ts';
import {
  addRunGuidance,
  certifyRunOracle,
  database,
  deliver,
  inspectRunOracle,
  listRunGuidance,
  migrate,
  preview,
  previewUndoTarget,
  readTaskCode,
  readTaskCodeFile,
  replan,
  rewind,
  toggleRunGuidance,
  undo,
  type Action,
  type DryRunPreview,
} from './run.ts';
import type { CheckpointRecord } from './state/store.ts';

export { database } from './run.ts';
export type { Action, DryRunPreview } from './run.ts';
export { inspectViews, RunObservations, type InspectView, type InspectViewEntry, type InspectViewMap } from './observability/observations.ts';
export type { DashboardCapabilities, DashboardSnapshot, RunInvalidation } from './observability/model.ts';
export { generateReport, type ReportJson } from './reporting/index.ts';
export { runAvailability, type CostTotals, type RunAvailability, type RunFacts, type RunMarker } from './state/read-model.ts';
export type { RewindResult, UndoPreview, UndoResult } from './migration/recovery.ts';
export type {
  CodeFileContent,
  ConfigDocument,
  ConfigSummary,
  ControlPlane,
  ControlStateResponse,
  ControlStatus,
  DisplayConfig,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
  TaskCodeReader,
  TaskTargetEntry,
} from './observability/model.ts';

export type MigrationSpec = Spec;
export type PreflightReport = Awaited<ReturnType<typeof runPreflight>>;

export interface PreflightOptions {
  readonly skipIndex?: boolean;
  readonly signal?: AbortSignal;
}

export interface RunOptions {
  readonly until?: Stop;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
}

export interface RetryOptions extends RunOptions {
  readonly model?: string;
  readonly guidance?: readonly string[];
}

export interface ReplanOptions {
  readonly reason?: string;
  readonly guidance?: readonly string[];
  readonly signal?: AbortSignal;
}

export interface ExportOptions {
  readonly ref: string;
  readonly expected?: string;
  readonly signal?: AbortSignal;
}

export interface OracleCertifyOptions {
  readonly filter?: string;
  readonly confinement?: OracleConfinement;
  readonly signal?: AbortSignal;
}

export type OracleCertifyReport = Awaited<ReturnType<typeof certifyRunOracle>>;
export type OracleInspectReport = Awaited<ReturnType<typeof inspectRunOracle>>;

export interface MigrationRun {
  readonly observations: RunObservations;
  run(options?: RunOptions): Promise<CheckpointRecord | DryRunPreview>;
  resume(options?: RunOptions): Promise<CheckpointRecord | DryRunPreview>;
  retry(target: string, options?: RetryOptions): Promise<CheckpointRecord | DryRunPreview>;
  previewUndo(target: string): UndoPreview;
  readTaskCode(taskId: string): Promise<TaskCodePayload>;
  readTaskCodeFile(taskId: string, side: 'source' | 'target', filePath: string): Promise<TaskCodeFileResponse>;
  undo(target: string, signal?: AbortSignal): Promise<UndoResult>;
  rewind(checkpoint: string, signal?: AbortSignal): Promise<RewindResult>;
  replan(unitId: string, options?: ReplanOptions): Promise<Plan>;
  addGuidance(input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string }): Promise<GuidanceRecord>;
  setGuidanceActive(id: number, active: boolean): Promise<GuidanceRecord>;
  listGuidance(activeOnly?: boolean): GuidanceRecord[];
  export(source: string, options: ExportOptions): Promise<CheckpointRecord>;
  certifyOracle(options?: OracleCertifyOptions): Promise<OracleCertifyReport>;
  inspectOracle(): Promise<OracleInspectReport>;
}

export interface MigrationBackend {
  preflight(spec: MigrationSpec, options?: PreflightOptions): Promise<PreflightReport>;
  open(spec: MigrationSpec): MigrationRun;
  inspect(path: string, capabilities?: DashboardCapabilities): RunObservations;
}

const stopOf = (options?: RunOptions): Stop => options?.until ?? 'final';
const signalOf = (options?: { readonly signal?: AbortSignal }) => options?.signal ?? new AbortController().signal;

function observationPath(target: string): string {
  try {
    return statSync(target).isDirectory() ? join(target, 'run.db') : target;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return target;
    throw error;
  }
}

class RuntimeRun implements MigrationRun {
  readonly observations: RunObservations;
  private readonly spec: MigrationSpec;

  constructor(spec: MigrationSpec) {
    this.spec = spec;
    this.observations = createObservations(database(spec), {
      hasOracle: Boolean(spec.target.oracle),
      reviewMode: spec.checks.review,
    });
  }

  private execute(action: Action, options: RunOptions = {}) {
    if (options.dryRun) {
      return preview(this.spec, action, stopOf(options), { signal: options.signal });
    }
    return migrate(this.spec, action, stopOf(options), signalOf(options));
  }

  run(options: RunOptions = {}) {
    return this.execute('run', options);
  }

  resume(options: RunOptions = {}) {
    return this.execute('resume', options);
  }

  retry(target: string, options: RetryOptions = {}) {
    return this.execute({ retry: target, model: options.model, guidance: options.guidance }, options);
  }

  previewUndo(target: string): UndoPreview {
    return previewUndoTarget(this.spec, target);
  }

  readTaskCode(taskId: string): Promise<TaskCodePayload> {
    return readTaskCode(this.spec, taskId);
  }

  readTaskCodeFile(taskId: string, side: 'source' | 'target', filePath: string): Promise<TaskCodeFileResponse> {
    return readTaskCodeFile(this.spec, taskId, side, filePath);
  }

  undo(target: string, signal?: AbortSignal) {
    return undo(this.spec, target, signal ?? new AbortController().signal);
  }

  rewind(checkpoint: string, signal?: AbortSignal) {
    return rewind(this.spec, checkpoint, signal ?? new AbortController().signal);
  }

  replan(unitId: string, options: ReplanOptions = {}) {
    return replan(this.spec, unitId, options, signalOf(options));
  }

  addGuidance(input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string }) {
    return addRunGuidance(this.spec, input);
  }

  setGuidanceActive(id: number, active: boolean) {
    return toggleRunGuidance(this.spec, id, active);
  }

  listGuidance(activeOnly = false) {
    return listRunGuidance(this.spec, activeOnly);
  }

  export(source: string, options: ExportOptions) {
    if (!options.ref.startsWith('refs/')) throw new Error('Expected a full destination Git ref');
    return deliver(this.spec, source, options.ref, options.expected, options.signal);
  }

  certifyOracle(options: OracleCertifyOptions = {}): Promise<OracleCertifyReport> {
    return certifyRunOracle(
      this.spec,
      { filter: options.filter, confinement: options.confinement },
      signalOf(options),
    );
  }

  inspectOracle(): Promise<OracleInspectReport> {
    return inspectRunOracle(this.spec);
  }
}

class RaaRuntime implements MigrationBackend {
  preflight(spec: MigrationSpec, options: PreflightOptions = {}): Promise<PreflightReport> {
    return runPreflight(spec, options.skipIndex ?? false, signalOf(options));
  }

  open(spec: MigrationSpec): MigrationRun {
    return new RuntimeRun(spec);
  }

  inspect(target: string, capabilities?: DashboardCapabilities): RunObservations {
    return createObservations(observationPath(target), capabilities);
  }
}

export const createBackend = (): MigrationBackend => new RaaRuntime();
