import {
  CopilotBackend as FrameworkCopilotBackend,
  parseCopilotJsonl as frameworkParseCopilotJsonl,
  type AgentInvocationOptions,
  type BackendRuntimeConfig,
  type BackendLoggerLike,
  type AgentBackend,
  type AgentInvocation as FrameworkInvocation,
  type AgentResult as FrameworkResult,
  type CopilotJsonlEvent,
} from '@cadre-dev/framework/runtime';
import type { AgentName, ScenarioCapability } from '../agents/types.js';
import { AGENT_REGISTRY } from '../agents/registry.js';
import type { ScenarioPromptCatalog } from '../agents/prompt-catalog.js';
import { withNativeAgentCli, type NativeConfinement } from './native-confinement.js';
import {
  assertBackendIsolationEnforceable,
  type WorkspaceIsolationPolicy,
} from './workspace-isolation.js';
import {
  classifyTransientFailure,
  parseRetryAfterMs,
} from './output-artifact-tracker.js';
import {
  MAX_INLINE_TASK_PAYLOAD_BYTES,
  MAX_INLINE_TASK_SYMBOLS,
  MAX_SHARED_CONTEXT_BYTES,
  PHASE4_INLINE_SCENARIOS,
  assembleScenarioInvocation,
  buildScenarioInvocationRequest,
} from './prompt-assembly.js';

export {
  MAX_INLINE_TASK_PAYLOAD_BYTES,
  MAX_INLINE_TASK_SYMBOLS,
  MAX_SHARED_CONTEXT_BYTES,
  PHASE4_INLINE_SCENARIOS,
  assembleScenarioInvocation,
  buildScenarioInvocationRequest,
};

// ─── Copilot JSONL event parsing ──────────────────────────────────────────────

/** A single JSONL event emitted by `copilot --output-format json`. */
export type CopilotEvent = CopilotJsonlEvent;

/** Summary extracted from the copilot `result` event. */
export interface CopilotResultSummary {
  exitCode: number;
  tokenUsage?: { input: number; output: number; cachedInput?: number; cacheWriteInput?: number };
  premiumRequests?: number;
  totalApiDurationMs?: number;
  sessionDurationMs?: number;
  codeChanges?: { linesAdded: number; linesRemoved: number; filesModified: string[] };
}

/** Structured error extracted from a Copilot CLI `session.error` or `error` JSONL event. */
export interface CopilotSessionError {
  eventType: string;
  errorType?: string;
  message?: string;
  statusCode?: number;
  retryAfterMs?: number;
  failureKind?: 'rate-limit' | 'transport';
}

/**
 * Parse copilot JSONL stdout via `@cadre-dev/framework/runtime`'s message-ID-aware
 * parser and enrich session errors with transient-failure classification and
 * Retry-After extraction.
 */
