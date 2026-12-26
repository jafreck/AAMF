#!/usr/bin/env node
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { createDispatch } from '../../src/agents/index.ts';
import { parseConfig } from '../../src/config.ts';
import { agentJobSchema, roleSchema, type Stop } from '../../src/contracts.ts';
import { database, deliver } from '../../src/run.ts';
import { queryRun, readFacts } from '../../src/state/read-model.ts';
import {
  LiveBudgetExceededError,
  liveMatches,
  liveModeBlocked,
  resolveLiveRuntime,
  type LiveRuntime,
  type LiveSelector,
  type LiveStats,
} from '../shared/live-policy.ts';
import {
  createLiveSession,
  createLiveWorkspace,
  runLiveMigration,
  type LiveOptions,
  type LiveSession,
  type LiveTargetLanguage,
} from '../shared/live-session.ts';

export {
  createLiveSession,
  createLiveWorkspace,
  LiveBudgetExceededError,
  liveMatches,
  liveModeBlocked,
  runLiveMigration,
  type LiveOptions,
  type LiveRuntime,
  type LiveSelector,
  type LiveSession,
  type LiveStats,
  type LiveTargetLanguage,
};

const targetSchema = z.enum(['javascript', 'rust', 'python']);

function parseStop(value: string): Stop {
  if (value === 'init' || value === 'plan' || value === 'skeleton' || value === 'final') return value;
  if (value.startsWith('unit:')) return value as Stop;
  throw new Error(`Invalid stop checkpoint: ${value}`);
}

function usageText(): string {
  return [
    'Usage: node tests/live-agent/harness.ts --authorize --max-calls <N> (--all | --role <r> | --job <j> | --unit <u> | --scope <s>) [options]',
    'Options:',
    '  --runtime <name>       Runtime: antigravity | copilot | claude-code | deepseek (default: AAMF_LIVE_RUNTIME or antigravity)',
    '  --model <name>         Model override for all roles (default: AAMF_LIVE_MODEL)',
    '  --cli <command>        Override agent CLI executable path (default: AAMF_LIVE_CLI)',
    '  --target <lang>        Target language: javascript | rust | python (default: javascript)',
    '  --until <stop>         Stop checkpoint: init | plan | skeleton | unit:<id> | final (default: final)',
    '  --replay-dir <dir>     Fallback recorded replay directory for selective live runs',
    '  --record-replay <dir>  Record live prompt-hash responses to a replay directory',
    '  --export-ref <ref>     Export final commit to a Git ref (default: refs/heads/live-migrated)',
    '  --keep                 Keep the temporary workspace after completion',
  ].join('\n');
}

async function main() {
  const { values } = parseArgs({
    options: {
      authorize: { type: 'boolean', default: false },
      runtime: { type: 'string' },
      model: { type: 'string' },
      cli: { type: 'string' },
      'max-calls': { type: 'string' },
      target: { type: 'string', default: 'javascript' },
      until: { type: 'string', default: 'final' },
      all: { type: 'boolean', default: false },
      role: { type: 'string' },
      job: { type: 'string' },
      unit: { type: 'string' },
      scope: { type: 'string' },
      'replay-dir': { type: 'string' },
      'record-replay': { type: 'string' },
      'export-ref': { type: 'string', default: 'refs/heads/live-migrated' },
      keep: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    console.log(usageText());
    return;
  }
  if (liveModeBlocked(process.env)) throw new Error('Live agent mode is disabled in CI');
  if (!values.authorize) throw new Error(`Live calls require --authorize.\n${usageText()}`);
  if (!values['max-calls']) {
    throw new Error(`Missing required --max-calls.\n${usageText()}`);
  }

  const runtime = resolveLiveRuntime(values.runtime ?? process.env.AAMF_LIVE_RUNTIME);
  const model = values.model ?? process.env.AAMF_LIVE_MODEL?.trim() ?? undefined;
  const cliCommand = values.cli ?? process.env.AAMF_LIVE_CLI?.trim() ?? undefined;
  const target = targetSchema.parse(values.target);
  const maxCalls = z.int().positive().parse(Number(values['max-calls']));
  const until = parseStop(values.until);
  const selector: LiveSelector = {
    ...(values.role ? { role: roleSchema.parse(values.role) } : {}),
    ...(values.job ? { job: agentJobSchema.parse(values.job) } : {}),
    ...(values.unit ? { unitId: values.unit } : {}),
    ...(values.scope ? { scope: values.scope } : {}),
  };
  if (values.all && Object.keys(selector).length > 0) throw new Error('--all cannot be combined with a selector');
  if (!values.all && Object.keys(selector).length === 0) throw new Error('Pass --all or at least one selector');

  const root = await mkdtemp(join(tmpdir(), `aamf-live-${target}-`));
  const workspace = await createLiveWorkspace(root, target, runtime);
  const fallback = values['replay-dir']
    ? createDispatch(parseConfig({
        ...structuredClone(workspace.spec),
        agents: { runtime: 'replay', replayDir: resolve(values['replay-dir']), concurrency: 1 },
      }, workspace.stateDir))
    : undefined;

  const session = createLiveSession(workspace.spec, {
    runtime,
    model,
    cliCommand,
    maxCalls,
    selector: values.all ? undefined : selector,
    fallback,
    recordReplayDir: values['record-replay'] ? resolve(values['record-replay']) : undefined,
  });

  let failure: unknown;
  let exportedCommit: string | undefined;
  try {
    const signal = new AbortController().signal;
    const head = await runLiveMigration(session, 'run', until, signal);
    if (!session.stats.routed) throw new Error('Live selector matched no agent invocation');
    if (until === 'final' && values['export-ref']) {
      const delivered = await deliver(session.spec, 'head', values['export-ref'], undefined, signal);
      exportedCommit = delivered.commit;
    }
    const facts = queryRun(database(session.spec), readFacts);
    console.log(JSON.stringify({
      mode: values.all ? 'full' : 'selected',
      target,
      runtime,
      model: model ?? null,
      head: head.name,
      status: facts?.run.status ?? null,
      exportedRef: exportedCommit ? values['export-ref'] : null,
      exportedCommit: exportedCommit ?? null,
      live: session.stats,
      ...(values.keep ? { workspace: root } : {}),
    }, null, 2));
  } catch (error) {
    failure = error;
    process.exitCode = 1;
    console.error(JSON.stringify({
      mode: values.all ? 'full' : 'selected',
      target,
      runtime,
      error: error instanceof Error ? error.message : String(error),
      live: session.stats,
      workspace: root,
    }, null, 2));
  } finally {
    if (!values.keep && failure === undefined) {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) await main();
