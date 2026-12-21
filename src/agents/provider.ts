import { lstat, mkdir } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { AgentLauncher, createCopilotProgressTracker, SandboxService, type AgentInvocationOptions,
  type AgentResult, type RateLimitGate } from '@cadre-dev/framework/runtime';
import type { DispatchEnvironment } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { sha256 } from './prompt-assembler.ts';
import type { Request } from './roles.ts';

export const logger = { debug() {}, info() {}, warn() {}, error() {} };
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

export function provider(spec: Spec, rateLimitGate: RateLimitGate) {
  const { agents, pipeline } = spec;
  const { runtime, cliCommand, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  const backend = runtime === 'copilot' ? 'copilot' : runtime === 'claude-code' ? 'claude' : 'deepseek';
  const launcher = new AgentLauncher({
    agent: {
      backend, timeout: timeoutMs,
      copilot: { cliCommand, noCustomInstructions: true, disableBuiltinMcps: true, structuredUsageOnly: true },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
      deepseek: {
        cliCommand, agentDir: join(pipeline.stateDir, '.aamf-agent-instructions'),
        approvalPolicy: 'never', permissionMode: 'workspace-write', structuredUsageOnly: true,
      },
    },
    environment: { extraPath: [] },
  }, logger, { rateLimitGate, agentLogDir: join(pipeline.stateDir, '.aamf-agent-logs') });
  let health: ReturnType<SandboxService['verifyConfinement']> | undefined;

  return async (input: Request, env: DispatchEnvironment, onInvocation: NonNullable<AgentInvocationOptions['onInvocation']>, inputRoot?: string) => {
    const { cwd, sourceRoot, signal, retrieval } = env;
    const { route, readOnly, work, grants } = input;
    const readableRoots = [sourceRoot, ...(inputRoot ? [inputRoot] : []), ...(retrieval?.readable ?? [])];
    const roots = readOnly ? [] : await writableRoots(cwd, work);
    const mcpServers = retrieval ? { lore: { command: retrieval.command, args: [...retrieval.args] } } : undefined;
    const sandbox = new SandboxService({
      confinementEnabled: pipeline.confinement.enabled,
      scratchBaseDir: join(pipeline.stateDir, 'sandbox'),
      protectedRoots: {
        readOnlyRoots: readableRoots, defaultDenyParentRoots: [pipeline.stateDir],
        deniedWriteRoots: [spec.target.outputPath],
      },
    });
    await (health ??= sandbox.verifyConfinement());
    await launcher.init();
    signal.throwIfAborted();
    const tools = ['Read', 'Grep', 'Glob', ...(grants.write ? ['Write', 'Edit'] : []), ...(grants.shell ? ['Bash'] : [])];
    const prompt = runtime === 'deepseek' ? input.system + input.prompt : input.prompt;
    return launcher.launchAgent({
      agent: work.role, workItemId: work.workId, phase: 0, contextPath: '', outputPath: '',
      systemPrompt: runtime === 'deepseek' ? undefined : input.system, promptSeparator: '', prompt,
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
      signal, inactivityTimeoutMs, progressTimeoutMs, onInvocation,
      isProgressChunk: progressTimeoutMs ? createCopilotProgressTracker() : undefined,
      sandbox, writableRoots: roots, readableRoots,
      env: { AAMF_SOURCE_PATH: sourceRoot, AAMF_INPUT_PATH: inputRoot },
    });
  };
}

export function terminal(response: AgentResult, edited: boolean): string {
  if (response.cancelled) throw new ProviderFailure('Agent invocation cancelled');
  if (response.timedOut) throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})`);
  if (!response.success || response.exitCode !== 0) {
    if (edited && response.failureKind) throw new ProviderFailure('Agent transport failed after edits');
    if (response.failureKind) throw new TransportFailure(`Agent ${response.failureKind} failure`);
    throw new ProviderFailure(`Agent provider failed (exit ${response.exitCode})`);
  }
  if (response.terminal?.status !== 'complete') throw new ProviderFailure('Invalid or incomplete agent terminal result');
  return response.terminal.content;
}
