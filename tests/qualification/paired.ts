import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { baseline } from '../behavior-corpus.ts';

const pairs = 16;
const ref = 'refs/heads/qualification';
const engines = ['baseline', 'candidate'] as const;
type Engine = typeof engines[number];
type Cache = 'cold' | 'warm';
const ids = z.array(z.string().min(1)).nonempty().transform(values => values.sort());
export const expected = z.strictObject({
  tree: z.string().regex(/^[a-f0-9]{40}$/),
  assurance: z.enum(['differentially-verified', 'built-and-audited']),
  tasks: ids, units: ids,
  dispatches: z.record(z.string().min(1), z.int().positive()).refine(value => Object.keys(value).length > 0),
});
type Evidence = z.infer<typeof expected>;

// Both CLIs receive the same bytes. The recordings differ only because the two
// replay protocols have different fixture keys and response envelopes.
export const workload = z.looseObject({
  source: z.looseObject({ path: z.literal('source') }),
  target: z.looseObject({ outputPath: z.literal('target'), commands: z.looseObject({
    build: z.string().min(1), test: z.string().min(1), testRunner: z.string().min(1),
  }) }),
  pipeline: z.looseObject({ stateDir: z.literal('state') }),
  verification: z.looseObject({ offlineVerify: z.literal(true) }),
  agents: z.strictObject({ runtime: z.literal('replay'), replayDir: z.literal('replay'), concurrency: z.int().positive() }),
});

export function inventory(root: string) {
  const hash = createHash('sha256');
  let bytes = 0;
  assert(lstatSync(root).isDirectory(), `Not a fixture directory: ${root}`);
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()) {
    const path = join(root, file);
    const stat = lstatSync(path);
    assert(!file.split('/').includes('.git') && (stat.isDirectory() || stat.isFile()), `Unsafe fixture: ${file}`);
    hash.update(JSON.stringify([file, stat.mode & 0o111, stat.isDirectory() ? null : stat.size]));
    if (stat.isFile()) {
      bytes += stat.size;
      hash.update(readFileSync(path));
    }
  }
  assert(bytes, `Empty fixture: ${root}`);
  return hash.digest('hex');
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_LAZY_FETCH: '1' },
  }).trim();
}

export function ledger(db: DatabaseSync, engine: Engine, commit: string, tree: string, output: string): Evidence {
  assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  const old = engine === 'baseline';
  const names = (sql: string) => db.prepare(sql).all().map(row => row.name);
  const delivery = old
    ? `SELECT 1 FROM safe_points s JOIN exports e USING(commit_oid) JOIN run_meta r ON r.active_commit=s.commit_oid
       WHERE r.status='completed' AND s.name='final' AND s.current_record=1 AND s.active_line=1
       AND e.confirmed_at IS NOT NULL AND e.ref=? AND e.commit_oid=? AND s.tree_oid=?`
    : `SELECT 1 FROM current d JOIN exports e ON e.acceptance=d.id AND e.oid=d.oid JOIN tips t ON t.id=d.id
       WHERE d.name='final' AND t.stream='head' AND e.error IS NULL AND e.ended IS NOT NULL
       AND EXISTS(SELECT 1 FROM sessions WHERE outcome='completed') AND e.ref=? AND e.oid=? AND d.tree=?`;
  assert(db.prepare(delivery).get(ref, commit, tree), 'Delivery does not match the completed ledger head');
  const cold = old
    ? `SELECT 1 FROM verification_runs WHERE status='passed' AND cold=1 AND tree_oid=? AND verification_tree_oid=tree_oid`
    : `SELECT 1 FROM verifications v JOIN current d USING(attempt) JOIN gates g ON g.verification=v.id
       WHERE d.name='final' AND v.subject=? AND v.actual=v.subject AND v.kind='cold' AND v.ended IS NOT NULL
       AND g.name='cold-test' AND g.passed=1 AND NOT EXISTS(SELECT 1 FROM gates WHERE verification=v.id AND passed<>1)`;
  assert(db.prepare(cold).get(tree), 'Missing final cold verification');
  const debt = db.prepare(old
    ? `SELECT count(*) n,sum(status<>'discharged') unresolved FROM obligations`
    : `SELECT count(*) n,sum(s.status<>'satisfied') unresolved FROM shard_settlements s JOIN current d USING(attempt)
       WHERE d.name='final'`).get();
  assert(debt?.n && debt.unresolved === 0, 'Missing, waived or unresolved obligations');
  const assurance = old ? /Assurance level:\s*([\w-]+)/.exec(output)?.[1] :
    db.prepare(`SELECT 1 FROM gates g JOIN verifications v ON g.verification=v.id JOIN current d USING(attempt)
      WHERE d.name='final' AND v.kind='cold' AND v.subject=? AND g.name='oracle-verify' AND g.passed=1`).get(tree)
      ? 'differentially-verified' : 'built-and-audited';
  const tasks = names(old ? `SELECT task_id name FROM tasks WHERE status='integrated'`
    : `SELECT substr(name,6) name FROM current WHERE name LIKE 'task:%'`);
  const units = names(old ? `SELECT unit_id name FROM units WHERE status='certified' AND certificate_id IS NOT NULL`
    : `SELECT c.unit name FROM certificates c JOIN tips t ON t.id=c.acceptance AND t.stream='unit:'||c.unit`);
  const calls = db.prepare(old
    ? `SELECT role,count(*) n,sum(status IS NOT 'ok' OR duration_ms IS NULL OR
       dispatch_json->>'backend' IS NOT 'replay') failed FROM invocations GROUP BY role`
    : `SELECT a.role,count(*) n,sum(i.error IS NOT NULL OR i.ended IS NULL OR i.metadata->>'backend' IS NOT 'replay') failed
       FROM invocations i JOIN assignments a ON a.id=i.assignment GROUP BY a.role`).all();
  assert(calls.every(row => row.failed === 0), 'Failed, incomplete or non-replay dispatch');
  return expected.parse({ tree, tasks, units, assurance, dispatches: Object.fromEntries(calls.map(row => [row.role, row.n])) });
}

