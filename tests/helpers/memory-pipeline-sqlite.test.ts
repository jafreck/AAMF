import { statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { newMemoryWorkspaceRoot } from './memory-workspace-fs.js';

it('lets a synchronous filesystem probe find an initialized virtual ledger before opening it', async () => {
  const root = newMemoryWorkspaceRoot();
  await mkdir(root, { recursive: true });
  const path = join(root, 'run.db');
  const writer = new RunLedger(path);
  try {
    writer.initRun({ runId: 'virtual-run', planHash: 'plan', activeCommit: 'commit', generation: 0 });
  } finally {
    writer.close();
  }

  const info = statSync(path);
  expect(info.isFile()).toBe(true);
  expect(info.size).toBeGreaterThan(0);
  const reader = new RunLedger(path, { readOnly: true });
  try {
    expect(reader.getRunMeta()?.runId).toBe('virtual-run');
  } finally {
    reader.close();
  }
});
