import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Spec } from './config.ts';
import type { GuidanceRecord, GuidanceScope, Plan, Stop } from './contracts.ts';
import type { RewindResult, UndoResult } from './migration/recovery.ts';
import { createObservations, type RunObservations } from './observability/observations.ts';
import {
  certifyOracle,
  inspectOracle,
  verifyOracle,
  type CertifyOptions,
  type CertifyReport,
  type GenerateOracleOptions,
  type OracleGenerateReport,
  type OracleInspectOptions,
  type OracleInspectReport,
  type OracleVerifyOptions,
  type OracleVerifyReport,
  type RefineOracleOptions,
} from './oracle/index.ts';
import { preflight as runPreflight } from './preflight.ts';
import {
  addRunGuidance,
  database,
  deliver,
  generateOracleStandalone,
  listRunGuidance,
  migrate,
  preview,
  refineOracleStandalone,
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
export { inspectViews, RunObservations, type InspectView } from './observability/observations.ts';
export type { DashboardSnapshot, RunInvalidation } from './observability/model.ts';
export { ReportGenerator, type ReportJson } from './reporting/index.ts';
export { runAvailability, type CostTotals, type RunAvailability, type RunFacts, type RunMarker } from './state/read-model.ts';
export type { RewindResult, UndoResult } from './migration/recovery.ts';
export type {
  CertifyOptions,
  CertifyReport,
  GenerateOracleOptions,
  OracleGenerateReport,
  OracleInspectOptions,
  OracleInspectReport,
  OracleVerifyOptions,
  OracleVerifyReport,
  RefineOracleOptions,
} from './oracle/index.ts';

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

export interface MigrationRun {
  readonly observations: RunObservations;
  run(options?: RunOptions): Promise<CheckpointRecord | DryRunPreview>;
  resume(options?: RunOptions): Promise<CheckpointRecord | DryRunPreview>;
  retry(target: string, options?: RetryOptions): Promise<CheckpointRecord | DryRunPreview>;
  undo(target: string, signal?: AbortSignal): Promise<UndoResult>;
  rewind(checkpoint: string, signal?: AbortSignal): Promise<RewindResult>;
  replan(unitId: string, options?: ReplanOptions): Promise<Plan>;
  addGuidance(input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string }): Promise<GuidanceRecord>;
  setGuidanceActive(id: number, active: boolean): Promise<GuidanceRecord>;
  listGuidance(activeOnly?: boolean): GuidanceRecord[];
  export(source: string, options: ExportOptions): Promise<CheckpointRecord>;
}

export interface OracleBackend {
  generate(spec: MigrationSpec, options?: GenerateOracleOptions & { readonly signal?: AbortSignal }): Promise<OracleGenerateReport>;
  refine(spec: MigrationSpec, options: RefineOracleOptions & { readonly signal?: AbortSignal }): Promise<OracleGenerateReport>;
  certify(spec: MigrationSpec, options?: CertifyOptions & { readonly signal?: AbortSignal }): Promise<CertifyReport>;
  inspect(spec: MigrationSpec, options?: OracleInspectOptions): Promise<OracleInspectReport>;
  verify(spec: MigrationSpec, options?: OracleVerifyOptions & { readonly signal?: AbortSignal }): Promise<OracleVerifyReport>;
}

export interface MigrationBackend {
  readonly oracle: OracleBackend;
  preflight(spec: MigrationSpec, options?: PreflightOptions): Promise<PreflightReport>;
  open(spec: MigrationSpec): MigrationRun;
  inspect(path: string): RunObservations;
}

const stopOf = (options?: RunOptions): Stop => options?.until ?? 'final';
const signalOf = (options?: { readonly signal?: AbortSignal }) => options?.signal ?? new AbortController().signal;

function observationPath(target: string): string {
  try {
    return statSync(target).isDirectory() ? join(target, 'run.db') : target;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return target;
    throw error;
  }
}

class RuntimeRun implements MigrationRun {
  readonly observations: RunObservations;
  private readonly spec: MigrationSpec;

  constructor(spec: MigrationSpec) {
    this.spec = spec;
    this.observations = createObservations(database(spec));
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
}

export class RaaRuntime implements MigrationBackend {
  readonly oracle: OracleBackend = {
    generate: (spec, options = {}) => generateOracleStandalone(spec, options, signalOf(options)),
    refine: (spec, options) => refineOracleStandalone(spec, options, signalOf(options)),
    certify: (spec, options = {}) => certifyOracle(spec, signalOf(options), options),
    inspect: (spec, options = {}) => inspectOracle(spec, options),
    verify: (spec, options = {}) => verifyOracle(spec, signalOf(options), options),
  };

  preflight(spec: MigrationSpec, options: PreflightOptions = {}): Promise<PreflightReport> {
    return runPreflight(spec, options.skipIndex ?? false, signalOf(options));
  }

  open(spec: MigrationSpec): MigrationRun {
    return new RuntimeRun(spec);
  }

  inspect(target: string): RunObservations {
    return createObservations(observationPath(target));
  }
}

export const createBackend = (): MigrationBackend => new RaaRuntime();
