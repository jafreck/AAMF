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
import { buildPrompt, materializePrompt, type PromptAttachment } from './prompt.ts';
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
  const dir = join(stateDir, `raa-input-${randomUUID()}`);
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

interface JsonObjectSpan {
  readonly start: number;
  readonly end: number;
  readonly children: JsonObjectSpan[];
  parent?: JsonObjectSpan;
  valid: boolean;
  parsed?: { readonly value: unknown };
}

type ParsedCandidate<T = unknown> =
  | { readonly value: unknown; readonly parsed: T; readonly schemaValid: true }
  | { readonly value: unknown; readonly schemaValid: false; readonly schemaError?: z.ZodError };

type BalancedJsonResult =
  | ({ readonly found: true } & ParsedCandidate)
  | { readonly found: false };

function isJsonObjectStart(text: string, index: number): boolean {
  for (let i = index + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    return code === 0x22 || code === 0x7d;
  }
  return false;
}

function collectBalancedObjectSpans(text: string): JsonObjectSpan[] {
  const stack: { readonly start: number; readonly children: JsonObjectSpan[] }[] = [];
  const spans: JsonObjectSpan[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\n' || ch === '\r') {
        inString = false;
        escaped = false;
      } else if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (stack.length > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (isJsonObjectStart(text, i)) {
        stack.push({ start: i, children: [] });
      }
      continue;
    }
    if (ch === '}' && stack.length > 0) {
      const frame = stack.pop();
      if (!frame) continue;
      const span: JsonObjectSpan = { start: frame.start, end: i, children: frame.children, valid: false };
      for (const child of frame.children) child.parent = span;
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(span);
      }
      spans.push(span);
    }
  }
  return spans;
}

function spanSkeleton(text: string, span: JsonObjectSpan): string {
  if (!span.children.length) return text.slice(span.start, span.end + 1);
  const parts: string[] = [];
  let cursor = span.start;
  for (const child of span.children) {
    parts.push(text.slice(cursor, child.start), '{}');
    cursor = child.end + 1;
  }
  parts.push(text.slice(cursor, span.end + 1));
  return parts.join('');
}

function validateCandidate(value: unknown, schema?: z.ZodType): ParsedCandidate {
  if (!schema) return { value, schemaValid: false };
  const checked = schema.safeParse(value);
  if (checked.success) return { value, parsed: checked.data, schemaValid: true };
  return { value, schemaValid: false, schemaError: checked.error };
}

function parseLastBalancedJsonObject(
  text: string,
  schema?: z.ZodType,
): BalancedJsonResult {
  const spans = collectBalancedObjectSpans(text);
  for (const span of spans) {
    if (span.children.some(child => !child.valid)) continue;
    try {
      const parsed: unknown = JSON.parse(spanSkeleton(text, span));
      span.valid = true;
      if (!span.children.length) span.parsed = { value: parsed };
    } catch {
      span.valid = false;
    }
  }
  let lastValid: BalancedJsonResult = { found: false };
  for (let i = spans.length - 1; i >= 0; i--) {
    const span = spans[i];
    if (!span.valid || span.parent?.valid) continue;
    try {
      const value: unknown = !span.children.length && span.parsed
        ? span.parsed.value
        : JSON.parse(text.slice(span.start, span.end + 1));
      const candidate = validateCandidate(value, schema);
      if (!schema || candidate.schemaValid) {
        return { found: true, ...candidate };
      }
      if (!lastValid.found) {
        lastValid = { found: true, ...candidate };
      }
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

function extractJsonResponse<S extends z.ZodType>(text: string, schema: S): ParsedCandidate<z.output<S>>;
function extractJsonResponse(text: string, schema?: z.ZodType): ParsedCandidate;
function extractJsonResponse(text: string, schema?: z.ZodType): ParsedCandidate {
  const trimmed = text.trim();
  if (!trimmed) throw new ResponseCorrection('Invalid agent response JSON');
  try {
    return validateCandidate(JSON.parse(trimmed), schema);
  } catch {
    const blocks = extractFencedBlocks(trimmed);
    let fallbackBlock: ParsedCandidate | undefined;
    for (let i = blocks.length - 1; i >= 0; i--) {
      try {
        const candidate = validateCandidate(JSON.parse(blocks[i]), schema);
        if (!schema || candidate.schemaValid) return candidate;
        if (!fallbackBlock) fallbackBlock = candidate;
      } catch {
        continue;
      }
    }
    const balanced = parseLastBalancedJsonObject(trimmed, schema);
    if (balanced.found && (balanced.schemaValid || !fallbackBlock)) {
      return balanced;
    }
    if (fallbackBlock) return fallbackBlock;
    throw new ResponseCorrection('Invalid agent response JSON');
  }
}

export function parseJsonResponse(text: string, schema?: z.ZodType): unknown {
  return extractJsonResponse(text, schema).value;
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
    const eventLogger = createEventLogger(join(spec.stateDir, '.raa-agent-logs'));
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

        const result = await withAttachments(spec.stateDir, built.attachments, inputDir => {
          const materialized = materializePrompt(built, {
            inputDir,
            sourceRoot: env.sourceRoot,
            oracleLogDir: env.oracleLogDir,
          });
          return launch(assignment, materialized, route, env, wrapExec, inputDir, randomUUID());
        });
        usage = measured(result, agents.costOverrides);
        diagnostics = invocationDiagnostics(result);
        env.signal.throwIfAborted();
        const raw = extractTerminalContent(result);
        try {
          const extracted = extractJsonResponse(raw, built.schema);
          if (!extracted.schemaValid) {
            throw extracted.schemaError ?? new ResponseCorrection('Invalid agent response JSON');
          }
          const parsed = extracted.parsed;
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
