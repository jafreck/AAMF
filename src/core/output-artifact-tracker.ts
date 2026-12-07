import { isAbsolute, join, resolve } from 'node:path';
import { readFile, readdir, stat } from 'node:fs/promises';
import {
  classifyTransientFailure as frameworkClassifyTransientFailure,
  parseRetryAfterMs as frameworkParseRetryAfterMs,
} from '@cadre-dev/framework/runtime';
import type { AgentName, AgentResult } from '../agents/types.js';
import type { MigrationConfig } from '../config/schema.js';
import { ensureDir, atomicWrite, isPathInsideRoot } from '../util/fs.js';
import { isExcludedManagedDir } from './target-change-set.js';
import { parseAamfOutput, MISSING_BLOCK_ERROR } from '../agents/agent-output-schemas.js';
import { AGENT_REGISTRY, getOutputSchema } from '../agents/registry.js';
import type { Logger } from '../logging/logger.js';

export function readNumericField(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number') {
      return value;
    }
  }
  return undefined;
}

// ─── Transient error classification & Retry-After parsing ────────────────────

const EXTRA_TRANSPORT_RE = /\bconnection_error\b|deadline exceeded/i;

/** Check whether an error string indicates a rate-limit failure. */
export function isRateLimitErrorText(errorText: string): boolean {
  return frameworkClassifyTransientFailure(errorText).failureKind === 'rate-limit';
}

/** Check whether an error string indicates a transient transport/API failure. */
export function isTransportErrorText(errorText: string): boolean {
  const kind = frameworkClassifyTransientFailure(errorText).failureKind;
  if (kind === 'rate-limit') return false;
  return kind === 'transport' || EXTRA_TRANSPORT_RE.test(errorText);
}

const UNIT_MS: Record<string, number> = {
  ms: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

function parseHumanDurationMs(text: string): number | undefined {
  const segmentRe = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/gi;
  let totalMs = 0;
  let matched = false;
  let match: RegExpExecArray | null;
  while ((match = segmentRe.exec(text)) !== null) {
    const value = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    const mult = UNIT_MS[unit];
    if (Number.isFinite(value) && value >= 0 && mult !== undefined) {
      totalMs += value * mult;
      matched = true;
    }
  }
  return matched ? Math.round(totalMs) : undefined;
}

/**
 * Extract a retry-after delay in milliseconds from structured error data or text.
 * Supports `retryAfterMs` / `retry_after_ms` (ms), `retryAfter` / `retry_after`
 * (seconds, numeric string, human duration, or HTTP date), `Retry-After: <seconds>`,
 * and phrases like `"try again in 2 hours"`, `"try again in 30 seconds"`, `"try again in 5 minutes"`.
 */
export function parseRetryAfterMs(input: {
  data?: Record<string, unknown>;
  text?: string;
  now?: () => number;
}): number | undefined {
  const now = input.now ?? (() => Date.now());
  const data = input.data;

  if (data) {
    // Explicit millisecond fields
    for (const key of ['retryAfterMs', 'retry_after_ms']) {
      const val = data[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return Math.round(val);
      }
      if (typeof val === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(val)) {
        const parsed = Number(val.trim());
        if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
      }
    }

    // Standard retry-after fields (seconds when numeric, or duration / HTTP date string)
    for (const key of ['retryAfter', 'retry_after']) {
      const val = data[key];
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
        return Math.round(val * 1_000);
      }
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
          const parsed = Number(trimmed);
          if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed * 1_000);
        }
        const durationMs = parseHumanDurationMs(trimmed);
        if (durationMs !== undefined) return durationMs;
        const dateMs = Date.parse(trimmed);
        if (Number.isFinite(dateMs)) {
          return Math.max(0, Math.round(dateMs - now()));
        }
      }
    }
  }

  const text = input.text;
  if (!text) return undefined;

  // Check compound human-readable duration phrases first ("try again in 1 hour and 30 minutes")
  const phraseMatch = /(?:try again|retry|wait|resets?|available)\s+(?:in\s+|for\s+)?(?:about\s+|approximately\s+)?((?:\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)(?:\s*(?:,|and)?\s*)?)+)/i.exec(text);
  if (phraseMatch?.[1]) {
    const durationMs = parseHumanDurationMs(phraseMatch[1]);
    if (durationMs !== undefined) return durationMs;
  }

  // Delegate standard header / single-unit duration / HTTP-date extraction to Cadre
  return frameworkParseRetryAfterMs(text, now);
}

