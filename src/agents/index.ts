import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { RateLimitGate, RetryExecutor, type PhysicalInvocationEvent } from '@cadre-dev/framework/runtime';
import { z } from 'zod';
import { issue, ResponseCorrection, SemanticCorrection, UnauthorizedEdit, type Accounting, type Assignment,
  type CheckedDispatch, type DispatchEnvironment, type DispatchMetadata, type InvocationDiagnostics } from '../contracts.ts';
import { immutable, type Spec } from '../spec.ts';
import { withInputs } from './inputs.ts';
import { PromptAssembler } from './prompt-assembler.ts';
import { reportsFailure } from './protocol.ts';
import { createEventLogger, provider, ProviderFailure, terminal, transportHash, TransportFailure } from './provider.ts';
import { applyReplay, loadReplay } from './replay.ts';
import { materialize, sha256, type Recovery, type Request } from './roles.ts';
import { capture, checkChanges } from './subject.ts';
import { measured, simulated, type Receipt } from './usage.ts';

function decode(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new ResponseCorrection('Invalid agent response JSON'); }
}

function correction(error: unknown) {
  if (error instanceof ResponseCorrection) return error;
  if (error instanceof z.ZodError) {
    const fields = error.issues.map(issue => `${issue.path.join('.') || 'response'}: ${issue.code}`);
    return new ResponseCorrection(`Invalid agent response schema: ${fields.join(', ')}`);
  }
  throw error;
}

const reported = z.object({ status: z.unknown().optional(), findings: z.unknown().optional() });
const severity = z.object({ severity: issue.shape.severity });
function preserveFailure(request: Request, value: unknown) {
  const prior = reported.safeParse(value).data;
  if (prior?.status === 'failed') return true;
  return Array.isArray(prior?.findings) && prior.findings.some((finding: unknown) => {
    const parsed = severity.safeParse(finding);
    return !parsed.success || reportsFailure(request.work, { status: 'pass', findings: [parsed.data] });
  });
}

async function replay(spec: Spec, env: DispatchEnvironment, request: Request, fixture: Awaited<ReturnType<typeof loadReplay>>) {
  const files = Object.keys(fixture.files);
  if (request.readOnly && files.length) throw new UnauthorizedEdit('Read-only role cannot write replay files');
  const response = request.parse(fixture.result);
  await env.validateResponse?.(response);
  await applyReplay(env, spec, request.work.scope, fixture.files);
  return response;
}

function receiptError(error: unknown, signal: AbortSignal) {
  if (signal.aborted) return 'Agent invocation cancelled';
  if (error instanceof UnauthorizedEdit || error instanceof ResponseCorrection || error instanceof ProviderFailure) return error.message;
  return 'Agent dispatch rejected';
}

function invocationReceipts({ agents, pipeline }: Spec, work: Assignment, accounting: Accounting) {
  const { runtime } = agents;
  const environmentHash = sha256(JSON.stringify({
    platform: process.platform, arch: process.arch, source: work.source, target: work.target,
    confined: pipeline.confinement.enabled, cli: agents.cliCommand, runtime, timeout: agents.timeoutMs,
    inactivity: agents.inactivityTimeoutMs, progress: agents.progressTimeoutMs,
  }));
  let parent: string | undefined;
  let active: string | undefined;
  return {
    start({ prefixHash, promptHash, route, grants, job, jobId, system, prompt, segments, selected, omitted, locators }: Request,
      retry: DispatchMetadata['retry'], invocationId?: string) {
      active = accounting.start(prefixHash, route.model ?? `${runtime}:default`, promptHash, {
        backend: runtime, job, jobId, effort: route.effort, context: route.context, toolsHash: sha256(JSON.stringify(grants)),
        environmentHash, retry, parent, sharedPrefix: sha256(system), transportHash: transportHash(runtime, system, prompt),
        segments, selected, omitted, locators,
      }, invocationId);
    },
    finish(usage: Receipt, error?: string, diagnostics?: InvocationDiagnostics) {
      if (!active) return;
      parent = active;
      active = undefined;
      if (diagnostics && Object.values(diagnostics).some(value => value !== undefined)) {
        accounting.finish(parent, usage, error, diagnostics);
      } else {
        accounting.finish(parent, usage, error);
      }
    },
  };
}

