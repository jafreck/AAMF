import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SourceIndexResult } from '../../../src/analysis/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { runStage3 } from '../../../src/pipeline/stages/stage3/index.js';
import { STAGE_NODE_IDS } from '../../../src/pipeline/stages/ids.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';

const cleanup = vi.hoisted(() => vi.fn());
vi.mock('../../../src/pipeline/stages/stage3/unit.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/pipeline/stages/stage3/unit.js')>();
  const real = (actual as typeof actual & {
    cleanupPublishedUnitWip?: (ctx: PipelineContext, unitId: string, generation: number) => Promise<void>;
  }).cleanupPublishedUnitWip;
  return { ...actual, cleanupPublishedUnitWip: real
    ? (...args: [PipelineContext, string, number]) => { cleanup(...args); return real(...args); }
    : cleanup };
});

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('ordinary Stage 3 resume WIP cleanup', () => {
  it('clears published WIP after a Git CAS crash without manually invoking the helper', async () => {
    const root = join(process.cwd(), '.audit-state-tests', `stage3-wip-${process.pid}`);
    dirs.push(root);
    const source = join(root, 'source');
    const target = join(root, 'target');
    const state = join(root, 'state');
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    const runId = 'wip-resume';
    const repo = new GitWorkspaceRepo({ targetRoot: target, stateDir: state, runId });
    const init = await repo.initIntegration({ planHash: 'plan' });
    const ledger = new RunLedger(join(state, 'run.db'));
    ledger.initRun({ runId, planHash: 'plan', activeCommit: init.commitOid });
    await mkdir(join(state, 'plan'), { recursive: true });
    await writeFile(join(state, 'plan', 'frozen-plan.json'), JSON.stringify({
      planHash: 'plan', units: [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] }],
      tasks: [{ id: 't', unitId: 'u', name: 'T', description: '', sourceFiles: [], symbolNames: [], ownedPaths: ['crates/u'], dependsOn: [],
        difficulty: 'low', estimatedLines: 1, acceptanceCriteria: [] }],
      effectiveParallelWidth: 1, serializationRatio: 1, createdAt: new Date().toISOString(),
    }));
    const wip = await repo.saveUnitWip({ treeOid: init.treeOid, expectedOldCommit: '', state: {
      version: 1, runId, generation: 0, planHash: 'plan', unitId: 'u', mode: 'stateful-unit-branch',
      forkCommit: init.commitOid, forkTreeOid: init.treeOid, completedTaskIds: ['t'], spineDone: false, integrateDone: true,
      wiringDeltas: [], dischargedObligationIds: [], updatedAt: new Date().toISOString(),
    } });
    cleanup.mockImplementation(async (ctx: PipelineContext, unitId: string, generation: number, ...extra: unknown[]) => {
      if (extra.length > 0) return;
      const saved = await ctx.gitRepo.loadUnitWip(unitId, { generation, planHash: ctx.getRunPlanHash() });
      if (saved && ctx.ledger.getCommittedReceipts().some((entry) => entry.receipt.opId === 'publish-u')) {
        await ctx.gitRepo.clearUnitWip(unitId, generation, saved.commitOid);
      }
    });
    repo.setFaultInjector({ afterGitCas: ({ kind }) => { if (kind === 'unit-publish') throw new Error('crash'); } });
    await expect(repo.promote(ledger, { opId: 'publish-u', generation: 0, planHash: 'plan', kind: 'unit-publish', unitId: 'u',
      expectedParentCommit: init.commitOid, candidateTreeOid: init.treeOid, resultTreeOid: init.treeOid,
      unitMeta: { status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {} },
    })).rejects.toThrow('crash');
    expect(await repo.loadUnitWip('u', { generation: 0, planHash: 'plan' })).toBeDefined();
    ledger.close();

    const spec = parseMigrationSpec({ projectName: 'wip-resume', source: { path: source, language: 'c' },
      target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state, confinement: { enabled: false } }, agents: { runtime: 'replay' } });
    const runtime = new AamfRuntime(spec, { runId, enableTargetIndex: false, sourceIndexService: { index: async () => ({
      dbPath: '', fingerprint: 'fake', summary: {} as SourceIndexResult['summary'],
      graph: { branch: 'main', rootDir: source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
        fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
        symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
      fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
    }) }, recipe: { id: 'wip-resume', description: 'Stage 3 resume', buildFlow: () => defineFlow<PipelineContext>('wip-resume', [
      step<PipelineContext>({ id: STAGE_NODE_IDS.stage3, run: async ({ context }) => runStage3(context) }),
    ]) } });

    const resumed = await runtime.resume();
    expect(resumed.stage3?.certifiedUnits.map((cert) => cert.unitId)).toContain('u');
    expect(cleanup).toHaveBeenCalledWith(expect.anything(), 'u', 0);
    expect(await repo.loadUnitWip('u', { generation: 0, planHash: 'plan' })).toBeUndefined();
    expect(wip.commitOid).not.toBe(await repo.getTipCommit());
  });
});
