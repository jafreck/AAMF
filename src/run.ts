import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Scheduler } from '@cadre-dev/framework/graph';
import { createDispatch } from './agents/index.ts';
import type { Spec } from './config.ts';
import {
  immutable,
  type CheckRunner,
  type Dispatch,
  type GuidanceRecord,
  type GuidanceScope,
  type Plan,
  type Stop,
  type VerifyMcpOptions,
  type VerifyMcpServer,
} from './contracts.ts';
import {
  cleanupOrphans,
  indexSource,
  probeSource,
  releaseSource,
  reuseSource,
  validatePlan,
} from './knowledge/index.ts';
import { checkCapabilities } from './languages/index.ts';
import { migrationLanes } from './migration/graph.ts';
import { CommitQueue, FileLockManager } from './migration/locks.ts';
import { previewUndo, replanUnit, rewindTarget, undoTarget, type RewindResult, type UndoPreview, type UndoResult } from './migration/recovery.ts';
import { execute } from './migration/runner.ts';
import { MigrationPausedError, type RecoverySession, type Services, type UndoServices } from './migration/services.ts';
import { checkPaths } from './preflight.ts';
import { containsPath, errorCode } from './platform.ts';
import { ReportGenerator } from './reporting/index.ts';
import { openLiveSession } from './state/live.ts';
import { readFacts, runAvailability } from './state/read-model.ts';
import { claim, finish, open, snapshot } from './state/schema.ts';
import {
  addGuidance,
  getCheckpoint,
  getRun,
  getUnit,
  latestCheckpoint,
  listGuidance,
  listTasks,
  recordEvent,
  resolveSelector,
  setGuidanceActive,
  type CheckpointRecord,
  type TaskRecord,
} from './state/store.ts';
import { createChecker, createFormatter, createReconciler } from './verification/index.ts';
import { startVerifyMcpServer } from './verification/mcp.ts';
import { lock, openGit, type Git } from './workspace/index.ts';

export type Action =
  | 'run'
  | 'resume'
  | { readonly retry: string; readonly model?: string; readonly guidance?: readonly string[] };

export interface Adapters {
  readonly index?: typeof indexSource;
  readonly dispatch?: Dispatch;
  readonly check?: CheckRunner;
  readonly validatePlan?: typeof validatePlan;
  readonly git?: Git;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly startVerifyMcp?: (options: VerifyMcpOptions) => Promise<VerifyMcpServer>;
}

export const database = (spec: Pick<Spec, 'stateDir'>) => join(spec.stateDir, 'run.db');

function applyModelOverride(spec: Spec, modelName?: string): Spec {
  if (!modelName) return spec;
  const next = structuredClone(spec);
  next.agents.models.default = { ...next.agents.models.default, model: modelName };
  if (next.agents.models.planner) next.agents.models.planner.model = modelName;
  if (next.agents.models.worker) next.agents.models.worker.model = modelName;
  if (next.agents.models.reviewer) next.agents.models.reviewer.model = modelName;
  if (next.agents.models.escalate) next.agents.models.escalate.model = modelName;
  return immutable(next);
}

export async function writeSessionReport(spec: Spec, db: DatabaseSync, session: string): Promise<string> {
  const facts = readFacts(db);
  if (!facts) return join(spec.stateDir, 'reports');
  const generator = new ReportGenerator();
  const directory = join(spec.stateDir, 'reports');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [ext, content] of [
    ['json', JSON.stringify(generator.generate(facts, 'json'), null, 2)],
    ['md', generator.generate(facts, 'markdown')],
  ] as const) {
    const target = join(directory, `${session}.${ext}`);
    const staged = `${target}.tmp`;
    await writeFile(staged, content, { mode: 0o600 });
    await rename(staged, target);
  }
  return directory;
}

export interface DryRunPreview {
  readonly mode: 'Dry-run';
  readonly until: Stop;
  readonly executed: false;
  readonly target: string;
  readonly database: string;
  readonly selectedFiles: number;
  readonly assets: number;
  readonly indexers: readonly string[];
  readonly runtime: string;
  readonly concurrency: number;
  readonly head?: CheckpointRecord;
  readonly status?: string;
}