export interface DispatchOptions {
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createDispatch(configuration: Spec, options?: DispatchOptions): CheckedDispatch {
  const spec = immutable(structuredClone(configuration));
  const { agents } = spec;
  const { runtime, replayDir } = agents;
  if (runtime === 'replay' && !replayDir) throw new Error('agents.replayDir is required for replay');
  const gate = new RateLimitGate();
  const eventLogger = createEventLogger(join(spec.pipeline.stateDir, '.aamf-agent-logs'));
  const executor = new RetryExecutor(eventLogger);
  const assembler = new PromptAssembler();
  const launch = runtime === 'replay' ? undefined : provider(spec, gate, eventLogger);
  return async (work, environment, accounting) => {
    const env = Object.freeze({ ...environment });
    env.signal.throwIfAborted();
    const receipts = invocationReceipts(spec, work, accounting);
    let request = materialize(spec, work, undefined, assembler);
    let subject = launch && await capture(env);
    let recovery: Recovery | undefined;
    let failed = false;
    let retry: DispatchMetadata['retry'] = 'initial';
    let pendingLogId: string | undefined;

    async function onInvocation(event: PhysicalInvocationEvent) {
      if (event.phase === 'before') {
        if (retry !== 'initial' && subject && checkChanges(request, subject, await capture(env)).length) {
          throw new UnauthorizedEdit('Agent retry refused: subject changed');
        }
        env.signal.throwIfAborted();
        const invocationId = pendingLogId;
        pendingLogId = undefined;
        receipts.start(request, retry, invocationId);
      } else if (event.phase === 'after' && event.fallback) {
        receipts.finish({ coverage: 'unknown' }, event.fallback.message);
        retry = 'transport';
      }
    }

    async function interpret(text: string, digest: string, edits: string[]) {
      let value: unknown;
      try {
        value = decode(text);
        const parsed = request.parse(value);
        if (failed && parsed.status !== 'failed') throw new ResponseCorrection('A correction cannot reverse a reported failure');
        await env.validateResponse?.(parsed);
        return parsed;
      } catch (error) {
        const cause = correction(error);
        failed ||= preserveFailure(request, value);
        recovery = {
          digest, edits, error: failed ? `${cause.message}. Preserve status "failed".` : cause.message,
          ...(cause.response === undefined ? {} : { response: cause.response }),
        };
        throw cause;
      }
    }

    async function execute() {
      let usage: Receipt = { coverage: 'unknown' };
      let failure: string | undefined;
      let diagnostics: InvocationDiagnostics | undefined;
      try {
        if (!launch || !subject) {
          receipts.start(request, 'initial');
          const fixture = await loadReplay(replayDir!, request.promptHash);
          usage = simulated(fixture.usage);
          return await replay(spec, env, request, fixture);
        }
        const response = await withInputs(spec, env, request.files, async root => {
          pendingLogId = randomUUID();
          const result = await launch(request, env, onInvocation, root, pendingLogId);
          usage = measured(result, agents.costOverrides);
          const reasoningTokens = result.tokenUsage && typeof result.tokenUsage === 'object'
            ? result.tokenUsage.reasoning : undefined;
          diagnostics = {
            ...(result.exitCode !== null && result.exitCode !== 0 && !result.cancelled ? { exitCode: result.exitCode } : {}),
            ...(result.failureKind !== undefined ? { failureKind: result.failureKind } : {}),
            ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(result.premiumRequests !== undefined ? { premiumRequests: result.premiumRequests } : {}),
          };
          return result;
        });
        env.signal.throwIfAborted();
        const after = await capture(env);
        const changed = checkChanges(request, subject, after);
        subject = after;
        const content = terminal(response, changed.length > 0);
        try {
          return await interpret(content, after.digest, recovery?.edits ?? changed);
        } catch (error) {
          if (error instanceof ResponseCorrection) {
            diagnostics = { ...diagnostics, rawResponseBytes: Buffer.byteLength(content, 'utf8') };
          }
          throw error;
        }
      } catch (error) {
        failure = receiptError(error, env.signal);
        throw error;
      } finally {
        receipts.finish(usage, failure, diagnostics);
      }
    }

    const outcome = await executor.execute({
      signal: env.signal, rateLimitGate: gate, maxAttempts: 1 + agents.schemaRetries, maxInfraRetries: agents.transportRetries,
      sleep: options?.sleep,
      fn: execute,
      isInfraFailure: cause => !!launch && cause instanceof TransportFailure,
      onInfraRetry() { retry = 'transport'; },
      shouldRetry: cause => !!recovery && cause instanceof ResponseCorrection && !(cause instanceof SemanticCorrection),
      onRetry() {
        request = materialize(spec, request.work, recovery, assembler);
        retry = 'schema';
      },
    });
    env.signal.throwIfAborted();
    if (!outcome.result) throw outcome.cause;
    return outcome.result;
  };
}
