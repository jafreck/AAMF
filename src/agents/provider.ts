import { join } from 'node:path';
import { AgentLauncher, SandboxService, type AgentResult, type RateLimitGate } from '@cadre-dev/framework/runtime';
import type { Environment } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import type { Request } from './roles.ts';

export const logger = { debug() {}, info() {}, warn() {}, error() {} };
export class ProviderFailure extends Error {}
export class TransportFailure extends ProviderFailure {}

function progressTracker() {
  let partial = '';
  return (chunk: string, stream: 'stdout' | 'stderr') => {
    if (stream !== 'stdout') return false;
    const lines = (partial + chunk).split('\n');
    partial = lines.pop()!.slice(-128 * 1024);
    return lines.some(line => {
      try {
        const event = JSON.parse(line);
        return ['assistant.message', 'assistant.message_delta', 'tool.execution_start', 'tool.execution_complete'].includes(event.type);
      } catch {
        return false;
      }
    });
  };
}

export function provider(spec: Spec, rateLimitGate: RateLimitGate) {
  const { agents, pipeline } = spec;
  const { runtime, cliCommand, timeoutMs, inactivityTimeoutMs, progressTimeoutMs } = agents;
  const copilot = runtime === 'copilot';
  const launcher = new AgentLauncher({
    agent: {
      backend: copilot ? 'copilot' : 'claude', timeout: timeoutMs,
      copilot: { cliCommand, noCustomInstructions: true, disableBuiltinMcps: true, structuredUsageOnly: true },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
    },
    environment: { extraPath: [] },
  }, logger, { rateLimitGate });
  let health: ReturnType<SandboxService['verifyConfinement']> | undefined;

  return async (input: Request, env: Environment, reserve: () => Promise<void>, inputRoot?: string) => {
    const { cwd, sourceRoot, signal } = env;
    const { route, readOnly, work, grants } = input;
    const readableRoots = inputRoot ? [sourceRoot, inputRoot] : [sourceRoot];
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
      modelOverride: route.model,
      builtInTools: tools, allowedTools: tools, excludedTools: ['task'],
      denyTools: [...(grants.shell ? [] : ['shell']), ...(grants.write ? [] : ['write'])],
    }, cwd, {
      signal, inactivityTimeoutMs, progressTimeoutMs, isProgressChunk: progressTimeoutMs ? progressTracker() : undefined,
      writableRoots: readOnly ? [] : [cwd], readableRoots,
      sandbox: {
        confined: sandbox.confined,
        async exec(request) {
          const args = [...(request.args ?? [])];
          let stdin: string | undefined;
          if (copilot) {
            // Cadre builds -p <full prompt>. Supply the same bytes by pipe, not process arguments.
            const index = args.indexOf('-p');
            if (index < 0 || args[index + 1] !== input.prefix + input.suffix) throw new Error('Unexpected Copilot request');
            [, stdin] = args.splice(index, 2);
            args.push('--available-tools', 'view', 'grep', 'glob', ...(grants.write ? ['edit', 'create'] : []),
              ...(grants.shell ? ['bash'] : []), '--allow-tool=read', ...(grants.write ? ['--allow-tool=write'] : []),
              ...(grants.shell ? ['--allow-tool=shell'] : []));
            if (route.context) args.push('--context', route.context);
          }
          if (route.effort) args.push(copilot ? '--reasoning-effort' : '--effort', route.effort);
          for (const root of readableRoots) args.push('--add-dir', root);
          await reserve();
          return sandbox.exec({ ...request, args, stdin,
            env: { ...request.env, AAMF_SOURCE_PATH: sourceRoot, AAMF_INPUT_PATH: inputRoot } });
        },
      },
    });
  };
}

export function terminal(response: AgentResult, runtime: Spec['agents']['runtime']): string {
  if (response.cancelled) throw new ProviderFailure('Agent invocation cancelled');
  if (response.timedOut) throw new ProviderFailure(`Agent invocation timed out (${response.timeoutAxis ?? 'total'})`);
  if (!response.success || response.exitCode !== 0) {
    if (response.failureKind) throw new TransportFailure(`Agent ${response.failureKind} failure`);
    throw new ProviderFailure(`Agent provider failed (exit ${response.exitCode})`);
  }
  if (!response.rawStdout) throw new ProviderFailure('Missing provider result envelope');
  if (runtime === 'claude-code') {
    const envelope = JSON.parse(response.rawStdout);
    if ((envelope.type !== undefined && envelope.type !== 'result')
      || (envelope.subtype !== undefined && envelope.subtype !== 'success')
      || (envelope.is_error !== undefined && envelope.is_error !== false)
      || envelope.error || typeof envelope.result !== 'string') throw new ProviderFailure('Invalid Claude result');
    return envelope.result;
  }
  const events = response.events ?? [];
  const last = events.at(-1);
  const data = last?.data;
  const code = data && typeof data === 'object' && 'exitCode' in data ? data.exitCode : last?.exitCode;
  const message = events.findLast(e => e.type === 'assistant.message')?.data;
  if (response.rawStdout.split('\n').filter(line => line.trim()).length !== events.length
    || events.some(e => e.type === 'error' || e.type === 'session.error')
    || events.filter(e => e.type === 'result').length !== 1 || last?.type !== 'result' || code !== 0
    || !message || typeof message !== 'object' || !('content' in message) || typeof message.content !== 'string') {
    throw new ProviderFailure('Invalid or incomplete Copilot terminal result');
  }
  return message.content;
}
