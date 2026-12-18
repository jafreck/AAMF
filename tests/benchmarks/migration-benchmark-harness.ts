/**
 * Deterministic in-memory Migration Quality Benchmark Harness.
 *
 * Runs replay-backed end-to-end migrations across representative corpus shapes
 * using `createKeyedFakeWorkspace()` + virtual memory filesystem so full quality
 * metrics run reliably in milliseconds on every `npm test` / CI run.
 */

import { randomUUID } from 'node:crypto';
import { inspectDeferredAuditFixtureFiles } from '../helpers/deferred-audit-fixture.js';
import { makeApiEvolutionFixtureAudit } from '../helpers/source-parity-fixtures.js';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import { AamfRuntime, type RuntimeRunResult } from '../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type ApiChangeRequest,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';
import { isMemoryPath, newMemoryWorkspaceRoot } from '../helpers/memory-workspace-fs.js';
import { writeVitestTestReport } from '../helpers/test-reports.js';
import { writeWorkspaceFile as writeTargetFile } from '../helpers/test-resources.js';

export interface BenchmarkSourceFile {
  readonly path: string;
  readonly symbolName: string;
  readonly calls?: readonly string[];
  readonly estimatedLines?: number;
}

export interface MigrationBenchmarkMetrics {
  readonly scenarioId: string;
  readonly parityPassed: boolean;
  readonly completed: boolean;
  readonly acceptedTasks: number;
  readonly totalInvocations: number;
  readonly invocationsPerAcceptedTask: number;
  readonly repairAmplification: number;
  readonly verificationOverheadMs: number;
  readonly wallTimeMs: number;
  readonly recoveryOverheadInvocations: number;
  readonly migratedLines: number;
  readonly costUsd: number;
  readonly costPerMigratedLine: number;
  readonly wideUnitsExecuted: number;
  readonly apiEvolutionsExecuted: number;
}

export interface BenchmarkScenarioSpec {
  readonly id: string;
  readonly files: readonly BenchmarkSourceFile[];
  readonly units: readonly CompilationUnitSpec[];
  readonly concurrency?: number;
  readonly wideUnit?: {
    readonly minParallelWidth: number;
    readonly minEstimatedLines: number;
    readonly zeroSpineMinEstimatedLines?: number;
  };
  readonly apiEvolution?: {
    readonly requesterUnitId: string;
    readonly request: ApiChangeRequest;
    readonly upstreamAddedExport: string;
  };
  readonly injectCrashOnUnit?: string;
}

export interface BenchmarkScenarioOutcome {
  readonly metrics: MigrationBenchmarkMetrics;
  readonly result: RuntimeRunResult;
}

