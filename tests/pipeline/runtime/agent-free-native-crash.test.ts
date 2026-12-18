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
import { nativeMigrationCuts, type NativeMigrationCut } from '../../helpers/migration-crash-cuts.js';

const worker = fileURLToPath(new URL('../../helpers/migration-crash-child.ts', import.meta.url));
const Cut = z.object({ type: z.literal('cut'), cut: z.enum(nativeMigrationCuts), opId: z.string().optional(), commitOid: z.string().optional() });

function startWorker(root: string, cut: NativeMigrationCut, action: 'interrupt' | 'resume', signal: AbortSignal) {
  const child = fork(worker, [root, cut, action], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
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

it.each(nativeMigrationCuts)('recovers real Git and SQLite after SIGKILL at %s', async boundary => {
  const deadline = AbortSignal.timeout(25_000);
  const root = await mkdtemp(join(tmpdir(), 'aamf-agent-free-crash-'));
  const stateDir = join(root, 'state');
  const targetRoot = join(root, 'target');
  const operatorFile = join(targetRoot, 'operator.txt');
  await writeFixture(targetRoot, 'operator.txt', 'operator checkout remains untouched\n');
  const workers: ReturnType<typeof startWorker>[] = [];
  try {
    const interrupted = startWorker(root, boundary, 'interrupt', deadline);
    workers.push(interrupted);
    const cut = Cut.parse(await interrupted.message);
    expect(cut.cut).toBe(boundary);
    expect(interrupted.child.kill('SIGKILL')).toBe(true);
    expect(await interrupted.exited).toEqual([null, 'SIGKILL']);

    const mid = readLedger(stateDir, ledger => ({
      meta: ledger.getRunMeta(),
      intent: cut.opId ? ledger.getIntent(cut.opId) : undefined,
      recovery: ledger.getRecovery(),
      verified: ledger.getSafePoint('verified'),
      final: ledger.getSafePoint('final'),
      privateTip: ledger.getFinalization(ledger.getRunMeta()!.generation),
      adopted: ledger.getSafePoint('native-adopt'),
      docs: ledger.listInvocations().filter(invocation => invocation.role === 'doc-writer'),
      owner: ledger.getSession(ledger.getOwnerSessionId() ?? ''),
      integrated: ledger.listTasks().filter(task => task.status === 'integrated'),
    }));
    if (!mid.meta) throw new Error('Missing durable run metadata at the crash cut');
    const git = new GitWorkspaceRepo({ targetRoot, stateDir, runId: mid.meta.runId });
    expect(mid.owner).toMatchObject({ pid: interrupted.child.pid, exitStatus: 'running' });
    const tip = mid.meta.activeCommit;
    switch (boundary) {
      case 'unit.before-commit':
        // The candidate is pinned in Git but run.db never accepted it.
        expect(await git.listPinRefs()).toContain(cut.commitOid);
        expect(mid.intent).toBeUndefined();
        expect(tip).not.toBe(cut.commitOid);
        expect(mid.integrated).toHaveLength(0);
        break;
      case 'unit.after-projection':
        expect(tip).toBe(cut.commitOid);
        expect(mid.intent).toMatchObject({ commitOid: cut.commitOid });
        expect(mid.integrated).toHaveLength(1);
        break;
      case 'unit.after-task-wip': {
        const generation = mid.meta.generation;
        const wip = readLedger(stateDir, ledger => ledger.getUnitWip('core', generation));
        expect(wip).toMatchObject({ commitOid: cut.commitOid, work: [{ kind: 'task', taskId: expect.any(String), commitOid: cut.commitOid }] });
        expect(mid.integrated).toHaveLength(0);
        break;
      }
      case 'rewind.after-fence':
        expect(mid.recovery).toMatchObject({ id: cut.opId, state: 'fenced', generation: 1 });
        expect(tip).toBe(mid.recovery?.oldTip);
        break;
      case 'adopt.before-commit':
        expect(await git.listPinRefs()).toContain(cut.commitOid);
        expect(tip).not.toBe(cut.commitOid);
        expect(mid.intent).toBeUndefined();
        expect(mid.adopted).toBeUndefined();
        break;
      case 'stage4.serial-repair.after-commit':
      case 'stage5.cold-repair.after-commit':
        expect(tip).toBe(cut.commitOid);
        expect(mid.intent).toMatchObject({ kind: 'repair', commitOid: cut.commitOid });
        expect(mid.verified).toBeUndefined();
        break;
      case 'stage5.final-role-repair.after-commit':
      case 'stage5.before-acceptance':
        expect(tip).toBe(mid.verified?.commitOid);
        expect(mid.final).toBeUndefined();
        expect(mid.intent).toBeUndefined();
        expect(mid.privateTip).toBeDefined();
        expect(await git.listPinRefs()).toContain(mid.privateTip!.commitOid);
        if (boundary === 'stage5.final-role-repair.after-commit') {
          expect(mid.privateTip!.commitOid).toBe(cut.commitOid);
          readLedger(stateDir, ledger => {
            const revision = mid.privateTip!;
            const repair = ledger.listFinalizationReceipts(revision.id).find(row => row.commitOid === cut.commitOid)!;
            const batch = ledger.getRemediationBatch(revision.generation, repair.receipt.remediation!.batchId);
            expect(batch?.finalizationId).toBe(revision.id);
            expect(batch?.decisions).toEqual(repair.receipt.remediation!.packages);
            expect(batch?.batch.lastPromotedCommit).toBe(cut.commitOid);
            expect(ledger.getCommittedReceipts().some(row => row.commitOid === cut.commitOid)).toBe(false);
          });
        }
        break;
      case 'stage5.after-acceptance':
        expect(tip).toBe(mid.final?.commitOid);
        expect(tip).toBe(cut.commitOid);
        expect(mid.privateTip).toBeUndefined();
        break;
      case 'stage5.after-verified':
        expect(mid.verified?.commitOid).toBe(cut.commitOid);
        expect(tip).toBe(cut.commitOid);
        break;
      case 'stage5.before-doc-writer': {
        expect(mid.verified?.commitOid).toBe(tip);
        expect(mid.privateTip?.phase).toBe('doc-writer');
        const files = await git.readTreeEntries(await git.getCommitTree(mid.privateTip!.commitOid));
        expect(files.has('packages/core/src/increment.e2e.test.ts')).toBe(true);
        expect(files.has('migration-notes.md')).toBe(false);
        expect(mid.docs.map(invocation => invocation.status)).toEqual(['pending']);
        break;
      }
    }
    await expect(readFile(join(stateDir, 'run.lock'), 'utf8')).resolves.toContain('"pid"');

    const resumed = startWorker(root, boundary, 'resume', deadline);
    workers.push(resumed);
    expect(await resumed.message).toMatchObject({ type: 'resumed', status: 'completed', assurance: 'differentially-verified' });
    expect(await resumed.exited, resumed.stderr()).toEqual([0, null]);
    const end = readLedger(stateDir, ledger => ({
      meta: ledger.getRunMeta(),
      starts: ledger.listInvocations().filter(invocation => invocation.role === 'implementer'),
      audited: ledger.listInvocations().filter(invocation => invocation.role === 'auditor' && invocation.stage === 5),
      docs: ledger.listInvocations().filter(invocation => invocation.role === 'doc-writer'),
      repairs: ledger.listInvocations().filter(invocation => invocation.role === 'resolver'),
      repairReceipts: ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair'),
      privateRepairs: mid.privateTip && ledger.listFinalizationReceipts(mid.privateTip.id).filter(({ receipt }) => receipt.kind === 'repair'),
      e2e: ledger.listInvocations().filter(invocation => invocation.role === 'e2e-tester'),
      recovery: ledger.getRecovery(),
      adopted: ledger.getSafePoint('native-adopt'),
      intent: cut.opId ? ledger.getIntent(cut.opId) : undefined,
      oldOwner: ledger.getSession(mid.owner!.sessionId),
      final: ledger.getSafePoint('final'),
    }));
    if (boundary === 'unit.after-projection') expect(end.intent).toMatchObject({ commitOid: cut.commitOid });
    if (boundary === 'adopt.before-commit') {
      // An unaccepted adoption is never reconstructed from Git on resume.
      expect(end.adopted).toBeUndefined();
      expect([...await git.readTreeEntries(end.final!.treeOid)].map(([path]) => path)).not.toContain('operator-adopted.txt');
    }
    if (boundary === 'rewind.after-fence') expect(end.recovery).toMatchObject({ state: 'done', generation: 1 });
    if (boundary === 'stage5.after-verified') expect(end.audited).toHaveLength(1);
    if (boundary === 'stage4.serial-repair.after-commit' || boundary === 'stage5.cold-repair.after-commit' || boundary === 'stage5.final-role-repair.after-commit') {
      const isPrivate = boundary === 'stage5.final-role-repair.after-commit';
      if (isPrivate) expect(end.intent).toBeUndefined();
      else expect(end.intent).toMatchObject({ commitOid: cut.commitOid });
      expect(end.repairs).toHaveLength(1);
      const repairs = isPrivate ? end.privateRepairs! : end.repairReceipts;
      expect(repairs).toHaveLength(1);
      const { commitOid, receipt } = repairs[0]!;
      expect(commitOid).toBe(cut.commitOid);
      if (boundary !== 'stage4.serial-repair.after-commit') {
        expect(receipt.gateEvidence).toEqual(expect.arrayContaining([
          expect.objectContaining({ passed: true, treeOid: receipt.resultTreeOid, evidence: expect.objectContaining({ gateKind: 'oracle' }) }),
        ]));
        expect(end.audited).toHaveLength(2); // Initial discovery, then re-audit of the repaired tree.
      }
      if (boundary === 'stage5.final-role-repair.after-commit') expect(end.docs.map(({ status }) => status)).toEqual(['ok']);
    }
    if (mid.privateTip || boundary === 'stage5.after-acceptance') {
      expect(end.e2e).toHaveLength(1);
      expect(readLedger(stateDir, ledger => ledger.getFinalization(mid.meta!.generation))).toBeUndefined();
      expect(readLedger(stateDir, ledger => ledger.listReceiptsSince(mid.verified!.commitOid, end.final!.commitOid)))
        .toMatchObject([{ commitOid: end.final!.commitOid, receipt: { kind: 'stage', resultTreeOid: end.final!.treeOid } }]);
    }
    if (boundary === 'stage5.before-doc-writer') {
      const files = await git.readTreeEntries(end.final!.treeOid);
      expect(files.has('packages/core/src/increment.e2e.test.ts')).toBe(true);
      expect(files.has('migration-notes.md')).toBe(true);
      expect(end.docs.map(invocation => invocation.status).sort()).toEqual(['interrupted', 'ok']);
    }
    expect(end.starts).toHaveLength(1);
    expect(end.oldOwner?.exitStatus).toBe('interrupted');
    expect(end.final?.commitOid).toBe(end.meta?.activeCommit);
    const snapshot = await projectRunState(stateDir);
    expect(snapshot).toMatchObject({ runStatus: 'completed' });
    if (boundary === 'unit.before-commit' && snapshot) {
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
