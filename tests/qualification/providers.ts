import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { readFacts } from '../../src/state/read-model.ts';
import { binary, initialize, source } from './fixture.ts';
import { deliver, install } from './install.ts';

const { values } = parseArgs({
  options: {
    authorize: { type: 'boolean' }, budget: { type: 'string' }, runs: { type: 'string' },
    'copilot-version': { type: 'string' }, 'copilot-model': { type: 'string' },
    'claude-version': { type: 'string' }, 'claude-model': { type: 'string' },
  },
});
const budget = Number(values.budget);
const runs = Number(values.runs);
if (!values.authorize || !Number.isSafeInteger(budget) || budget < 1 || !Number.isSafeInteger(runs) || runs < 1 ||
    !values['copilot-model'] || !values['claude-model'] || !values['copilot-version'] || !values['claude-version']) {
  throw new Error('Live qualification charges both providers. Only the bundled synthetic "twice" fixture is allowed. ' +
    'Pass --authorize --runs <per-provider> --budget <tokens-per-run> --copilot-model <model> --claude-model <model> ' +
    '--copilot-version <exact version line> --claude-version <exact version line>');
}

using product = install();
const cwd = join(product.root, 'fixture');
const env = { ...process.env, ...product.env, HOME: process.env.HOME };
const cli = (...args: string[]) => execFileSync(product.executable, args,
  { cwd, env, encoding: 'utf8', stdio: 'pipe', timeout: 1_800_000 });
const providers = [
  { runtime: 'copilot', model: values['copilot-model'], version: values['copilot-version'] },
  { runtime: 'claude-code', model: values['claude-model'], version: values['claude-version'] },
];

function prepare({ runtime, version, model }: typeof providers[number]) {
  rmSync(cwd, { recursive: true, force: true });
  const config = initialize(cwd, {
    runtime, concurrency: 1, tiers: { balanced: { model } }, tokenBudget: budget, transportRetries: 0,
  });
  const probe = JSON.parse(cli('preflight'));
  assert.equal(probe.provider.version, version, `Unexpected ${runtime} version`);
  return createHash('sha256').update(source).update(binary).update(JSON.stringify(config)).digest('hex');
}

interface Receipt {
  step: number;
  role: string | null;
  stage: number;
  name: string;
  dispatch: string | null;
  model: string | null;
  prefix_hash: string | null;
  prompt_hash: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read: number | null;
  cache_write: number | null;
  cost: number | null;
  elapsedMs: number | null;
  outcome: string;
}

function receipts(): Receipt[] {
  const file = join(cwd, 'state/run.db');
  if (!existsSync(file)) return [];
  using db = new DatabaseSync(file, { readOnly: true });
  const facts = readFacts(db);
  const byStep = new Map<number, typeof facts.invocations>();
  for (const inv of facts.invocations) {
    const list = byStep.get(inv.stepId) ?? [];
    list.push(inv);
    byStep.set(inv.stepId, list);
  }
  return facts.steps.flatMap<Receipt>(step => {
    const calls = (byStep.get(step.id) ?? []).toSorted((a, b) => a.startedAt - b.startedAt);
    if (!calls.length) {
      return [{
        step: step.id, role: null, stage: step.stage, name: step.name, dispatch: null,
        model: null, prefix_hash: null, prompt_hash: null, input_tokens: null, output_tokens: null,
        cache_read: null, cache_write: null, cost: null, elapsedMs: null, outcome: 'not launched',
      }];
    }
    return calls.map(i => ({
      step: step.id, role: i.role, stage: step.stage, name: step.name, dispatch: i.id,
      model: i.model, prefix_hash: i.prefixHash, prompt_hash: i.promptHash,
      input_tokens: i.inputTokens, output_tokens: i.outputTokens,
      cache_read: i.cacheRead, cache_write: i.cacheWrite, cost: i.cost,
      elapsedMs: i.endedAt !== null ? i.endedAt - i.startedAt : null,
      outcome: i.error !== null ? 'failed' : i.endedAt === null ? 'unknown' : 'returned',
    }));
  });
}

// Probe both installations before charging either one. Recheck versions for each trial.
for (const provider of providers) prepare(provider);
for (const provider of providers) {
  const elapsed: number[] = [];
  for (let trial = 1; trial <= runs; trial++) {
    const inputs = prepare(provider);
    const started = performance.now();
    let phase = 'migration';
    let commit: string | undefined;
    try {
      cli('run');
      phase = 'export or external behavior';
      commit = deliver(cwd, cli);
    } catch {
      process.exitCode = 1;
    }
    const elapsedMs = performance.now() - started;
    elapsed.push(elapsedMs);
    const invocations = receipts();
    console.log(JSON.stringify({
      ...provider, trial, budget, inputs, artifact: product.integrity, elapsedMs, commit,
      outcome: commit ? 'passed' : `failed: ${phase}`, invocations,
      unknownUsage: invocations.filter(i => i.dispatch && (i.input_tokens === null || i.output_tokens === null)).length,
    }));
  }
  const mean = elapsed.reduce((sum, sample) => sum + sample, 0) / runs;
  const variance = runs > 1 ? elapsed.reduce((sum, sample) => sum + (sample - mean) ** 2, 0) / (runs - 1) : null;
  console.log(JSON.stringify({ runtime: provider.runtime, runs, meanElapsedMs: mean, sampleVarianceMsSquared: variance }));
}
