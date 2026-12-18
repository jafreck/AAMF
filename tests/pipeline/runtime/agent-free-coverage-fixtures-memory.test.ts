import { createMemoryMigrationHarness } from '../../helpers/memory-migration-harness.js';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { parseMigrationSpec, type CompilationUnitSpec, type SandboxExecutor } from '../../../src/spec/index.js';
import { verifyBaselineIntegrity } from '../../../src/verification/index.js';
import { coverageFixtureIndex } from '../../helpers/coverage-fixtures-index.js';
import { readAssignedAuditFiles } from '../../helpers/deferred-audit-fixture.js';
import { createMigrationFixture, writeFixture } from '../../helpers/migration-fixture.js';
import { processResult } from '../../helpers/scripted-migration-io.js';

const reply: { status: 'completed'; summary: string; outputFiles: string[] } = {
  status: 'completed', summary: 'Synthetic migration', outputFiles: [],
};
const unit: CompilationUnitSpec = {
  id: 'core', name: 'Core', targetPath: 'packages/core', sourceFiles: ['increment.py'], dependsOn: [],
};
const incrementIndex = coverageFixtureIndex([{ path: 'increment.py', symbols: [{ name: 'increment', start: 1, end: 2 }] }]);

it('07 rejects resume after source bytes change, before reusing or recapturing the pinned baseline', async () => {
  const h = await createMemoryMigrationHarness(async root => ({
    ...await createMigrationFixture(root), sourceIndexService: incrementIndex,
  }));
  try {
    h.architect();
    await expect(h.runtime().run({ until: 'skeleton' })).resolves.toMatchObject({ status: 'stopped' });
    const baseline = join(h.stateDir, 'oracle-baseline');
    const before = await verifyBaselineIntegrity(baseline);
    expect(before).toMatchObject({ valid: true, fileCount: 1 });
    const head = h.read(ledger => ledger.getHead());
    await writeFixture(h.sourcePath, 'increment.py', 'def increment(x):\n    return x + 7\n');
    await expect(h.runtime().resume()).rejects.toThrow(/current source fingerprint .* does not match .* pinned/i);
    expect(await verifyBaselineIntegrity(baseline)).toEqual(before);
    expect(h.read(ledger => ledger.getHead())).toBe(head);
    expect(h.read(ledger => ledger.getSafePoint('final'))).toBeUndefined();
    expect(h.script.trace.events.filter(event => event.kind === 'process.request')
      .map(event => event.detail)
      .filter(detail => typeof detail === 'object' && detail !== null && 'command' in detail
        && (detail.command === 'fixture-capture' || detail.command === 'fixture-verify'))).toEqual([
      expect.objectContaining({ command: 'fixture-capture' }),
    ]);
    expect(h.script.agentCalls.map(call => call.role)).toEqual(['architect']);
    h.assertComplete();
  } finally { await h.close(); }
});

it.each(['corrected', 'exhausted'] as const)('10 validates ownership and cycles before freezing a plan (%s repair)', async mode => {
  const h = await createMemoryMigrationHarness(async root => ({
    ...await createMigrationFixture(root), sourceIndexService: incrementIndex,
  }));
  try {
    const invalid: CompilationUnitSpec[] = [
      { ...unit, id: 'bad-left', targetPath: 'packages/bad-left', dependsOn: ['bad-right'] },
      { ...unit, id: 'bad-right', targetPath: 'packages/bad-right', dependsOn: ['bad-left'] },
    ];
    h.script.agent('architect', { stage: 1 }, ({ request }) => {
      if ((request.attempt ?? 0) > 1) {
        expect(request.prompt.combinedPrompt).toMatch(/duplicate|multiple owners/i);
        expect(request.prompt.combinedPrompt).toContain('unit-dag-cycle');
      }
      const units = mode === 'corrected' && request.attempt === 2 ? [unit] : invalid;
      return { output: { ...reply, units, patterns: 'Translate increment.', boundaryContracts: [], risks: [] } };
    }, mode === 'corrected' ? 2 : 4);
    if (mode === 'exhausted') {
      await expect(h.runtime().run()).rejects.toThrow(/remained invalid after 3 repair rounds/);
      expect(h.read(ledger => ledger.listSafePoints().map(point => point.name))).toEqual(['init']);
      expect(h.read(ledger => ledger.getActivePlan())).toBeUndefined();
      expect(h.script.agentCalls.every(call => call.role === 'architect')).toBe(true);
    } else {
      h.implement();
      h.audit(3);
      h.audit(5);
      h.finalize();
      const result = await h.runtime().run();
      expect(result).toMatchObject({ status: 'completed', stage1: { repairRounds: 1 } });
      expect(h.read(ledger => ledger.getActivePlan()?.units.map(item => item.id))).toEqual(['core']);
      expect(h.read(ledger => ledger.listTasks().map(task => [task.unitId, task.status]))).toEqual([['core', 'integrated']]);
      expect(h.script.agentCalls.slice(0, 3).map(call => [call.role, call.unitId])).toEqual([
        ['architect', undefined], ['architect', undefined], ['implementer', 'core'],
      ]);
    }
    h.assertComplete();
  } finally { await h.close(); }
});

