import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AgentRunner,
  antigravity,
  claude,
  copilot,
  deepseek,
  FileAgentLogSink,
  type AgentAdapter,
  type AgentResponse,
  type LoggerLike,
  type McpServerSpec,
  type PhysicalExecMiddleware,
  type RateLimitGate,
  type ToolPolicy,
} from '@cadre-dev/framework/agent';
import { Sandbox } from '@cadre-dev/framework/sandbox';
import type { ModelRoute, Spec } from '../config.ts';
import type { AgentAssignment, DispatchEnvironment } from '../contracts.ts';
import { cacheEnvironment, language, sharedCacheEnvironment } from '../languages/index.ts';
import { makeWritableRecursive, verifyConfinement } from '../platform.ts';
import type { BuiltPrompt } from './prompt.ts';
import { ROLES, type RoleGrants } from './roles.ts';

export type CliRuntime = Exclude<Spec['agents']['runtime'], 'replay'>;

export class ProviderFailure extends Error {}
export class TransportFailure extends ProviderFailure {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

export function createEventLogger(logDir: string): LoggerLike {
  let ready = false;
  function write(level: 'debug' | 'info' | 'warn' | 'error', message: string, context?: Record<string, unknown>) {
    if (!ready) {
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      ready = true;
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), level, message, ...(context ? { context } : {}) });
    appendFileSync(join(logDir, 'events.jsonl'), `${line}\n`, { mode: 0o600 });
  }
  return {
    debug: (message, context) => write('debug', message, context),
    info: (message, context) => write('info', message, context),
    warn: (message, context) => write('warn', message, context),
    error: (message, context) => write('error', message, context),
  };
}

interface RuntimeDescriptor {
  readonly defaultCli: string;
  readonly perWriteModeAdapter: boolean;
  readonly createAdapter: (agents: Spec['agents'], grants: RoleGrants) => AgentAdapter;
  readonly buildOptions: (
    grants: RoleGrants,
    mcpNames: readonly string[],
    contextTier?: string | null,
  ) => { readonly tools: ToolPolicy; readonly providerOptions?: Readonly<Record<string, unknown>> };
}

function commonAdapterOptions(agents: Spec['agents']) {
  return {
    cliCommand: agents.cliCommand,
    structuredUsageOnly: true,
    timeoutMs: agents.timeoutMs,
    extraArgs: agents.extraArgs,
  };
}

function baseToolPolicy(grants: RoleGrants): ToolPolicy {
  return { shell: grants.shell, write: grants.write, delegate: false };
}

const RUNTIMES: Record<CliRuntime, RuntimeDescriptor> = {
  'claude-code': {
    defaultCli: 'claude',
    perWriteModeAdapter: false,
    createAdapter: agents => claude({ ...commonAdapterOptions(agents), strictMcpConfig: true }),
    buildOptions: (grants, mcpNames) => {
      const builtInTools = [
        'Read',
        'Grep',
        'Glob',
        ...(grants.write ? ['Write', 'Edit'] : []),
        ...(grants.shell ? ['Bash'] : []),
      ];
      return {
        tools: { ...baseToolPolicy(grants), allow: [...builtInTools, ...mcpNames.map(name => `mcp__${name}__*`)] },
        providerOptions: { builtInTools },
      };
    },
  },
  copilot: {
    defaultCli: 'copilot',
    perWriteModeAdapter: false,
    createAdapter: agents => copilot({
      ...commonAdapterOptions(agents),
      noCustomInstructions: true,
      disableBuiltinMcps: true,
      promptTransport: 'stdin',
    }),
    buildOptions: (grants, mcpNames, contextTier) => ({
      tools: {
        ...baseToolPolicy(grants),
        allow: [
          'read',
          ...(grants.write ? ['write'] : []),
          ...(grants.shell ? ['shell'] : []),
          ...mcpNames,
        ],
      },
      providerOptions: contextTier ? { contextTier } : undefined,
    }),
  },
  deepseek: {
    defaultCli: 'dsh',
    perWriteModeAdapter: true,
    createAdapter: (agents, grants) => deepseek({
      ...commonAdapterOptions(agents),
      approvalPolicy: 'never',
      permissionMode: grants.write ? 'workspace-write' : 'read-only',
    }),
    buildOptions: grants => ({ tools: baseToolPolicy(grants) }),
  },
  antigravity: {
    defaultCli: 'agy',
    perWriteModeAdapter: false,
    createAdapter: agents => antigravity({
      ...commonAdapterOptions(agents),
      outputFormat: 'stream-json',
      useCliSandbox: false,
      dangerouslySkipPermissions: true,
      disableSlashCommands: true,
      noServer: true,
    }),
    buildOptions: grants => ({ tools: baseToolPolicy(grants) }),
  },
};

export function defaultCliForRuntime(runtime: CliRuntime): string {
  return RUNTIMES[runtime].defaultCli;
}

