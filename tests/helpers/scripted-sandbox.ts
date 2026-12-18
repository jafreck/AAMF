import type { AgentBackendAdapter, BackendCommandRequest } from '../../src/agents/backends.js';
import type { SandboxExecRequest, SandboxExecResult, SandboxExecutor } from '../../src/spec/index.js';
import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';
import { registerReplaySourcePolicy, replaySourcePolicy } from './source-policy.js';

interface Reply<Request, Output> {
  readonly label: string;
  readonly when: (request: Request) => boolean | Promise<boolean>;
  readonly respond: (request: Request) => Output | Promise<Output>;
  readonly repeat?: boolean;
}

export type ScriptedAgentRequest = BackendCommandRequest & { readonly cwd: string };
const agentCommand = 'scripted-test-agent';

export function commandResult(stdout = '', exitCode = 0, stderr = ''): SandboxExecResult {
  return { stdout, exitCode, stderr, durationMs: 1, timedOut: false };
}

export function fixedCommand(command: string, stdout = '', args: readonly string[] = []): Reply<SandboxExecRequest, SandboxExecResult> {
  return {
    label: [command, ...args].join(' '),
    when: request => request.command === command && (request.args ?? []).length === args.length
      && args.every((arg, index) => request.args?.[index] === arg),
    respond: () => commandResult(stdout),
    repeat: true,
  };
}

export function createScriptedSandbox(
  scenario: string,
  script: {
    readonly agents: readonly Reply<ScriptedAgentRequest, Record<string, unknown>>[];
    readonly commands: readonly Reply<SandboxExecRequest, SandboxExecResult>[];
  },
) {
  const dispatched = new Map<string, BackendCommandRequest>();
  const used = new Set<object>();
  const failures: unknown[] = [];
  let dispatchId = 0;

  async function reply<Request, Output>(
    rules: readonly Reply<Request, Output>[], request: Request, identity: string,
  ): Promise<Output> {
    const matches = [];
    for (const rule of rules) {
      if ((!used.has(rule) || rule.repeat) && await rule.when(request)) matches.push(rule);
    }
    if (matches.length !== 1) {
      const problem = matches.length > 1
        ? `ambiguous replies: ${matches.map(rule => rule.label).join(', ')}`
        : `no reply; available: ${rules.filter(rule => !used.has(rule) || rule.repeat).map(rule => rule.label).join(', ')}`;
      throw new Error(`${scenario}: ${identity}: ${problem}`);
    }
    const rule = matches[0]!;
    if (used.has(rule) && !rule.repeat) throw new Error(`${scenario}: ${identity}: reply already used: ${rule.label}`);
    used.add(rule);
    return rule.respond(request);
  }

  const backend: AgentBackendAdapter = {
    name: 'replay',
    buildCommand(request) {
      const id = String(++dispatchId);
      dispatched.set(id, request);
      return { command: agentCommand, args: [id], env: request.extraEnv ?? {}, stdin: request.prompt.combinedPrompt };
    },
    parseOutput(stdout, stderr, exitCode) {
      return {
        success: exitCode === 0,
        textContent: stdout,
        usage: { inputTokens: 100, cachedTokens: 0, outputTokens: 40 },
        ...(exitCode !== 0 ? { error: stderr || `exit ${exitCode}` } : {}),
      };
    },
  };
  const sandbox: SandboxExecutor = registerReplaySourcePolicy({
    confined: true,
    async exec(request) {
      try {
        if (request.command === agentCommand && request.profile === 'online-agent') {
          const id = request.args?.[0] ?? '';
          const agent = dispatched.get(id);
          if (!agent) throw new Error(`${scenario}: missing agent dispatch ${id}`);
          dispatched.delete(id);
          const identity = JSON.stringify({
            role: agent.role, task: agent.taskId, unit: agent.unitId,
            attempt: agent.attempt, stage: agent.dispatch?.stage, scope: agent.dispatch?.scope, cwd: request.cwd,
          });
          const output = await reply(script.agents, { ...agent, cwd: request.cwd }, identity);
          const json = await inspectDeferredAuditFixtureFiles(agent.role, request, output);
          return commandResult(`\`\`\`aamf-json\n${JSON.stringify(json)}\n\`\`\``);
        }
        return replaySourcePolicy(request)
          ?? await reply(script.commands, request, `${request.profile}: ${request.command} ${(request.args ?? []).join(' ')} in ${request.cwd}`);
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
  });

  return {
    backend,
    sandbox,
    assertConsumed(): void {
      const unused = [...script.agents, ...script.commands].filter(rule => !used.has(rule)).map(rule => rule.label);
      if (unused.length || failures.length || dispatched.size) {
        const details = [
          ...failures.map(error => String(error)),
          ...(unused.length ? [`unused replies: ${unused.join(', ')}`] : []),
          ...(dispatched.size ? [`unexecuted agent dispatches: ${[...dispatched.keys()].join(', ')}`] : []),
        ];
        throw new Error(`${scenario}: ${details.join('; ')}`);
      }
    },
  };
}
