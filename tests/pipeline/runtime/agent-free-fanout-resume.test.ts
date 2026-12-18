import { createMemoryMigrationHarness } from '../../helpers/memory-migration-harness.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { type CompilationUnitSpec, parseMigrationSpec } from '../../../src/spec/index.js';
import { fixtureSourceIndex } from '../../helpers/fixture-source-index.js';
import { createMigrationFixture, writeFixture } from '../../helpers/migration-fixture.js';
import { barrier, type AgentCall, type AgentSelector } from '../../helpers/scripted-migration-io.js';

const leaves = ['increment', 'format', 'select', 'encode'];
const sourceFiles = [
  ...leaves.map((symbolName, index) => ({
    path: `${symbolName}.py`, symbolName, estimatedLines: 300, calls: index === 0 ? [] : ['increment'],
  })),
  { path: 'support.py', symbolName: 'support', estimatedLines: 40, calls: [] },
  { path: 'engine.py', symbolName: 'engine', estimatedLines: 40, calls: ['increment', 'support'] },
  { path: 'api.py', symbolName: 'api', estimatedLines: 40, calls: ['engine'] },
];
const units: CompilationUnitSpec[] = [
  { id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: leaves.map(name => `${name}.py`), dependsOn: [] },
  { id: 'support', name: 'Support', targetPath: 'packages/support', sourceFiles: ['support.py'], dependsOn: [] },
  { id: 'engine', name: 'Engine', targetPath: 'packages/engine', sourceFiles: ['engine.py'], dependsOn: ['core', 'support'] },
  { id: 'api', name: 'API', targetPath: 'packages/api', sourceFiles: ['api.py'], dependsOn: ['engine'], isPublicBoundary: true },
];
const reply = { status: 'completed', summary: 'Synthetic migration', outputFiles: [] } as const;
const discovery = (shard: string, round = 1) => `verified:discovery:p1:r${round}:${shard}:0`;
const shardIds = ['public-boundary:api', 'integrator:engine', 'workspace-seam'];

async function seed(root: string) {
  const fixture = await createMigrationFixture(root);
  for (const file of sourceFiles) {
    await writeFixture(fixture.sourcePath, file.path,
      `def ${file.symbolName}(x):\n${'    # scoped fixture\n'.repeat(file.estimatedLines - 2)}    return x + 1\n`);
  }
  const original = fixture.spec;
  const spec = parseMigrationSpec({
    ...original,
    verification: { ...original.verification, auditMode: 'every-task' },
    pipeline: { ...original.pipeline, wideUnit: { ...original.pipeline.wideUnit, minParallelWidth: 3, minEstimatedLines: 1000 } },
  });
  fixture.script.agent('architect', { stage: 1 }, () => ({
    output: { ...reply, outputFiles: [], units, patterns: 'Translate functions.', boundaryContracts: [], ownershipSketch: {}, risks: [] },
  }));
  return { ...fixture, spec, sourceIndexService: fixtureSourceIndex(sourceFiles) };
}

type Harness = Awaited<ReturnType<typeof createMemoryMigrationHarness<Awaited<ReturnType<typeof seed>>>>>;

function installUnitScripts(h: Harness) {
  const plan = h.read(ledger => ledger.getActivePlan());
  if (!plan) throw new Error('Missing frozen fanout fixture plan');
  const touched = plan.tasks.flatMap(task => task.ownedPaths);
  const register = (taskId: string, files: readonly string[], before?: (call: AgentCall) => Promise<void>) => {
    h.script.agent('implementer', { stage: 3, taskId }, async call => {
      await before?.(call);
      return {
        output: { ...reply, outputFiles: [], taskId, implementedFiles: [...files], testFiles: [], dischargedPlaceholders: [] },
        edits: files.map(path => ({
          path, content: path === h.targetFile ? h.output(1) : 'export function fixture(x: number) { return x + 1; }\n',
        })),
      };
    });
  };
  for (const task of plan.tasks) register(task.id, task.ownedPaths);
  register('spine:core', ['packages/core/src/spine.ts']);
  register('integrate:core', ['packages/core/src/integrated.ts'], async ({ exec }) => {
    for (const path of touched.filter(path => path.startsWith('packages/core/'))) {
      await expect(readFile(join(exec.cwd, path), 'utf8')).resolves.toContain('return x + 1');
    }
  });
  const pass = () => ({
    output: {
      ...reply, outputFiles: [], passed: true, coverage: { checkedFiles: touched, checkedSymbols: ['fixture'] }, findings: [],
    },
  });
  h.script.agent('auditor', { stage: 3 }, pass, plan.tasks.length + units.length + 2);
  return pass;
}

