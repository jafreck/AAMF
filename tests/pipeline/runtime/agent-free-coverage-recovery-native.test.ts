import { execFile, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, rm, symlink } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { z } from 'zod';
import { STAGE4_FLOW_ID, STAGE4_STATE_METADATA_KEY } from '../../../src/pipeline/stages/stage4/index.js';
import { stage5ScopeFlowId, STAGE5_STATE_METADATA_KEY } from '../../../src/pipeline/stages/stage5/convergence-loop.js';
import { Stage4FlowStateSchema, Stage5FlowStateSchema } from '../../../src/spec/contracts.js';
import { GitWorkspaceRepo, RunLedger } from '../../../src/workspace/index.js';
import { extraUnitPath, makeRecoveryDirectory, readRecoveryLedger } from '../../helpers/coverage-recovery-fixture.js';
import { writeFixture } from '../../helpers/migration-fixture.js';

const exec = promisify(execFile);
const worker = fileURLToPath(new URL('../../helpers/coverage-recovery-child.ts', import.meta.url));
const Cut = z.object({
  type: z.literal('held'), commitOid: z.string(), opId: z.string().optional(),
  obligationId: z.string().optional(), workers: z.array(z.string()).optional(),
});

async function nativeScenario(run: (h: {
  root: string;
  start: (action: string, arg?: string) => ReturnType<typeof startWorker>;
  read: <T>(fn: (ledger: RunLedger) => T) => T;
  repo: () => GitWorkspaceRepo;
}) => Promise<void>) {
  const { root, close } = await makeRecoveryDirectory();
  const workers: ReturnType<typeof startWorker>[] = [];
  const read = <T>(fn: (ledger: RunLedger) => T) => readRecoveryLedger(root, fn);
  try {
    await run({
      root, read,
      repo: () => new GitWorkspaceRepo({
        stateDir: join(root, 'state'), targetRoot: join(root, 'target'), runId: read(ledger => ledger.getRunIdentity())!,
      }),
      start(action, arg) {
        const child = startWorker(root, action, arg);
        workers.push(child);
        return child;
      },
    });
  } finally {
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    }
    await close();
  }
}

function startWorker(root: string, action: string, arg?: string) {
  const child = fork(worker, [root, action, ...(arg ? [arg] : [])], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr = (stderr + String(chunk)).slice(-8192); });
  const exited = once(child, 'close');
  const messages: unknown[] = [];
  let arrived = Promise.withResolvers<void>();
  child.on('message', data => { messages.push(data); arrived.resolve(); });
  return {
    child, exited,
    async next(): Promise<unknown> {
      if (!messages.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            arrived.promise,
            exited.then(([code, signal]) => { throw new Error(`${action} exited before IPC (${code ?? signal}): ${stderr}`); }),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new Error(`${action} did not reach IPC rendezvous: ${stderr}`)), 25_000);
            }),
          ]);
        } finally { clearTimeout(timer); }
      }
      const message = messages.shift();
      if (!messages.length) arrived = Promise.withResolvers<void>();
      return message;
    },
    async killed() {
      expect(child.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual([null, 'SIGKILL']);
    },
    async done() { expect(await exited, stderr).toEqual([0, null]); },
  };
}

it('37: accepts exactly one unit receipt and version across SIGKILL before publication acknowledgment', async () => {
  await nativeScenario(async ({ start, read, repo }) => {
    const first = start('publish');
    const cut = Cut.parse(await first.next());
    const snapshot = () => read(ledger => ({
      head: ledger.getHead(),
      unit: ledger.getUnitTip('core'),
      intent: ledger.getIntent(cut.opId!),
      receipts: ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'unit-publish'),
      versions: ledger.listUnitVersions(),
      implementers: ledger.listInvocations().filter(invocation => invocation.role === 'implementer'),
    }));
    const accepted = snapshot();
    expect(accepted).toMatchObject({
      head: cut.commitOid, unit: cut.commitOid, intent: { commitOid: cut.commitOid },
      receipts: [{ commitOid: cut.commitOid }], versions: [{ commitOid: cut.commitOid, unitId: 'core' }],
      implementers: [{ status: 'ok' }],
    });
    expect(await repo().listPinRefs()).toContain(cut.commitOid);
    await first.killed();
    const second = start('resume-unit');
    expect(await second.next()).toMatchObject({ type: 'result', calls: [], result: { status: 'stopped' } });
    await second.done();
    expect(snapshot()).toEqual(accepted);
  });
}, 60_000);

