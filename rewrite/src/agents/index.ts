import { join } from 'node:path';
import { AgentLauncher, SandboxService, type AgentResult } from '@cadre-dev/framework/runtime';
import type { Dispatch, Usage } from '../contracts.ts';
import type { Spec } from '../spec.ts';
import { contracts, sha256 } from './roles.ts';
import { applyReplay, loadReplay } from './replay.ts';

const logger = { debug() {}, info() {}, warn() {}, error() {} };

function measured(response: AgentResult, overrides: Spec['agents']['costOverrides']): Usage {
  const usage: Usage = {};
  const tokens = response.tokenUsage;
  if (tokens && typeof tokens === 'object' && tokens.status !== 'estimated') {
    // Cadre normalizes unreported primary counters to zero on partial receipts.
    if (tokens.status === 'complete' || tokens.input > 0) usage.input = tokens.input;
    if (tokens.status === 'complete' || tokens.output > 0) usage.output = tokens.output;
    if (tokens.cachedInput !== undefined) usage.cacheRead = tokens.cachedInput;
    if (tokens.cacheWriteInput !== undefined) usage.cacheWrite = tokens.cacheWriteInput;
    if (overrides && tokens.status === 'complete') {
      let total = 0;
      for (const [model, row] of Object.entries(tokens.byModel ?? { [tokens.model]: tokens })) {
        const price = overrides[model];
        if (!price) { total = NaN; break; }
        total += row.input * price.input + row.output * price.output;
      }
      if (Number.isFinite(total)) usage.cost = total / 1_000_000;
    }
  }
  if (usage.cost === undefined && response.rawStdout && !response.events) {
    const cost = JSON.parse(response.rawStdout).total_cost_usd;
    if (Number.isFinite(cost) && cost >= 0) usage.cost = cost;
  }
  return usage;
}

function answer(response: AgentResult): unknown {
  if (response.timedOut) throw new Error('Agent invocation timed out');
  if (!response.success) throw new Error(response.error || `Agent exited ${response.exitCode}`);
  // Copilot's reconstructed stdout also contains progress messages from earlier tool turns.
  const message = response.events?.findLast(e => e.type === 'assistant.message')?.data;
  const text = message && typeof message === 'object' && 'content' in message && typeof message.content === 'string'
    ? message.content : response.stdout;
  return JSON.parse(text);
}

export function createDispatch(spec: Spec, hints: readonly string[]): Dispatch {
  const definitions = contracts(spec, hints);
  const { agents, pipeline } = structuredClone(spec);
  const { runtime, replayDir, cliCommand, timeoutMs } = agents;
  if (runtime === 'replay' && !replayDir) throw new Error('agents.replayDir is required for replay');
  const launcher = runtime === 'replay' ? undefined : new AgentLauncher({
    agent: {
      backend: runtime === 'claude-code' ? 'claude' : 'copilot', timeout: timeoutMs,
      copilot: {
        cliCommand, allowAllTools: true, noCustomInstructions: true,
        disableBuiltinMcps: true, structuredUsageOnly: true,
      },
      claude: { cliCommand, strictMcpConfig: true, structuredUsageOnly: true },
    },
    environment: { extraPath: [] },
  }, logger);
  let health: ReturnType<SandboxService['verifyConfinement']> | undefined;

  return async (assignment, env, accounting) => {
    const { role, attempt, workId } = assignment;
    const { readOnly, schema, prefix } = definitions.get(role)!;
    const { architecture, ...suffix } = assignment;
    const stable = prefix + JSON.stringify(architecture) + '\nAssignment JSON:\n';
    const prefixHash = sha256(stable);
    const prompt = stable + JSON.stringify(suffix);
    const promptHash = sha256(prompt);
    const route = agents.byRole[role];
    const escalation = agents.retryEscalation;
    const tier = escalation && attempt >= escalation.onAttempt ? escalation.tier : route?.tier ?? 'balanced';
    const selected = agents.tiers[tier];
    const effort = route?.effort ?? selected?.effort;
    const model = selected?.model ?? `${runtime}:default`;
    let id: string | undefined;
    let usage: Usage = {};
    let error: string | undefined;

    function start() {
      // Cadre can retry an unsupported --usage-output-file flag internally, before any model usage.
      if (id !== undefined) {
        const previous = id;
        id = undefined;
        accounting.finish(previous, {}, 'Copilot CLI rejected --usage-output-file');
      }
      env.signal.throwIfAborted();
      id = accounting.start(prefixHash, model, promptHash);
    }

    try {
      env.signal.throwIfAborted();
      if (!launcher) {
        start();
        const fixture = await loadReplay(replayDir!, promptHash);
        usage = fixture.usage;
        const parsed = schema.parse(fixture.result);
        await applyReplay(env, readOnly, fixture.files);
        env.signal.throwIfAborted();
        return parsed;
      }

      const sandbox = new SandboxService({
        confinementEnabled: pipeline.confinement.enabled,
        scratchBaseDir: join(pipeline.stateDir, 'sandbox'),
        protectedRoots: {
          readOnlyRoots: [env.sourceRoot], defaultDenyParentRoots: [pipeline.stateDir],
        },
      });
      await (health ??= sandbox.verifyConfinement());
      await launcher.init();
      const tools = ['Read', 'Grep', 'Glob', 'Bash', ...(readOnly ? [] : ['Write', 'Edit'])];
      const response = await launcher.launchAgent({
        agent: role, workItemId: workId, phase: 0, contextPath: '', outputPath: '', prompt,
        modelOverride: selected?.model, builtInTools: tools, allowedTools: tools, excludedTools: ['task'],
      }, env.cwd, {
        signal: env.signal, writableRoots: readOnly ? [] : [env.cwd], readableRoots: [env.sourceRoot],
        sandbox: {
          confined: sandbox.confined,
          exec(request) {
            start();
            const args = [...(request.args ?? [])];
            if (effort) args.push('--effort', effort);
            if (sandbox.confined) args.push('--add-dir', env.sourceRoot);
            return sandbox.exec({ ...request, args, env: { ...request.env, AAMF_SOURCE_PATH: env.sourceRoot } });
          },
        },
      });
      usage = measured(response, agents.costOverrides);
      env.signal.throwIfAborted();
      return schema.parse(answer(response));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    } finally {
      if (id !== undefined) accounting.finish(id, usage, error);
    }
  };
}
