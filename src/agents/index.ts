import { RateLimitGate, RetryExecutor } from '@cadre-dev/framework/runtime';
import { z } from 'zod';
import type { Dispatch, DispatchMetadata, Result } from '../contracts.ts';
import { immutable, type Spec } from '../spec.ts';
import { withInputs } from './inputs.ts';
import { logger, provider, terminal, TransportFailure } from './provider.ts';
import { applyReplay, loadReplay } from './replay.ts';
import { materialize, sha256, type Request } from './roles.ts';
import { capture, checkChanges } from './subject.ts';
import { measured, simulated, type Receipt } from './usage.ts';

class InvalidResponse extends Error {}

function answer(request: Request, text: string) {
  try {
    return request.parse(JSON.parse(text));
  } catch (error) {
    // Never include model output, raw provider diagnostics or JSON.parse excerpts in receipts.
    if (error instanceof SyntaxError) throw new InvalidResponse('Invalid agent response JSON');
    if (error instanceof z.ZodError) {
      const fields = error.issues.map(issue => issue.path[0]).filter(Boolean);
      throw new InvalidResponse(`Invalid agent response schema: ${fields.join(', ') || 'unknown fields'}`);
    }
    throw error;
  }
}

export function createDispatch(configuration: Spec, guidance: readonly string[]): Dispatch {
  const spec = immutable(structuredClone(configuration));
  const hints = [...guidance];
  const { agents, pipeline } = spec;
  const { runtime, replayDir } = agents;
  if (runtime === 'replay' && !replayDir) throw new Error('agents.replayDir is required for replay');
  const gate = new RateLimitGate();
  const retry = new RetryExecutor(logger);
  const launch = runtime === 'replay' ? undefined : provider(spec, gate);

  return async (assignment, environment, accounting) => {
    const env = Object.freeze({ ...environment });
    env.signal.throwIfAborted();
    let request = materialize(spec, hints, assignment);
    const { work } = request;
    const environmentHash = sha256(JSON.stringify({
      platform: process.platform, arch: process.arch, source: work.source, target: work.target,
      confined: pipeline.confinement.enabled, cli: agents.cliCommand, runtime, timeout: agents.timeoutMs,
      inactivity: agents.inactivityTimeoutMs, progress: agents.progressTimeoutMs,
    }));
    let subject = launch ? await capture(env) : undefined;
    let parent: string | undefined;
    let kind: DispatchMetadata['retry'] = 'initial';
    let edits: string[] = [];

    async function physical(): Promise<Result> {
      const { prefixHash, promptHash, route, grants, job } = request;
      let id: string | undefined;
      let usage: Receipt = runtime === 'replay' ? simulated({}) : { coverage: 'unknown' };
      let error: string | undefined;

      function settle(reason?: string) {
        if (id === undefined) return;
        parent = id;
        id = undefined;
        accounting.finish(parent, usage, reason);
      }

      async function reserve() {
        // Cadre can re-launch internally if the Copilot CLI rejects --usage-output-file.
        if (id !== undefined) {
          settle('Copilot CLI rejected --usage-output-file');
          kind = 'transport';
        }
        if (parent && subject && checkChanges(request, subject, await capture(env)).length) {
          throw new Error('Agent retry refused: subject changed');
        }
        env.signal.throwIfAborted();
        id = accounting.start(prefixHash, route.model ?? `${runtime}:default`, promptHash, {
          backend: runtime, job, effort: route.effort, context: route.context, toolsHash: sha256(JSON.stringify(grants)),
          environmentHash, retry: kind, parent,
        });
      }

      try {
        if (!launch || !subject) {
          await reserve();
          const fixture = await loadReplay(replayDir!, promptHash);
          usage = simulated(fixture.usage);
          if (request.readOnly && Object.keys(fixture.files).length) throw new Error('Read-only role cannot write replay files');
          const parsed = request.parse(fixture.result);
          if (Object.keys(fixture.files).some(file => !parsed.outputFiles?.includes(file))) {
            throw new Error('Replay edit missing from outputFiles');
          }
          await applyReplay(env, spec, work.scope, fixture.files);
          env.signal.throwIfAborted();
          return parsed;
        }
        const response = await withInputs(spec, env, request.files, async root => {
          const result = await launch(request, env, reserve, root);
          usage = measured(result, agents.costOverrides);
          return result;
        });
        env.signal.throwIfAborted();
        const after = await capture(env);
        const changed = checkChanges(request, subject, after);
        if (!request.readOnly) edits = changed;
        // A transport retry may only repeat an unchanged call; schema recovery
        // instead freezes the edited subject and permanently removes write grants.
        if (changed.length && response.failureKind) throw new Error('Agent transport failed after edits');
        subject = after;
        const parsed = answer(request, terminal(response, runtime));
        if (edits.some(file => !parsed.outputFiles?.includes(file))) throw new Error('Agent edit missing from outputFiles');
        env.signal.throwIfAborted();
        return parsed;
      } catch (cause) {
        error = env.signal.aborted ? 'Agent invocation cancelled'
          : cause instanceof Error && /^(Invalid agent|Agent |Invalid Claude|Invalid or incomplete Copilot|Missing provider)/.test(cause.message)
            ? cause.message : 'Agent dispatch rejected';
        throw cause;
      } finally {
        settle(error);
      }
    }

    const outcome = await retry.execute({
      fn: physical, signal: env.signal, rateLimitGate: gate,
      maxAttempts: 1 + agents.schemaRetries, maxInfraRetries: agents.transportRetries,
      isInfraFailure: cause => cause instanceof TransportFailure,
      onInfraRetry() { kind = 'transport'; },
      shouldRetry: cause => cause instanceof InvalidResponse,
      computeDelay: () => 0,
      onRetry() {
        kind = 'schema';
        request = materialize(spec, hints, work, { digest: subject!.digest, edits });
      },
    });
    env.signal.throwIfAborted();
    if (!outcome.success || !outcome.result) throw new Error(outcome.error ?? 'Agent dispatch failed');
    return outcome.result;
  };
}
