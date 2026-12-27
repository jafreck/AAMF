import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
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
  type PhysicalExecMiddleware,
  type RateLimitGate,
  type ToolPolicy,
} from '@cadre-dev/framework/agent';
import { Sandbox, type TimeoutPolicy } from '@cadre-dev/framework/sandbox';
import type { ModelRoute, Spec } from '../config.ts';
import type { AgentAssignment, DispatchEnvironment } from '../contracts.ts';
import { cacheEnvironment, language, sharedCacheEnvironment } from '../languages/index.ts';
import { makeWritableRecursive } from '../platform.ts';
import type { BuiltPrompt } from './prompt.ts';
import { ROLES } from './roles.ts';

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

const verifiedConfinement = new Map<string, Promise<void>>();

function ensureConfinement(sandbox: Sandbox, stateDir: string): Promise<void> {
  const key = resolve(stateDir);
  let check = verifiedConfinement.get(key);
  if (!check) {
    check = sandbox.verify().then(result => {
      if (!result.confined || !result.ok) {
        verifiedConfinement.delete(key);
        throw new Error('OS confinement is required');
      }
    }, error => {
      verifiedConfinement.delete(key);
      throw error;
    });
    verifiedConfinement.set(key, check);
  }
  return check;
}

function createAdapter(spec: Spec): AgentAdapter {
  const { runtime, cliCommand, extraArgs, timeoutMs } = spec.agents;
  if (runtime === 'claude-code') {
    return claude({ cliCommand, strictMcpConfig: true, structuredUsageOnly: true, timeoutMs, extraArgs });
  }
  if (runtime === 'copilot') {
    return copilot({
      cliCommand,
      noCustomInstructions: true,
      disableBuiltinMcps: true,
      structuredUsageOnly: true,
      promptTransport: 'stdin',
      extraArgs,
      timeoutMs,
    });
  }
  if (runtime === 'deepseek') {
    return deepseek({
      cliCommand,
      approvalPolicy: 'never',
      permissionMode: 'workspace-write',
      structuredUsageOnly: true,
      extraArgs,
      timeoutMs,
    });
  }
  if (runtime === 'antigravity') {
    return antigravity({
      cliCommand,
      outputFormat: 'stream-json',
      useCliSandbox: false,
      dangerouslySkipPermissions: true,
      disableSlashCommands: true,
      noServer: true,
      extraArgs,
      structuredUsageOnly: true,
      timeoutMs,
    });
  }
  throw new Error('Cannot create CLI launcher for replay runtime');
}

function buildRuntimeOptions(
  runtime: Exclude<Spec['agents']['runtime'], 'replay'>,
  grants: { readonly write: boolean; readonly shell: boolean },
  hasRetrieval: boolean,
  contextTier?: string | null,
): { readonly tools: ToolPolicy; readonly providerOptions?: Readonly<Record<string, unknown>> } {
  const base: ToolPolicy = { shell: grants.shell, write: grants.write, delegate: false };
  if (runtime === 'claude-code') {
    const builtInTools = ['Read', 'Grep', 'Glob', ...(grants.write ? ['Write', 'Edit'] : []), ...(grants.shell ? ['Bash'] : [])];
    return {
      tools: { ...base, allow: [...builtInTools, ...(hasRetrieval ? ['mcp__lore__*'] : [])] },
      providerOptions: { builtInTools },
    };
  }
  if (runtime === 'copilot') {
    return {
      tools: {
        ...base,
        allow: ['read', ...(grants.write ? ['write'] : []), ...(grants.shell ? ['shell'] : []), ...(hasRetrieval ? ['lore'] : [])],
      },
      ...(contextTier ? { providerOptions: { contextTier } } : {}),
    };
  }
  return { tools: base };
}

