import { spawn, type ChildProcess } from 'node:child_process';
import { database, type Spec } from '../config.ts';
import { DomainError, type GuidanceRecord, type GuidanceScope } from '../contracts.ts';
import { errorMessage } from '../platform.ts';
import type { CheckpointRecord } from '../state/store.ts';
import type {
  ConfigDocument,
  ConfigSummary,
  ControlPlane,
  ControlStatus,
  DashboardCapabilities,
  DisplayConfig,
  PreflightSummary,
  RetryPreview,
  TaskCodeFileResponse,
  TaskCodePayload,
  TaskCodeReader,
} from './model.ts';

export interface PreflightReportLike {
  readonly ok: boolean;
  readonly node: string;
  readonly git: { readonly version: string; readonly initializationRequired: boolean };
  readonly files: number;
  readonly indexers: readonly string[];
  readonly commands: readonly string[];
  readonly confinement: { readonly mechanism: string };
  readonly agent: { readonly runtime: string; readonly version?: string };
}

export interface ControlPlaneRun {
  previewUndo(target: string): RetryPreview;
  addGuidance(input: {
    readonly scope: GuidanceScope;
    readonly targetId?: string | null;
    readonly body: string;
  }): Promise<GuidanceRecord>;
  setGuidanceActive(id: number, active: boolean): Promise<GuidanceRecord>;
  export(source: string, options: { readonly ref: string; readonly expected?: string }): Promise<CheckpointRecord>;
  readTaskCode(taskId: string): Promise<TaskCodePayload>;
  readTaskCodeFile(taskId: string, side: 'source' | 'target', filePath: string): Promise<TaskCodeFileResponse>;
}

export interface ControlPlaneBackend {
  preflight(spec: Spec, options?: { readonly skipIndex?: boolean }): Promise<PreflightReportLike>;
  open(spec: Spec): ControlPlaneRun;
  inspect(path: string, capabilities?: DashboardCapabilities): { invalidation(): { readonly liveActive: boolean } };
}

export function redactEnvMap(env: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.keys(env).sort().map(key => [key, '[redacted]']));
}

export function sanitizeSpecForDisplay(spec: Spec): DisplayConfig {
  const indexers = Object.fromEntries(
    Object.entries(spec.source.indexing.indexers).map(([lang, entry]) => [
      lang,
      { ...entry, env: redactEnvMap(entry.env) },
    ]),
  );
  return {
    ...spec,
    source: {
      ...spec.source,
      indexing: {
        ...spec.source.indexing,
        indexers,
      },
    },
    agents: {
      ...spec.agents,
      env: redactEnvMap(spec.agents.env),
    },
  };
}

export function summarizeConfig(spec: Spec): ConfigSummary {
  return {
    name: spec.name,
    sourcePath: spec.source.path,
    sourceLanguages: spec.source.languages,
    targetPath: spec.target.path,
    targetLanguage: spec.target.language,
    stateDir: spec.stateDir,
    runtime: spec.agents.runtime,
    concurrency: spec.agents.concurrency,
    reviewMode: spec.checks.review,
    lintMode: spec.checks.lint,
    hasOracle: Boolean(spec.target.oracle),
    maxRepairAttempts: spec.budgets.maxRepairAttempts,
    maxReviewRounds: spec.budgets.maxReviewRounds,
    onExhausted: spec.budgets.onExhausted,
  };
}

export function summarizePreflight(report: PreflightReportLike): PreflightSummary {
  return {
    ok: report.ok,
    node: report.node,
    gitVersion: report.git.version,
    gitInitRequired: report.git.initializationRequired,
    files: report.files,
    indexers: report.indexers,
    commands: report.commands,
    confinement: report.confinement.mechanism,
    agentRuntime: report.agent.runtime,
    agentVersion: report.agent.version,
  };
}

export function parseChildError(stderr: string, exitCode: number | null): string {
  const lines = stderr.trim().split('\n').reverse();
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string') {
        return parsed.error;
      }
    } catch {
      continue;
    }
  }
  const trimmed = stderr.trim();
  return trimmed || `Process exited with code ${exitCode ?? 'unknown'}`;
}

