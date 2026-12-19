import { RateLimitGate, RetryExecutor } from '@cadre-dev/framework/runtime';
import { z } from 'zod';
import { exactMembers, issue, ResponseCorrection, UnauthorizedEdit, type Accounting, type CheckedDispatch,
  type CheckedResult, type DispatchEnvironment, type DispatchMetadata } from '../contracts.ts';
import { immutable, type Spec } from '../spec.ts';
import { withInputs } from './inputs.ts';
import { reportsFailure } from './protocol.ts';
import { logger, provider, ProviderFailure, terminal, TransportFailure } from './provider.ts';
import { applyReplay, loadReplay } from './replay.ts';
import { materialize, sha256, type Request } from './roles.ts';
import { capture, checkChanges, type Subject } from './subject.ts';
import { measured, simulated, type Receipt } from './usage.ts';

interface Attempt {
  retry: DispatchMetadata['retry'];
  request: Request;
  subject?: Subject;
  parent?: string;
  recovery?: { edits: string[]; failed: boolean };
}
interface Invocation {
  env: DispatchEnvironment;
  accounting: Accounting;
  spec: Spec;
  environmentHash: string;
  launch?: ReturnType<typeof provider>;
}
type ResponseOutcome =
  | { kind: 'pass' | 'implementation-failure'; response: CheckedResult }
  | { kind: 'correction'; error: ResponseCorrection; subject: Subject; edits: string[]; failed: boolean }
  | { kind: 'unauthorized'; error: UnauthorizedEdit }
  | { kind: 'infrastructure'; error: unknown };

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

// A malformed coverage or citation field must not erase an otherwise parseable negative verdict.
const reported = z.object({ status: z.unknown().optional(), findings: z.unknown().optional() });
const severity = z.object({ severity: issue.shape.severity });
function rejected(attempt: Attempt, value: unknown) {
  const prior = reported.safeParse(value).data;
  if (attempt.recovery?.failed || prior?.status === 'failed') return true;
  return Array.isArray(prior?.findings) && prior.findings.some((finding: unknown) => {
    const parsed = severity.safeParse(finding);
    return !parsed.success || reportsFailure(attempt.request.work, { status: 'pass', findings: [parsed.data] });
  });
}

async function interpret(attempt: Attempt, env: DispatchEnvironment, subject: Subject,
  response: { text: string; edits: string[] }): Promise<ResponseOutcome> {
  const { request, recovery } = attempt;
  const { edits, text } = response;
  let value: unknown;
  try {
    value = decode(text);
    const parsed = request.parse(value);
    if (recovery?.failed && parsed.status !== 'failed') throw new ResponseCorrection('A correction cannot reverse a reported failure');
    if (!exactMembers(edits, parsed.outputFiles ?? [])) {
      throw new ResponseCorrection('Declared outputFiles differ from the actual edit; report exactly recoverySubject.edits');
    }
    await env.validateResponse?.(parsed);
    return { kind: reportsFailure(request.work, parsed) ? 'implementation-failure' : 'pass', response: parsed };
  } catch (error) {
    return { kind: 'correction', error: correction(error), subject, edits, failed: rejected(attempt, value) };
  }
}

function start(call: Invocation, attempt: Attempt, retry: DispatchMetadata['retry']) {
  const { prefixHash, promptHash, route, grants, job, system } = attempt.request;
  const backend = call.spec.agents.runtime;
  return call.accounting.start(prefixHash, route.model ?? `${backend}:default`, promptHash, {
    backend, job, effort: route.effort, context: route.context, toolsHash: sha256(JSON.stringify(grants)),
    environmentHash: call.environmentHash, retry, parent: attempt.parent, sharedPrefix: sha256(system),
  });
}

async function replay({ spec, env }: Invocation, request: Request, fixture: Awaited<ReturnType<typeof loadReplay>>): Promise<ResponseOutcome> {
  const files = Object.keys(fixture.files);
  if (request.readOnly && files.length) throw new UnauthorizedEdit('Read-only role cannot write replay files');
  const response = request.parse(fixture.result);
  if (!exactMembers(files, response.outputFiles ?? [])) throw new Error('Replay files differ from outputFiles');
  await env.validateResponse?.(response);
  await applyReplay(env, spec, request.work.scope, fixture.files);
  return { kind: reportsFailure(request.work, response) ? 'implementation-failure' : 'pass', response };
}

