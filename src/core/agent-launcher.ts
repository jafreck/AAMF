import {
  AgentLauncher as FrameworkAgentLauncher,
  RateLimitGate,
  registerAgentBackendFactory,
  type AgentBackend,
  type BackendRuntimeConfig,
  type BackendLoggerLike,
  type RateLimitGateState,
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
import { abortableSleep, withProcessSignal } from '../util/process.js';
import { resolve } from 'node:path';
import type { NativeConfinement } from './native-confinement.js';
import { buildRuntimePaths } from './runtime-paths.js';
import { isPathInsideRoot } from './target-change-set.js';
import {
  WorkspaceIsolationError,
  assertBackendIsolationEnforceable,
} from './workspace-isolation.js';
import {
  AamfCopilotBackend,
  PHASE4_EXCLUDED_LORE_TOOLS,
  PHASE4_SLIM_LORE_SCENARIOS,
  PHASE4_SLIM_LORE_TOOLS,
  buildScenarioInvocationRequest,
  getCopilotExcludedTools,
  isPhase4SlimLoreInvocation,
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
  PHASE4_EXCLUDED_LORE_TOOLS,
  PHASE4_SLIM_LORE_SCENARIOS,
  PHASE4_SLIM_LORE_TOOLS,
  RateLimitGate,
  buildScenarioInvocationRequest,
  classifyTransientFailure,
  getCopilotExcludedTools,
  isPhase4SlimLoreInvocation,
  parseCopilotJsonl,
  parseRetryAfterMs,
  type CopilotSessionError,
  type RateLimitGateState,
};

/** Register AAMF-owned prompt-injection backends with immutable catalog closures. */
export function registerAamfAgentBackends(catalog: ScenarioPromptCatalog): void {
  registerAgentBackendFactory('copilot', (config, logger) => new AamfCopilotBackend(config, logger, catalog));
  registerAgentBackendFactory('claude', (config, logger) => new AamfClaudeBackend(config, logger, catalog));
}

// ─── AAMF ↔ Framework type mapping ───────────────────────────────────────────

/** Build a BackendRuntimeConfig from AAMF's MigrationConfig. */
export function buildBackendRuntimeConfig(config: MigrationConfig): BackendRuntimeConfig {
  const backendName = config.agent.runtime === 'claude-code' ? 'claude' : 'copilot';
  return {
    agent: {
      backend: backendName,
      model: config.agent.model,
      timeout: config.agent.timeout,
      copilot: {
        cliCommand: backendName === 'copilot' ? config.agent.cliCommand : undefined,
        allowAllPaths: true,
        allowAllTools: true,
        noCustomInstructions: true,
        disableBuiltinMcps: true,
        excludedToolsFormat: 'csv',
        structuredUsageOnly: true,
        effort: config.agent.effort as NonNullable<BackendRuntimeConfig['agent']['copilot']>['effort'],
        context: config.agent.longContextLineThreshold !== undefined
          ? undefined
          : config.agent.context,
      },
      claude: {
        cliCommand: backendName === 'claude' ? config.agent.cliCommand : undefined,
        mcpConfigFormat: 'wrapped',
        structuredUsageOnly: true,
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
  let mcpServers: Record<string, Record<string, unknown>> | undefined;
  if (inv.extensions?.mcpConfig && hasScenarioCapability(inv.agent, 'source-kb')) {
    mcpServers = { 'aamf-kb': { type: 'http', url: inv.extensions.mcpConfig.url } };
  }
  const allowSharedTargetKb = !inv.extensions?.isolation?.disableSharedTargetKb;
  if (allowSharedTargetKb && inv.extensions?.targetMcpConfig && hasScenarioCapability(inv.agent, 'target-kb')) {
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
    ...(inv.effortOverride ? { effortOverride: inv.effortOverride } : {}),
    ...(inv.contextOverride !== undefined ? { contextOverride: inv.contextOverride } : {}),
    ...(inv.extensions?.isolation ? { isolation: inv.extensions.isolation } : {}),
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

  const rawStdout = fwResult.rawStdout ?? fwResult.stdout;
  const usageSource = fwResult.tokenUsageSource === 'jsonl'
    ? 'copilot-jsonl' as const
    : tokenUsage
      ? 'backend' as const
      : undefined;

  return {
    agent: invocation.agent,
    workItemId: invocation.workItemId,
    invocationId: invocation.invocationId,
    exitCode: fwResult.exitCode,
    success: fwResult.success,
    timedOut: fwResult.timedOut,
    duration: fwResult.duration,
    stdout: rawStdout,
    stderr: fwResult.stderr,
    tokenUsage,
    outputPath: fwResult.outputPath,
    outputExists: fwResult.outputExists,
    error: fwResult.error,
    extensions: {
      ...(usageSource ? { tokenUsageSource: usageSource } : {}),
      ...(fwResult.premiumRequests != null ? { premiumRequests: fwResult.premiumRequests } : {}),
      ...(fwResult.queueDelayMs != null && fwResult.queueDelayMs > 0 ? { queueDelay: fwResult.queueDelayMs } : {}),
      ...(fwResult.failureKind ? { failureKind: fwResult.failureKind } : {}),
      ...(fwResult.retryAfterMs !== undefined ? { retryAfterMs: fwResult.retryAfterMs } : {}),
      scenarioPromptSha256: prompt.sha256,
      scenarioPromptByteLength: prompt.byteLength,
      promptDeliveryMode,
    },
  };
}

export interface AgentLauncherOptions {
  /** Clock provider for deterministic testing (default: Date.now). */
  now?: () => number;
  /** Sleep implementation for deterministic testing (default: abortable setTimeout). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Consecutive transport failures required to trip the shared gate (default: 3). */
  transportStormThreshold?: number;
  /** Optional pre-built backend override (primarily for deterministic testing). */
  backend?: AgentBackend;
  /** Enforce native worktree write confinement at the actual CLI spawn boundary. */
  nativeConfinement?: NativeConfinement;
}

function launcherSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return abortableSleep(ms, signal, 'Agent launch cancelled while waiting for backoff');
}

// ─── AgentLauncher ────────────────────────────────────────────────────────────

/**
 * The critical bridge between the AAMF runtime and bundled scenario prompts.
 * Delegates CLI process spawning, shared rate-limit gating, and invocation
 * pacing to `@cadre-dev/framework/runtime`'s `AgentLauncher` + `RateLimitGate`,
 * then applies AAMF-specific post-processing (aamf-json validation, output file
 * attribution, scenario prompt provenance, and agent log persistence).
 */
export class AgentLauncher {
  private initialized = false;
  private readonly frameworkLauncher: FrameworkAgentLauncher;
  private readonly activeBackend: AgentBackend & { supportsWorkspaceIsolation?: boolean };
  private readonly rateLimitGate: RateLimitGate;
  private readonly logDir: string;
  private readonly now: () => number;
  private readonly nativeConfinement?: NativeConfinement;

  constructor(
    private readonly config: MigrationConfig,
    private readonly projectRoot: string,
    private readonly logger: Logger,
    private readonly promptCatalog: ScenarioPromptCatalog,
    options?: AgentLauncherOptions,
  ) {
    const runtimeConfig = buildBackendRuntimeConfig(config);
    const adaptedLogger = adaptLogger(logger);
    const now = options?.now ?? (() => Date.now());
    const sleep = options?.sleep ?? launcherSleep;
    const backoff = config.agent.rateLimitBackoff;

    if (options?.nativeConfinement && options.backend) {
      throw new WorkspaceIsolationError('Native confinement requires a process-wrapped Copilot or Claude backend; refusing a backend override.');
    }
    this.nativeConfinement = options?.nativeConfinement && Object.freeze({ ...options.nativeConfinement });
    this.now = now;
    this.rateLimitGate = new RateLimitGate({
      baseDelayMs: backoff.initialDelayMs,
      maxDelayMs: backoff.maxDelayMs,
      backoffMultiplier: backoff.backoffMultiplier,
      transportStormThreshold: options?.transportStormThreshold,
      logger: adaptedLogger,
      now,
      sleep,
    });

    const backend = options?.backend ?? (
      runtimeConfig.agent.backend === 'claude'
        ? new AamfClaudeBackend(runtimeConfig, adaptedLogger, promptCatalog, this.nativeConfinement)
        : new AamfCopilotBackend(runtimeConfig, adaptedLogger, promptCatalog, this.nativeConfinement)
    );

    this.activeBackend = backend as AgentBackend & { supportsWorkspaceIsolation?: boolean };
    this.frameworkLauncher = new FrameworkAgentLauncher(runtimeConfig, adaptedLogger, {
      backend,
      rateLimitGate: this.rateLimitGate,
      invocationDelayMs: config.agent.invocationDelayMs,
      now,
      sleep,
    });
    this.logDir = buildRuntimePaths(projectRoot, config.projectName).logsAgentsDir;
  }

  /** Return the resolved PATH (after init), or undefined if not resolved. */
  getResolvedPath(): string | undefined {
    return undefined;
  }

  /** Return the single shared Cadre RateLimitGate owned by this launcher. */
  getRateLimitGate(): RateLimitGate {
    return this.rateLimitGate;
  }

  /** Inspect the shared rate-limit gate state (primarily for observability/testing). */
  getRateLimitGateState(): {
    paused: boolean;
    remainingMs: number;
    consecutiveHits: number;
    consecutiveTransportFailures: number;
  } {
    const state = this.rateLimitGate.getState();
    return {
      paused: state.paused,
      remainingMs: state.remainingPauseMs,
      consecutiveHits: state.consecutiveRateLimits,
      consecutiveTransportFailures: state.consecutiveTransportFailures,
    };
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
    const invLogger = this.logger.child('agent-launcher');
    if (invocation.invocationId) invLogger.setInvocationId(invocation.invocationId);
    invLogger.setAgent(invocation.agent);
    const taskId = invocation.workItemId || 'main';
    if (invocation.workItemId) invLogger.setTaskId(invocation.workItemId);
    invLogger.setPhase(invocation.phase);

    const effectiveWorkDir = invocation.extensions?.workingDirectory ?? this.nativeConfinement?.controlDir ?? this.projectRoot;
    const isolation = invocation.extensions?.isolation;
    if (isolation?.enforced) {
      const workDirAbs = resolve(effectiveWorkDir);
      const wsRootAbs = resolve(isolation.workspaceRoot);
      if (workDirAbs !== wsRootAbs && !isPathInsideRoot(wsRootAbs, workDirAbs)) {
        throw new WorkspaceIsolationError(
          `Isolated worker working directory "${workDirAbs}" must reside inside workspaceRoot "${wsRootAbs}".`,
        );
      }
      if (!(this.activeBackend instanceof AamfCopilotBackend) && !(this.activeBackend instanceof AamfClaudeBackend)) {
        assertBackendIsolationEnforceable({
          backendName: this.activeBackend.name ?? 'custom',
          policy: isolation,
          shellToolsEnabled: isolation.requiresShellExecution,
          supportsEnforcedIsolation: this.activeBackend.supportsWorkspaceIsolation === true,
        });
      }
    }

    const outputBaseline = await snapshotOutputFiles(invocation.contextPath, effectiveWorkDir);

    // Delegate launch gating, pacing, and CLI process execution to Cadre
    const fwInvocation = toFrameworkInvocation(invocation);
    const fwResult = await withProcessSignal(
      scopedSignal => this.frameworkLauncher.launchAgent(fwInvocation, effectiveWorkDir, { signal: scopedSignal }),
      signal,
    );

    // Map back to AAMF result
    const scenarioPrompt = this.promptCatalog.get(invocation.agent);
    const promptDeliveryMode: PromptDeliveryMode = this.config.agent.runtime === 'claude-code'
      ? 'claude-appended-system'
      : 'copilot-user-prompt';
    const agentResult = toAamfResult(fwResult, invocation, scenarioPrompt, promptDeliveryMode);

    // ── AAMF post-processing ──────────────────────────────────────
    const rawStdout = fwResult.rawStdout ?? fwResult.stdout;
    const isCopilot = this.config.agent.runtime === 'copilot';
    const parsedCopilot = isCopilot ? parseCopilotJsonl(rawStdout) : undefined;
    const parsedClaude = isCopilot ? undefined : parseClaudeJsonEnvelope(rawStdout);
    const stdoutForParsing = fwResult.rawStdout !== undefined
      ? fwResult.stdout
      : (parsedCopilot?.textContent || parsedClaude?.textContent || rawStdout);

    await writeAgentLog(
      this.logDir,
      invocation.agent,
      taskId,
      rawStdout,
      fwResult.stderr,
      invocation.invocationId,
      parsedCopilot?.events ?? fwResult.events,
    );

    const observedToolCalls = parsedCopilot?.toolCalls ?? fwResult.toolCalls ?? [];
    if (observedToolCalls.length > 0) {
      invLogger.info(`Agent tool calls: ${summarizeToolCalls(observedToolCalls)}`);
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
      effectiveWorkDir,
    );
    agentResult.extensions.outputFiles = await attributeDeclaredTestOutputs(
      invocation.contextPath,
      invocation.agent,
      stdoutForParsing,
      detectedOutputFiles,
      effectiveWorkDir,
    );

    // Copilot event summary & telemetry
    if (parsedCopilot && parsedCopilot.events.length > 0) {
      agentResult.extensions.copilotEvents = {
        totalEvents: parsedCopilot.events.length,
        toolCalls: parsedCopilot.toolCalls,
        resultSummary: parsedCopilot.resultSummary,
        errorCount: parsedCopilot.errorEvents.length,
      };
      agentResult.extensions.turnCount = parsedCopilot.turnCount;
      agentResult.extensions.toolCallCount = parsedCopilot.toolCallCount;
      if (Object.keys(parsedCopilot.toolCallsByName).length > 0) {
        agentResult.extensions.toolCallsByName = parsedCopilot.toolCallsByName;
      }
      agentResult.extensions.toolOutputBytes = parsedCopilot.toolOutputBytes;
      if (parsedCopilot.filesModifiedCount !== undefined) {
        agentResult.extensions.filesModifiedCount = parsedCopilot.filesModifiedCount;
      }
      if (parsedCopilot.effectiveEffort !== undefined) {
        agentResult.extensions.effectiveEffort = parsedCopilot.effectiveEffort;
      }
      if (parsedCopilot.contextTier !== undefined) {
        agentResult.extensions.contextTier = parsedCopilot.contextTier;
      }
      if (!hasMeaningfulTokenUsage(agentResult.tokenUsage) && parsedCopilot.resultSummary?.tokenUsage) {
        agentResult.tokenUsage = parsedCopilot.resultSummary.tokenUsage;
        agentResult.extensions.tokenUsageSource = 'copilot-jsonl';
      }
      if (agentResult.extensions.premiumRequests == null && parsedCopilot.resultSummary?.premiumRequests != null) {
        agentResult.extensions.premiumRequests = parsedCopilot.resultSummary.premiumRequests;
      }
    }

    if (agentResult.extensions.filesModifiedCount !== undefined && agentResult.extensions.outputFiles !== undefined) {
      agentResult.extensions.filesModifiedCount = Math.max(
        agentResult.extensions.filesModifiedCount,
        agentResult.extensions.outputFiles.length,
      );
    }

    if (!hasMeaningfulTokenUsage(agentResult.tokenUsage) && parsedClaude?.tokenUsage) {
      agentResult.tokenUsage = parsedClaude.tokenUsage;
      agentResult.extensions.tokenUsageSource = 'backend';
    }

    // Enrich rate-limit / transport diagnostics when not already normalized by Cadre
    const maxDelayMs = this.config.agent.rateLimitBackoff.maxDelayMs;
    const preFailureKind = agentResult.extensions.failureKind
      ?? parsedCopilot?.failureKind
      ?? (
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

    const isPreTransientInfra = preFailureKind === 'rate-limit' || preFailureKind === 'transport';
    if (
      agentResult.extensions.filesModifiedCount === undefined &&
      agentResult.extensions.outputFiles !== undefined &&
      (agentResult.extensions.outputFiles.length > 0 || !isPreTransientInfra)
    ) {
      agentResult.extensions.filesModifiedCount = agentResult.extensions.outputFiles.length;
    }

    const rawRetryAfterMs = agentResult.extensions.retryAfterMs
      ?? parsedCopilot?.retryAfterMs
      ?? (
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

    // Parse aamf-json structured output and apply AAMF artifact/contract policy
    const finalResult = finaliseResult(
      agentResult,
      stdoutForParsing,
      fwResult.stderr,
      this.config.agent.runtime,
      invLogger,
      rawStdout,
      maxDelayMs,
      this.now,
    );

    // FrameworkAgentLauncher already updated rateLimitGate for fwResult.failureKind.
    // Only record newly-discovered transient failures uncovered by AAMF post-processing.
    if (!finalResult.success && !fwResult.failureKind) {
      if (finalResult.extensions.failureKind === 'rate-limit') {
        this.rateLimitGate.recordRateLimit(finalResult.extensions.retryAfterMs);
      } else if (finalResult.extensions.failureKind === 'transport') {
        this.rateLimitGate.recordTransportFailure(finalResult.extensions.retryAfterMs);
      }
    }

    return finalResult;
  }
}