export async function preview(
  spec: Spec,
  action: Action,
  until: Stop,
  options: { readonly signal?: AbortSignal } = {},
): Promise<DryRunPreview> {
  options.signal?.throwIfAborted();
  const file = database(spec);
  if (action !== 'run' && !existsSync(file)) throw new Error('No run to resume');
  checkCapabilities(spec);
  await checkPaths(spec);
  const probed = await probeSource(spec, true);
  const base: DryRunPreview = {
    mode: 'Dry-run',
    until,
    executed: false,
    target: spec.target.path,
    database: file,
    selectedFiles: probed.files.length,
    assets: spec.source.assets.length,
    indexers: probed.indexers,
    runtime: spec.agents.runtime,
    concurrency: spec.agents.concurrency,
  };
  if (!existsSync(file)) return base;
  if (runAvailability(file) !== 'ready') return base;
  using db = open(file, true);
  return snapshot(db, () => {
    const run = getRun(db);
    if (action === 'run' && run) throw new Error('Run exists; use resume');
    return {
      ...base,
      status: run?.status,
      head: latestCheckpoint(db),
    };
  });
}

async function withRunSession<T>(
  spec: Spec,
  mode: 'create' | 'existing',
  options: { readonly preserveRunOnError?: boolean },
  signal: AbortSignal,
  adapters: Adapters,
  body: (session: RecoverySession, db: DatabaseSync) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const file = database(spec);
  if (mode === 'existing' && !existsSync(file)) throw new Error('No run exists; start with run');
  const release = await lock(spec, { session: true });
  try {
    signal.throwIfAborted();
    using db = open(file);
    const existing = getRun(db);
    if (mode === 'create' && existing) throw new Error('Run exists; use resume');
    if (mode === 'existing' && !existing) throw new Error('No run exists; start with run');
    const previousStatus = existing?.status;
    const previousError = existing?.error ?? undefined;
    const writer = claim(db, spec);
    const liveSession = openLiveSession(file, { runId: writer.runId, session: writer.session });
    let mutated = false;
    try {
      liveSession.report({ phase: 'starting' });
      await using git = adapters.git ?? await openGit(spec, writer.runId);
      signal.throwIfAborted();
      const session: RecoverySession = {
        spec,
        writer,
        git,
        onPhase: (phase, detail, check) => liveSession.report({
          phase,
          ...(detail !== undefined ? { detail } : {}),
          ...(check !== undefined ? { check } : {}),
        }),
        markMutated: () => { mutated = true; },
      };
      const result = await body(session, db);
      signal.throwIfAborted();
      liveSession.report({ phase: 'finishing' });
      const finalRun = getRun(db);
      const resting = new Set(['init', 'planned', 'scaffolded', 'completed', 'paused']);
      const finalStatus = finalRun && resting.has(finalRun.status) ? finalRun.status : 'paused';
      finish(writer, finalStatus);
      await writeSessionReport(spec, db, writer.session);
      return result;
    } catch (error) {
      const current = getRun(db);
      if (current?.owner === writer.session) {
        if (options.preserveRunOnError && !mutated && previousStatus && !signal.aborted) {
          const preservedStatus = previousStatus === 'running' ? 'paused' : previousStatus;
          finish(writer, preservedStatus, previousError);
        } else {
          const outcome = signal.aborted
            ? 'cancelled'
            : error instanceof MigrationPausedError
              ? 'paused'
              : 'failed';
          finish(writer, outcome, error instanceof Error ? error.message : String(error));
        }
        await writeSessionReport(spec, db, writer.session);
      }
      throw error;
    } finally {
      liveSession.close();
    }
  } finally {
    await release();
  }
}

