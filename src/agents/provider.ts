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
  formatAgentEvent,
  type AgentAdapter,
  type AgentLogSink,
  type AgentResponse,
  type LoggerLike,
  type RateLimitGate,
  type ToolPolicy,
} from '@cadre-dev/framework/agent';
import { Sandbox, type SandboxExecutor, type TimeoutPolicy } from '@cadre-dev/framework/sandbox';
import type { ModelRoute, Spec } from '../config.ts';
import type { AgentAssignment, DispatchEnvironment } from '../contracts.ts';
import { cacheEnvironment, language, sharedCacheEnvironment } from '../languages/index.ts';
import { makeWritableRecursive } from '../platform.ts';
import type { BuiltPrompt } from './prompt.ts';
import { ROLES } from './roles.ts';

export type PhysicalInvocationEvent =
  | { readonly phase: 'before' }
  | { readonly phase: 'after'; readonly fallback?: { readonly message: string } };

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

function buildToolPolicy(
  runtime: Exclude<Spec['agents']['runtime'], 'replay'>,
  grants: { readonly write: boolean; readonly shell: boolean },
  hasRetrieval: boolean,
): ToolPolicy {
  if (runtime === 'claude-code') {
    const tools = ['Read', 'Grep', 'Glob', ...(grants.write ? ['Write', 'Edit'] : []), ...(grants.shell ? ['Bash'] : [])];
    return {
      shell: grants.shell,
      write: grants.write,
      delegate: false,
      allow: [...tools, ...(hasRetrieval ? ['mcp__lore__*'] : [])],
    };
  }
  if (runtime === 'copilot') {
    return {
      shell: grants.shell,
      write: grants.write,
      delegate: false,
      allow: ['read', ...(grants.write ? ['write'] : []), ...(grants.shell ? ['shell'] : []), ...(hasRetrieval ? ['lore'] : [])],
    };
  }
  return { shell: grants.shell, write: grants.write, delegate: false };
}

