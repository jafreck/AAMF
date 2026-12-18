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
import { FlowRunner } from '@cadre-dev/framework/flow';
import type { Logger } from '../../logging/logger.js';
import type { MigrationSpec } from '../../spec/index.js';
import {
  formatErrorMessage,
} from '../../util/error-policy.js';
import type { EndSessionInput } from '../../workspace/index.js';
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
  drainRuntimeResources,
  openRuntimeResources,
  type OpenResourcesInput,
  type OpenedRuntimeResources,
  type RuntimeResourceOptions,
} from './resources.js';

export type { OpenedRuntimeResources, RuntimeResourceOptions };
export { computeSpecPlanHash } from './resources.js';

export interface ActiveSessionHandle {
  readonly sessionId: string;
  end(status: EndSessionInput['status'], reason?: string, runStatus?: EndSessionInput['runStatus']): void;
}

export interface RuntimeSessionContext {
  readonly resources: OpenedRuntimeResources;
  readonly session: ActiveSessionHandle;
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
  readonly prepare: (sessionCtx: RuntimeSessionContext) => Promise<void>;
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
    lockHost: input.runtimeOptions.lockHost,
    logger: input.logger,
  });
  const sessionId = randomUUID();
  const resources = await openRuntimeResources({
    ...input,
    sessionId,
  }).catch(async (error: unknown) => {
    await locks.release();
    throw error;
  });

  let outcome: EndSessionInput | undefined;
  const session: ActiveSessionHandle = {
    sessionId,
    end: (status, reason, runStatus) => {
      if (outcome) throw new Error('Runtime already supplied a session outcome');
      outcome = { status, reason, runStatus };
    },
  };
  const persist = (input: EndSessionInput) => resources.ledger.endSession(sessionId, {
    ...input, mergeMetrics: resources.ctx.mergeQueue.getMetrics(),
  });
  try {
    let result: T;
    try {
      result = await fn({ resources, session });
      if (!outcome) throw new Error('Runtime returned without a session outcome');
    } catch (error) {
      await drainRuntimeResources(resources, input.logger);
      const cancelled = Boolean(input.signal?.aborted);
      const runStatus = input.command === 'run' || input.command === 'resume'
        ? cancelled ? 'cancelled' : 'failed' : undefined;
      persist(outcome?.status === 'failed' || outcome?.runStatus === 'cancelled' ? outcome : {
        status: cancelled ? 'stopped' : 'failed', reason: formatErrorMessage(error), runStatus,
      });
      throw error;
    }
    await drainRuntimeResources(resources, input.logger);
    persist(outcome);
    return result;
  } finally {
    try {
      await resources.closeDiagnostics();
    } finally {
      try {
        resources.ledger.close();
      } finally {
        await locks.release();
      }
    }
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
      command,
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
      const { resources, session } = sessionCtx;
      await input.prepare(sessionCtx);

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
        session.end(isCancelled ? 'stopped' : 'failed', message, isCancelled ? 'cancelled' : 'failed');
        throw new Error(
          `${flowLabel} "${flow.id}" ended with status "${result.status}": ${result.error?.message ?? 'unknown error'}`,
        );
      }

      const generation = resources.ctx.getGeneration();
      const finalSp = resources.ledger.getSafePoint('final');
      const hasActiveFinal = finalSp !== undefined && finalSp.generation === generation;
      const isFullyCompleted =
        targetBoundary.kind === 'final'
        || hasActiveFinal;

      if (isFullyCompleted) {
        session.end('completed', undefined, 'completed');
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
      session.end('stopped', stopReason, 'stopped');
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
    },
  );
}
