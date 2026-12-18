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
  makeStage5ObligationVerdictResponse,
  writeTargetFile,
} from '../../helpers/stage4-5-harness.js';

const harness = createStage45Harness('stage5-audit-final-tests');

afterAll(async () => {
  await harness.cleanup();
});

describe('Stage 5 final verification and rollback', () => {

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
    const id = 'parity:app:final';
    let repairs = 0;
    const result = await ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { 0 }\n');
        return { json: { status: 'completed', summary: 'Updated app', outputFiles: [path], } };
      },
      auditor: async (req) => {
        if (!isStage5AuditRequest(req)) return makePassingAudit();
        if (isStage5ConfirmationRequest(req)) {
          expect(await readFile(join(req.cwd, path), 'utf-8')).toContain('{ 1 }');
          return makeConfirmAudit([{ findingId: id, status: 'confirmed-fixed', evidence: `${path}::run_app returns 1` }]);
        }
        if (req.unitId === 'app' && (await readFile(join(req.cwd, path), 'utf-8')).includes('{ 0 }')) {
          return makeFailingAudit([{ id, severity: 'major', category: 'parity', filePath: path, message: 'Expected 1' }]);
        }
        return makePassingAudit();
      },
      resolver: async (req) => {
        repairs++;
        await writeTargetFile(req.cwd, path, 'pub fn run_app() -> i32 { 1 }\n');
        return makeResolverOk('Restored app behavior', { resolvedFindingIds: [id], });
      },
    }).run();
    expect(result.status).toBe('completed');
    expect(repairs).toBe(1);
  });

  it('resets invalidated shards on verified -> final while skipping clean shards, handles finalization cold-repair, and rolls back integration to safe/verified on finalization failure', async () => {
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
            const content = await readFile(join(req.cwd, 'crates/app/src/impl_app.rs'), 'utf-8');
            if (content.includes('E2E_TOUCHED')) {
              finalAppPrompts.push(req.prompt);
            }
          }
          return makePassingAudit();
        },
        'e2e-tester': async (req) => {
          // Mutate ONLY app (downstream of core) so app shard is invalidated while core shard stays clean!
          await writeTargetFile(
            req.cwd,
            'crates/app/src/impl_app.rs',
            'pub fn run_app() -> i32 { /* E2E_TOUCHED */ 1 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Added e2e test touch in app',
              outputFiles: ['crates/app/src/impl_app.rs'],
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

    // Part B: Post-safe/verified finalization failure rolls back integration cleanly to safe/verified!
    const wsRollback = await harness.setupWorkspace({ label: 'finalization-rollback', maxFinalRetries: 0 });
    await expect(
      wsRollback
        .makeRuntime({
          'e2e-tester': async (req) => {
            await writeTargetFile(
              req.cwd,
              'crates/core/src/e2e_dirty.rs',
              'pub fn dirty_finalization_edit() {}\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'Wrote e2e file',
                outputFiles: ['crates/core/src/e2e_dirty.rs'],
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
    // Integration tip must be rolled back exactly to safe/verified tree!
    expect(tipTree).toBe(verifiedSp!.treeOid);
    ledger.close();
  });

  it('reports both the finalization error and the failure to roll back unverified edits', async () => {
    const ws = await harness.setupWorkspace({ label: 'finalization-rollback-error', maxFinalRetries: 0 });
    const editedPath = 'crates/core/src/e2e_dirty.rs';
    const runtime = ws.makeRuntime({
      'e2e-tester': async (req) => {
        await writeTargetFile(req.cwd, editedPath, 'pub fn dirty_finalization_edit() {}\n');
        return { json: { status: 'completed', summary: 'Wrote e2e file', outputFiles: [editedPath], } };
      },
      'doc-writer': async () => { throw new Error('simulated docs crash'); },
    }, undefined, {
      createGitRepo: (options) => {
        const repo = harness.fakeWs.createGitRepo(options);
        const promote = repo.promote.bind(repo);
        repo.promote = (ledger, request) => {
          if (request.subject === 'aamf: rollback failed stage5 final') throw new Error('simulated rollback refusal');
          return promote(ledger, request);
        };
        return repo;
      },
    });

    await expect(runtime.run()).rejects.toThrow(/simulated docs crash; .*simulated rollback refusal/);
    const ledger = new RunLedger(join(ws.stateDir, 'run.db'));
    try {
      expect(ledger.getSafePoint('verified')).toBeDefined();
      expect(ledger.getSafePoint('final')).toBeUndefined();
    } finally {
      ledger.close();
    }
  });

  it('re-verifies tree-bound Stage 5 obligations onto finalTree when finalization mutates the tree, and rolls back if a deliverable asset disappears', async () => {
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
      if (ids.length > 0) return makeStage5ObligationVerdictResponse(ids, 'crates/app/src/impl_app.rs');
      return makePassingAudit([
        'crates/core/src/impl_core.rs',
        'crates/core/src/lib.rs',
        'crates/app/src/impl_app.rs',
        'crates/app/src/lib.rs',
        deliverableTarget,
      ]);
    };

    const advanceRes = await wsAdvance
      .makeRuntime({
        auditor: auditWithDeliverable,
        implementer: async (req) => {
          const unitId = req.unitId!;
          const rel = `crates/${unitId}/src/impl_${unitId}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn run_${unitId}() -> i32 { 1 }\n`);
          await writeTargetFile(req.cwd, `crates/${unitId}/src/lib.rs`, `pub mod impl_${unitId};\n`);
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

    // Part B: deleting a deliverable asset during finalization fails closure honestly & rolls back to safe/verified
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
            const rel = `crates/${unitId}/src/impl_${unitId}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn run_${unitId}() -> i32 { 1 }\n`);
            await writeTargetFile(req.cwd, `crates/${unitId}/src/lib.rs`, `pub mod impl_${unitId};\n`);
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
    ).rejects.toThrow(/Obligation Ledger not closed before safe\/final.*non-code-asset:assets\/manifest\.dat/);

    const ledgerB = new RunLedger(join(wsDelete.stateDir, 'run.db'));
    try {
      const verifiedSp = ledgerB.getSafePoint('verified');
      expect(verifiedSp).toBeDefined();
      expect(ledgerB.getSafePoint('final')).toBeUndefined();
      // Obligation restored cleanly to safe/verified tree after rollback!
      const restoredAsset = ledgerB.listObligations().find((o) => o.id === 'non-code-asset:assets/manifest.dat');
      expect(restoredAsset?.status).toBe('discharged');
      expect(restoredAsset?.evidenceTreeOid).toBe(verifiedSp!.treeOid);
    } finally {
      ledgerB.close();
    }
  });
});
