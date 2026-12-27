import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RateLimitGate, type AgentResponse, type PhysicalExecMiddleware } from '@cadre-dev/framework/agent';
import { executeWithRetry } from '@cadre-dev/framework/graph';
import { z } from 'zod';
import type { Spec } from '../config.ts';
import {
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

function extractBalancedObjectAt(text: string, start: number): { readonly json: string; readonly end: number } | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { json: text.slice(start, i + 1), end: i };
    }
  }
  return undefined;
}

function parseLastBalancedJsonObject(text: string): { readonly found: true; readonly value: unknown } | { readonly found: false } {
  let lastValid: { readonly found: true; readonly value: unknown } | { readonly found: false } = { found: false };
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    const span = extractBalancedObjectAt(text, i);
    if (!span) continue;
    try {
      lastValid = { found: true, value: JSON.parse(span.json) };
      i = span.end;
    } catch {
      continue;
    }
  }
  return lastValid;
}

function extractFencedBlocks(text: string): string[] {
  const blocks: string[] = [];
  const pattern = /^[ \t]*```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*$/gim;
  for (const match of text.matchAll(pattern)) {
    blocks.push(match[1].trim());
  }
  return blocks;
}

export function parseJsonResponse(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new ResponseCorrection('Invalid agent response JSON');
  try {
    return JSON.parse(trimmed);
  } catch {
    const blocks = extractFencedBlocks(trimmed);
    for (let i = blocks.length - 1; i >= 0; i--) {
      try {
        return JSON.parse(blocks[i]);
      } catch {
        continue;
      }
    }
    const balanced = parseLastBalancedJsonObject(trimmed);
    if (balanced.found) return balanced.value;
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

function invocationDiagnostics(result: AgentResponse): InvocationDiagnostics {
  const failureKind = result.error?.kind === 'rate-limit' || result.error?.kind === 'transport' ? result.error.kind : undefined;
  const premiumRequests = typeof result.providerMeta?.premiumRequests === 'number' ? result.providerMeta.premiumRequests : undefined;
  return {
    ...(result.exitCode && result.status !== 'cancelled' ? { exitCode: result.exitCode } : {}),
    ...(failureKind ? { failureKind } : {}),
    ...(result.error?.retryAfterMs !== undefined ? { retryAfterMs: result.error.retryAfterMs } : {}),
    ...(premiumRequests !== undefined ? { premiumRequests } : {}),
  };
}

export function createDispatch(spec: Spec, options?: DispatchOptions): Dispatch {
  const { agents } = spec;
  let launch: ReturnType<typeof createRuntimeLauncher> | undefined;
  if (agents.runtime !== 'replay') {
    const eventLogger = createEventLogger(join(spec.stateDir, '.aamf-agent-logs'));
    const gate = new RateLimitGate({ logger: eventLogger, sleep: options?.sleep });
    launch = createRuntimeLauncher(spec, gate, eventLogger);
  }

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
      let lastResponse: AgentResponse | undefined;
      let usage: Receipt = { coverage: 'unknown' };
      let failure: string | undefined;
      let diagnostics: InvocationDiagnostics | undefined;
      const modelLabel = route.model ?? `${agents.runtime}:default`;

      const wrapExec: PhysicalExecMiddleware = async (_ctx, next) => {
        if (activeId) {
          accounting.finish(
            activeId,
            lastResponse ? measured(lastResponse, agents.costOverrides) : { coverage: 'unknown' },
            lastResponse?.error?.message ?? 'Agent fallback retry',
            lastResponse && invocationDiagnostics(lastResponse),
          );
          activeId = undefined;
          lastResponse = undefined;
        }
        env.signal.throwIfAborted();
        activeId = accounting.start(modelLabel, built.promptHash);
        lastResponse = await next();
        return lastResponse;
      };

      try {
        if (!launch) {
          if (!agents.replayDir) throw new Error('Missing replay directory');
          activeId = accounting.start(modelLabel, built.promptHash);
          const fixture = await loadReplay(agents.replayDir, built.promptHash);
          usage = simulated(fixture.usage);
          if (!ROLES[assignment.role].grants.write && Object.keys(fixture.files).length > 0) {
            throw new Error(`Read-only role ${assignment.role} cannot write replay files`);
          }
          let parsed: AgentResult;
          try {
            parsed = built.schema.parse(fixture.result);
            await env.validateResponse?.(parsed);
          } catch (error) {
            const corr = asCorrection(error);
            schemaError = corr.message;
            throw corr;
          }
          await applyReplay(env, spec, fixture.files);
          return parsed;
        }

        const result = await withAttachments(spec.stateDir, built.attachments, inputDir =>
          launch(assignment, built, route, env, wrapExec, inputDir, randomUUID()),
        );
        usage = measured(result, agents.costOverrides);
        diagnostics = invocationDiagnostics(result);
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

    const outcome = await executeWithRetry(runAttempt, {
      maxAttempts: 1 + agents.schemaRetries,
      maxInfraRetries: agents.transportRetries,
      isTransient: cause => Boolean(launch) && cause instanceof TransportFailure,
      retryAfterMs: cause => cause instanceof TransportFailure ? cause.retryAfterMs : undefined,
      shouldRetry: cause => cause instanceof ResponseCorrection && !(cause instanceof SemanticCorrection),
      onRetry: event => {
        if (!event.infra) built = buildPrompt(spec, assignment, schemaError);
      },
      sleep: options?.sleep,
    }, env.signal);
    env.signal.throwIfAborted();
    return outcome.value;
  };
}
