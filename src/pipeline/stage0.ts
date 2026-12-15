/**
 * Stage 0: SCIP-Only Source Indexing, Obligation Seeding & Frozen Golden Baseline.
 *
 * Produces restart safe point `init` (`refs/aamf/runs/<id>/safe/init`).
 *
 * @module pipeline/stage0
 */

import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { SourceIndexService } from '../analysis/index.js';
import { ensureDir, fileExists, writeJson } from '../util/fs.js';
import { BASELINE_MANIFEST_FILENAME, verifyBaselineIntegrity } from '../verification/index.js';
import { SandboxService } from '../workspace/sandbox.js';
import { runWithSpan, type PipelineContext, type Stage0Output } from './types.js';

function registerLoopbackMcpPort(sandbox: PipelineContext['sandbox'], mcpUrl: string | undefined): void {
  if (!mcpUrl || !(sandbox instanceof SandboxService)) return;
  try {
    const parsed = new URL(mcpUrl);
    if (parsed.port) {
      sandbox.addAllowedLoopbackPort(Number(parsed.port));
    }
  } catch {
    // Ignore non-URL MCP strings
  }
}

/**
 * Execute Stage 0:
 * 1. Runs strict SCIP-only `SourceIndexService` (or uses injected service).
 * 2. Seeds Stage 0 `ObligationLedger` (source files, build profiles, assets,
 *    entry points) into both in-memory `ObligationLedger` and SQLite `RunLedger`.
 * 3. Captures and freezes golden baseline outside agent write grants when
 *    `spec.oracle.captureCommand` is configured, pinning baseline ref in Git.
 * 4. Records restart safe point `init` (`refs/aamf/runs/<id>/safe/init`).
 */
export async function runStage0(ctx: PipelineContext): Promise<Stage0Output> {
  return runWithSpan(
    ctx,
    { stage: 0, kind: 'stage', label: 'Stage 0: Index & Baseline' },
    async (stageSpanId) => {
      ctx.progress.setStage(0, 'Stage 0: Index & Baseline');
      ctx.logger.info('Starting Stage 0: SCIP source indexing and baseline capture');

      await ctx.gitRepo.ensureRepository();
      const generation = ctx.getGeneration();

      const indexService =
        ctx.sourceIndexService
        ?? new SourceIndexService({
          stateDir: ctx.stateDir,
          logger: ctx.logger,
          ...(ctx.spec.pipeline.indexTimeoutMs !== undefined
            ? { indexTimeoutMs: ctx.spec.pipeline.indexTimeoutMs }
            : {}),
        });

      const sourceIndex = await runWithSpan(
        ctx,
        {
          stage: 0,
          kind: 'stage0-index',
          ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
          label: 'SCIP source indexing',
        },
        () => indexService.index(ctx.spec),
      );
      ctx.sourceIndex = sourceIndex;
      registerLoopbackMcpPort(ctx.sandbox, sourceIndex.mcpUrl);

      // Persist deterministic Stage 0 analysis artifacts
      const analysisDir = join(ctx.stateDir, 'analysis');
      await ensureDir(analysisDir);
      await Promise.all([
        writeJson(join(analysisDir, 'source-summary.json'), sourceIndex.summary),
        writeJson(join(analysisDir, 'file-sccs.json'), sourceIndex.fileSccs),
      ]);

      // Seed Stage 0 obligations into ObligationLedger + SQLite RunLedger
      let seededCount = 0;
      for (const ob of sourceIndex.obligations) {
        if (!ctx.obligationLedger.get(ob.id)) {
          ctx.obligationLedger.seed([
            {
              id: ob.id,
              kind: ob.kind,
              subject: ob.subject,
              ...(ob.ownerTaskId ? { ownerTaskId: ob.ownerTaskId } : {}),
              ...(ob.unitId ? { unitId: ob.unitId } : {}),
            },
          ]);
          seededCount += 1;
        }
        const existingRow = ctx.ledger.listObligations().find((r) => r.id === ob.id);
        if (!existingRow) {
          ctx.ledger.upsertObligation(generation, ob);
        }
      }

      // Optional golden baseline capture strictly outside agent write grants
      let oracleBaselineDir: string | undefined;
      let oracleBaselineRef: string | undefined;
      if (ctx.spec.oracle.captureCommand) {
        await runWithSpan(
          ctx,
          {
            stage: 0,
            kind: 'stage0-oracle',
            ...(stageSpanId ? { parentSpanId: stageSpanId } : {}),
            label: 'Golden baseline capture',
          },
          async () => {
            oracleBaselineDir = join(ctx.stateDir, 'oracle-baseline');
            const resolvedSourceRoot = resolve(ctx.spec.source.path);
            const existingIntegrity = await verifyBaselineIntegrity(oracleBaselineDir);
            const canReuseBaseline =
              existingIntegrity.valid
              && existingIntegrity.fileCount > 0
              && existingIntegrity.sourceRoot !== undefined
              && resolve(existingIntegrity.sourceRoot) === resolvedSourceRoot;

            if (!canReuseBaseline) {
              if (await fileExists(join(oracleBaselineDir, BASELINE_MANIFEST_FILENAME))) {
                await rm(oracleBaselineDir, { recursive: true, force: true });
              }
              const capture = await ctx.oracleRunner.captureGoldenBaseline(
                ctx.spec.source.path,
                oracleBaselineDir,
                {
                  agentWritableRoots: [ctx.worktreePool.runWorktreesDir],
                  signal: ctx.signal,
                },
              );
              if (!capture.passed) {
                throw new Error(
                  `Stage 0 golden baseline capture failed: ${capture.error ?? 'unknown error'}`,
                );
              }
            }

            const baselineTreeOid = await ctx.gitRepo.writeTreeFromDir(oracleBaselineDir);
            oracleBaselineRef = await ctx.gitRepo.storeBaseline('oracle-golden', baselineTreeOid);
            if (ctx.sandbox instanceof SandboxService) {
              ctx.sandbox.freezeOracleBaseline(oracleBaselineDir);
            }
            ctx.oracleBaselineDir = oracleBaselineDir;
            ctx.hasCapturedBaseline = true;
            ctx.logger.info(
              canReuseBaseline
                ? `Reused certified golden baseline at ${oracleBaselineDir} (${oracleBaselineRef.slice(0, 12)})`
                : `Captured and froze golden baseline (${oracleBaselineRef.slice(0, 12)})`,
            );
          },
        );
      }

      const tipCommit = await ctx.gitRepo.getTipCommit();
      const tipTreeOid = await ctx.gitRepo.getCommitTree(tipCommit);

      const safePoint = await ctx.gitRepo.recordSafePoint(ctx.ledger, {
        generation,
        name: 'init',
        kind: 'stage',
        commitOid: tipCommit,
        treeOid: tipTreeOid,
        unitCerts: [],
      });
      ctx.progress.onSafePointRecorded(safePoint.name, safePoint.kind);

      const output: Stage0Output = {
        safePointCommit: safePoint.commitOid,
        safePointTree: safePoint.treeOid,
        fingerprint: sourceIndex.fingerprint,
        obligationsSeeded: seededCount,
        ...(oracleBaselineDir !== undefined ? { oracleBaselineDir } : {}),
        ...(oracleBaselineRef !== undefined ? { oracleBaselineRef } : {}),
      };
      ctx.stage0 = output;
      await ctx.progress.writeSnapshot(ctx.stateDir);
      return output;
    },
  );
}