export function parseCopilotJsonl(stdout: string): {
  events: CopilotEvent[];
  textContent: string;
  toolCalls: Array<{ name: string; status: string }>;
  resultSummary: CopilotResultSummary | undefined;
  errorEvents: CopilotEvent[];
  sessionErrors: CopilotSessionError[];
  failureKind?: 'rate-limit' | 'transport';
  retryAfterMs?: number;
  primaryErrorMessage?: string;
  turnCount: number;
  toolCallCount: number;
  toolCallsByName: Record<string, number>;
  toolOutputBytes: number;
  filesModifiedCount?: number;
  effectiveEffort?: string;
  contextTier?: string;
} {
  const parsed = frameworkParseCopilotJsonl(stdout);

  const sessionErrors: CopilotSessionError[] = parsed.sessionErrors.map(err => {
    const failureKind = classifyTransientFailure({
      errorType: err.errorType,
      statusCode: err.statusCode,
      text: err.message,
    });
    const retryAfterMs = parseRetryAfterMs({
      data: err.data,
      text: err.message,
    });
    return {
      eventType: err.eventType,
      ...(err.errorType !== undefined ? { errorType: err.errorType } : {}),
      ...(err.message !== undefined ? { message: err.message } : {}),
      ...(err.statusCode !== undefined ? { statusCode: err.statusCode } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(failureKind !== undefined ? { failureKind } : {}),
    };
  });

  const rateLimitError = sessionErrors.find(e => e.failureKind === 'rate-limit');
  const transportError = sessionErrors.find(e => e.failureKind === 'transport');
  const failureKind = rateLimitError
    ? 'rate-limit'
    : transportError
      ? 'transport'
      : undefined;

  let retryAfterMs: number | undefined;
  for (const err of sessionErrors) {
    if (err.retryAfterMs !== undefined) {
      retryAfterMs = retryAfterMs === undefined ? err.retryAfterMs : Math.max(retryAfterMs, err.retryAfterMs);
    }
  }

  const primaryErrorMessage =
    rateLimitError?.message ??
    transportError?.message ??
    sessionErrors.find(e => e.message)?.message;

  const resultSummary: CopilotResultSummary | undefined = parsed.resultSummary
    ? {
        exitCode: parsed.resultSummary.exitCode,
        ...(parsed.resultSummary.tokenUsage
          ? {
              tokenUsage: {
                input: parsed.resultSummary.tokenUsage.input,
                output: parsed.resultSummary.tokenUsage.output,
                ...(parsed.resultSummary.tokenUsage.cachedInput !== undefined
                  ? { cachedInput: parsed.resultSummary.tokenUsage.cachedInput }
                  : {}),
                ...(parsed.resultSummary.tokenUsage.cacheWriteInput !== undefined
                  ? { cacheWriteInput: parsed.resultSummary.tokenUsage.cacheWriteInput }
                  : {}),
              },
            }
          : {}),
        premiumRequests: parsed.resultSummary.premiumRequests,
        totalApiDurationMs: parsed.resultSummary.totalApiDurationMs,
        sessionDurationMs: parsed.resultSummary.sessionDurationMs,
        codeChanges: parsed.resultSummary.codeChanges,
      }
    : undefined;

  // Extract per-invocation telemetry from raw event stream
  let assistantTurnCount = 0;
  let modelCallCount = 0;
  let toolOutputBytes = 0;
  let effectiveEffort: string | undefined;
  let contextTier: string | undefined;
  const completedToolCounts: Record<string, number> = {};
  const startedToolCounts: Record<string, number> = {};
  const toolCallNameById = new Map<string, string>();
  let completedToolTotal = 0;
  let startedToolTotal = 0;

  for (const evt of parsed.events) {
    const data = evt.data && typeof evt.data === 'object' && !Array.isArray(evt.data)
      ? (evt.data as Record<string, unknown>)
      : undefined;

    if (evt.type === 'assistant.turn_start') {
      assistantTurnCount++;
    } else if (evt.type === 'model.call_start') {
      modelCallCount++;
    } else if (evt.type === 'tool.execution_start' && data) {
      const toolName = typeof data.toolName === 'string' && data.toolName.trim().length > 0
        ? data.toolName
        : typeof data.name === 'string' && data.name.trim().length > 0
          ? data.name
          : 'unknown';
      if (typeof data.toolCallId === 'string' && data.toolCallId.length > 0 && toolName !== 'unknown') {
        toolCallNameById.set(data.toolCallId, toolName);
      }
      startedToolCounts[toolName] = (startedToolCounts[toolName] ?? 0) + 1;
      startedToolTotal++;
    } else if (evt.type === 'tool.execution_complete' && data) {
      const toolCallId = typeof data.toolCallId === 'string' ? data.toolCallId : undefined;
      const toolName = typeof data.toolName === 'string' && data.toolName.trim().length > 0
        ? data.toolName
        : typeof data.name === 'string' && data.name.trim().length > 0
          ? data.name
          : (toolCallId ? toolCallNameById.get(toolCallId) : undefined) ?? 'unknown';
      completedToolCounts[toolName] = (completedToolCounts[toolName] ?? 0) + 1;
      completedToolTotal++;
      const rawResult = data.result ?? data.output ?? data.toolResult;
      if (typeof rawResult === 'string') {
        toolOutputBytes += Buffer.byteLength(rawResult, 'utf-8');
      } else if (rawResult && typeof rawResult === 'object') {
        const resultObj = rawResult as Record<string, unknown>;
        if (typeof resultObj.content === 'string' && resultObj.content.length > 0) {
          toolOutputBytes += Buffer.byteLength(resultObj.content, 'utf-8');
        } else if (typeof resultObj.detailedContent === 'string' && resultObj.detailedContent.length > 0) {
          toolOutputBytes += Buffer.byteLength(resultObj.detailedContent, 'utf-8');
        } else if (typeof resultObj.content !== 'string' && typeof resultObj.detailedContent !== 'string') {
          const serialized = JSON.stringify(rawResult);
          if (serialized) {
            toolOutputBytes += Buffer.byteLength(serialized, 'utf-8');
          }
        }
      }
    } else if (evt.type === 'session.start' && data) {
      const effortVal = typeof data.reasoningEffort === 'string'
        ? data.reasoningEffort
        : typeof data.effort === 'string'
          ? data.effort
          : undefined;
      if (effortVal && effortVal.trim().length > 0) {
        effectiveEffort = effortVal.trim();
      }
      if (typeof data.contextTier === 'string' && data.contextTier.trim().length > 0) {
        contextTier = data.contextTier.trim();
      }
    }
  }

  const turnCount = assistantTurnCount > 0 ? assistantTurnCount : modelCallCount;
  const toolCalls = parsed.toolCalls.map(({ name, status }) => ({ name, status }));
  let toolCallCount: number;
  let toolCallsByName: Record<string, number>;
  if (completedToolTotal > 0) {
    toolCallCount = completedToolTotal;
    toolCallsByName = completedToolCounts;
  } else if (startedToolTotal > 0) {
    toolCallCount = startedToolTotal;
    toolCallsByName = startedToolCounts;
  } else {
    // Legacy events (assistant.tool_call / assistant.tool_call_result) emit both 'called' and completion records
    const completedLegacy = toolCalls.filter((tc) => tc.status !== 'called');
    const sourceList = completedLegacy.length > 0 ? completedLegacy : toolCalls;
    toolCallCount = sourceList.length;
    toolCallsByName = {};
    for (const tc of sourceList) {
      toolCallsByName[tc.name] = (toolCallsByName[tc.name] ?? 0) + 1;
    }
  }
  const filesModifiedCount = resultSummary?.codeChanges?.filesModified.length;

  return {
    events: parsed.events,
    textContent: parsed.textContent,
    toolCalls,
    resultSummary,
    errorEvents: parsed.errorEvents,
    sessionErrors,
    ...(failureKind !== undefined ? { failureKind } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(primaryErrorMessage !== undefined ? { primaryErrorMessage } : {}),
    turnCount,
    toolCallCount,
    toolCallsByName,
    toolOutputBytes,
    ...(filesModifiedCount !== undefined ? { filesModifiedCount } : {}),
    ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
    ...(contextTier !== undefined ? { contextTier } : {}),
  };
}

/** Produce a human-readable summary of tool calls for logging. */
export function summarizeToolCalls(toolCalls: Array<{ name: string; status: string }>): string {
  const counts = new Map<string, number>();
  for (const tc of toolCalls) {
    counts.set(tc.name, (counts.get(tc.name) ?? 0) + 1);
  }
  return [...counts.entries()].map(([name, count]) => `${name}(${count})`).join(', ');
}

// ─── Scenario prompt & capability policy helpers ─────────────────────────────

export function requireAgentName(value: string): AgentName {
  if (!Object.hasOwn(AGENT_REGISTRY, value)) {
    throw new Error(`Unknown AAMF scenario: "${value}"`);
  }
  return value as AgentName;
}

/**
 * High-signal Lore MCP tools exposed to Phase 4 iterative migration scenarios.
 * Keeping Phase 4 on this slim allowlist avoids loading ~9 unused Lore tool
 * schemas per MCP server on every turn while preserving full Lore tools for
 * planning, architecture, final parity, E2E, docs, and refactoring phases.
 */
export const PHASE4_SLIM_LORE_TOOLS = [
  'lore_lookup',
  'lore_search',
  'lore_dependents',
  'lore_snippet',
] as const;

/** Lore MCP tools excluded from Phase 4 slim invocations (still available in Phases 2/3/5/6/7). */
export const PHASE4_EXCLUDED_LORE_TOOLS = [
  'lore_architecture',
  'lore_graph',
  'lore_trace',
  'lore_metrics',
  'lore_blame',
  'lore_history',
  'lore_diff',
  'lore_cohesion',
  'lore_structure',
] as const;

/** Scenarios that receive the slim Lore MCP tool profile during Phase 4. */
export const PHASE4_SLIM_LORE_SCENARIOS: ReadonlySet<AgentName> = new Set([
  'code-migrator',
  'parity-verifier',
  'parity-failure-resolver',
  'test-writer',
]);

/** Return true when this invocation should use the slim Phase 4 Lore MCP tool profile. */
export function isPhase4SlimLoreInvocation(agent: AgentName, phase: number): boolean {
  return phase === 4 && PHASE4_SLIM_LORE_SCENARIOS.has(agent);
}

export function getAuthorizedMcpServers(
  capabilities: readonly ScenarioCapability[],
  servers: FrameworkInvocation['mcpServers'],
  options: { allowedLoreTools?: readonly string[] } = {},
): Record<string, Record<string, unknown>> | undefined {
  if (!servers) return undefined;
  const withToolFilter = (cfg: Record<string, unknown>): Record<string, unknown> => (
    options.allowedLoreTools && options.allowedLoreTools.length > 0
      ? { ...cfg, tools: [...options.allowedLoreTools] }
      : cfg
  );
  const authorized: Record<string, Record<string, unknown>> = {};
  if (capabilities.includes('source-kb') && servers['aamf-kb']) {
    authorized['aamf-kb'] = withToolFilter(servers['aamf-kb']);
  }
  if (capabilities.includes('target-kb') && servers['aamf-kb-target']) {
    authorized['aamf-kb-target'] = withToolFilter(servers['aamf-kb-target']);
  }
  return Object.keys(authorized).length > 0 ? authorized : undefined;
}

// ─── Copilot CLI tool restrictions & thin Cadre backend adapter ──────────────

const COPILOT_DELEGATION_TOOLS = ['task', 'list_agents', 'read_agent', 'write_agent'] as const;
const COPILOT_WEB_TOOLS = ['web_fetch', 'web_search'] as const;
const COPILOT_UNIX_SHELL_TOOLS = ['bash', 'read_bash', 'stop_bash', 'list_bash'] as const;
const COPILOT_WINDOWS_SHELL_TOOLS = ['powershell', 'read_powershell', 'stop_powershell', 'list_powershell'] as const;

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
  capabilityList: readonly ScenarioCapability[],
  options: { model?: string; platform?: NodeJS.Platform } = {},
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

/**
 * Thin AAMF adapter over `@cadre-dev/framework/runtime`'s `CopilotBackend`.
 *
 * Translates scenario instructions, invocation requests, and capability-derived
 * tool/MCP restrictions into a framework `AgentInvocation`, delegating all CLI
 * spawning, usage-file collection, JSONL parsing, and transient-error
 * normalization to Cadre.
 */
export type AamfFrameworkInvocation = FrameworkInvocation & {
  effortOverride?: NonNullable<BackendRuntimeConfig['agent']['copilot']>['effort'];
  contextOverride?: string | null;
  isolation?: WorkspaceIsolationPolicy;
};

export class AamfCopilotBackend implements AgentBackend {
  readonly name = 'copilot';
  private readonly baseConfig: BackendRuntimeConfig;
  private readonly logger: BackendLoggerLike;
  private readonly defaultModel: string | undefined;
  private readonly defaultEffort: NonNullable<BackendRuntimeConfig['agent']['copilot']>['effort'];
  private readonly defaultContext: string | undefined;
  private readonly backends = new Map<string, { backend: FrameworkCopilotBackend; initPromise?: Promise<void> }>();

  constructor(
    config: BackendRuntimeConfig,
    logger: BackendLoggerLike,
    private readonly catalog: ScenarioPromptCatalog,
    private readonly nativeConfinement?: NativeConfinement,
  ) {
    this.defaultModel = config.agent.model;
    this.defaultEffort = config.agent.copilot?.effort;
    this.defaultContext = config.agent.copilot?.context;
    this.logger = logger;
    this.baseConfig = {
      ...config,
      environment: {
        extraPath: config.environment?.extraPath ?? [],
      },
      agent: {
        ...config.agent,
        copilot: {
          ...config.agent.copilot,
          noCustomInstructions: true,
          disableBuiltinMcps: true,
          excludedToolsFormat: 'csv',
          structuredUsageOnly: true,
        },
      },
    };
    const defaultKey = this.cacheKey(this.defaultEffort, this.defaultContext);
    this.backends.set(defaultKey, {
      backend: new FrameworkCopilotBackend(this.baseConfig, logger),
    });
  }

  private cacheKey(effort: string | undefined, context: string | undefined, allowAllPaths?: boolean): string {
    return allowAllPaths === false ? `${effort ?? ''}:${context ?? ''}:restricted` : `${effort ?? ''}:${context ?? ''}`;
  }

  /** Return cache keys for initialized/created `(effort, context)` backend variants. */
  getCachedBackendKeys(): string[] {
    return [...this.backends.keys()];
  }

  private async getOrCreateBackend(
    effort: NonNullable<BackendRuntimeConfig['agent']['copilot']>['effort'],
    context: string | undefined,
    allowAllPathsOverride?: boolean,
  ): Promise<FrameworkCopilotBackend> {
    const key = this.cacheKey(effort, context, allowAllPathsOverride);
    let entry = this.backends.get(key);
    if (!entry) {
      const variantConfig: BackendRuntimeConfig = {
        ...this.baseConfig,
        agent: {
          ...this.baseConfig.agent,
          copilot: {
            ...this.baseConfig.agent.copilot,
            effort,
            context,
            ...(allowAllPathsOverride !== undefined ? { allowAllPaths: allowAllPathsOverride } : {}),
          },
        },
      };
      entry = { backend: new FrameworkCopilotBackend(variantConfig, this.logger) };
      this.backends.set(key, entry);
    }
    if (!entry.initPromise) {
      entry.initPromise = entry.backend.init().catch((err) => {
        if (entry) entry.initPromise = undefined;
        throw err;
      });
    }
    await entry.initPromise;
    return entry.backend;
  }

  async init(): Promise<void> {
    if (!this.nativeConfinement) await this.getOrCreateBackend(this.defaultEffort, this.defaultContext);
  }

  async invoke(
    invocation: AamfFrameworkInvocation,
    worktreePath: string,
    controls?: AgentInvocationOptions,
  ): Promise<FrameworkResult> {
    const agentName = requireAgentName(invocation.agent);
    const scenario = this.catalog.get(agentName);
    const model = invocation.modelOverride ?? this.defaultModel;
    const isolation = invocation.isolation;
    const stripShellForIsolation = Boolean(
      !this.nativeConfinement && isolation?.enforced && isolation.enforcementMode === 'tool-restricted-no-shell',
    );
    const effectiveCapabilities = stripShellForIsolation
      ? scenario.capabilities.filter(cap => cap !== 'execute')
      : scenario.capabilities;

    if (isolation?.enforced && !this.nativeConfinement) {
      assertBackendIsolationEnforceable({
        backendName: 'copilot',
        policy: isolation,
        allowAllPathsEnabled: false,
        shellToolsEnabled: effectiveCapabilities.includes('execute'),
      });
    }

    const denyTools: string[] = [];
    if (!effectiveCapabilities.includes('write')) denyTools.push('write');
    if (!effectiveCapabilities.includes('execute')) denyTools.push('shell');

    const effectiveEffort = invocation.effortOverride ?? this.defaultEffort;
    const effectiveContext = invocation.contextOverride === null
      ? undefined
      : (invocation.contextOverride ?? this.defaultContext);
    const slimLore = isPhase4SlimLoreInvocation(agentName, invocation.phase);
    const mcpServers = getAuthorizedMcpServers(
      effectiveCapabilities,
      invocation.mcpServers,
      slimLore ? { allowedLoreTools: PHASE4_SLIM_LORE_TOOLS } : undefined,
    );
    const { systemPrompt, prompt } = assembleScenarioInvocation(scenario, invocation, worktreePath);
    const enrichedInvocation: FrameworkInvocation = {
      ...invocation,
      systemPrompt,
      prompt,
      promptSeparator: '\n\n---\n\n',
      excludedTools: getCopilotExcludedTools(effectiveCapabilities, { model }),
      ...(denyTools.length > 0 ? { denyTools } : {}),
      mcpServers,
    };

    if (this.nativeConfinement) {
      return withNativeAgentCli(this.nativeConfinement, {
        backend: 'copilot', agent: agentName, workItemId: invocation.workItemId, canWrite: effectiveCapabilities.includes('write'), cwd: worktreePath,
        contextPath: invocation.contextPath, outputPath: invocation.outputPath, isolation, mcpServers, signal: controls?.signal,
      }, this.baseConfig.agent.copilot?.cliCommand ?? 'copilot', this.baseConfig.environment.extraPath, async cliCommand => {
        if (isolation) assertBackendIsolationEnforceable({
          backendName: 'copilot', policy: isolation, allowAllPathsEnabled: false,
          shellToolsEnabled: effectiveCapabilities.includes('execute'), sandboxWrapped: true,
        });
        const backend = new FrameworkCopilotBackend({
          ...this.baseConfig, agent: { ...this.baseConfig.agent, copilot: {
            ...this.baseConfig.agent.copilot, cliCommand, effort: effectiveEffort, context: effectiveContext,
            ...(isolation ? { allowAllPaths: false } : {}),
          } },
        }, this.logger);
        await backend.init();
        return backend.invoke(enrichedInvocation, worktreePath, controls);
      });
    }
    const backend = await this.getOrCreateBackend(effectiveEffort, effectiveContext, isolation?.enforced ? false : undefined);
    return backend.invoke(enrichedInvocation, worktreePath, controls);
  }
}
