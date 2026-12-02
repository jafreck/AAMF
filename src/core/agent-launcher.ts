import {
  AgentLauncher as FrameworkAgentLauncher,
  registerAgentBackendFactory,
  type BackendRuntimeConfig,
  type BackendLoggerLike,
} from '@cadre-dev/framework/runtime';
import type {
  AgentInvocation as FrameworkInvocation,
  AgentResult as FrameworkResult,
} from '@cadre-dev/framework/runtime';
import type {
  AgentInvocation,
  AgentResult,
  PromptDeliveryMode,
} from '../agents/types.js';
import type { MigrationConfig } from '../config/schema.js';
import { hasScenarioCapability } from '../agents/registry.js';
import type { ScenarioPromptCatalog, ScenarioPrompt } from '../agents/prompt-catalog.js';
import type { Logger } from '../logging/logger.js';
import { buildRuntimePaths } from './runtime-paths.js';
import {
  AamfCopilotBackend,
  buildScenarioInvocationRequest,
  getCopilotExcludedTools,
  parseCopilotJsonl,
  summarizeToolCalls,
  type CopilotSessionError,
} from './copilot-backend.js';
import {
  AamfClaudeBackend,
  parseClaudeJsonEnvelope,
} from './claude-backend.js';
import {
  attributeDeclaredTestOutputs,
  classifyTransientFailure,
  detectOutputFiles,
  finaliseResult,
  hasMeaningfulTokenUsage,
  parseRetryAfterMs,
  snapshotOutputFiles,
  writeAgentLog,
} from './output-artifact-tracker.js';

export {
  buildScenarioInvocationRequest,
  classifyTransientFailure,
  getCopilotExcludedTools,
  parseCopilotJsonl,
  parseRetryAfterMs,
  type CopilotSessionError,
};

/** Register AAMF-owned prompt-injection backends with immutable catalog closures. */
export function registerAamfAgentBackends(catalog: ScenarioPromptCatalog): void {
  registerAgentBackendFactory('copilot', (config, logger) => new AamfCopilotBackend(config, logger, catalog));
  registerAgentBackendFactory('claude', (config, logger) => new AamfClaudeBackend(config, logger, catalog));
}

// ─── AAMF ↔ Framework type mapping ───────────────────────────────────────────

/** Build a BackendRuntimeConfig from AAMF's MigrationConfig. */
export function buildBackendRuntimeConfig(config: MigrationConfig): BackendRuntimeConfig {
  const backendName = config.agentBackend.runtime === 'claude-code' ? 'claude' : 'copilot';
  return {
    agent: {
      backend: backendName,
      model: config.models.default,
      timeout: config.agentBackend.timeout,
      copilot: {
        cliCommand: backendName === 'copilot' ? config.agentBackend.cliCommand : undefined,
        allowAllPaths: true,
        allowAllTools: true,
        effort: config.agentBackend.effort as NonNullable<BackendRuntimeConfig['agent']['copilot']>['effort'],
        context: config.agentBackend.context,
      },
      claude: {
        cliCommand: backendName === 'claude' ? config.agentBackend.cliCommand : undefined,
      },
    },
    environment: {
      extraPath: config.environment.extraPath,
    },
  };
}

/** Adapt AAMF's Logger to the framework's BackendLoggerLike interface. */
function adaptLogger(logger: Logger): BackendLoggerLike {
  return {
    info: (msg, ctx) => logger.info(msg, ctx),
    warn: (msg, ctx) => logger.warn(msg, ctx),
    error: (msg, ctx) => logger.error(msg, ctx),
    debug: (msg, ctx) => logger.debug(msg, ctx),
  };
}

/** Map an AAMF AgentInvocation to the framework's AgentInvocation. */
export function toFrameworkInvocation(inv: AgentInvocation): FrameworkInvocation {
  // Build mcpServers map from AAMF extension fields.
  // The framework passes these through directly to the CLI, so include
  // `type: 'http'` as required by the Copilot CLI's --additional-mcp-config.
  let mcpServers: Record<string, Record<string, unknown>> | undefined;
  if (inv.extensions?.mcpConfig && hasScenarioCapability(inv.agent, 'source-kb')) {
    mcpServers = { 'aamf-kb': { type: 'http', url: inv.extensions.mcpConfig.url } };
  }
  if (inv.extensions?.targetMcpConfig && hasScenarioCapability(inv.agent, 'target-kb')) {
    mcpServers = { ...mcpServers, 'aamf-kb-target': { type: 'http', url: inv.extensions.targetMcpConfig.url } };
  }

  return {
    agent: inv.agent,
    workItemId: inv.workItemId ?? '',
    phase: inv.phase,
    contextPath: inv.contextPath,
    outputPath: inv.outputPath,
    timeout: inv.timeout,
    modelOverride: inv.modelOverride,
    ...(mcpServers ? { mcpServers } : {}),
  } as FrameworkInvocation;
}