it.each(['exact witness', 'wrong obligation ID', 'unchanged witness path'] as const)(
  '11 only closes an intra-unit cycle placeholder with its exact changed-file witness (%s)', async mode => {
    const h = await createMemoryMigrationHarness(async root => {
      const f = await createMigrationFixture(root, 'typescript', false, 1);
      const sources = ['left.py', 'right.py'] as const;
      const symbols = ['left', 'right'] as const;
      for (const [i, file] of sources.entries()) {
        await writeFixture(f.sourcePath, file, `def ${symbols[i]}(n):\n${'    # fixture body\n'.repeat(38)}    return n if n <= 0 else ${symbols[1 - i]}(n - 1)\n`);
      }
      const sourceIndexService = coverageFixtureIndex([
        { path: 'left.py', symbols: [{ name: 'left', start: 1, end: 40, calls: ['right'] }] },
        { path: 'right.py', symbols: [{ name: 'right', start: 1, end: 40, calls: ['left'] }] },
      ]);
      const spec = parseMigrationSpec({ ...f.spec, pipeline: { ...f.spec.pipeline, maxLinesPerTask: 50 } });
      f.script.agent('architect', { stage: 1 }, () => ({
        output: { ...reply, units: [{ ...unit, sourceFiles: [...sources] }], patterns: 'Migrate both peers.', boundaryContracts: [], risks: [] },
      }));
      return { ...f, spec, sourceIndexService };
    });
    try {
      await h.runtime().run({ until: 'skeleton' });
      const plan = h.read(ledger => ledger.getActivePlan());
      const [placeholder, extra] = h.read(ledger => ledger.listObligations().filter(o => o.kind === 'skeleton-placeholder'));
      if (!plan || !placeholder || extra) throw new Error('Expected exactly one deferred cycle placeholder');
      const owner = plan.tasks.find(task => task.id === placeholder.ownerTaskId);
      const predecessor = plan.tasks.find(task => owner && task.deferredCycleDeps?.includes(owner.id));
      const ownerPath = owner?.ownedPaths[0];
      const predecessorPath = predecessor?.ownedPaths[0];
      if (!owner || !predecessor || !ownerPath || !predecessorPath) throw new Error('Missing deferred-cycle task ownership');
      expect(placeholder).toMatchObject({ status: 'open', id: `intra-cycle-stub:core:${predecessor.id}->${owner.id}` });
      const temporary = 'export const peer = (_n: number) => -999;\n';
      const implemented = `import { first } from './${basename(predecessorPath, '.ts')}.js';\nexport const peer = (n: number): number => n <= 0 ? n : first(n - 1);\n`;
      h.script.agent('implementer', { stage: 3, taskId: predecessor.id }, ({ request }) => {
        expect(request.prompt.combinedPrompt).toContain('Deferred Intra-Unit Cycle Seams');
        return {
          output: { ...reply, taskId: predecessor.id },
          edits: [
            { path: predecessorPath, content: `import { peer } from './${basename(ownerPath, '.ts')}.js';\nexport const first = (n: number): number => n <= 0 ? n : peer(n - 1);\n` },
            { path: ownerPath, content: temporary },
          ],
        };
      });
      h.script.agent('implementer', { stage: 3, taskId: owner.id }, async ({ exec }) => {
        await expect(readFile(join(exec.cwd, ownerPath), 'utf8')).resolves.toBe(temporary);
        return { output: { ...reply, taskId: owner.id }, edits: [{ path: ownerPath, content: implemented }] };
      });
      h.script.agent('auditor', { stage: 3, taskId: predecessor.id }, () => ({
        output: {
          ...reply, coverage: { checkedFiles: [predecessorPath, ownerPath], checkedSymbols: ['first'] }, findings: [],
        },
      }));
      h.script.agent('auditor', { stage: 3, taskId: owner.id }, async ({ request, exec }) => {
        expect(request.prompt.combinedPrompt).toContain(placeholder.id);
        await expect(readFile(join(exec.cwd, ownerPath), 'utf8')).resolves.toBe(implemented);
        return { output: {
          ...reply,
          coverage: { checkedFiles: [ownerPath, predecessorPath], checkedSymbols: ['peer'] },
          findings: [],
          placeholderWitnesses: [{
            obligationId: mode === 'wrong obligation ID' ? `${placeholder.id}:other` : placeholder.id,
            targetPath: mode === 'unchanged witness path' ? predecessorPath : ownerPath,
          }],
        } };
      });
      if (mode === 'exact witness') {
        h.script.agent('auditor', { stage: 3, scope: 'unit-audit:core' }, async ({ exec }) => ({
          output: { ...reply, coverage: { checkedFiles: await readAssignedAuditFiles(exec), checkedSymbols: ['peer', 'first'] }, findings: [] },
        }));
      }
      const run = h.runtime().resume({ until: 'unit:core' });
      if (mode === 'exact witness') await expect(run).resolves.toMatchObject({ status: 'stopped' });
      else await expect(run).rejects.toThrow(/failed gate.*task-audit/);
      const { record, gates } = h.read(ledger => ({
        record: ledger.listObligations().find(o => o.id === placeholder.id),
        gates: ledger.listGateResults(),
      }));
      if (mode === 'exact witness') {
        expect(record?.status).toBe('discharged');
        expect(gates).toContainEqual(expect.objectContaining({ passed: true, evidence: expect.objectContaining({
          placeholderWitnesses: [{ obligationId: placeholder.id, targetPath: ownerPath }],
        }) }));
        const repo = h.repo();
        const head = h.read(ledger => ledger.getHead());
        const file = (await repo.readTreeEntries(await repo.getCommitTree(head))).get(ownerPath);
        if (!file) throw new Error('Missing published peer implementation');
        await expect(repo.readBlob(file.oid)).resolves.toBe(implemented);
      } else {
        expect(record?.status).toBe('open');
        expect(gates.flatMap(gate => gate.findings)).toContainEqual(expect.objectContaining({
          id: `placeholder-witness:${placeholder.id}`, category: 'unverified-placeholder',
        }));
        expect(h.read(ledger => ledger.getSafePoint('cut-1'))).toBeUndefined();
      }
      h.assertComplete();
    } finally { await h.close(); }
  },
);

