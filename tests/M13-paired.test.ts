import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { compare, inventory, trial, workload, type Sample } from './qualification/paired.ts';

const config = {
  source: { path: 'source', language: 'typescript' },
  target: { outputPath: 'target', commands: { build: 'node --check index.js', test: 'node --test', testRunner: 'node' } },
  agents: { runtime: 'replay', replayDir: 'replay', concurrency: 1 },
  pipeline: { stateDir: 'state' }, verification: { offlineVerify: true },
};

it('rejects provider, path and offline-policy drift before launching either executable', () => {
  expect(() => workload.parse({ ...config, agents: { ...config.agents, runtime: 'copilot' } })).toThrow();
  expect(() => workload.parse({ ...config, agents: { ...config.agents, cliCommand: 'other' } })).toThrow();
  expect(() => workload.parse({ ...config, pipeline: { stateDir: '../state' } })).toThrow();
  expect(() => workload.parse({ ...config, verification: { offlineVerify: false } })).toThrow();
});

it('alternates every pair, fails regressions over 5% and rejects dispatch or assurance drift before comparing timings', () => {
  const sample: Sample = {
    evidence: { tree: 'a'.repeat(40), assurance: 'built-and-audited', tasks: ['t'], units: ['u'], dispatches: { architect: 1 } },
    runMs: 100, exportMs: 20, retainedBytes: 1000, ledgerBytes: 512, walBytes: 0,
  };
  const order: string[] = [];
  const report = compare(sample.evidence, 'cold', engine => {
    order.push(engine);
    return { ...sample, runMs: engine === 'baseline' ? 100 : 106 };
  });
  expect(order).toEqual(Array(8).fill(['baseline', 'candidate', 'candidate', 'baseline']).flat());
  expect(report.regression).toBe(true);
  expect(compare(sample.evidence, 'warm', engine => ({ ...sample, runMs: engine === 'baseline' ? 100 : 105 })).regression).toBe(false);
  for (const drift of [{ dispatches: { architect: 2 } }, { assurance: 'differentially-verified' as const }, { tree: 'b'.repeat(40) }]) {
    expect(() => compare(sample.evidence, 'warm', engine => engine === 'baseline'
      ? sample : { ...sample, evidence: { ...sample.evidence, ...drift } })).toThrow(/pair 1 candidate/);
  }
});

// Exercise the process, independent clone and read-only SQL adapters, not benchmark results.
it('supports distinct recording keys and ledger formats with the same exported behavior', () => {
  const root = mkdtempSync(resolve('.pair-fixture-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['source', 'baseline', 'candidate', 'dist']) mkdirSync(join(root, dir));
  writeFileSync(join(root, 'source/index.ts'), 'export const number: number = 7;');
  writeFileSync(join(root, 'candidate', `${'1'.repeat(64)}.json`), '{"files":{"index.js":"export const number = 7;"}}');
  writeFileSync(join(root, 'baseline/implementer__task__port.json'), '{"contents":"export const number = 7;"}');
  writeFileSync(join(root, 'dist/index.js'), `
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const git = (...args) => execFileSync('git', args, { cwd: 'target', encoding: 'utf8' }).trim();
if (process.argv[2] === '--help') process.exit(0);
if (process.argv[2] === 'run') {
  mkdirSync('target'); mkdirSync('state');
  const [key] = readdirSync('replay');
  const recording = JSON.parse(readFileSync('replay/'+key,'utf8'));
  writeFileSync('target/index.js',recording.contents ?? recording.files['index.js']);
  git('init','-q','--template=');
  git('add','index.js');
  git('-c','user.name=fixture','-c','user.email=fixture@example.org','commit','-qm','port');
  console.log('Assurance level: differentially-verified');
} else {
  const ref = process.argv[process.argv.indexOf('--ref') + 1];
  git('update-ref',ref,'HEAD');
  const db = new DatabaseSync('state/run.db');
  const commit = git('rev-parse','HEAD'), tree = git('rev-parse','HEAD^{tree}');
  const value = (table,fields) => db.exec('CREATE TABLE '+table+' AS SELECT '+fields);
  if (readdirSync('replay')[0].startsWith('implementer')) {
    value('run_meta', "'completed' status,'"+commit+"' active_commit");
    value('exports', "'"+commit+"' commit_oid,'"+ref+"' ref,1 confirmed_at");
    value('safe_points', "'final' name,1 current_record,1 active_line,'"+tree+"' tree_oid,'"+commit+"' commit_oid");
    value('verification_runs', "'passed' status,1 cold,'"+tree+"' tree_oid,'"+tree+"' verification_tree_oid");
    value('obligations', "'discharged' status");
    value('tasks', "'port' task_id,'integrated' status");
    value('units', "'math' unit_id,1 certificate_id,'certified' status");
    value('invocations', "'implementer' role,'ok' status,1 duration_ms,json_object('backend','replay') dispatch_json");
  } else {
    value('current', "1 id,1 attempt,'final' name,'"+commit+"' oid,'"+tree+"' tree UNION ALL SELECT 2,2,'task:port',null,null");
    value('sessions', "'completed' outcome");
    value('exports', "1 acceptance,1 ended,null error,'"+commit+"' oid,'"+ref+"' ref");
    value('tips', "1 id,'head' stream UNION ALL SELECT 2,'unit:math'");
    value('certificates', "2 acceptance,'math' unit");
    value('verifications', "1 id,1 attempt,1 ended,'cold' kind,'"+tree+"' subject,'"+tree+"' actual");
    value('gates', "1 verification,'cold-test' name,1 passed UNION ALL SELECT 1,'oracle-verify',1");
    value('shard_settlements', "1 attempt,'satisfied' status");
    value('assignments', "1 id,'implementer' role");
    value('invocations', "1 assignment,1 ended,null error,json_object('backend','replay') metadata");
  }
  db.close();
}`);
  const hashes = {
    source: inventory(join(root, 'source')), baseline: inventory(join(root, 'baseline')), candidate: inventory(join(root, 'candidate')),
  };
  const bytes = Buffer.from(JSON.stringify(config));
  const a = trial('baseline', root, root, bytes, hashes, 'warm');
  const b = trial('candidate', root, root, bytes, hashes, 'cold');
  expect(b.evidence).toEqual(a.evidence);
  expect(a.evidence).toMatchObject({ units: ['math'], tasks: ['port'], dispatches: { implementer: 1 } });
  writeFileSync(join(root, 'source/index.ts'), 'changed');
  expect(() => trial('candidate', root, root, bytes, hashes, 'cold')).toThrow(/Changed source inputs/);
}, 20_000);
