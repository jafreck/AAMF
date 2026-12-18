/**
 * Pure command-builder and output-parser backend adapters for AAMF.
 *
 * CRITICAL (#367): None of these adapters spawn child processes directly.
 * They ONLY translate requests into `{ command, args, env, stdin? }` specs
 * executed by the host-owned `SandboxExecutor`, and parse raw `stdout`/`stderr`.
 *
 * Supported runtimes: `copilot`, `claude-code`, and `replay`.
 *
 * @module agents/backends
 */

import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  classifyTransientFailure as frameworkClassifyTransientFailure,
  isCopilotCliInvocationError,
  parseClaudeJsonEnvelope,
  parseCopilotJsonl,
  parseCopilotUsageFile,
  parseRetryAfterMs as frameworkParseRetryAfterMs,
  reconcileTokenUsage,
  type TokenUsageDetail,
} from '@cadre-dev/framework/runtime';
import { InvocationUsageStatusSchema, type AgentCapability, type AgentRole, type InvocationRecord } from '../spec/contracts.js';
import { claudeModelControlError, type AgentRuntime } from '../spec/schema.js';
import type { ResolvedModel } from './model-router.js';
import { LAYER_SEPARATOR, type AssembledPrompt } from './prompt-assembler.js';
import { hasCompleteAamfJsonBlock } from './role-schemas.js';

// ─── Shared Backend Contracts ────────────────────────────────────────────────

export interface McpServerConfig {
  readonly type?: string;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly tools?: readonly string[];
  readonly [key: string]: unknown;
}

export interface BackendCommandRequest {
  readonly role: AgentRole;
  readonly capabilities: readonly AgentCapability[];
  readonly prompt: AssembledPrompt;
  readonly model: ResolvedModel;
  readonly cliCommand?: string;
  readonly mcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly cwd?: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt?: number;
  readonly dispatch?: {
    readonly stage: number;
    readonly generation: number;
    readonly sessionId?: string;
    readonly scope?: string;
    readonly transportRetries: number;
  };
  readonly platform?: NodeJS.Platform;
  readonly replayDir?: string;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}

export interface BackendCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly isProgressChunk?: (chunk: string, stream: 'stdout' | 'stderr') => boolean;
}

export interface BackendTokenUsage {
  /** Inclusive of cache reads and cache writes. */
  readonly inputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens?: number;
  readonly outputTokens: number;
}

export type BackendUsageStatus = 'complete' | 'partial' | 'unavailable';
export type BackendUsageByModel = NonNullable<TokenUsageDetail['byModel']>;

export type BackendFailureKind =
  | 'rate-limit'
  | 'transport'
  | 'safety-refusal'
  | 'malformed-request';

export interface BackendParsedOutput {
  readonly success: boolean;
  readonly textContent: string;
  readonly usage: BackendTokenUsage;
  readonly usageStatus?: BackendUsageStatus;
  readonly usageByModel?: BackendUsageByModel;
  readonly failureKind?: BackendFailureKind;
  readonly retryAfterMs?: number;
  readonly error?: string;
  readonly model?: string;
  readonly cliVersion?: string;
  readonly counters?: NonNullable<InvocationRecord['measurement']>['counters'];
}

export interface AgentBackendAdapter {
  readonly name: AgentRuntime;
  buildCommand(req: BackendCommandRequest): BackendCommandSpec;
  parseOutput(stdout: string, stderr: string, exitCode: number, receiptText?: string, declaredModel?: string): BackendParsedOutput;
}

// ─── Capability & MCP Policy Helpers ─────────────────────────────────────────

const COPILOT_DELEGATION_TOOLS = ['task', 'list_agents', 'read_agent', 'write_agent'] as const;
const COPILOT_WEB_TOOLS = ['web_fetch', 'web_search'] as const;
const COPILOT_UNIX_SHELL_TOOLS = ['bash', 'read_bash', 'stop_bash', 'list_bash'] as const;
const COPILOT_WINDOWS_SHELL_TOOLS = [
  'powershell',
  'read_powershell',
  'stop_powershell',
  'list_powershell',
] as const;

const CLAUDE_DELEGATION_TOOLS = ['Task', 'TaskOutput', 'Agent'] as const;

type CopilotToolProfile = 'apply-patch' | 'split-edit' | 'unknown';