/**
 * Classify structured error metadata or raw error text as `'rate-limit'`,
 * `'transport'`, or `undefined` via `@cadre-dev/framework/runtime`.
 */
export function classifyTransientFailure(input: {
  errorType?: string;
  statusCode?: number;
  text?: string;
}): 'rate-limit' | 'transport' | undefined {
  const { errorType, statusCode, text } = input;
  const kind = frameworkClassifyTransientFailure(
    text ?? '',
    [{
      eventType: 'error',
      ...(errorType !== undefined ? { errorType } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    }],
  ).failureKind;
  if (kind) return kind;
  if ((errorType && EXTRA_TRANSPORT_RE.test(errorType)) || (text && EXTRA_TRANSPORT_RE.test(text))) {
    return 'transport';
  }
  return undefined;
}

export function extractTokenUsageFields(
  usage: Record<string, unknown> | undefined,
): { input: number; output: number; cachedInput?: number } | undefined {
  if (!usage) return undefined;

  const input = readNumericField(usage, ['input', 'inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens', 'tokensIn', 'tokens_in']);
  const output = readNumericField(usage, ['output', 'outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens', 'tokensOut', 'tokens_out']);
  const cachedInput = readNumericField(usage, ['cachedInput', 'cachedInputTokens', 'cached_input_tokens', 'cache_read_input_tokens', 'tokensCached', 'tokens_cached']);

  if (input == null || output == null) {
    return undefined;
  }

  return {
    input,
    output,
    ...(cachedInput != null ? { cachedInput } : {}),
  };
}

export function hasMeaningfulTokenUsage(tokenUsage: AgentResult['tokenUsage']): boolean {
  if (!tokenUsage) return false;
  return tokenUsage.input > 0 || tokenUsage.output > 0 || (tokenUsage.cachedInput ?? 0) > 0;
}

export function normalizeStructuredTokenUsage(raw: unknown): AgentResult['tokenUsage'] {
  if (!raw || typeof raw !== 'object') return null;

  const tokenUsage = raw as Record<string, unknown>;
  const input = typeof tokenUsage.input === 'number'
    ? tokenUsage.input
    : typeof tokenUsage.prompt === 'number'
      ? tokenUsage.prompt
      : undefined;
  const output = typeof tokenUsage.output === 'number'
    ? tokenUsage.output
    : typeof tokenUsage.completion === 'number'
      ? tokenUsage.completion
      : undefined;
  const cachedInput = typeof tokenUsage.cachedInput === 'number' ? tokenUsage.cachedInput : undefined;

  if (input == null || output == null) {
    return null;
  }

  return {
    input,
    output,
    ...(cachedInput != null ? { cachedInput } : {}),
  };
}

/** Shared helper: write agent invocation logs without duplicating JSONL event streams. */
export async function writeAgentLog(
  logDir: string,
  agent: string,
  taskId: string,
  stdout: string,
  stderr: string,
  invocationId?: string,
  events?: readonly Record<string, unknown>[],
): Promise<void> {
  const targetDir = join(logDir, agent, taskId);
  await ensureDir(targetDir);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const prefix = invocationId ? `${invocationId}-${timestamp}` : timestamp;

  if (events && events.length > 0) {
    const eventsContent = events.map(e => JSON.stringify(e)).join('\n') + '\n';
    await atomicWrite(join(targetDir, `${prefix}.events.jsonl`), eventsContent);
    if (stderr.trim().length > 0) {
      await atomicWrite(join(targetDir, `${prefix}.stderr.log`), stderr);
    }
    return;
  }

  const content = `=== STDOUT ===\n${stdout}\n\n=== STDERR ===\n${stderr}\n`;
  await atomicWrite(join(targetDir, `${prefix}.log`), content);
}

export type OutputSnapshot = Map<string, string>;

interface ArtifactContext {
  agent?: AgentName;
  outputPath?: string;
  config?: { target?: { outputPath?: string } };
  payload?: {
    targetFiles?: unknown;
    task?: { files?: unknown };
  };
}

async function readArtifactContext(contextPath: string): Promise<ArtifactContext | undefined> {
  try {
    return JSON.parse(await readFile(contextPath, 'utf-8')) as ArtifactContext;
  } catch {
    return undefined;
  }
}

function normalizeInsideRoot(root: string, path: string, projectRoot?: string): string | undefined {
  const absoluteRoot = resolve(root);
  if (isAbsolute(path)) {
    const absolutePath = resolve(path);
    return isPathInsideRoot(absoluteRoot, absolutePath) ? absolutePath : undefined;
  }
  if (projectRoot) {
    const projectRelative = resolve(projectRoot, path);
    if (isPathInsideRoot(absoluteRoot, projectRelative)) {
      return projectRelative;
    }
  }
  const targetRelative = resolve(absoluteRoot, path);
  return isPathInsideRoot(absoluteRoot, targetRelative) ? targetRelative : undefined;
}

async function resolveContextOutputScope(contextPath: string, projectRoot?: string): Promise<string[]> {
  const context = await readArtifactContext(contextPath);
  if (!context) return [];

  const targetRoot = context.config?.target?.outputPath;
  if (context.agent === 'test-writer' || context.agent === 'parity-failure-resolver') {
    return targetRoot ? [resolve(targetRoot)] : [];
  }
  if (context.agent === 'idiomatic-refactorer') {
    const files = Array.isArray(context.payload?.task?.files)
      ? context.payload.task.files.filter((path): path is string => typeof path === 'string')
      : [];
    return targetRoot
      ? files.flatMap(path => normalizeInsideRoot(targetRoot, path, projectRoot) ?? [])
      : [];
  }

  const targetFiles = Array.isArray(context.payload?.targetFiles)
    ? context.payload.targetFiles.filter((path): path is string => typeof path === 'string')
    : [];
  if (targetFiles.length === 0) return context.outputPath ? [context.outputPath] : [];
  if (!targetRoot) return [];
  return targetFiles.flatMap(path => normalizeInsideRoot(targetRoot, path, projectRoot) ?? []);
}

function isDisappearedEntryError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function listFilesRecursively(directory: string): Promise<OutputSnapshot> {
  const files = new Map<string, string>();
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (err) {
    if (isDisappearedEntryError(err)) return files;
    throw err;
  }
  const siblingNames = new Set(entries.map(entry => entry.name));
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (isExcludedManagedDir(entry.name, siblingNames)) continue;
      for (const [nestedPath, signature] of await listFilesRecursively(path)) {
        files.set(nestedPath, signature);
      }
    } else if (entry.isFile()) {
      const signature = await fileSignature(path);
      if (signature !== undefined) {
        files.set(path, signature);
      }
    }
  }
  return files;
}

