import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cargoTestReport } from '../../helpers/test-reports.js';
import { extractSourceParityAssignments } from '../../helpers/source-parity-fixtures.js';
import { defineFlow, step } from '@cadre-dev/framework/flow';
import { DEFAULT_MAX_DYNAMIC_BYTES } from '../../../src/agents/prompt-assembler.js';
import {
  STAGE5_STATE_METADATA_KEY,
  hasColdCertificationOnTree,
  verificationProfileId,
  settleRemainingObligations,
  stage5ScopeFlowId,
} from '../../../src/pipeline/index.js';
import { convergenceWaiverOptions, runWarmDeterministicGates } from '../../../src/verification/workspace/gates.js';
import { runVerificationInLease } from '../../../src/pipeline/convergence/helpers.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import { buildStage5ObligationVerdictItem } from '../../../src/pipeline/stages/stage5/audit-verdicts.js';
import { registerStage4SourceParity } from '../../../src/pipeline/stages/stage5/source-parity.js';
import { resolveLanguagePack } from '../../../src/languages/index.js';
import { Stage5FlowStateSchema, type GateFinding } from '../../../src/spec/index.js';
import { GitWorkspaceRepo, RunLedger, type PromoteRequest } from '../../../src/workspace/index.js';
import { makeMinimalSpec, makePlan } from '../../helpers/shard-audit-fixtures.js';
import { createTestResources } from '../../helpers/test-resources.js';
import {
  PUBLIC_BOUNDARY_TWO_UNITS,
  SIMPLE_TWO_UNITS,
  createStage45Harness,
  extractConfirmOpenFindingIds,
  extractStage5ObligationIds,
  isStage5AuditRequest,
  isStage5ConfirmationRequest,
  makeConfirmAudit,
  makeFailingAudit,
  makePassingAudit,
  makeResolverOk,
  makeStage5AuditResponse,
  makeStage5ObligationVerdictResponse,
  writeTargetFile,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage5-audit-final-tests');

afterAll(async () => {
  await harness.cleanup();
});

describe('Stage 5 certification contracts', () => {
  it('honors only the Stage 5 scope during full and warm Stage 5 verification', async () => {
    for (const [label, scope, passed] of [['primary', 'zero-tests:stage5', true], ['stage4-only', 'zero-tests:stage4', false]] as const) {
      const ws = await harness.setupWorkspace({
        label: `stage5-waiver-${label}`, withOracle: false,
        policy: { waivers: [{ id: 'w', scope, reason: 'known empty workspace suite' }] },
      });
      let zeroTestCalls = 0;
      const runtime = ws.makeRuntime(undefined, async (req) => {
        if (req.command !== 'mock-test') return undefined;
        zeroTestCalls++;
        return { exitCode: 0, stdout: cargoTestReport(0), stderr: '', durationMs: 1, timedOut: false };
      }, {
        recipe: {
          id: 'test-stage5-waiver',
          description: 'Exercise full and warm Stage 5 verification with a real runtime context',
          buildFlow: () => defineFlow<PipelineContext>('test-stage5-waiver', [
            step<PipelineContext>({
              id: 'check-waiver',
              run: async ({ context: ctx }) => {
                const commit = ctx.ledger.getHead();
                const tree = await ctx.gitRepo.getCommitTree(commit);
                const lease = await ctx.worktreePool.acquire(commit);
                try {
                  const full = await runVerificationInLease(ctx, lease, tree, 'verified', { stage: 5, changedManifestPaths: [] });
                  expect(full.passed).toBe(passed);
                  expect(full.results.find((gate) => gate.gateName === 'verified-test')).toMatchObject({ passed, evidence: { testsDiscovered: 0, testsPassed: 0 } });
                  const waiver = convergenceWaiverOptions(5);
                  const warm = await runWarmDeterministicGates(ctx, lease, tree, 'verified-warm', [], waiver.waiverScope);
                  expect(warm.passed).toBe(passed);
                  const gate = ctx.ledger.listGateResults({ treeOid: tree }).find((row) => row.gateName === 'verified-test');
                  expect(gate).toMatchObject({ passed, scopeKind: 'stage', scopeId: 'verified', evidence: { testsDiscovered: 0, testsPassed: 0 } });
                } finally {
                  await lease.release();
                }
              },
            }),
          ]),
        },
      });
      await runtime.run();
      expect(zeroTestCalls).toBe(2);
    }
  });

  it('rejects fabricated cold certification across two failed runs and requires one passing recorded verification execution', async () => {
    const ws = await harness.setupWorkspace({ label: 'atomic-cold-cert', withOracle: true });
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-atomic', planHash: 'plan-hash', activeCommit: 'c'.repeat(40) });
    const tree = 'b'.repeat(40);
    const record = (checks: readonly [string, boolean][], verificationTreeOid?: string) => {
      const id = ledger.beginVerification(0, { stage: 4, scopeKind: 'stage', scopeId: 'oracle', treeOid: tree,
        verificationTreeOid, cold: true, profileId: verificationProfileId(ws.spec), spanId: null });
      ledger.endVerification(0, id, checks.every(([, passed]) => passed), checks.map(([kind, passed]) => ({
        id: `${id}:${kind}`, stage: 4, scopeKind: 'stage', scopeId: 'oracle',
        gateName: kind === 'source-policy' ? kind : `oracle-${kind}`,
        treeOid: tree, passed, findings: [], evidence: kind === 'source-policy'
          ? { gateKind: 'static', sourcePolicyVersion: 1, sourcePolicyScope: 'workspace' }
          : { gateKind: kind },
        durationMs: 1,
      })));
    };
    record([['build', true], ['lint', true], ['test', true], ['oracle', false]]);
    record([['build', false], ['oracle', true]]);
    const fakeCtx = { spec: ws.spec, ledger };
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(false);
    record([['build', true], ['lint', true], ['test', true], ['oracle', true]]);
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(false);
    record([['build', true], ['lint', true], ['test', true], ['oracle', true], ['source-policy', true]], 'c'.repeat(40));
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(false);
    record([['build', true], ['lint', true], ['test', true], ['oracle', true], ['source-policy', true]]);
    expect(hasColdCertificationOnTree(fakeCtx, 0, tree)).toBe(true);
    expect(hasColdCertificationOnTree(fakeCtx, 1, tree)).toBe(false);
    const withMutation = { ...ws.spec, oracle: { ...ws.spec.oracle, mutationCommand: 'mutate' } };
    expect(hasColdCertificationOnTree({ ...fakeCtx, spec: withMutation }, 0, tree)).toBe(false);
    for (const command of ['verifyCommand', 'policyCommand', 'differentialCommand']) {
      const changed = { ...ws.spec, oracle: { ...ws.spec.oracle, [command]: 'new-check' } };
      expect(hasColdCertificationOnTree({ ...fakeCtx, spec: changed }, 0, tree)).toBe(false);
    }
    ledger.close();
  });
});

describe('Stage 5 cold certification and resume', () => {
  it('uses the last cut of each exact owner even when a later nested unit publication already contains the edit', async () => {
    const resources = createTestResources();
    const root = await resources.directory('disk', 'parity-owning-cuts');
    const stateDir = join(root, 'state');
    const files = join(root, 'files');
    const gitRepo = new GitWorkspaceRepo({ targetRoot: join(root, 'target'), stateDir, runId: 'parity-owning-cuts' });
    const ledger = new RunLedger(':memory:');
    const frozenPlan = makePlan([
      { id: 'a', name: 'A', targetPath: 'crates/a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'b', name: 'B', targetPath: 'crates/a/nested', sourceFiles: ['b.c'], dependsOn: ['a'] },
    ]);
    const publish = async (parent: string, kind: PromoteRequest['kind'], unitId?: string, cut?: string) => gitRepo.promote(ledger, {
      expectedParentCommit: parent, resultTreeOid: await gitRepo.writeTreeFromDir(files), kind,
      generation: 0, planHash: frozenPlan.planHash,
      ...(unitId ? { unitId } : {}),
      ...(cut ? { safePoint: { name: cut, kind: 'cut' } } : {}),
      ...(kind === 'unit-publish' ? { unitVersionRefs: [{ unitId: unitId!, version: 1 }] } : {}),
    });
    try {
      const { commitOid, treeOid } = await gitRepo.initRun(ledger, { planHash: frozenPlan.planHash });
      await gitRepo.recordSafePoint(ledger, { commitOid, treeOid, name: 'skeleton', kind: 'stage', generation: 0, unitCerts: [] });
      for (const { id, targetPath } of frozenPlan.units) {
        ledger.upsertUnit(0, { unitId: id, targetPath, status: 'pending' });
      }
      await writeTargetFile(files, 'crates/a/changed.rs', 'before\n');
      await writeTargetFile(files, 'crates/a/deleted.rs', 'obsolete\n');
      const a = await publish(commitOid, 'unit-publish', 'a', 'cut-1');
      await writeTargetFile(files, 'crates/a/changed.rs', 'after\n');
      await rm(join(files, 'crates/a/deleted.rs'));
      await writeTargetFile(files, 'crates/a/added.rs', 'new\n');
      await writeTargetFile(files, 'Cargo.toml', '# workspace before latest cut\n');
      const evolution = await publish(a.commitOid, 'api-evolution', 'a');
      await writeTargetFile(files, 'crates/a/nested/kept.rs', 'only added at the nested unit cut\n');
      await writeTargetFile(files, 'crates/a/nested/changed.rs', 'nested before\n');
      const b = await publish(evolution.commitOid, 'unit-publish', 'b', 'cut-2');
      await writeTargetFile(files, 'crates/a/nested/changed.rs', 'nested after\n');
      await writeTargetFile(files, 'Cargo.toml', '# workspace after latest cut\n');
      const oracle = await publish(b.commitOid, 'stage');
      await gitRepo.recordSafePoint(ledger, {
        commitOid: oracle.commitOid, treeOid: oracle.treeOid, name: 'oracle', kind: 'stage', generation: 0, unitCerts: [],
      });

      const context = {
        gitRepo, ledger, frozenPlan, spec: makeMinimalSpec(), languagePack: resolveLanguagePack('rust'),
        getGeneration: () => 0, obligationLedger: ledger.obligationStore(),
      };
      const scopes = await registerStage4SourceParity(context, oracle.commitOid);
      expect([...scopes.values()].map(({ path, unitId, publication }) => [path, unitId, publication.commitOid])).toEqual([
        ['Cargo.toml', undefined, b.commitOid],
        ['crates/a/added.rs', 'a', a.commitOid],
        ['crates/a/changed.rs', 'a', a.commitOid],
        ['crates/a/deleted.rs', 'a', a.commitOid],
        ['crates/a/nested/changed.rs', 'b', b.commitOid],
      ]);
      const [id, scope] = [...scopes].find(([, scope]) => scope.path === 'crates/a/changed.rs')!;
      const item = await buildStage5ObligationVerdictItem(context, context.obligationLedger.get(id)!, undefined,
        { scope, treeOid: oracle.treeOid });
      expect(item.parityPatches).toEqual([expect.objectContaining({ before: a.treeOid, after: oracle.treeOid })]);
      expect([...await registerStage4SourceParity(context, oracle.commitOid)]).toEqual([...scopes]);
    } finally {
      ledger.close();
      await resources.cleanup();
    }
  });

  it.each(['restored', 'mismatched', 'unmapped'] as const)('certifies only mapped, matching bytes for a %s binary asset', async (mode) => {
    const sourcePath = 'fixture.bin';
    const targetPath = 'crates/u1/assets/copied.bin';
    const sourceBytes = Buffer.from('binary\0declared asset payload');
    const wrongBytes = Buffer.from('binary\0incorrect asset payload');
    const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
    const leaf = 'crates/u1/src/impl_u1.rs';
    const ws = await harness.setupWorkspace({
      label: `binary-parity-${mode}`, units: SIMPLE_TWO_UNITS,
      sourceExtra: { assets: mode === 'unmapped' ? [] : [{ path: sourcePath, targetPath, role: 'deliverable' }] },
    });
    await writeFile(join(ws.sourceDir, sourcePath), sourceBytes);
    const seed = join(ws.root, 'seed');
    await mkdir(dirname(join(seed, targetPath)), { recursive: true });
    await writeFile(join(seed, targetPath), Buffer.from('binary\0broken initial asset'));
    const oracle = async (req: { command: string; cwd: string }) => {
      if (req.command === 'verify-oracle' && !(await readFile(join(req.cwd, leaf), 'utf8')).includes('FIXED')) {
        return { exitCode: 1, stdout: '', stderr: `[ORACLE FAIL] ${leaf}:1: exercised behavior`, durationMs: 1, timedOut: false };
      }
      return undefined;
    };
    const staged = await ws.makeRuntime({
      resolver: async (req) => {
        await writeTargetFile(req.cwd, leaf, 'pub fn run_u1() -> i32 { /* FIXED */ 2 }\n');
        await writeFile(join(req.cwd, targetPath), mode === 'restored' ? sourceBytes : wrongBytes);
        return makeResolverOk('Repair the exercised behavior and replace the asset');
      },
    }, oracle, {
      createGitRepo: (options) => {
        const git = harness.fakeWs.createGitRepo(options);
        const init = git.initRun.bind(git);
        git.initRun = async (ledger, input) => init(ledger, { ...input, initialTreeOid: await git.writeTreeFromDir(seed) });
        return git;
      },
    }).run({ until: 'oracle' });
    expect(staged.stage4?.operatorOraclePassed).toBe(true);

    let binaryReviews = 0;
    const verification = ws.makeRuntime({
      auditor: async (req) => {
        const assignments = extractSourceParityAssignments(req.prompt);
        if (!assignments.length) {
          const ids = extractStage5ObligationIds(req.prompt);
          return ids.length ? makeStage5ObligationVerdictResponse(ids, targetPath) : makePassingAudit(['Cargo.toml']);
        }
        for (const { path, patchPaths } of assignments) {
          if (path !== targetPath) continue;
          binaryReviews++;
          expect(req.prompt).toContain(`Host binary comparison (review tree ${staged.stage4!.oracleTree})`);
          expect(req.prompt).toContain(`"sourceSha256":"${sha256}"`);
          expect(req.prompt).not.toContain('asset payload');
          expect(patchPaths).toHaveLength(0);
          expect(await readFile(join(req.cwd, path))).toEqual(mode === 'restored' ? sourceBytes : wrongBytes);
        }
        return makeConfirmAudit(assignments.map(({ id, path, sourceRef }) => ({
          findingId: id, status: 'confirmed-fixed',
          evidence: path === targetPath ? 'Declared source and target bytes match.' : 'Changed behavior matches the mapped source.',
          parity: { checkedPaths: [path], sourceRefs: [sourceRef], ...(path === targetPath ? { binaryDigests: { [path]: sha256 } } : {}) },
        })), { files: assignments.map(({ path }) => path) });
      },
    }, oracle).resume({ until: 'verified' });
    if (mode === 'mismatched') {
      await expect(verification).rejects.toThrow('Missing or mismatched binary source-parity evidence');
    } else if (mode === 'unmapped') {
      await expect(verification).rejects.toThrow('binary diff has no unique declared deliverable mapping');
    } else {
      await expect(verification).resolves.toMatchObject({ stage5: { verifiedTree: staged.stage4!.oracleTree } });
    }
    if (mode === 'mismatched') expect(binaryReviews).toBeGreaterThan(0);
    else expect(binaryReviews).toBe(mode === 'restored' ? 1 : 0);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      const ob = ledger.listObligations().find(({ kind, subject }) => kind === 'stage4-source-parity' && subject === targetPath);
      if (mode !== 'restored') {
        expect(ledger.getSafePoint('verified')).toBeUndefined();
        expect(ob?.status).toBe('open');
      } else {
        expect(ob).toMatchObject({
          status: 'discharged', evidenceTreeOid: staged.stage4!.oracleTree,
          witness: { kind: 'auditor-verdict', sourceParity: {
            obligationId: ob?.id, reviewedTreeOid: staged.stage4!.oracleTree,
            binaryAssets: [{
              path: targetPath, sourcePath, sourceSha256: sha256,
              reviewed: { sha256, oid: expect.stringMatching(/^[0-9a-f]{40}$/), mode: '100644' },
              comparisons: [{
                before: { mode: '100644', oid: expect.stringMatching(/^[0-9a-f]{40}$/) },
                after: { mode: '100644' }, afterTreeOid: staged.stage4!.oracleTree,
              }],
            }],
          } },
        });
        if (ob?.witness?.kind !== 'auditor-verdict') throw new Error('Missing binary auditor witness');
        const [binary] = ob.witness.sourceParity!.binaryAssets!;
        expect(binary?.reviewed?.oid).toBe(binary?.comparisons[0]?.after?.oid);
        expect(binary?.reviewed?.oid).not.toBe(binary?.comparisons[0]?.before?.oid);
      }
    } finally {
      ledger.close();
    }
  });

  it('reviews complete over-budget Stage 4 patches for certified leaves and rechecks only affected verdicts', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage4-source-parity', units: SIMPLE_TWO_UNITS });
    const leaf = 'crates/u1/src/impl_u1.rs';
    const deleted = 'crates/u1/src/lib.rs';
    const otherUnit = 'crates/u2/src/impl_u2.rs';
    const root = 'Cargo.toml';
    const largeRewrite = [
      'pub fn run_u1() -> i32 { /* FIXED; BEGIN_GENERATED_REWRITE */ 2 }',
      ...Array.from({ length: 1_500 }, (_, i) => `// generated record ${i}: ${'fixture-data-'.repeat(7)}`),
      '// END_GENERATED_REWRITE',
      '',
    ].join('\n');
    const oracle = async (req: { command: string; cwd: string }) => {
      if (req.command === 'verify-oracle' && !(await readFile(join(req.cwd, leaf), 'utf8')).includes('FIXED')) {
        return { exitCode: 1, stdout: '', stderr: `[ORACLE FAIL] ${leaf}:1: changed behavior`, durationMs: 1, timedOut: false };
      }
      return undefined;
    };
    const staged = await ws.makeRuntime({
      resolver: async (req) => {
        await writeTargetFile(req.cwd, leaf, largeRewrite);
        await rm(join(req.cwd, deleted));
        await writeTargetFile(req.cwd, otherUnit, 'pub fn run_u2() -> i32 { /* FIXED */ 3 }\n');
        await writeTargetFile(req.cwd, root, `${await readFile(join(req.cwd, root), 'utf8')}\n# FIXED wiring\n`);
        return makeResolverOk('Repair the exercised behavior');
      },
    }, oracle).run({ until: 'oracle' });
    expect(staged.stage4?.operatorOraclePassed).toBe(true);

    const calls: Array<{ paths: string[]; prompt: string; artifactPaths: string[]; patches: string[] }> = [];
    let parityRepairs = 0;
    let leafBlocked = false;
    const readParity = () => {
      const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
      try {
        return {
          obligations: ledger.listObligations().filter((ob) => ob.kind === 'stage4-source-parity'),
          verified: ledger.getSafePoint('verified'),
          confirmation: ledger.listGateResults({ stage: 5, passed: true }).find((gate) => gate.gateName === 'verified-diff-confirmation'),
          leafCut: ledger.listSafePoints().find((point) => point.kind === 'cut'
            && ledger.getReceipt(point.commitOid)?.unitId === 'u1'),
        };
      } finally {
        ledger.close();
      }
    };
    const runtime = (mode: 'missing' | 'verified' | 'final') => ws.makeRuntime({
      auditor: async (req) => {
        const records = extractSourceParityAssignments(req.prompt);
        if (records.length === 0) return makePassingAudit([root]);
        const paths = records.map(({ path }) => path);
        const artifactPaths = [...req.prompt.matchAll(/Patch artifact: `([^`]+)`/g)].map((match) => match[1]!);
        expect(artifactPaths.length).toBeGreaterThanOrEqual(paths.length);
        expect(req.writableRoots).toEqual([]);
        for (const artifact of artifactPaths) expect(req.readableRoots).toContain(dirname(artifact));
        const patches = await Promise.all(artifactPaths.map((file) => readFile(file, 'utf8')));
        calls.push({ paths, prompt: req.prompt, artifactPaths, patches });
        const findings: GateFinding[] = [];
        const verdicts = records.map(({ id: findingId, path, sourceRef }) => {
          if (mode === 'verified' && path === leaf && !leafBlocked) {
            leafBlocked = true;
            findings.push({
              id: findingId, category: 'parity', severity: 'critical', filePath: leaf, repairPaths: [leaf],
              sourceRef, message: 'Stage 4 repair diverges on an unexercised input.',
            });
            return { findingId, status: 'incomplete' as const, evidence: 'The original behavior differs on another input.' };
          }
          return {
            findingId, status: 'confirmed-fixed' as const,
            evidence: 'The changed behavior matches the mapped implementation; the redundant shim has no independent behavior.',
            ...(mode === 'missing' && path === leaf ? {} : { parity: { checkedPaths: [path], sourceRefs: [sourceRef] } }),
          };
        });
        return makeConfirmAudit(verdicts, { files: paths, findings });
      },
      resolver: async (req) => {
        if (mode === 'final') {
          expect(req.prompt).toContain('final-doc-writer');
          await writeTargetFile(req.cwd, leaf, 'pub fn run_u1() -> i32 { /* FIXED LATER */ 2 }\n');
          return makeResolverOk('Fix documented behavior');
        }
        expect(req.prompt).toContain('diverges on an unexercised input');
        parityRepairs++;
        await writeTargetFile(req.cwd, leaf, 'pub fn run_u1() -> i32 { /* FIXED CONFIRMED */ 2 }\n');
        return makeResolverOk('Restore behavior outside the oracle cases');
      },
      'e2e-tester': async () => ({ json: { status: 'completed', summary: 'No additional tests', outputFiles: [] } }),
      'doc-writer': async (req) => {
        await writeTargetFile(req.cwd, 'README.md', 'run_u1 returns 2\n');
        return { json: { status: 'completed', summary: 'Document run_u1', outputFiles: ['README.md'] } };
      },
    }, async req => {
      if (mode === 'final' && req.command === 'mock-test' && req.cwd.includes('final-doc-writer')
        && !(await readFile(join(req.cwd, leaf), 'utf8')).includes('FIXED LATER')) {
        return { exitCode: 1, stdout: '', stderr: 'fix documented behavior', durationMs: 1, timedOut: false };
      }
      return oracle(req);
    });

    await expect(runtime('missing').resume({ until: 'verified' })).rejects.toThrow('Missing scoped source-parity evidence');
    const failed = readParity();
    expect(failed.verified).toBeUndefined();
    expect(failed.leafCut?.unitCerts.find((cert) => cert.unitId === 'u1')?.status).toBe('certified');
    expect(failed.obligations.map((ob) => ob.subject).sort()).toEqual([root, leaf, deleted, otherUnit].sort());
    expect(failed.obligations.every((ob) => ob.status === 'open')).toBe(true);
    expect(calls[0]?.prompt).toContain(`Owning publication: ${failed.leafCut?.name} (${failed.leafCut?.commitOid}`);
    const first = calls[0]!;
    expect(first.patches.some((patch) => patch.includes(`--- a/${deleted}\n+++ /dev/null`))).toBe(true);
    const largePatch = first.patches.find((patch) => patch.includes('BEGIN_GENERATED_REWRITE'))!;
    expect(Buffer.byteLength(largePatch)).toBeGreaterThan(DEFAULT_MAX_DYNAMIC_BYTES);
    expect(largePatch.endsWith('+// END_GENERATED_REWRITE\n')).toBe(true);
    expect(largePatch.split('\n').filter((line) => line.startsWith('+// generated record '))).toHaveLength(1_500);
    expect(first.prompt).not.toContain('BEGIN_GENERATED_REWRITE');
    expect(first.prompt).not.toContain('END_GENERATED_REWRITE');
    for (const file of first.artifactPaths) await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls[0]?.prompt).toContain('The recorded oracle passed on that tree');

    const accepted = await runtime('verified').resume({ until: 'verified' });
    expect(parityRepairs).toBe(1);
    expect(calls.filter(({ patches }) => patches.some((patch) => patch.includes('+pub fn run_u1() -> i32 { /* FIXED CONFIRMED */ 2 }')))
      .map(({ paths }) => paths)).toEqual([[leaf]]);
    const verified = readParity();
    expect(verified.obligations.map((ob) => ob.id).sort()).toEqual(failed.obligations.map((ob) => ob.id).sort());
    expect(verified.obligations.every((ob) => ob.status === 'discharged' && ob.witness?.kind === 'auditor-verdict')).toBe(true);
    expect(verified.confirmation?.evidence?.['sourceParityVerdicts']).toMatchObject({
      [verified.obligations.find((ob) => ob.subject === leaf)!.id]: { treeOid: accepted.stage5?.verifiedTree },
    });

    calls.length = 0;
    const final = await runtime('final').resume({ fromSafePoint: 'verified' });
    expect(calls.flatMap(({ paths }) => paths)).toEqual([leaf]);
    expect(calls[0]?.patches.some((patch) => patch.includes('+pub fn run_u1() -> i32 { /* FIXED LATER */ 2 }'))).toBe(true);
    expect(final.stage5?.finalTree).not.toBe(accepted.stage5?.verifiedTree);
    for (const ob of readParity().obligations) {
      expect(ob.evidenceTreeOid).toBe(final.stage5?.finalTree);
      expect(ob.witness).toMatchObject({
        kind: 'auditor-verdict',
        sourceParity: { reviewedTreeOid: ob.subject === leaf ? final.stage5?.finalTree : staged.stage4?.oracleTree },
      });
    }
  });

  it('cannot certify a failed confirmation, even with a fixed verdict on a contested ID', async () => {
    const ws = await harness.setupWorkspace({ label: 'failed-confirmation' });
    const finding: GateFinding = {
      id: 'missing-export:core', severity: 'critical', category: 'missing-export',
      filePath: 'crates/core/src/lib.rs', message: 'Missing export',
    };
    const run = ws.makeRuntime({
      auditor: async (req) => {
        if (isStage5ConfirmationRequest(req)) {
          const report = makeConfirmAudit([
            { findingId: finding.id, status: 'confirmed-fixed', evidence: 'Unable to inspect code' },
          ], { files: [], symbols: [] });
          return { json: { ...report.json, status: 'failed', summary: 'Audit interrupted' } };
        }
        return isStage5AuditRequest(req) && req.unitId === 'core' ? makeFailingAudit([finding]) : makePassingAudit();
      },
      resolver: async () => makeResolverOk('Cannot verify', { unresolvedFindingIds: [finding.id] }),
    }).run({ until: 'verified' });
    await expect(run).rejects.toThrow('Audit interrupted');
  });

  it('does not clear an unavailable Pass 2 shard when another shard burns down', async () => {
    const ws = await harness.setupWorkspace({ label: 'failed-second-pass' });
    let failures = 0;
    const run = ws.makeRuntime({
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        if (isStage5ConfirmationRequest(req)) return makeStage5AuditResponse(req, []);
        const second = req.prompt.includes('discovery pass 2');
        if (second && req.unitId === 'core') {
          failures++;
          return { json: { ...makePassingAudit().json, status: 'failed', summary: 'Unavailable' } };
        }
        const id = second ? 'app' : 'core';
        return req.unitId === id ? makeFailingAudit([{
          id: `parity:${id}`, severity: 'critical', category: 'parity',
          filePath: `crates/${id}/src/impl_${id}.rs`, message: 'Incorrect result',
        }]) : makePassingAudit();
      },
      resolver: async (req) => {
        const id = req.prompt.includes('`parity:app`') ? 'app' : 'core';
        await writeTargetFile(req.cwd, `crates/${id}/src/impl_${id}.rs`, `pub fn run_${id}() -> i32 { 2 }\n`);
        return makeResolverOk('Repaired result');
      },
    }).run({ until: 'verified' });
    await expect(run).rejects.toThrow('one or more cross-unit audit shards did not complete cleanly');
    expect(failures).toBe(2);
  });

  it('cold-verifies a repair without resolver artifacts and resumes a failed post-repair audit on its own tree', async () => {
    const ws = await harness.setupWorkspace({ label: 'resume-cold-rejection' });
    const file = 'crates/core/src/impl_core.rs';
    await ws.makeRuntime().run({ until: 'oracle' });
    let followupRepairs = 0;
    const runtime = () => ws.makeRuntime({
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        const text = await readFile(join(req.cwd, file), 'utf8');
        return makeStage5AuditResponse(req, req.unitId === 'core' && text.includes('COLD_REGRESSION') ? [{
          id: 'parity:after-cold', filePath: file, category: 'parity', severity: 'critical', message: 'Regression in cold repair',
        }] : []);
      },
      resolver: async (req) => {
        if (req.prompt.includes('### Cold Verification Repair')) {
          await writeTargetFile(req.cwd, file, 'pub fn run_core() -> i32 { /* COLD_REGRESSION */ 0 }\n');
          await writeTargetFile(req.cwd, 'target/resolver-only', 'dirty cache');
        } else {
          expect(req.prompt).toContain('parity:after-cold');
          followupRepairs++;
          await writeTargetFile(req.cwd, file, 'pub fn run_core() -> i32 { 2 }\n');
        }
        return makeResolverOk('Updated core');
      },
    }, async (req) => {
      if (req.command !== 'mock-build') return undefined;
      const text = await readFile(join(req.cwd, file), 'utf8');
      if (text.includes('COLD_REGRESSION')) {
        await expect(readFile(join(req.cwd, 'target/resolver-only'))).rejects.toMatchObject({ code: 'ENOENT' });
      }
      if (text.includes('{ 1 }')) {
        return { exitCode: 1, stdout: '', stderr: 'cold failure', durationMs: 1, timedOut: false };
      }
      return undefined;
    });
    await expect(runtime().resume({ fromSafePoint: 'oracle', until: 'verified' })).rejects.toThrow('cross-unit audit failed');
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const rejectedTree = ledger.listGateResults({ generation: 1 }).find((g) => !g.passed && g.gateName === 'verified-cross-unit-audit')?.treeOid;
    expect(rejectedTree).toBeDefined();
    expect(ledger.getSafePoint('verified')).toBeUndefined();
    ledger.close();
    const resumed = await runtime().resume({ until: 'verified' });
    expect(followupRepairs).toBe(1);
    expect(resumed.stage5?.verifiedTree).not.toBe(rejectedTree);
    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
  });

  it('supports --until oracle, resume into Stage 5, --from-safe-point oracle (G+1 cold re-cert + plain resume), --from-safe-point verified, and no-oracle projects', async () => {
    const ws = await harness.setupWorkspace({ label: 'six-stage-split', withOracle: true });
    let stage5AuditCalls = 0;
    const overrides = {
      auditor: async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
        if (isStage5AuditRequest(req)) stage5AuditCalls += 1;
        return makePassingAudit();
      },
    };

    // 1. Run --until oracle -> stops after Stage 4 without invoking Stage 5 auditor
    const run1 = await ws.makeRuntime(overrides).run({ until: 'oracle' });
    expect(run1.stage4?.operatorOraclePassed).toBe(true);
    expect(run1.stage5).toBeUndefined();
    expect(stage5AuditCalls).toBe(0);

    // 2. Resume into Stage 5 (--until verified) -> hydrates durably from SQLite/Git and reuses Stage 4 cold cert
    let coldVerifyAtResume = 0;
    const run2 = await ws
      .makeRuntime(overrides, async (req) => {
        if (req.command === 'verify-oracle') coldVerifyAtResume += 1;
        return undefined;
      })
      .resume({ until: 'verified' });
    expect(run2.stage5?.stoppedAtVerified).toBe(true);
    expect(run2.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage5AuditCalls).toBeGreaterThanOrEqual(1);
    expect(coldVerifyAtResume).toBe(0);

    // 3. --from-safe-point oracle bumps generation to G+1 and runs fresh cold cert
    let coldVerifyAtRewind = 0;
    const rewound = await ws
      .makeRuntime(overrides, async (req) => {
        if (req.command === 'verify-oracle') coldVerifyAtRewind += 1;
        return undefined;
      })
      .resume({ fromSafePoint: 'oracle', until: 'verified' });
    expect(rewound.stage5?.stoppedAtVerified).toBe(true);
    expect(coldVerifyAtRewind).toBe(1);

    // 4. --from-safe-point verified skips re-auditing verified scope and skips re-verify for zero-edit finalization roles
    const auditsBeforeVerifiedResume = stage5AuditCalls;
    let verifyCallsFromVerified = 0;
    const fromVerified = await ws
      .makeRuntime(
        {
          ...overrides,
          'e2e-tester': async () => ({
            json: { status: 'completed', summary: 'No new e2e files needed', outputFiles: [], },
          }),
          'doc-writer': async () => ({
            json: { status: 'completed', summary: 'Docs already up to date', outputFiles: [], },
          }),
        },
        async (req) => {
          if (req.command === 'verify-oracle') verifyCallsFromVerified += 1;
          return undefined;
        },
      )
      .resume({ fromSafePoint: 'verified' });
    expect(fromVerified.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(stage5AuditCalls).toBe(auditsBeforeVerifiedResume);
    expect(verifyCallsFromVerified).toBe(0);

    // 5. No-oracle project certifies built-and-audited cleanly
    const noOracle = await harness.setupWorkspace({ label: 'no-oracle-project', withOracle: false });
    const noOracleRes = await noOracle.makeRuntime().run();
    expect(noOracleRes.stage4?.operatorOraclePassed).toBe(false);
    expect(noOracleRes.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it('isolates a deterministic Stage 5 regression and resumes only the pending package', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-isolated-build-failure', concurrency: 1, maxConvergenceRounds: 4 });
    const app = 'crates/app/src/impl_app.rs';
    const core = 'crates/core/src/impl_core.rs';
    const findings = [app, core].map((path, i): GateFinding => ({
      id: `parity:${i === 0 ? 'app' : 'core'}`,
      severity: 'critical', category: 'parity', message: 'Incorrect result', filePath: path, repairPaths: [path],
    }));
    const ac = new AbortController();
    const resolved: string[] = [];
    const runtime = () => ws.makeRuntime({
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        const remaining = [];
        for (const finding of findings) {
          const text = await readFile(join(req.cwd, finding.filePath!), 'utf8');
          expect(text).not.toContain('BROKEN_CORE');
          if (!text.includes('FIXED') && (isStage5ConfirmationRequest(req) || `parity:${req.unitId}` === finding.id)) {
            remaining.push(finding);
          }
        }
        return makeStage5AuditResponse(req, remaining);
      },
      resolver: async (req) => {
        const fixingApp = req.prompt.includes('`parity:app`');
        expect(req.prompt.includes('`parity:core`')).toBe(!fixingApp);
        const retryCore = !fixingApp && resolved.includes('core');
        expect(req.prompt.includes('independent core build regression')).toBe(retryCore);
        resolved.push(fixingApp ? 'app' : 'core');
        await writeTargetFile(req.cwd, fixingApp ? app : core, fixingApp || retryCore ? '// FIXED\n' : '// BROKEN_CORE\n');
        return makeResolverOk('Updated implementation');
      },
    }, async (req) => {
      if (req.command === 'mock-build' && (await readFile(join(req.cwd, core), 'utf8').catch(() => '')).includes('BROKEN_CORE')) {
        return { exitCode: 1, stdout: '', stderr: 'independent core build regression', durationMs: 1, timedOut: false };
      }
      if (req.command === 'verify-oracle' && !ac.signal.aborted
        && (await readFile(join(req.cwd, app), 'utf8').catch(() => '')).includes('FIXED')
        && !(await readFile(join(req.cwd, core), 'utf8')).includes('BROKEN_CORE')) ac.abort();
      return undefined;
    });

    await expect(runtime().run({ until: 'verified', signal: ac.signal })).rejects.toThrow();
    const interrupted = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      const snap = interrupted.getFlowSnapshot(stage5ScopeFlowId('verified'))?.snapshot as { metadata?: Record<string, unknown> };
      const saved = Stage5FlowStateSchema.parse(snap.metadata?.[STAGE5_STATE_METADATA_KEY]);
      const { batch, decisions } = interrupted.getRemediationBatch(0, saved.activeBatch!.batchId)!;
      expect(interrupted.getHead()).toBe(batch.preBatchCommit);
      expect(batch.packages.map((pkg) => pkg.status)).toEqual(['pending', 'failed']);
      expect(batch.combinedVerificationFailure).toBeUndefined();
      const failure = batch.packages[1]!.verificationFailure!;
      expect(decisions).toMatchObject([{ outcome: 'gate-failed', findings: [{ id: 'parity:core' }] }]);
      const buildFailures = interrupted.listGateResults({ generation: 0 }).filter((gate) => gate.gateName === 'verified-build' && !gate.passed);
      const isolated = buildFailures.find((gate) => gate.id === failure.gateReceiptIds[0]);
      expect(isolated).toMatchObject({ scopeId: `remediation:${batch.batchId}:package:wp-2`, treeOid: failure.treeOid });
      const combined = buildFailures.find((gate) => gate.scopeId === 'verified')!;
      const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: 'isolation-evidence' });
      expect((await repo.diffTrees(batch.preBatchTree, failure.treeOid)).map(({ path }) => path)).toEqual([core]);
      expect((await repo.diffTrees(batch.preBatchTree, combined.treeOid)).map(({ path }) => path).sort()).toEqual([app, core]);
    } finally {
      interrupted.close();
    }

    const result = await runtime().resume({ until: 'verified' });
    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resolved).toEqual(['app', 'core', 'app', 'core']);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      const repairs = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair').map(({ receipt }) => receipt);
      expect(repairs.map((receipt) => receipt.authoredDelta.modified)).toEqual([[app], [core]]);
      for (const receipt of repairs) {
        expect(receipt.gateEvidence).toContainEqual(expect.objectContaining({
          treeOid: receipt.resultTreeOid, passed: true, evidence: expect.objectContaining({ gateKind: 'oracle' }),
        }));
      }
    } finally {
      ledger.close();
    }
  });

  it('cold-verifies complementary fixes to two disjoint failures on a red baseline', async () => {
    const ws = await harness.setupWorkspace({ label: 'stage5-cold-disjoint-fixes' });
    const paths = ['app', 'core'].map((id) => `crates/${id}/src/impl_${id}.rs`);
    const buildFailures: string[][] = [];
    const resolved: string[] = [];
    await ws.makeRuntime().run({ until: 'oracle' });
    const result = await ws.makeRuntime({
      resolver: async (req) => {
        expect(req.prompt).toContain('Cold Verification Repair');
        const assigned = paths.filter((path) => req.prompt.includes(`\`${path}\``));
        expect(assigned).toHaveLength(1);
        resolved.push(assigned[0]!);
        await writeTargetFile(req.cwd, assigned[0]!, '// COLD_FIXED\n');
        return makeResolverOk('Fixed cold build');
      },
    }, async (req) => {
      if (req.command !== 'mock-build' || req.env?.['CARGO_TARGET_DIR']) return undefined;
      const findings: GateFinding[] = [];
      for (const path of paths) {
        if (!(await readFile(join(req.cwd, path), 'utf8')).includes('COLD_FIXED')) {
          findings.push({ id: `cold:${path}`, severity: 'critical', category: 'build', message: 'Cold build defect', repairPaths: [path] });
        }
      }
      buildFailures.push(findings.flatMap((f) => f.repairPaths ?? []));
      if (findings.length) return {
        exitCode: 1, stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}`, stderr: '', durationMs: 1, timedOut: false,
      };
      return undefined;
    }).resume({ fromSafePoint: 'oracle', until: 'verified' });
    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect([...resolved].sort()).toEqual(paths);
    expect(buildFailures).toEqual([paths, []]);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      const repairs = ledger.getCommittedReceipts().filter(({ receipt }) => receipt.kind === 'repair').map(({ receipt }) => receipt);
      expect(repairs).toHaveLength(1);
      expect(repairs[0]?.remediation?.packages).toMatchObject([
        { workPackageId: 'wp-1', modifiedFiles: [paths[0]] }, { workPackageId: 'wp-2', modifiedFiles: [paths[1]] },
      ]);
    } finally {
      ledger.close();
    }
  });

  it('repartitions an opaque combined Stage 5 oracle regression without assigning it to a package', async () => {
    const ws = await harness.setupWorkspace({ label: 'verify-before-promote', concurrency: 1, maxConvergenceRounds: 4 });
    const seenOraclePayloads: string[] = [];
    let architectCalls = 0;
    let auditRound = 0;
    let wpCoreAttempts = 0;
    let wpAppAttempts = 0;
    let sawBatchRejectionHistory = false;

    const result = await ws
      .makeRuntime(
        {
          architect: async () => {
            architectCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: '2-unit plan',
                outputFiles: [],
                units: [...PUBLIC_BOUNDARY_TWO_UNITS],
                patterns: '# Patterns',
                boundaryContracts: [],
                risks: [],
              },
            };
          },
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const coreContent = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const appContent = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            // Integration MUST NEVER contain the broken oracle-regressing marker!
            expect(coreContent).not.toContain('ORACLE_BROKEN');
            expect(appContent).not.toContain('ORACLE_BROKEN');
            if (isStage5ConfirmationRequest(req)) {
              const remaining: GateFinding[] = [];
              if (!coreContent.includes('CORE_FIXED_CLEAN')) {
                remaining.push({
                  id: 'parity:core:1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'Core parity defect',
                });
              }
              if (!appContent.includes('APP_FIXED_CLEAN')) {
                remaining.push({
                  id: 'parity:app:1',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/app/src/impl_app.rs',
                  repairPaths: ['crates/app/src/impl_app.rs'],
                  message: 'App parity defect',
                });
              }
              auditRound += 1;
              return makeStage5AuditResponse(req, remaining);
            }
            const findings: GateFinding[] = [];
            if (req.unitId === 'core' && !coreContent.includes('CORE_FIXED_CLEAN')) {
              findings.push({
                id: 'parity:core:1',
                severity: 'critical',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                repairPaths: ['crates/core/src/impl_core.rs'],
                message: 'Core parity defect',
              });
            }
            if (req.unitId === 'app' && !appContent.includes('APP_FIXED_CLEAN')) {
              findings.push({
                id: 'parity:app:1',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/app/src/impl_app.rs',
                repairPaths: ['crates/app/src/impl_app.rs'],
                message: 'App parity defect',
              });
            }
            if (findings.length > 0) {
              auditRound += 1;
              return makeFailingAudit(findings);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            const core = req.prompt.includes('`parity:core:1`');
            const app = req.prompt.includes('`parity:app:1`');
            if (core && app) {
              sawBatchRejectionHistory = req.prompt.includes('`batch-rejected`');
              expect(req.prompt).not.toContain('`gate-failed`');
              expect(req.prompt).toContain('oracle regression detected in lease');
              expect(req.prompt).toContain('Write scope: workspace-wide');
              const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
              try {
                const snap = ledger.getFlowSnapshot(stage5ScopeFlowId('verified'))?.snapshot as { metadata?: Record<string, unknown> };
                const state = Stage5FlowStateSchema.parse(snap.metadata?.[STAGE5_STATE_METADATA_KEY]);
                const failure = ledger.getRemediationBatch(0, state.combinedFailureBatchId!)!.batch.combinedVerificationFailure!;
                expect(failure.packageIds).toEqual(['wp-1', 'wp-2']);
                expect(ledger.listGateResults({ treeOid: failure.treeOid }).find((gate) => gate.id === failure.gateReceiptIds[0]))
                  .toMatchObject({ evidence: { gateKind: 'oracle' }, passed: false, scopeId: 'verified' });
                const rejected = ledger.priorRemediationDecisions(0, 5, 'verified', state.lastBatchId!);
                expect(rejected.flatMap(d => d.findings.map(f => f.retryVerification))).toEqual([undefined, undefined]);
              } finally {
                ledger.close();
              }
              await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', 'pub fn run_core() -> i32 { /* CORE_FIXED_CLEAN */ 1 }\n');
              await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', 'pub fn run_app() -> i32 { /* APP_FIXED_CLEAN */ 1 }\n');
              return makeResolverOk('Repaired both oracle regressions together');
            }
            if (core) {
              wpCoreAttempts += 1;
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                `pub fn run_core() -> i32 { /* ORACLE_BROKEN attempt ${wpCoreAttempts} */ 0 }\n`,
              );
              return makeResolverOk('Attempted core edit', { modifiedFiles: ['crates/core/src/impl_core.rs'] });
            }
            if (app) {
              wpAppAttempts += 1;
              await writeTargetFile(
                req.cwd,
                'crates/app/src/impl_app.rs',
                'pub fn run_app() -> i32 { /* ORACLE_BROKEN */ 0 }\n',
              );
              return makeResolverOk('First app attempt');
            }
            throw new Error('No assigned finding');
          },
        },
        async (req) => {
          if (req.command === 'verify-oracle') {
            const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
            const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8').catch(() => '');
            if (core.includes('ORACLE_BROKEN') && app.includes('ORACLE_BROKEN')) {
              seenOraclePayloads.push('broken');
              return {
                exitCode: 1,
                stdout: '',
                stderr: 'oracle regression detected in lease\n',
                durationMs: 2,
                timedOut: false,
              };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(architectCalls).toBe(1);
    expect(auditRound).toBeGreaterThanOrEqual(2);
    expect(wpCoreAttempts).toBe(1);
    expect(wpAppAttempts).toBe(1);
    expect(seenOraclePayloads).toEqual(['broken']);
    expect(sawBatchRejectionHistory).toBe(true);

    // Verify no promoted commit on integration ever contained ORACLE_BROKEN!
    const headLedger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const finalTip = headLedger.getHead();
    headLedger.close();
    expect(finalTip).toBe(result.stage5?.finalCommit);
  });

  it('forwards lightweight resolver bailout rationale into forced diff-anchored confirmation on unchanged tree, and stalls cleanly after 3 consecutive zero-burn-down rounds', async () => {
    // Part A: Resolver bails out with zero edits + rationale -> forced diff-anchored confirmation closes invalid finding
    const wsOk = await harness.setupWorkspace({ label: 'resolver-bailout-close', maxConvergenceRounds: 4 });
    let sawResolverFeedbackInConfirm = false;

    const okRes = await wsOk
      .makeRuntime({
        auditor: async (req) => {
          if (!isStage5AuditRequest(req)) return makePassingAudit();
          if (isStage5ConfirmationRequest(req)) {
            sawResolverFeedbackInConfirm = true;
            expect(req.prompt).toContain('Resolver Feedback on Contested / Unresolved Findings');
            expect(req.prompt).toContain('parity:core:false-alarm');
            expect(req.prompt).toContain('Already matches C ABI in impl_core.rs');
            return makeConfirmAudit(
              [
                {
                  findingId: 'parity:core:false-alarm',
                  status: 'invalid',
                  evidence: 'Verified crates/core/src/impl_core.rs::run_core matches upstream C ABI',
                },
              ],
              { files: ['crates/core/src/impl_core.rs'], symbols: ['run_core'] },
            );
          }
          if (req.unitId === 'core') {
            return makeFailingAudit([
              {
                id: 'parity:core:false-alarm',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/core/src/impl_core.rs',
                message: 'Claimed missing run_core behavior',
              },
            ]);
          }
          return makePassingAudit();
        },
        resolver: async () =>
          // Zero edits; list contested ID in unresolvedFindingIds with concrete rationale
          makeResolverOk('Already matches C ABI in impl_core.rs', {
            unresolvedFindingIds: ['parity:core:false-alarm'],
            notes: 'Verified line-by-line against src/core.c',
          }),
      })
      .run();

    expect(okRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(sawResolverFeedbackInConfirm).toBe(true);

    // Part B: Auditor upholds contested finding across 3 consecutive zero-burn-down confirmation rounds -> clean stall error
    const wsStall = await harness.setupWorkspace({ label: 'resolver-bailout-stall', maxConvergenceRounds: 6 });
    let stallConfirmCalls = 0;
    await expect(
      wsStall
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              stallConfirmCalls += 1;
              return makeConfirmAudit([
                {
                  findingId: 'parity:core:persistent',
                  status: 'incomplete',
                  evidence: 'Defect genuinely persists in crates/core/src/impl_core.rs',
                },
              ]);
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:persistent',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  message: 'Defect genuinely persists',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async () =>
            makeResolverOk('Cannot fix without policy change', {
              unresolvedFindingIds: ['parity:core:persistent'],
            }),
        })
        .run(),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(stallConfirmCalls).toBe(3);

    // Part C: 0 edits WITHOUT resolverFeedback increments stall counter immediately (no wasted confirmation calls)
    const wsDead = await harness.setupWorkspace({ label: 'zero-edit-no-feedback-stall', maxConvergenceRounds: 6 });
    let deadConfirmCalls = 0;
    await expect(
      wsDead
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              deadConfirmCalls += 1;
              return makeConfirmAudit([]);
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:dead',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  message: 'Unresolved defect',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async () => makeResolverOk('Did nothing'),
        })
        .run(),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(deadConfirmCalls).toBe(0);
  });

  it('runs Outer Pass 1 -> Inner Burn-Down + Diff Confirmation (with sourceRef snippets) -> Pass 2 ONLY on Pass-1-invalidated shards (carrying invalid evidence) -> single cold certify + synthesized GateResult', async () => {
    const ws = await harness.setupWorkspace({ label: 'outer-inner-pass2-flow', maxConvergenceRounds: 6 });
    const pass2CorePrompts: string[] = [];
    const pass2AppPrompts: string[] = [];
    let confirmCalls = 0;
    let sawSourceRefInResolver = '';
    let sawSourceRefInConfirm = '';
    let coldVerifyOracleCalls = 0;

    const result = await ws
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              confirmCalls += 1;
              sawSourceRefInConfirm = req.prompt.slice(
                Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')),
                Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')) + 300,
              );
              const openIds = extractConfirmOpenFindingIds(req.prompt);
              return makeConfirmAudit(
                openIds.map((id) =>
                  id === 'parity:core:contested-invalid'
                    ? {
                        findingId: id,
                        status: 'invalid' as const,
                        evidence: 'Confirmed crates/core/src/impl_core.rs::run_core already matches spec',
                      }
                    : {
                        findingId: id,
                        status: 'confirmed-fixed' as const,
                        evidence: 'Verified fix in crates/core/src/impl_core.rs',
                      },
                ),
                { files: ['crates/core/src/impl_core.rs'], symbols: ['run_core'] },
              );
            }

            if (req.prompt.includes('discovery pass 2')) {
              if (req.unitId === 'core') pass2CorePrompts.push(req.prompt);
              if (req.unitId === 'app') pass2AppPrompts.push(req.prompt);
              return makePassingAudit();
            }

            // Pass 1 discovery: emit 1 real defect (with sourceRef) + 1 contested invalid finding ONLY in core
            if (req.unitId === 'core') {
              return makeFailingAudit(
                [
                  {
                    id: 'parity:core:real',
                    severity: 'critical',
                    category: 'parity',
                    filePath: 'crates/core/src/impl_core.rs',
                    repairPaths: ['crates/core/src/impl_core.rs'],
                    sourceRef: 'src/core.c::core_fn',
                    message: 'Real core parity defect',
                  },
                  {
                    id: 'parity:core:contested-invalid',
                    severity: 'major',
                    category: 'parity',
                    filePath: 'crates/core/src/impl_core.rs',
                    repairPaths: ['crates/core/src/impl_core.rs'],
                    message: 'False positive contested by resolver',
                  },
                ],
                ['crates/core/src/impl_core.rs', 'crates/core/src/lib.rs'],
                ['run_core'],
              );
            }
            return makePassingAudit(['crates/app/src/impl_app.rs', 'crates/app/src/lib.rs'], ['run_app']);
          },
          resolver: async (req) => {
            sawSourceRefInResolver = req.prompt.slice(
              Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')),
              Math.max(0, req.prompt.indexOf('Upstream Source Reference Snippets')) + 300,
            );
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              'pub fn run_core() -> i32 { /* CORE_PASS1_FIXED */ 1 }\n',
            );
            return makeResolverOk('Fixed parity:core:real; contested parity:core:contested-invalid as already compliant', {
              resolvedFindingIds: ['parity:core:real'],
              unresolvedFindingIds: ['parity:core:contested-invalid'],
            });
          },
        },
        async (req) => {
          if (req.command === 'verify-oracle' && !req.env?.['CARGO_TARGET_DIR']) {
            coldVerifyOracleCalls += 1;
          }
          return undefined;
        },
      )
      .run({ until: 'verified' });

    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(confirmCalls).toBe(1);
    expect(sawSourceRefInResolver).toContain('Upstream Source Reference Snippets');
    expect(sawSourceRefInResolver).toContain('int core_fn');
    expect(sawSourceRefInConfirm).toContain('Upstream Source Reference Snippets');
    expect(sawSourceRefInConfirm).toContain('int core_fn');
    // Pass 2 ran on core (modified) AND app (depends on core), and BOTH received "Previously Closed as Invalid"!
    expect(pass2CorePrompts).toHaveLength(1);
    expect(pass2CorePrompts[0]).toContain('Previously Closed as Invalid');
    expect(pass2CorePrompts[0]).toContain('parity:core:contested-invalid');
    expect(pass2AppPrompts).toHaveLength(1);
    // Cold verify ran once in Stage 4 + once in Stage 5 stage5-cold-certify (not per round!)
    expect(coldVerifyOracleCalls).toBe(2);

    // Verify ONE passing synthesized `verified-cross-unit-audit` GateResult bound to verifiedTree with merged coverage
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    const passingAuditRows = ledger
      .listGateResults({ generation: 0, treeOid: result.stage5!.verifiedTree })
      .filter((r) => r.gateName === 'verified-cross-unit-audit' && r.passed && r.decisionKind === 'assurance');
    expect(passingAuditRows).toHaveLength(1);
    const checkedFiles = passingAuditRows[0]!.evidence?.['checkedFiles'] as string[];
    expect(checkedFiles).toContain('crates/core/src/impl_core.rs');
    expect(checkedFiles).toContain('crates/app/src/impl_app.rs');
    ledger.close();
  });

  it('aborts on 5->5->5 churn when resolver edits fix findings while introducing equal diff-scoped regressions for 3 consecutive rounds', async () => {
    const ws = await harness.setupWorkspace({ label: 'churn-stall-5-5-5', maxConvergenceRounds: 6 });
    let churnRound = 0;

    await expect(
      ws
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            if (isStage5ConfirmationRequest(req)) {
              churnRound += 1;
              const openIds = extractConfirmOpenFindingIds(req.prompt);
              // Confirm old finding fixed, but report a brand-new diff-scoped regression on the edited file (1->1->1 churn)
              return makeConfirmAudit(
                openIds.map((id) => ({
                  findingId: id,
                  status: 'confirmed-fixed' as const,
                  evidence: 'Fixed old issue',
                })),
                {
                  findings: [
                    {
                      id: `parity:core:churn-${churnRound}`,
                      severity: 'critical',
                      category: 'parity',
                      filePath: 'crates/core/src/impl_core.rs',
                      repairPaths: ['crates/core/src/impl_core.rs'],
                      message: `Churn regression ${churnRound}`,
                    },
                  ],
                },
              );
            }
            if (req.unitId === 'core') {
              return makeFailingAudit([
                {
                  id: 'parity:core:churn-0',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'Initial churn defect',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              `pub fn run_core() -> i32 { /* CHURN_${churnRound + 1} */ 1 }\n`,
            );
            return makeResolverOk(`Applied churn edit ${churnRound + 1}`, {
              modifiedFiles: ['crates/core/src/impl_core.rs'],
            });
          },
        })
        .run({ until: 'verified' }),
    ).rejects.toThrow(/Stage 5 convergence stalled after 3 consecutive zero-burn-down round/);
    expect(churnRound).toBe(3);
  });

  it('recertifies bounded cold repair batches before promotion and discards unverified edits', async () => {
    const wsRepair = await harness.setupWorkspace({ label: 'cold-cert-repair', maxConvergenceRounds: 4 });
    let coldRepairCalls = 0;

    const repairedRes = await wsRepair
      .makeRuntime(
        {
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const remaining: GateFinding[] =
              !content.includes('AUDIT_FIXED') && (isStage5ConfirmationRequest(req) || req.unitId === 'core')
                ? [
                    {
                      id: 'parity:core:cold-trigger',
                      severity: 'major',
                      category: 'parity',
                      filePath: 'crates/core/src/impl_core.rs',
                      message: 'Needs audit fix',
                    },
                  ]
                : [];
            return makeStage5AuditResponse(req, remaining);
          },
          resolver: async (req) => {
            if (req.prompt.includes('### Cold Verification Repair')) {
              coldRepairCalls += 1;
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                'pub fn run_core() -> i32 { /* AUDIT_FIXED COLD_CLEAN */ 1 }\n',
              );
              return makeResolverOk('Fixed cold-build failure in-lease');
            }
            await writeTargetFile(
              req.cwd,
              'crates/core/src/impl_core.rs',
              'pub fn run_core() -> i32 { /* AUDIT_FIXED */ 1 }\n',
            );
            return makeResolverOk('Applied audit fix', { resolvedFindingIds: ['parity:core:cold-trigger'] });
          },
        },
        async (req) => {
          // Warm verify (with CARGO_TARGET_DIR set in env) passes on AUDIT_FIXED,
          // while cold verify (no CARGO_TARGET_DIR) fails until COLD_CLEAN is added.
          if (req.command === 'mock-build' && !req.env?.['CARGO_TARGET_DIR']) {
            const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
            if (content.includes('AUDIT_FIXED') && !content.includes('COLD_CLEAN')) {
              return { exitCode: 1, stdout: '', stderr: 'cold build missing cfg feature\n', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      )
      .run();

    expect(repairedRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(coldRepairCalls).toBe(1);

    // Part B: Unrepairable cold failure discards lease without mutating integration
    const wsFail = await harness.setupWorkspace({ label: 'cold-cert-unrepairable', maxConvergenceRounds: 4 });
    let failedColdRepairCalls = 0;
    await expect(
      wsFail
        .makeRuntime(
          {
            auditor: async (req) => {
              if (!isStage5AuditRequest(req)) return makePassingAudit();
              const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
              const remaining: GateFinding[] =
                !content.includes('AUDIT_FIXED') && (isStage5ConfirmationRequest(req) || req.unitId === 'core')
                  ? [
                      {
                        id: 'parity:core:cold-unfixable',
                        severity: 'major',
                        category: 'parity',
                        filePath: 'crates/core/src/impl_core.rs',
                        message: 'Needs audit fix',
                      },
                    ]
                  : [];
              return makeStage5AuditResponse(req, remaining);
            },
            resolver: async (req) => {
              if (req.prompt.includes('### Cold Verification Repair')) {
                failedColdRepairCalls += 1;
                await writeTargetFile(
                  req.cwd,
                  'crates/core/src/impl_core.rs',
                  `pub fn run_core() -> i32 { /* AUDIT_FIXED UNVERIFIED_COLD_${failedColdRepairCalls} */ 1 }\n`,
                );
                return makeResolverOk('Attempted cold fix');
              }
              await writeTargetFile(
                req.cwd,
                'crates/core/src/impl_core.rs',
                'pub fn run_core() -> i32 { /* AUDIT_FIXED */ 1 }\n',
              );
              return makeResolverOk('Applied audit fix');
            },
          },
          async (req) => {
            if (req.command === 'mock-build' && !req.env?.['CARGO_TARGET_DIR']) {
              const content = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8').catch(() => '');
              if (content.includes('AUDIT_FIXED')) {
                return { exitCode: 1, stdout: '', stderr: 'unfixable cold build error\n', durationMs: 2, timedOut: false };
              }
            }
            return undefined;
          },
        )
        .run(),
    ).rejects.toThrow(/cold-cache verification failed and could not be repaired in-lease/);

    expect(failedColdRepairCalls).toBe(2);
    // Integration tip must NOT contain UNVERIFIED_COLD_1 or UNVERIFIED_COLD_2!
    const gitRepo = harness.fakeWs.createGitRepo({
      targetRoot: wsFail.targetDir,
      stateDir: wsFail.stateDir,
      runId: 'run-cold-cert-unrepairable',
    });
    const headLedger = new RunLedger(join(wsFail.stateDir, 'run.db'), { readOnly: true });
    const tipCommit = headLedger.getHead();
    headLedger.close();
    const tipTree = await gitRepo.getCommitTree(tipCommit);
    const entries = await gitRepo.readTreeEntries(tipTree);
    const coreEntry = entries.get('crates/core/src/impl_core.rs');
    expect(coreEntry).toBeDefined();
    const tipContent = await gitRepo.readBlob(coreEntry!.oid);
    expect(tipContent).not.toContain('UNVERIFIED_COLD');
  });

  it('supports Stage 5 mid-batch resume and fails closed on corrupt snapshots', async () => {
    const ws = await harness.setupWorkspace({
      label: 'stage5-mid-batch-resume',
      concurrency: 1,
      maxConvergenceRounds: 4,
    });
    const ac = new AbortController();
    let wpCalls = 0;

    // Completing a worker does not publish an incomplete Stage 5 batch.
    await expect(
      ws
        .makeRuntime({
          auditor: async (req) => {
            if (!isStage5AuditRequest(req)) return makePassingAudit();
            const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
            const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            if (req.unitId === 'core' && !core.includes('M1_DONE')) {
              return makeFailingAudit([
                {
                  id: 'parity:core:m1',
                  severity: 'critical',
                  category: 'parity',
                  filePath: 'crates/core/src/impl_core.rs',
                  repairPaths: ['crates/core/src/impl_core.rs'],
                  message: 'm1',
                },
              ]);
            }
            if (req.unitId === 'app' && !app.includes('M2_DONE')) {
              return makeFailingAudit([
                {
                  id: 'parity:app:m2',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/app/src/impl_app.rs',
                  repairPaths: ['crates/app/src/impl_app.rs'],
                  message: 'm2',
                },
              ]);
            }
            return makePassingAudit();
          },
          resolver: async (req) => {
            wpCalls += 1;
            if (req.prompt.includes('`parity:app:m2`')) {
              await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', 'pub fn run_app() -> i32 { /* M2_DONE */ 1 }\n');
              return makeResolverOk('Fixed m2', { resolvedFindingIds: ['parity:app:m2'] });
            }
            ac.abort();
            throw new Error('simulated crash during wp-2');
          },
        })
        .run({ signal: ac.signal }),
    ).rejects.toThrow();

    // Both authored snapshots are pending until the combined candidate is verified.
    const ledgerCheck = new RunLedger(join(ws.stateDir, 'run.db'));
    const snapRow = ledgerCheck.getFlowSnapshot(stage5ScopeFlowId('verified'));
    const persisted = Stage5FlowStateSchema.parse(
      (snapRow?.snapshot as { metadata?: Record<string, unknown> })?.metadata?.[STAGE5_STATE_METADATA_KEY],
    );
    expect(ledgerCheck.getRemediationBatch(0, persisted.activeBatch!.batchId)?.batch.packages).toMatchObject([
      { id: 'wp-1', status: 'pending' }, { id: 'wp-2', status: 'pending' },
    ]);
    ledgerCheck.close();

    // Resume re-runs both unpromoted packages and verifies their combination.
    const resumedPrompts: string[] = [];
    const resumed = await ws
      .makeRuntime({
        auditor: async (req) => {
          const core = await readFile(join(req.cwd, 'crates/core/src/impl_core.rs'), 'utf-8');
          const app = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
          expect(core).toContain('M1_DONE');
          const remaining: GateFinding[] =
            !app.includes('M2_DONE') && (isStage5ConfirmationRequest(req) || req.unitId === 'app')
              ? [
                  { id: 'parity:app:m2', severity: 'major', category: 'parity', filePath: 'crates/app/src/impl_app.rs', message: 'm2' },
                ]
              : [];
          return makeStage5AuditResponse(req, remaining);
        },
        resolver: async (req) => {
          expect(req.taskId).toBeUndefined();
          resumedPrompts.push(req.prompt);
          if (req.prompt.includes('`parity:app:m2`')) {
            await writeTargetFile(req.cwd, 'crates/app/src/impl_app.rs', 'pub fn run_app() -> i32 { /* M2_DONE */ 1 }\n');
            return makeResolverOk('Fixed m2 on resume', { resolvedFindingIds: ['parity:app:m2'] });
          }
          expect(req.prompt).toContain('`parity:core:m1`');
          await writeTargetFile(req.cwd, 'crates/core/src/impl_core.rs', 'pub fn run_core() -> i32 { /* M1_DONE */ 1 }\n');
          return makeResolverOk('Fixed m1 on resume', { resolvedFindingIds: ['parity:core:m1'] });
        },
      })
      .resume();

    expect(resumed.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(wpCalls).toBe(2);
    expect(resumedPrompts).toHaveLength(2);
    expect(resumedPrompts[0]).toContain('`parity:app:m2`');

    // A corrupt scope cursor is not treated as an unstarted stage.
    const wsCorrupt = await harness.setupWorkspace({ label: 'stage5-corrupt-snapshot', maxConvergenceRounds: 4 });
    await wsCorrupt.makeRuntime().run({ until: 'oracle' });
    const db = new DatabaseSync(join(wsCorrupt.stateDir, 'run.db'));
    db.prepare(
      `INSERT OR REPLACE INTO flow_snapshots (flow_id, generation, snapshot_json, updated_at)
       VALUES (?, ?, ?, ?)`,
    ).run(
      stage5ScopeFlowId('verified'),
      0,
      JSON.stringify({
        flowId: stage5ScopeFlowId('verified'),
        status: 'failed',
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedExecutionIds: [],
        outputs: {},
        executionOutputs: {},
        metadata: { [STAGE5_STATE_METADATA_KEY]: { auditShards: 'corrupt-not-an-array' } },
      }),
      new Date().toISOString(),
    );
    db.close();

    await expect(wsCorrupt.makeRuntime({ auditor: async () => makePassingAudit() }).resume({ until: 'verified' }))
      .rejects.toThrow(/Invalid Stage 5 checkpoint state/);
  });

  it('partitions >60 open obligations across auditor batches without silent drops and refuses rubber-stamp settlement without concrete evidence', async () => {
    const manyAssets = Array.from({ length: 65 }, (_, i) => ({
      path: `refs/doc-${String(i).padStart(3, '0')}.txt`,
      kind: 'config' as const,
    }));
    const ws = await harness.setupWorkspace({
      label: 'stage5-many-obligations',
      sourceExtra: {
        assets: manyAssets,
        entryPoints: ['src/app.c'],
        buildProfiles: [{ name: 'host-default', platform: process.platform }],
      },
    });

    const workspaceDiscovery: string[] = [];
    const workspaceVerdicts: string[][] = [];
    const res = await ws
      .makeRuntime({
        implementer: async req => {
          const file = `crates/${req.unitId}/src/${req.unitId}.rs`;
          await writeTargetFile(req.cwd, file, `pub fn run_${req.unitId}() -> i32 { 1 }\n`);
          return { json: { status: 'completed', taskId: req.taskId, summary: 'Implemented mapped entry point' } };
        },
        auditor: async (req) => {
          const ids = extractStage5ObligationIds(req.prompt);
          if (ids.length > 0) {
            if (!req.unitId) workspaceVerdicts.push(ids);
            expect(req.prompt).not.toContain('Cross-Unit Final Audit Scope');
            return makeStage5ObligationVerdictResponse(ids, 'crates/app/src/app.rs');
          }
          if (isStage5AuditRequest(req) && !req.unitId) {
            workspaceDiscovery.push(req.prompt);
          }
          return makePassingAudit(['crates/core/src/core.rs', 'crates/core/src/lib.rs', 'crates/app/src/app.rs', 'crates/app/src/lib.rs']);
        },
      })
      .run({ until: 'verified' });

    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    // 65 non-code-assets + 1 entry-point + 1 build-profile = 67 obligations -> 2 auditor prompt batches (60 + 7)
    expect(workspaceDiscovery).toHaveLength(1);
    expect(workspaceDiscovery[0]).not.toContain('refs/doc-064.txt');
    expect(workspaceVerdicts.map((batch) => batch.length)).toEqual([60, 7]);
    expect(new Set(workspaceVerdicts.flat())).toEqual(new Set([
      ...manyAssets.map((asset) => `non-code-asset:${asset.path}`),
      'entry-point:src/app.c', 'build-profile:host-default',
    ]));

    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    try {
      const obligations = ledger.listObligations();
      const lastAssetOb = obligations.find((o) => o.id === 'non-code-asset:refs/doc-064.txt');
      expect(lastAssetOb?.status).toBe('discharged');
      expect(lastAssetOb?.witness?.kind).toBe('auditor-verdict');
      expect(obligations.every((o) => o.status !== 'discharged' || o.witness !== undefined)).toBe(true);
    } finally {
      ledger.close();
    }

    // Fail-closed check: settleRemainingObligations must NOT rubber-stamp uncovered/missing obligations
    const wsUncovered = await harness.setupWorkspace({
      label: 'stage5-no-rubber-stamp',
      withOracle: false,
      sourceExtra: {
        assets: [{ path: 'assets/missing.bin', role: 'deliverable', targetPath: 'crates/app/assets/missing.bin' }],
        entryPoints: ['src/app.c'],
        buildProfiles: [{ name: 'host-default', platform: process.platform }],
      },
    });
    const fakeTree = 'd'.repeat(40);
    const ledger2 = new RunLedger(join(wsUncovered.stateDir, 'run.db'));
    ledger2.initRun({
      runId: 'run-no-rubber-stamp',
      planHash: 'p'.repeat(64),
      activeCommit: 'c'.repeat(40),
      status: 'running',
      generation: 0,
    });
    try {
      const obLedger = new (await import('../../../src/verification/index.js')).ObligationLedger({
        initialRecords: [
          { id: 'non-code-asset:assets/missing.bin', kind: 'non-code-asset', subject: 'assets/missing.bin', status: 'open' },
          { id: 'entry-point:src/app.c', kind: 'entry-point', subject: 'src/app.c', status: 'open' },
          { id: 'boundary-contract:core', kind: 'boundary-contract', subject: 'core ABI', status: 'open' },
          { id: 'build-profile:host-default', kind: 'build-profile', subject: 'host-default', status: 'open' },
          { id: 'routed-audit:workspace:old', kind: 'audit-debt', subject: 'Old proof', status: 'open' },
          { id: 'routed-audit:workspace:current', kind: 'audit-debt', subject: 'Current proof', status: 'open' },
        ],
      });
      await settleRemainingObligations(
        {
          spec: wsUncovered.makeSpec(),
          ledger: ledger2,
          obligationLedger: obLedger,
          getGeneration: () => ledger2.getRunMeta()!.generation,
          gitRepo: { readTreeEntries: async () => new Map() },
        } as unknown as PipelineContext,
        fakeTree,
        [{
          shardId: 'workspace-seam', discoveryPassesRun: 1, lastPassed: true, lastCheckedFiles: ['Cargo.toml'], lastCheckedSymbols: [],
          obligationVerdicts: Object.fromEntries(obLedger.list().map((o) => [
            o.id, {
              treeOid: o.id === 'routed-audit:workspace:current' ? fakeTree : 'e'.repeat(40),
              status: 'confirmed-fixed', evidence: 'Checked Cargo.toml',
            },
          ])),
        }],
      );
      expect(obLedger.get('non-code-asset:assets/missing.bin')?.status).toBe('open');
      expect(obLedger.get('entry-point:src/app.c')?.status).toBe('open');
      expect(obLedger.get('boundary-contract:core')?.status).toBe('open');
      expect(obLedger.get('build-profile:host-default')?.status).toBe('open');
      expect(obLedger.get('routed-audit:workspace:old')?.status).toBe('open');
      expect(obLedger.get('routed-audit:workspace:current')?.witness).toMatchObject({
        kind: 'auditor-verdict', treeOid: fakeTree, shardId: 'workspace-seam', evidenceText: 'Checked Cargo.toml',
      });
    } finally {
      ledger2.close();
    }
  });
});