/** Map a framework AgentResult back to an AAMF AgentResult, preserving post-processing hooks. */
function toAamfResult(
  fwResult: FrameworkResult,
  invocation: AgentInvocation,
  prompt: ScenarioPrompt,
  promptDeliveryMode: PromptDeliveryMode,
): AgentResult {
  // Normalize token usage from framework shape to AAMF shape
  let tokenUsage: AgentResult['tokenUsage'] = null;
  if (fwResult.tokenUsage != null) {
    if (typeof fwResult.tokenUsage === 'number') {
      tokenUsage = { input: fwResult.tokenUsage, output: 0 };
    } else {
      tokenUsage = {
        input: fwResult.tokenUsage.input,
        output: fwResult.tokenUsage.output,
        ...(fwResult.tokenUsage.cachedInput != null ? { cachedInput: fwResult.tokenUsage.cachedInput } : {}),
        ...(fwResult.tokenUsage.cacheWriteInput != null ? { cacheWriteInput: fwResult.tokenUsage.cacheWriteInput } : {}),
      };
    }
  }

  return {
    agent: invocation.agent,
    workItemId: invocation.workItemId,
    invocationId: invocation.invocationId,
    exitCode: fwResult.exitCode,
    success: fwResult.success,
    timedOut: fwResult.timedOut,
    duration: fwResult.duration,
    stdout: fwResult.stdout,
    stderr: fwResult.stderr,
    tokenUsage,
    outputPath: fwResult.outputPath,
    outputExists: fwResult.outputExists,
    error: fwResult.error,
    extensions: {
      ...(tokenUsage ? { tokenUsageSource: 'backend' as const } : {}),
      ...(fwResult.premiumRequests != null ? { premiumRequests: fwResult.premiumRequests } : {}),
      scenarioPromptSha256: prompt.sha256,
      scenarioPromptByteLength: prompt.byteLength,
      promptDeliveryMode,
    },
  };
}

// ─── Shared Rate-Limit / Transport-Storm Launch Gate ────────────────────────

export interface RateLimitGateConfig {
  initialDelayMs: number;
  maxDelayMs: number;
  backoffMultiplier: number;
  /** Number of consecutive transport failures without a success before activating global backoff. Default: 3. */
  transportStormThreshold?: number;
}