async function fileSignature(path: string): Promise<string | undefined> {
  try {
    const metadata = await stat(path, { bigint: true });
    return `${metadata.size}:${metadata.mtimeNs}`;
  } catch (err) {
    if (isDisappearedEntryError(err)) return undefined;
    throw err;
  }
}

export async function snapshotOutputFiles(contextPath: string, projectRoot?: string): Promise<OutputSnapshot> {
  const files = new Map<string, string>();
  for (const outputPath of await resolveContextOutputScope(contextPath, projectRoot)) {
    let metadata;
    try {
      metadata = await stat(outputPath);
    } catch (err) {
      if (isDisappearedEntryError(err)) continue;
      throw err;
    }
    if (metadata.isFile()) {
      const signature = await fileSignature(outputPath);
      if (signature !== undefined) {
        files.set(outputPath, signature);
      }
    } else if (metadata.isDirectory()) {
      for (const [path, signature] of await listFilesRecursively(outputPath)) {
        files.set(path, signature);
      }
    }
  }
  return files;
}

/** Detect files created, modified, or deleted by this invocation. */
export async function detectOutputFiles(
  contextPath: string,
  baseline: OutputSnapshot,
  projectRoot?: string,
): Promise<string[]> {
  const current = await snapshotOutputFiles(contextPath, projectRoot);
  const changed = [...current.entries()]
    .filter(([path, signature]) => baseline.get(path) !== signature)
    .map(([path]) => path);
  const deleted = [...baseline.keys()].filter(path => !current.has(path));
  return [...new Set([...changed, ...deleted])].sort();
}

