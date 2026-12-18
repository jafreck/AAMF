// Usage after npm run build: node scripts/probe-git-publish.mjs [compiled dist directory]
// Counts Git processes for an uncontended unit publish, session-start integrity verification, and an export.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

const dist = resolve(process.argv[2] ?? 'dist');
const { GitWorkspaceRepo, MergeQueue, RunLedger, WorktreePool } =
  await import(pathToFileURL(join(dist, 'workspace', 'index.js')).href);
const { readUnitDependencyVersions } =
  await import(pathToFileURL(join(dist, 'pipeline', 'stages', 'stage3', 'unit-lifecycle.js')).href);
const root = resolve('tmp', `git-publish-probe-${randomUUID()}`);
const stateDir = join(root, 'state');
const targetRoot = join(root, 'target');
const source = join(root, 'source');
const runId = 'probe';
const planHash = 'probe-plan';
const repo = new GitWorkspaceRepo({ targetRoot, stateDir, runId });
const initialTrace = process.env.GIT_TRACE2_EVENT;
await mkdir(join(source, 'app'), { recursive: true });
let ledger;

async function measure(name, operation) {
  const trace = join(root, `${name}.jsonl`);
  process.env.GIT_TRACE2_EVENT = trace;
  const start = performance.now();
  const result = await operation();
  const elapsedMs = Math.round(performance.now() - start);
  const lines = (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const starts = lines.filter(({ event }) => event === 'start');
  const byCommand = {};
  for (const { argv } of starts) {
    const command = argv.find((arg, index) => index > 0 && !arg.startsWith('-') && argv[index - 1] !== '-c');
    byCommand[command] = (byCommand[command] ?? 0) + 1;
  }
  console.log(JSON.stringify({ operation: name, gitProcesses: starts.length, byCommand, elapsedMs }));
  return result;
}

try {
  const gitDir = await repo.ensureRepository();
  ledger = new RunLedger(join(stateDir, 'run.db'));
  const init = await repo.initRun(ledger, { planHash });
  const dependsOn = ['core', 'formats', 'transport'];
  for (const id of dependsOn) {
    ledger.upsertUnit(0, { unitId: id, targetPath: id, status: 'certified', unitVersion: 1, unitCommit: init.commitOid });
  }
  await writeFile(join(source, 'app', 'unit.txt'), 'published file\n');
  const treeOid = await repo.writeTreeFromDir(source);
  const dependencies = () => readUnitDependencyVersions({ gitRepo: repo, ledger }, { dependsOn }, init.commitOid);
  const pinnedDependencyVersions = await dependencies();
  const worktreePool = new WorktreePool({ gitDir, stateDir, runId });
  const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool });
  const result = await measure('unit-publish', () => queue.submitUnitBranch({
    generation: 0,
    planHash,
    unitId: 'app',
    unitVersion: 1,
    baseCommit: init.commitOid,
    authoredTreeOid: treeOid,
    ownedUnitPaths: ['app'],
    pinnedDependencyVersions,
    getCurrentUpstreamTips: dependencies,
    initialGateResults: [{ gateName: 'unit-build', tier: 1, passed: true, treeOid, durationMs: 1, findings: [] }],
    buildUnitMeta: ({ dependencyVersions }) => ({
      status: 'certified', unitVersion: 1, dependencyVersions, evidenceClass: 'unit-tests-only', prerequisiteContracts: {},
    }),
    recordSafeCut: { nextCutName: () => 'cut-1' },
  }));
  assert.equal(result.status, 'merged');

  // Session start: a fresh repo handle validates every ledger-held object and sweeps orphan pins.
  delete process.env.GIT_TRACE2_EVENT;
  const reader = new GitWorkspaceRepo({ targetRoot, stateDir, runId });
  await reader.ensureRepository();
  await measure('verify-integrity', () => reader.verifyIntegrity(ledger));
  const head = ledger.getHead();
  await measure('export', () => reader.exportRef({ ref: 'refs/heads/probe-export', commitOid: head }));
  assert.equal(await reader.getRef('refs/heads/probe-export'), head);
} finally {
  if (initialTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
  else process.env.GIT_TRACE2_EVENT = initialTrace;
  ledger?.close();
  await rm(root, { recursive: true, force: true });
}
