import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import {
  GitWorkspaceRepo,
  RunLedger,
  StaleGenerationError,
} from '../../src/workspace/index.js';
import {
  LedgerCheckpointAdapter,
  STAGE3_FLOW_ID,
} from '../../src/pipeline/index.js';
import type { UnitCertificate } from '../../src/spec/contracts.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'pipeline-tests', 'checkpoint-adapter');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('pipeline/checkpoint-adapter (LedgerCheckpointAdapter)', () => {
  it('saves snapshots with generation fencing and rejects stale generations with StaleGenerationError', async () => {
    const root = await makeTempDir('gen-fence');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');

    const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-cp-1' });
    const init = await gitRepo.initIntegration({ planHash: 'plan-h1', generation: 0 });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({
      runId: 'run-cp-1',
      planHash: 'plan-h1',
      activeCommit: init.commitOid,
      generation: 0,
    });

    try {
      let workerGen = 0;
      const adapter = new LedgerCheckpointAdapter({
        ledger,
        gitRepo,
        getExpectedGeneration: () => workerGen,
      });

      const snapshot: FlowCheckpointSnapshot<Record<string, unknown>> = {
        flowId: 'aamf-v2-migration',
        status: 'running',
        startedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        completedExecutionIds: ['aamf-v2-migration/stage0-index-baseline'],
        outputs: { 'stage0-index-baseline': { ok: true } },
        executionOutputs: { 'aamf-v2-migration/stage0-index-baseline': { ok: true } },
      };

      await adapter.save(snapshot);
      const loaded = await adapter.load('aamf-v2-migration');
      expect(loaded?.completedExecutionIds).toEqual(['aamf-v2-migration/stage0-index-baseline']);

      // Simulate a rewind bumping generation to 1 while an old worker still holds generation 0
      ledger.bumpGeneration(init.commitOid, 'test rewind');

      await expect(adapter.save(snapshot)).rejects.toBeInstanceOf(StaleGenerationError);

      // New generation worker saves cleanly
      workerGen = 1;
      await adapter.save(snapshot);
      const reloaded = await adapter.load('aamf-v2-migration');
      expect(reloaded?.completedExecutionIds).toEqual(['aamf-v2-migration/stage0-index-baseline']);
    } finally {
      ledger.close();
    }
  });

  it('derives Stage 3 completedExecutionIds strictly from committed Git receipts and ignores spoofed snapshot flags', async () => {
    const root = await makeTempDir('git-receipts');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const workDir = join(root, 'work');
    await mkdir(workDir, { recursive: true });

    const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-cp-2' });
    const init = await gitRepo.initIntegration({ planHash: 'plan-h2', generation: 0 });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({
      runId: 'run-cp-2',
      planHash: 'plan-h2',
      activeCommit: init.commitOid,
      generation: 0,
    });

    try {
      // Promote task t1 via 4-step Git CAS protocol
      await writeFile(join(workDir, 'a.ts'), 'export const a = 1;\n');
      const t1Tree = await gitRepo.writeTreeFromDir(workDir);
      const t1Promoted = await gitRepo.promote(ledger, {
        generation: 0,
        planHash: 'plan-h2',
        kind: 'task',
        taskId: 't1',
        unitId: 'u1',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t1Tree,
        authoredDelta: { added: ['a.ts'], modified: [], deleted: [] },
      });

      // Record a valid unit certificate ref for u1
      const cert: UnitCertificate = {
        unitId: 'u1',
        generation: 0,
        planHash: 'plan-h2',
        treeOid: t1Promoted.treeOid,
        commitOid: t1Promoted.commitOid,
        status: 'certified',
        unitVersion: 1,
        dependencyVersions: {},
        evidenceClass: 'unit-tests-only',
        prerequisiteContracts: {},
        checks: [],
        certifiedAt: new Date().toISOString(),
      };
      await gitRepo.recordUnitCertificate(ledger, { generation: 0, cert });

      // Corrupt/spoof saved flow snapshot claiming t2 (uncommitted!) is completed while omitting t1
      ledger.saveFlowSnapshot(0, STAGE3_FLOW_ID, {
        flowId: STAGE3_FLOW_ID,
        status: 'running',
        startedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        completedExecutionIds: [`${STAGE3_FLOW_ID}/task:t2`],
        outputs: { 'task:t2': { spoofed: true } },
        executionOutputs: { [`${STAGE3_FLOW_ID}/task:t2`]: { spoofed: true } },
      });

      const adapter = new LedgerCheckpointAdapter({
        ledger,
        gitRepo,
        getExpectedGeneration: () => ledger.getRunMeta()!.generation,
      });

      const loaded = await adapter.load(STAGE3_FLOW_ID);
      expect(loaded).not.toBeNull();
      // Only Git-proven t1 and certified unit u1 are returned; spoofed t2 is excluded!
      expect(loaded!.completedExecutionIds).toEqual([
        `${STAGE3_FLOW_ID}/task:t1`,
        `${STAGE3_FLOW_ID}/unit-gate:u1`,
      ]);
      expect(loaded!.outputs['task:t2']).toBeUndefined();
      expect(loaded!.executionOutputs[`${STAGE3_FLOW_ID}/task:t1`]).toBeDefined();

      // Now rewind to an earlier safe point (no certs preserved) -> completedExecutionIds cleared!
      await gitRepo.recordSafePoint(ledger, {
        generation: 0,
        name: 'skeleton',
        kind: 'stage',
        commitOid: init.commitOid,
        treeOid: init.treeOid,
        unitCerts: [],
      });
      await gitRepo.rewindToSafePoint(ledger, 'skeleton');

      const afterRewind = await adapter.load(STAGE3_FLOW_ID);
      expect(afterRewind).toBeNull();
    } finally {
      ledger.close();
    }
  });
});