it('resumes Stage 5 fanout on a wide-unit DAG, without republishing certified units', async () => {
  const h = await createMemoryMigrationHarness(seed);
  const stop = new AbortController();
  const heldPublic = barrier();
  const heldIntegrator = barrier();
  const heldWorkspace = barrier();
  let interrupted: Promise<unknown> | undefined;
  try {
    await h.runtime().run({ until: 'skeleton' });
    const pass = installUnitScripts(h);
    const hold = (
      scope: AgentSelector['scope'], holdAt: ReturnType<typeof barrier>,
    ) => h.script.agent('auditor', { stage: 5, scope }, async ({ exec }) => {
      await holdAt.pause(exec.signal);
      return pass();
    });
    hold(discovery(shardIds[0]!), heldPublic);
    hold(discovery(shardIds[1]!), heldIntegrator);
    hold(discovery(shardIds[2]!), heldWorkspace);
    const run = h.runtime().resume({ until: 'verified', signal: stop.signal });
    interrupted = run;
    const premature = run.then(() => { throw new Error('Run ended before the requested fanout cut'); });
    await Promise.race([Promise.all([heldPublic.reached, heldIntegrator.reached]), premature]);
    expect(h.script.agentCalls.filter(call => call.dispatch?.stage === 5)).toHaveLength(2);
    heldPublic.release();
    await Promise.race([heldWorkspace.reached, premature]);
    const before = h.read(ledger => ({
      tip: ledger.getRunMeta()?.activeCommit,
      publications: ledger.listUnits().map(unit => [unit.unitId, unit.cert?.commitOid]),
      audits: ledger.listInvocations().filter(invocation => invocation.stage === 5),
    }));
    expect(before.publications).toHaveLength(units.length);
    expect(before.publications.every(([, commit]) => typeof commit === 'string')).toBe(true);
    expect(before.audits.filter(invocation => invocation.status === 'ok')).toHaveLength(1);
    expect(before.audits.filter(invocation => invocation.status === 'pending')).toHaveLength(2);
    stop.abort(new Error('interrupt open Stage 5 fanout'));
    await expect(run).rejects.toThrow();
    expect(h.read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();

    for (const shard of shardIds) h.script.agent('auditor', { stage: 5, scope: discovery(shard, 2) }, pass);
    await expect(h.runtime().resume({ until: 'verified' })).resolves.toMatchObject({
      status: 'stopped', stage5: { assuranceLevel: 'differentially-verified' },
    });
    expect(h.read(ledger => ledger.listUnits().map(unit => [unit.unitId, unit.cert?.commitOid]))).toEqual(before.publications);
    expect(h.read(ledger => ledger.getSafePoint('verified')?.commitOid)).toBe(before.tip);
    expect(h.script.agentCalls.filter(call => call.role === 'implementer' && call.taskId === 'integrate:core')).toHaveLength(1);
    for (const shard of shardIds) {
      const attempts = h.script.agentCalls.filter(call => call.dispatch?.scope === discovery(shard)
        || call.dispatch?.scope === discovery(shard, 2));
      expect(attempts).toHaveLength(2);
      expect(new Set(attempts.map(call => call.dispatch?.sessionId)).size).toBe(2);
    }

    h.script.agent('e2e-tester', { stage: 5 }, () => ({ output: { ...reply, outputFiles: [], suites: [] } }));
    h.script.agent('doc-writer', { stage: 5 }, () => ({
      output: { ...reply, outputFiles: [h.docsFile], documents: [{ path: h.docsFile, kind: 'migration-notes', title: 'Workspace notes' }] },
      edits: [{ path: h.docsFile, content: '# Workspace migration notes\n' }],
    }));
    const finalScope = 'final:discovery:p1:r1:workspace-seam:0';
    h.script.agent('auditor', { stage: 5, scope: finalScope }, pass);
    await expect(h.runtime().resume()).resolves.toMatchObject({ status: 'completed' });
    expect(h.script.agentCalls.filter(call => call.dispatch?.scope?.startsWith('final:discovery'))
      .map(call => call.dispatch?.scope)).toEqual([finalScope]);
    expect(h.read(ledger => ledger.getSafePoint('final')?.commitOid)).not.toBe(before.tip);
    h.assertComplete();
  } finally {
    stop.abort();
    await interrupted?.catch(() => undefined);
    await h.close();
  }
});