export async function attributeDeclaredTestOutputs(
  contextPath: string,
  agent: AgentName,
  stdout: string,
  changedFiles: string[],
  projectRoot?: string,
): Promise<string[]> {
  if (agent !== 'test-writer' && agent !== 'parity-failure-resolver') return changedFiles;

  const context = await readArtifactContext(contextPath);
  const targetRoot = context?.config?.target?.outputPath;
  if (!targetRoot) return [];

  const parsed = parseAamfOutput(stdout, getOutputSchema(agent));
  const declaredFiles = new Set<string>();
  if (parsed.parsed) {
    const outputFiles = (parsed.data as Record<string, unknown>).outputFiles;
    if (Array.isArray(outputFiles)) {
      for (const path of outputFiles) {
        if (typeof path !== 'string') continue;
        const normalized = normalizeInsideRoot(targetRoot, path, projectRoot);
        if (normalized) declaredFiles.add(normalized);
      }
    }
  }

  if (agent === 'test-writer') {
    if (!parsed.parsed) return [];
    return changedFiles.filter(path => declaredFiles.has(resolve(path)));
  }

  // parity-failure-resolver: attribute changes to declared payload.targetFiles
  // plus any additional targetRoot files (e.g. crate root lib.rs) explicitly
  // reported in structured outputFiles, avoiding cross-task leakage in parallel epochs.
  const allowedFiles = new Set<string>(declaredFiles);
  const targetFiles = Array.isArray(context.payload?.targetFiles)
    ? context.payload.targetFiles.filter((path): path is string => typeof path === 'string')
    : [];
  for (const path of targetFiles) {
    const normalized = normalizeInsideRoot(targetRoot, path, projectRoot);
    if (normalized) allowedFiles.add(normalized);
  }
  return changedFiles.filter(path => allowedFiles.has(resolve(path)));
}