export function createTaskCodeReader(
  spec: Spec,
  runtimeBackend: Pick<ControlPlaneBackend, 'open'>,
): TaskCodeReader {
  return {
    taskCode(taskId) {
      return runtimeBackend.open(spec).readTaskCode(taskId);
    },
    taskCodeFile(taskId, side, filePath) {
      return runtimeBackend.open(spec).readTaskCodeFile(taskId, side, filePath);
    },
  };
}

export function createProcessControlPlane(
  configPath: string,
  spec: Spec,
  runtimeBackend: ControlPlaneBackend,
  cliEntrypoint: string,
): ControlPlane {
  const listeners = new Set<() => void>();
  let child: ChildProcess | null = null;
  let activeAction: string | null = null;
  let lastError: string | null = null;
  let cancelRequested = false;

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const currentStatus = (): ControlStatus => ({
    writable: true,
    managedActive: child !== null,
    activeAction,
    lastError,
  });

  const launchSubcommand = (label: string, args: readonly string[]): ControlStatus => {
    if (child !== null) {
      throw new DomainError('conflict', `Migration action already running: ${activeAction ?? 'active'}`);
    }
    const obs = runtimeBackend.inspect(database(spec), {
      hasOracle: Boolean(spec.target.oracle),
      reviewMode: spec.checks.review,
    });
    if (obs.invalidation().liveActive) {
      throw new DomainError('conflict', 'Another migration session is currently active');
    }
    lastError = null;
    cancelRequested = false;
    activeAction = label;
    const spawned = spawn(process.execPath, [cliEntrypoint, '--json', '-c', configPath, ...args], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child = spawned;
    let stderr = '';
    spawned.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 32_768) stderr = stderr.slice(-32_768);
    });
    spawned.once('error', error => {
      if (child === spawned) {
        child = null;
        activeAction = null;
        lastError = error.message;
        emit();
      }
    });
    spawned.once('exit', (exitCode, sig) => {
      if (child === spawned) {
        child = null;
        activeAction = null;
        if (!cancelRequested && exitCode !== 0 && sig !== 'SIGINT') {
          lastError = parseChildError(stderr, exitCode);
        }
        emit();
      }
    });
    emit();
    return currentStatus();
  };

  return {
    configSummary: () => summarizeConfig(spec),
    configDocument: (): ConfigDocument => ({
      path: configPath,
      config: sanitizeSpecForDisplay(spec),
    }),
    status: currentStatus,
    async preflight(skipIndex?: boolean): Promise<PreflightSummary> {
      try {
        return summarizePreflight(await runtimeBackend.preflight(spec, { skipIndex }));
      } catch (error) {
        return { ok: false, error: errorMessage(error) };
      }
    },
    async start(options) {
      const args = ['run', ...(options.until ? ['--until', options.until] : [])];
      return launchSubcommand('run', args);
    },
    async resume(options) {
      const args = ['resume', ...(options.until ? ['--until', options.until] : [])];
      return launchSubcommand('resume', args);
    },
    async cancel() {
      if (child) {
        cancelRequested = true;
        child.kill('SIGINT');
      }
      return currentStatus();
    },
    previewRetry(target) {
      return runtimeBackend.open(spec).previewUndo(target);
    },
    async retry(target, options) {
      const args = [
        'retry',
        ...(options.until ? [`--until=${options.until}`] : []),
        ...(options.model ? [`--model=${options.model}`] : []),
        ...(options.guidance ?? []).map(line => `--guidance=${line}`),
        '--',
        target,
      ];
      return launchSubcommand(`retry ${target}`, args);
    },
    async replan(unitId, options) {
      const args = [
        'replan',
        ...(options.reason ? [`--reason=${options.reason}`] : []),
        ...(options.guidance ?? []).map(line => `--guidance=${line}`),
        '--',
        unitId,
      ];
      return launchSubcommand(`replan ${unitId}`, args);
    },
    addGuidance(input) {
      return runtimeBackend.open(spec).addGuidance(input);
    },
    setGuidanceActive(guidanceId, active) {
      return runtimeBackend.open(spec).setGuidanceActive(guidanceId, active);
    },
    exportRef(source, options) {
      return runtimeBackend.open(spec).export(source, options);
    },
    ...createTaskCodeReader(spec, runtimeBackend),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      listeners.clear();
      if (child) {
        cancelRequested = true;
        child.kill('SIGTERM');
        child = null;
        activeAction = null;
      }
    },
  };
}