function classifyCopilotToolProfile(model: string | undefined): CopilotToolProfile {
  const normalized = model?.trim().toLowerCase();
  if (!normalized) return 'unknown';
  if (normalized.includes('codex') || /^gpt-(?:5\.(?:[4-9]|\d{2,})|[6-9]|\d{2,})/.test(normalized)) {
    return 'apply-patch';
  }
  if (/^(?:claude-|gemini-|gpt-4|gpt-5(?:$|-(?:mini|nano)|\.[0-3](?:$|-)))/.test(normalized)) {
    return 'split-edit';
  }
  return 'unknown';
}

export function getCopilotExcludedTools(
  capabilityList: readonly AgentCapability[],
  options: { readonly model?: string; readonly platform?: NodeJS.Platform } = {},
): string[] {
  const capabilities = new Set(capabilityList);
  const profile = classifyCopilotToolProfile(options.model);
  const platform = options.platform ?? process.platform;
  const excluded: string[] = [...COPILOT_DELEGATION_TOOLS, ...COPILOT_WEB_TOOLS];

  if (!capabilities.has('read')) excluded.push('view');
  if (!capabilities.has('search')) {
    excluded.push('glob');
    if (profile === 'apply-patch') excluded.push('rg');
    else if (profile === 'split-edit') excluded.push('grep');
    else excluded.push('grep', 'rg');
  }
  if (!capabilities.has('write')) {
    if (profile === 'apply-patch') excluded.push('apply_patch');
    else if (profile === 'split-edit') excluded.push('create', 'edit');
    else excluded.push('apply_patch', 'create', 'edit');
  }
  if (!capabilities.has('execute')) {
    excluded.push(...(platform === 'win32' ? COPILOT_WINDOWS_SHELL_TOOLS : COPILOT_UNIX_SHELL_TOOLS));
  }

  return excluded;
}

export function getClaudeBuiltInTools(capabilityList: readonly AgentCapability[]): string[] {
  const capabilities = new Set(capabilityList);
  return [
    ...(capabilities.has('read') ? ['Read'] : []),
    ...(capabilities.has('search') ? ['Glob', 'Grep'] : []),
    ...(capabilities.has('write') ? ['Edit', 'Write'] : []),
    ...(capabilities.has('execute') ? ['Bash'] : []),
  ];
}

export function getClaudeDisallowedTools(capabilityList: readonly AgentCapability[]): string[] {
  const capabilities = new Set(capabilityList);
  const disallowed: string[] = [...CLAUDE_DELEGATION_TOOLS];
  if (!capabilities.has('read')) disallowed.push('Read');
  if (!capabilities.has('search')) disallowed.push('Glob', 'Grep');
  if (!capabilities.has('write')) disallowed.push('Edit', 'Write', 'NotebookEdit');
  if (!capabilities.has('execute')) disallowed.push('Bash');
  return disallowed;
}

export function filterAuthorizedMcpServers(
  capabilities: readonly AgentCapability[],
  servers?: Readonly<Record<string, McpServerConfig>>,
): Record<string, McpServerConfig> | undefined {
  const source = servers?.['aamf-kb'];
  return source && capabilities.includes('source-kb') ? { 'aamf-kb': source } : undefined;
}

// ─── Transient Failure, HTTP 422 & Retry-After Parsing ───────────────────────

const EXTRA_TRANSPORT_RE = /\bconnection_error\b|deadline exceeded/i;
const HTTP_422_RE = /\b(?:http\s*422|status(?:\s*code)?\s*[:=]?\s*422|422\s+unprocessable)\b/i;
const SAFETY_REFUSAL_RE =
  /\b(?:content[_ -]?filter|responsible[_ -]?ai|safety[_ -]?(?:policy|filter|refusal|violation)|cybersecurity|policy[_ -]?violation|blocked\s+by\s+(?:safety|content|policy)|model\s+refused|refused\s+to\s+comply|cannot\s+assist\s+with|harmful\s+content|jailbreak)\b/i;
const MALFORMED_422_RE =
  /\b(?:unprocessable\s+entity|invalid[_ -]?request|malformed|schema\s+validation|validation[_ -]?error|context[_ -]?length|too\s+many\s+tokens|missing\s+required\s+field|bad\s+parameter)\b/i;

