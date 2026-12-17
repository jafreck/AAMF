import { mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it } from 'vitest';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { STAGE_NODE_IDS } from '../../../src/pipeline/stages/ids.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { migrationPolicy } from '../../../src/policy/index.js';
import type { SourceIndexResult } from '../../../src/analysis/index.js';
import { GitWorkspaceRepo, RunLedger, RunLockSet } from '../../../src/workspace/index.js';

const dirs: string[] = [];
const exec = promisify(execFile);
let sequence = 0;
async function harness() {
  const root = join(process.cwd(), '.audit-state-tests', `runtime-${process.pid}-${sequence++}`);
  dirs.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const state = join(root, 'state');
  await mkdir(source, { recursive: true });
  await mkdir(target, { recursive: true });
  const spec = parseMigrationSpec({ projectName: 'state-recovery', source: { path: source, language: 'c' },
    target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state, confinement: { enabled: false } }, agents: { runtime: 'replay' } });
  return { root, source, target, state, spec };
}

afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('runtime state recovery', () => {
  it('releases locks and closes SQLite when resource initialization fails', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, { runId: 'startup', enableTargetIndex: false,
      createWorktreePool: () => { throw new Error('worktree startup failed'); } });
    await expect(runtime.run()).rejects.toThrow('worktree startup failed');
    const locks = await RunLockSet.acquire({ stateDir: h.state, targetPath: h.target, projectName: 'state-recovery', runId: 'startup' });
    await locks.release();
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getRunMeta()).toBeUndefined();
    ledger.close();
  });

  it('resumes real Git legacy dotted run and unit refs without orphaning them', async () => {
    const h = await harness();
    const runId = 'sample.run';
    const unitId = 'unit.core';
    const git = async (args: string[], input?: string) => {
      const child = exec('git', ['-C', h.target, ...args], { encoding: 'utf8', env: {
        ...process.env, GIT_AUTHOR_NAME: 'Legacy', GIT_AUTHOR_EMAIL: 'legacy@example.com',
        GIT_COMMITTER_NAME: 'Legacy', GIT_COMMITTER_EMAIL: 'legacy@example.com',
      } });
      if (input !== undefined) child.child.stdin?.end(input);
      return (await child).stdout.trim();
    };
    await git(['init', '--quiet']);
    const tree = await git(['mktree'], '');
    const receipt = { version: 1, opId: `init-${runId}`, runId, generation: 0, planHash: 'legacy-plan', kind: 'stage',
      expectedParentCommit: '0'.repeat(40), resultTreeOid: tree, prerequisiteReceipts: [], authoredDelta: { added: [], modified: [], deleted: [] },
      wiringPaths: [], gateEvidence: [], timestamp: '2026-01-01T00:00:00.000Z' };
    const commit = await git(['commit-tree', tree], `aamf: init integration\n\n---AAMF-RECEIPT-BEGIN---\n${JSON.stringify(receipt)}\n---AAMF-RECEIPT-END---\n`);
    const integration = `refs/aamf/runs/${runId}/integration`;
    const unitRef = `refs/aamf/runs/${runId}/units/${unitId}`;
    const certRef = `refs/aamf/runs/${runId}/certs/${unitId}`;
    const versionRef = `refs/aamf/runs/${runId}/unit-versions/${unitId}/v1`;
    for (const ref of [integration, unitRef, certRef, versionRef]) await git(['update-ref', ref, commit]);
    const ledger = new RunLedger(join(h.state, 'run.db'));
    ledger.initRun({ runId, planHash: 'legacy-plan', activeCommit: commit });
    ledger.recordUnitCertificate(0, { unitId, generation: 0, planHash: 'legacy-plan', treeOid: tree, commitOid: commit,
      status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {}, checks: [], certifiedAt: receipt.timestamp });
    ledger.close();

    const runtime = new AamfRuntime(h.spec, { runId, enableTargetIndex: false, recipe: {
      id: 'legacy-resume', description: 'legacy resume', buildFlow: () => defineFlow<PipelineContext>('legacy-resume', [
        step<PipelineContext>({ id: 'noop', run: async () => undefined }),
      ]),
    } });
    const resumed = await runtime.resume();
    expect(resumed.runId).toBe(runId);
    for (const ref of [integration, unitRef, certRef, versionRef]) expect(await git(['rev-parse', '--verify', ref])).toBe(commit);
    const repo = new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId });
    expect(repo.integrationRef).toBe(integration);
    expect(repo.unitRef(unitId)).toBe(unitRef);
    expect(repo.unitCertRef(unitId)).toBe(certRef);
    expect(repo.unitVersionRef(unitId, 1)).toBe(versionRef);
    expect(repo.unitWipRef(unitId, 0)).toContain(`refs/aamf/runs/${runId}/gen-0/unit-wip/`);
    expect(await repo.getTipCommit()).toBe(commit);
    expect(await repo.getUnitTip(unitId)).toBe(commit);
    expect((await repo.readReceipt(commit)).runId).toBe(runId);
  });

  it('restores completed stage outputs and cache key from durable checkpoints', async () => {
    const h = await harness();
    let invocations = 0;
    const observed: string[] = [];
    const runtime = new AamfRuntime(h.spec, { runId: 'outputs', enableTargetIndex: false, recipe: {
      id: 'state-outputs', description: 'output recovery', buildFlow: (ctx) => {
        if (ctx.cacheKey) observed.push(ctx.cacheKey);
        return defineFlow<PipelineContext>('state-outputs', [step<PipelineContext>({ id: STAGE_NODE_IDS.stage2, run: async ({ context }) => {
          invocations++;
          const output = { safePointCommit: 'one', safePointTree: 'two', plan: { planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1,
            serializationRatio: 1, createdAt: new Date().toISOString() }, cacheKey: 'persisted-cache', cacheSeedPromoted: true };
          context.stage2 = output;
          return output;
        } })]);
      },
    } });
    const first = await runtime.run();
    expect(first.stage2?.cacheKey).toBe('persisted-cache');
    const ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.getStageOutputs('state-outputs', 0)[STAGE_NODE_IDS.stage2]).toMatchObject({ cacheKey: 'persisted-cache' });
    ledger.close();
    const resumed = await runtime.resume();
    expect(resumed.stage2?.cacheKey).toBe('persisted-cache');
    expect(invocations).toBe(1);
    expect(observed).toContain('persisted-cache');
  });

  it('cleans durable invalidated obligations on repeated no-receipt retries after fencing', async () => {
    const h = await harness();
    const runtime = new AamfRuntime(h.spec, {
      runId: 'retry-cleanup', enableTargetIndex: false,
      sourceIndexService: { index: async () => ({
        dbPath: '', fingerprint: 'fake', summary: {} as SourceIndexResult['summary'],
        graph: { branch: 'main', rootDir: h.source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
          fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
          symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
        fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
      }) },
      migrationPolicy: { ...migrationPolicy, retry: { ...migrationPolicy.retry, invalidation: () => ({
        tasks: new Set<string>(), units: new Set<string>(), paths: new Set<string>(), firstBadIndex: -1, touches: () => false,
      }) } },
      recipe: { id: 'retry-cleanup', description: 'empty plan', buildFlow: () => defineFlow<PipelineContext>('retry-cleanup', [
        step<PipelineContext>({ id: 'noop', run: async () => undefined }),
      ]) },
    });
    await runtime.run();
    await mkdir(join(h.state, 'plan'), { recursive: true });
    await writeFile(join(h.state, 'plan', 'frozen-plan.json'), JSON.stringify({
      planHash: 'plan', units: [], tasks: [], effectiveParallelWidth: 1, serializationRatio: 1, createdAt: new Date().toISOString(),
    }));
    let ledger = new RunLedger(join(h.state, 'run.db'));
    const tip = ledger.getRunMeta()!.activeCommit;
    const tree = await new GitWorkspaceRepo({ targetRoot: h.target, stateDir: h.state, runId: 'retry-cleanup' }).getCommitTree(tip);
    ledger.upsertObligation(0, { id: 'audit-debt:u:first', kind: 'audit-debt', subject: 'debt', unitId: 'u', status: 'open' });
    ledger.upsertObligation(0, { id: 'source:u', kind: 'source-file', subject: 'source.c', unitId: 'u', status: 'discharged', evidenceTreeOid: tip });
    const recovery = ledger.beginRecovery({ id: 'retry:target:0', kind: 'retry', target: 'target', reason: 'retry',
      oldTip: tip, oldGeneration: 0, targetCommit: tip, treeOid: tree, preservedUnitCerts: [], preservedTasks: [], invalidatedUnits: ['u'] });
    ledger.fenceRecovery(recovery.id);
    ledger.close();

    expect((await runtime.retry('target')).status).toBe('completed');
    ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.listObligations().find((ob) => ob.id === 'audit-debt:u:first')).toBeUndefined();
    expect(ledger.listObligations().find((ob) => ob.id === 'source:u')?.status).toBe('open');
    ledger.upsertObligation(1, { id: 'audit-debt:u:again', kind: 'audit-debt', subject: 'debt', unitId: 'u', status: 'open' });
    ledger.close();

    expect((await runtime.retry('target')).status).toBe('completed');
    ledger = new RunLedger(join(h.state, 'run.db'));
    expect(ledger.listObligations().find((ob) => ob.id === 'audit-debt:u:again')).toBeUndefined();
    ledger.close();
  });
});
