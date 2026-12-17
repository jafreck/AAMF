import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../../src/logging/logger.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { runStage0 } from '../../../src/pipeline/stages/stage0/index.js';
import { parseMigrationSpec, type ObligationRecord } from '../../../src/spec/index.js';
import { ObligationLedger } from '../../../src/verification/index.js';
import { RunLedger } from '../../../src/workspace/index.js';

const scratch = join(process.cwd(), 'tmp', 'stage0-tests');
const directories: string[] = [];
const ledgers: RunLedger[] = [];

function obligation(id: string, status: ObligationRecord['status'] = 'open'): ObligationRecord {
  return { id, kind: 'source-file', subject: `${id}.c`, status };
}

async function fixture(obligations: readonly ObligationRecord[], initial: readonly ObligationRecord[] = []) {
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'case-'));
  directories.push(root);
  const source = join(root, 'source');
  const target = join(root, 'target');
  const stateDir = join(root, 'state');
  await Promise.all([mkdir(source), mkdir(target), mkdir(stateDir)]);
  const ledger = new RunLedger(join(stateDir, 'run.db'));
  ledgers.push(ledger);
  ledger.initRun({ runId: 'stage0', planHash: 'plan', activeCommit: '1'.repeat(40) });
  for (const ob of initial) ledger.upsertObligation(0, ob);
  const obligationLedger = new ObligationLedger({ initialRecords: initial });
  const list = vi.spyOn(ledger, 'listObligations');
  const upsert = vi.spyOn(ledger, 'upsertObligation');
  const seed = vi.spyOn(obligationLedger, 'seed');
  const safePoint = {
    name: 'init', kind: 'stage' as const, generation: 0,
    commitOid: '1'.repeat(40), treeOid: '2'.repeat(40), unitCerts: [], createdAt: '2026-01-01T00:00:00.000Z',
  };
  const gitRepo = {
    ensureRepository: vi.fn(async () => undefined),
    getTipCommit: vi.fn(async () => safePoint.commitOid),
    getCommitTree: vi.fn(async () => safePoint.treeOid),
    recordSafePoint: vi.fn(async () => safePoint),
  };
  const progress = {
    setStage: vi.fn(),
    onSafePointRecorded: vi.fn(),
    writeSnapshot: vi.fn(async () => undefined),
  };
  const sourceIndex = {
    fingerprint: 'fingerprint', summary: { files: obligations.length }, fileSccs: [],
    obligations, mcpUrl: '',
  };
  const sourceIndexService = { index: vi.fn(async () => sourceIndex) };
  const context = {
    spec: parseMigrationSpec({ projectName: 'stage0', source: { path: source, language: 'c' }, target: { outputPath: target, language: 'rust' } }),
    gitRepo, ledger, obligationLedger, progress, sourceIndexService, stateDir,
    getGeneration: () => 0,
    logger: new Logger({ logDir: join(stateDir, 'logs'), level: 'warn', console: false }),
  } as unknown as PipelineContext;
  return { context, ledger, obligationLedger, list, upsert, seed, gitRepo, progress, safePoint, stateDir, sourceIndexService };
}

afterEach(async () => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Stage 0 obligation seeding', () => {
  it('queries SQLite once for 1,000 obligations and inserts each unique ID once, including reruns', async () => {
    const obligations = Array.from({ length: 1_000 }, (_, i) => obligation(`source-file:${i}`));
    const { context, ledger, obligationLedger, list, upsert, seed, gitRepo, progress, safePoint, stateDir, sourceIndexService } =
      await fixture([...obligations, obligations[0]!, obligations[500]!]);

    expect(await runStage0(context)).toEqual({
      safePointCommit: safePoint.commitOid, safePointTree: safePoint.treeOid,
      fingerprint: 'fingerprint', obligationsSeeded: 1_000,
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(upsert).toHaveBeenCalledTimes(1_000);
    expect(seed).toHaveBeenCalledTimes(1_000);
    expect(ledger.listObligations()).toHaveLength(1_000);
    expect(obligationLedger.list()).toHaveLength(1_000);
    expect(gitRepo.recordSafePoint).toHaveBeenCalledWith(ledger, expect.objectContaining({ name: 'init', generation: 0 }));
    expect(progress.onSafePointRecorded).toHaveBeenCalledWith('init', 'stage');
    expect(sourceIndexService.index).toHaveBeenCalledWith(context.spec);
    expect(JSON.parse(await readFile(join(stateDir, 'analysis', 'source-summary.json'), 'utf8'))).toEqual({ files: 1_002 });

    list.mockClear();
    upsert.mockClear();
    seed.mockClear();
    expect((await runStage0(context)).obligationsSeeded).toBe(0);
    expect(list).toHaveBeenCalledTimes(1);
    expect(upsert).not.toHaveBeenCalled();
    expect(seed).not.toHaveBeenCalled();
  });

  it('preserves existing SQLite and in-memory statuses without reseeding', async () => {
    const existing = { ...obligation('existing', 'discharged'), evidenceTreeOid: '3'.repeat(40), evidence: 'verified' };
    const waived = { ...obligation('waived', 'waived'), waiverReason: 'operator: waiver' };
    const unverified = { ...obligation('unverified', 'unverified'), evidence: 'platform unavailable' };
    const { context, ledger, obligationLedger, list, upsert, seed } =
      await fixture([obligation('existing'), obligation('waived'), obligation('unverified'), obligation('memory'), obligation('new')], [existing, waived, unverified]);
    obligationLedger.seed([obligation('memory')]);
    obligationLedger.markUnverified('memory', 'in memory');
    seed.mockClear();

    expect((await runStage0(context)).obligationsSeeded).toBe(1);
    expect(list).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls.map(([, ob]) => ob)).toEqual([
      { ...obligation('memory', 'unverified'), evidence: 'in memory' },
      obligation('new'),
    ]);
    expect(seed).toHaveBeenCalledTimes(1);
    expect(obligationLedger.get('existing')).toEqual(existing);
    expect(obligationLedger.get('waived')).toEqual(waived);
    expect(obligationLedger.get('unverified')).toEqual(unverified);
    expect(ledger.listObligations()).toEqual(expect.arrayContaining([
      existing, waived, unverified, { ...obligation('memory', 'unverified'), evidence: 'in memory' },
    ]));
  });

  it('does not reseed SQLite-only records in an empty in-memory ledger', async () => {
    const existing = { ...obligation('existing', 'unverified'), evidence: 'unavailable' };
    const { context, ledger, obligationLedger, upsert, seed } = await fixture([obligation('existing')], [existing]);
    obligationLedger.remove('existing');
    expect((await runStage0(context)).obligationsSeeded).toBe(0);
    expect(seed).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(ledger.listObligations()).toEqual([existing]);
  });
});