function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly BenchmarkSourceFile[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
      try {
        wdb
          .prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)')
          .run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();

        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, ?, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, ?, ?, 1, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 4, 'direct', 'scip_definition', 'baseline', 0)`,
        );

        const symByName = new Map<string, { id: number; fileId: number }>();
        for (const fs of fileSpecs) {
          const lines = Math.max(8, fs.estimatedLines ?? 24);
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language[0], lines * 32).lastInsertRowid,
          );
          const symId = Number(
            insSym.run(fileId, fs.symbolName, lines, `fn ${fs.symbolName}(x: number): number`).lastInsertRowid,
          );
          symByName.set(fs.symbolName, { id: symId, fileId });
        }
        for (const fs of fileSpecs) {
          const caller = symByName.get(fs.symbolName)!;
          for (const calleeName of fs.calls ?? []) {
            const callee = symByName.get(calleeName);
            if (callee) {
              insCall.run(caller.id, caller.fileId, callee.id, calleeName);
            }
          }
        }

        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, {
          branch: spec.source.branch,
          rootDir: sourceRoot,
        });
        const obligations = buildInitialObligations(spec, graph);
        return {
          dbPath,
          fingerprint: `fp-bench-${fileSpecs.length}`,
          summary,
          graph,
          fileSccs: graph.fileSccs,
          obligations,
          moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl: '',
          close: async () => undefined,
        };
      } finally {
        wdb.close();
      }
    },
  };
}

class QualityBenchmarkBackend implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'quality-bench-agent',
      args: [req.role, req.taskId ?? '', req.unitId ?? '', String(req.attempt ?? 1)],
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
    };
  }

  parseOutput(stdout: string, stderr: string, exitCode: number): BackendParsedOutput {
    if (exitCode !== 0) {
      return {
        success: false,
        textContent: stdout,
        usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
        error: stderr || `exit ${exitCode}`,
      };
    }
    const parsed = JSON.parse(stdout) as {
      textContent: string;
      usage: { inputTokens: number; cachedTokens: number; outputTokens: number };
    };
    return {
      success: true,
      textContent: parsed.textContent,
      usage: parsed.usage,
    };
  }
}

interface AgentCallContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
  readonly readableRoots?: readonly string[];
}

function extractAssignedFiles(prompt: string, unit: CompilationUnitSpec): string[] {
  // Prefer files explicitly listed under Owned/Target paths in the task prompt so parallel wide-unit leaves stay strictly within ownership
  const ownedSection = /##\s*(?:Owned|Assigned|Target)[^\n]*\n([\s\S]*?)(?:\n##\s|$)/i.exec(prompt)?.[1] ?? prompt;
  const matches = [...ownedSection.matchAll(/`(packages\/[^`\s]+\.ts)`/g)]
    .map((m) => m[1]!)
    .filter((p) => p.startsWith(`${unit.targetPath}/`) && !p.endsWith('/spine.ts') && !p.endsWith('/index.ts'));
  if (matches.length > 0) return [matches[0]!];
  const fallback = [...prompt.matchAll(/`(packages\/[^`\s]+\.ts)`/g)]
    .map((m) => m[1]!)
    .filter((p) => p.startsWith(`${unit.targetPath}/`) && !p.endsWith('/spine.ts') && !p.endsWith('/index.ts'));
  if (fallback.length > 0) return [fallback[0]!];
  const stem = unit.sourceFiles[0]?.split('/').pop()?.replace(/\.[^.]+$/, '') ?? unit.id;
  return [`${unit.targetPath}/src/${stem}.ts`];
}

function roundMetric(value: number, decimals = 6): number {
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
}

function buildScenarioHandler(
  scenario: BenchmarkScenarioSpec,
  state: {
    apiRequestIssued: boolean;
    apiEvolutionApplied: boolean;
    crashTriggered: boolean;
    wideLifecycleSeen: Set<string>;
  },
) {
  return async (ctx: AgentCallContext): Promise<{
    readonly json: Record<string, unknown>;
    readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
  }> => {
    if (ctx.role === 'architect') {
      return {
        json: {
          status: 'completed',
          summary: `Architecture plan for ${scenario.id}`,
          outputFiles: [],
          units: scenario.units,
          patterns: '# TypeScript Patterns\nPure deterministic ESM modules.',
          boundaryContracts: [],
          risks: [],
        },
        usage: { inputTokens: 1500, cachedTokens: 600, outputTokens: 250 },
      };
    }

    if (ctx.role === 'implementer') {
      if (
        scenario.injectCrashOnUnit
        && ctx.unitId === scenario.injectCrashOnUnit
        && !state.crashTriggered
      ) {
        state.crashTriggered = true;
        throw new Error(`Injected benchmark crash on unit ${ctx.unitId}`);
      }

      if (ctx.taskId?.startsWith('spine:') || ctx.taskId?.startsWith('integrate:')) {
        state.wideLifecycleSeen.add(ctx.taskId);
      }

      const unit = scenario.units.find((u) => u.id === ctx.unitId) ?? scenario.units[0]!;

      // Cross-unit API evolution trigger on first attempt of requester unit
      if (
        scenario.apiEvolution
        && ctx.unitId === scenario.apiEvolution.requesterUnitId
        && !state.apiRequestIssued
      ) {
        state.apiRequestIssued = true;
        return {
          json: {
            status: 'completed',
            summary: `Requesting additive upstream API on ${scenario.apiEvolution.request.targetUnit}`,
            taskId: ctx.taskId ?? `task:${unit.id}:1`,
            apiChangeRequest: scenario.apiEvolution.request,
          },
          usage: { inputTokens: 1000, cachedTokens: 700, outputTokens: 150 },
        };
      }

      const targetFiles = extractAssignedFiles(ctx.prompt, unit);
      const written: string[] = [];

      if (ctx.taskId?.startsWith('spine:')) {
        const spineFile = `${unit.targetPath}/src/spine.ts`;
        await writeTargetFile(ctx.cwd, spineFile, `export interface ${unit.id.replace(/[^a-zA-Z0-9]/g, '_')}Spine { readonly version: number; }\n`);
        written.push(spineFile);
      } else if (ctx.taskId?.startsWith('integrate:')) {
        const idxFile = `${unit.targetPath}/src/index.ts`;
        const exports = scenario.files
          .filter((f) => unit.sourceFiles.includes(f.path))
          .map((f) => {
            const stem = f.path.split('/').pop()!.replace(/\.[^.]+$/, '');
            return `export * from './${stem}.js';`;
          });
        await writeTargetFile(ctx.cwd, idxFile, `${exports.join('\n')}\n`);
        written.push(idxFile);
      } else {
        for (const rel of targetFiles) {
          const stem = rel.split('/').pop()!.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_]/g, '_');
          await writeTargetFile(
            ctx.cwd,
            rel,
            `export function fn_${stem}(x: number): number {\n  return x + ${stem.length};\n}\nexport const test_${stem} = fn_${stem}(1) > 1;\n`,
          );
          written.push(rel);
        }
      }

      return {
        json: {
          status: 'completed',
          summary: `Implemented ${ctx.taskId ?? unit.id}`,
          taskId: ctx.taskId ?? `task:${unit.id}:1`,
        },
        usage: { inputTokens: 1200, cachedTokens: 900, outputTokens: 180 },
      };
    }

    if (ctx.role === 'resolver') {
      const targetUnitId = scenario.apiEvolution?.request.targetUnit ?? ctx.unitId ?? scenario.units[0]!.id;
      const targetUnit = scenario.units.find((u) => u.id === targetUnitId) ?? scenario.units[0]!;
      const rel = `${targetUnit.targetPath}/src/evolved.ts`;
      const exportName = scenario.apiEvolution?.upstreamAddedExport ?? 'evolvedHelper';
      await writeTargetFile(
        ctx.cwd,
        rel,
        `export function ${exportName}(x: number): number {\n  return x * 3;\n}\n`,
      );
      if (scenario.apiEvolution && targetUnitId === scenario.apiEvolution.request.targetUnit) {
        state.apiEvolutionApplied = true;
      }
      return {
        json: {
          status: 'completed',
          summary: `Applied evolution / resolution in ${targetUnit.id}`,
          outputFiles: [rel],
          resolvedFindingIds: [],
          unresolvedFindingIds: [],
        },
        usage: { inputTokens: 1400, cachedTokens: 950, outputTokens: 200 },
      };
    }

    if (ctx.role === 'auditor') {
      const usage = { inputTokens: 1100, cachedTokens: 850, outputTokens: 120 };
      if (scenario.apiEvolution) {
        const upstream = scenario.units.find((unit) => unit.id === scenario.apiEvolution?.request.targetUnit)!;
        const exportName = scenario.apiEvolution.upstreamAddedExport;
        const parity = await makeApiEvolutionFixtureAudit(ctx, {
          [`${upstream.targetPath}/src/evolved.ts`]: `export function ${exportName}(x: number): number {\n  return x * 3;\n}`,
        });
        if (parity) return { json: parity, usage };
      }
      const scopedUnits = ctx.unitId
        ? scenario.units.filter((u) => u.id === ctx.unitId)
        : scenario.units;
      const checkedFiles = scopedUnits.flatMap((u) => [
        `${u.targetPath}/src/index.ts`,
        ...u.sourceFiles.map((sf) => {
          const stem = sf.split('/').pop()!.replace(/\.[^.]+$/, '');
          return `${u.targetPath}/src/${stem}.ts`;
        }),
      ]);
      const checkedSymbols = scenario.files
        .filter((f) => scopedUnits.some((u) => u.sourceFiles.includes(f.path)))
        .map((f) => f.symbolName);
      return {
        json: {
          status: 'completed',
          summary: 'Parity verified',
          outputFiles: [],
          coverage: {
            checkedFiles: checkedFiles.length > 0 ? checkedFiles : ['packages/core/src/index.ts'],
            checkedSymbols: checkedSymbols.length > 0 ? checkedSymbols : ['main'],
          },
          findings: [],
        },
        usage,
      };
    }

    if (ctx.role === 'e2e-tester') {
      await writeTargetFile(ctx.cwd, 'tests/e2e.test.ts', 'export const e2ePassed = true;\n');
      return {
        json: {
          status: 'completed',
          summary: 'Added E2E verification suite',
          outputFiles: ['tests/e2e.test.ts'],
        },
        usage: { inputTokens: 1000, cachedTokens: 700, outputTokens: 140 },
      };
    }

    if (ctx.role === 'doc-writer') {
      await writeTargetFile(ctx.cwd, 'README.md', `# ${scenario.id}\nMigrated deterministically.\n`);
      return {
        json: {
          status: 'completed',
          summary: 'Generated README',
          outputFiles: ['README.md'],
        },
        usage: { inputTokens: 900, cachedTokens: 650, outputTokens: 120 },
      };
    }

    return { json: { status: 'completed', summary: 'ok' } };
  };
}

