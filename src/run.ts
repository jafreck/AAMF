import { existsSync } from 'node:fs';
import { mkdir, open as openFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Scheduler } from '@cadre-dev/framework/graph';
import { createDispatch } from './agents/index.ts';
import { database, isManagedOracle, type OracleConfinement, type Spec } from './config.ts';
import {
  DomainError,
  immutable,
  type CheckRunner,
  type CodeFileContent,
  type Dispatch,
  type GuidanceRecord,
  type GuidanceScope,
  type Plan,
  type Revision,
  type Stop,
  type TaskCodeFileResponse,
  type TaskCodePayload,
  type TaskTargetEntry,
  type UndoPreview,
  type VerifyMcpOptions,
  type VerifyMcpServer,
} from './contracts.ts';
import {
  cleanupOrphans,
  indexSource,
  probeSource,
  releaseSource,
  reuseSource,
  SourceIdentityChangedError,
  validatePlan,
} from './knowledge/index.ts';
import { checkCapabilities } from './languages/index.ts';
import { migrationLanes } from './migration/graph.ts';
import { CommitQueue, FileLockManager } from './migration/locks.ts';
import { previewUndo, replanUnit, rewindTarget, undoTarget, type RewindResult, type UndoResult } from './migration/recovery.ts';
import { execute } from './migration/runner.ts';
import { MigrationPausedError, type RecoverySession, type Services, type UndoServices } from './migration/services.ts';
import {
  certifyOracle as runCertifyOracle,
  inspectOracleStatus,
  resolveRuntimeOracle,
  type CertifyOracleResult,
  type OracleInspection,
} from './oracle/index.ts';
import { checkPaths } from './preflight.ts';
import { containsPath, errorCode } from './platform.ts';
import { generateReport } from './reporting/index.ts';
import { openLiveSession } from './state/live.ts';
import { queryRun, readRunSummary, readTaskContext, runAvailability } from './state/read-model.ts';
import { claim, finish, open, snapshot } from './state/schema.ts';
import {
  addGuidance,
  getCheckpoint,
  getRun,
  getSourceManifest,
  latestCheckpoint,
  listCheckpoints,
  listGuidance,
  listUnits,
  recordEvent,
  resolveSelector,
  setGuidanceActive,
  type CheckpointRecord,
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
  readonly oracleCheck?: CheckRunner;
  readonly certifyOracle?: typeof runCertifyOracle;
  readonly validatePlan?: typeof validatePlan;
  readonly git?: Git;
  readonly oracleGit?: Git;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, signal: AbortSignal) => Promise<readonly string[]>;
  readonly startVerifyMcp?: (options: VerifyMcpOptions) => Promise<VerifyMcpServer>;
}

export { database };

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

