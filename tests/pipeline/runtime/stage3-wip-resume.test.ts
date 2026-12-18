import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceIndexResult } from '../../../src/analysis/index.js';
import { AamfRuntime } from '../../../src/pipeline/index.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { runStage3 } from '../../../src/pipeline/stages/stage3/index.js';
import { STAGE_NODE_IDS } from '../../../src/spec/stage-ids.js';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe('ordinary Stage 3 resume WIP cleanup', () => {
  it('retires the consumed revision before a post-commit crash and leaves later WIP untouched on resume', async () => {
    const root = join(process.cwd(), '.audit-state-tests', `stage3-wip-${process.pid}`);
    dirs.push(root);
    const source = join(root, 'source');
    const target = join(root, 'target');
    const state = join(root, 'state');
    await mkdir(source, { recursive: true });
    await mkdir(target, { recursive: true });
    const runId = 'wip-resume';
    const repo = new GitWorkspaceRepo({ targetRoot: target, stateDir: state, runId });
    const ledger = new RunLedger(join(state, 'run.db'));
    const init = await repo.initRun(ledger, { planHash: 'plan' });
    ledger.bindFrozenPlan(0, {
      planHash: 'plan', units: [{ id: 'u', name: 'U', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] }],
      tasks: [{ id: 't', unitId: 'u', name: 'T', description: '', sourceFiles: [], symbolNames: [], ownedPaths: ['crates/u'], dependsOn: [],
        difficulty: 'low', estimatedLines: 1, acceptanceCriteria: [] }],
      effectiveParallelWidth: 1, serializationRatio: 1, createdAt: new Date().toISOString(),
    }, 'fake');
    const wipDir = join(root, 'wip');
    await mkdir(join(wipDir, 'crates/u/src'), { recursive: true });
    await writeFile(join(wipDir, 'crates/u/src/lib.rs'), 'pub fn published() {}\n');
    const wipTree = await repo.writeTreeFromDir(wipDir);
    const wip = await repo.saveUnitWip({ ledger, treeOid: wipTree, expectedOldCommit: '', accepted: { kind: 'task', taskId: 't' }, state: {
      version: 1, runId, generation: 0, planHash: 'plan', unitId: 'u', mode: 'stateful-unit-branch',
      forkCommit: init.commitOid, forkTreeOid: init.treeOid, zeroSpine: false, dependencyVersions: {}, updatedAt: new Date().toISOString(),
    } });
    const operationId = `unit-publish:${createHash('sha256').update(JSON.stringify([runId, 0, 'u', wipTree])).digest('hex')}`;
    repo.setFaultInjector({ afterProjection: ({ kind }) => { if (kind === 'unit-publish') throw new Error('crash'); } });
    await expect(repo.promote(ledger, { opId: operationId, generation: 0, planHash: 'plan', kind: 'unit-publish', unitId: 'u',
      expectedParentCommit: init.commitOid, candidateTreeOid: wipTree, resultTreeOid: init.treeOid,
      unitMeta: { consumedUnitCommit: wip.commitOid, status: 'certified', unitVersion: 1, dependencyVersions: {}, evidenceClass: 'unit-tests-only', prerequisiteContracts: {} },
      unitVersionRefs: [{ unitId: 'u', version: 1 }],
    })).rejects.toThrow('crash');
    const published = ledger.getIntent(operationId)!.commitOid;
    expect(ledger.getHead()).toBe(published);
    expect(ledger.getUnitTip('u')).toBe(published);
    repo.setFaultInjector(undefined);
    expect(await repo.loadUnitWip('u', { generation: 0, planHash: 'plan' }, ledger)).toBeUndefined();
    expect(ledger.listObjectPins().some(pin => pin.holder === 'wip:u')).toBe(false);
    ledger.close();

    const spec = parseMigrationSpec({ projectName: 'wip-resume', source: { path: source, language: 'c' },
      target: { outputPath: target, language: 'rust' }, pipeline: { stateDir: state }, agents: { runtime: 'replay' } });
    const sourceIndexService = { index: async () => ({
      dbPath: '', fingerprint: 'fake', summary: {} as SourceIndexResult['summary'],
      graph: { branch: 'main', rootDir: source, files: [], symbols: [], callEdges: [], typeRefs: [], relationships: [],
        fileByPath: new Map(), pathByFileId: new Map(), symbolsByFile: new Map(), symbolById: new Map(),
        symbolMetricsById: new Map(), fileCallAdjacency: new Map(), fileSccs: [] },
      fileSccs: [], obligations: [], moduleDocsDir: '', mcpUrl: '', close: async () => undefined,
    }) };
    const runtime = new AamfRuntime(spec, { runId, sourceIndexService, recipe: { id: 'wip-resume', description: 'Stage 3 resume', buildFlow: () => defineFlow<PipelineContext>('wip-resume', [
      step<PipelineContext>({ id: STAGE_NODE_IDS.stage3, run: async ({ context }) => runStage3(context) }),
    ]) } });

    const resumed = await runtime.resume();
    expect(resumed.stage3?.certifiedUnits.map((cert) => cert.unitId)).toContain('u');
    const observer = new RunLedger(join(state, 'run.db'), { readOnly: true });
    expect(observer.getUnitWip('u', 0)).toBeUndefined();
    expect(wip.commitOid).not.toBe(observer.getHead());
    expect(observer.getHead()).toBe(published);
    expect(observer.getUnitTip('u')).toBe(published);

    await writeFile(join(wipDir, 'crates/u/src/lib.rs'), 'pub fn unpublished() {}\n');
    const nextTree = await repo.writeTreeFromDir(wipDir);
    const nextWriter = new RunLedger(join(state, 'run.db'));
    nextWriter.startSession({ sessionId: 'wip-fixture', generation: 0, pid: process.pid, hostname: 'fixture', command: 'retry' });
    const nextWip = await repo.saveUnitWip({ ledger: nextWriter, treeOid: nextTree, expectedOldCommit: '', state: {
      ...wip.state, updatedAt: new Date().toISOString(),
    } });
    nextWriter.close();
    const second = new AamfRuntime(spec, { runId, sourceIndexService, recipe: {
      id: 'wip-resume-2', description: 'Stage 3 resume again', buildFlow: () => defineFlow<PipelineContext>('wip-resume-2', [
        step<PipelineContext>({ id: STAGE_NODE_IDS.stage3, run: async ({ context }) => runStage3(context) }),
      ]),
    } });
    await second.resume();
    expect(observer.getUnitWip('u', 0)?.commitOid).toBe(nextWip.commitOid);
    observer.close();
  });
});