export function createRuntimeLauncher(spec: Spec, rateLimitGate: RateLimitGate, logger: LoggerLike) {
  const { agents, stateDir } = spec;
  const { runtime, env: agentEnv, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  if (runtime === 'replay') throw new Error('Cannot create CLI launcher for replay runtime');
  const adapter = createAdapter(spec);
  const adapterPack = language(spec, spec.target.language);
  const hasCache = Object.keys(adapterPack.env.cache).length > 0;
  const hasSharedCache = Object.keys(adapterPack.env.sharedCache).length > 0;
  const inlineSystem = runtime !== 'claude-code';
  const logSink = new FileAgentLogSink(join(stateDir, '.aamf-agent-logs'));
  const sandbox = new Sandbox({
    mode: 'auto',
    scratchBaseDir: join(stateDir, 'sandbox'),
    protectedRoots: {
      readOnlyRoots: [spec.source.path],
      defaultDenyParentRoots: [stateDir],
      deniedWriteRoots: [spec.target.path],
    },
  });
  let ready: Promise<void> | undefined;
  const ensureReady = () => (ready ??= Promise.all([
    ensureConfinement(sandbox, stateDir),
    adapter.init?.(),
  ]).then(() => undefined, error => {
    ready = undefined;
    throw error;
  }));

  return async (
    assignment: AgentAssignment,
    built: BuiltPrompt,
    route: ModelRoute,
    env: DispatchEnvironment,
    wrapExec: PhysicalExecMiddleware,
    inputRoot?: string,
    invocationId?: string,
  ): Promise<AgentResponse> => {
    const { cwd, sourceRoot, signal, retrieval } = env;
    const grants = ROLES[assignment.role].grants;
    const addDirs = [sourceRoot, ...(inputRoot ? [inputRoot] : [])];
    const readableRoots = retrieval?.readable;
    const writableRoots = grants.write ? [cwd] : [];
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
      await ensureReady();
      signal.throwIfAborted();

      const mcpServers = retrieval
        ? { lore: { transport: 'stdio' as const, command: retrieval.command, args: [...retrieval.args] } }
        : undefined;
      const { tools, providerOptions } = buildRuntimeOptions(runtime, grants, Boolean(retrieval), route.context);
      const runner = new AgentRunner({
        adapters: { [adapter.name]: adapter },
        sandbox,
        rateLimitGate,
        logSink,
        wrapExec,
        logger,
      });

      const promptText = inlineSystem ? `${built.system}\n\n${built.prompt}` : built.prompt;
      const timeout: TimeoutPolicy = {
        totalMs: timeoutMs,
        ...(inactivityTimeoutMs !== undefined ? { inactivityMs: inactivityTimeoutMs } : {}),
        ...(progressTimeoutMs !== undefined ? { progressMs: progressTimeoutMs } : {}),
      };
      return await runner.run({
        ...(invocationId ? { invocationId } : {}),
        prompt: promptText,
        ...(inlineSystem ? {} : { systemPrompt: built.system }),
        cwd,
        ...(route.model ? { model: route.model } : {}),
        ...(route.effort ? { effort: route.effort } : {}),
        tools,
        ...(providerOptions ? { providerOptions } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        filesystem: {
          writableRoots,
          addDirs,
          ...(readableRoots?.length ? { readableRoots } : {}),
        },
        timeout,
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
          AAMF_SOURCE_PATH: sourceRoot,
          AAMF_INPUT_PATH: inputRoot,
          ...(cacheRoot ? cacheEnvironment(adapterPack, cacheRoot) : {}),
          ...sharedCache,
          ...(grants.shell && spec.checks.offline ? adapterPack.env.offline : {}),
        },
      });
    } finally {
      if (cacheRoot) {
        await makeWritableRecursive(cacheRoot);
        await rm(cacheRoot, { recursive: true, force: true });
      }
    }
  };
}

export function extractTerminalContent(response: AgentResponse): string {
  if (response.status === 'cancelled') throw new ProviderFailure('Agent invocation cancelled');
  if (response.status === 'timed-out') throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})`);
  if (!response.ok || response.exitCode !== 0) {
    const kind = response.error?.kind;
    if (kind === 'rate-limit' || kind === 'transport') {
      throw new TransportFailure(`Agent ${kind} failure`, response.error?.retryAfterMs);
    }
    throw new ProviderFailure(`Agent invocation failed (exit ${response.exitCode})`);
  }
  if (!response.text) throw new ProviderFailure('Incomplete agent terminal result');
  return response.text;
}
