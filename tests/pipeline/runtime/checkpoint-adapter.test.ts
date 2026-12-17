import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FlowCheckpointSnapshot } from '@cadre-dev/framework/flow';
import {
  GitWorkspaceRepo,
  RunLedger,
  StaleGenerationError,
} from '../../../src/workspace/index.js';
import {
  DEFAULT_FLOW_ID,
  LedgerCheckpointAdapter,
  collectActiveLineReceipts,
} from '../../../src/pipeline/index.js';
import type { UnitCertificate } from '../../../src/spec/contracts.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline-tests', 'checkpoint-adapter');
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
        flowId: DEFAULT_FLOW_ID,
        status: 'running',
        startedAt: '2026-12-08T00:00:00.000Z',
        updatedAt: '2026-12-08T00:01:00.000Z',
        completedExecutionIds: [`${DEFAULT_FLOW_ID}/stage0-index-baseline`],
        outputs: { 'stage0-index-baseline': { ok: true } },
        executionOutputs: { [`${DEFAULT_FLOW_ID}/stage0-index-baseline`]: { ok: true } },
      };

      await adapter.save(snapshot);
      const loaded = await adapter.load(DEFAULT_FLOW_ID);
      expect(loaded?.completedExecutionIds).toEqual([`${DEFAULT_FLOW_ID}/stage0-index-baseline`]);

      // Simulate a rewind bumping generation to 1 while an old worker still holds generation 0
      ledger.bumpGeneration(init.commitOid, 'test rewind');

      await expect(adapter.save(snapshot)).rejects.toBeInstanceOf(StaleGenerationError);

      // New generation worker saves cleanly
      workerGen = 1;
      await adapter.save(snapshot);
      const reloaded = await adapter.load(DEFAULT_FLOW_ID);
      expect(reloaded?.completedExecutionIds).toEqual([`${DEFAULT_FLOW_ID}/stage0-index-baseline`]);
    } finally {
      ledger.close();
    }
  });

  it('collects active-line Git receipts and clears them cleanly on safe-point rewind', async () => {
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
      await writeFile(join(workDir, 'a.ts'), 'export const a = 1;\n');
      const t1Tree = await gitRepo.writeTreeFromDir(workDir);
      const t1Promoted = await gitRepo.promote(ledger, {
        generation: 0,
        planHash: 'plan-h2',
        kind: 'unit-publish',
        unitId: 'u1',
        expectedParentCommit: init.commitOid,
        resultTreeOid: t1Tree,
        authoredDelta: { added: ['a.ts'], modified: [], deleted: [] },
      });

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

      const active = await collectActiveLineReceipts(gitRepo);
      expect(active.receipts.map((r) => `${r.receipt.kind}:${r.receipt.unitId ?? 'root'}`)).toEqual([
        'stage:root',
        'unit-publish:u1',
      ]);

      await gitRepo.recordSafePoint(ledger, {
        generation: 0,
        name: 'skeleton',
        kind: 'stage',
        commitOid: init.commitOid,
        treeOid: init.treeOid,
        unitCerts: [],
      });
      await gitRepo.rewindToSafePoint(ledger, 'skeleton');

      const afterRewind = await collectActiveLineReceipts(gitRepo);
      expect(afterRewind.receipts.some((r) => r.receipt.kind === 'unit-publish')).toBe(false);
    } finally {
      ledger.close();
    }
  });
});