/**
 * Granular HTTP 422 classification:
 * - Provider safety / cybersecurity / content-filter refusals → `'safety-refusal'`
 *   (terminal; never counted as a code defect).
 * - Malformed-request / schema / context-length 422 errors → `'malformed-request'`
 *   (fail fast without wasting transport retries).
 */
export function classifyHttp422Failure(
  text: string,
  statusCodes: readonly (number | undefined)[] = [],
): 'safety-refusal' | 'malformed-request' | undefined {
  const has422 = statusCodes.some((c) => c === 422) || HTTP_422_RE.test(text);
  const hasSafetySignal = SAFETY_REFUSAL_RE.test(text);
  if (hasSafetySignal) {
    return 'safety-refusal';
  }
  if (has422) {
    return 'malformed-request';
  }
  if (MALFORMED_422_RE.test(text) && /\b(?:400|422|bad\s+request|unprocessable)\b/i.test(text)) {
    return 'malformed-request';
  }
  return undefined;
}

export function parseRetryAfterMs(input: {
  readonly data?: Record<string, unknown>;
  readonly text?: string;
  readonly now?: () => number;
}): number | undefined {
  const now = input.now ?? (() => Date.now());
  const data = input.data;

  if (data) {
    for (const key of ['retryAfterMs', 'retry_after_ms']) {
      const val = data[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.round(val);
      }
      if (typeof val === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(val)) {
        const parsed = Number(val.trim());
        if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed);
      }
    }
    for (const key of ['retryAfter', 'retry_after']) {
      const val = data[key];
      if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
        return Math.round(val * 1_000);
      }
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed) && parsed > 0) return Math.round(parsed * 1_000);
        }
        const parsedText = frameworkParseRetryAfterMs(`retry-after: ${trimmed}`, now);
        if (parsedText !== undefined) return parsedText;
      }
    }
  }

  if (input.text) {
    return frameworkParseRetryAfterMs(input.text, now);
  }
  return undefined;
}

