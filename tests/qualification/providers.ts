import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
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

function receipts() {
  const file = join(cwd, 'state/run.db');
  if (!existsSync(file)) return [];
  using db = new DatabaseSync(file, { readOnly: true });
  return db.prepare(`SELECT a.id assignment, a.role, w.stage, w.name, i.id dispatch, i.model, i.prefix, i.prompt,
    i.input, i.output, i.cacheRead, i.cacheWrite, i.cost, i.ended-i.started elapsedMs,
    CASE WHEN i.id IS NULL THEN 'not launched' WHEN i.error IS NOT NULL THEN 'failed'
      WHEN i.ended IS NULL THEN 'unknown' ELSE 'returned' END outcome
    FROM assignments a JOIN attempts t ON t.id=a.attempt JOIN work w ON w.id=t.work
    LEFT JOIN invocations i ON i.assignment=a.id ORDER BY a.id,i.started`).all();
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
      unknownUsage: invocations.filter(i => i.dispatch && (i.input === null || i.output === null)).length,
    }));
  }
  const mean = elapsed.reduce((sum, sample) => sum + sample, 0) / runs;
  const variance = runs > 1 ? elapsed.reduce((sum, sample) => sum + (sample - mean) ** 2, 0) / (runs - 1) : null;
  console.log(JSON.stringify({ runtime: provider.runtime, runs, meanElapsedMs: mean, sampleVarianceMsSquared: variance }));
}
