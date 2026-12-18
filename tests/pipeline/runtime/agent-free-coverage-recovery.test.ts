import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMemoryMigrationHarness } from '../../helpers/memory-migration-harness.js';
import { writeFixture } from '../../helpers/migration-fixture.js';
import { barrier, processResult } from '../../helpers/scripted-migration-io.js';
import { extractStage5ObligationIds } from '../../helpers/stage4-5-harness.js';
import {
  apiBytes, auditReply, complete, exposeStage5Audits, extraUnitPath, failedOracle, fixedVerdicts,
  pathFinding, readFixtureFile, recoveryFixture, recoverySandbox, repairMarker, resolverComplete,
} from '../../helpers/coverage-recovery-fixture.js';

const api = extraUnitPath('api');
const support = extraUnitPath('support');
const oracleBuild = 'fixture-build';
const oracleVerify = 'fixture-verify';
const repairReceipts = (h: Awaited<ReturnType<typeof setup>>) =>
  h.read(ledger => ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair'));

async function setup(options?: Parameters<typeof recoveryFixture>[1]) {
  const h = await createMemoryMigrationHarness(root => recoveryFixture(root, options));
  h.prime();
  return h;
}

async function tipBytes(h: Awaited<ReturnType<typeof setup>>, path: string) {
  const repo = h.repo();
  const tree = await repo.getCommitTree(h.read(ledger => ledger.getHead()));
  const entry = (await repo.readTreeEntries(tree)).get(path);
  return entry && repo.readBlob(entry.oid);
}

async function exerciseCombinedOracleRegression() {
  const h = await setup({ multi: true });
  const core = h.targetFile;
  const bothWorkers = barrier();
  const seen = new Set<string>();
  const workerChecks: string[] = [];
  const combinedFailures: string[] = [];
  const evaluate = async (cwd: string) => {
    const fixed = await Promise.all([core, api].map(async path => (await readFixtureFile(cwd, path)).includes(repairMarker)));
    if (fixed.every(Boolean)) {
      combinedFailures.push(cwd);
      return failedOracle([pathFinding('combined-regression', core)], 'The combined output violates parity.');
    }
    if (fixed.some(Boolean)) return processResult('The worker change is locally valid');
    return failedOracle([
      pathFinding('core-local', core), pathFinding('core-secondary', core),
      pathFinding('api-local', api), pathFinding('api-secondary', api),
    ]);
  };
  try {
    await h.runtime().run({ until: 'unit:api' });
    const cut = h.read(ledger => ledger.getHead());
    h.script.agent('resolver', { stage: 4 }, async call => {
      const { request, exec } = call;
      expect(request.prompt.resolverProfile).toBe('wave');
      const path = request.prompt.combinedPrompt.includes('core-local behavior differs') ? core : api;
      seen.add(path);
      if (seen.size === 2) bothWorkers.release();
      await bothWorkers.pause(exec.signal);
      await call.edit({ path, content: (path === core ? h.output(1) : apiBytes('api')) + repairMarker });
      if ((await evaluate(exec.cwd)).exitCode === 0) workerChecks.push(path);
      return { output: resolverComplete };
    }, 2);
    const sandbox = recoverySandbox(h.script, request => request.command === oracleVerify ? evaluate(request.cwd) : undefined);
    await expect(h.runtime({ sandbox }).resume({ until: 'oracle' })).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
    expect([...seen].sort()).toEqual([api, core].sort());
    expect(workerChecks.sort()).toEqual([api, core].sort());
    expect(combinedFailures).not.toHaveLength(0);
    expect(h.read(ledger => ledger.getSafePoint('oracle'))).toBeUndefined();
    expect(h.read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();
    expect(h.read(ledger => ledger.listSafePoints())).toContainEqual(expect.objectContaining({ commitOid: cut }));
    h.assertComplete();
    return { cut, head: h.read(ledger => ledger.getHead()) };
  } finally { bothWorkers.release(); await h.close(); }
}

it('30: isolated Stage 4 fixes pass, but the merged oracle fails and withholds certification', async () => {
  await exerciseCombinedOracleRegression();
});

it.fails('30: merged Stage 4 oracle failure must not advance the integration head', async () => {
  const { cut, head } = await exerciseCombinedOracleRegression();
  // Stage 4 currently publishes deterministic merge results before checking the merged oracle.
  expect(head).toBe(cut);
});

it('31: changing opaque gate wording cannot reset the identical-failure stall budget', async () => {
  const h = await setup({ rounds: 8 });
  let words = 0;
  let edits = 0;
  try {
    h.script.agent('resolver', { stage: 4 }, () => ({
      output: resolverComplete,
      edits: [{ path: h.targetFile, content: h.output(1) + `// Attempt ${++edits}\n` }],
    }), 4);
    const sandbox = recoverySandbox(h.script, request =>
      request.command === oracleBuild && /stage4-oracle-(warm|cold)-/.test(request.cwd)
        ? Promise.resolve(processResult('', 9, `opaque transient linker wording #${++words}`))
        : undefined);
    await expect(h.runtime({ sandbox }).run({ until: 'oracle' })).rejects.toThrow(/stalled after 4 consecutive edit round.*identical failure signature/);
    expect(words).toBe(5);
    expect(repairReceipts(h)).toHaveLength(4);
    const failed = h.read(ledger => ledger.listGateResults({ passed: false })).filter(gate => gate.gateName === 'oracle-build');
    expect(new Set(failed.map(gate => gate.treeOid)).size).toBe(5);
    expect(failed.every(gate => gate.evidence?.['opaqueFailure'] === true && gate.evidence?.['exitCode'] === 9)).toBe(true);
    expect(h.read(ledger => ledger.getSafePoint('oracle'))).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('32: scopes structured repair paths exactly and rejects an edit to the sibling named in logs', async () => {
  const h = await setup({ multi: true });
  const core = h.targetFile;
  try {
    h.script.agent('resolver', { stage: 4 }, async ({ request }) => {
      expect(request.prompt.resolverProfile).toBe('wave');
      const prompt = request.prompt.combinedPrompt;
      if (prompt.includes('fix-core behavior differs')) {
        expect(prompt).toContain(`Write scope: \`${core}\``);
        expect(prompt).not.toContain('fix-api behavior differs');
        expect(prompt).not.toContain(`debug: previously inspected ${api}`);
        return {
          output: resolverComplete,
          edits: [{ path: api, content: apiBytes('api') + '// UNAUTHORIZED SIBLING\n' }],
        };
      }
      return { output: resolverComplete, edits: [{ path: api, content: apiBytes('api') + repairMarker }] };
    }, 2);
    const sandbox = recoverySandbox(h.script, request => request.command === oracleVerify ? (async () => {
      const findings = [pathFinding('fix-core', core, api), pathFinding('related-core', core, api)];
      if (!(await readFixtureFile(request.cwd, api)).includes(repairMarker)) {
        findings.push(pathFinding('fix-api', api), pathFinding('related-api', api));
      }
      return failedOracle(findings, `debug: previously inspected ${api}`);
    })() : undefined);
    await expect(h.runtime({ sandbox }).run({ until: 'oracle' })).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
    expect(await tipBytes(h, api)).toBe(apiBytes('api') + repairMarker);
    expect(await tipBytes(h, core)).toBe(h.output(1));
    expect(repairReceipts(h)).toHaveLength(1);
    expect(h.read(ledger => ledger.listSpans({ stage: 4 })).some(
      span => JSON.stringify(span).includes('Out-of-scope write(s)'),
    )).toBe(true);
    h.assertComplete();
  } finally { await h.close(); }
});

it.each(['unchanged tree', 'unrelated changed line'] as const)('33: a purported fix with %s does not close the live finding', async mode => {
  const h = await setup({ rounds: 2 });
  const issue = {
    ...pathFinding('fixture:negative-branch', h.targetFile),
    repairPaths: mode === 'unrelated changed line' ? [h.targetFile, h.testFile] : [h.targetFile],
  };
  const confirmScopes: string[] = [];
  try {
    await h.runtime().run({ until: 'oracle' });
    h.script.agent('resolver', { stage: 5 }, () => ({
      output: {
        ...resolverComplete, summary: 'The defect should be fixed now',
        ...(mode === 'unchanged tree' ? { unresolvedFindingIds: [issue.id] } : { resolvedFindingIds: [issue.id] }),
      },
      ...(mode === 'unrelated changed line' ? { edits: [{ path: h.testFile, content: 'export const expected = 42; // unrelated\n' }] } : {}),
    }));
    const backend = exposeStage5Audits(h.script, async (request, cwd) => {
      if (request.dispatch?.scope?.includes('diff-confirmation')) {
        confirmScopes.push(request.dispatch.scope);
        const cited = mode === 'unchanged tree' ? h.targetFile : h.testFile;
        const verdicts = fixedVerdicts(request, `${cited}:1 confirms the behavior`);
        expect(verdicts.map(v => v.findingId)).toEqual([issue.id]);
        expect(await readFixtureFile(cwd, h.targetFile)).toBe(h.output(1));
        return auditReply([h.targetFile, h.testFile], [], { verdicts });
      }
      return auditReply([h.targetFile, h.testFile], [issue]);
    });
    await expect(h.runtime({ backend }).resume({ until: 'verified' })).rejects.toThrow(/Stage 5 .*audit failed/);
    expect(confirmScopes.length).toBeGreaterThan(0);
    expect(h.read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();
    expect(h.read(ledger => ledger.listGateResults({ passed: false })).flatMap(row => row.findings)).toContainEqual(
      expect.objectContaining({ id: issue.id, filePath: h.targetFile }),
    );
    expect(await tipBytes(h, h.targetFile)).toBe(h.output(1));
    if (mode === 'unchanged tree') expect(repairReceipts(h)).toHaveLength(0);
    else {
      expect(repairReceipts(h)).toHaveLength(1);
      expect(await tipBytes(h, h.testFile)).toContain('// unrelated');
    }
    h.assertComplete();
  } finally { await h.close(); }
});

it('34: a new file and manifest re-audit impacted shards but a passing shard cannot clear an unavailable one', async () => {
  const h = await setup({ multi: true, independent: true });
  const newPath = 'packages/api/src/generated-contract.ts';
  const manifest = 'package.json';
  const scopes: string[] = [];
  try {
    await h.runtime().run({ until: 'oracle' });
    const issue = {
      ...pathFinding('fixture:cross-shard', h.targetFile),
      repairPaths: [newPath, manifest],
    };
    h.script.agent('resolver', { stage: 5 }, async ({ exec }) => {
      const current = JSON.parse(await readFixtureFile(exec.cwd, manifest)) as Record<string, unknown>;
      return {
        output: { ...resolverComplete, resolvedFindingIds: [issue.id] },
        edits: [
          { path: newPath, content: 'export const generatedContract = 42;\n' },
          { path: manifest, content: JSON.stringify({ ...current, description: 'Records the cross-shard contract' }) + '\n' },
        ],
      };
    });
    const backend = exposeStage5Audits(h.script, async (request, cwd) => {
      const scope = request.dispatch?.scope ?? '';
      scopes.push(scope);
      if (scope.includes('diff-confirmation')) {
        return auditReply([newPath, manifest], [], { verdicts: fixedVerdicts(request, `${newPath} and ${manifest} agree`) });
      }
      const checked = scope.includes('public-boundary:support') ? [support, 'packages/support/src/index.ts']
        : scope.includes('public-boundary:api') ? [api, 'packages/api/src/index.ts'] : [h.targetFile];
      if (scope.includes(':p2:') && scope.includes('public-boundary:api')) {
        await expect(readFixtureFile(cwd, newPath)).resolves.toContain('generatedContract');
        return auditReply([...checked, newPath], [], { status: 'failed', summary: 'Fixture audit shard unavailable' });
      }
      return auditReply(checked, scope.includes(':p1:') && scope.includes('workspace-seam') ? [issue] : []);
    });
    await expect(h.runtime({ backend }).resume({ until: 'verified' })).rejects.toThrow(/Stage 5 cross-unit audit failed.*Fixture audit shard unavailable/);
    expect(scopes.filter(scope => scope.includes(':p1:'))).toEqual(expect.arrayContaining([
      expect.stringContaining('public-boundary:api'), expect.stringContaining('public-boundary:support'), expect.stringContaining('workspace-seam'),
    ]));
    const second = scopes.filter(scope => scope.includes(':p2:'));
    expect(second.filter(scope => scope.includes('public-boundary:api'))).toHaveLength(2);
    expect(second).toContainEqual(expect.stringContaining('workspace-seam'));
    expect(second).not.toContainEqual(expect.stringContaining('public-boundary:support'));
    expect(await tipBytes(h, newPath)).toContain('generatedContract');
    expect(await tipBytes(h, manifest)).toContain('cross-shard contract');
    const failed = h.read(ledger => ledger.listGateResults({ passed: false })).find(row => row.evidence?.['auditorInvocationFailed']);
    expect(failed?.evidence?.['shards']).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'public-boundary:api', discoveryPass: 2, passed: false, auditorInvocationFailed: true }),
      expect.objectContaining({ id: 'workspace-seam', discoveryPass: 2, passed: true }),
    ]));
    expect(h.read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it('35: a warm pass using an ignored cache artifact cannot substitute for cold verification', async () => {
  const h = await setup();
  const cacheProduct = 'cache-only-build-product';
  const warm: string[] = [];
  const cold: string[] = [];
  try {
    h.script.agent('resolver', { stage: 4 }, () => ({
      output: resolverComplete,
      edits: [{ path: h.targetFile, content: h.output(1) + '// Retry changed the tree, not the build inputs\n' }],
    }));
    const sandbox = recoverySandbox(h.script, request => {
      if (!/stage4-oracle-(warm|cold)-/.test(request.cwd)) return;
      return (async () => {
        const cache = request.env?.['NPM_CONFIG_CACHE'];
        if (request.command === oracleBuild && request.cwd.includes('stage4-oracle-warm-')) {
          expect(cache).toBeDefined();
          await writeFixture(cache!, cacheProduct, 'not committed\n');
        }
        if (request.command !== 'fixture-test') return h.script.sandbox.exec(request);
        if (request.cwd.includes('stage4-oracle-warm-')) {
          await expect(readFile(join(cache!, cacheProduct), 'utf8')).resolves.toBe('not committed\n');
          warm.push(request.cwd);
          return h.script.sandbox.exec(request);
        }
        if (cache) await expect(access(join(cache, cacheProduct))).rejects.toMatchObject({ code: 'ENOENT' });
        cold.push(request.cwd);
        return processResult('', 1, 'cold build cannot find cached output');
      })();
    });
    await expect(h.runtime({ sandbox }).run({ until: 'verified' })).rejects.toThrow(/Stage 4 functional\/oracle verification failed/);
    expect(warm).not.toHaveLength(0);
    expect(cold).not.toHaveLength(0);
    const checks = h.read(ledger => ledger.listVerifications()).filter(row => row.stage === 4 && row.scopeId === 'oracle');
    const warmPass = checks.find(row => !row.cold && row.status === 'passed');
    expect(warmPass).toBeDefined();
    expect(checks).toContainEqual(expect.objectContaining({ treeOid: warmPass?.treeOid, cold: true, status: 'failed' }));
    expect(await tipBytes(h, cacheProduct)).toBeUndefined();
    expect(h.read(ledger => ledger.getSafePoint('verified'))).toBeUndefined();
    h.assertComplete();
  } finally { await h.close(); }
});

it.each(['deliverable removed', 'behavior regressed'] as const)('36: %s in finalization restores the exact verified tree before corrected verification', async mode => {
  const deliverable = 'packages/core/assets/reference.dat';
  const h = await setup({ deliverable });
  const e2e = 'import { increment } from "./increment";\nexport const matches = increment(41) === 42;\n';
  try {
    const backend = exposeStage5Audits(h.script, async (request, cwd) => {
      const files = [h.targetFile, h.testFile];
      for (const path of [deliverable, h.e2eFile, h.docsFile]) {
        if (await access(join(cwd, path)).then(() => true, () => false)) files.push(path);
      }
      const ids = extractStage5ObligationIds(request.prompt.combinedPrompt);
      if (!ids.length) return auditReply(files);
      return auditReply(files, [], { verdicts: ids.map((findingId) => ({
        findingId, status: 'confirmed-fixed', evidence: `Checked ${findingId} in ${h.targetFile}`,
      })) });
    });
    await expect(h.runtime({ backend }).run({ until: 'verified' })).resolves.toMatchObject({ status: 'stopped' });
    const verified = h.read(ledger => ledger.getSafePoint('verified'))!;
    const obligations = h.read(ledger => ledger.listObligations());
    h.script.agent('e2e-tester', { stage: 5 }, () => ({
      output: { ...complete, outputFiles: [h.e2eFile] },
      edits: [{ path: h.e2eFile, content: e2e }],
    }));
    h.script.agent('doc-writer', { stage: 5 }, () => ({
      output: { ...complete, outputFiles: [h.docsFile] },
      edits: [
        { path: h.docsFile, content: '# Broken finalization\n' },
        ...(mode === 'deliverable removed' ? [{ path: deliverable, remove: true as const }]
          : [{ path: h.targetFile, content: h.output(1, 99) }]),
      ],
    }));
    const error = mode === 'deliverable removed' ? /Obligation Ledger not closed/ : /post-doc-writer verification failed/;
    await expect(h.runtime({ backend }).resume()).rejects.toThrow(error);
    expect(await h.repo().getCommitTree(h.read(ledger => ledger.getHead()))).toBe(verified.treeOid);
    expect(h.read(ledger => ledger.getSafePoint('final'))).toBeUndefined();
    expect(h.read(ledger => ledger.listObligations())).toEqual(obligations);
    expect(await tipBytes(h, deliverable)).toBe('deliverable fixture\n');
    expect(await tipBytes(h, h.e2eFile)).toBeUndefined();
    expect(await tipBytes(h, h.docsFile)).toBeUndefined();

    h.finalize({ artifacts: true });
    await expect(h.runtime({ backend }).resume()).resolves.toMatchObject({
      status: 'completed', stage5: { assuranceLevel: 'differentially-verified' },
    });
    const final = h.read(ledger => ledger.getSafePoint('final'))!;
    expect(final.treeOid).not.toBe(verified.treeOid);
    expect(await tipBytes(h, h.targetFile)).toBe(h.output(1));
    expect(await tipBytes(h, h.e2eFile)).toBe(e2e);
    expect(await tipBytes(h, h.docsFile)).toContain('# Increment migration');
    expect(h.read(ledger => ledger.listVerifications(undefined, final.treeOid))).toContainEqual(expect.objectContaining({ cold: true, status: 'passed' }));
    expect(h.read(ledger => ledger.getObligation('non-code-asset:reference.dat'))).toMatchObject({
      status: 'discharged', evidenceTreeOid: final.treeOid, witness: { kind: 'verified-artifact', paths: [deliverable] },
    });
    h.assertComplete();
  } finally { await h.close(); }
});
