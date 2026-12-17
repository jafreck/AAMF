/**
 * Shared runtime session and Cadre flow lifecycle executor.
 *
 * Unifies `run()` and `resume()` flow execution, cancellation/error handling,
 * ledger status finalization, progress snapshots, resource teardown, and lock
 * release so both entry points enforce identical lifecycle guarantees.
 *
 * @module pipeline/runtime/session
 */

import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { FlowRunner } from '@cadre-dev/framework/flow';
import { reconcileOrphanedAgentMetaFiles } from '../../agents/index.js';
import type { Logger } from '../../logging/logger.js';
import type { MigrationSpec } from '../../spec/index.js';
import {
  bestEffortCleanup,
  bestEffortObservability,
  formatErrorMessage,
} from '../../util/error-policy.js';
import type { RunLedger, SessionCommand, SessionExitStatus } from '../../workspace/index.js';
import type { PipelineRecipe } from '../flow.js';
import { LedgerCheckpointAdapter } from './checkpoint-adapter.js';
import type { PipelineContext } from './context.js';
import {
  parseStopBoundary,
  type RuntimeRunResult,
  type StopBoundary,
} from './contracts.js';
import {
  acquireRunLocks,
  closeRuntimeResources,
  openRuntimeResources,
  type OpenResourcesInput,
  type OpenedRuntimeResources,
  type RuntimeResourceOptions,
} from './resources.js';

export type { OpenedRuntimeResources, RuntimeResourceOptions };
export { computeSpecPlanHash } from './resources.js';

const SESSION_HEARTBEAT_INTERVAL_MS = 10_000;

export interface ActiveSessionHandle {
  readonly sessionId: string;
  end(status: Exclude<SessionExitStatus, 'running'>, reason?: string): void;
}

export interface RuntimeSessionContext {
  readonly sessionId: string;
  readonly lockAcquiredAt: string;
  readonly resources: OpenedRuntimeResources;
  readonly beginSession: (input: {
    readonly command: SessionCommand;
    readonly fromSafePoint?: string;
  }) => ActiveSessionHandle;
}

export interface ExecuteFlowSessionInput {
  readonly command: 'run' | 'resume';
  readonly runId: string;
  readonly spec: MigrationSpec;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly logger: Logger;
  readonly recipe: PipelineRecipe;
  readonly runtimeOptions: RuntimeResourceOptions;
  readonly until?: StopBoundary;
  readonly signal?: AbortSignal;
  readonly fromSafePoint?: string;
  readonly freezeExistingBaseline?: boolean;
  readonly prepare: (sessionCtx: RuntimeSessionContext) => Promise<ActiveSessionHandle>;
}

export async function reconcilePriorTelemetry(
  stateDir: string,
  ledger: RunLedger,
  sessionId: string,
  lockAcquiredAt: string,
  logger: Logger,
): Promise<void> {
  await bestEffortObservability(
    'reconcile dead sessions',
    () => {
      ledger.reconcileDeadSessions({ excludeSessionId: sessionId });
    },
    logger,
  );
  await bestEffortCleanup(
    'reconcile orphaned agent metadata files',
    () =>
      reconcileOrphanedAgentMetaFiles(join(stateDir, 'logs', 'agents'), {
        currentSessionId: sessionId,
        lockAcquiredAt,
      }),
    logger,
  );
}