async function withExecutionServices<T>(
  spec: Spec,
  mode: 'create' | 'existing',
  options: { readonly preserveRunOnError?: boolean },
  signal: AbortSignal,
  adapters: Adapters,
  body: (services: Services, db: DatabaseSync) => Promise<T>,
): Promise<T> {
  return withRunSession(spec, mode, options, signal, adapters, async (session, db) => {
    await cleanupOrphans(spec.stateDir);
    signal.throwIfAborted();
    session.onPhase?.('indexing');
    const runRow = getRun(db);
    const expectedFingerprint = runRow?.sourceFingerprint ?? undefined;
    const reused = !adapters.index && runRow?.sourceFingerprint && runRow.sourceManifest
      ? await reuseSource(spec, { fingerprint: runRow.sourceFingerprint, manifest: runRow.sourceManifest }, signal)
      : null;
    const source = reused ?? await (adapters.index
      ? adapters.index(spec, signal)
      : indexSource(spec, signal, expectedFingerprint));
    try {
      if (expectedFingerprint && source.fingerprint !== expectedFingerprint) {
        throw new Error('Source identity changed');
      }
      const services: Services = {
        ...session,
        source,
        check: adapters.check ?? createChecker(spec),
        format: adapters.format ?? (adapters.check ? undefined : createFormatter(spec)),
        reconcile: adapters.reconcile ?? (adapters.check ? undefined : createReconciler(spec)),
        startVerifyMcp: adapters.startVerifyMcp
          ?? (adapters.dispatch || spec.agents.runtime === 'replay' ? undefined : startVerifyMcpServer),
        validatePlan: adapters.validatePlan,
        dispatch: adapters.dispatch ?? createDispatch(spec),
        scheduler: new Scheduler(migrationLanes(spec.agents.concurrency)),
        locks: new FileLockManager(),
        mainQueue: new CommitQueue(),
      };
      return await body(services, db);
    } finally {
      await releaseSource(source);
    }
  });
}