function size(path: string) {
  return readdirSync(path, { recursive: true, encoding: 'utf8' }).reduce((sum, file) => {
    const stat = lstatSync(join(path, file));
    return sum + (stat.isFile() ? stat.size : 0);
  }, 0);
}

export interface Sample {
  evidence: Evidence;
  runMs: number;
  exportMs: number;
  ledgerBytes: number;
  walBytes: number;
  retainedBytes: number;
}

export function trial(engine: Engine, checkout: string, fixture: string, config: Buffer,
  hashes: Record<Engine | 'source', string>, cache: Cache): Sample {
  workload.parse(JSON.parse(config.toString()));
  const cwd = mkdtempSync(resolve('.paired-'));
  try {
    for (const input of ['source', engine] as const) {
      const dest = join(cwd, input === 'source' ? 'source' : 'replay');
      cpSync(join(fixture, input), dest, { recursive: true });
      assert.equal(inventory(dest), hashes[input], `Changed ${input} inputs`);
    }
    writeFileSync(join(cwd, 'migration.config.json'), config);
    const home = join(cwd, 'home');
    mkdirSync(home);
    const env = {
      PATH: [dirname(process.execPath), join(checkout, 'node_modules/.bin'),
        ...(process.env.PATH ?? '').split(delimiter).filter(p => p && !p.includes('node_modules'))].join(delimiter),
      HOME: home, CI: '1', LC_ALL: 'C', TZ: 'UTC', npm_config_offline: 'true',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', NODE_COMPILE_CACHE: join(cwd, 'compile-cache'),
    };
    const cli = (...args: string[]) => execFileSync(process.execPath, [join(checkout, 'dist/index.js'), ...args],
      { cwd, env, encoding: 'utf8', timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
    if (cache === 'warm') {
      cli('--help');
      assert(size(env.NODE_COMPILE_CACHE) > 0, 'Node compile cache was not primed');
    }
    const start = performance.now();
    const output = cli('run', '-c', 'migration.config.json');
    const migrated = performance.now();
    cli('export', 'safe:final', '--ref', ref, '-c', 'migration.config.json');
    const exported = performance.now();
    const target = join(cwd, 'target');
    const clone = join(cwd, 'delivery');
    git(cwd, 'clone', '--quiet', '--no-local', '--single-branch', '--branch', 'qualification', target, clone);
    const commit = git(clone, 'rev-parse', 'HEAD');
    assert.equal(commit, git(target, 'rev-parse', ref));
    const tree = git(clone, 'rev-parse', 'HEAD^{tree}');
    assert.equal(inventory(join(cwd, 'source')), hashes.source, 'Source changed during replay');
    assert.equal(inventory(join(cwd, 'replay')), hashes[engine], 'Replay inputs changed during migration');
    const state = join(cwd, 'state');
    const files = readdirSync(state, { recursive: true, encoding: 'utf8' }).filter(name => /(^|\/)run\.db$/.test(name));
    assert.equal(files.length, 1, 'Expected one isolated ledger');
    const file = join(state, files[0]);
    const ledgerBytes = statSync(file).size;
    const walBytes = statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0;
    const retainedBytes = size(state) + size(target);
    using db = new DatabaseSync(file, { readOnly: true });
    return { evidence: ledger(db, engine, commit, tree, output), runMs: migrated - start, exportMs: exported - migrated,
      ledgerBytes, walBytes, retainedBytes };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function distribution(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const median = (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const q = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { median, iqr: q(0.75) - q(0.25), max: sorted.at(-1) };
}

export function compare(contract: Evidence, cache: Cache, run: (engine: Engine) => Sample) {
  const samples: Record<Engine, Sample[]> = { baseline: [], candidate: [] };
  for (let pair = 0; pair < pairs; pair++) {
    for (const engine of pair % 2 ? engines.toReversed() : engines) {
      const sample = run(engine);
      assert.deepEqual(sample.evidence, contract, `${cache} pair ${pair + 1} ${engine}: expected ${JSON.stringify(contract)}, got ${JSON.stringify(sample.evidence)}`);
      assert(sample.runMs > 0);
      samples[engine].push(sample);
    }
  }
  const metrics = ['runMs', 'exportMs', 'ledgerBytes', 'walBytes', 'retainedBytes'] as const;
  const summary = (engine: Engine) => Object.fromEntries(metrics.map(key =>
    [key, distribution(samples[engine].map(sample => sample[key]))]));
  const original = summary('baseline'), candidate = summary('candidate');
  const pairedRatio = distribution(samples.candidate.map((sample, i) => sample.runMs / samples.baseline[i].runMs));
  const medianRatio = candidate.runMs.median / original.runMs.median;
  return { cache, pairs, baseline: original, candidate, pairedRatio, medianRatio, regression: medianRatio > 1.05 || pairedRatio.median > 1.05 };
}

if (import.meta.main) {
  const [external, input] = process.argv.slice(2);
  assert(external && input, 'Usage: npm run test:paired -- <built-baseline-checkout> <replay-workload>');
  const fixture = realpathSync(input);
  const roots = { baseline: realpathSync(external), candidate: resolve(import.meta.dirname, '../..') };
  assert.equal(git(roots.baseline, 'rev-parse', '--show-toplevel'), roots.baseline, 'Expected a baseline checkout root');
  assert.equal(git(roots.baseline, 'rev-parse', 'HEAD'), baseline, 'Wrong comparison revision');
  assert.equal(git(roots.baseline, 'status', '--porcelain', '--untracked-files=no'), '', 'Dirty baseline');
  const config = readFileSync(join(fixture, 'migration.config.json'));
  workload.parse(JSON.parse(config.toString()));
  const contract = expected.parse(JSON.parse(readFileSync(join(fixture, 'expected.json'), 'utf8')));
  const hashes = { source: inventory(join(fixture, 'source')), baseline: inventory(join(fixture, 'baseline')),
    candidate: inventory(join(fixture, 'candidate')) };
  const builds = { baseline: inventory(join(roots.baseline, 'dist')), candidate: inventory(join(roots.candidate, 'dist')) };
  console.log(JSON.stringify({ baseline, builds, hashes, contract, node: process.version, git: git(fixture, '--version'),
    config: createHash('sha256').update(config).digest('hex') }));
  for (const cache of ['cold', 'warm'] as const) {
    const result = compare(contract, cache, engine => trial(engine, roots[engine], fixture, config, hashes, cache));
    console.log(JSON.stringify(result));
    if (result.regression) process.exitCode = 1;
  }
  for (const engine of engines) assert.equal(inventory(join(roots[engine], 'dist')), builds[engine], 'Build changed during qualification');
}
