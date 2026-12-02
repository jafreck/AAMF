import type {
  AgentInvocationOptions,
  BackendRuntimeConfig,
  BackendLoggerLike,
  AgentBackend,
  AgentInvocation as FrameworkInvocation,
  AgentResult as FrameworkResult,
} from '@cadre-dev/framework/runtime';
import type { AgentResult, ScenarioCapability } from '../agents/types.js';
import type { ScenarioPromptCatalog } from '../agents/prompt-catalog.js';
import { extractTokenUsageFields } from './output-artifact-tracker.js';
import {
  buildScenarioInvocationRequest,
  getAuthorizedMcpServers,
  requireAgentName,
  runBackendInvocation,
} from './copilot-backend.js';

const CLAUDE_DELEGATION_TOOLS = ['Task', 'TaskOutput', 'Agent'] as const;

export interface ClaudeJsonEnvelope {
  textContent: string;
  tokenUsage: AgentResult['tokenUsage'];
  isError: boolean;
  error?: string;
}

function extractClaudeText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractClaudeText).filter(Boolean).join('');
  if (!value || typeof value !== 'object') return '';

  const record = value as Record<string, unknown>;
  if (typeof record.text === 'string') return record.text;
  if (typeof record.content === 'string') return record.content;
  if (Array.isArray(record.content)) return extractClaudeText(record.content);
  return '';
}

/** Unwrap Claude Code's JSON result while retaining stdout unchanged for logs. */
export function parseClaudeJsonEnvelope(stdout: string): ClaudeJsonEnvelope {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { textContent: stdout, tokenUsage: null, isError: false };
    }

    const envelope = parsed as Record<string, unknown>;
    const textContent = typeof envelope.result === 'string'
      ? envelope.result
      : extractClaudeText(envelope.message ?? envelope.content);
    const usage = envelope.usage && typeof envelope.usage === 'object'
      ? envelope.usage as Record<string, unknown>
      : undefined;
    const tokenUsage = extractTokenUsageFields(usage) ?? null;
    const isError = envelope.is_error === true || envelope.subtype === 'error';
    const error = isError
      ? (typeof envelope.error === 'string'
          ? envelope.error
          : typeof envelope.result === 'string'
            ? envelope.result
            : 'Claude Code returned an error result')
      : undefined;
    return { textContent: textContent || stdout, tokenUsage, isError, error };
  } catch {
    return { textContent: stdout, tokenUsage: null, isError: false };
  }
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

/** Claude Code backend with appended-system instructions and JSON envelopes. */
export class AamfClaudeBackend implements AgentBackend {
  readonly name = 'claude';
  private readonly cliCommand: string;
  private readonly defaultTimeout: number;
  private readonly defaultModel: string | undefined;
  private readonly extraPath: string[];

  constructor(
    config: BackendRuntimeConfig,
    private readonly logger: BackendLoggerLike,
    private readonly catalog: ScenarioPromptCatalog,
  ) {
    const options = config.agent.claude as Record<string, unknown> | undefined;
    this.cliCommand = (typeof options?.cliCommand === 'string' && options.cliCommand.trim()) || 'claude';
    this.defaultTimeout = config.agent.timeout ?? 120_000;
    this.defaultModel = config.agent.model;
    this.extraPath = config.environment.extraPath ?? [];
  }

  async init(): Promise<void> {
    this.logger.debug(`AamfClaudeBackend initialized (cli: ${this.cliCommand}, promptDelivery: appended-system, outputFormat: json)`);
  }

  async invoke(
    invocation: FrameworkInvocation,
    worktreePath: string,
    controls?: AgentInvocationOptions,
  ): Promise<FrameworkResult> {
    const scenario = this.catalog.get(requireAgentName(invocation.agent));
    const builtInTools = getClaudeBuiltInTools(scenario.capabilities);
    const mcpServers = getAuthorizedMcpServers(scenario.capabilities, invocation.mcpServers);
    const allowedTools = [
      ...builtInTools,
      ...Object.keys(mcpServers ?? {}).map(name => `mcp__${name}__*`),
    ];
    const args: string[] = [
      '-p', buildScenarioInvocationRequest(invocation, worktreePath),
      '--append-system-prompt', scenario.instructions,
      '--output-format', 'json',
      '--tools', builtInTools.join(','),
      '--allowedTools', allowedTools.join(','),
      '--disallowedTools', CLAUDE_DELEGATION_TOOLS.join(','),
    ];
    const model = invocation.modelOverride ?? this.defaultModel;
    if (model) args.push('--model', model);
    if (mcpServers) {
      args.push('--mcp-config', JSON.stringify({ mcpServers }));
      args.push('--strict-mcp-config');
    }

    return runBackendInvocation({
      backendName: 'claude',
      cliCommand: this.cliCommand,
      args,
      invocation,
      worktreePath,
      timeout: invocation.timeout ?? this.defaultTimeout,
      extraPath: this.extraPath,
      logger: this.logger,
      model,
      controls,
      detectBackendError: result => {
        const envelope = parseClaudeJsonEnvelope(result.stdout);
        return envelope.isError ? envelope.error : undefined;
      },
      extractTokenUsage: stdout => parseClaudeJsonEnvelope(stdout).tokenUsage,
    });
  }
}