function createBenchmarkSandbox(
  onAgent: (ctx: AgentCallContext) => Promise<{
    readonly json: Record<string, unknown>;
    readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
  }>,
  metricsAccumulator: { verificationOverheadMs: number },
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      const start = performance.now();
      if (req.profile === 'online-agent' && req.command === 'quality-bench-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
          readableRoots: req.readableRoots,
        });
        const output = await inspectDeferredAuditFixtureFiles(role, req, res.json);
        const textContent = `Done.\n\n\`\`\`aamf-json\n${JSON.stringify(output, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: res.usage ?? { inputTokens: 1200, cachedTokens: 800, outputTokens: 180 },
          }),
          stderr: '',
          durationMs: Math.max(1, Math.round(performance.now() - start)),
          timedOut: false,
        };
      }

      if (req.command === 'capture-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) return { exitCode: 1, stdout: '', stderr: 'missing oracle dir', durationMs: 1, timedOut: false };
        await mkdir(oracleDir, { recursive: true });
        await writeFile(join(oracleDir, 'golden.json'), JSON.stringify({ ok: true }), 'utf-8');
        const elapsed = Math.max(1, Math.round(performance.now() - start));
        metricsAccumulator.verificationOverheadMs += elapsed;
        return { exitCode: 0, stdout: 'captured\n', stderr: '', durationMs: elapsed, timedOut: false };
      }

      if (req.command === 'verify-oracle') {
        const elapsed = Math.max(1, Math.round(performance.now() - start));
        metricsAccumulator.verificationOverheadMs += elapsed;
        return { exitCode: 0, stdout: 'oracle parity ok\n', stderr: '', durationMs: elapsed, timedOut: false };
      }

      if (req.command.includes('mock-test')) {
        await writeVitestTestReport(req.env?.['AAMF_TEST_REPORT_DIR'], 6);
        const elapsed = Math.max(1, Math.round(performance.now() - start));
        metricsAccumulator.verificationOverheadMs += elapsed;
        return { exitCode: 0, stdout: '', stderr: '', durationMs: elapsed, timedOut: false };
      }

      const elapsed = Math.max(1, Math.round(performance.now() - start));
      metricsAccumulator.verificationOverheadMs += elapsed;
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: elapsed, timedOut: false };
    },
  };
}

function collectMetricsFromLedger(
  scenario: BenchmarkScenarioSpec,
  stateDir: string,
  result: RuntimeRunResult,
  wallTimeMs: number,
  verificationOverheadMs: number,
  recoveryOverheadInvocations: number,
  wideUnitsExecuted: number,
  apiEvolutionsExecuted: number,
): MigrationBenchmarkMetrics {
  const ledger = new RunLedger(join(stateDir, 'run.db'));
  try {
    const invocations = ledger.listInvocations();
    const tasks = ledger.listTasks();
    const acceptedTasks = tasks.filter((t) => t.status === 'integrated').length;
    const totalInvocations = invocations.length;
    const repairCalls = invocations.filter(
      (inv) => inv.role === 'resolver' || inv.attempt > 1,
    ).length;
    const costUsd = invocations.reduce((sum, inv) => sum + inv.costUsd, 0);
    const migratedLines = scenario.files.reduce(
      (sum, f) => sum + Math.max(8, f.estimatedLines ?? 24),
      0,
    );
    const denomTasks = Math.max(1, acceptedTasks);
    const denomLines = Math.max(1, migratedLines);

    return {
      scenarioId: scenario.id,
      parityPassed:
        result.status === 'completed'
        && (result.stage5?.assuranceLevel === 'differentially-verified'
          || result.stage5?.assuranceLevel === 'built-and-audited'),
      completed: result.status === 'completed',
      acceptedTasks,
      totalInvocations,
      invocationsPerAcceptedTask: roundMetric(totalInvocations / denomTasks, 4),
      repairAmplification: roundMetric(repairCalls / denomTasks, 4),
      verificationOverheadMs,
      wallTimeMs,
      recoveryOverheadInvocations,
      migratedLines,
      costUsd: roundMetric(costUsd, 6),
      costPerMigratedLine: roundMetric(costUsd / denomLines, 6),
      wideUnitsExecuted,
      apiEvolutionsExecuted,
    };
  } finally {
    ledger.close();
  }
}

export async function runMigrationBenchmarkScenario(
  scenario: BenchmarkScenarioSpec,
): Promise<BenchmarkScenarioOutcome> {
  const scratchRoot = newMemoryWorkspaceRoot();
  const root = join(scratchRoot, `bench-${scenario.id}-${randomUUID().slice(0, 8)}`);
  const sourceDir = join(root, 'source');
  const targetDir = join(root, 'target');
  const stateDir = join(root, 'state');
  const fakeWs = createKeyedFakeWorkspace();

  try {
    await mkdir(sourceDir, { recursive: true });
    for (const file of scenario.files) {
      const lines = Math.max(8, file.estimatedLines ?? 24);
      const body = [
        `def ${file.symbolName}(x):`,
        ...Array.from({ length: Math.max(1, lines - 2) }, (_, idx) => `    # line ${idx + 1}`),
        '    return x + 1',
      ].join('\n');
      await writeTargetFile(sourceDir, file.path, `${body}\n`);
    }

    const spec = parseMigrationSpec({
      projectName: `bench-${scenario.id}`,
      source: { path: sourceDir, language: 'python' },
      target: {
        outputPath: targetDir,
        language: 'typescript',
        commands: {
          build: 'mock-build',
          lint: 'mock-lint',
          test: 'mock-test',
          unitBuild: 'mock-build {unit}',
          unitTest: 'mock-test {unit}',
        },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: {
        sampleRate: 0,
        maxTaskRetries: 2,
        maxUnitRetries: 2,
      },
      agents: { runtime: 'replay', concurrency: scenario.concurrency ?? 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        ...(scenario.wideUnit ? { wideUnit: scenario.wideUnit } : {}),
      },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, scenario.files);
    const state = {
      apiRequestIssued: false,
      apiEvolutionApplied: false,
      crashTriggered: false,
      wideLifecycleSeen: new Set<string>(),
    };
    const perfAcc = { verificationOverheadMs: 0 };
    const startMs = performance.now();

    const makeRuntime = () =>
      new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `bench-${scenario.id}`,
        sourceIndexService,
        backend: new QualityBenchmarkBackend(),
        sandbox: createBenchmarkSandbox(buildScenarioHandler(scenario, state), perfAcc),
      });

    let result: RuntimeRunResult;
    if (scenario.injectCrashOnUnit) {
      let crashed = false;
      try {
        await makeRuntime().run();
      } catch {
        crashed = true;
      }
      if (!crashed) {
        throw new Error(`Expected injected crash on unit ${scenario.injectCrashOnUnit}`);
      }
      result = await makeRuntime().resume();
    } else {
      result = await makeRuntime().run();
    }

    const wallTimeMs = Math.max(1, Math.round(performance.now() - startMs));
    const wideUnitIds = new Set(
      [...state.wideLifecycleSeen].map((id) => id.slice(id.indexOf(':') + 1)),
    );
    const metrics = collectMetricsFromLedger(
      scenario,
      stateDir,
      result,
      wallTimeMs,
      perfAcc.verificationOverheadMs,
      0,
      wideUnitIds.size,
      state.apiEvolutionApplied ? 1 : 0,
    );

    return { metrics, result };
  } finally {
    fakeWs.clear();
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runCrashRecoveryBenchmarkScenario(
  baseScenario: Omit<BenchmarkScenarioSpec, 'injectCrashOnUnit'>,
  crashUnitId: string,
): Promise<{
  readonly baseline: MigrationBenchmarkMetrics;
  readonly recovered: MigrationBenchmarkMetrics;
}> {
  const baselineOutcome = await runMigrationBenchmarkScenario({
    ...baseScenario,
    id: `${baseScenario.id}-baseline`,
  });
  const crashOutcome = await runMigrationBenchmarkScenario({
    ...baseScenario,
    id: baseScenario.id,
    injectCrashOnUnit: crashUnitId,
  });

  // Extra invocations caused by mid-run crash + resume compared against uninterrupted reference
  const extraInvocations = Math.max(
    0,
    crashOutcome.metrics.totalInvocations - baselineOutcome.metrics.totalInvocations,
  );
  // Note: the 1 failing crashed attempt itself is expected; overhead above already-integrated tasks is measured directly.
  const recovered: MigrationBenchmarkMetrics = {
    ...crashOutcome.metrics,
    recoveryOverheadInvocations: extraInvocations,
  };
  return { baseline: baselineOutcome.metrics, recovered };
}
