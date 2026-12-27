import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RateLimitGate } from '@cadre-dev/framework/agent';
import { executeWithRetry } from '@cadre-dev/framework/graph';
import { z } from 'zod';
import type { Spec } from '../config.ts';
import {
  immutable,
  ResponseCorrection,
  SemanticCorrection,
  type Accounting,
  type AgentAssignment,
  type AgentResult,
  type Dispatch,
  type DispatchEnvironment,
  type InvocationDiagnostics,
} from '../contracts.ts';
import { buildPrompt, type PromptAttachment } from './prompt.ts';
import {
  createEventLogger,
  createRuntimeLauncher,
  extractTerminalContent,
  TransportFailure,
  type PhysicalInvocationEvent,
} from './provider.ts';
import { applyReplay, loadReplay } from './replay.ts';
import { resolveModelRoute, ROLES } from './roles.ts';
import { measured, simulated, type Receipt } from './usage.ts';

export interface DispatchOptions {
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function withAttachments<T>(
  stateDir: string,
  attachments: readonly PromptAttachment[],
  fn: (dir?: string) => Promise<T>,
): Promise<T> {
  if (!attachments.length) return fn(undefined);
  const dir = join(stateDir, `aamf-input-${randomUUID()}`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    for (const file of attachments) {
      await writeFile(join(dir, file.name), file.content, { mode: 0o400 });
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function balancedJsonObjects(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return candidates;
}

export function parseJsonResponse(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new ResponseCorrection('Invalid agent response JSON');
  try {
    return JSON.parse(trimmed);
  } catch {
    const blocks = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)].map(match => match[1].trim());
    for (let i = blocks.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(blocks[i]);
      } catch {
        continue;
      }
    }
    const objects = balancedJsonObjects(trimmed);
    for (let i = objects.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(objects[i]);
      } catch {
        continue;
      }
    }
    throw new ResponseCorrection('Invalid agent response JSON');
  }
}

function asCorrection(error: unknown): ResponseCorrection {
  if (error instanceof ResponseCorrection) return error;
  if (error instanceof z.ZodError) {
    const fields = error.issues.map(item => `${item.path.join('.') || 'response'}: ${item.message}`);
    return new ResponseCorrection(`Invalid agent response schema: ${fields.join('; ')}`);
  }
  throw error;
}

export function createDispatch(configuration: Spec, options?: DispatchOptions): Dispatch {
  const spec = immutable(structuredClone(configuration));
  const { agents } = spec;
  const eventLogger = createEventLogger(join(spec.stateDir, '.aamf-agent-logs'));
  const gate = new RateLimitGate({ logger: eventLogger, sleep: options?.sleep });
  const launch = agents.runtime === 'replay' ? undefined : createRuntimeLauncher(spec, gate, eventLogger);

  return async (
    assignment: AgentAssignment,
    env: DispatchEnvironment,
    accounting: Accounting,
  ): Promise<AgentResult> => {
    env.signal.throwIfAborted();
    const route = resolveModelRoute(agents, assignment);
    let schemaError: string | undefined;
    let built = buildPrompt(spec, assignment);

    const runAttempt = async (): Promise<AgentResult> => {
      let activeId: string | undefined;
      let usage: Receipt = { coverage: 'unknown' };
      let failure: string | undefined;
      let diagnostics: InvocationDiagnostics | undefined;
      const modelLabel = route.model ?? `${agents.runtime}:default`;

      const onInvocation = (event: PhysicalInvocationEvent) => {
        if (event.phase === 'before') {
          env.signal.throwIfAborted();
          activeId = accounting.start(modelLabel, built.promptHash);
        } else if (event.phase === 'after' && event.fallback && activeId) {
          accounting.finish(activeId, { coverage: 'unknown' }, event.fallback.message);
          activeId = undefined;
        }
      };

      try {
        if (!launch) {
          activeId = accounting.start(modelLabel, built.promptHash);
          const fixture = await loadReplay(agents.replayDir!, built.promptHash);
          usage = simulated(fixture.usage);
          if (!ROLES[assignment.role].grants.write && Object.keys(fixture.files).length > 0) {
            throw new Error(`Read-only role ${assignment.role} cannot write replay files`);
          }
          const parsed = built.schema.parse(fixture.result);
          await env.validateResponse?.(parsed);
          await applyReplay(env, spec, fixture.files);
          return parsed;
        }

        const result = await withAttachments(spec.stateDir, built.attachments, inputDir =>
          launch(assignment, built, route, env, onInvocation, inputDir, randomUUID()),
        );
        usage = measured(result, agents.costOverrides);
        const failureKind = result.error?.kind === 'rate-limit' || result.error?.kind === 'transport'
          ? result.error.kind
          : undefined;
        const retryAfterMs = result.error?.retryAfterMs;
        const premiumRequests = typeof result.providerMeta?.premiumRequests === 'number'
          ? result.providerMeta.premiumRequests
          : undefined;
        diagnostics = {
          ...(result.exitCode !== null && result.exitCode !== 0 && result.status !== 'cancelled' ? { exitCode: result.exitCode } : {}),
          ...(failureKind !== undefined ? { failureKind } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(premiumRequests !== undefined ? { premiumRequests } : {}),
        };
        env.signal.throwIfAborted();
        const raw = extractTerminalContent(result);
        try {
          const decoded = parseJsonResponse(raw);
          const parsed = built.schema.parse(decoded);
          await env.validateResponse?.(parsed);
          return parsed;
        } catch (error) {
          const corr = asCorrection(error);
          schemaError = corr.message;
          diagnostics = { ...diagnostics, rawResponseBytes: Buffer.byteLength(raw, 'utf8') };
          throw corr;
        }
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        if (activeId) accounting.finish(activeId, usage, failure, diagnostics);
      }
    };

    const customSleep = options?.sleep;
    const outcome = await executeWithRetry(runAttempt, {
      maxAttempts: 1 + agents.schemaRetries,
      maxInfraRetries: agents.transportRetries,
      ...(customSleep ? { baseDelayMs: 0, maxDelayMs: 0 } : {}),
      isTransient: cause => Boolean(launch) && cause instanceof TransportFailure,
      retryAfterMs: cause => cause instanceof TransportFailure ? cause.retryAfterMs : undefined,
      shouldRetry: cause => cause instanceof ResponseCorrection && !(cause instanceof SemanticCorrection),
      onRetry: async event => {
        if (!event.infra) {
          built = buildPrompt(spec, assignment, schemaError);
        }
        if (customSleep) {
          const fallbackDelay = Math.min(500 * 2 ** (event.attempt - 1), 30_000);
          const hinted = event.error instanceof TransportFailure ? event.error.retryAfterMs : undefined;
          await customSleep(hinted ?? fallbackDelay, env.signal);
        }
      },
    }, env.signal);
    env.signal.throwIfAborted();
    return outcome.value;
  };
}