it('38: resumes a partial Stage 4 parallel wave, replaying only the unfinished package', async () => {
  await nativeScenario(async ({ start, read, repo }) => {
    const first = start('stage4-wave');
    const cut = Cut.parse(await first.next());
    const firstPath = extraUnitPath('api');
    const secondPath = 'packages/core/src/increment.ts';
    const batch = () => {
      const snapshot = read(ledger => ledger.getFlowSnapshot(STAGE4_FLOW_ID)?.snapshot) as
        { metadata?: Record<string, unknown> } | undefined;
      const { activeBatch } = Stage4FlowStateSchema.parse(snapshot?.metadata?.[STAGE4_STATE_METADATA_KEY]);
      return read(ledger => ledger.getRemediationBatch(0, activeBatch!.batchId)!.batch);
    };
    const repairs = () => read(ledger => ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair'));
    const resolvers = () => read(ledger => ledger.listInvocations().filter(item => item.stage === 4 && item.role === 'resolver'));
    const before = batch()!;
    expect(before.packages).toMatchObject([
      { id: 'wp-1', status: 'promoted', targetUnits: ['api'], commitOid: cut.commitOid, modifiedFiles: [firstPath] },
      { id: 'wp-2', status: 'pending', targetUnits: ['core'] },
    ]);
    expect(cut.opId).toEqual(expect.stringContaining(`remediation:${before.batchId}:package:wp-1:attempt:`));
    expect(read(ledger => ledger.getHead())).toBe(cut.commitOid);
    expect(read(ledger => ledger.getSafePoint('oracle'))).toBeUndefined();
    const committed = repairs();
    expect(committed).toMatchObject([{
      commitOid: cut.commitOid, receipt: {
        opId: cut.opId, expectedParentCommit: before.preBatchCommit,
        authoredDelta: { added: [], modified: [firstPath], deleted: [] },
      },
    }]);
    const git = repo();
    const firstTree = committed[0]!.receipt.resultTreeOid;
    expect((await git.diffTrees(before.preBatchTree, firstTree)).map(diff => diff.path)).toEqual([firstPath]);
    const beforeCalls = resolvers();
    expect(beforeCalls.map(item => item.status).sort()).toEqual(['ok', 'pending']);
    await first.killed();

    const resumed = start('resume-stage4-wave');
    expect(await resumed.next()).toMatchObject({ type: 'held', scope: 'oracle:round-1:wp-2' });
    expect(batch()).toMatchObject({
      batchId: before.batchId, lastPromotedCommit: cut.commitOid, lastPromotedTree: firstTree,
      packages: [
        { id: 'wp-1', status: 'promoted', commitOid: cut.commitOid, modifiedFiles: [firstPath] },
        { id: 'wp-2', status: 'pending' },
      ],
    });
    expect(repairs()).toEqual(committed);
    resumed.child.send('release');
    expect(await resumed.next()).toMatchObject({ type: 'result', calls: ['resolver'], result: { status: 'stopped' } });
    await resumed.done();

    const after = repairs();
    expect(after).toHaveLength(2);
    expect(after.find(item => item.commitOid === cut.commitOid)).toEqual(committed[0]);
    const second = after.find(item => item.commitOid !== cut.commitOid)!;
    expect(second.receipt).toMatchObject({
      opId: expect.stringContaining(`remediation:${before.batchId}:package:wp-2:attempt:`),
      expectedParentCommit: cut.commitOid,
      authoredDelta: { added: [], modified: [secondPath], deleted: [] },
    });
    expect((await git.diffTrees(firstTree, second.receipt.resultTreeOid)).map(diff => diff.path)).toEqual([secondPath]);
    expect(read(ledger => ledger.getSafePoint('oracle'))).toMatchObject({
      commitOid: second.commitOid, treeOid: second.receipt.resultTreeOid,
    });
    const afterCalls = resolvers();
    expect(afterCalls).toHaveLength(3);
    expect(afterCalls.find(item => item.id === beforeCalls.find(call => call.status === 'ok')?.id)).toEqual(
      beforeCalls.find(call => call.status === 'ok'),
    );
    expect(afterCalls.find(item => item.id === beforeCalls.find(call => call.status === 'pending')?.id)?.status).toBe('interrupted');
    expect(afterCalls.find(item => !beforeCalls.some(call => call.id === item.id))?.status).toBe('ok');
  });
}, 90_000);

it('38: resumes a SIGKILLed atomic Stage 5 repair wave without replaying either package', async () => {
  await nativeScenario(async ({ start, read, repo }) => {
    const first = start('wave');
    const cut = Cut.parse(await first.next());
    expect(cut.workers).toHaveLength(2);
    const accepted = () => read(ledger => ({
      intent: ledger.getIntent(cut.opId!),
      receipts: ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair'),
      resolvers: ledger.listInvocations().filter(item => item.role === 'resolver'),
    }));
    const before = accepted();
    expect(read(ledger => ledger.getHead())).toBe(cut.commitOid);
    expect(read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();
    expect(before.intent).toMatchObject({ commitOid: cut.commitOid });
    expect(before.receipts).toHaveLength(1);
    expect(before.resolvers.map(item => item.status)).toEqual(['ok', 'ok']);
    const snapshot = read(ledger => ledger.getFlowSnapshot(stage5ScopeFlowId('verified'))?.snapshot) as
      { metadata?: Record<string, unknown> } | undefined;
    const { activeBatch } = Stage5FlowStateSchema.parse(snapshot?.metadata?.[STAGE5_STATE_METADATA_KEY]);
    const { batch, decisions } = read(ledger => ledger.getRemediationBatch(0, activeBatch!.batchId)!);
    expect(batch.lastPromotedCommit).toBe(cut.commitOid);
    expect(batch.packages.map(pkg => pkg.status)).toEqual(['promoted', 'promoted']);
    const receipt = before.receipts[0]!.receipt;
    expect(receipt.remediation?.batchId).toBe(batch?.batchId);
    expect(receipt.remediation?.packages).toEqual(decisions);
    expect(decisions.flatMap(d => d.modifiedFiles).sort()).toEqual(cut.workers);
    expect(decisions).toHaveLength(2);
    expect(receipt.gateEvidence).toContainEqual(expect.objectContaining({
      treeOid: receipt.resultTreeOid, passed: true, evidence: expect.objectContaining({ gateKind: 'oracle' }),
    }));
    await first.killed();
    const second = start('resume-wave');
    expect(await second.next()).toMatchObject({
      type: 'result', calls: expect.not.arrayContaining(['resolver']),
      result: { status: 'stopped', stage5: { assuranceLevel: 'differentially-verified' } },
    });
    await second.done();
    expect(accepted()).toEqual(before);
    expect(read(ledger => ledger.getSafePoint('verified')?.treeOid)).toBe(receipt.resultTreeOid);
    expect(await repo().listPinRefs()).toContain(cut.commitOid);
  });
}, 90_000);

it('39: a writer released after a native fence cannot publish or settle an obligation', async () => {
  await nativeScenario(async ({ start, read, repo, root }) => {
    const old = start('fence');
    const cut = Cut.parse(await old.next());
    const oldOwner = read(ledger => ledger.getOwnerSessionId());
    expect(oldOwner).toBeDefined();
    expect(read(ledger => ledger.getIntent(cut.opId!))).toBeUndefined();
    expect(await repo().listPinRefs()).toContain(cut.commitOid);
    const takeover = new RunLedger(join(root, 'state', 'run.db'));
    const sessionId = randomUUID();
    try {
      // Intentionally force a hand-off below the filesystem lock to exercise the ledger's second line of defense.
      takeover.startSession({ sessionId, generation: 0, pid: process.pid, hostname: hostname(), command: 'resume' });
      await expect(repo().rewindToSafePoint(takeover, 'skeleton')).resolves.toMatchObject({ generation: 1 });
      const fenced = read(ledger => ({
        head: ledger.getHead(), obligation: ledger.getObligation(cut.obligationId!), receipts: ledger.getCommittedReceipts(),
      }));
      old.child.send('release');
      expect(await old.next()).toMatchObject({
        type: 'settlement', accepted: false, error: expect.stringMatching(/Stale run ledger owner|StaleGenerationError/),
      });
      const rejected = z.object({ type: z.literal('error'), causes: z.array(z.string()) }).parse(await old.next());
      expect(rejected.causes.join('\n')).toMatch(/Stale run ledger owner|StaleGenerationError/);
      await old.done();
      expect(read(ledger => ({
        head: ledger.getHead(), obligation: ledger.getObligation(cut.obligationId!), receipts: ledger.getCommittedReceipts(),
      }))).toEqual(fenced);
      expect(read(ledger => ledger.getIntent(cut.opId!))).toBeUndefined();
      expect(read(ledger => ledger.getSession(oldOwner!)?.exitStatus)).toBe('interrupted');
    } finally {
      takeover.endSession(sessionId, { status: 'stopped' });
      takeover.close();
    }
  });
}, 60_000);

it.each(['pin', 'object'] as const)('40: missing native WIP %s fails integrity without reconstructing or sweeping unrelated pins', async missing => {
  await nativeScenario(async ({ start, read, repo, root }) => {
    const first = start('wip');
    const cut = Cut.parse(await first.next());
    await first.killed();
    const git = repo();
    const gitDir = await git.getGitDir();
    const saved = read(ledger => ledger.getUnitWip('core', 0));
    expect(saved).toMatchObject({ commitOid: cut.commitOid, work: [{ kind: 'task', taskId: expect.any(String), commitOid: cut.commitOid }] });
    const unrelated = read(ledger => ledger.getSafePoint('skeleton')!.commitOid);
    const otherPin = `refs/aamf/coverage-unrelated/${unrelated}`;
    await exec('git', ['--git-dir', gitDir, 'update-ref', otherPin, unrelated]);
    const orphan = await git.createLocalCheckpointCommit(unrelated, await git.getCommitTree(unrelated), 'unrelated pre-publication pin');
    await git.pinObjects([orphan]);
    const decoy = 'refs/heads/coverage-wip-decoy';
    await exec('git', ['--git-dir', gitDir, 'update-ref', decoy, cut.commitOid]);
    await writeFixture(root, 'state/unit-wip/core.json', JSON.stringify(saved));
    const beforePins = [...await git.listPinRefs()].sort();
    const loose = join(gitDir, 'objects', cut.commitOid.slice(0, 2), cut.commitOid.slice(2));
    if (missing === 'pin') await git.deletePinRefs([cut.commitOid]);
    else await rm(loose);
    const second = start('resume-wip');
    const error = z.object({ type: z.literal('error'), calls: z.array(z.string()), causes: z.array(z.string()) }).parse(await second.next());
    expect(error.calls).toEqual([]);
    expect(error.causes.join('\n')).toContain(`ObjectIntegrityError: run.db ${missing === 'pin' ? 'holds objects without pin refs' : 'refers to missing Git objects'}`);
    expect(error.causes.join('\n')).toContain(cut.commitOid);
    await second.done();
    expect(read(ledger => ledger.getUnitWip('core', 0))).toEqual(saved);
    expect([...await git.listPinRefs()].sort()).toEqual(beforePins.filter(oid => missing !== 'pin' || oid !== cut.commitOid));
    expect((await exec('git', ['--git-dir', gitDir, 'rev-parse', otherPin])).stdout.trim()).toBe(unrelated);
    expect((await exec('git', ['--git-dir', gitDir, 'rev-parse', decoy])).stdout.trim()).toBe(cut.commitOid);
    if (missing === 'object') await expect(access(loose)).rejects.toMatchObject({ code: 'ENOENT' });
  });
}, 60_000);

it('41: separate processes using aliased paths cannot both own the same native Git target', async () => {
  await nativeScenario(async ({ start, read, root }) => {
    const winner = start('lock-owner');
    Cut.parse(await winner.next());
    const alias = join(root, 'target-alias');
    await symlink(join(root, 'target'), alias);
    const first = await exec('git', ['-C', join(root, 'target'), 'rev-parse', '--absolute-git-dir']);
    const second = await exec('git', ['-C', alias, 'rev-parse', '--absolute-git-dir']);
    expect(second.stdout).toBe(first.stdout);
    const owned = read(ledger => ledger.listSessions());
    expect(owned).toMatchObject([{ pid: winner.child.pid, exitStatus: 'running' }]);
    const loser = start('lock-loser', alias);
    const error = z.object({ type: z.literal('error'), calls: z.array(z.string()), causes: z.array(z.string()) }).parse(await loser.next());
    expect(error.calls).toEqual([]);
    expect(error.causes.join('\n')).toContain('ActiveRunLockError');
    await loser.done();
    expect(read(ledger => ledger.listSessions())).toEqual(owned);
    await expect(access(join(root, 'loser-state', 'run.db'))).rejects.toMatchObject({ code: 'ENOENT' });
    winner.child.send('release');
    expect(await winner.next()).toMatchObject({ type: 'result', calls: ['architect'] });
    await winner.done();
  });
}, 60_000);

it('42: export SIGKILL after the ref move requires explicit idempotent retry; independent moves conflict', async () => {
  await nativeScenario(async ({ start, read, repo }) => {
    const initial = start('publish');
    const unit = Cut.parse(await initial.next());
    initial.child.send('release');
    expect(await initial.next()).toMatchObject({ type: 'result' });
    await initial.done();
    const state = () => read(ledger => {
      const { updatedAt: _updatedAt, ...meta } = ledger.getRunMeta()!;
      return {
        meta, points: ledger.listSafePoints(), obligations: ledger.listObligations(),
        units: ledger.listUnits(), receipts: ledger.getCommittedReceipts(), invocations: ledger.listInvocations(),
      };
    });
    const before = state();
    const ref = 'refs/heads/coverage-delivery';
    const move = start('export-cut');
    expect(await move.next()).toMatchObject({ type: 'held', ref, commitOid: unit.commitOid, changed: true });
    await move.killed();
    const pending = read(ledger => ledger.listExports());
    expect(pending).toMatchObject([{ ref, commitOid: unit.commitOid }]);
    expect(pending[0]?.confirmation).toBeUndefined();
    expect(await repo().getRef(ref)).toBe(unit.commitOid);
    const resumed = start('resume-unit');
    expect(await resumed.next()).toMatchObject({ type: 'result', calls: [] });
    await resumed.done();
    expect(state()).toEqual(before);
    expect(read(ledger => ledger.listExports())).toEqual(pending);
    const retry = start('export-retry');
    expect(await retry.next()).toMatchObject({ type: 'result', result: { ref, commitOid: unit.commitOid, changed: false } });
    await retry.done();
    expect(read(ledger => ledger.listExports())).toMatchObject([
      pending[0], { ref, confirmation: { changed: false, previous: unit.commitOid } },
    ]);

    const independent = read(ledger => ledger.getSafePoint('skeleton')!.commitOid);
    await exec('git', ['--git-dir', await repo().getGitDir(), 'update-ref', ref, independent, unit.commitOid]);
    const conflict = start('export-conflict', unit.commitOid);
    const rejected = z.object({ type: z.literal('error'), causes: z.array(z.string()) }).parse(await conflict.next());
    expect(rejected.causes.join('\n')).toContain(`ExportConflictError: Export conflict on ${ref}: expected ${unit.commitOid}, found ${independent}`);
    await conflict.done();
    expect(await repo().getRef(ref)).toBe(independent);
    expect(state()).toEqual(before);
  });
}, 60_000);
