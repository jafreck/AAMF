import { join } from 'node:path';
import { AgentLauncher, createCopilotProgressTracker, SandboxService, type AgentInvocationOptions,
  type AgentResult, type RateLimitGate } from '@cadre-dev/framework/runtime';
import type { Environment } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { sha256 } from './prompt-assembler.ts';
import type { Request } from './roles.ts';

export const logger = { debug() {}, info() {}, warn() {}, error() {} };
export class ProviderFailure extends Error {}
export class TransportFailure extends ProviderFailure {}

export function transportHash(runtime: Spec['agents']['runtime'], system: string, prompt: string) {
  return sha256(runtime === 'claude-code' ? JSON.stringify([system, prompt]) : system + prompt);
}

export function provider(spec: Spec, rateLimitGate: RateLimitGate) {
  const { agents, pipeline } = spec;
  const { runtime, cliCommand, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  const launcher = new AgentLauncher({
    agent: {
      backend: runtime === 'copilot' ? 'copilot' : 'claude', timeout: timeoutMs,
      copilot: { cliCommand, noCustomInstructions: true, disableBuiltinMcps: true, structuredUsageOnly: true },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
    },
    environment: { extraPath: [] },
  }, logger, { rateLimitGate });
  let health: ReturnType<SandboxService['verifyConfinement']> | undefined;

  return async (input: Request, env: Environment, onInvocation: NonNullable<AgentInvocationOptions['onInvocation']>, inputRoot?: string) => {
    const { cwd, sourceRoot, signal } = env;
    const { route, readOnly, work, grants } = input;
    const readableRoots = inputRoot ? [sourceRoot, inputRoot] : [sourceRoot];
    const writableRoots = readOnly ? [] : (work.ownedPaths ?? work.scope).map(path => path === '.' ? cwd : join(cwd, path));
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
    return launcher.launchAgent({
      agent: work.role, workItemId: work.workId, phase: 0, contextPath: '', outputPath: '',
      systemPrompt: input.system, promptSeparator: '', prompt: input.prompt,
      modelOverride: route.model, effort: route.effort, addDirs: readableRoots,
      copilot: {
        promptTransport: 'stdin', context: route.context ?? undefined,
        availableTools: ['view', 'grep', 'glob', ...(grants.write ? ['edit', 'create'] : []), ...(grants.shell ? ['bash'] : [])],
        allowTools: ['read', ...(grants.write ? ['write'] : []), ...(grants.shell ? ['shell'] : [])],
      },
      builtInTools: tools, allowedTools: tools, excludedTools: ['task'],
      denyTools: [...(grants.shell ? [] : ['shell']), ...(grants.write ? [] : ['write'])],
    }, cwd, {
      signal, inactivityTimeoutMs, progressTimeoutMs, onInvocation,
      isProgressChunk: progressTimeoutMs ? createCopilotProgressTracker() : undefined,
      sandbox, writableRoots, readableRoots,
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