function classifyFailure(
  stderr: string,
  sessionErrors: readonly {
    readonly eventType: string;
    readonly errorType?: string;
    readonly message?: string;
    readonly statusCode?: number;
    readonly data?: Record<string, unknown>;
  }[] = [],
  extraText?: string,
): { readonly failureKind?: BackendFailureKind; readonly retryAfterMs?: number } {
  const combined = [
    stderr,
    extraText,
    ...sessionErrors.map((e) => [e.errorType, e.message, e.statusCode !== undefined ? `status ${e.statusCode}` : ''].filter(Boolean).join(' ')),
  ].filter(Boolean).join('\n');

  // Check granular HTTP 422 classification BEFORE generic transport classification
  const http422 = classifyHttp422Failure(
    combined,
    sessionErrors.map((e) => e.statusCode),
  );
  if (http422 !== undefined) {
    return { failureKind: http422 };
  }
  // A status from the provider takes precedence over incidental transport
  // words (for example, a 401 mentioning a failed connection).
  if (/\b(?:http(?:\/[\d.]+)?|status(?:\s*code)?)\s*[:=]?\s*4(?!08|29)\d\d\b/i.test(combined)) return {};

  const base = frameworkClassifyTransientFailure(stderr, sessionErrors, extraText);
  let failureKind: BackendFailureKind | undefined = base.failureKind;
  let retryAfterMs = base.retryAfterMs;

  for (const err of sessionErrors) {
    const candidate = parseRetryAfterMs({ data: err.data, text: err.message });
    if (candidate !== undefined) {
      retryAfterMs = retryAfterMs === undefined ? candidate : Math.max(retryAfterMs, candidate);
    }
  }

  if (retryAfterMs === undefined) {
    retryAfterMs = parseRetryAfterMs({ text: [stderr, extraText].filter(Boolean).join('\n') });
  }

  if (failureKind === undefined && EXTRA_TRANSPORT_RE.test(combined)) {
    failureKind = 'transport';
  }

  return {
    ...(failureKind !== undefined ? { failureKind } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

const ZERO_USAGE: BackendTokenUsage = Object.freeze({
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
});

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

interface BackendAccounting {
  usage: BackendTokenUsage;
  usageStatus: BackendUsageStatus;
  usageByModel?: BackendUsageByModel;
}

function reconciledBreakdown(usage: BackendTokenUsage, byModel?: BackendUsageByModel): BackendUsageByModel | undefined {
  if (!byModel || Array.isArray(byModel) || typeof byModel !== 'object' || Object.keys(byModel).length === 0) return undefined;
  let input = 0;
  let output = 0;
  let cached = 0;
  let write = 0;
  for (const [model, part] of Object.entries(byModel)) {
    if (!model.trim() || !part) return undefined;
    const readCount = part.cachedInput ?? 0;
    const writeCount = part.cacheWriteInput ?? 0;
    if (![part.input, part.output, readCount, writeCount].every(validCount)
      || readCount + writeCount > part.input) return undefined;
    input += part.input;
    output += part.output;
    cached += readCount;
    write += writeCount;
  }
  return input === usage.inputTokens && output === usage.outputTokens && cached === usage.cachedTokens
    && write === (usage.cacheWriteTokens ?? 0) ? byModel : undefined;
}

function accounting(usage: BackendTokenUsage | undefined, usageStatus: BackendUsageStatus, byModel?: BackendUsageByModel): BackendAccounting {
  if (!usage || (usageStatus !== 'complete' && usageStatus !== 'partial')
    || ![usage.inputTokens, usage.cachedTokens, usage.cacheWriteTokens ?? 0, usage.outputTokens].every(validCount)
    || usage.cachedTokens + (usage.cacheWriteTokens ?? 0) > usage.inputTokens) {
    return { usage: ZERO_USAGE, usageStatus: 'unavailable' };
  }
  const usageByModel = reconciledBreakdown(usage, byModel);
  return { usage, usageStatus, ...(usageByModel ? { usageByModel } : {}) };
}

function providerAccounting(detail: TokenUsageDetail | null | undefined) {
  if (!detail || detail.status === 'estimated') return accounting(undefined, 'unavailable');
  return accounting({
    inputTokens: detail.input,
    outputTokens: detail.output,
    cachedTokens: detail.cachedInput ?? 0,
    ...(detail.cacheWriteInput !== undefined ? { cacheWriteTokens: detail.cacheWriteInput } : {}),
  }, detail.status === 'complete' ? 'complete' : 'partial', detail.byModel);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function jsonObject(text?: string) {
  if (!text) return undefined;
  try { return record(JSON.parse(text)); } catch { return undefined; }
}

// Cadre reconciles totals but normalizes away zero cache counters. Only mark a
// cache subset covered when a cumulative view explicitly accounts for it.
function counterCoverage(
  counts: BackendAccounting,
  sources: readonly unknown[],
  claude = false,
): BackendParsedOutput['counters'] {
  if (counts.usageStatus === 'unavailable') return undefined;
  const { inputTokens, outputTokens, cachedTokens, cacheWriteTokens } = counts.usage;
  const complete = counts.usageStatus === 'complete';
  const counters = {
    input: complete, output: complete || outputTokens > 0, read: false, write: false,
  };
  const check = (rows: readonly unknown[], fresh: boolean) => {
    if (!rows.length) return;
    const sum = (...keys: string[]) => {
      let total = 0;
      for (const row of rows) {
        const value = keys.map(k => record(row)?.[k]).find(v => typeof v === 'number' && validCount(v));
        if (typeof value !== 'number') return undefined;
        total += value;
      }
      return total;
    };
    const output = sum('output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'tokensOut', 'tokens_out');
    counters.output ||= output === outputTokens;
    const input = sum('input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'tokensIn', 'tokens_in');
    const read = sum('cachedInput', 'cachedInputTokens', 'cached_input_tokens', 'cacheReadTokens', 'cacheReadInputTokens',
      'cache_read_tokens', 'cache_read_input_tokens', 'cache_read', 'tokensCached', 'tokens_cached');
    const write = sum('cacheWriteInput', 'cacheWriteTokens', 'cacheCreationInputTokens', 'cache_write_tokens',
      'cache_creation_input_tokens', 'cache_write');
    if (input === undefined || input + (fresh ? cachedTokens + (cacheWriteTokens ?? 0) : 0) !== inputTokens) return;
    counters.input = true;
    if (output !== outputTokens) return;
    counters.read ||= read === cachedTokens;
    counters.write ||= write === (cacheWriteTokens ?? 0);
  };
  for (const source of sources) {
    const obj = record(source);
    if (!obj) continue;
    if (claude) {
      check([obj.usage], true);
      check(Object.values(record(obj.modelUsage) ?? {}), true);
    } else {
      check([obj], false);
      check(Object.values(record(obj.modelMetrics) ?? {}).map(row => record(row)?.usage), false);
      if (Array.isArray(obj.providerModelMetrics)) {
        check(obj.providerModelMetrics.map(row => record(record(row)?.metrics)?.usage), false);
      }
      const details = record(obj.tokenDetails);
      if (details) check([Object.fromEntries(Object.entries(details).map(([k, v]) => [k, record(v)?.tokenCount]))], true);
    }
  }
  return counters;
}

function copilotProgress(): NonNullable<BackendCommandSpec['isProgressChunk']> {
  let pending = '';
  return (chunk, stream) => {
    if (stream !== 'stdout') return false;
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    // The sandbox already captures stdout. Don't buffer an unbounded second copy.
    if (pending.length > 1024 * 1024) pending = '';
    return lines.some(line => {
      const event = jsonObject(line);
      const data = record(event?.data);
      switch (event?.type) {
        case 'assistant.message_delta': return typeof data?.deltaContent === 'string' && data.deltaContent.length > 0;
        case 'assistant.message': return typeof data?.content === 'string' && data.content.length > 0;
        case 'tool.execution_start':
        case 'tool.execution_complete': return typeof data?.toolCallId === 'string' && data.toolCallId.length > 0;
        default: return false;
      }
    });
  };
}

// ─── Copilot CLI Adapter ─────────────────────────────────────────────────────

export class CopilotBackendAdapter implements AgentBackendAdapter {
  readonly name = 'copilot' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    const command = req.cliCommand?.trim() || 'copilot';
    const args: string[] = [
      '--no-auto-update',
      '--allow-all-tools',
      '--allow-all-paths',
      '--no-ask-user',
      '--output-format',
      'json',
      '--no-custom-instructions',
      '--disable-builtin-mcps',
      '--model',
      req.model.model,
    ];

    if (req.model.effort) {
      args.push('--reasoning-effort', req.model.effort);
    }
    if (typeof req.model.context === 'string' && req.model.context.trim().length > 0) {
      args.push('--context', req.model.context.trim());
    }

    const excludedTools = getCopilotExcludedTools(req.capabilities, {
      model: req.model.model,
      platform: req.platform,
    });
    if (excludedTools.length > 0) {
      args.push(`--excluded-tools=${excludedTools.join(',')}`);
    }
    if (!req.capabilities.includes('write')) {
      args.push('--deny-tool=write');
    }
    if (!req.capabilities.includes('execute')) {
      args.push('--deny-tool=shell');
    }

    const authorizedMcp = filterAuthorizedMcpServers(req.capabilities, req.mcpServers);
    if (authorizedMcp) {
      for (const [serverName, cfg] of Object.entries(authorizedMcp)) {
        args.push('--additional-mcp-config', JSON.stringify({ mcpServers: { [serverName]: cfg } }));
      }
    }

    return {
      command,
      args,
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
      isProgressChunk: copilotProgress(),
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number, receiptText?: string, declaredModel?: string): BackendParsedOutput {
    const jsonl = parseCopilotJsonl(stdout, declaredModel);
    const textContent = jsonl.isJsonl ? jsonl.textContent : stdout;
    const parsedReceipt = receiptText ? parseCopilotUsageFile(receiptText, jsonl.model ?? declaredModel) : null;
    const observed = reconcileTokenUsage(parsedReceipt?.tokenUsage, jsonl.tokenUsage ?? jsonl.resultSummary?.tokenUsage);
    const accounting = providerAccounting(observed);
    const version = jsonl.events.find(e => e.type === 'session.start')?.data?.copilotVersion;
    const counts = {
      ...accounting,
      ...(typeof version === 'string' && /^[\d.]+(?:[-+][\w.-]+)?$/.test(version) ? { cliVersion: version } : {}),
      counters: counterCoverage(accounting, [
        jsonObject(receiptText),
        ...jsonl.events.flatMap(e => e.type === 'result' ? [e.usage, e.data?.usage] : e.type === 'session.shutdown' ? [e.data] : []),
      ]),
    };
    const model = observed?.model ?? jsonl.model ?? declaredModel;

    const invocationError = isCopilotCliInvocationError(stderr);
    const unsupportedStdin = /\b(?:missing|required|expected)\b[^\n]*(?:--prompt|prompt argument)|(?:unknown|unrecognized)[^\n]*--no-auto-update/i.test(stderr);
    if (unsupportedStdin) {
      return {
        success: false,
        textContent,
        ...counts,
        error: `Copilot CLI must support non-interactive prompts via stdin (verified with 1.0.128): ${stderr.trim()}`,
      };
    }
    const resultFailed = jsonl.resultSummary !== undefined && jsonl.resultSummary.exitCode !== 0;
    const sessionFailed = jsonl.sessionErrors.length > 0 && textContent.trim().length === 0;
    const baseOk = exitCode === 0 && !invocationError && !resultFailed && !sessionFailed;
    const prematureJsonlTermination =
      baseOk && jsonl.isJsonl && jsonl.resultSummary === undefined && !hasCompleteAamfJsonBlock(textContent);

    if (baseOk && !prematureJsonlTermination) {
      return {
        success: true,
        textContent,
        ...counts,
        ...(model !== undefined ? { model } : {}),
      };
    }

    const transient = classifyFailure(stderr, jsonl.sessionErrors, textContent);
    const sessionErrMsg = jsonl.sessionErrors
      .map((e) => e.message)
      .filter((m): m is string => Boolean(m))
      .join('; ');
    const detail = stderr.trim() || sessionErrMsg;
    const error = prematureJsonlTermination
      ? `Copilot CLI JSONL stream terminated prematurely without a result event${detail ? `: ${detail}` : ''}`
      : detail || `Copilot CLI exited with code ${exitCode}`;
    const failureKind = prematureJsonlTermination
      ? (transient.failureKind ?? 'transport')
      : transient.failureKind;

    return {
      success: false,
      textContent,
      ...counts,
      error,
      ...(failureKind !== undefined ? { failureKind } : {}),
      ...(transient.retryAfterMs !== undefined ? { retryAfterMs: transient.retryAfterMs } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }
}

// ─── Claude Code CLI Adapter ─────────────────────────────────────────────────

export class ClaudeCodeBackendAdapter implements AgentBackendAdapter {
  readonly name = 'claude-code' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    const modelControlError = claudeModelControlError(req.model);
    if (modelControlError) throw new Error(modelControlError);
    const command = req.cliCommand?.trim() || 'claude';
    const dynamicPrompt = [req.prompt.unitPrefix, req.prompt.dynamicSuffix].filter(Boolean).join(LAYER_SEPARATOR)
      || 'Execute your assigned role instructions and emit the required aamf-json block.';

    const builtInTools = getClaudeBuiltInTools(req.capabilities);
    const disallowedTools = getClaudeDisallowedTools(req.capabilities);
    const authorizedMcp = filterAuthorizedMcpServers(req.capabilities, req.mcpServers);
    const allowedTools = [
      ...builtInTools,
      ...Object.keys(authorizedMcp ?? {}).map((name) => `mcp__${name}__*`),
    ];

    const args: string[] = [
      '-p',
      '--append-system-prompt',
      req.prompt.systemPrefix,
      '--output-format',
      'json',
      '--model',
      req.model.model,
    ];

    if (req.model.effort !== undefined) {
      args.push('--effort', req.model.effort);
    }

    if (builtInTools.length > 0) {
      args.push('--tools', builtInTools.join(','));
    }
    if (allowedTools.length > 0) {
      args.push('--allowedTools', allowedTools.join(','));
    }
    if (disallowedTools.length > 0) {
      args.push('--disallowedTools', disallowedTools.join(','));
    }

    args.push('--strict-mcp-config');
    if (authorizedMcp) {
      args.push('--mcp-config', JSON.stringify({ mcpServers: authorizedMcp }));
    }

    if (args.some(arg => Buffer.byteLength(arg) >= 128 * 1024)
      || ((req.platform ?? process.platform) === 'win32' && [command, ...args].join(' ').length >= 32_767)) {
      throw new Error('Claude Code argument exceeds platform limit; reduce the system prompt or tool configuration');
    }
    return {
      command,
      args,
      env: { ...req.extraEnv },
      stdin: dynamicPrompt,
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number, _receiptText?: string, declaredModel?: string): BackendParsedOutput {
    const envelope = parseClaudeJsonEnvelope(stdout, declaredModel);
    const textContent = envelope?.result ?? stdout;
    const accounting = providerAccounting(envelope?.tokenUsage);
    const counts = { ...accounting, counters: counterCoverage(accounting, [jsonObject(stdout)], true) };
    const model = envelope?.model ?? declaredModel;

    const success = exitCode === 0 && !(envelope?.isError ?? false);
    if (success) {
      return {
        success: true,
        textContent,
        ...counts,
        ...(model !== undefined ? { model } : {}),
      };
    }

    const error = envelope?.errorMessage || stderr.trim() || `Claude Code exited with code ${exitCode}`;
    const transient = classifyFailure(stderr, [], envelope?.errorMessage);

    return {
      success: false,
      textContent,
      ...counts,
      error,
      ...(transient.failureKind !== undefined ? { failureKind: transient.failureKind } : {}),
      ...(transient.retryAfterMs !== undefined ? { retryAfterMs: transient.retryAfterMs } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }
}

// ─── Deterministic Replay Adapter ────────────────────────────────────────────

const ReplayFixtureUsageSchema = z.object({
  inputTokens: z.number(),
  cachedTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(),
  outputTokens: z.number(),
});

const ReplayUsageByModelEntrySchema = z.object({
  input: z.number(),
  output: z.number(),
  cachedInput: z.number().optional(),
  cacheWriteInput: z.number().optional(),
});

const ReplayFixtureSchema = z.object({
  textContent: z.string().optional(),
  usage: ReplayFixtureUsageSchema.optional(),
  usageStatus: InvocationUsageStatusSchema.optional(),
  usageByModel: z.record(z.string(), ReplayUsageByModelEntrySchema).optional(),
  exitCode: z.number().int().optional(),
  error: z.string().optional(),
  failureKind: z.enum(['rate-limit', 'transport', 'safety-refusal', 'malformed-request']).optional(),
  retryAfterMs: z.number().nonnegative().optional(),
  model: z.string().optional(),
});

export interface ReplayFixture {
  readonly textContent: string;
  readonly usage?: {
    readonly inputTokens: number;
    readonly cachedTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly outputTokens: number;
  };
  readonly usageStatus?: BackendUsageStatus;
  readonly usageByModel?: BackendUsageByModel;
  readonly exitCode?: number;
  readonly error?: string;
  readonly failureKind?: BackendFailureKind;
  readonly retryAfterMs?: number;
  readonly model?: string;
}

const REPLAY_READER_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  'const dir = process.argv[1];',
  'const candidates = process.argv.slice(2);',
  'for (const name of candidates) {',
  '  const full = path.join(dir, name);',
  '  if (fs.existsSync(full)) {',
  "    process.stdout.write(fs.readFileSync(full, 'utf8'));",
  '    process.exit(0);',
  '  }',
  '}',
  "process.stderr.write('No replay fixture found in ' + dir + '; tried: ' + candidates.join(', '));",
  'process.exit(1);',
].join('\n');

function sanitizeReplayKey(value: string): string {
  return value.replace(/[^A-Za-z0-9.-]/gu, (char) => `%${char.codePointAt(0)!.toString(16)}%`);
}

export function dispatchJob(role: AgentRole, prompt: AssembledPrompt): string {
  return prompt.repairOutputOnly ? 'implementer-recovery' : prompt.auditProfile ?? prompt.resolverProfile ?? role;
}

/**
 * Compute the ordered candidate fixture filenames checked in `replayDir` for a
 * given request. Task-scoped requests never resolve to role-wide fixtures.
 */
export function getReplayCandidateFilenames(req: Pick<
  BackendCommandRequest,
  'role' | 'taskId' | 'attempt' | 'prompt' | 'dispatch' | 'unitId'
>): string[] {
  const job = dispatchJob(req.role, req.prompt);
  const role = sanitizeReplayKey(req.prompt.resolverProfile || req.prompt.auditProfile ? `${req.role}-${job}` : job);
  const task = req.taskId ? sanitizeReplayKey(req.taskId) : undefined;
  const scope = req.dispatch?.scope;
  const subject = task ? `__task__${task}` : req.unitId ? `__unit__${sanitizeReplayKey(req.unitId)}` : '';
  const key = `${role}${subject}${scope ? `__scope__${sanitizeReplayKey(scope)}` : ''}`;
  const attempt = req.attempt ?? 1;
  const retry = req.dispatch?.transportRetries ?? 0;
  const exact = `${key}__attempt-${attempt}${retry ? `__retry-${retry}` : ''}`;
  if (retry || attempt !== 1) return [`${exact}.json`];
  const candidates = [`${exact}.json`];
  if (!task) candidates.push(`${key}__${createHash('sha256').update(req.prompt.combinedPrompt).digest('hex').slice(0, 12)}.json`);
  return [...candidates, `${key}.json`];
}

/** Write a deterministic JSON replay fixture into `replayDir`. */
export async function writeReplayFixture(
  replayDir: string,
  filename: string,
  fixture: ReplayFixture,
): Promise<string> {
  await mkdir(replayDir, { recursive: true });
  const fullPath = join(replayDir, filename);
  await writeFile(fullPath, `${JSON.stringify(fixture, null, 2)}\n`, 'utf-8');
  return fullPath;
}

export class ReplayBackendAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  constructor(private readonly defaultReplayDir?: string) {}

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    const replayDir = req.replayDir ?? this.defaultReplayDir;
    if (!replayDir) {
      throw new Error('ReplayBackendAdapter requires `agents.replayDir` to be configured');
    }
    const candidates = getReplayCandidateFilenames(req);
    return {
      command: process.execPath,
      args: ['-e', REPLAY_READER_SCRIPT, replayDir, ...candidates],
      env: { ...req.extraEnv },
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number, _receiptText?: string, declaredModel?: string): BackendParsedOutput {
    if (exitCode !== 0) {
      const transient = classifyFailure(stderr);
      return {
        success: false,
        textContent: stdout,
        usage: ZERO_USAGE,
        usageStatus: 'unavailable',
        ...(declaredModel ? { model: declaredModel } : {}),
        error: stderr.trim() || `Replay command exited with code ${exitCode}`,
        ...(transient.failureKind !== undefined ? { failureKind: transient.failureKind } : {}),
        ...(transient.retryAfterMs !== undefined ? { retryAfterMs: transient.retryAfterMs } : {}),
      };
    }

    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) {
      let rawParsed: unknown;
      try {
        rawParsed = JSON.parse(trimmed);
      } catch {
        rawParsed = undefined;
      }
      const checked = rawParsed !== undefined ? ReplayFixtureSchema.safeParse(rawParsed) : undefined;
      if (checked?.success && (checked.data.textContent !== undefined || checked.data.error !== undefined)) {
        const parsed = checked.data;
        const usage = parsed.usage
          ? {
              inputTokens: parsed.usage.inputTokens,
              cachedTokens: parsed.usage.cachedTokens ?? 0,
              ...(parsed.usage.cacheWriteTokens !== undefined
                ? { cacheWriteTokens: parsed.usage.cacheWriteTokens }
                : {}),
              outputTokens: parsed.usage.outputTokens,
            }
          : undefined;
        const fixtureExit = parsed.exitCode ?? 0;
        const success = fixtureExit === 0 && !parsed.error && !parsed.failureKind;
        const counts = accounting(usage, parsed.usageStatus ?? 'complete', parsed.usageByModel);
        const model = parsed.model ?? declaredModel;
        return {
          success,
          textContent: parsed.textContent ?? '',
          ...counts,
          ...(parsed.usage && counts.usageStatus !== 'unavailable' ? {
            counters: { input: true, output: true, read: parsed.usage.cachedTokens !== undefined, write: parsed.usage.cacheWriteTokens !== undefined },
          } : {}),
          ...(parsed.error !== undefined ? { error: parsed.error } : {}),
          ...(parsed.failureKind !== undefined ? { failureKind: parsed.failureKind } : {}),
          ...(parsed.retryAfterMs !== undefined ? { retryAfterMs: parsed.retryAfterMs } : {}),
          ...(model !== undefined ? { model } : {}),
        };
      }
    }

    return {
      success: true,
      textContent: stdout,
      usage: ZERO_USAGE,
      usageStatus: 'unavailable',
      ...(declaredModel ? { model: declaredModel } : {}),
    };
  }
}

// ─── Adapter Factory ─────────────────────────────────────────────────────────

export interface BackendAdapterOptions {
  readonly replayDir?: string;
}

export function createBackendAdapter(
  runtime: AgentRuntime,
  options: BackendAdapterOptions = {},
): AgentBackendAdapter {
  switch (runtime) {
    case 'copilot':
      return new CopilotBackendAdapter();
    case 'claude-code':
      return new ClaudeCodeBackendAdapter();
    case 'replay':
      return new ReplayBackendAdapter(options.replayDir);
  }
}