async function writeSessionReport(spec: Spec, db: DatabaseSync, session: string): Promise<string> {
  const summary = readRunSummary(db);
  if (!summary) return join(spec.stateDir, 'reports');
  const directory = join(spec.stateDir, 'reports');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [ext, content] of [
    ['json', JSON.stringify(generateReport(summary, 'json'), null, 2)],
    ['md', generateReport(summary, 'markdown')],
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
  readonly undoPreview?: UndoPreview;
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
  const probed = await probeSource(spec, true, options.signal);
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
  const availability = runAvailability(file);
  if (availability !== 'ready') {
    if (action !== 'run') throw new DomainError('bad_request', `Run state is ${availability}`);
    return base;
  }
  using db = open(file, true);
  return snapshot(db, () => {
    const run = getRun(db);
    if (action === 'run' && run) throw new Error('Run exists; use resume');
    const undoPreview = typeof action === 'object' ? previewUndo(db, action.retry) : undefined;
    return {
      ...base,
      status: run?.status,
      head: latestCheckpoint(db),
      ...(undoPreview ? { undoPreview } : {}),
    };
  });
}

async function reconcileGitRefs(db: DatabaseSync, git: Git, stage: 'migration' | 'oracle' = 'migration'): Promise<void> {
  const run = getRun(db);
  if (!run) return;
  const existing = await git.listRefs(git.runPrefix);
  const desired = new Map<string, string>();
  const isOracleStage = stage === 'oracle';
  const expectedCheckpointRepo = isOracleStage ? 'oracle' : 'target';
  const headCommit = isOracleStage ? run.oracleHeadCommit : run.headCommit;
  if (headCommit) {
    desired.set(`${git.runPrefix}/head`, headCommit);
  }
  for (const cp of listCheckpoints(db)) {
    if (cp.repo !== expectedCheckpointRepo) continue;
    const suffix = isOracleStage
      ? cp.name.replaceAll(':', '/')
      : cp.name.startsWith('unit:')
        ? `unit/${cp.name.slice(5)}`
        : cp.name;
    desired.set(`${git.runPrefix}/checkpoints/${suffix}`, cp.commit);
  }
  for (const unit of listUnits(db, stage)) {
    if (unit.branchCommit) {
      desired.set(`${git.runPrefix}/units/${unit.id}`, unit.branchCommit);
    }
  }
  const resolved = new Map<string, Revision>();
  for (const [ref, commit] of desired) {
    if (existing.get(ref) === commit) continue;
    let rev = resolved.get(commit);
    if (!rev) {
      rev = await git.resolveCommit(commit);
      resolved.set(commit, rev);
    }
    await git.setRef(ref, rev);
  }
  const unitsPrefix = `${git.runPrefix}/units/`;
  const checkpointsPrefix = `${git.runPrefix}/checkpoints/`;
  for (const ref of existing.keys()) {
    if ((ref.startsWith(unitsPrefix) || ref.startsWith(checkpointsPrefix)) && !desired.has(ref)) {
      await git.deleteRef(ref);
    }
  }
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
      await using oracleGit = isManagedOracle(spec.target.oracle)
        ? (adapters.oracleGit ?? await openGit(spec, writer.runId, {
            repoPath: spec.target.oracle.dir,
            languageId: spec.target.oracle.language,
            autoInit: true,
            workspaceSubdir: 'oracle',
          }))
        : undefined;
      signal.throwIfAborted();
      if (mode === 'existing') {
        await reconcileGitRefs(db, git, 'migration');
        if (oracleGit) await reconcileGitRefs(db, oracleGit, 'oracle');
      }
      const session: RecoverySession = {
        spec,
        writer,
        git,
        ...(oracleGit ? { oracleGit } : {}),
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
    const runRow = getRun(db);
    const expectedFingerprint = runRow?.sourceFingerprint ?? undefined;
    const storedManifest = !adapters.index && expectedFingerprint ? getSourceManifest(db) : null;
    const expectedBinding = expectedFingerprint && storedManifest
      ? { fingerprint: expectedFingerprint, manifest: storedManifest }
      : undefined;
    await cleanupOrphans(spec.stateDir, expectedFingerprint);
    signal.throwIfAborted();
    session.onPhase?.('indexing');
    const reused = !adapters.index && expectedBinding
      ? await reuseSource(spec, expectedBinding, signal)
      : null;
    const source = reused ?? await (adapters.index
      ? adapters.index(spec, signal)
      : indexSource(spec, signal, expectedBinding ?? expectedFingerprint));
    try {
      if (expectedFingerprint && source.fingerprint !== expectedFingerprint) {
        throw new SourceIdentityChangedError();
      }
      const services: Services = {
        ...session,
        source,
        check: adapters.check ?? createChecker(spec, () => resolveRuntimeOracle(spec, { sourceFingerprint: source.fingerprint })),
        oracleCheck: adapters.oracleCheck,
        certifyOracle: adapters.certifyOracle,
        format: adapters.format ?? (adapters.check ? undefined : createFormatter(spec)),
        reconcile: adapters.reconcile ?? (adapters.check ? undefined : createReconciler(spec)),
        startVerifyMcp: adapters.startVerifyMcp
          ?? (adapters.dispatch ? undefined : startVerifyMcpServer),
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
  return withExecutionServices(spec, mode, { preserveRunOnError: Boolean(retry) }, signal, adapters, async (s, db) => {
    if (retry) {
      s.onPhase?.('recovery', `Retrying ${retry.retry}`);
      const resolved = resolveSelector(db, retry.retry);
      await undoTarget(s, retry.retry, signal);
      for (const line of retry.guidance ?? []) {
        addGuidance(db, {
          scope: resolved.kind === 'task' ? 'task' : 'unit',
          targetId: resolved.kind === 'task' ? resolved.taskId : resolved.unitId,
          body: line,
          origin: 'operator',
        });
      }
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
  return withExecutionServices(spec, 'existing', { preserveRunOnError: true }, signal, adapters, async s => {
    s.onPhase?.('recovery', `Replanning ${unitId}`);
    return replanUnit(s, unitId, options.reason ?? 'Operator requested replan', signal, options.guidance ?? []);
  });
}

export async function addRunGuidance(
  spec: Spec,
  input: { readonly scope: GuidanceScope; readonly targetId?: string | null; readonly body: string },
): Promise<GuidanceRecord> {
  const file = database(spec);
  if (!existsSync(file)) throw new DomainError('bad_request', 'No run exists; start with run');
  using db = open(file);
  return addGuidance(db, { ...input, origin: 'operator' });
}

export async function toggleRunGuidance(spec: Spec, guidanceId: number, active: boolean): Promise<GuidanceRecord> {
  const file = database(spec);
  if (!existsSync(file)) throw new DomainError('bad_request', 'No run exists');
  using db = open(file);
  return setGuidanceActive(db, guidanceId, active);
}

export function listRunGuidance(spec: Spec, activeOnly = false): GuidanceRecord[] {
  const file = database(spec);
  if (!existsSync(file)) throw new DomainError('bad_request', 'No run exists');
  using db = open(file, true);
  return listGuidance(db, activeOnly);
}

export function previewUndoTarget(spec: Spec, target: string): UndoPreview {
  const file = database(spec);
  if (!existsSync(file)) throw new DomainError('bad_request', 'No run exists');
  using db = open(file, true);
  return snapshot(db, () => previewUndo(db, target));
}

const MAX_CODE_PREVIEW_BYTES = 256 * 1024;

function decodePreviewBuffer(filePath: string, raw: Buffer | null): CodeFileContent {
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

async function readSourcePreviewFile(sourceRoot: string, relPath: string): Promise<CodeFileContent> {
  const missing: CodeFileContent = { path: relPath, content: null, missing: true, binary: false, truncated: false };
  const abs = resolve(sourceRoot, relPath);
  if (!containsPath(sourceRoot, abs)) return missing;
  let realRoot: string;
  let realAbs: string;
  try {
    [realRoot, realAbs] = await Promise.all([realpath(sourceRoot), realpath(abs)]);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return missing;
    throw error;
  }
  if (!containsPath(realRoot, realAbs)) return missing;
  let handle: Awaited<ReturnType<typeof openFile>> | null = null;
  try {
    handle = await openFile(realAbs, 'r');
    const info = await handle.stat();
    if (!info.isFile()) return missing;
    const buffer = Buffer.allocUnsafe(MAX_CODE_PREVIEW_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return decodePreviewBuffer(relPath, buffer.subarray(0, bytesRead));
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return missing;
    throw error;
  } finally {
    await handle?.close();
  }
}

function loadTaskCodeRecord(spec: Spec, taskId: string) {
  const file = database(spec);
  if (runAvailability(file) !== 'ready') throw new DomainError('bad_request', 'No run exists');
  const context = queryRun(file, db => readTaskContext(db, taskId));
  if (!context) throw new DomainError('not_found', `Unknown task: ${taskId}`);
  return context;
}

export async function readTaskCode(spec: Spec, taskId: string, adapters: Adapters = {}): Promise<TaskCodePayload> {
  const data = loadTaskCodeRecord(spec, taskId);
  const commitSha = data.task.commitSha;

  if (!commitSha) {
    return {
      taskId: data.task.id,
      unitId: data.task.unitId,
      status: data.task.status,
      description: data.task.description,
      baseCommit: data.task.baseCommit,
      commitSha: null,
      sources: [...data.task.sources],
      targets: data.task.paths.map(filePath => ({ path: filePath, change: 'planned' })),
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.runId, { readOnly: true });
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = await git.parentCommit(headRev.commit);
  const changedMap = baseRev
    ? await git.changedStatus(baseRev, headRev)
    : new Map<string, 'added' | 'modified' | 'deleted'>();
  const unchangedPlanned = data.task.paths.filter(filePath => !changedMap.has(filePath));
  const existingPlanned = unchangedPlanned.length
    ? new Set(await git.listFiles(headRev, unchangedPlanned))
    : new Set<string>();
  const targetPathSet = new Set<string>(data.task.paths);
  for (const item of changedMap.keys()) targetPathSet.add(item);

  const targets: TaskTargetEntry[] = [...targetPathSet].sort().map(filePath => {
    const status = changedMap.get(filePath);
    if (status) return { path: filePath, change: status };
    return { path: filePath, change: existingPlanned.has(filePath) ? 'modified' : 'planned' };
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
): Promise<TaskCodeFileResponse> {
  const data = loadTaskCodeRecord(spec, taskId);
  if (side === 'source') {
    if (!data.task.sources.includes(filePath)) {
      throw new DomainError('not_found', `Unknown source file for task ${taskId}: ${filePath}`);
    }
    return { file: await readSourcePreviewFile(spec.source.path, filePath), diff: null };
  }

  const commitSha = data.task.commitSha;
  if (!commitSha) {
    if (!data.task.paths.includes(filePath)) {
      throw new DomainError('not_found', `Unknown target file for task ${taskId}: ${filePath}`);
    }
    return {
      file: { path: filePath, content: null, missing: true, binary: false, truncated: false },
      diff: '',
    };
  }

  await using git = adapters.git ?? await openGit(spec, data.runId, { readOnly: true });
  const headRev = await git.resolveCommit(commitSha);
  const baseRev = await git.parentCommit(headRev.commit);
  const allowed = new Set<string>(data.task.paths);
  if (baseRev) {
    for (const changed of await git.changed(baseRev, headRev)) allowed.add(changed);
  }
  if (!allowed.has(filePath)) {
    throw new DomainError('not_found', `Unknown target file for task ${taskId}: ${filePath}`);
  }
  const [raw, diff] = await Promise.all([
    git.readFile(headRev, filePath),
    baseRev ? git.diff(baseRev, headRev, [filePath]) : Promise.resolve(''),
  ]);
  return { file: decodePreviewBuffer(filePath, raw), diff };
}

export async function certifyRunOracle(
  spec: Spec,
  options: { readonly filter?: string; readonly confinement?: OracleConfinement } = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<CertifyOracleResult> {
  if (!isManagedOracle(spec.target.oracle)) {
    throw new DomainError('bad_request', 'target.oracle must be a managed oracle with dir and auto configured');
  }
  const file = database(spec);
  const sourceFingerprint = runAvailability(file) === 'ready'
    ? queryRun(file, db => getRun(db)?.sourceFingerprint ?? undefined)
    : undefined;
  return runCertifyOracle(
    spec,
    {
      oracleDir: spec.target.oracle.dir,
      filter: options.filter,
      confinement: options.confinement,
      sourceFingerprint,
      writeProvenance: !options.filter,
    },
    signal,
  );
}

export async function inspectRunOracle(spec: Spec): Promise<OracleInspection> {
  const file = database(spec);
  const sourceFingerprint = runAvailability(file) === 'ready'
    ? queryRun(file, db => getRun(db)?.sourceFingerprint ?? undefined)
    : undefined;
  return inspectOracleStatus(spec, { sourceFingerprint });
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
  if (!existsSync(file)) throw new DomainError('bad_request', 'No run to export');
  const release = await lock(spec);
  try {
    using db = open(file);
    const run = getRun(db);
    if (!run) throw new DomainError('bad_request', 'No run to export');
    let target: CheckpointRecord | undefined;
    if (source === 'head') {
      if (run.headCommit && run.headTree) {
        const latest = latestCheckpoint(db);
        target = latest?.commit === run.headCommit
          ? latest
          : {
              name: 'head',
              stage: latest?.stage ?? 0,
              repo: 'target',
              commit: run.headCommit,
              tree: run.headTree,
              unitId: null,
              createdAt: run.updatedAt,
            };
      }
    } else {
      target = getCheckpoint(db, source);
    }
    if (!target) throw new DomainError('not_found', `Unknown export source: ${source}`);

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
