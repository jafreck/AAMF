import {
  ClaudeBackend as FrameworkClaudeBackend,
  parseClaudeJsonEnvelope as frameworkParseClaudeJsonEnvelope,
  type AgentInvocationOptions,
  type BackendRuntimeConfig,
  type BackendLoggerLike,
  type AgentBackend,
  type AgentInvocation as FrameworkInvocation,
  type AgentResult as FrameworkResult,
} from '@cadre-dev/framework/runtime';
import type { AgentResult, ScenarioCapability } from '../agents/types.js';
import type { ScenarioPromptCatalog } from '../agents/prompt-catalog.js';
import { withNativeAgentCli, type NativeConfinement } from './native-confinement.js';
import { assertBackendIsolationEnforceable } from './workspace-isolation.js';
import {
  type AamfFrameworkInvocation,
  PHASE4_EXCLUDED_LORE_TOOLS,
  assembleScenarioInvocation,
  getAuthorizedMcpServers,
  isPhase4SlimLoreInvocation,
  requireAgentName,
} from './copilot-backend.js';

const CLAUDE_DELEGATION_TOOLS = ['Task', 'TaskOutput', 'Agent'] as const;

export interface ClaudeJsonEnvelope {
  textContent: string;
  tokenUsage: AgentResult['tokenUsage'];
  isError: boolean;
  error?: string;
}

/** Unwrap Claude Code's JSON result via `@cadre-dev/framework/runtime`. */
export function parseClaudeJsonEnvelope(stdout: string): ClaudeJsonEnvelope {
  const parsed = frameworkParseClaudeJsonEnvelope(stdout);
  if (!parsed) {
    return { textContent: stdout, tokenUsage: null, isError: false };
  }
  const tokenUsage: AgentResult['tokenUsage'] = parsed.tokenUsage
    ? {
        input: parsed.tokenUsage.input,
        output: parsed.tokenUsage.output,
        ...(parsed.tokenUsage.cachedInput !== undefined ? { cachedInput: parsed.tokenUsage.cachedInput } : {}),
        ...(parsed.tokenUsage.cacheWriteInput !== undefined ? { cacheWriteInput: parsed.tokenUsage.cacheWriteInput } : {}),
      }
    : null;
  return {
    textContent: parsed.result ?? stdout,
    tokenUsage,
    isError: parsed.isError,
    error: parsed.isError ? (parsed.errorMessage ?? 'Claude Code returned an error result') : undefined,
  };
}

function getClaudeBuiltInTools(capabilityList: readonly ScenarioCapability[]): string[] {
  const capabilities = new Set(capabilityList);
  return [
    ...(capabilities.has('read') ? ['Read'] : []),
    ...(capabilities.has('search') ? ['Glob', 'Grep'] : []),
    ...(capabilities.has('write') ? ['Edit', 'Write'] : []),
    ...(capabilities.has('execute') ? ['Bash'] : []),
  ];
}

/**
 * Thin AAMF adapter over `@cadre-dev/framework/runtime`'s `ClaudeBackend`.
 *
 * Maps scenario instructions, invocation requests, and capability-derived
 * tool/MCP policies into a framework `AgentInvocation`, delegating CLI spawning,
 * JSON envelope parsing, and transient-error normalization to Cadre.
 */
export class AamfClaudeBackend implements AgentBackend {
  readonly name = 'claude';
  private readonly inner: FrameworkClaudeBackend;
  private readonly config: BackendRuntimeConfig;

  constructor(
    config: BackendRuntimeConfig,
    private readonly logger: BackendLoggerLike,
    private readonly catalog: ScenarioPromptCatalog,
    private readonly nativeConfinement?: NativeConfinement,
  ) {
    const claudeConfig: BackendRuntimeConfig = {
      ...config,
      environment: {
        extraPath: config.environment?.extraPath ?? [],
      },
      agent: {
        ...config.agent,
        claude: {
          ...config.agent.claude,
          mcpConfigFormat: 'wrapped',
          structuredUsageOnly: true,
        },
      },
    };
    this.config = claudeConfig;
    this.inner = new FrameworkClaudeBackend(claudeConfig, logger);
  }

  async init(): Promise<void> {
    if (!this.nativeConfinement) await this.inner.init();
  }

  async invoke(
    invocation: FrameworkInvocation,
    worktreePath: string,
    controls?: AgentInvocationOptions,
  ): Promise<FrameworkResult> {
    const agentName = requireAgentName(invocation.agent);
    const scenario = this.catalog.get(agentName);
    const isolation = (invocation as AamfFrameworkInvocation).isolation;
    if (isolation?.enforced && !this.nativeConfinement) {
      assertBackendIsolationEnforceable({
        backendName: 'claude',
        policy: isolation,
        shellToolsEnabled: scenario.capabilities.includes('execute'),
      });
    }
    const builtInTools = getClaudeBuiltInTools(scenario.capabilities);
    const mcpServers = getAuthorizedMcpServers(scenario.capabilities, invocation.mcpServers);
    const slimLore = isPhase4SlimLoreInvocation(agentName, invocation.phase);
    const disallowedLoreTools = slimLore
      ? Object.keys(mcpServers ?? {}).flatMap(name =>
          PHASE4_EXCLUDED_LORE_TOOLS.map(tool => `mcp__${name}__${tool}`),
        )
      : [];
    const allowedTools = [
      ...builtInTools,
      ...Object.keys(mcpServers ?? {}).map(name => `mcp__${name}__*`),
    ];

    const { systemPrompt, prompt } = assembleScenarioInvocation(scenario, invocation, worktreePath);
    const enrichedInvocation: FrameworkInvocation = {
      ...invocation,
      systemPrompt,
      prompt,
      builtInTools,
      allowedTools,
      disallowedTools: [...CLAUDE_DELEGATION_TOOLS, ...disallowedLoreTools],
      mcpServers,
      strictMcpConfig: Boolean(this.nativeConfinement || mcpServers),
    };

    if (this.nativeConfinement) {
      return withNativeAgentCli(this.nativeConfinement, {
        backend: 'claude', agent: agentName, workItemId: invocation.workItemId, canWrite: scenario.capabilities.includes('write'), cwd: worktreePath,
        contextPath: invocation.contextPath, outputPath: invocation.outputPath, isolation, mcpServers, signal: controls?.signal,
      }, this.config.agent.claude?.cliCommand ?? 'claude', this.config.environment.extraPath, async cliCommand => {
        if (isolation) assertBackendIsolationEnforceable({
          backendName: 'claude', policy: isolation, shellToolsEnabled: scenario.capabilities.includes('execute'), sandboxWrapped: true,
        });
        const backend = new FrameworkClaudeBackend({
          ...this.config, agent: { ...this.config.agent, claude: { ...this.config.agent.claude, cliCommand } },
        }, this.logger);
        await backend.init();
        return backend.invoke(enrichedInvocation, worktreePath, controls);
      });
    }
    return this.inner.invoke(enrichedInvocation, worktreePath, controls);
  }
}