it.each(['lockfile', 'source'] as const)('12 binds scaffold verification to the actual tree after a %s mutation', async mode => {
  const h = await createMemoryMigrationHarness(createMigrationFixture);
  try {
    h.architect();
    let runs = 0;
    const changedPath = mode === 'lockfile' ? 'package-lock.json' : h.targetFile;
    const authoredBytes = mode === 'lockfile' ? '{"lockfileVersion":3}\n' : 'export const injectedByBuild = true;\n';
    const sandbox: SandboxExecutor = {
      ...h.script.sandbox,
      async exec(request) {
        if (request.command !== 'fixture-build') return h.script.sandbox.exec(request);
        if (++runs === 1) await writeFixture(request.cwd, changedPath, authoredBytes);
        else await expect(readFile(join(request.cwd, changedPath), 'utf8')).resolves.toBe(authoredBytes);
        return processResult('build command exited successfully');
      },
    };
    const run = h.runtime({ sandbox }).run({ until: 'skeleton' });
    if (mode === 'lockfile') await expect(run).resolves.toMatchObject({ status: 'stopped' });
    else await expect(run).rejects.toThrow(/changed the candidate tree: packages\/core\/src\/increment\.ts/);
    const { gates, skeleton, plan } = h.read(ledger => ({
      gates: ledger.listGateResults().filter(g => g.gateName === 'stage2-scaffold-build'),
      skeleton: ledger.getSafePoint('skeleton'), plan: ledger.getActivePlan(),
    }));
    expect(gates[0]).toMatchObject({
      passed: false,
      findings: [expect.objectContaining({ category: mode === 'lockfile' ? 'scaffold-lockfiles-prepared' : 'verification-tree-changed' })],
    });
    if (mode === 'lockfile') {
      expect(runs).toBe(2);
      expect(gates).toHaveLength(2);
      expect(gates[1]).toMatchObject({ passed: true, treeOid: skeleton?.treeOid });
      expect(gates[0]?.treeOid).not.toBe(gates[1]?.treeOid);
      if (!skeleton) throw new Error('Missing verified skeleton');
      const repo = h.repo();
      const lock = (await repo.readTreeEntries(skeleton.treeOid)).get(changedPath);
      if (!lock) throw new Error('Missing published lockfile');
      await expect(repo.readBlob(lock.oid)).resolves.toBe(authoredBytes);
    } else {
      expect(runs).toBe(1);
      expect(gates).toHaveLength(1);
      expect(skeleton).toBeUndefined();
      expect(plan).toBeUndefined();
    }
    h.assertComplete();
  } finally { await h.close(); }
});