export function beginRuntimeSession(
  resources: Pick<OpenedRuntimeResources, 'ledger' | 'ctx'>,
  input: {
    readonly sessionId: string;
    readonly command: SessionCommand;
    readonly fromSafePoint?: string;
    readonly logger: Logger;
  },
): ActiveSessionHandle {
  resources.ledger.startSession({
    sessionId: input.sessionId,
    generation: resources.ctx.getGeneration(),
    pid: process.pid,
    hostname: hostname(),
    command: input.command,
    ...(input.fromSafePoint !== undefined ? { fromSafePoint: input.fromSafePoint } : {}),
  });

  const timer = setInterval(() => {
    try {
      resources.ledger.heartbeatSession(input.sessionId, {
        mergeMetrics: resources.ctx.mergeQueue.getMetrics(),
      });
    } catch (error) {
      input.logger.debug(`Session heartbeat failed (${input.sessionId}): ${formatErrorMessage(error)}`);
    }
  }, SESSION_HEARTBEAT_INTERVAL_MS);
  timer.unref();

  let ended = false;
  return {
    sessionId: input.sessionId,
    end: (status, reason) => {
      clearInterval(timer);
      if (ended) return;
      ended = true;
      try {
        resources.ledger.endSession(input.sessionId, {
          status,
          ...(reason !== undefined ? { reason } : {}),
          mergeMetrics: resources.ctx.mergeQueue.getMetrics(),
        });
      } catch (error) {
        input.logger.debug(`Session finalization failed (${input.sessionId}): ${formatErrorMessage(error)}`);
      }
    },
  };
}

export async function withRuntimeSession<T>(
  input: Omit<OpenResourcesInput, 'sessionId'>,
  fn: (sessionCtx: RuntimeSessionContext) => Promise<T>,
): Promise<T> {
  const locks = await acquireRunLocks({
    stateDir: input.stateDir,
    spec: input.spec,
    runId: input.runId,
    targetLockDir: input.runtimeOptions.targetLockDir,
    logger: input.logger,
  });
  const sessionId = randomUUID();
  const lockAcquiredAt = new Date().toISOString();
  const resources = await openRuntimeResources({
    ...input,
    sessionId,
  }).catch(async (error: unknown) => {
    await locks.release();
    throw error;
  });

  let activeSession: ActiveSessionHandle | undefined;
  try {
    await reconcilePriorTelemetry(
      input.stateDir,
      resources.ledger,
      sessionId,
      lockAcquiredAt,
      input.logger,
    );
    return await fn({
      sessionId,
      lockAcquiredAt,
      resources,
      beginSession: (sessionInput) => {
        activeSession = beginRuntimeSession(resources, {
          sessionId,
          command: sessionInput.command,
          ...(sessionInput.fromSafePoint !== undefined
            ? { fromSafePoint: sessionInput.fromSafePoint }
            : {}),
          logger: input.logger,
        });
        return activeSession;
      },
    });
  } catch (err) {
    activeSession?.end(
      input.signal?.aborted ? 'stopped' : 'failed',
      formatErrorMessage(err),
    );
    throw err;
  } finally {
    activeSession?.end(input.signal?.aborted ? 'stopped' : 'failed', 'Session terminated');
    await closeRuntimeResources(resources, input.logger);
    await locks.release();
  }
}

function updateRunStatusBestEffort(
  resources: OpenedRuntimeResources,
  status: 'cancelled' | 'failed',
  logger: Logger,
): void {
  try {
    resources.ledger.updateRunStatus(resources.ctx.getGeneration(), status);
  } catch (error) {
    logger.warn(
      `Failed to update ledger run status to "${status}": ${formatErrorMessage(error)}`,
    );
  }
}

/**
 * Unified Cadre flow execution lifecycle shared by `AamfRuntime.run()` and
 * `AamfRuntime.resume()`.
 */