export function createRuntimeLauncher(spec: Spec, rateLimitGate: RateLimitGate, logger: LoggerLike) {
  const { agents, stateDir } = spec;
  const { runtime, cliCommand, extraArgs, env: agentEnv, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  if (runtime === 'replay') throw new Error('Cannot create CLI launcher for replay runtime');
  const adapterPack = language(spec, spec.target.language);
  const hasCache = Object.keys(adapterPack.env.cache).length > 0;
  const hasSharedCache = Object.keys(adapterPack.env.sharedCache).length > 0;
  const inlineSystem = runtime !== 'claude-code';
  const baseLogSink = new FileAgentLogSink(join(stateDir, '.aamf-agent-logs'));

  const copilotByContext = new Map<string, AgentAdapter>();
  const fixedAdapter: AgentAdapter | undefined = runtime === 'claude-code'
    ? claude({ cliCommand, strictMcpConfig: true, structuredUsageOnly: true, timeoutMs, extraArgs })
    : runtime === 'deepseek'
      ? deepseek({
          cliCommand,
          approvalPolicy: 'never',
          permissionMode: 'workspace-write',
          structuredUsageOnly: true,
          extraArgs,
          timeoutMs,
        })
      : runtime === 'antigravity'
        ? antigravity({
            cliCommand,
            outputFormat: 'stream-json',
            useCliSandbox: false,
            dangerouslySkipPermissions: true,
            disableSlashCommands: true,
            noServer: true,
            extraArgs,
            structuredUsageOnly: true,
            timeoutMs,
          })
        : undefined;

  const getAdapter = (contextTier: string | undefined): AgentAdapter => {
    if (runtime === 'copilot') {
      const key = contextTier ?? '';
      let existing = copilotByContext.get(key);
      if (!existing) {
        existing = copilot({
          cliCommand,
          noCustomInstructions: true,
          disableBuiltinMcps: true,
          structuredUsageOnly: true,
          promptTransport: 'stdin',
          extraArgs,
          timeoutMs,
          ...(contextTier ? { contextTier } : {}),
        });
        copilotByContext.set(key, existing);
      }
      return existing;
    }
    return fixedAdapter!;
  };

  return async (
    assignment: AgentAssignment,
    built: BuiltPrompt,
    route: ModelRoute,
    env: DispatchEnvironment,
    onInvocation: (event: PhysicalInvocationEvent) => void | Promise<void>,
    inputRoot?: string,
    logInvocationId?: string,
  ): Promise<AgentResponse> => {
    const { cwd, sourceRoot, signal, retrieval } = env;
    const grants = ROLES[assignment.role].grants;
    const readableRoots = [sourceRoot, ...(inputRoot ? [inputRoot] : []), ...(retrieval?.readable ?? [])];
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
      const mcpServers = retrieval
        ? { lore: { transport: 'stdio' as const, command: retrieval.command, args: [...retrieval.args] } }
        : undefined;
      const sandbox = new Sandbox({
        mode: 'auto',
        scratchBaseDir: join(stateDir, 'sandbox'),
        protectedRoots: {
          readOnlyRoots: readableRoots,
          defaultDenyParentRoots: [stateDir],
          deniedWriteRoots: [spec.target.path],
        },
      });
      await ensureConfinement(sandbox, stateDir);

      let physicalAttempt = 0;
      const executor: SandboxExecutor = {
        confined: sandbox.confined,
        mechanism: sandbox.mechanism,
        verify: () => sandbox.verify(),
        checkHealth: () => sandbox.checkHealth(),
        async exec(req) {
          if (physicalAttempt > 0) {
            await onInvocation({ phase: 'after', fallback: { message: 'Copilot CLI rejected --usage-output-file' } });
          }
          physicalAttempt += 1;
          await onInvocation({ phase: 'before' });
          return sandbox.exec(req);
        },
      };

      const logSink: AgentLogSink = {
        async start(generatedId, adapterName, request) {
          const handle = await baseLogSink.start(logInvocationId ?? generatedId, adapterName, request);
          let wrote = false;
          return {
            onEvent(event) {
              if (formatAgentEvent(event)) wrote = true;
              handle.onEvent(event);
            },
            async finish(response, error) {
              if (!wrote && response?.text) handle.onEvent({ type: 'text', text: response.text });
              await handle.finish(response, error);
            },
          };
        },
      };

      const agentAdapter = getAdapter(route.context ?? undefined);
      const runner = new AgentRunner({
        adapters: { [agentAdapter.name]: agentAdapter },
        defaultAdapter: agentAdapter.name,
        sandbox: executor,
        rateLimitGate,
        logSink,
        logger,
      });
      await runner.init();
      signal.throwIfAborted();

      const promptText = inlineSystem ? `${built.system}\n\n${built.prompt}` : built.prompt;
      const timeout: TimeoutPolicy = {
        totalMs: timeoutMs,
        ...(inactivityTimeoutMs !== undefined ? { inactivityMs: inactivityTimeoutMs } : {}),
        ...(progressTimeoutMs !== undefined ? { progressMs: progressTimeoutMs } : {}),
      };
      return await runner.run({
        prompt: promptText,
        ...(inlineSystem ? {} : { systemPrompt: built.system }),
        cwd,
        ...(route.model ? { model: route.model } : {}),
        ...(route.effort ? { effort: route.effort } : {}),
        tools: buildToolPolicy(runtime, grants, Boolean(retrieval)),
        ...(mcpServers ? { mcpServers } : {}),
        filesystem: { writableRoots, readableRoots },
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function copilotTerminal(rawStdout: string): string {
  let lastMessage: string | undefined;
  let resultExitCode: number | undefined;
  let sawResult = false;
  for (const line of rawStdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new ProviderFailure('Incomplete agent terminal result');
    }
    if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
      throw new ProviderFailure('Incomplete agent terminal result');
    }
    const type = parsed['type'];
    if (type === 'error' || type === 'session.error') {
      throw new ProviderFailure('Incomplete agent terminal result');
    }
    if (type === 'assistant.message') {
      const data = parsed['data'];
      if (isRecord(data) && typeof data['content'] === 'string') {
        lastMessage = data['content'];
      }
    } else if (type === 'result') {
      sawResult = true;
      const data = parsed['data'];
      if (typeof parsed['exitCode'] === 'number') {
        resultExitCode = parsed['exitCode'];
      } else if (isRecord(data) && typeof data['exitCode'] === 'number') {
        resultExitCode = data['exitCode'];
      }
    }
  }
  if (!sawResult || (resultExitCode !== undefined && resultExitCode !== 0) || lastMessage === undefined) {
    throw new ProviderFailure('Incomplete agent terminal result');
  }
  return lastMessage;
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
  if (response.adapter === 'copilot' && response.rawStdout !== undefined) {
    return copilotTerminal(response.rawStdout);
  }
  if (!response.text) throw new ProviderFailure('Incomplete agent terminal result');
  return response.text;
}
