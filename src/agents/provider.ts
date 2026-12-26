import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  AgentLauncher,
  createJsonlProgressTracker,
  getAgentBackendDescriptor,
  SandboxService,
  type AgentInvocationOptions,
  type AgentResult,
  type LoggerLike,
  type RateLimitGate,
} from '@cadre-dev/framework/runtime';
import type { ModelRoute, Spec } from '../config.ts';
import type { AgentAssignment, DispatchEnvironment } from '../contracts.ts';
import { cacheEnvironment, language, sharedCacheEnvironment } from '../languages/index.ts';
import { makeWritableRecursive } from '../platform.ts';
import type { BuiltPrompt } from './prompt.ts';
import { ROLES } from './roles.ts';

export class ProviderFailure extends Error {}
export class TransportFailure extends ProviderFailure {}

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

const backendByRuntime = {
  copilot: 'copilot',
  'claude-code': 'claude',
  deepseek: 'deepseek',
  antigravity: 'antigravity',
} as const;

const inlineSystemRuntimes = new Set<string>(['deepseek', 'antigravity']);
const verifiedConfinement = new Map<string, Promise<void>>();

function ensureConfinement(sandbox: SandboxService, stateDir: string): Promise<void> {
  const key = resolve(stateDir);
  let check = verifiedConfinement.get(key);
  if (!check) {
    check = sandbox.verifyConfinement().then(result => {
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

export function progressTrackerFor(backend: string, progressTimeoutMs?: number) {
  if (!progressTimeoutMs) return undefined;
  const predicate = getAgentBackendDescriptor(backend)?.isProgressEvent;
  return predicate ? createJsonlProgressTracker(predicate) : undefined;
}

export function createRuntimeLauncher(spec: Spec, rateLimitGate: RateLimitGate, logger: LoggerLike) {
  const { agents, stateDir } = spec;
  const { runtime, cliCommand, extraArgs, env: agentEnv, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  if (runtime === 'replay') throw new Error('Cannot create CLI launcher for replay runtime');
  const backend = backendByRuntime[runtime];
  const adapter = language(spec, spec.target.language);
  const hasCache = Object.keys(adapter.env.cache).length > 0;
  const hasSharedCache = Object.keys(adapter.env.sharedCache).length > 0;
  const inlineSystem = inlineSystemRuntimes.has(runtime);

  const launcher = new AgentLauncher({
    agent: {
      backend,
      timeout: timeoutMs,
      copilot: { cliCommand, noCustomInstructions: true, disableBuiltinMcps: true, structuredUsageOnly: true },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
      deepseek: {
        cliCommand,
        agentDir: join(stateDir, '.aamf-agent-instructions'),
        approvalPolicy: 'never',
        permissionMode: 'workspace-write',
        structuredUsageOnly: true,
        extraArgs,
      },
      antigravity: {
        cliCommand,
        agentDir: join(stateDir, '.aamf-agent-instructions'),
        outputFormat: 'stream-json',
        sandbox: false,
        dangerouslySkipPermissions: true,
        disableSlashCommands: true,
        noServer: true,
        extraArgs,
        structuredUsageOnly: true,
      },
    },
    environment: { extraPath: [] },
  }, logger, { rateLimitGate, agentLogDir: join(stateDir, '.aamf-agent-logs') });

  return async (
    assignment: AgentAssignment,
    built: BuiltPrompt,
    route: ModelRoute,
    env: DispatchEnvironment,
    onInvocation: NonNullable<AgentInvocationOptions['onInvocation']>,
    inputRoot?: string,
    logInvocationId?: string,
  ): Promise<AgentResult> => {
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
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(adapter, sharedCacheRoot) : undefined;
    if (sharedCacheRoot && sharedCache) {
      await Promise.all(Object.values(sharedCache).map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
      writableRoots.push(sharedCacheRoot);
    }
    try {
      const mcpServers = retrieval ? { lore: { command: retrieval.command, args: [...retrieval.args] } } : undefined;
      const sandbox = new SandboxService({
        confinementEnabled: true,
        scratchBaseDir: join(stateDir, 'sandbox'),
        extraAuthEnvKeys: ['DEEPSEEK_API_KEY'],
        protectedRoots: {
          readOnlyRoots: readableRoots,
          defaultDenyParentRoots: [stateDir],
          deniedWriteRoots: [spec.target.path],
        },
      });
      await ensureConfinement(sandbox, stateDir);
      await launcher.init();
      signal.throwIfAborted();
      const tools = ['Read', 'Grep', 'Glob', ...(grants.write ? ['Write', 'Edit'] : []), ...(grants.shell ? ['Bash'] : [])];
      const promptText = inlineSystem ? `${built.system}\n\n${built.prompt}` : built.prompt;
      return await launcher.launchAgent({
        agent: assignment.role,
        workItemId: assignment.workId,
        phase: 0,
        contextPath: '',
        outputPath: '',
        systemPrompt: inlineSystem ? undefined : built.system,
        promptSeparator: '',
        prompt: promptText,
        modelOverride: route.model,
        effort: route.effort,
        addDirs: readableRoots,
        mcpServers,
        copilot: {
          promptTransport: 'stdin',
          context: route.context ?? undefined,
          availableTools: ['view', 'grep', 'glob', ...(grants.write ? ['edit', 'create'] : []), ...(grants.shell ? ['bash'] : [])],
          allowTools: ['read', ...(grants.write ? ['write'] : []), ...(grants.shell ? ['shell'] : []), ...(retrieval ? ['lore'] : [])],
        },
        builtInTools: tools,
        allowedTools: [...tools, ...(retrieval ? ['mcp__lore__*'] : [])],
        excludedTools: ['task'],
        denyTools: [...(grants.shell ? [] : ['shell']), ...(grants.write ? [] : ['write'])],
      }, cwd, {
        signal,
        inactivityTimeoutMs,
        progressTimeoutMs,
        onInvocation,
        logInvocationId,
        logMeta: {
          stage: assignment.job,
          role: assignment.role,
          model: route.model ?? `${runtime}:default`,
          attempt: assignment.attempt,
          taskId: assignment.workId,
        },
        isProgressChunk: progressTrackerFor(backend, progressTimeoutMs),
        sandbox,
        writableRoots,
        readableRoots,
        env: {
          ...agentEnv,
          AAMF_SOURCE_PATH: sourceRoot,
          AAMF_INPUT_PATH: inputRoot,
          ...(cacheRoot ? cacheEnvironment(adapter, cacheRoot) : {}),
          ...sharedCache,
          ...(grants.shell && spec.checks.offline ? adapter.env.offline : {}),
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

export function extractTerminalContent(response: AgentResult): string {
  if (response.cancelled) throw new ProviderFailure('Agent invocation cancelled');
  if (response.timedOut) throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})`);
  if (!response.success || response.exitCode !== 0) {
    if (response.failureKind) throw new TransportFailure(`Agent ${response.failureKind} failure`);
    throw new ProviderFailure(`Agent invocation failed (exit ${response.exitCode})`);
  }
  if (response.terminal?.status !== 'complete') {
    throw new ProviderFailure('Incomplete agent terminal result');
  }
  return response.terminal.content;
}
