import { execFileSync } from 'node:child_process';
import { Server, Socket } from 'node:net';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryMigrationHarness, targetMcp } from '../../helpers/memory-migration-harness.js';
import { createMigrationFixture, sourceMcp, writeFixture } from '../../helpers/migration-fixture.js';
import { barrier } from '../../helpers/scripted-migration-io.js';

const guard = vi.hoisted(() => {
  const violations: string[] = [];
  const deny = (operation: string) => () => {
    violations.push(operation);
    throw new Error(`Native I/O forbidden in memory integration suite: ${operation}`);
  };
  return { violations, deny };
});

vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const blocked = {
    spawn: guard.deny('spawn'), spawnSync: guard.deny('spawnSync'),
    exec: guard.deny('exec'), execSync: guard.deny('execSync'),
    execFile: guard.deny('execFile'), execFileSync: guard.deny('execFileSync'), fork: guard.deny('fork'),
  };
  return { ...real, ...blocked, default: { ...real, ...blocked } };
});

type Harness = Awaited<ReturnType<typeof createMemoryMigrationHarness<Awaited<ReturnType<typeof createMigrationFixture>>>>>;
let harness: Harness | undefined;

beforeEach(() => {
  guard.violations.length = 0;
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(guard.deny('net.connect'));
  vi.spyOn(Server.prototype, 'listen').mockImplementation(guard.deny('net.listen'));
  vi.spyOn(globalThis, 'fetch').mockImplementation(guard.deny('fetch'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  try {
    await harness?.close();
    expect(guard.violations).toEqual([]);
  } finally {
    harness = undefined;
  }
});

async function setup(language?: 'typescript' | 'javascript') {
  harness = await createMemoryMigrationHarness(root => createMigrationFixture(root, language));
  return harness;
}

function installGoodResponses(h: Harness) {
  h.architect();
  h.implement();
  h.audit(3, 2);
  h.audit(5);
  h.finalize();
}

async function finalBytes(h: Harness): Promise<string> {
  const repo = h.repo();
  const commit = await repo.getTipCommit();
  const file = (await repo.readTreeEntries(await repo.getCommitTree(commit))).get(h.targetFile);
  if (!file) throw new Error(`Missing published fixture ${h.targetFile}`);
  return repo.readBlob(file.oid);
}

describe('agent-free production migration', () => {
  it('denies native subprocesses and network even when the caller catches the error', () => {
    expect(() => execFileSync(process.execPath, ['--version'])).toThrow('forbidden');
    expect(() => new Socket().connect(1, '127.0.0.1')).toThrow('forbidden');
    expect(() => fetch('http://127.0.0.1:1')).toThrow('forbidden');
    expect(guard.violations.splice(0)).toEqual(['execFileSync', 'net.connect', 'fetch']);
  });

  it.each(['typescript', 'javascript'] as const)('runs Stages 0–5 with %s, scoped requests, and committed evidence', async language => {
    const h = await setup(language);
    installGoodResponses(h);
    const result = await h.runtime().run();
    expect(result).toMatchObject({ status: 'completed', stage5: { assuranceLevel: 'differentially-verified' } });
    expect(await finalBytes(h)).toBe(h.output(1));
    const points = h.read(ledger => ledger.listSafePoints().map(point => point.name));
    expect(points).toEqual(expect.arrayContaining(['init', 'plan', 'skeleton', 'cut-1', 'oracle', 'verified', 'final']));
    expect(h.read(ledger => ledger.listTasks().map(task => task.status))).toEqual(['integrated']);
    const projection = await h.project();
    expect(projection).toMatchObject({ stages: expect.anything(), runStatus: 'completed' });
    expect(projection?.stages).toHaveLength(6);
    expect(h.revision()).toMatchObject({ state: 'ready', revision: projection?.revision });
    expect(h.script.agentCalls.map(call => call.dispatch?.stage)).not.toContain(0);
    expect(h.script.agentCalls.map(call => call.dispatch?.stage)).not.toContain(2);
    const implementer = h.script.agentCalls.find(call => call.role === 'implementer');
    expect(implementer).toMatchObject({ taskId: expect.any(String), mcpServers: {
      'aamf-kb': { url: sourceMcp }, 'aamf-kb-target': { url: targetMcp },
    } });
    const trace = h.script.trace.events.map(event => event.kind);
    expect(trace).toEqual(expect.arrayContaining(['agent.edit', 'process.result', 'target.index.update', 'target.index.close', 'worktree.release']));
    h.assertComplete();
  });

  it('rejects malformed agent output without publishing a plan', async () => {
    const h = await setup();
    h.script.agent('architect', { stage: 1 }, () => ({ raw: '```aamf-json\n{unclosed\n```' }), 4);
    await expect(h.runtime().run()).rejects.toThrow(/architect.*failed/i);
    expect(h.read(ledger => ledger.listSafePoints().map(point => point.name))).toEqual(['init']);
    expect(h.read(ledger => ledger.listInvocations().map(invocation => invocation.status))).toEqual(Array(4).fill('failed'));
    expect(await h.project()).toMatchObject({ runStatus: 'failed' });
    h.assertComplete();
  });

  it('rejects a schema-valid success when the files fail verification', async () => {
    const h = await setup();
    h.architect();
    h.implement(2);
    await expect(h.runtime().run()).rejects.toThrow();
    expect(h.read(ledger => ledger.listTasks().map(task => task.status))).not.toContain('integrated');
    expect(h.read(ledger => ledger.listSafePoints().map(point => point.name))).not.toContain('final');
    expect(h.script.trace.events).toContainEqual(expect.objectContaining({
      kind: 'process.result',
      detail: expect.objectContaining({ command: expect.stringMatching(/^fixture-test/), exitCode: 1, stderr: expect.stringContaining('was 43, expected 42') }),
    }));
    h.assertComplete();
  });

  it('cancels after durable unit publication and resumes without redispatch', async () => {
    const h = await setup();
    installGoodResponses(h);
    const cut = barrier();
    const controller = new AbortController();
    h.fault.git = { afterProjection: async event => {
      if (event.kind === 'unit-publish') await cut.pause(controller.signal);
    } };
    const run = h.runtime().run({ signal: controller.signal });
    const paused = run.then(() => { throw new Error('Migration ended before publication cut'); });
    await Promise.race([cut.reached, paused]);
    controller.abort(new Error('test interruption after projection'));
    await expect(run).rejects.toThrow();
    expect(h.read(ledger => ledger.listTasks().map(task => task.status))).toEqual(['integrated']);
    h.fault.git = undefined;
    await expect(h.runtime().resume()).resolves.toMatchObject({ status: 'completed' });
    expect(h.script.agentCalls.filter(call => call.role === 'implementer')).toHaveLength(1);
    expect(await finalBytes(h)).toBe(h.output(1));
    h.assertComplete();
  });

  it('repairs behavior missed by unit tests before publishing the Stage 4 oracle safe point', async () => {
    const h = await setup();
    h.architect();
    h.implement(1, {}, 99);
    h.audit(3, 2);
    h.script.agent('resolver', { stage: 4, attempt: 1 }, () => ({
      output: {
        status: 'completed', summary: 'Restore the negative input behavior', outputFiles: [],
        resolvedFindingIds: [], unresolvedFindingIds: [], blockedFindings: [], modifiedFiles: [h.targetFile],
      },
      edits: [{ path: h.targetFile, content: h.output(1) }],
    }));
    await expect(h.runtime().run({ until: 'oracle' })).resolves.toMatchObject({ status: 'stopped' });
    const points = h.read(ledger => ({ cut: ledger.getSafePoint('cut-1'), oracle: ledger.getSafePoint('oracle') }));
    expect(points.cut?.treeOid).not.toBe(points.oracle?.treeOid);
    expect(await finalBytes(h)).toBe(h.output(1));
    const checks = h.script.trace.events.filter(event => event.kind === 'process.result');
    expect(checks).toContainEqual(expect.objectContaining({
      detail: expect.objectContaining({ command: 'fixture-verify', exitCode: 1, stdout: expect.stringContaining('received 99') }),
    }));
    expect(checks).toContainEqual(expect.objectContaining({
      detail: expect.objectContaining({ command: 'fixture-verify', exitCode: 0 }),
    }));
    h.assertComplete();
  });

  it('records an atomic planning write failure and makes the persisted state inspectable', async () => {
    const h = await setup();
    h.architect();
    h.fault.fs = point => {
      if (point.phase === 'before' && point.method === 'rename'
        && point.paths.some(path => path.endsWith('/architecture-proposal.json'))) {
        throw Object.assign(new Error('fixture disk full'), { code: 'ENOSPC' });
      }
    };
    await expect(h.runtime().run({ until: 'plan' })).rejects.toThrow('fixture disk full');
    expect(h.read(ledger => ledger.listSafePoints().map(point => point.name))).toEqual(['init']);
    await expect(readFile(`${h.stateDir}/plan/architecture-proposal.json`)).rejects.toMatchObject({ code: 'ENOENT' });
    h.assertComplete();
  });

  it('preflights a virtual target without running Git or dispatching an agent', async () => {
    const h = await setup();
    await writeFixture(h.targetPath, '.git/HEAD', 'ref: refs/heads/main\n');
    await expect(h.runtime().run({ dryRun: true })).resolves.toMatchObject({
      status: 'dry-run', preflight: { checks: expect.arrayContaining([expect.objectContaining({ name: 'target-git', ok: true })]) },
    });
    expect(h.script.trace.events).toContainEqual(expect.objectContaining({ kind: 'preflight.git' }));
    expect(h.revision()).toEqual({ state: 'absent' });
    h.assertComplete();
  });

  it('uses the injected clock for Cadre rate-limit backoff without consuming a semantic attempt', async () => {
    const h = await setup();
    h.script.agent('architect', { stage: 1, attempt: 1, transportRetries: 0 }, () => ({
      raw: '', failureKind: 'rate-limit', retryAfterMs: 120, result: { exitCode: 1, stderr: 'fixture throttled' },
    }));
    h.architect(1, { transportRetries: 1 });
    const run = h.runtime().run({ until: 'plan' });
    await Promise.race([h.clock.whenSleeping(), run.then(() => { throw new Error('Rate-limited call did not wait'); })]);
    h.clock.advance(119);
    expect(h.clock.waiting).toBe(1);
    expect(h.script.agentCalls).toHaveLength(1);
    h.clock.advance(1);
    await expect(run).resolves.toMatchObject({ status: 'stopped' });
    expect(h.read(ledger => ledger.listInvocations().map(invocation => invocation.attempt))).toEqual([1, 1]);
    expect(h.script.agentCalls.map(call => call.dispatch?.transportRetries)).toEqual([0, 1]);
    h.assertComplete();
  });

  it.each(['beforeCommit', 'afterCommit'] as const)('resumes after a checkpoint fault at %s', async phase => {
    const h = await setup();
    h.fault.write = point => {
      if (point.visibility === 'checkpoint' && point.phase === phase) throw new Error(`checkpoint fault ${phase}`);
    };
    await expect(h.runtime().run({ until: 'plan' })).rejects.toThrow(`checkpoint fault ${phase}`);
    const checkpoint = h.read(ledger => ledger.getFlowSnapshot('aamf-migration'));
    expect(Boolean(checkpoint)).toBe(phase === 'afterCommit');
    expect(h.script.trace.events.some(event => event.kind === 'ledger.write'
      && (event.detail as { phase: string }).phase === 'afterRollback')).toBe(phase === 'beforeCommit');
    h.fault.write = undefined;
    h.architect();
    await expect(h.runtime().resume({ until: 'plan' })).resolves.toMatchObject({ status: 'stopped' });
    expect(h.read(ledger => ledger.getSafePoint('plan'))).toBeDefined();
    h.assertComplete();
  });

  it('restarts from a fenced rewind after closing the failed session', async () => {
    const h = await setup();
    h.architect();
    await h.runtime().run({ until: 'plan' });
    await h.runtime().resume({ until: 'skeleton' });
    h.fault.git = { afterFence: event => {
      if (event.kind === 'rewind') throw new Error('rewind interrupted after fence');
    } };
    await expect(h.runtime().resume({ fromSafePoint: 'skeleton', until: 'skeleton' })).rejects.toThrow('rewind interrupted after fence');
    expect(h.read(ledger => ledger.getRecovery())).toMatchObject({ kind: 'rewind', state: 'fenced', generation: 1 });
    h.fault.git = undefined;
    await expect(h.runtime().resume({ until: 'skeleton' })).resolves.toMatchObject({ status: 'stopped', generation: 1 });
    expect(h.read(ledger => ledger.getRecovery())).toMatchObject({ state: 'done' });
    expect(h.script.agentCalls.map(call => call.role)).toEqual(['architect']);
    h.assertComplete();
  });

  it('surgically retries an integrated task and preserves prior dispatch evidence', async () => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3, 2);
    await h.runtime().run({ until: 'unit:core' });
    const [task] = h.read(ledger => ledger.listTasks());
    if (!task) throw new Error('Fixture task was not integrated');
    h.implement(1, { generation: 1, taskId: task.taskId });
    h.audit(3, 2);
    await expect(h.runtime().retry(task.taskId, { guidance: 'Keep increment semantics' })).resolves.toMatchObject({
      status: 'completed', generation: 1, invalidatedTaskIds: [task.taskId],
    });
    expect(h.script.agentCalls.filter(call => call.role === 'implementer').map(call => call.dispatch?.generation)).toEqual([0, 1]);
    expect(await finalBytes(h)).toBe(h.output(1));
    expect(h.read(ledger => ledger.getRecovery())).toMatchObject({ kind: 'retry', state: 'done' });
    h.assertComplete();
  });

  it.each(['inline', 'file', 'ref'] as const)('adopts an operator patch from %s through real gates and rejects a conflicting patch', async form => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3, 2);
    await h.runtime().run({ until: 'unit:core' });
    const repo = h.repo();
    const tip = await repo.getTipCommit();
    const file = 'operator-review.md';
    const patch = `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+Reviewed by the operator.\n`;
    let input = patch;
    if (form === 'file') {
      await writeFixture(h.stateDir, 'review.diff', patch);
      input = join(h.stateDir, 'review.diff');
    } else if (form === 'ref') {
      const operator = join(repo.workspaceRoot, 'operator');
      await repo.materializeTreeToDir(await repo.getCommitTree(tip), operator);
      await writeFixture(operator, file, 'Reviewed by the operator.\n');
      const commit = repo.putRawCommit({ treeOid: await repo.writeTreeFromDir(operator), parents: [tip], message: 'Operator review' });
      input = 'refs/heads/operator';
      repo.forceSetRef(input, commit);
    }
    const adopted = await h.runtime().adopt(input, { safePointName: 'adopted-review' });
    expect(adopted.safePoint).toMatchObject({ name: 'adopted-review', kind: 'adopted' });
    expect(adopted.authoredDelta.added).toEqual([file]);
    expect(adopted.gateResults.length).toBeGreaterThan(0);
    await expect(h.runtime().adopt(patch)).rejects.toThrow(/preimage differs|does not apply/);
    expect(await repo.getTipCommit()).toBe(adopted.commitOid);
    expect(h.read(ledger => ledger.listSafePoints().filter(point => point.kind === 'adopted'))).toHaveLength(1);
    h.assertComplete();
  });
});