/** Finalise an AgentResult by parsing aamf-json output and estimating tokens. */
export function finaliseResult(
  agentResult: AgentResult,
  stdout: string,
  stderr: string,
  _runtime: MigrationConfig['agent']['runtime'],
  logger: Logger,
  rawStdout: string,
  maxDelayMs: number,
  now: () => number,
): AgentResult {
  const schema = getOutputSchema(agentResult.agent);
  const parseResult = parseAamfOutput(stdout, schema);
  let structuredTokenUsage: AgentResult['tokenUsage'] = null;
  const isTransient = agentResult.extensions.failureKind === 'rate-limit'
    || agentResult.extensions.failureKind === 'transport';

  if (parseResult.parsed) {
    const parsedData = parseResult.data as Record<string, unknown>;
    const status = parsedData.status as 'completed' | 'failed' | 'needs-review';
    agentResult.extensions.structuredOutput = parsedData;
    agentResult.extensions.outputParsed = true;
    agentResult.extensions.structuredStatus = status;
    structuredTokenUsage = normalizeStructuredTokenUsage(parsedData.tokenUsage);

    if (status === 'failed') {
      agentResult.success = false;
      agentResult.extensions.failureKind = 'structured-output';
      agentResult.error = 'Agent reported status "failed"';
    } else if (status === 'needs-review') {
      agentResult.success = false;
      agentResult.extensions.failureKind = 'review-required';
      agentResult.extensions.reviewRequired = true;
      agentResult.error = 'Agent reported status "needs-review"';
      if (agentResult.agent === 'code-migrator' && typeof parsedData.notes === 'string' && parsedData.notes.trim()) {
        agentResult.error += `: ${parsedData.notes.trim().slice(0, 1000)}`;
      }
    } else if (!agentResult.success) {
      if (!isTransient) {
        agentResult.extensions.failureKind = 'process';
      }
    } else if (
      AGENT_REGISTRY[agentResult.agent].artifactPolicy === 'required' &&
      (agentResult.extensions.outputFiles?.length ?? 0) === 0
    ) {
      agentResult.success = false;
      agentResult.extensions.failureKind = 'required-artifact';
      agentResult.error = `Agent ${agentResult.agent} produced no required filesystem artifact`;
    }
  } else {
    agentResult.extensions.outputParsed = false;
    agentResult.extensions.parseError = parseResult.error;
    agentResult.success = false;

    const failedProcess = agentResult.exitCode !== 0
      || agentResult.timedOut
      || agentResult.extensions.failureKind === 'process';

    // Fallback text classification when no structured aamf-json was produced and
    // either the process failed or stderr/stdout contains rate-limit/transport markers.
    if (!isTransient && (failedProcess || Boolean(stderr.trim()))) {
      const combinedText = [agentResult.error, stderr, stdout, rawStdout].filter(Boolean).join('\n');
      const inferredKind = classifyTransientFailure({ text: combinedText });
      if (inferredKind) {
        agentResult.extensions.failureKind = inferredKind;
        if (agentResult.extensions.retryAfterMs === undefined) {
          const inferredRetryAfter = parseRetryAfterMs({ text: combinedText, now });
          if (inferredRetryAfter !== undefined) {
            agentResult.extensions.retryAfterMs = Math.min(inferredRetryAfter, maxDelayMs);
          }
        }
      }
    }

    const effectiveTransient = agentResult.extensions.failureKind === 'rate-limit'
      || agentResult.extensions.failureKind === 'transport';

    if (effectiveTransient) {
      const processError = agentResult.error ?? stderr.trim();
      agentResult.error = processError
        ? `${processError}; aamf-json parse failed: ${parseResult.error}`
        : `Transient ${agentResult.extensions.failureKind} failure; aamf-json parse failed: ${parseResult.error}`;
    } else if (failedProcess) {
      agentResult.extensions.failureKind = 'process';
      const processError = agentResult.error ?? stderr.trim();
      agentResult.error = processError
        ? `${processError}; aamf-json parse failed: ${parseResult.error}`
        : `Agent process failed; aamf-json parse failed: ${parseResult.error}`;
    } else {
      agentResult.extensions.failureKind = 'structured-output';
      agentResult.error = `aamf-json parse failed: ${parseResult.error}`;
    }
    if (parseResult.error === MISSING_BLOCK_ERROR) {
      logger.warn(`Agent ${agentResult.agent} did not emit an aamf-json block`);
    }
  }

  if (!hasMeaningfulTokenUsage(agentResult.tokenUsage)) {
    if (structuredTokenUsage) {
      agentResult.tokenUsage = structuredTokenUsage;
      agentResult.extensions.tokenUsageSource = 'agent-reported';
      return agentResult;
    }

    logger.warn(
      `Structured token usage unavailable for ${agentResult.agent}; marking usage as unavailable`,
    );
    agentResult.tokenUsage = null;
    agentResult.extensions.tokenUsageSource = 'unavailable';
  }

  return agentResult;
}