async function execute(call: Invocation, attempt: Attempt) {
  const { spec, env, accounting, launch } = call;
  const { request, subject } = attempt;
  let id: string | undefined;
  let usage: Receipt = { coverage: 'unknown' };
  async function reserve() {
    // Cadre can retry internally when an older CLI rejects --usage-output-file.
    const previous = id;
    if (previous) accounting.finish(previous, usage, 'Copilot CLI rejected --usage-output-file');
    id = undefined;
    const parent = previous ?? attempt.parent;
    if (parent && subject && checkChanges(request, subject, await capture(env)).length) {
      throw new UnauthorizedEdit('Agent retry refused: subject changed');
    }
    env.signal.throwIfAborted();
    id = start(call, { ...attempt, parent }, previous ? 'transport' : attempt.retry);
  }

  async function run(): Promise<ResponseOutcome> {
    if (!launch || !subject) {
      await reserve();
      const fixture = await loadReplay(spec.agents.replayDir!, request.promptHash);
      usage = simulated(fixture.usage);
      return replay(call, request, fixture);
    }
    const response = await withInputs(spec, env, request.files, async root => {
      const result = await launch(request, env, reserve, root);
      usage = measured(result, spec.agents.costOverrides);
      return result;
    });
    env.signal.throwIfAborted();
    const after = await capture(env);
    const changed = checkChanges(request, subject, after);
    if (changed.length && response.failureKind) throw new ProviderFailure('Agent transport failed after edits');
    return interpret(attempt, env, after, { text: terminal(response, spec.agents.runtime), edits: attempt.recovery?.edits ?? changed });
  }

  const outcome = await run().catch((error: unknown): ResponseOutcome =>
    error instanceof UnauthorizedEdit ? { kind: 'unauthorized', error } : { kind: 'infrastructure', error });
  if (id) accounting.finish(id, usage, receiptError(outcome, env.signal));
  return { outcome, id };
}

function receiptError(outcome: ResponseOutcome, signal: AbortSignal) {
  switch (outcome.kind) {
    case 'pass':
    case 'implementation-failure': return;
    case 'unauthorized':
    case 'correction': return outcome.error.message;
    case 'infrastructure':
      if (signal.aborted) return 'Agent invocation cancelled';
      return outcome.error instanceof ProviderFailure ? outcome.error.message : 'Agent dispatch rejected';
  }
}

export function createDispatch(configuration: Spec, guidance: readonly string[]): CheckedDispatch {
  const spec = immutable(structuredClone(configuration));
  const hints = [...guidance];
  const { agents, pipeline } = spec;
  const { runtime, replayDir } = agents;
  if (runtime === 'replay' && !replayDir) throw new Error('agents.replayDir is required for replay');
  const gate = new RateLimitGate();
  const retry = new RetryExecutor(logger);
  const launch = runtime === 'replay' ? undefined : provider(spec, gate);
  return async (work, environment, accounting) => {
    const env = Object.freeze({ ...environment });
    env.signal.throwIfAborted();
    const environmentHash = sha256(JSON.stringify({
      platform: process.platform, arch: process.arch, source: work.source, target: work.target,
      confined: pipeline.confinement.enabled, cli: agents.cliCommand, runtime, timeout: agents.timeoutMs,
      inactivity: agents.inactivityTimeoutMs, progress: agents.progressTimeoutMs,
    }));
    const call = { spec, env, accounting, environmentHash, launch };
    const request = materialize(spec, hints, work);
    const attempts: Attempt[] = [{ request, subject: launch && await capture(env), retry: 'initial' }];
    const outcome = await retry.execute<ResponseOutcome>({
      signal: env.signal, rateLimitGate: gate, maxAttempts: 1 + agents.schemaRetries, maxInfraRetries: agents.transportRetries,
      isInfraFailure: cause => cause instanceof TransportFailure,
      shouldRetry: cause => cause instanceof ResponseCorrection, computeDelay: () => 0,
      async fn(number) {
        const attempt = attempts[attempts.length - 1];
        const { outcome, id } = await execute(call, attempt);
        if (outcome.kind === 'infrastructure' && outcome.error instanceof TransportFailure) {
          attempts.push({ ...attempt, parent: id, retry: 'transport' });
          throw outcome.error;
        }
        if (outcome.kind !== 'correction' || number > agents.schemaRetries) return outcome;
        const { edits, subject, failed, error } = outcome;
        const reason = failed ? `${error.message}. Preserve status "failed".` : error.message;
        const correction = materialize(spec, hints, request.work, { digest: subject.digest, edits, error: reason });
        attempts.push({ request: correction, subject, parent: id, retry: 'schema', recovery: { edits, failed } });
        throw error;
      },
    });
    env.signal.throwIfAborted();
    if (!outcome.result) throw new Error(outcome.error ?? 'Agent dispatch failed');
    if ('error' in outcome.result) throw outcome.result.error;
    return outcome.result.response;
  };
}