export async function migrate(
  input: Spec,
  action: Action,
  until: Stop,
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<CheckpointRecord> {
  const retry = typeof action === 'object' ? action : undefined;
  const spec = applyModelOverride(input, retry?.model);
  const mode = action === 'run' ? 'create' : 'existing';
  return withExecutionServices(spec, mode, {}, signal, adapters, async (s, db) => {
    if (retry) {
      s.onPhase?.('recovery', `Retrying ${retry.retry}`);
      const resolved = resolveSelector(db, retry.retry);
      for (const line of retry.guidance ?? []) {
        addGuidance(db, {
          scope: resolved.kind === 'task' ? 'task' : 'unit',
          targetId: resolved.kind === 'task' ? resolved.taskId : resolved.unitId,
          body: line,
          origin: 'operator',
        });
      }
      await undoTarget(s, retry.retry, signal);
      recordEvent(db, {
        sessionId: s.writer.session,
        kind: 'retry',
        target: retry.retry,
        detail: { model: retry.model ?? null, guidance: retry.guidance ?? [] },
      });
    }
    return execute(s, until, signal);
  });
}

export async function undo(
  spec: Spec,
  target: string,
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<UndoResult> {
  return withRunSession(spec, 'existing', { preserveRunOnError: true }, signal, adapters, session => {
    session.onPhase?.('recovery', `Undoing ${target}`);
    const services: UndoServices = {
      ...session,
      dispatch: adapters.dispatch ?? createDispatch(spec),
      scheduler: new Scheduler(migrationLanes(spec.agents.concurrency)),
      reconcile: adapters.reconcile ?? (adapters.check ? undefined : createReconciler(spec)),
    };
    return undoTarget(services, target, signal);
  });
}

export async function rewind(
  spec: Spec,
  checkpointName: string,
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<RewindResult> {
  return withRunSession(spec, 'existing', { preserveRunOnError: true }, signal, adapters, session => {
    session.onPhase?.('recovery', `Rewinding to ${checkpointName}`);
    return rewindTarget(session, checkpointName, signal);
  });
}

export async function replan(
  spec: Spec,
  unitId: string,
  options: { readonly reason?: string; readonly guidance?: readonly string[] },
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<Plan> {
  return withExecutionServices(spec, 'existing', { preserveRunOnError: true }, signal, adapters, async (s, db) => {
    s.onPhase?.('recovery', `Replanning ${unitId}`);
    for (const line of options.guidance ?? []) {
      addGuidance(db, { scope: 'unit', targetId: unitId, body: line, origin: 'operator' });
    }
    return replanUnit(s, unitId, options.reason ?? 'Operator requested replan', signal);
  });
}

export async function addRunGuidance(
  spec: Spec,
  input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string },
): Promise<GuidanceRecord> {
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run exists; start with run');
  const release = await lock(spec);
  try {
    using db = open(file);
    return addGuidance(db, { ...input, origin: 'operator' });
  } finally {
    await release();
  }
}

export async function toggleRunGuidance(spec: Spec, guidanceId: number, active: boolean): Promise<GuidanceRecord> {
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run exists');
  const release = await lock(spec);
  try {
    using db = open(file);
    return setGuidanceActive(db, guidanceId, active);
  } finally {
    await release();
  }
}

export function listRunGuidance(spec: Spec, activeOnly = false): GuidanceRecord[] {
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run exists');
  using db = open(file, true);
  return listGuidance(db, activeOnly);
}

export function previewRetryTarget(spec: Spec, target: string): UndoPreview {
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run exists');
  using db = open(file, true);
  return snapshot(db, () => previewUndo(db, target));
}

const MAX_CODE_PREVIEW_BYTES = 256 * 1024;

export interface ReadCodeFile {
  readonly path: string;
  readonly content: string | null;
  readonly missing: boolean;
  readonly binary: boolean;
  readonly truncated: boolean;
}

export interface ReadTaskTargetEntry {
  readonly path: string;
  readonly change: 'added' | 'modified' | 'deleted' | 'planned';
}

export interface ReadTaskCodeResult {
  readonly taskId: string;
  readonly unitId: string;
  readonly status: TaskRecord['status'];
  readonly description: string;
  readonly baseCommit: string | null;
  readonly commitSha: string | null;
  readonly sources: readonly string[];
  readonly targets: readonly ReadTaskTargetEntry[];
}

export interface ReadTaskCodeFileResult {
  readonly file: ReadCodeFile;
  readonly diff: string | null;
}

function decodePreviewBuffer(filePath: string, raw: Buffer | null): ReadCodeFile {
  if (raw === null) {
    return { path: filePath, content: null, missing: true, binary: false, truncated: false };
  }
  const sample = raw.subarray(0, Math.min(raw.length, 8192));
  if (sample.includes(0)) {
    return { path: filePath, content: null, missing: false, binary: true, truncated: false };
  }
  const truncated = raw.length > MAX_CODE_PREVIEW_BYTES;
  const slice = truncated ? raw.subarray(0, MAX_CODE_PREVIEW_BYTES) : raw;
  return { path: filePath, content: slice.toString('utf8'), missing: false, binary: false, truncated };
}

async function readSourcePreviewFile(sourceRoot: string, relPath: string): Promise<ReadCodeFile> {
  const abs = resolve(sourceRoot, relPath);
  if (!containsPath(sourceRoot, abs)) {
    return { path: relPath, content: null, missing: true, binary: false, truncated: false };
  }
  try {
    const raw = await readFile(abs);
    return decodePreviewBuffer(relPath, raw);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return { path: relPath, content: null, missing: true, binary: false, truncated: false };
    }
    throw error;
  }
}

function loadTaskCodeRecord(spec: Spec, taskId: string) {
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run exists');
  using db = open(file, true);
  return snapshot(db, () => {
    const run = getRun(db);
    if (!run) throw new Error('No run exists');
    const task = listTasks(db).find(item => item.id === taskId);
    if (!task) throw new Error(`Unknown task: ${taskId}`);
    const unit = getUnit(db, task.unitId);
    return { run, task, unit };
  });
}

export async function readTaskCode(spec: Spec, taskId: string, adapters: Adapters = {}): Promise<ReadTaskCodeResult> {
  const data = loadTaskCodeRecord(spec, taskId);
  const commitSha = data.task.commitSha ?? data.unit?.branchCommit ?? data.unit?.mergedCommit ?? data.run.headCommit;
  const baseCommit = data.task.baseCommit ?? data.unit?.baseCommit ?? null;

  if (!commitSha) {
    return {
      taskId: data.task.id,
      unitId: data.task.unitId,
      status: data.task.status,
      description: data.task.description,
      baseCommit,
      commitSha: null,
      sources: [...data.task.sources],
      targets: data.task.paths.map(filePath => ({ path: filePath, change: 'planned' })),
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.run.id);
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = baseCommit ? await git.resolveCommit(baseCommit).catch(() => null) : null;
  const [changedPaths, headFiles, baseFiles] = await Promise.all([
    baseRev ? git.changed(baseRev, headRev) : Promise.resolve<string[]>([]),
    git.listFiles(headRev),
    baseRev ? git.listFiles(baseRev) : Promise.resolve<string[]>([]),
  ]);
  const headSet = new Set(headFiles);
  const baseSet = new Set(baseFiles);
  const changedSet = new Set(changedPaths);
  const targetPathSet = new Set<string>(data.task.paths);
  if (data.task.commitSha) {
    for (const item of changedPaths) targetPathSet.add(item);
  }

  const targets: ReadTaskTargetEntry[] = [...targetPathSet].sort().map(filePath => {
    const inHead = headSet.has(filePath);
    const inBase = baseSet.has(filePath);
    if (changedSet.has(filePath)) {
      if (inHead && !inBase) return { path: filePath, change: 'added' };
      if (!inHead && inBase) return { path: filePath, change: 'deleted' };
      return { path: filePath, change: 'modified' };
    }
    return { path: filePath, change: inHead ? 'modified' : 'planned' };
  });

  return {
    taskId: data.task.id,
    unitId: data.task.unitId,
    status: data.task.status,
    description: data.task.description,
    baseCommit: baseRev?.commit ?? null,
    commitSha: headRev.commit,
    sources: [...data.task.sources],
    targets,
  };
}

export async function readTaskCodeFile(
  spec: Spec,
  taskId: string,
  side: 'source' | 'target',
  filePath: string,
  adapters: Adapters = {},
): Promise<ReadTaskCodeFileResult> {
  const data = loadTaskCodeRecord(spec, taskId);
  if (side === 'source') {
    if (!data.task.sources.includes(filePath)) {
      throw new Error(`Unknown source file for task ${taskId}: ${filePath}`);
    }
    return { file: await readSourcePreviewFile(spec.source.path, filePath), diff: null };
  }

  const commitSha = data.task.commitSha ?? data.unit?.branchCommit ?? data.unit?.mergedCommit ?? data.run.headCommit;
  const baseCommit = data.task.baseCommit ?? data.unit?.baseCommit ?? null;
  if (!commitSha) {
    if (!data.task.paths.includes(filePath)) {
      throw new Error(`Unknown target file for task ${taskId}: ${filePath}`);
    }
    return {
      file: { path: filePath, content: null, missing: true, binary: false, truncated: false },
      diff: '',
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.run.id);
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = baseCommit ? await git.resolveCommit(baseCommit).catch(() => null) : null;
  const allowed = new Set<string>(data.task.paths);
  if (data.task.commitSha && baseRev) {
    for (const changed of await git.changed(baseRev, headRev)) allowed.add(changed);
  }
  if (!allowed.has(filePath)) {
    throw new Error(`Unknown target file for task ${taskId}: ${filePath}`);
  }
  const [raw, diff] = await Promise.all([
    git.readFile(headRev, filePath),
    baseRev ? git.diff(baseRev, headRev, [filePath]) : Promise.resolve(''),
  ]);
  return { file: decodePreviewBuffer(filePath, raw), diff };
}

export async function deliver(
  spec: Spec,
  source: string,
  ref: string,
  expected?: string,
  signal?: AbortSignal,
): Promise<CheckpointRecord> {
  signal?.throwIfAborted();
  const file = database(spec);
  if (!existsSync(file)) throw new Error('No run to export');
  const release = await lock(spec);
  try {
    using db = open(file);
    const run = getRun(db);
    if (!run) throw new Error('No run to export');
    let target: CheckpointRecord | undefined;
    if (source === 'head') {
      if (run.headCommit && run.headTree) {
        const latest = latestCheckpoint(db);
        target = latest?.commit === run.headCommit
          ? latest
          : {
              name: 'head',
              stage: latest?.stage ?? 0,
              commit: run.headCommit,
              tree: run.headTree,
              unitId: null,
              createdAt: run.updatedAt,
            };
      }
    } else {
      target = getCheckpoint(db, source);
    }
    if (!target) throw new Error(`Unknown export source: ${source}`);

    await using git = await openGit(spec, run.id);
    const rev = await git.resolveCommit(target.commit);
    const observed = await git.observeRef(ref);
    const old = expected ?? observed;
    signal?.throwIfAborted();
    await git.exportRef(rev, ref, old);
    recordEvent(db, {
      kind: 'export',
      target: ref,
      fromCommit: old,
      toCommit: rev.commit,
      detail: { source, checkpoint: target.name },
    });
    return target;
  } finally {
    await release();
  }
}
