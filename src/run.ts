import { existsSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PriorityWorkerPool } from '@cadre-dev/framework/flow';
import { adopt, type Adoption } from './adoption.ts';
import { AgentContextService } from './agents/context.ts';
import { createDispatch } from './agents/index.ts';
import { checked } from './agents/protocol.ts';
import { agentContext } from './agents/role-context.ts';
import type { CheckedDispatch, Dispatch, Revision, Verify } from './contracts.ts';
import { cleanupOrphans, indexSource, probeSource, releaseSource, reuseSource, sourceManifest, validatePlan } from './knowledge/index.ts';
import { checkCapabilities } from './languages/index.ts';
import { execute, type Stop } from './migration/stages.ts';
import { checkPaths } from './preflight.ts';
import { bindVerificationEnvironment, immutable, type Spec } from './spec.ts';
import { installInvalidation, pendingInvalidation, prepareInvalidation, previewInvalidation,
  rejectInvalidation } from './state/accept.ts';
import { objects, revision, tip } from './state/identity.ts';
import { boundSource, exportSource, matchingRun, pendingAdoption, reachedLimit, recordRetry, requestExport,
  runIdentity, settleExport, sourceBinding } from './state/operator.ts';
import { stageIndexByExecution } from './policy/observations.ts';
import { openLiveSession } from './state/live.ts';
import { queryRun, runAvailability } from './state/read-model.ts';
import { ReportGenerator } from './reporting/index.ts';
import { recoveryInputs } from './state/recovery.ts';
import { claim, finish, open, snapshot, type Writer } from './state/schema.ts';
import { contribution } from './state/unit-work.ts';
import { captureBaseline, createFormat, createReconcile, createVerify, validateBaseline } from './verification/index.ts';
import { lock, openGit, type Git } from './workspace/index.ts';

interface Retry { retry: string; model?: string; guidance?: string[] }
export type Action = { rewind: string } | Retry | Adoption | 'run' | 'resume';
export const database = (spec: Spec) => join(spec.pipeline.stateDir, 'run.db');

export async function writeSessionReport(spec: Spec, db: DatabaseSync, session: string) {
  const facts = queryRun(db).reports.facts();
  const generator = new ReportGenerator();
  const directory = join(spec.pipeline.stateDir, 'reports');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [extension, content] of [
    ['json', JSON.stringify(generator.generate(facts, 'json'), null, 2)],
    ['md', generator.generate(facts, 'markdown')],
  ] as const) {
    const target = join(directory, `${session}.${extension}`);
    const staged = `${target}.tmp`;
    await writeFile(staged, content, { mode: 0o600 });
    await rename(staged, target);
  }
  return directory;
}

export interface PreviewOptions { explicit?: boolean; signal?: AbortSignal }

export function retrySettings(spec: Spec, action: Retry): Spec {
  const next = structuredClone(spec);
  if (action.model) {
    for (const tier of ['fast', 'balanced', 'frontier'] as const) {
      next.agents.tiers[tier] = { ...next.agents.tiers[tier], model: action.model };
    }
    for (const route of Object.values(next.agents.byRole)) if (route) route.model = action.model;
    if (next.agents.retryEscalation) next.agents.retryEscalation.model = action.model;
  }
  return immutable(next);
}

async function recover(writer: Writer, git: Git, signal: AbortSignal) {
  const pending = pendingInvalidation(writer.db);
  if (!pending) return writer;
  let onto: Revision = revision(writer.db, pending.boundary);
  await git.check(onto);
  if (pending.selected) {
    try {
      // These speculative trees are never accepted. The actual replay rechecks
      // each delta against its newly composed predecessors before verification.
      for (const input of recoveryInputs(writer.db, pending.generation)) {
        signal.throwIfAborted();
        const { from, to } = contribution(writer, revision(writer.db, input.acceptance));
        onto = await git.compose(from, to, onto, `Check retained ${to.name}`);
      }
    } catch (error) {
      signal.throwIfAborted();
      const reason = `Cannot replay retained work: ${String(error)}; resume --from-safe-point skeleton`;
      rejectInvalidation(writer, reason);
      throw new Error(reason, { cause: error });
    }
  }
  signal.throwIfAborted();
  return installInvalidation(writer);
}

