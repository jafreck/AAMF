import { createMemoryMigrationHarness, takeBlockedNativeCalls } from '../../helpers/memory-migration-harness.js';
import { execFileSync } from 'node:child_process';
import { Socket } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { createMigrationFixture, sourceMcp, writeFixture } from '../../helpers/migration-fixture.js';
import { barrier } from '../../helpers/scripted-migration-io.js';
import { createDefaultMigrationFlow, DEFAULT_FLOW_ID, STAGE_NODE_IDS, type PipelineRecipe } from '../../../src/pipeline/flow.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { deferredTaskAuditPaths, uncoveredDeferredAuditPaths } from '../../../src/pipeline/stages/stage3/deferred-audit.js';

type Harness = Awaited<ReturnType<typeof createMemoryMigrationHarness<Awaited<ReturnType<typeof createMigrationFixture>>>>>;
let harness: Harness | undefined;

afterEach(async () => {
  try {
    await harness?.close();
  } finally {
    harness = undefined;
  }
});

async function setup(language?: 'typescript' | 'javascript', auditMode?: 'every-task' | 'risk-gated') {
  harness = await createMemoryMigrationHarness(root => createMigrationFixture(root, language, true, auditMode === 'every-task' ? 1 : 0));
  return harness;
}

function installGoodResponses(h: Harness) {
  h.architect();
  h.implement();
  h.audit(3);
  h.audit(5);
  h.finalize();
}

async function finalBytes(h: Harness): Promise<string> {
  const repo = h.repo();
  const commit = h.read(ledger => ledger.getHead());
  const file = (await repo.readTreeEntries(await repo.getCommitTree(commit))).get(h.targetFile);
  if (!file) throw new Error(`Missing published fixture ${h.targetFile}`);
  return repo.readBlob(file.oid);
}

