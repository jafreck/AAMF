import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RunLedger } from '../../../src/workspace/index.js';
import {
  createStage45Harness,
  extractStage5ObligationIds,
  isStage5AuditRequest,
  isStage5ConfirmationRequest,
  makeConfirmAudit,
  makeFailingAudit,
  makePassingAudit,
  makeResolverOk,
  writeTargetFile,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage5-audit-final-tests');

afterAll(async () => {
  await harness.cleanup();
});

describe('Stage 5 private finalization', () => {

  it.each(['interrupt', 'stale'] as const)('publishes tentative witnesses only with the final tree: %s', async mode => {
    const ws = await harness.setupWorkspace({
      label: `tentative-${mode}`,
      sourceExtra: { buildProfiles: [{ name: 'host', platform: process.platform }] },
    });
    const obligationId = 'build-profile:host';
    const stop = new AbortController();
    const runtime = ws.makeRuntime({
      auditor: async req => {
        const ids = extractStage5ObligationIds(req.prompt);
        const files = ['crates/app/src/impl_app.rs'];
        return ids.length ? makeConfirmAudit(ids.map(findingId => ({
          findingId, status: 'confirmed-fixed', evidence: 'Verified crates/app/src/impl_app.rs',
        })), { files }) : makePassingAudit();
      },
    }, undefined, {
      createGitRepo: options => {
        const repo = harness.fakeWs.createGitRepo(options);
        const promote = repo.promote.bind(repo);
        repo.promote = (ledger, request) => {
          if (request.finalization?.kind === 'accept') {
            const verified = ledger.getSafePoint('verified')!;
            expect(ledger.getHead()).toBe(verified.commitOid);
            expect(ledger.getObligation(obligationId)?.evidenceTreeOid).toBe(verified.treeOid);
            const prepared = ledger.getFinalization(verified.generation)!.prepared!;
            expect(prepared.decisions.find(ob => ob.id === obligationId)?.evidenceTreeOid).toBe(request.resultTreeOid);
            expect(request.resultTreeOid).not.toBe(verified.treeOid);
            if (mode === 'interrupt') stop.abort(new Error('stopped before final acceptance'));
            else ledger.upsertObligation(verified.generation, { id: 'concurrent', kind: 'entry-point', subject: 'other', status: 'open' });
          }
          return promote(ledger, request);
        };
        return repo;
      },
    });
    await expect(runtime.run({ signal: stop.signal })).rejects.toThrow(mode === 'interrupt' ? /stopped before final acceptance|cancelled/ : /Stale Stage 5 finalization/);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
    try {
      const verified = ledger.getSafePoint('verified')!;
      expect(ledger.getHead()).toBe(verified.commitOid);
      expect(ledger.getSafePoint('final')).toBeUndefined();
      expect(ledger.getObligation(obligationId)?.evidenceTreeOid).toBe(verified.treeOid);
      if (mode === 'stale') {
        await expect(ws.makeRuntime().resume()).rejects.toThrow(/finalization base changed/);
      } else {
        const result = await ws.makeRuntime().resume();
        expect(result.stage5?.verifiedCommit).toBe(verified.commitOid);
        expect(ledger.getObligation(obligationId)?.evidenceTreeOid).toBe(result.stage5?.finalTree);
        expect(ledger.listInvocations().filter(inv => inv.role === 'doc-writer')).toHaveLength(1);
      }
    } finally {
      ledger.close();
    }
  });

  it.each(['e2e-tester', 'doc-writer'] as const)('rejects even a declared production edit by %s before publication', async role => {
    const ws = await harness.setupWorkspace({ label: `out-of-scope-${role}`, maxFinalRetries: 0 });
    const path = 'crates/core/src/impl_core.rs';
    const runtime = ws.makeRuntime({
      'e2e-tester': async () => ({ json: { status: 'completed', summary: 'No edits' } }),
      [role]: async (req: { cwd: string }) => {
        await writeTargetFile(req.cwd, path, 'pub fn run_core() -> i32 { 0 }\n');
        return { json: { status: 'completed', summary: 'Changed core', outputFiles: [path] } };
      },
    });
    await expect(runtime.run()).rejects.toThrow(`Stage 5 ${role} Out-of-scope or undeclared edit(s): ${path}`);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    try {
      expect(ledger.getSafePoint('final')).toBeUndefined();
      expect(ledger.listReceiptsSince(ledger.getSafePoint('verified')!.commitOid, ledger.getHead())
        .flatMap(({ receipt }) => receipt.authoredDelta.modified)).not.toContain(path);
    } finally {
      ledger.close();
    }
  });

  it.each(['repair', 'resume', 'weaken', 'not reproduced'])('holds an E2E defect off integration until cold verification: %s', async mode => {
    const ws = await harness.setupWorkspace({ label: `e2e-defect-${mode.replace(' ', '-')}`, maxFinalRetries: 1 });
    const test = 'tests/account.rs';
    const assertion = '#[test] fn account() { assert_eq!(app::run_app(), 2); }\n';
    const app = 'crates/app/src/impl_app.rs';
    let reproduced = 0;
    let repairs = 0;
    const stop = new AbortController();
    const runtime = ws.makeRuntime({
      'e2e-tester': async req => {
        await writeTargetFile(req.cwd, test, assertion);
        return { json: { status: 'failed', summary: 'Test failed', notes: 'Account returns 1 instead of 2', outputFiles: [test] } };
      },
      ...(mode === 'resume' ? { 'doc-writer': async () => {
        stop.abort(new Error('cancel after private repair'));
        throw new Error('cancel after private repair');
      } } : {}),
      resolver: async req => {
        repairs++;
        expect(req.prompt).toContain('Account returns 1 instead of 2');
        expect(await readFile(join(req.cwd, test), 'utf8')).toBe(assertion);
        const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
        try {
          expect(ledger.getHead()).toBe(ledger.getSafePoint('verified')!.commitOid);
          expect(ledger.listObjectPins().some(pin => pin.holder === 'attempt:final-e2e-tester')).toBe(true);
        } finally {
          ledger.close();
        }
        if (mode === 'weaken') await writeTargetFile(req.cwd, test, '#[test] fn account() {}\n');
        else await writeTargetFile(req.cwd, app, 'pub fn run_app() -> i32 { 2 }\n');
        return makeResolverOk('Fix account');
      },
    }, async req => {
      if (req.command !== 'mock-test' || mode === 'not reproduced') return undefined;
      const suite = await readFile(join(req.cwd, test), 'utf8').catch(() => '');
      if (suite !== assertion || (await readFile(join(req.cwd, app), 'utf8')).includes('{ 2 }')) return undefined;
      reproduced++;
      const stdout = [
        { type: 'suite', event: 'started', test_count: 1 },
        { type: 'test', event: 'started', name: 'account' },
        { type: 'test', event: 'failed', name: 'account' },
        { type: 'suite', event: 'failed', passed: 0, failed: 1, ignored: 0, measured: 0, filtered_out: 0 },
      ].map(event => JSON.stringify(event)).join('\n');
      return { exitCode: 1, stdout, stderr: 'account: expected 2', durationMs: 1, timedOut: false };
    });
    if (mode === 'resume') {
      await expect(runtime.run({ signal: stop.signal })).rejects.toThrow();
      const interrupted = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
      try {
        const verified = interrupted.getSafePoint('verified')!;
        expect(interrupted.getHead()).toBe(verified.commitOid);
        expect(interrupted.getFinalization(verified.generation)).toMatchObject({
          phase: 'doc-writer', failingTest: { paths: [test] },
        });
      } finally {
        interrupted.close();
      }
      await expect(ws.makeRuntime().resume()).resolves.toMatchObject({ status: 'completed' });
    } else if (mode === 'repair') await expect(runtime.run()).resolves.toMatchObject({ status: 'completed' });
    else await expect(runtime.run()).rejects.toThrow(mode === 'weaken' ? /Out-of-scope write/ : /not reproduced/);
    expect(reproduced).toBe(mode === 'not reproduced' ? 0 : 1);
    expect(repairs).toBe(reproduced);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    const repo = harness.fakeWs.createGitRepo({ targetRoot: ws.targetDir, stateDir: ws.stateDir, runId: `run-${ws.spec.projectName}` });
    try {
      const final = ledger.getSafePoint('final');
      if (mode === 'repair' || mode === 'resume') {
        expect(ledger.listInvocations().filter(inv => inv.role === 'e2e-tester')).toHaveLength(1);
        const entries = await repo.readTreeEntries(final!.treeOid);
        expect(await repo.readBlob(entries.get(test)!.oid)).toBe(assertion);
        expect(await repo.readBlob(entries.get(app)!.oid)).toContain('{ 2 }');
      } else {
        expect(final).toBeUndefined();
        expect(await repo.getCommitTree(ledger.getHead())).toBe(ledger.getSafePoint('verified')!.treeOid);
      }
    } finally {
      ledger.close();
    }
  });

  it('keeps lockfile-only fixes in both cold and post-finalization repairs', async () => {
    const ws = await harness.setupWorkspace({ label: 'targeted-lockfile' });
    await ws.makeRuntime().run({ until: 'oracle' });
    const fixes: string[] = [];
    const result = await ws.makeRuntime({
      resolver: async (req) => {
        const version = req.prompt.includes('Scope: `verified`') ? 'cold' : 'docs';
        fixes.push(version);
        await writeTargetFile(req.cwd, 'Cargo.lock', version);
        return makeResolverOk('Reconciled Cargo.lock');
      },
    }, async (req) => {
      if (req.command !== 'mock-build') return undefined;
      const version = req.cwd.includes('final-doc-writer') ? 'docs' : 'cold';
      const lock = await readFile(join(req.cwd, 'Cargo.lock'), 'utf8').catch(() => '');
      if (!lock || (version === 'docs' && lock !== 'docs')) {
        const findings = [{ id: 'lock', severity: 'critical', category: 'lockfile', message: 'Lockfile needs updating', repairPaths: ['Cargo.lock'] }];
        return { exitCode: 1, stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify({ findings })}`, stderr: '', durationMs: 1, timedOut: false };
      }
      return undefined;
    }).resume({ fromSafePoint: 'oracle' });
    expect(fixes).toEqual(['cold', 'docs']);
    expect(result.stage5?.assuranceLevel).toBe('differentially-verified');
  });

  it('allows final parity remediation when finalization role retries are disabled', async () => {
    const ws = await harness.setupWorkspace({
      label: 'independent-final-audit', maxFinalRetries: 0, maxConvergenceRounds: 2,
    });
    const path = 'crates/app/src/impl_app.rs';
    const testPath = 'crates/app/tests/e2e.rs';
    const id = 'parity:app:final';
    let repairs = 0;
    const result = await ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, testPath, '#[test] fn app() { assert_eq!(app::run_app(), 2); }\n');
        return { json: { status: 'completed', summary: 'Added app test', outputFiles: [testPath] } };
      },
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        if (isStage5ConfirmationRequest(req)) {
          expect(await readFile(join(req.cwd, path), 'utf-8')).toContain('{ 2 }');
          return makeConfirmAudit([{ findingId: id, status: 'confirmed-fixed', evidence: `${path}::run_app returns 2` }], { files: [path] });
        }
        if (req.unitId === 'app' && await readFile(join(req.cwd, testPath), 'utf-8').catch(() => '')) {
          return makeFailingAudit([{ id, severity: 'major', category: 'parity', filePath: path, message: 'Expected 2' }],
            [path, testPath, 'crates/app/src/lib.rs']);
        }
        return makePassingAudit();
      },
      resolver: async (req) => {
        repairs++;
        await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { 2 }\n');
        return makeResolverOk('Restored app behavior', { resolvedFindingIds: [id], });
      },
    }).run();
    expect(result.status).toBe('completed');
    expect(repairs).toBe(1);
  });

  it('resets invalidated shards on verified -> final while skipping clean shards and keeps failed edits private', async () => {
    // Part A: verified -> final resets invalidated app shard to Sweep 1 discovery while untouched core shard stays skipped!
    const wsFinal = await harness.setupWorkspace({ label: 'final-shard-reset', maxFinalRetries: 2 });
    const finalAppPrompts: string[] = [];
    let coreStage5AuditCount = 0;

    const finalRes = await wsFinal
      .makeRuntime({
        auditor: async (req) => {
          if (!isStage5AuditRequest(req)) return makePassingAudit();
          if (req.unitId === 'core') {
            coreStage5AuditCount += 1;
            return makePassingAudit(['crates/core/src/impl_core.rs', 'crates/core/src/lib.rs'], ['run_core']);
          }
          if (req.unitId === 'app') {
            const content = await readFile(join(req.cwd, 'crates/app/tests/e2e.rs'), 'utf-8').catch(() => '');
            if (content.includes('E2E_TOUCHED')) {
              finalAppPrompts.push(req.prompt);
              return makePassingAudit(['crates/app/src/impl_app.rs', 'crates/app/src/lib.rs', 'crates/app/tests/e2e.rs']);
            }
          }
          return makePassingAudit();
        },
        'e2e-tester': async (req) => {
          // Mutate ONLY app (downstream of core) so app shard is invalidated while core shard stays clean!
          await writeTargetFile(
            req.cwd,
            'crates/app/tests/e2e.rs',
            '#[test] fn app() { /* E2E_TOUCHED */ assert_eq!(app::run_app(), 1); }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Added e2e test touch in app',
              outputFiles: ['crates/app/tests/e2e.rs'],
            },
          };
        },
      })
      .run();

    expect(finalRes.stage5?.assuranceLevel).toBe('differentially-verified');
    // Core shard ran once during `verified` and was skipped-clean during `final`
    expect(coreStage5AuditCount).toBe(1);
    // App shard was reset to Sweep 1 discovery on `final` (NO "Re-Audit Causal Scope" section!)
    expect(finalAppPrompts).toHaveLength(1);
    expect(finalAppPrompts[0]).not.toContain('Re-Audit Causal Scope');

    // Part B: Post-safe/verified finalization failure leaves the verified commit untouched.
    const wsRollback = await harness.setupWorkspace({ label: 'finalization-rollback', maxFinalRetries: 0 });
    await expect(
      wsRollback
        .makeRuntime({
          'e2e-tester': async (req) => {
            await writeTargetFile(
              req.cwd,
              'crates/core/tests/e2e_dirty.rs',
              'pub fn dirty_finalization_edit() {}\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Wrote e2e file',
                outputFiles: ['crates/core/tests/e2e_dirty.rs'],
              },
            };
          },
          'doc-writer': async () => {
            throw new Error('simulated doc-writer crash');
          },
        })
        .run(),
    ).rejects.toThrow();

    const ledger = new RunLedger(join(wsRollback.stateDir, 'run.db'));
    const verifiedSp = ledger.getSafePoint('verified');
    expect(verifiedSp).toBeDefined();
    expect(ledger.getSafePoint('final')).toBeUndefined();
    const gitRepo = harness.fakeWs.createGitRepo({
      targetRoot: wsRollback.targetDir,
      stateDir: wsRollback.stateDir,
      runId: 'run-finalization-rollback',
    });
    const tipTree = await gitRepo.getCommitTree(ledger.getHead());
    expect(ledger.getHead()).toBe(verifiedSp!.commitOid);
    expect(tipTree).toBe(verifiedSp!.treeOid);
    ledger.close();
  });

  it('keeps E2E edits pinned outside integration during docs and never publishes a compensating commit', async () => {
    const ws = await harness.setupWorkspace({ label: 'private-docs-error', maxFinalRetries: 0 });
    const editedPath = 'crates/core/tests/e2e_dirty.rs';
    const runtime = ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, editedPath, 'pub fn dirty_finalization_edit() {}\n');
        return { json: { status: 'completed', summary: 'Wrote e2e file', outputFiles: [editedPath], } };
      },
      'doc-writer': async req => {
        expect(await readFile(join(req.cwd, editedPath), 'utf8')).toContain('dirty_finalization_edit');
        const ledger = new RunLedger(join(ws.stateDir, 'run.db'), { readOnly: true });
        try {
          const verified = ledger.getSafePoint('verified')!;
          const revision = ledger.getFinalization(verified.generation)!;
          expect(ledger.getHead()).toBe(verified.commitOid);
          expect(revision.treeOid).not.toBe(verified.treeOid);
          expect(ledger.listObjectPins()).toContainEqual({
            generation: verified.generation, oid: revision.commitOid, holder: 'finalization',
          });
          expect(ledger.getReceipt(revision.commitOid)).toBeUndefined();
        } finally {
          ledger.close();
        }
        throw new Error('simulated docs crash');
      },
    });

    await expect(runtime.run()).rejects.toThrow(/simulated docs crash/);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    try {
      const verified = ledger.getSafePoint('verified')!;
      expect(ledger.getHead()).toBe(verified.commitOid);
      expect(ledger.getFinalization(verified.generation)).toBeUndefined();
      expect(ledger.getSafePoint('final')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('re-verifies tree-bound Stage 5 obligations onto finalTree when finalization mutates the tree and rejects missing deliverables', async () => {
    // Part A: valid finalization advancing finalTree !== verifiedTree keeps differentially-verified with fresh finalTree witnesses
    const deliverableTarget = 'crates/app/assets/manifest.dat';
    const wsAdvance = await harness.setupWorkspace({
      label: 'stage5-final-tree-rebind',
      sourceExtra: {
        assets: [
          { path: 'assets/manifest.dat', role: 'deliverable', targetPath: deliverableTarget },
          { path: 'assets/ref.ini', kind: 'config' },
        ],
        entryPoints: ['src/app.c'],
        buildProfiles: [{ name: 'host-default', platform: process.platform }],
      },
    });

    const auditWithDeliverable = async (req: Parameters<typeof isStage5AuditRequest>[0]) => {
      const ids = extractStage5ObligationIds(req.prompt);
      if (ids.length > 0) return makeConfirmAudit(ids.map(findingId => ({
        findingId, status: 'confirmed-fixed', evidence: findingId === 'non-code-asset:assets/manifest.dat'
          ? `Verified ${deliverableTarget}` : 'Verified crates/app/src/app.rs',
      })), { files: ['crates/app/src/app.rs', deliverableTarget] });
      return makePassingAudit([
        'crates/core/src/core.rs',
        'crates/core/src/lib.rs',
        'crates/app/src/app.rs',
        'crates/app/src/lib.rs',
        deliverableTarget,
      ]);
    };

    const advanceRes = await wsAdvance
      .makeRuntime({
        auditor: auditWithDeliverable,
        implementer: async (req) => {
          const unitId = req.unitId!;
          const rel = `crates/${unitId}/src/${unitId}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn run_${unitId}() -> i32 { 1 }\n`);
          await writeTargetFile(req.cwd, `crates/${unitId}/src/lib.rs`, `pub mod ${unitId};\n`);
          if (unitId === 'app') {
            await writeTargetFile(req.cwd, deliverableTarget, 'version=1\n');
          }
          return {
            json: {
              status: 'completed',
              summary: `impl ${unitId}`,
              taskId: req.taskId!,
            },
          };
        },
        'e2e-tester': async (req) => {
          await writeTargetFile(req.cwd, 'tests/e2e_final.rs', '#[test] fn e2e_ok() { assert!(true); }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Added e2e test',
              outputFiles: ['tests/e2e_final.rs'],
            },
          };
        },
        'doc-writer': async (req) => {
          await writeTargetFile(req.cwd, 'README.md', '# Migrated Workspace\n');
          return {
            json: {
              status: 'completed',
              summary: 'Wrote README',
              outputFiles: ['README.md'],
            },
          };
        },
      })
      .run();

    expect(advanceRes.stage5?.verifiedTree).not.toBe(advanceRes.stage5?.finalTree);
    expect(advanceRes.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(advanceRes.stage5?.report.obligations.closure.closed).toBe(true);
    expect(advanceRes.stage5?.report.obligations.closure.mismatchedTreeIds).toEqual([]);

    const ledgerA = new RunLedger(join(wsAdvance.stateDir, 'run.db'));
    try {
      const obs = ledgerA.listObligations();
      const finalTree = advanceRes.stage5!.finalTree;
      const deliverable = obs.find((o) => o.id === 'non-code-asset:assets/manifest.dat');
      expect(deliverable?.evidenceTreeOid).toBe(finalTree);
      expect(deliverable?.witness?.kind).toBe('verified-artifact');
      if (deliverable?.witness?.kind === 'verified-artifact') {
        expect(deliverable.witness.paths).toEqual([deliverableTarget]);
        expect(deliverable.witness.blobOids?.[deliverableTarget]).toBeTruthy();
      }
      const entryPoint = obs.find((o) => o.id === 'entry-point:src/app.c');
      expect(entryPoint?.evidenceTreeOid).toBe(finalTree);
      expect(entryPoint?.witness?.kind).toBe('auditor-verdict');

      const buildProfile = obs.find((o) => o.id === 'build-profile:host-default');
      expect(buildProfile?.evidenceTreeOid).toBe(finalTree);
      expect(buildProfile?.witness?.kind).toBe('command');

      const refAsset = obs.find((o) => o.id === 'non-code-asset:assets/ref.ini');
      expect(refAsset?.evidenceTreeOid).toBe(finalTree);
      expect(refAsset?.witness?.kind).toBe('auditor-verdict');
    } finally {
      ledgerA.close();
    }

    // Part B: deleting a deliverable is rejected before publication.
    const wsDelete = await harness.setupWorkspace({
      label: 'stage5-final-missing-deliverable',
      maxFinalRetries: 0,
      sourceExtra: {
        assets: [{ path: 'assets/manifest.dat', role: 'deliverable', targetPath: deliverableTarget }],
      },
    });
    await expect(
      wsDelete
        .makeRuntime({
          auditor: auditWithDeliverable,
          implementer: async (req) => {
            const unitId = req.unitId!;
            const rel = `crates/${unitId}/src/${unitId}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn run_${unitId}() -> i32 { 1 }\n`);
            await writeTargetFile(req.cwd, `crates/${unitId}/src/lib.rs`, `pub mod ${unitId};\n`);
            if (unitId === 'app') {
              await writeTargetFile(req.cwd, deliverableTarget, 'version=1\n');
            }
            return {
              json: {
                status: 'completed',
                summary: `impl ${unitId}`,
                taskId: req.taskId!,
              },
            };
          },
          'e2e-tester': async (req) => {
            await rm(join(req.cwd, deliverableTarget), { force: true });
            return {
              json: {
                status: 'completed',
                summary: 'Accidentally removed deliverable asset',
                outputFiles: [],
              },
            };
          },
        })
        .run(),
    ).rejects.toThrow(/e2e-tester Out-of-scope.*assets\/manifest\.dat/);

    const ledgerB = new RunLedger(join(wsDelete.stateDir, 'run.db'));
    try {
      const verifiedSp = ledgerB.getSafePoint('verified');
      expect(verifiedSp).toBeDefined();
      expect(ledgerB.getSafePoint('final')).toBeUndefined();
      // The rejected attempt never changed the verified obligation.
      const restoredAsset = ledgerB.listObligations().find((o) => o.id === 'non-code-asset:assets/manifest.dat');
      expect(restoredAsset?.status).toBe('discharged');
      expect(restoredAsset?.evidenceTreeOid).toBe(verifiedSp!.treeOid);
    } finally {
      ledgerB.close();
    }
  });
});