export function createRuntimeLauncher(spec: Spec, rateLimitGate: RateLimitGate, logger: LoggerLike) {
  const { agents, stateDir } = spec;
  const { runtime, env: agentEnv, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  if (runtime === 'replay') throw new Error('Cannot create CLI launcher for replay runtime');
  const descriptor = RUNTIMES[runtime];
  const adapters = new Map<boolean, AgentAdapter>();
  const readyByAdapter = new WeakMap<AgentAdapter, Promise<void>>();
  const adapterPack = language(spec, spec.target.language);
  const hasCache = Object.keys(adapterPack.env.cache).length > 0;
  const hasSharedCache = Object.keys(adapterPack.env.sharedCache).length > 0;
  const logSink = new FileAgentLogSink(join(stateDir, '.raa-agent-logs'));
  const sandbox = new Sandbox({
    mode: 'auto',
    scratchBaseDir: join(stateDir, 'sandbox'),
    protectedRoots: {
      defaultDenyParentRoots: [stateDir],
      deniedWriteRoots: [spec.target.path, spec.source.path],
    },
  });

  function adapterFor(grants: RoleGrants): AgentAdapter {
    const key = descriptor.perWriteModeAdapter ? grants.write : true;
    let adapter = adapters.get(key);
    if (!adapter) {
      adapter = descriptor.createAdapter(agents, grants);
      adapters.set(key, adapter);
    }
    return adapter;
  }

  function ensureReady(adapter: AgentAdapter): Promise<void> {
    let ready = readyByAdapter.get(adapter);
    if (!ready) {
      ready = Promise.all([
        verifyConfinement(sandbox, stateDir),
        adapter.init?.(),
      ]).then(() => undefined, error => {
        readyByAdapter.delete(adapter);
        throw error;
      });
      readyByAdapter.set(adapter, ready);
    }
    return ready;
  }

  return async (
    assignment: AgentAssignment,
    built: BuiltPrompt,
    route: ModelRoute,
    env: DispatchEnvironment,
    wrapExec: PhysicalExecMiddleware,
    inputRoot?: string,
    invocationId?: string,
  ): Promise<AgentResponse> => {
    const { cwd, sourceRoot, signal, retrieval, verifyMcp, readableRoots, oracleLogDir } = env;
    const grants = ROLES[assignment.role].grants;
    const adapter = adapterFor(grants);
    const mcpServers: Record<string, McpServerSpec> = {};
    if (retrieval) {
      mcpServers.lore = { transport: 'stdio', command: retrieval.command, args: [...retrieval.args] };
    }
    if (verifyMcp) {
      mcpServers['raa-verify'] = { transport: 'http', url: verifyMcp.url, headers: verifyMcp.headers };
    }
    const mcpNames = Object.keys(mcpServers);
    const writableRoots = grants.write ? [cwd] : [];
    const extraReadableRoots = [...new Set([
      ...(retrieval?.readable ?? []),
      ...(readableRoots ?? []),
      ...(oracleLogDir ? [oracleLogDir] : []),
    ])];
    const cacheRoot = grants.shell && hasCache ? join(stateDir, 'sandbox', `agent-cache-${randomUUID()}`) : undefined;
    if (cacheRoot) {
      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      writableRoots.push(cacheRoot);
    }
    const sharedCacheRoot = grants.shell && !spec.checks.offline && hasSharedCache
      ? join(stateDir, 'sandbox', 'shared-cache')
      : undefined;
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(adapterPack, sharedCacheRoot) : undefined;
    if (sharedCacheRoot && sharedCache) {
      await Promise.all(Object.values(sharedCache).map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
      writableRoots.push(sharedCacheRoot);
    }
    try {
      await ensureReady(adapter);
      signal.throwIfAborted();

      const runner = new AgentRunner({
        adapters: { [adapter.name]: adapter },
        sandbox,
        rateLimitGate,
        logSink,
        wrapExec,
        logger,
      });
      return await runner.run({
        invocationId,
        prompt: built.prompt,
        systemPrompt: built.system,
        cwd,
        model: route.model,
        effort: route.effort,
        ...descriptor.buildOptions(grants, mcpNames, route.context),
        mcpServers: mcpNames.length ? mcpServers : undefined,
        filesystem: {
          writableRoots,
          addDirs: [sourceRoot, ...(inputRoot ? [inputRoot] : []), ...(readableRoots ?? []), ...(oracleLogDir && !readableRoots?.includes(oracleLogDir) ? [oracleLogDir] : [])],
          readableRoots: extraReadableRoots.length ? extraReadableRoots : undefined,
        },
        timeout: { totalMs: timeoutMs, inactivityMs: inactivityTimeoutMs, progressMs: progressTimeoutMs },
        signal,
        tags: {
          stage: assignment.job,
          role: assignment.role,
          model: route.model ?? `${runtime}:default`,
          attempt: String(assignment.attempt),
          taskId: assignment.workId,
        },
        env: {
          ...agentEnv,
          RAA_SOURCE_PATH: sourceRoot,
          RAA_INPUT_PATH: inputRoot,
          ...(oracleLogDir ? { RAA_ORACLE_LOG_DIR: oracleLogDir } : {}),
          ...(cacheRoot ? cacheEnvironment(adapterPack, cacheRoot) : {}),
          ...sharedCache,
          ...(grants.shell && spec.checks.offline ? adapterPack.env.offline : {}),
        },
      });
    } finally {
      if (cacheRoot) {
        try {
          await makeWritableRecursive(cacheRoot);
        } catch (error) {
          logger.warn('Failed to relax permissions before removing agent cache', {
            cacheRoot,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        try {
          await rm(cacheRoot, { recursive: true, force: true });
        } catch (error) {
          logger.warn('Failed to remove agent cache directory', {
            cacheRoot,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  };
}

export function extractTerminalContent(response: AgentResponse): string {
  const detail = response.error?.message?.trim();
  const suffix = detail ? `: ${detail}` : '';
  if (response.status === 'cancelled') throw new ProviderFailure(`Agent invocation cancelled${suffix}`);
  if (response.status === 'timed-out') {
    throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})${suffix}`);
  }
  if (!response.ok || response.exitCode !== 0) {
    const kind = response.error?.kind;
    if (kind === 'rate-limit' || kind === 'transport') {
      throw new TransportFailure(`Agent ${kind} failure${suffix}`, response.error?.retryAfterMs);
    }
    throw new ProviderFailure(`Agent invocation failed (exit ${response.exitCode})${suffix}`);
  }
  if (!response.text || !response.text.trim()) throw new ProviderFailure('Incomplete agent terminal result');
  return response.text;
}