describe('agent-free production migration', () => {
  it('denies native subprocesses and network even when the caller catches the error', () => {
    expect(() => execFileSync(process.execPath, ['--version'])).toThrow('forbidden');
    expect(() => new Socket().connect(1, '127.0.0.1')).toThrow('forbidden');
    expect(() => fetch('http://127.0.0.1:1')).toThrow('forbidden');
    expect(takeBlockedNativeCalls()).toEqual(['execFileSync', 'net.connect', 'fetch']);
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
    const binding = h.read(ledger => ledger.getActivePlanBinding())!;
    const architect = h.script.agentCalls.find(call => call.role === 'architect')!;
    expect(architect.pins).toEqual({ sourceFingerprint: binding.sourceFingerprint });
    expect(implementer?.pins).toEqual({
      sourceFingerprint: binding.sourceFingerprint, planId: binding.planId, planHash: binding.plan.planHash,
    });
    expect(implementer).toMatchObject({ taskId: expect.any(String), mcpServers: {
      'aamf-kb': { url: sourceMcp },
    } });
    const trace = h.script.trace.events.map(event => event.kind);
    expect(Object.keys(implementer!.mcpServers!)).toEqual(['aamf-kb']);
    expect(trace).toEqual(expect.arrayContaining(['agent.edit', 'process.result', 'source.close', 'worktree.release']));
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

  it('retries only the auditor on the identical verified task tree', async () => {
    const h = await setup('typescript', 'every-task');
    h.architect();
    h.implement();
    const reviewed: string[] = [];
    h.script.agent('auditor', { stage: 3, scope: 'task-audit' }, async ({ request, exec }) => {
      expect(await readFile(join(exec.cwd, h.targetFile), 'utf8')).toBe(h.output(1));
      reviewed.push(request.prompt.combinedPrompt);
      if (reviewed.length === 1) return { raw: 'not an audit trailer' };
      return { output: {
        status: 'completed', summary: 'Parity reviewed', outputFiles: [],
        coverage: { checkedFiles: [h.targetFile, h.testFile], checkedSymbols: ['increment'] }, findings: [],
      } };
    }, 2);
    h.audit(3, 1, { scope: 'unit-audit:core' });
    await expect(h.runtime().run({ until: 'unit:core' })).resolves.toMatchObject({ status: 'stopped' });
    expect(reviewed).toHaveLength(2);
    expect(reviewed[0]).toBe(reviewed[1]);
    expect(h.script.agentCalls.filter(call => call.role === 'implementer')).toHaveLength(1);
    expect(h.read(ledger => ledger.listGateResults().flatMap(gate => gate.findings))).not.toContainEqual(
      expect.objectContaining({ category: 'audit-error' }),
    );
    h.assertComplete();
  });

  it.each(['task-audit', 'unit-audit:core'])('rejects a changed tree on the first %s read even without deferral', async scope => {
    const h = await setup('typescript', 'every-task');
    h.architect();
    h.implement();
    if (scope !== 'task-audit') h.audit(3, 1, { scope: 'task-audit' });
    h.script.agent('auditor', { stage: 3, scope }, async ({ exec }) => {
      await writeFile(join(exec.cwd, h.targetFile), h.output(2));
      return { output: {
        status: 'completed', summary: 'Parity reviewed', outputFiles: [],
        coverage: { checkedFiles: [h.targetFile, h.testFile], checkedSymbols: ['increment'] }, findings: [],
      } };
    });
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow(/workspace differs from candidate.*after gate/);
    expect(h.read(ledger => ledger.getUnit('core')?.cert)).toBeUndefined();
    h.assertComplete();
  });

  it('repairs a malformed implementer trailer without writing again or bypassing verification', async () => {
    const h = await setup();
    h.architect();
    h.script.agent('implementer', { stage: 3, scope: undefined }, () => ({
      raw: 'Written increment implementation; malformed trailer',
      edits: [{ path: h.targetFile, content: h.output(1) }, { path: h.testFile, content: 'export const expected = 42;\n' }],
    }));
    h.script.agent('implementer', { stage: 3, scope: 'implementer-trailer-recovery' }, async ({ request, exec }) => {
      expect(exec.writableRoots).toEqual([]);
      expect(request.capabilities).not.toContain('write');
      expect(await readFile(join(exec.cwd, h.targetFile), 'utf8')).toBe(h.output(1));
      return { raw: `\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed', summary: 'Recovered', taskId: request.taskId, wiringDelta: null, apiChangeRequest: null,
      })}\n\`\`\`` };
    });
    h.audit(3);
    await expect(h.runtime().run({ until: 'unit:core' })).resolves.toMatchObject({ status: 'stopped' });
    expect(await finalBytes(h)).toBe(h.output(1));
    const [normal, recovery] = h.script.agentCalls.filter(call => call.role === 'implementer');
    expect(normal?.attempt).toBe(recovery?.attempt);
    const deferral = h.read(ledger => ledger.listGateResults().find(gate => gate.gateName.startsWith('task-audit:')));
    expect(deferral).toMatchObject({
      passed: false, deferred: true, evidence: { requiredDownstreamFiles: expect.arrayContaining([h.targetFile]) },
    });
    h.assertComplete();
  });

  it('surfaces exhausted auditor protocol failures without redoing the implementation', async () => {
    const h = await setup('typescript', 'every-task');
    h.architect();
    h.implement();
    h.script.agent('auditor', { stage: 3, scope: 'task-audit' }, () => ({ raw: 'invalid trailer' }), 2);
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow(/auditor infrastructure failure.*schema/i);
    expect(h.script.agentCalls.filter(call => call.role === 'implementer')).toHaveLength(1);
    expect(h.read(ledger => ledger.listGateResults().flatMap(gate => gate.findings))).not.toContainEqual(
      expect.objectContaining({ category: 'audit-error' }),
    );
    h.assertComplete();
  });

  it.each(['task-audit', 'unit-audit:core'])('requires assigned files even in a small %s with checked symbols', async scope => {
    const h = await setup('typescript', 'every-task');
    h.architect();
    h.implement();
    if (scope !== 'task-audit') h.audit(3, 1, { scope: 'task-audit' });
    h.script.agent('auditor', { stage: 3, scope }, ({ request }) => {
      expect(request.prompt.combinedPrompt).toContain('Coverage');
      return { output: {
        status: 'completed', summary: 'Checked only a symbol', outputFiles: [],
        coverage: { checkedFiles: [], checkedSymbols: ['increment'] }, findings: [],
      } };
    }, scope === 'task-audit' ? 1 : 2);
    const run = h.runtime().run({ until: 'unit:core' });
    if (scope === 'task-audit') await expect(run).rejects.toThrow(/task-audit/);
    else expect((await run).stage3?.certifiedUnits[0]?.status).toBe('provisional');
    expect(h.read(ledger => ledger.listGateResults().flatMap(gate => gate.findings))).toContainEqual(
      expect.objectContaining({ category: 'semantic-audit-incomplete-coverage' }),
    );
    h.assertComplete();
  });

  it('rejects recovery that drops a valid API request from an invalid implementer trailer', async () => {
    const h = await setup();
    h.architect();
    h.script.agent('implementer', { stage: 3, scope: undefined }, ({ request }) => ({
      raw: `\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed', summary: 'Migration', taskId: request.taskId, obsoleteClaim: true,
        apiChangeRequest: { targetUnit: 'upstream', kind: 'additive', reason: 'Missing behavior', proposedApi: 'fn add()' },
      })}\n\`\`\``,
      edits: [{ path: h.targetFile, content: h.output(1) }],
    }));
    h.script.agent('implementer', { stage: 3, scope: 'implementer-trailer-recovery' }, ({ request }) => ({
      raw: `\`\`\`aamf-json\n${JSON.stringify({
        status: 'completed', summary: 'Recovered', taskId: request.taskId, wiringDelta: null, apiChangeRequest: null,
      })}\n\`\`\``,
    }));
    await expect(h.runtime().run({ until: 'unit:core' })).rejects.toThrow(/recovery discarded or changed apiChangeRequest/);
    expect(h.read(ledger => ledger.listSafePoints().map(point => point.name))).toEqual(['init', 'plan', 'skeleton']);
    h.assertComplete();
  });

  it('does not certify a deferred task when the assigned unit shard omits an exact changed path', async () => {
    const h = await setup();
    h.architect();
    h.implement();
    h.script.agent('auditor', { stage: 3, scope: 'unit-audit:core' }, ({ request }) => {
      expect(request.prompt.combinedPrompt).toContain(`- \`${h.targetFile}\``);
      return { output: {
        status: 'completed', summary: 'Only inspected the test', outputFiles: [], coverage: {
          checkedFiles: [h.testFile], checkedSymbols: ['increment'],
        }, findings: [],
      } };
    }, 2);
    const result = await h.runtime().run({ until: 'unit:core' });
    expect(result.stage3?.certifiedUnits).toContainEqual(expect.objectContaining({ unitId: 'core', status: 'provisional' }));
    expect(h.read(ledger => ledger.listGateResults().flatMap(gate => gate.findings))).toContainEqual(
      expect.objectContaining({ id: expect.stringContaining('audit-incomplete-shard-coverage') }),
    );
    h.assertComplete();
  });

  it('only credits deferred audit evidence for the active generation and matching final file bytes', async () => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3);
    const result = await h.runtime().run({ until: 'unit:core' });
    const cert = result.stage3!.certifiedUnits.find(unit => unit.unitId === 'core')!;
    const required = h.read(ledger => deferredTaskAuditPaths({ ledger, getGeneration: () => result.generation }, 'core'));
    const laterGeneration = result.generation + 1;
    expect(required).toEqual(new Set([h.targetFile, h.testFile]));
    expect(h.read(ledger => deferredTaskAuditPaths({ ledger, getGeneration: () => laterGeneration }, 'core'))).toEqual(new Set());
    const entries = new Map(await h.repo().readTreeEntries(cert.treeOid));
    expect(uncoveredDeferredAuditPaths(result.generation, required, entries, cert.checks)).toEqual([]);
    expect(uncoveredDeferredAuditPaths(laterGeneration, required, entries, cert.checks)).toEqual([...required]);
    entries.set(h.targetFile, entries.get(h.testFile)!);
    expect(uncoveredDeferredAuditPaths(result.generation, required, entries, cert.checks)).toEqual([h.targetFile]);
    h.assertComplete();
  });

  it('starts fresh state without inheriting a failed run, its checkpoints, or its usage receipts', async () => {
    const failed = await setup();
    failed.script.agent('architect', { stage: 1 }, () => ({ raw: 'not an architecture proposal' }), 4);
    await expect(failed.runtime().run()).rejects.toThrow(/architect.*failed/i);
    const old = failed.read(ledger => ({ id: ledger.getRunIdentity(), revision: ledger.getRevision()?.revision }));
    const clean = await createMemoryMigrationHarness(createMigrationFixture);
    try {
      expect(clean.revision()).toEqual({ state: 'absent' });
      installGoodResponses(clean);
      const result = await clean.runtime().run();
      expect(result).toMatchObject({ status: 'completed', generation: 0 });
      expect(result.runId).not.toBe(old.id);
      expect(clean.read(ledger => ledger.listInvocations().filter(invocation => invocation.role === 'architect')))
        .toMatchObject([{ status: 'ok', attempt: 1 }]);
      expect(failed.revision()).toMatchObject({ revision: old.revision });
      expect(failed.read(ledger => ledger.getSafePoint('final'))).toBeUndefined();
      failed.assertComplete();
      clean.assertComplete();
    } finally { await clean.close(); }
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

  it.each(['before edit', 'after edit'] as const)('discards an interrupted agent workspace at %s and reruns the unfinished task', async boundary => {
    const h = await setup();
    const stop = new AbortController();
    const pauseAt = barrier();
    h.architect();
    h.script.agent('implementer', { stage: 3 }, async call => {
      if (boundary === 'after edit') await call.edit({ path: h.targetFile, content: h.output(99) });
      await pauseAt.pause(call.exec.signal);
      throw new Error('Test released the paused implementer without cancelling');
    });
    const interrupted = h.runtime().run({ signal: stop.signal });
    try {
      await Promise.race([pauseAt.reached, interrupted.then(() => { throw new Error('Missing in-flight implementer'); })]);
      const tip = h.read(ledger => ledger.getHead());
      const edits = h.script.trace.events.filter(event => event.kind === 'agent.edit');
      expect(edits).toHaveLength(boundary === 'after edit' ? 1 : 0);
      stop.abort(new Error('interrupt writable agent'));
      await expect(interrupted).rejects.toThrow();
      expect(h.read(ledger => ledger.getHead())).toBe(tip);
      expect(h.read(ledger => ledger.listTasks().map(task => task.status))).not.toContain('integrated');
      h.implement();
      h.audit(3);
      h.audit(5);
      h.finalize();
      await expect(h.runtime().resume()).resolves.toMatchObject({ status: 'completed' });
      expect(await finalBytes(h)).toBe(h.output(1));
      const attempts = h.read(ledger => ledger.listInvocations().filter(invocation => invocation.role === 'implementer'));
      expect(attempts.map(invocation => invocation.status).sort()).toEqual(['cancelled', 'ok']);
      expect(new Set(attempts.map(invocation => invocation.sessionId)).size).toBe(2);
      h.assertComplete();
    } finally {
      stop.abort();
      await interrupted.catch(() => undefined);
    }
  });

  it('repairs behavior missed by unit tests before publishing the Stage 4 oracle safe point', async () => {
    const h = await setup();
    h.architect();
    h.implement(1, {}, 99);
    h.audit(3);
    h.script.agent('resolver', { stage: 4, attempt: 1 }, () => ({
      output: {
        status: 'completed', summary: 'Restore the negative input behavior', outputFiles: [],
        resolvedFindingIds: [], unresolvedFindingIds: [],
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

  const stageCheckpointCuts = Object.values(STAGE_NODE_IDS).flatMap(node =>
    (['beforeCommit', 'afterCommit'] as const).map(phase => ({ node, phase })));
  it.each(stageCheckpointCuts)('resumes around $node at $phase with only the expected replay', async ({ node, phase }) => {
    const h = await setup();
    installGoodResponses(h);
    let cut = false;
    h.fault.write = point => {
      const { target } = point;
      if ((!cut || phase === 'beforeCommit') && point.phase === phase && target?.kind === 'flow-checkpoint'
        && target.flowId === DEFAULT_FLOW_ID && target.completedExecutionIds.includes(`${DEFAULT_FLOW_ID}/${node}`)) {
        cut = true;
        throw new Error(`checkpoint reached: ${node}`);
      }
    };
    await expect(h.runtime().run()).rejects.toThrow(`checkpoint reached: ${node}`);
    expect(cut).toBe(true);
    const before = h.read(ledger => ledger.listInvocations().map(invocation => invocation.id));
    const stage = Object.values(STAGE_NODE_IDS).indexOf(node);
    const isUncommitted = phase === 'beforeCommit';
    const repeated = node === STAGE_NODE_IDS.stage1 && isUncommitted ? ['architect']
      : node === STAGE_NODE_IDS.stage5 && isUncommitted ? ['e2e-tester', 'doc-writer'] : [];
    if (repeated.includes('architect')) h.architect();
    if (repeated.includes('e2e-tester')) h.finalize();
    const previousCalls = h.script.agentCalls.length;
    h.fault.write = undefined;
    await expect(h.runtime().resume()).resolves.toMatchObject({ status: 'completed', stage5: { assuranceLevel: 'differentially-verified' } });
    expect(h.read(ledger => ledger.listInvocations().filter(invocation => before.includes(invocation.id)))).toHaveLength(before.length);
    expect(h.script.agentCalls.slice(previousCalls).filter(call => (call.dispatch?.stage ?? Infinity) <= stage)
      .map(call => call.role)).toEqual(repeated);
    h.assertComplete();
  });

  it('advances past unit and verified boundaries after losing each top-level cursor', async () => {
    const h = await setup();
    installGoodResponses(h);
    const first = await h.runtime().run({ until: 'unit:core' });
    expect(first.stage3?.stoppedAtUnit).toBe('core');
    h.discardCursor(DEFAULT_FLOW_ID);
    const verified = await h.runtime().resume({ until: 'verified' });
    expect(verified.stage3?.stoppedAtUnit).toBeUndefined();
    expect(verified.stage5?.stoppedAtVerified).toBe(true);
    expect(verified.stage2).toEqual(first.stage2);
    h.discardCursor(DEFAULT_FLOW_ID);
    const final = await h.runtime().resume();
    expect(final).toMatchObject({ status: 'completed', stage5: { stoppedAtVerified: false } });
    expect(final.stage5?.verifiedCommit).toBe(verified.stage5?.verifiedCommit);
    expect(h.read(ledger => ledger.getSafePoint('final')?.commitOid)).toBe(final.stage5?.finalCommit);
    h.discardCursor(DEFAULT_FLOW_ID);
    await expect(h.runtime().resume()).resolves.toEqual(final);
    await expect(h.runtime().resume({ fromSafePoint: 'final' })).resolves.toMatchObject({
      status: 'completed', generation: 1, stage5: final.stage5,
    });
    h.assertComplete();
  });

  it('does not replay verification or finalization after stopping at a narrower boundary', async () => {
    const h = await setup();
    installGoodResponses(h);
    const initial = await h.runtime().run();
    expect((await h.runtime().resume({ until: 'plan' })).status).toBe('completed');
    const cursor = h.read(ledger => ledger.getFlowSnapshot(DEFAULT_FLOW_ID)?.snapshot);
    expect(cursor).toMatchObject({ completedExecutionIds: [
      `${DEFAULT_FLOW_ID}/${STAGE_NODE_IDS.stage0}`, `${DEFAULT_FLOW_ID}/${STAGE_NODE_IDS.stage1}`,
    ] });
    expect(await h.runtime().resume()).toEqual(initial);
    h.assertComplete();
  });

  it('combines restored stage inputs with a custom recipe continuation', async () => {
    const h = await setup();
    let probes = 0;
    let interrupted = false;
    const recipe: PipelineRecipe = {
      id: 'custom-index', description: 'custom probe',
      buildFlow: ctx => defineFlow<PipelineContext>('custom-index', [
        createDefaultMigrationFlow(ctx).nodes[0]!,
        step<PipelineContext>({
          id: 'probe', dependsOn: [STAGE_NODE_IDS.stage0],
          run: async exec => {
            exec.setCheckpointMetadata('probe', ++probes);
            return 'observed';
          },
        }),
        step<PipelineContext>({
          id: 'inspect', dependsOn: ['probe'],
          run: async exec => {
            if (!interrupted) { interrupted = true; throw new Error('inspect interrupted'); }
            expect(exec.context.stage0).toBeDefined();
            expect(exec.getStepOutput(STAGE_NODE_IDS.stage0)).toEqual(exec.context.stage0);
            expect(exec.getExecutionOutput(`custom-index/${STAGE_NODE_IDS.stage0}`)).toEqual(exec.context.stage0);
            expect(exec.getStepOutput('probe')).toBe('observed');
            expect(exec.getCheckpointMetadata('probe')).toBe(1);
          },
        }),
      ]),
    };
    await expect(h.runtime({ recipe }).run()).rejects.toThrow('inspect interrupted');
    await expect(h.runtime({ recipe }).resume()).resolves.toMatchObject({ status: 'completed' });
    expect(probes).toBe(1);
    h.assertComplete();
  });

  it('resumes the current generation after cursor loss beyond the last rewind boundary', async () => {
    const h = await setup();
    installGoodResponses(h);
    await h.runtime().run({ until: 'skeleton' });
    const oracle = await h.runtime().resume({ fromSafePoint: 'skeleton', until: 'oracle' });
    expect(oracle.generation).toBe(1);
    h.discardCursor(DEFAULT_FLOW_ID);
    const final = await h.runtime().resume();
    expect(final).toMatchObject({ generation: 1, status: 'completed', stage4: oracle.stage4 });
    expect(h.read(ledger => ledger.listSpans().filter(span => span.kind === 'stage' && span.stage === 4))).toHaveLength(1);
    h.assertComplete();
  });

  it('resumes a finalization rollback, then verifies and publishes real E2E and docs edits', async () => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3);
    h.audit(5);
    h.finalize({ artifacts: true, failDocs: true });
    await expect(h.runtime().run()).rejects.toThrow(/doc-writer failed/);
    const repo = h.repo();
    const verified = h.read(ledger => ledger.getSafePoint('verified'));
    if (!verified) throw new Error('Missing verified tree');
    expect(h.read(ledger => ledger.getSafePoint('final'))).toBeUndefined();
    const rolledBack = await repo.getCommitTree(h.read(ledger => ledger.getHead()));
    expect(rolledBack).toBe(verified.treeOid);
    expect((await repo.readTreeEntries(rolledBack)).has(h.e2eFile)).toBe(false);
    h.finalize({ artifacts: true });
    h.audit(5);
    await expect(h.runtime().resume()).resolves.toMatchObject({ status: 'completed' });
    const final = h.read(ledger => ledger.getSafePoint('final'));
    if (!final) throw new Error('Missing final tree');
    expect(final.treeOid).not.toBe(verified.treeOid);
    const files = await repo.readTreeEntries(final.treeOid);
    expect([...files.keys()]).toEqual(expect.arrayContaining([h.e2eFile, h.docsFile]));
    expect(h.read(ledger => ledger.listVerifications(undefined, final.treeOid))).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'passed', cold: true }),
    ]));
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

  it('continues an interrupted verified rewind without relying on a repeated CLI flag', async () => {
    const h = await setup();
    installGoodResponses(h);
    await h.runtime().run({ until: 'verified' });
    const prior = h.script.agentCalls.length;
    h.fault.git = { afterFence: () => { throw new Error('interrupted verified rewind'); } };
    await expect(h.runtime().resume({ fromSafePoint: 'verified' })).rejects.toThrow('interrupted verified rewind');
    h.fault.git = undefined;
    await expect(h.runtime().resume()).resolves.toMatchObject({ generation: 1, status: 'completed' });
    expect(h.script.agentCalls.slice(prior).map(call => call.role)).toEqual(['e2e-tester', 'doc-writer']);
    h.assertComplete();
  });

  it.each(['direct retry', 'interrupted fence'] as const)('surgically retries an integrated task: %s', async boundary => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3);
    await h.runtime().run({ until: 'unit:core' });
    const [task] = h.read(ledger => ledger.listTasks());
    if (!task) throw new Error('Fixture task was not integrated');
    h.implement(1, { generation: 1, taskId: task.taskId });
    h.audit(3);
    if (boundary === 'direct retry') {
      await expect(h.runtime().retry(task.taskId, { guidance: 'Keep increment semantics' })).resolves.toMatchObject({
        status: 'completed', generation: 1, invalidatedTaskIds: [task.taskId],
      });
    } else {
      h.fault.git = { afterFence: event => {
        if (event.kind === 'retry') throw new Error('interrupted retry after fence');
      } };
      await expect(h.runtime().retry(task.taskId)).rejects.toThrow('interrupted retry after fence');
      expect(h.read(ledger => ledger.getRecovery())).toMatchObject({ kind: 'retry', state: 'fenced', generation: 1 });
      h.fault.git = undefined;
      await expect(h.runtime().resume({ until: 'unit:core' })).resolves.toMatchObject({ status: 'stopped', generation: 1 });
    }
    expect(h.script.agentCalls.filter(call => call.role === 'implementer').map(call => call.dispatch?.generation)).toEqual([0, 1]);
    expect(await finalBytes(h)).toBe(h.output(1));
    expect(h.read(ledger => ledger.getRecovery())).toMatchObject({ kind: 'retry', state: 'done' });
    h.assertComplete();
  });

  it.each(['inline', 'file', 'ref'] as const)('adopts an operator patch from %s through real gates and rejects a conflicting patch', async form => {
    const h = await setup();
    h.architect();
    h.implement();
    h.audit(3);
    await h.runtime().run({ until: 'unit:core' });
    const repo = h.repo();
    const tip = h.read(ledger => ledger.getHead());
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
    await expect(h.runtime().adopt(patch.replaceAll(file, 'second-review.md'), { safePointName: 'adopted-review' }))
      .rejects.toThrow(/safe point "adopted-review" already exists/i);
    expect(h.read(ledger => ledger.getHead())).toBe(adopted.commitOid);
    expect(h.read(ledger => ledger.listSafePoints().filter(point => point.kind === 'adopted'))).toHaveLength(1);
    h.assertComplete();
  });
});