function previewProjection(spec: Spec, until: Stop, source: Awaited<ReturnType<typeof probeSource>>) {
  return {
    mode: 'Dry-run' as const, until, executed: false as const, target: spec.target.outputPath, database: database(spec),
    selectedFiles: source.files.length, assets: spec.source.assets.length, indexers: source.indexers,
    runtime: spec.agents.runtime, concurrency: spec.agents.concurrency, tokenBudget: spec.agents.tokenBudget,
  };
}

export type DryRunPreview = ReturnType<typeof previewProjection> & {
  generation?: number;
  revision?: number;
  head?: ReturnType<typeof tip>;
  pending?: ReturnType<typeof pendingInvalidation> | ReturnType<typeof pendingAdoption>;
  invalidation?: ReturnType<typeof previewInvalidation>;
};

export async function preview(spec: Spec, action: Action, until: Stop, options: PreviewOptions = {}): Promise<DryRunPreview> {
  options.signal?.throwIfAborted();
  const file = database(spec);
  if (action !== 'run' && !existsSync(file)) throw new Error('No run to resume');
  checkCapabilities(spec);
  await checkPaths(spec);
  options.signal?.throwIfAborted();
  const projection = previewProjection(spec, until, await probeSource(spec, true));
  options.signal?.throwIfAborted();
  if (!existsSync(file)) return projection;
  await bindVerificationEnvironment(spec, options.signal);
  let connection: ReturnType<typeof open>;
  try {
    connection = open(file, true);
  } catch (error) {
    if (runAvailability(file) !== 'uninitialized') throw error;
    if (action !== 'run') throw new Error('No run to resume');
    return projection;
  }
  using db = connection;
  return snapshot(db, () => {
    if (action === 'run') {
      const run = runIdentity(db);
      if (run && !options.explicit) throw new Error('Run exists; use resume');
      return run ? { ...projection, generation: run.generation, revision: run.revision, head: tip(db) } : projection;
    }
    const { generation, revision } = matchingRun(db, spec);
    const pending = pendingInvalidation(db) ?? pendingAdoption(db);
    if (pending && action !== 'resume') throw new Error('Pending transition; resume before requesting a new transition');
    const invalidation = typeof action !== 'object' || 'adopt' in action ? undefined : previewInvalidation(db, action);
    return { ...projection, generation, revision, head: tip(db), pending, invalidation };
  });
}

