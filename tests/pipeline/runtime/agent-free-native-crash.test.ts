import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';
import { projectRunState } from '../../../src/observability/run-state-projector.js';
import { exportRecordedVisualization } from '../../../src/observability/visualizer-export.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const worker = fileURLToPath(new URL('../../helpers/migration-crash-child.ts', import.meta.url));
const Cut = z.object({ type: z.literal('cut'), opId: z.string(), commitOid: z.string() });

function startWorker(root: string, operation: string, signal: AbortSignal) {
  const child = fork(worker, [root, operation], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += String(chunk).slice(0, 2048); });
  child.stdout?.resume();
  const exited = once(child, 'close');
  const message = Promise.race([
    once(child, 'message', { signal }).then(([data]: unknown[]) => data),
    exited.then(([code, signal]) => { throw new Error(`Migration child exited before rendezvous (${code ?? signal}): ${stderr}`); }),
  ]);
  return { child, exited, message, stderr: () => stderr };
}

function readLedger<T>(stateDir: string, read: (ledger: RunLedger) => T): T {
  const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
  try { return ledger.readSnapshot(() => read(ledger)); }
  finally { ledger.close(); }
}

it.each(['after-git-cas', 'after-projection'] as const)('recovers real Git and SQLite after SIGKILL %s', async operation => {
  const deadline = AbortSignal.timeout(25_000);
  const root = await mkdtemp(join(tmpdir(), 'aamf-agent-free-crash-'));
  const stateDir = join(root, 'state');
  const targetRoot = join(root, 'target');
  const operatorFile = join(targetRoot, 'operator.txt');
  await writeFixture(targetRoot, 'operator.txt', 'operator checkout remains untouched\n');
  const workers: ReturnType<typeof startWorker>[] = [];
  try {
    const interrupted = startWorker(root, operation, deadline);
    workers.push(interrupted);
    const cut = Cut.parse(await interrupted.message);
    expect(interrupted.child.kill('SIGKILL')).toBe(true);
    expect(await interrupted.exited).toEqual([null, 'SIGKILL']);

    const mid = readLedger(stateDir, ledger => ({
      meta: ledger.getRunMeta(),
      intent: ledger.getIntent(cut.opId),
      owner: ledger.getSession(ledger.getOwnerSessionId() ?? ''),
      integrated: ledger.listTasks().filter(task => task.status === 'integrated'),
    }));
    if (!mid.meta) throw new Error('Missing durable run metadata at the crash cut');
    const git = new GitWorkspaceRepo({ targetRoot, stateDir, runId: mid.meta.runId });
    expect(await git.getTipCommit()).toBe(cut.commitOid);
    expect(mid.owner).toMatchObject({ pid: interrupted.child.pid, exitStatus: 'running' });
    expect(mid.intent?.state).toBe(operation === 'after-git-cas' ? 'pending' : 'committed');
    expect(mid.integrated).toHaveLength(operation === 'after-git-cas' ? 0 : 1);
    await expect(readFile(join(stateDir, 'run.lock'), 'utf8')).resolves.toContain('"pid"');

    const resumed = startWorker(root, 'resume', deadline);
    workers.push(resumed);
    expect(await resumed.message).toMatchObject({ type: 'resumed', status: 'completed', assurance: 'differentially-verified' });
    expect(await resumed.exited, resumed.stderr()).toEqual([0, null]);
    const end = readLedger(stateDir, ledger => ({
      meta: ledger.getRunMeta(),
      starts: ledger.listInvocations().filter(invocation => invocation.role === 'implementer'),
      intent: ledger.getIntent(cut.opId),
      oldOwner: ledger.getSession(mid.owner!.sessionId),
      final: ledger.getSafePoint('final'),
    }));
    expect(end.intent).toMatchObject({ state: 'committed', commitOid: cut.commitOid });
    expect(end.starts).toHaveLength(1);
    expect(end.oldOwner?.exitStatus).toBe('interrupted');
    expect(end.final?.commitOid).toBe(end.meta?.activeCommit);
    const snapshot = await projectRunState(stateDir);
    expect(snapshot).toMatchObject({ runStatus: 'completed' });
    if (operation === 'after-git-cas' && snapshot) {
      const html = await exportRecordedVisualization(snapshot, stateDir);
      expect(html).toContain(mid.meta.runId);
      expect(html).toContain('"runStatus":"completed"');
    }
    expect(await readFile(operatorFile, 'utf8')).toBe('operator checkout remains untouched\n');
    await expect(readFile(join(stateDir, 'run.lock'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
});
