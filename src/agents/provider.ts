import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { AgentLauncher, createCopilotProgressTracker, SandboxService, type AgentInvocationOptions,
  type AgentResult, type LoggerLike, type RateLimitGate } from '@cadre-dev/framework/runtime';
import type { DispatchEnvironment } from '../contracts.ts';
import { cacheEnvironment, language, sharedCacheEnvironment } from '../languages/index.ts';
import { makeWritableRecursive } from '../platform.ts';
import type { Spec } from '../spec.ts';
import { sha256 } from './prompt-assembler.ts';
import type { Request } from './roles.ts';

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
export class ProviderFailure extends Error {}
export class TransportFailure extends ProviderFailure {}

export function transportHash(runtime: Spec['agents']['runtime'], system: string, prompt: string) {
  return sha256(runtime === 'claude-code' ? JSON.stringify([system, prompt]) : system + prompt);
}

async function entry(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writableDirectory(cwd: string, path: string) {
  let directory = cwd;
  for (const part of path.split('/').filter(part => part && part !== '.')) {
    directory = join(directory, part);
    const found = await entry(directory);
    if (found && !found.isDirectory()) throw new Error(`Invalid writable directory: ${directory}`);
    if (!found) await mkdir(directory);
  }
  return directory;
}

async function writableRoots(cwd: string, work: Request['work']) {
  const roots = new Set<string>();
  for (const path of work.ownedPaths ?? work.scope) {
    if (path === '.') return [cwd];
    const location = join(cwd, path);
    const found = await entry(location);
    const directory = found?.isDirectory() || work.scope.some(child => child.startsWith(`${path}/`));
    const parent = directory ? path : dirname(path);
    roots.add(await writableDirectory(cwd, parent));
  }
  return [...roots].sort((a, b) => a.length - b.length)
    .filter((root, index, sorted) => !sorted.slice(0, index).some(parent => root.startsWith(`${parent}${sep}`)));
}

const verifiedConfinement = new Map<string, Promise<void>>();

function ensureConfinement(sandbox: SandboxService, enabled: boolean, stateDir: string) {
  if (!enabled) return Promise.resolve();
  const key = resolve(stateDir);
  let check = verifiedConfinement.get(key);
  if (!check) {
    check = sandbox.verifyConfinement().then(() => undefined, error => {
      verifiedConfinement.delete(key);
      throw error;
    });
    verifiedConfinement.set(key, check);
  }
  return check;
}

export function provider(spec: Spec, rateLimitGate: RateLimitGate, logger: LoggerLike) {
  const { agents, pipeline } = spec;
  const { runtime, cliCommand, timeoutMs, inactivityTimeoutMs, progressTimeoutMs, deepseek, antigravity } = agents;
  const backend = runtime === 'copilot' ? 'copilot' : runtime === 'claude-code' ? 'claude'
    : runtime === 'antigravity' ? 'antigravity' : 'deepseek';
  const pack = language(spec, spec.target.language);
  const hasCacheEnv = Object.keys(pack.environment.cacheEnv).length > 0;
  const hasSharedCacheEnv = Object.keys(pack.environment.sharedCacheEnv).length > 0;
  const provider = deepseek.provider ?? (deepseek.auth === 'account' ? 'deepseek-account' : undefined);
  const dshHome = runtime === 'deepseek'
    ? deepseek.home ?? (deepseek.auth === 'account' ? join(homedir(), '.dsh') : undefined)
    : undefined;
  const dshPatch = dshHome ? join(pipeline.stateDir, '.aamf-deepseek', 'patch.json') : undefined;
  const dshExtraArgs = dshPatch ? [...deepseek.extraArgs, '--patch', dshPatch] : deepseek.extraArgs;
  const inlineSystem = runtime === 'deepseek' || runtime === 'antigravity';
  const launcher = new AgentLauncher({
    agent: {
      backend, timeout: timeoutMs,
      copilot: { cliCommand, noCustomInstructions: true, disableBuiltinMcps: true, structuredUsageOnly: true },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
      deepseek: {
        cliCommand, agentDir: join(pipeline.stateDir, '.aamf-agent-instructions'),
        approvalPolicy: 'never', permissionMode: deepseek.permissionMode ?? 'workspace-write', structuredUsageOnly: true,
        provider, profile: deepseek.profile, extraArgs: dshExtraArgs,
      },
      antigravity: {
        cliCommand, agentDir: join(pipeline.stateDir, '.aamf-agent-instructions'),
        outputFormat: antigravity.outputFormat ?? 'stream-json', mode: antigravity.mode,
        sandbox: antigravity.sandbox ?? false,
        dangerouslySkipPermissions: antigravity.dangerouslySkipPermissions ?? true,
        disableSlashCommands: antigravity.disableSlashCommands ?? true,
        noServer: antigravity.noServer ?? true,
        printTimeout: antigravity.printTimeout, extraArgs: antigravity.extraArgs,
        structuredUsageOnly: true,
      },
    },
    environment: { extraPath: [] },
  }, logger, { rateLimitGate, agentLogDir: join(pipeline.stateDir, '.aamf-agent-logs') });
  let patch: Promise<void> | undefined;

  return async (input: Request, env: DispatchEnvironment, onInvocation: NonNullable<AgentInvocationOptions['onInvocation']>,
    inputRoot?: string, logInvocationId?: string) => {
    const { cwd, sourceRoot, signal, retrieval } = env;
    const { route, readOnly, work, grants } = input;
    const readableRoots = [sourceRoot, ...(inputRoot ? [inputRoot] : []), ...(retrieval?.readable ?? [])];
    const sandboxReadableRoots = [
      ...readableRoots,
      ...(dshPatch ? [dirname(dshPatch)] : []),
      ...(grants.shell ? (pack.environment.toolReadableRoots?.() ?? []) : []),
    ];
    const roots = readOnly ? [] : await writableRoots(cwd, work);
    if (dshHome) roots.push(dshHome);
    const cacheRoot = grants.shell && hasCacheEnv ? join(pipeline.stateDir, 'sandbox', `agent-cache-${randomUUID()}`) : undefined;
    if (cacheRoot) {
      await mkdir(cacheRoot, { recursive: true, mode: 0o700 });
      roots.push(cacheRoot);
    }
    const sharedCacheRoot = grants.shell && !spec.verification.offlineVerify && hasSharedCacheEnv
      ? join(pipeline.stateDir, 'sandbox', 'shared-cache') : undefined;
    const sharedCache = sharedCacheRoot ? sharedCacheEnvironment(pack, sharedCacheRoot) : undefined;
    if (sharedCacheRoot && sharedCache) {
      await Promise.all(Object.values(sharedCache).map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
      roots.push(sharedCacheRoot);
    }
    try {
      const mcpServers = retrieval ? { lore: { command: retrieval.command, args: [...retrieval.args] } } : undefined;
      const sandbox = new SandboxService({
        confinementEnabled: pipeline.confinement.enabled,
        scratchBaseDir: join(pipeline.stateDir, 'sandbox'),
        extraAuthEnvKeys: ['DEEPSEEK_API_KEY'],
        protectedRoots: {
          readOnlyRoots: sandboxReadableRoots, defaultDenyParentRoots: [pipeline.stateDir],
          deniedWriteRoots: [spec.target.outputPath],
        },
      });
      await ensureConfinement(sandbox, pipeline.confinement.enabled, pipeline.stateDir);
      if (dshPatch) await (patch ??= (async () => {
        await mkdir(dirname(dshPatch), { recursive: true });
        await writeFile(dshPatch, JSON.stringify(deepseekPatch(deepseek.auth)), { encoding: 'utf8', mode: 0o600 });
      })());
      await launcher.init();
      signal.throwIfAborted();
      const tools = ['Read', 'Grep', 'Glob', ...(grants.write ? ['Write', 'Edit'] : []), ...(grants.shell ? ['Bash'] : [])];
      const prompt = inlineSystem ? input.system + input.prompt : input.prompt;
      return await launcher.launchAgent({
        agent: work.role, workItemId: work.workId, phase: 0, contextPath: '', outputPath: '',
        systemPrompt: inlineSystem ? undefined : input.system, promptSeparator: '', prompt,
        modelOverride: route.model, effort: route.effort, addDirs: readableRoots,
        mcpServers,
        copilot: {
          promptTransport: 'stdin', context: route.context ?? undefined,
          availableTools: ['view', 'grep', 'glob', ...(grants.write ? ['edit', 'create'] : []), ...(grants.shell ? ['bash'] : [])],
          allowTools: ['read', ...(grants.write ? ['write'] : []), ...(grants.shell ? ['shell'] : []), ...(retrieval ? ['lore'] : [])],
        },
        builtInTools: tools, allowedTools: [...tools, ...(retrieval ? ['mcp__lore__lore_snippet'] : [])],
        excludedTools: ['task'],
        denyTools: [...(grants.shell ? [] : ['shell']), ...(grants.write ? [] : ['write'])],
      }, cwd, {
        signal, inactivityTimeoutMs, progressTimeoutMs, onInvocation, logInvocationId,
        logMeta: {
          stage: `stage-${work.stage ?? 0}`, role: work.role, model: route.model ?? `${runtime}:default`,
          attempt: work.attempt, taskId: work.workId,
        },
        isProgressChunk: progressTimeoutMs && runtime === 'copilot' ? createCopilotProgressTracker() : undefined,
        sandbox, writableRoots: roots, readableRoots: sandboxReadableRoots,
        env: {
          AAMF_SOURCE_PATH: sourceRoot, AAMF_INPUT_PATH: inputRoot,
          ...(dshHome ? { DSH_HOME: dshHome } : {}),
          ...(cacheRoot ? cacheEnvironment(pack, cacheRoot) : {}),
          ...sharedCache,
          ...(grants.shell && spec.verification.offlineVerify ? pack.environment.offlineEnv : {}),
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

function deepseekPatch(auth: 'api-key' | 'account') {
  return [
    { id: 'credentials', disabled: false },
    ...(auth === 'account'
      ? [{ id: 'authorization', disabled: false }, { id: 'deepseek-account', disabled: false }] : []),
  ];
}

export function terminal(response: AgentResult, edited: boolean): string {
  if (response.cancelled) throw new ProviderFailure('Agent invocation cancelled');
  if (response.timedOut) throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})`);
  if (!response.success || response.exitCode !== 0) {
    const details = [
      response.exitCode !== null && response.exitCode !== undefined ? `exit ${response.exitCode}` : undefined,
      response.retryAfterMs !== undefined ? `retry after ${response.retryAfterMs}ms` : undefined,
    ].filter(Boolean);
    const suffix = details.length ? ` (${details.join(', ')})` : '';
    if (edited && response.failureKind) throw new ProviderFailure(`Agent transport failed after edits${suffix}`);
    if (response.failureKind) throw new TransportFailure(`Agent ${response.failureKind} failure${suffix}`);
    throw new ProviderFailure(`Agent provider failed (exit ${response.exitCode})`);
  }
  if (response.terminal?.status !== 'complete') throw new ProviderFailure('Invalid or incomplete agent terminal result');
  return response.terminal.content;
}