export interface AgentLauncherOptions {
  /** Clock provider for deterministic testing (default: Date.now). */
  now?: () => number;
  /** Sleep implementation for deterministic testing (default: abortable setTimeout). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Consecutive transport failures required to trip the shared gate (default: 3). */
  transportStormThreshold?: number;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error('Agent launch cancelled while waiting for backoff'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('Agent launch cancelled while waiting for backoff'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function formatPauseSeconds(ms: number): string {
  const seconds = ms / 1_000;
  if (Number.isInteger(seconds)) return String(seconds);
  if (seconds >= 10) return String(Math.round(seconds));
  return String(Number(seconds.toFixed(1)));
}

/**
 * Shared circuit-breaker / launch gate used by `AgentLauncher`.
 *
 * When any parallel worker hits a rate limit (or sustained transport storm),
 * all concurrent workers pause before spawning new agent processes until the
 * shared backoff window expires. Consecutive hits escalate exponentially until
 * an invocation succeeds.
 */
export class RateLimitGate {
  private pausedUntil = 0;
  private consecutiveHits = 0;
  private consecutiveTransportFailures = 0;
  private readonly transportStormThreshold: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(
    private readonly config: RateLimitGateConfig,
    deps?: {
      now?: () => number;
      sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    },
  ) {
    this.transportStormThreshold = config.transportStormThreshold ?? 3;
    this.now = deps?.now ?? (() => Date.now());
    this.sleep = deps?.sleep ?? abortableSleep;
  }

  /** Wait until any active pause window expires. Returns total ms waited. */
  async waitIfPaused(signal?: AbortSignal): Promise<number> {
    const start = this.now();
    while (true) {
      if (signal?.aborted) {
        throw new Error('Agent launch cancelled while waiting for rate-limit backoff');
      }
      const remaining = this.pausedUntil - this.now();
      if (remaining <= 0) break;
      await this.sleep(remaining, signal);
    }
    return Math.max(0, this.now() - start);
  }

  /** Reset consecutive backoff streaks after any successful invocation. */
  recordSuccess(): void {
    this.consecutiveHits = 0;
    this.consecutiveTransportFailures = 0;
  }

  /** Record a rate-limit hit and activate/extend the global launch pause. */
  recordRateLimit(
    retryAfterMs: number | undefined,
    logger: { warn(msg: string, ctx?: Record<string, unknown>): void },
  ): number {
    const currentTime = this.now();
    const alreadyPaused = currentTime < this.pausedUntil;
    this.consecutiveTransportFailures = 0;

    let delayMs: number;
    if (!alreadyPaused) {
      this.consecutiveHits++;
      delayMs = this.computeBackoffMs(retryAfterMs);
    } else if (retryAfterMs !== undefined && retryAfterMs > 0) {
      delayMs = Math.min(retryAfterMs, this.config.maxDelayMs);
    } else {
      return Math.max(0, this.pausedUntil - currentTime);
    }

    const targetUntil = currentTime + delayMs;
    if (delayMs > 0 && targetUntil > this.pausedUntil) {
      this.pausedUntil = targetUntil;
      const durationSec = formatPauseSeconds(delayMs);
      logger.warn(`Rate limit detected — pausing all agent launches for ${durationSec}s`, {
        delayMs,
        consecutiveHits: this.consecutiveHits,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    return Math.max(0, this.pausedUntil - currentTime);
  }

  /** Record a transport failure; activates global pause on explicit Retry-After or sustained storm. */
  recordTransportFailure(
    retryAfterMs: number | undefined,
    logger: { warn(msg: string, ctx?: Record<string, unknown>): void },
  ): number {
    const currentTime = this.now();
    this.consecutiveTransportFailures++;

    const hasRetryAfter = retryAfterMs !== undefined && retryAfterMs > 0;
    const isStorm = this.consecutiveTransportFailures >= this.transportStormThreshold;
    if (!hasRetryAfter && !isStorm) {
      return Math.max(0, this.pausedUntil - currentTime);
    }

    const alreadyPaused = currentTime < this.pausedUntil;
    let delayMs: number;
    if (!alreadyPaused) {
      this.consecutiveHits++;
      delayMs = this.computeBackoffMs(retryAfterMs);
    } else if (hasRetryAfter) {
      delayMs = Math.min(retryAfterMs, this.config.maxDelayMs);
    } else {
      return Math.max(0, this.pausedUntil - currentTime);
    }

    const targetUntil = currentTime + delayMs;
    if (delayMs > 0 && targetUntil > this.pausedUntil) {
      this.pausedUntil = targetUntil;
      const durationSec = formatPauseSeconds(delayMs);
      logger.warn(`Rate limit detected — pausing all agent launches for ${durationSec}s`, {
        reason: isStorm ? 'transport-storm' : 'transport-retry-after',
        delayMs,
        consecutiveHits: this.consecutiveHits,
        consecutiveTransportFailures: this.consecutiveTransportFailures,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    return Math.max(0, this.pausedUntil - currentTime);
  }

  /** Inspect current gate state (for observability and testing). */
  getState(): {
    pausedUntil: number;
    consecutiveHits: number;
    consecutiveTransportFailures: number;
    remainingMs: number;
  } {
    return {
      pausedUntil: this.pausedUntil,
      consecutiveHits: this.consecutiveHits,
      consecutiveTransportFailures: this.consecutiveTransportFailures,
      remainingMs: Math.max(0, this.pausedUntil - this.now()),
    };
  }

  private computeBackoffMs(retryAfterMs: number | undefined): number {
    if (retryAfterMs !== undefined && retryAfterMs > 0) {
      return Math.min(retryAfterMs, this.config.maxDelayMs);
    }
    const exponent = Math.max(0, this.consecutiveHits - 1);
    const computed = this.config.initialDelayMs * Math.pow(this.config.backoffMultiplier, exponent);
    return Math.min(Math.round(computed), this.config.maxDelayMs);
  }
}

// ─── AgentLauncher ────────────────────────────────────────────────────────────

/**
 * The critical bridge between the AAMF runtime and bundled scenario prompts.
 * Delegates to the framework's `AgentLauncher` for CLI process spawning,
 * then applies AAMF-specific post-processing (aamf-json parsing, copilot
 * event extraction, output file detection, rate-limit circuit breaking).
 */
export class AgentLauncher {
  private lastInvocationTime = 0;
  private initialized = false;
  private readonly frameworkLauncher: FrameworkAgentLauncher;
  private readonly logDir: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly rateLimitGate: RateLimitGate;

  constructor(
    private readonly config: MigrationConfig,
    private readonly projectRoot: string,
    private readonly logger: Logger,
    private readonly promptCatalog: ScenarioPromptCatalog,
    options?: AgentLauncherOptions,
  ) {
    const runtimeConfig = buildBackendRuntimeConfig(config);
    const adaptedLogger = adaptLogger(logger);
    // Inject the AAMF backend directly via Cadre DI so constructing AgentLauncher
    // never mutates Cadre's process-global backend factory registry.
    const backend = runtimeConfig.agent.backend === 'claude'
      ? new AamfClaudeBackend(runtimeConfig, adaptedLogger, promptCatalog)
      : new AamfCopilotBackend(runtimeConfig, adaptedLogger, promptCatalog);
    this.frameworkLauncher = new FrameworkAgentLauncher(runtimeConfig, adaptedLogger, { backend });
    this.logDir = buildRuntimePaths(projectRoot, config.projectName).logsAgentsDir;
    this.now = options?.now ?? (() => Date.now());
    this.sleep = options?.sleep ?? abortableSleep;
    const backoff = config.options.rateLimitBackoff;
    this.rateLimitGate = new RateLimitGate(
      {
        initialDelayMs: backoff.initialDelayMs,
        maxDelayMs: backoff.maxDelayMs,
        backoffMultiplier: backoff.backoffMultiplier,
        transportStormThreshold: options?.transportStormThreshold,
      },
      { now: this.now, sleep: this.sleep },
    );
  }

  /** Return the resolved PATH (after init), or undefined if not resolved. */
  getResolvedPath(): string | undefined {
    // The framework's launcher handles PATH resolution internally.
    // We no longer expose it; callers that need PATH for git/build commands
    // can resolve it themselves from config.environment.
    return undefined;
  }

  /** Inspect the shared rate-limit gate state (primarily for observability/testing). */
  getRateLimitGateState() {
    return this.rateLimitGate.getState();
  }

  /**
   * Initialize the framework backend (resolves CLI availability, PATH, etc.).
   * Must be called once before the first `launchAgent` invocation.
   */
  async init(): Promise<void> {
    if (this.initialized) return;
    await this.frameworkLauncher.init();
    this.initialized = true;
  }

  /** Launch an agent invocation and return the result. */
  async launchAgent(invocation: AgentInvocation, signal?: AbortSignal): Promise<AgentResult> {
    const queueStart = this.now();
    const gateWaitMs = await this.rateLimitGate.waitIfPaused(signal);

    const delay = this.config.options.invocationDelayMs;
    if (delay > 0) {
      const elapsed = this.now() - this.lastInvocationTime;
      if (elapsed < delay) {
        await this.sleep(delay - elapsed, signal);
        // Re-check shared gate in case another worker hit a rate limit during invocationDelayMs
        await this.rateLimitGate.waitIfPaused(signal);
      }
    }
    this.lastInvocationTime = this.now();
    const queueDelay = this.now() - queueStart;

    const invLogger = this.logger.child('agent-launcher');
    if (invocation.invocationId) invLogger.setInvocationId(invocation.invocationId);
    invLogger.setAgent(invocation.agent);
    const taskId = invocation.workItemId || 'main';
    if (invocation.workItemId) invLogger.setTaskId(invocation.workItemId);
    invLogger.setPhase(invocation.phase);

    const outputBaseline = await snapshotOutputFiles(invocation.contextPath, this.projectRoot);

    // Delegate to framework launcher
    const fwInvocation = toFrameworkInvocation(invocation);
    const fwResult = await this.frameworkLauncher.launchAgent(fwInvocation, this.projectRoot, { signal });

    // Map back to AAMF result
    const scenarioPrompt = this.promptCatalog.get(invocation.agent);
    const promptDeliveryMode: PromptDeliveryMode = this.config.agentBackend.runtime === 'claude-code'
      ? 'claude-appended-system'
      : 'copilot-user-prompt';
    const agentResult = toAamfResult(fwResult, invocation, scenarioPrompt, promptDeliveryMode);

    // Measure queue delay (when invocationDelayMs is configured or gate paused launch)
    if (delay > 0 || gateWaitMs > 0) {
      agentResult.extensions.queueDelay = queueDelay;
    }

    // ── AAMF post-processing ──────────────────────────────────────
    const stdout = fwResult.stdout;

    const isCopilot = this.config.agentBackend.runtime === 'copilot';
    const parsedCopilot = isCopilot ? parseCopilotJsonl(stdout) : undefined;
    const parsedClaude = isCopilot ? undefined : parseClaudeJsonEnvelope(stdout);
    const stdoutForParsing = parsedCopilot?.textContent || parsedClaude?.textContent || stdout;

    // Write agent log
    await writeAgentLog(
      this.logDir,
      invocation.agent,
      taskId,
      stdout,
      fwResult.stderr,
      invocation.invocationId,
      parsedCopilot?.events,
    );

    if (parsedCopilot && parsedCopilot.toolCalls.length > 0) {
      invLogger.info(`Agent tool calls: ${summarizeToolCalls(parsedCopilot.toolCalls)}`);
    }
    if (parsedCopilot && parsedCopilot.errorEvents.length > 0) {
      for (const errEvt of parsedCopilot.errorEvents) {
        invLogger.warn(`Agent error event: ${JSON.stringify(errEvt.data)}`);
      }
    }

    // Detect output files
    const detectedOutputFiles = await detectOutputFiles(
      invocation.contextPath,
      outputBaseline,
      this.projectRoot,
    );
    agentResult.extensions.outputFiles = await attributeDeclaredTestOutputs(
      invocation.contextPath,
      invocation.agent,
      stdoutForParsing,
      detectedOutputFiles,
      this.projectRoot,
    );

    // Copilot event summary
    if (parsedCopilot && parsedCopilot.events.length > 0) {
      agentResult.extensions.copilotEvents = {
        totalEvents: parsedCopilot.events.length,
        toolCalls: parsedCopilot.toolCalls,
        resultSummary: parsedCopilot.resultSummary,
        errorCount: parsedCopilot.errorEvents.length,
      };
      if (!hasMeaningfulTokenUsage(agentResult.tokenUsage) && parsedCopilot.resultSummary?.tokenUsage) {
        agentResult.tokenUsage = parsedCopilot.resultSummary.tokenUsage;
        agentResult.extensions.tokenUsageSource = 'copilot-jsonl';
      }
      // Extract premiumRequests from copilot result summary if not already set by usage file
      if (agentResult.extensions.premiumRequests == null && parsedCopilot.resultSummary?.premiumRequests != null) {
        agentResult.extensions.premiumRequests = parsedCopilot.resultSummary.premiumRequests;
      }
    }

    if (!hasMeaningfulTokenUsage(agentResult.tokenUsage) && parsedClaude?.tokenUsage) {
      agentResult.tokenUsage = parsedClaude.tokenUsage;
      agentResult.extensions.tokenUsageSource = 'backend';
    }

    // Propagate rate-limit / transport diagnostics from structured events or backend errors
    const maxDelayMs = this.config.options.rateLimitBackoff.maxDelayMs;
    const preFailureKind = parsedCopilot?.failureKind ?? (
      (!fwResult.success || fwResult.exitCode !== 0 || parsedClaude?.isError)
        ? classifyTransientFailure({
            text: [fwResult.stderr, fwResult.error, parsedClaude?.error].filter(Boolean).join('\n'),
          })
        : undefined
    );
    if (preFailureKind) {
      agentResult.extensions.failureKind = preFailureKind;
      if (
        parsedCopilot?.primaryErrorMessage &&
        (!agentResult.error || agentResult.error === `Exit code: ${agentResult.exitCode}`)
      ) {
        agentResult.error = parsedCopilot.primaryErrorMessage;
      }
    }

    const rawRetryAfterMs = parsedCopilot?.retryAfterMs ?? (
      preFailureKind
        ? parseRetryAfterMs({
            text: [fwResult.stderr, fwResult.error, parsedClaude?.error, stdoutForParsing].filter(Boolean).join('\n'),
            now: this.now,
          })
        : undefined
    );
    if (rawRetryAfterMs !== undefined) {
      agentResult.extensions.retryAfterMs = Math.min(rawRetryAfterMs, maxDelayMs);
    }

    // Parse aamf-json structured output and fill in token usage fallback
    const finalResult = finaliseResult(
      agentResult,
      stdoutForParsing,
      fwResult.stderr,
      this.config.agentBackend.runtime,
      invLogger,
      stdout,
      maxDelayMs,
      this.now,
    );

    // Update shared launch gate based on invocation outcome
    if (finalResult.success) {
      this.rateLimitGate.recordSuccess();
    } else if (finalResult.extensions.failureKind === 'rate-limit') {
      this.rateLimitGate.recordRateLimit(finalResult.extensions.retryAfterMs, this.logger);
    } else if (finalResult.extensions.failureKind === 'transport') {
      this.rateLimitGate.recordTransportFailure(finalResult.extensions.retryAfterMs, this.logger);
    }

    return finalResult;
  }
}