export async function migrate(input: Spec, action: Action, until: Stop, signal: AbortSignal,
  adapters: { index?: typeof indexSource; dispatch?: Dispatch; checkedDispatch?: CheckedDispatch;
    verify?: Verify; validatePlan?: typeof validatePlan; git?: Git;
    reconcile?: (cwd: string, changedPaths: readonly string[], signal: AbortSignal) => Promise<readonly string[]> } = {}) {
  signal.throwIfAborted();
  const retry = typeof action === 'object' && 'retry' in action ? action : undefined;
  const rewind = typeof action === 'object' && 'rewind' in action ? action : undefined;
  const adoption = typeof action === 'object' && 'adopt' in action ? action : undefined;
  const spec = retry ? retrySettings(input, retry) : input;
  await bindVerificationEnvironment(spec, signal);
  const file = database(spec);
  if (action !== 'run' && !existsSync(file)) throw new Error('No run to resume');
  const release = await lock(spec, { session: true });
  try {
    await cleanupOrphans(spec.pipeline.stateDir);
    signal.throwIfAborted();
    using db = open(file);
    const run = runIdentity(db);
    if (action === 'run' && run) throw new Error('Run exists; use resume');
    if (action !== 'run' && !run) throw new Error('No run to resume');
    const recovery = pendingInvalidation(db);
    const interruptedAdoption = pendingAdoption(db);
    if ((recovery || interruptedAdoption) && action !== 'resume') {
      throw new Error('Pending transition; resume before requesting a new transition');
    }
    const selection = retry ?? rewind;
    if (selection) previewInvalidation(db, selection);
    let writer = claim(db, spec, rewind?.rewind);
    const liveSession = openLiveSession(file, { runId: writer.runId, session: writer.session });
    try {
      liveSession.report({ phase: 'starting', stage: null });
      await using git = adapters.git ?? await openGit(spec, writer.runId);
      const pins = objects(db);
      await git.checkAll(pins);
      await git.sweep(pins.map(p => p.commit));
      signal.throwIfAborted();
      liveSession.report({ phase: 'indexing', stage: null });
      const existing = adapters.index ? undefined : boundSource(db);
      const reused = existing?.manifest
        ? await reuseSource(spec, { fingerprint: existing.fingerprint, manifest: existing.manifest }, signal)
        : null;
      const source = reused ?? await (adapters.index ?? indexSource)(spec, signal);
      try {
        const row = sourceBinding(db, source.fingerprint);
        if (row && row.manifest !== (sourceManifest(source) ?? null)) throw new Error('Invalid source manifest binding');
        let baseline = row?.baseline ?? undefined;
        if (spec.oracle && row) {
          if (!baseline) throw new Error('Missing oracle baseline');
          validateBaseline(baseline);
        } else if (spec.oracle) {
          liveSession.report({ phase: 'baseline', stage: null });
          baseline = await captureBaseline(spec, { cwd: source.root, sourceRoot: source.root, signal });
        }
        signal.throwIfAborted();
        if (retry) recordRetry(writer, retry.retry, retry.model, retry.guidance);
        if (selection) writer = prepareInvalidation(writer, selection);
        liveSession.report({ phase: 'recovery', stage: null });
        writer = await recover(writer, git, signal);
        const services = {
          spec, writer, git, source, baseline, verify: adapters.verify ?? createVerify(spec),
          format: adapters.verify ? undefined : createFormat(spec),
          reconcile: adapters.reconcile ?? (adapters.verify ? undefined : createReconcile(spec)),
          validatePlan: adapters.validatePlan,
          contextService: new AgentContextService({ source, git, role: agentContext }),
          dispatch: adapters.checkedDispatch ?? (adapters.dispatch ? checked(adapters.dispatch) : createDispatch(spec)),
          pool: new PriorityWorkerPool(spec.agents.concurrency),
          onStage: (stage: keyof typeof stageIndexByExecution) => {
            liveSession.report({ phase: 'executing', stage: stageIndexByExecution[stage] });
          },
        };
        const adopting = !!(adoption || interruptedAdoption);
        if (adopting) liveSession.report({ phase: 'adopting', stage: null });
        const head = adopting ? await adopt(services, adoption, signal) : await execute(services, until, signal);
        if (adopting) writer = { ...writer, generation: writer.generation + 1 };
        signal.throwIfAborted();
        liveSession.report({ phase: 'finishing', stage: null });
        finish(writer, head.name === 'final' ? 'completed' : 'paused');
        await writeSessionReport(spec, db, writer.session);
        return head;
      } finally {
        await releaseSource(source);
      }
    } catch (error) {
      const current = runIdentity(db);
      if (current?.owner === writer.session) {
        finish({ ...writer, generation: current.generation },
          signal.aborted ? 'cancelled' : reachedLimit(writer) ? 'blocked' : 'failed', String(error));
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

export async function deliver(spec: Spec, source: string, ref: string, expected?: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (!existsSync(database(spec))) throw new Error('No run to export');
  await bindVerificationEnvironment(spec, signal);
  const release = await lock(spec);
  try {
    using db = open(database(spec));
    const owner = matchingRun(db, spec);
    if (pendingInvalidation(db) || pendingAdoption(db)) throw new Error('Pending transition; resume before exporting');
    const target = exportSource(db, source);
    await using git = await openGit(spec, owner.id);
    await git.check(target);
    const observed = await git.observeRef(ref);
    const old = expected ?? observed;
    signal?.throwIfAborted();
    const request = requestExport(db, source, target, ref, old);
    try {
      await git.exportRef(target, ref, old);
    } catch (error) {
      settleExport(db, request, String(error));
      throw error;
    }
    // A lost acknowledgement must remain visibly unconfirmed, never automatically replayed.
    if (signal?.aborted || await git.observeRef(ref) !== target.commit) {
      throw new Error('Unconfirmed export; check the destination and retry export explicitly');
    }
    settleExport(db, request);
    return target;
  } finally {
    await release();
  }
}
