import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { RunLedger } from '../../../src/workspace/index.js';
import { oracleFailure, oracleFinding } from '../../helpers/oracle-report.js';
import { createStage45Harness, makeResolverOk, SIMPLE_TWO_UNITS, writeTargetFile } from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage4-expansion-resume');
afterAll(harness.cleanup);

it('rejects unauthorized wiring edits and repartitions the reported expansion after resume', async () => {
  const ws = await harness.setupWorkspace({ label: 'wiring', units: SIMPLE_TWO_UNITS, stage4ParallelWidth: 2, maxConvergenceRounds: 2 });
  const a = 'crates/u1/src/impl_u1.rs';
  const b = 'crates/u2/src/impl_u2.rs';
  const wiring = 'shared/wiring.rs';
  const starts: string[] = [];
  const runtime = ws.makeRuntime({
    resolver: async (req) => {
      const alpha = req.prompt.includes('alpha mismatch');
      const beta = req.prompt.includes('beta mismatch');
      starts.push(`${req.attempt}:${alpha}:${beta}`);
      if (req.attempt === 1 && alpha) {
        await writeTargetFile(req.cwd, a, '// out-of-scope package\n');
        await writeTargetFile(req.cwd, wiring, '// UNAUTHORIZED\n');
        return { json: {
          status: 'completed', summary: 'Wiring is required',
          blockedFindings: [{ findingId: 'oracle-verify:verify:alpha', reason: 'ownership', requiredPaths: [wiring] }],
        } };
      }
      if (req.attempt === 1) return makeResolverOk('No repair yet');
      expect(alpha && beta).toBe(true);
      expect(await readFile(join(req.cwd, a), 'utf8')).not.toContain('out-of-scope package');
      await expect(readFile(join(req.cwd, wiring), 'utf8')).rejects.toThrow();
      for (const path of [a, b, wiring]) await writeTargetFile(req.cwd, path, '// FIXED\n');
      return makeResolverOk('Fixed both sides and their wiring');
    },
  }, async (req) => {
    if (req.command !== 'verify-oracle' || (await readFile(join(req.cwd, a), 'utf8')).includes('FIXED')) return undefined;
    return oracleFailure([
      oracleFinding('alpha', a, 'alpha mismatch'),
      { ...oracleFinding('beta', b, 'beta mismatch'), repairPaths: [b, wiring] },
    ]);
  });
  await expect(runtime.run({ until: 'oracle' })).rejects.toThrow('failed after 2 attempt');
  const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
  try { expect(ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair')).toHaveLength(0); }
  finally { ledger.close(); }
  const resumed = await runtime.resume({ until: 'oracle' });
  expect(resumed.stage4?.operatorOraclePassed).toBe(true);
  expect(starts.sort()).toEqual(['1:false:true', '1:true:false', '3:true:true']);
});