export async function executeFlowSession(
  input: ExecuteFlowSessionInput,
): Promise<RuntimeRunResult> {
  const { command, runId, stateDir, logger, recipe, until, signal } = input;
  const targetBoundary = parseStopBoundary(until);

  return withRuntimeSession(
    {
      runId,
      spec: input.spec,
      stateDir,
      dbPath: input.dbPath,
      logger,
      runtimeOptions: input.runtimeOptions,
      until,
      signal,
      freezeExistingBaseline: input.freezeExistingBaseline,
      fromSafePoint: input.fromSafePoint,
    },
    async (sessionCtx) => {
      const { resources } = sessionCtx;
      let session: ActiveSessionHandle | undefined;
      try {
        session = await input.prepare(sessionCtx);

        const flow = recipe.buildFlow(resources.ctx);
        const checkpoint = new LedgerCheckpointAdapter<PipelineContext>({
          ledger: resources.ledger,
          gitRepo: resources.gitRepo,
          getExpectedGeneration: () => resources.ctx.getGeneration(),
        });

        const result = await new FlowRunner<PipelineContext>().run(flow, resources.ctx, {
          checkpoint,
          signal,
        });
        if (result.status !== 'completed') {
          const flowLabel = command === 'resume' ? 'Resumed migration flow' : 'Migration flow';
          const message =
            result.error?.message
            ?? `${flowLabel} "${flow.id}" ended with status "${result.status}"`;
          const isCancelled = Boolean(signal?.aborted) || result.status === 'cancelled';
          updateRunStatusBestEffort(resources, isCancelled ? 'cancelled' : 'failed', logger);
          session.end(isCancelled ? 'stopped' : 'failed', message);
          resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
          await bestEffortObservability(
            'write flow failure progress snapshot',
            () => resources.ctx.progress.writeSnapshot(stateDir),
            logger,
          );
          throw new Error(
            `${flowLabel} "${flow.id}" ended with status "${result.status}": ${result.error?.message ?? 'unknown error'}`,
          );
        }

        const generation = resources.ctx.getGeneration();
        const finalSp = resources.ledger.getSafePoint('final');
        const hasActiveFinal = finalSp !== undefined && finalSp.generation === generation;
        const ledgerStatus = resources.ledger.getRunMeta()?.status;
        const isFullyCompleted =
          targetBoundary.kind === 'final'
          || hasActiveFinal
          || ledgerStatus === 'completed';

        if (isFullyCompleted) {
          if (ledgerStatus !== 'completed') {
            resources.ledger.updateRunStatus(generation, 'completed');
          }
          session.end('completed');
          resources.ctx.progress.setRunStatus('completed');
          await bestEffortObservability(
            'write completed progress snapshot',
            () => resources.ctx.progress.writeSnapshot(stateDir),
            logger,
          );
          return {
            runId,
            generation,
            status: 'completed',
            stage0: resources.ctx.stage0,
            stage1: resources.ctx.stage1,
            stage2: resources.ctx.stage2,
            stage3: resources.ctx.stage3,
            stage4: resources.ctx.stage4,
            stage5: resources.ctx.stage5,
          };
        }

        const stopReason = `Stopped cleanly at --until ${until}`;
        if (ledgerStatus !== 'stopped') {
          resources.ledger.updateRunStatus(generation, 'stopped');
        }
        session.end('stopped', stopReason);
        resources.ctx.progress.setRunStatus('stopped', stopReason);
        await bestEffortObservability(
          'write stopped progress snapshot',
          () => resources.ctx.progress.writeSnapshot(stateDir),
          logger,
        );
        return {
          runId,
          generation,
          status: 'stopped',
          ...(until !== undefined ? { stoppedAt: until } : {}),
          stopReason,
          stage0: resources.ctx.stage0,
          stage1: resources.ctx.stage1,
          stage2: resources.ctx.stage2,
          stage3: resources.ctx.stage3,
          stage4: resources.ctx.stage4,
          stage5: resources.ctx.stage5,
        };
      } catch (err) {
        const message = formatErrorMessage(err);
        const isCancelled = Boolean(signal?.aborted);
        session?.end(isCancelled ? 'stopped' : 'failed', message);
        const currentStatus = resources.ctx.progress.getSnapshot().runStatus;
        if (currentStatus !== 'failed' && currentStatus !== 'stopped') {
          updateRunStatusBestEffort(resources, isCancelled ? 'cancelled' : 'failed', logger);
          resources.ctx.progress.setRunStatus(isCancelled ? 'stopped' : 'failed', message);
          await bestEffortObservability(
            'write error progress snapshot',
            () => resources.ctx.progress.writeSnapshot(stateDir),
            logger,
          );
        }
        throw err;
      }
    },
  );
}
