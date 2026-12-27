import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
import { replanUnit, rewindTarget, undoTarget, type RewindResult, type UndoResult } from './migration/recovery.ts';
import { execute } from './migration/runner.ts';
import { MigrationPausedError, type Services } from './migration/services.ts';
import { checkPaths } from './preflight.ts';
import { ReportGenerator } from './reporting/index.ts';
import { openLiveSession } from './state/live.ts';
import { readFacts, runAvailability } from './state/read-model.ts';
import { claim, finish, open, snapshot } from './state/schema.ts';
import {
  addGuidance,
  getCheckpoint,
  getRun,
  latestCheckpoint,
  listGuidance,
  recordEvent,
  resolveSelector,
  setGuidanceActive,
  type CheckpointRecord,
} from './state/store.ts';
import { createChecker, createFormatter, createReconciler } from './verification/index.ts';
import { lock, openGit, type Git } from './workspace/index.ts';

export type Action =
  | 'run'
  | 'resume'
  | { readonly rewind: string }
  | { readonly undo: string }
  | { readonly retry: string; readonly model?: string; readonly guidance?: readonly string[] }
  | { readonly replan: string; readonly reason?: string; readonly guidance?: readonly string[] };

export interface Adapters {
  readonly index?: typeof indexSource;
  readonly dispatch?: Dispatch;
  readonly check?: CheckRunner;
  readonly validatePlan?: typeof validatePlan;
  readonly git?: Git;
  readonly format?: (cwd: string, paths: readonly string[], signal: AbortSignal) => Promise<void>;
  readonly reconcile?: (cwd: string, signal: AbortSignal) => Promise<readonly string[]>;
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
  options: { readonly explicit?: boolean; readonly signal?: AbortSignal } = {},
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
    if (action === 'run' && run && !options.explicit) throw new Error('Run exists; use resume');
    return {
      ...base,
      status: run?.status,
      head: latestCheckpoint(db),
    };
  });
}

async function withServices<T>(
  spec: Spec,
  action: Action,
  signal: AbortSignal,
  adapters: Adapters,
  body: (services: Services, db: DatabaseSync) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const file = database(spec);
  if (action !== 'run' && !existsSync(file)) throw new Error('No run exists; start with run');
  const release = await lock(spec, { session: true });
  try {
    await cleanupOrphans(spec.stateDir);
    signal.throwIfAborted();
    using db = open(file);
    const existing = getRun(db);
    if (action === 'run' && existing) throw new Error('Run exists; use resume');
    if (action !== 'run' && !existing) throw new Error('No run exists; start with run');
    const writer = claim(db, spec);
    const liveSession = openLiveSession(file, { runId: writer.runId, session: writer.session });
    try {
      liveSession.report({ phase: 'starting' });
      await using git = adapters.git ?? await openGit(spec, writer.runId);
      signal.throwIfAborted();
      liveSession.report({ phase: 'indexing' });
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
          spec,
          writer,
          git,
          source,
          check: adapters.check ?? createChecker(spec),
          format: adapters.format ?? (adapters.check ? undefined : createFormatter(spec)),
          reconcile: adapters.reconcile ?? (adapters.check ? undefined : createReconciler(spec)),
          validatePlan: adapters.validatePlan,
          dispatch: adapters.dispatch ?? createDispatch(spec),
          scheduler: new Scheduler(migrationLanes(spec.agents.concurrency)),
          locks: new FileLockManager(),
          mainQueue: new CommitQueue(),
          onPhase: (phase, detail) => liveSession.report({ phase, detail }),
        };
        const result = await body(services, db);
        signal.throwIfAborted();
        liveSession.report({ phase: 'finishing' });
        const finalRun = getRun(db);
        const resting = new Set(['init', 'planned', 'scaffolded', 'completed', 'paused']);
        const finalStatus = finalRun && resting.has(finalRun.status) ? finalRun.status : 'paused';
        finish(writer, finalStatus);
        await writeSessionReport(spec, db, writer.session);
        return result;
      } finally {
        await releaseSource(source);
      }
    } catch (error) {
      const current = getRun(db);
      if (current?.owner === writer.session) {
        const outcome = signal.aborted
          ? 'cancelled'
          : error instanceof MigrationPausedError
            ? 'paused'
            : 'failed';
        finish(writer, outcome, error instanceof Error ? error.message : String(error));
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

export async function migrate(
  input: Spec,
  action: Action,
  until: Stop,
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<CheckpointRecord> {
  const retry = typeof action === 'object' && 'retry' in action ? action : undefined;
  const spec = applyModelOverride(input, retry?.model);
  return withServices(spec, action, signal, adapters, async (s, db) => {
    if (typeof action === 'object' && 'rewind' in action) {
      s.onPhase?.('recovery', `Rewinding to ${action.rewind}`);
      await rewindTarget(s, action.rewind, signal);
    } else if (typeof action === 'object' && 'undo' in action) {
      s.onPhase?.('recovery', `Undoing ${action.undo}`);
      await undoTarget(s, action.undo, signal);
    } else if (retry) {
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
    } else if (typeof action === 'object' && 'replan' in action) {
      s.onPhase?.('recovery', `Replanning ${action.replan}`);
      for (const line of action.guidance ?? []) {
        addGuidance(db, { scope: 'unit', targetId: action.replan, body: line, origin: 'operator' });
      }
      await replanUnit(s, action.replan, action.reason ?? 'Operator requested replan', signal);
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
  return withServices(spec, { undo: target }, signal, adapters, s => {
    s.onPhase?.('recovery', `Undoing ${target}`);
    return undoTarget(s, target, signal);
  });
}

export async function rewind(
  spec: Spec,
  checkpointName: string,
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<RewindResult> {
  return withServices(spec, { rewind: checkpointName }, signal, adapters, s => {
    s.onPhase?.('recovery', `Rewinding to ${checkpointName}`);
    return rewindTarget(s, checkpointName, signal);
  });
}

export async function replan(
  spec: Spec,
  unitId: string,
  options: { readonly reason?: string; readonly guidance?: readonly string[] },
  signal: AbortSignal,
  adapters: Adapters = {},
): Promise<Plan> {
  return withServices(spec, { replan: unitId }, signal, adapters, async (s, db) => {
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
    } else if (source.startsWith('safe:')) target = getCheckpoint(db, source.slice(5));
    else target = getCheckpoint(db, source);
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
