import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { Stop } from './contracts.ts';
import { createObservations, type RunObservations } from './observability/observations.ts';
import { planPage } from './observability/plan.ts';
import { previewPlan, type PlanPreview, type PlanPreviewOptions } from './plan-preview.ts';
import { preflight as runPreflight } from './preflight.ts';
import { database, deliver, migrate, preview, type Action, type DryRunPreview } from './run.ts';
import type { Spec } from './spec.ts';

export { database } from './run.ts';
export type { Action } from './run.ts';
export type { DryRunPreview } from './run.ts';
export type { PlanPreview, PlanPreviewOptions } from './plan-preview.ts';
export type { InspectResultByView, InspectView } from './observability/observations.ts';
export { inspectViews, RunObservations } from './observability/observations.ts';
export type { EvidenceLocator, EvidenceOptions, EvidenceReader, EvidenceResult, EvidenceState } from './observability/evidence.ts';
export type { RunInvalidation } from './observability/sse.ts';
export type { ReportFacts, ReportJson } from './reporting/index.ts';
export { ReportGenerator } from './reporting/index.ts';
export type { RunAvailability, RunCursor, RunMarker, RunQueries, RunReader, CostSummary } from './state/read-model.ts';

export type MigrationSpec = Spec;
export type PreflightReport = Awaited<ReturnType<typeof runPreflight>>;
export type RuntimeRunResult = Awaited<ReturnType<typeof migrate>>;
export type RetryResult = RuntimeRunResult;
export type AdoptResult = RuntimeRunResult;
export type ExportOperationResult = Awaited<ReturnType<typeof deliver>>;

export interface PreflightOptions { skipIndex?: boolean; signal?: AbortSignal }
export interface RunOptions { until?: Stop; dryRun?: boolean; plan?: boolean; signal?: AbortSignal }
export interface ResumeOptions extends RunOptions { fromSafePoint?: string }
export interface RetryOptions extends RunOptions { model?: string; guidance?: readonly string[] }
export interface AdoptOptions { message?: string; signal?: AbortSignal }
export interface ExportOptions { ref: string; expected?: string; expect?: string; signal?: AbortSignal }
export interface MigrationRun {
  readonly observations: RunObservations;
  run(options: RunOptions & { dryRun: true }): Promise<DryRunPreview>;
  run(options: RunOptions & { plan: true }): Promise<DryRunPreview>;
  run(options?: RunOptions & { dryRun?: false; plan?: false }): Promise<RuntimeRunResult>;
  run(options: RunOptions): Promise<RuntimeRunResult | DryRunPreview>;
  resume(options: ResumeOptions & { dryRun: true }): Promise<DryRunPreview>;
  resume(options: ResumeOptions & { plan: true }): Promise<DryRunPreview>;
  resume(options?: ResumeOptions & { dryRun?: false; plan?: false }): Promise<RuntimeRunResult>;
  resume(options: ResumeOptions): Promise<RuntimeRunResult | DryRunPreview>;
  retry(target: string, options: RetryOptions & { dryRun: true }): Promise<DryRunPreview>;
  retry(target: string, options: RetryOptions & { plan: true }): Promise<DryRunPreview>;
  retry(target: string, options?: RetryOptions & { dryRun?: false; plan?: false }): Promise<RetryResult>;
  retry(target: string, options: RetryOptions): Promise<RetryResult | DryRunPreview>;
  previewRetry(target: string, options?: RetryOptions): Promise<DryRunPreview>;
  adopt(refOrPatch: string, options?: AdoptOptions): Promise<AdoptResult>;
  export(source: string, options: ExportOptions): Promise<ExportOperationResult>;
}

export interface MigrationBackend {
  preflight(spec: MigrationSpec, options?: PreflightOptions): Promise<PreflightReport>;
  open(spec: MigrationSpec): MigrationRun;
  inspect(path: string): RunObservations;
  previewPlan(path: string, options?: PlanPreviewOptions): Promise<PlanPreview>;
  planHtml(path: string, options?: PlanPreviewOptions): Promise<string>;
  exportHtml(path: string): string;
}

const stop = (options?: RunOptions) => options?.until ?? 'final';
const signal = (options?: { signal?: AbortSignal }) => options?.signal ?? new AbortController().signal;

function observationPath(path: string) {
  try {
    return statSync(path).isDirectory() ? join(path, 'run.db') : path;
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return path;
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
    if (options.dryRun || options.plan) return preview(this.spec, action, stop(options), { explicit: options.plan, signal: options.signal });
    return migrate(this.spec, action, stop(options), signal(options));
  }

  run(options: RunOptions & { dryRun: true }): Promise<DryRunPreview>;
  run(options: RunOptions & { plan: true }): Promise<DryRunPreview>;
  run(options?: RunOptions & { dryRun?: false; plan?: false }): Promise<RuntimeRunResult>;
  run(options: RunOptions): Promise<RuntimeRunResult | DryRunPreview>;
  run(options: RunOptions = {}) {
    return this.execute('run', options);
  }

  resume(options: ResumeOptions & { dryRun: true }): Promise<DryRunPreview>;
  resume(options: ResumeOptions & { plan: true }): Promise<DryRunPreview>;
  resume(options?: ResumeOptions & { dryRun?: false; plan?: false }): Promise<RuntimeRunResult>;
  resume(options: ResumeOptions): Promise<RuntimeRunResult | DryRunPreview>;
  resume(options: ResumeOptions = {}) {
    return this.execute(options.fromSafePoint ? { rewind: options.fromSafePoint } : 'resume', options);
  }

  retry(target: string, options: RetryOptions & { dryRun: true }): Promise<DryRunPreview>;
  retry(target: string, options: RetryOptions & { plan: true }): Promise<DryRunPreview>;
  retry(target: string, options?: RetryOptions & { dryRun?: false; plan?: false }): Promise<RetryResult>;
  retry(target: string, options: RetryOptions): Promise<RetryResult | DryRunPreview>;
  retry(target: string, options: RetryOptions = {}) {
    return this.execute({ retry: target, model: options.model, guidance: options.guidance && [...options.guidance] }, options);
  }

  previewRetry(target: string, options: RetryOptions = {}) {
    return preview(this.spec, { retry: target, model: options.model, guidance: options.guidance && [...options.guidance] },
      stop(options), { explicit: true, signal: options.signal });
  }

  adopt(refOrPatch: string, options: AdoptOptions = {}) {
    return migrate(this.spec, { adopt: refOrPatch, message: options.message }, 'final', signal(options));
  }

  export(source: string, options: ExportOptions) {
    if (options.expected && options.expect) throw new Error('Conflicting export options');
    if (!options.ref.startsWith('refs/')) throw new Error('Specify --ref refs/heads/<branch> or --ref refs/tags/<tag>');
    return deliver(this.spec, source, options.ref, options.expected ?? options.expect, options.signal);
  }
}

export class AamfRuntime implements MigrationBackend {
  preflight(spec: MigrationSpec, options: PreflightOptions = {}) {
    return runPreflight(spec, options.skipIndex ?? false, signal(options));
  }

  open(spec: MigrationSpec): MigrationRun {
    return new RuntimeRun(spec);
  }

  inspect(path: string): RunObservations {
    return createObservations(observationPath(path));
  }

  previewPlan(path: string, options: PlanPreviewOptions = {}) {
    return previewPlan(path, options);
  }

  async planHtml(path: string, options: PlanPreviewOptions = {}) {
    return planPage(await this.previewPlan(path, options));
  }

  exportHtml(path: string) {
    return this.inspect(path).exportHtml();
  }
}

export const createBackend = (): MigrationBackend => new AamfRuntime();
