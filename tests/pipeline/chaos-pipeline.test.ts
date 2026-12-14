/**
 * Slice 5 Full-Pipeline Chaos Suite (Stages 0-4).
 *
 * Extends Slice 1's fault-injection discipline across the entire AamfRuntime:
 *   1. Stage 3 crash after Git CAS before SQLite projection -> `runtime.resume()`
 *      reconciles receipts without re-running already-integrated tasks and leaves
 *      dirty/staged/untracked operator files untouched.
 *   2. Stage 3 rewind via `runtime.resume({ fromSafePoint: 'cut-1' })` while a
 *      delayed gen-0 worker AND an async `TargetIndexService` job from gen 0 try
 *      to commit/update -> both are cleanly fenced (`StaleGenerationError` /
 *      `discarded-stale`), spend history in `invocations` is preserved, and the
 *      resumed run converges cleanly to `safe/final`.
 *   3. Stage 3 `submitFacadeRepair` narrow ownership blocker recovery + unit-gate
 *      `resolver` recovery + bounded `maxSpeculativeLead` backpressure.
 *   4. Stage 4 `resolver` recovery re-running ALL affected build + lint + test +
 *      oracle gates on the resulting tree (rejecting a fix that passes oracle
 *      while breaking unit tests).
 *   5. Stage 4 optional `refactorer` polish pass re-verifying build + lint +
 *      tests + oracle on exact `finalTree` (positive & negative rejection), plus
 *      `differentially-verified` vs `synthesized-oracle-verified` vs
 *      `built-and-audited` assurance labeling.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  TargetIndexService,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SafePointRecord,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import {
  GitWorkspaceRepo,
  RunLedger,
  StaleGenerationError,
  type CostSummary,
} from '../../src/workspace/index.js';
import { AamfRuntime } from '../../src/pipeline/index.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'pipeline-tests', 'chaos-pipeline');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function gitIn(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Operator',
      GIT_AUTHOR_EMAIL: 'op@example.com',
      GIT_COMMITTER_NAME: 'Operator',
      GIT_COMMITTER_EMAIL: 'op@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
    encoding: 'utf-8',
  });
  return stdout.trim();
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Shared Test Harness ─────────────────────────────────────────────────────

interface FakeSourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
  readonly calls?: readonly string[];
}

function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly FakeSourceFileSpec[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(dbPath);
      try {
        wdb
          .prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)')
          .run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();

        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 120, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 12, ?, 1, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'scip_definition', 'baseline', 0)`,
        );

        const symByName = new Map<string, { id: number; fileId: number }>();
        for (const fs of fileSpecs) {
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid,
          );
          const symId = Number(
            insSym.run(fileId, fs.symbolName, `int ${fs.symbolName}(int x)`).lastInsertRowid,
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
      } finally {
        wdb.close();
      }

      const rdb = openReadOnly(dbPath, { consumer: 'chaos-pipeline-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, {
        branch: spec.source.branch,
        rootDir: sourceRoot,
      });
      rdb.close();

      const obligations = buildInitialObligations(spec, graph);
      return {
        dbPath,
        fingerprint: 'fp-chaos-v3',
        summary,
        graph,
        fileSccs: graph.fileSccs,
        obligations,
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

interface AgentHandlerContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
  readonly writableRoots?: readonly string[];
  readonly readableRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface AgentHandlerResponse {
  readonly json: Record<string, unknown>;
  readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
}

class MockBackendAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-agent',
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

function createMockSandbox(
  onAgent: (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>,
  onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      const start = Date.now();
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
          writableRoots: req.writableRoots,
          readableRoots: req.readableRoots,
          env: req.env,
        });
        const textContent = `Completed ${role}.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: res.usage ?? { inputTokens: 800, cachedTokens: 500, outputTokens: 150 },
          }),
          stderr: '',
          durationMs: Math.max(1, Date.now() - start),
          timedOut: false,
        };
      }

      if (onOfflineExec) {
        const custom = await onOfflineExec(req);
        if (custom) return custom;
      }

      if (req.command === 'capture-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) {
          return { exitCode: 1, stdout: '', stderr: 'missing AAMF_ORACLE_DIR', durationMs: 1, timedOut: false };
        }
        await mkdir(oracleDir, { recursive: true });
        await writeFile(join(oracleDir, 'golden.json'), JSON.stringify({ expected: 42 }), 'utf-8');
        return { exitCode: 0, stdout: 'captured golden baseline\n', stderr: '', durationMs: 2, timedOut: false };
      }

      if (req.command === 'verify-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) {
          return { exitCode: 1, stdout: '', stderr: 'missing AAMF_ORACLE_DIR', durationMs: 1, timedOut: false };
        }
        const golden = await readFile(join(oracleDir, 'golden.json'), 'utf-8');
        if (!golden.includes('42')) {
          return { exitCode: 1, stdout: '', stderr: 'golden mismatch', durationMs: 1, timedOut: false };
        }
        return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 2, timedOut: false };
      }

      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;\n',
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }

      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 2, timedOut: false };
    },
  };
}

function makeStandardAgentHandler(
  units: readonly CompilationUnitSpec[],
  overrides?: Partial<Record<AgentRole, (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>>>,
): (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse> {
  return async (req) => {
    const custom = overrides?.[req.role];
    if (custom) return custom(req);

    if (req.role === 'architect') {
      return {
        json: {
          status: 'completed',
          summary: 'Architecture proposal',
          outputFiles: [],
          units,
          patterns: '# Patterns\nIdiomatic target code.',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        },
      };
    }
    if (req.role === 'implementer') {
      const taskId = req.taskId!;
      const unitId = req.unitId!;
      // Extract owned target path from prompt (e.g. `crates/u1/src/m.rs`)
      const pathMatch = /`(crates\/[^`\s]+\.rs)`/.exec(req.prompt);
      const targetFile = pathMatch?.[1] ?? `crates/${unitId}/src/${taskId.replace(/[^a-zA-Z0-9]+/g, '_')}.rs`;
      const stem = targetFile.split('/').pop()!.replace(/\.rs$/, '');
      await writeTargetFile(
        req.cwd,
        targetFile,
        `pub fn ${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
      );
      return {
        json: {
          status: 'completed',
          summary: `Implemented ${taskId}`,
          taskId,
          implementedFiles: [targetFile],
          testFiles: [targetFile],
          dischargedPlaceholders: [],
        },
      };
    }
    if (req.role === 'auditor') {
      return {
        json: {
          status: 'completed',
          summary: 'Audit passed',
          outputFiles: [],
          passed: true,
          coverage: {
            checkedFiles: [req.unitId ? `crates/${req.unitId}/src/lib.rs` : 'Cargo.toml'],
            checkedSymbols: ['fn'],
          },
          findings: [],
        },
      };
    }
    if (req.role === 'e2e-tester') {
      await writeTargetFile(req.cwd, 'tests/e2e.rs', '#[test] fn e2e_ok() { assert!(true); }\n');
      return {
        json: {
          status: 'completed',
          summary: 'E2E tests added',
          suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: units.map((u) => u.id), scenarios: ['smoke'] }],
        },
      };
    }
    if (req.role === 'doc-writer') {
      await writeTargetFile(req.cwd, 'MIGRATION.md', '# Migration Report\n');
      return {
        json: {
          status: 'completed',
          summary: 'Docs added',
          documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
        },
      };
    }
    if (req.role === 'refactorer') {
      await writeTargetFile(req.cwd, 'POLISH.md', '# Idiomatic polish applied\n');
      return {
        json: {
          status: 'completed',
          summary: 'Idiomatic polish complete',
          refactoredFiles: ['POLISH.md'],
          improvements: ['Cleaned idioms'],
        },
      };
    }
    return {
      json: {
        status: 'completed',
        summary: 'Resolved issue',
        resolvedFindingIds: ['resolved-1'],
        unresolvedFindingIds: [],
        modifiedFiles: [],
      },
    };
  };
}

// ─── Chaos Tests ─────────────────────────────────────────────────────────────

describe('pipeline/chaos-pipeline (Slice 5 full Stages 0-4 chaos suite)', () => {
  it('1. Stage 3 crash after Git CAS before SQLite projection -> resume() reconciles without re-running integrated tasks & preserves operator checkout', async () => {
    const root = await makeTempDir('cas-crash');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return fn_a(x) + 2; }\n');

    // Dirty + staged + untracked operator checkout MUST stay 100% untouched
    await gitIn(targetDir, ['init', '--initial-branch=main']);
    await writeFile(join(targetDir, 'op.txt'), 'v1\n');
    await writeFile(join(targetDir, 'staged.txt'), 's1\n');
    await gitIn(targetDir, ['add', 'op.txt', 'staged.txt']);
    await gitIn(targetDir, ['commit', '-m', 'operator base']);
    await writeFile(join(targetDir, 'op.txt'), 'dirty-edit\n');
    await writeFile(join(targetDir, 'staged.txt'), 'staged-edit\n');
    await gitIn(targetDir, ['add', 'staged.txt']);
    await writeFile(join(targetDir, 'untracked.txt'), 'precious\n');

    const opHeadBefore = await gitIn(targetDir, ['rev-parse', 'HEAD']);
    const opStatusBefore = await gitIn(targetDir, ['status', '--porcelain']);
    const opIndexBefore = await readFile(join(targetDir, '.git', 'index'));

    const spec = parseMigrationSpec({
      projectName: 'chaos-cas',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 0 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/a.c', symbolName: 'fn_a' },
      { path: 'src/b.c', symbolName: 'fn_b', calls: ['fn_a'] },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit A', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'u2', name: 'Unit B', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: ['u1'] },
    ];

    const implCounts = new Map<string, number>();
    let crashedTaskId: string | undefined;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const taskId = req.taskId!;
        implCounts.set(taskId, (implCounts.get(taskId) ?? 0) + 1);
        const unitId = req.unitId!;
        const stem = req.prompt.includes('src/a.c') ? 'a' : 'b';
        const targetFile = `crates/${unitId}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn fn_${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::fn_${stem}(1), 2); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Implemented ${stem}`,
            taskId,
            implementedFiles: [targetFile],
            testFiles: [targetFile],
            dischargedPlaceholders: [],
          },
        };
      },
    });

    const crashingRuntime = new AamfRuntime(spec, {
      runId: 'run-chaos-cas',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
      faultInjector: {
        afterGitCas(ctx) {
          if (ctx.kind === 'unit-publish' && !crashedTaskId) {
            crashedTaskId = ctx.unitId;
            throw new Error(`CRASH_AFTER_GIT_CAS:${ctx.unitId}`);
          }
        },
      },
    });

    await expect(crashingRuntime.run()).rejects.toThrow(/CRASH_AFTER_GIT_CAS/);
    expect(crashedTaskId).toBeDefined();
    const crashedUnitTaskId = `${crashedTaskId!}-t01`;
    expect(implCounts.get(crashedUnitTaskId)).toBe(1);

    // Verify SQLite has NOT yet marked crashed unit's task integrated (pending intent still open)
    const ledgerMid = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledgerMid.getTask(crashedUnitTaskId)?.status).not.toBe('integrated');
      expect(ledgerMid.getPendingIntents().length).toBeGreaterThan(0);
    } finally {
      ledgerMid.close();
    }

    // Resume without fault injector -> reconciles Git receipt and skips re-running crashed unit!
    const resumedRuntime = new AamfRuntime(spec, {
      runId: 'run-chaos-cas',
      sandbox: createMockSandbox(handler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const resumed = await resumedRuntime.resume();
    expect(resumed.status).toBe('completed');
    expect(resumed.stage4?.assuranceLevel).toBe('differentially-verified');
    // Crucial invariant: crashed unit was reconciled from Git CAS receipt and NEVER re-executed!
    expect(implCounts.get(crashedUnitTaskId)).toBe(1);

    // Operator checkout remained 100% untouched across crash + resume
    expect(await gitIn(targetDir, ['rev-parse', 'HEAD'])).toBe(opHeadBefore);
    expect(await gitIn(targetDir, ['status', '--porcelain'])).toBe(opStatusBefore);
    expect((await readFile(join(targetDir, '.git', 'index'))).equals(opIndexBefore)).toBe(true);
    expect(await readFile(join(targetDir, 'untracked.txt'), 'utf-8')).toBe('precious\n');
  });

  it('2. Stage 3 rewind from cut-1 fences delayed gen-0 worker (StaleGenerationError) & async TargetIndexService job, preserves spend history, converges to safe/final', async () => {
    const root = await makeTempDir('rewind-fence');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x) * 2; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-rewind',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/core.c', symbolName: 'core_fn' },
      { path: 'src/app.c', symbolName: 'app_fn', calls: ['core_fn'] },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'u2', name: 'App', targetPath: 'crates/u2', sourceFiles: ['src/app.c'], dependsOn: ['u1'] },
    ];

    // Step 1: Complete generation 0 run so safe/cut-1 (u1) and safe/cut-2 (u1, u2) exist
    const baseHandler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const stem = req.prompt.includes('src/core.c') ? 'core' : 'app';
        const targetFile = `crates/${req.unitId!}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn ${stem}_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}_fn(1), 2); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Impl ${stem}`,
            taskId: req.taskId!,
            implementedFiles: [targetFile],
            testFiles: [targetFile],
            dischargedPlaceholders: [],
          },
        };
      },
    });

    const runtime0 = new AamfRuntime(spec, {
      runId: 'run-chaos-rewind',
      sandbox: createMockSandbox(baseHandler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
    const res0 = await runtime0.run();
    expect(res0.status).toBe('completed');
    expect(res0.generation).toBe(0);

    const costGen0 = (await runtime0.inspect('cost')) as CostSummary;
    expect(costGen0.invocations).toBeGreaterThan(0);
    expect(costGen0.costUsd).toBeGreaterThan(0);

    // Step 2: Start an async gen-0 TargetIndexService job that pauses mid-flight before swap,
    //         and capture a gen-0 parent commit for a delayed gen-0 worker promotion attempt.
    const repoSnap = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-chaos-rewind' });
    const gen0Tip = await repoSnap.getTipCommit();
    const gen0Tree = await repoSnap.getCommitTree(gen0Tip);

    const idxBuildStarted = deferred();
    const idxBuildRelease = deferred();
    const kbTargetPath = join(stateDir, 'kb-target-stale-test.db');
    const staleTargetIndex = new TargetIndexService({
      dbPath: kbTargetPath,
      targetRoot: targetDir,
      targetLanguage: 'rust',
      startMcpServer: false,
      getCurrentGeneration: () => {
        const l = new RunLedger(join(stateDir, 'run.db'));
        try {
          return l.getRunMeta()?.generation ?? 0;
        } finally {
          l.close();
        }
      },
      builderFactory: async (stagingPath) => ({
        async build() {
          await writeFile(stagingPath, 'stale-gen-0-index', 'utf-8');
          idxBuildStarted.resolve();
          await idxBuildRelease.promise;
        },
        async update() {},
      }),
    });

    const staleIndexPromise = staleTargetIndex.scheduleUpdate({
      generation: 0,
      commitOid: gen0Tip,
      changedFiles: ['crates/u2/src/app.rs'],
    });
    await idxBuildStarted.promise;

    // Step 3: Rewind to cut-1 (bumps generation 0 -> 1); during u2's gen-1 implementer,
    //         release the stale gen-0 TargetIndexService job AND attempt a stale gen-0 promote!
    let staleWorkerError: unknown;
    let staleIndexResult: Awaited<typeof staleIndexPromise> | undefined;
    let u1Gen1Calls = 0;
    let u2Gen1Calls = 0;

    const resumeHandler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        if (req.unitId === 'u1') u1Gen1Calls += 1;
        if (req.unitId === 'u2') {
          u2Gen1Calls += 1;
          // 1. Release delayed gen-0 TargetIndexService job -> must silently discard as stale
          idxBuildRelease.resolve();
          staleIndexResult = await staleIndexPromise;

          // 2. Attempt delayed gen-0 worker promotion -> must fail with StaleGenerationError
          const staleLedger = new RunLedger(join(stateDir, 'run.db'));
          try {
            await repoSnap.promote(staleLedger, {
              generation: 0,
              planHash: 'stale-plan',
              kind: 'task',
              taskId: req.taskId,
              unitId: 'u2',
              expectedParentCommit: gen0Tip,
              resultTreeOid: gen0Tree,
              subject: 'stale gen-0 commit',
            });
          } catch (err) {
            staleWorkerError = err;
          } finally {
            staleLedger.close();
          }
        }
        const stem = req.prompt.includes('src/core.c') ? 'core' : 'app';
        const targetFile = `crates/${req.unitId!}/src/${stem}.rs`;
        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn ${stem}_fn(x: i32) -> i32 { x + 2 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}_fn(1), 3); } }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Gen-1 impl ${stem}`,
            taskId: req.taskId!,
            implementedFiles: [targetFile],
            testFiles: [targetFile],
            dischargedPlaceholders: [],
          },
        };
      },
    });

    const runtime1 = new AamfRuntime(spec, {
      runId: 'run-chaos-rewind',
      sandbox: createMockSandbox(resumeHandler),
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
    const res1 = await runtime1.resume({ fromSafePoint: 'cut-1' });
    await staleTargetIndex.close();

    expect(res1.status).toBe('completed');
    expect(res1.generation).toBe(1);
    expect(res1.stage4?.assuranceLevel).toBe('differentially-verified');

    // u1 was already certified in cut-1 so it was NOT re-implemented; u2 re-ran in gen 1
    expect(u1Gen1Calls).toBe(0);
    expect(u2Gen1Calls).toBe(1);

    // Delayed gen-0 worker was fenced with StaleGenerationError
    expect(staleWorkerError).toBeInstanceOf(StaleGenerationError);

    // Delayed gen-0 TargetIndexService job was discarded as stale and never wrote live DB
    expect(staleIndexResult?.status).toBe('discarded-stale');
    expect(staleIndexResult?.advisoryOnly).toBe(true);
    expect(await access(kbTargetPath).then(() => true, () => false)).toBe(false);

    // Spend history in invocations is strictly preserved across rewind (gen-0 + gen-1)
    const costAfter = (await runtime1.inspect('cost')) as CostSummary;
    expect(costAfter.invocations).toBeGreaterThan(costGen0.invocations);
    expect(costAfter.costUsd).toBeGreaterThan(costGen0.costUsd);

    const safePoints = (await runtime1.inspect('safe-points')) as SafePointRecord[];
    expect(safePoints.some((sp) => sp.name === 'final' && sp.generation === 1)).toBe(true);
  });

  it('3. Stage 3 stateful unit-branch full ownership + unit-gate resolver recovery + concurrent unit safe cuts', async () => {
    const root = await makeTempDir('stage3-recovery');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a_fn(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int b_fn(int x) { return x + 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int c_fn(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-stage3-recovery',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          lint: 'mock-lint',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: 2,
        maxUnitRetries: 2,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/a.c', symbolName: 'a_fn' },
      { path: 'src/b.c', symbolName: 'b_fn' },
      { path: 'src/c.c', symbolName: 'c_fn' },
    ]);

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/b.c'], dependsOn: [] },
      { id: 'u3', name: 'U3', targetPath: 'crates/u3', sourceFiles: ['src/c.c'], dependsOn: [] },
    ];

    let unitResolverCalls = 0;
    let u1ImplAttempts = 0;
    let u2LintAttempts = 0;

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        const unitId = req.unitId!;
        const taskId = req.taskId!;
        if (unitId === 'u1') {
          u1ImplAttempts += 1;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/a.rs',
            'pub fn a_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::a_fn(1), 2); } }\n',
          );
          // Stateful unit branch grants full write ownership of crates/u1/** directly!
          await writeTargetFile(req.cwd, 'crates/u1/src/shared_facade.rs', 'pub const FACADE: i32 = 1;\n');
          return {
            json: {
              status: 'completed',
              summary: 'u1 impl with internal shared facade',
              taskId,
              implementedFiles: ['crates/u1/src/a.rs', 'crates/u1/src/shared_facade.rs'],
              testFiles: ['crates/u1/src/a.rs'],
              dischargedPlaceholders: [],
            },
          };
        }

        if (unitId === 'u2') {
          await writeTargetFile(
            req.cwd,
            'crates/u2/src/b.rs',
            'pub fn b_fn(x: i32) -> i32 { x + 2 }\n// NEEDS_UNIT_REPAIR\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::b_fn(1), 3); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'u2 impl',
              taskId,
              implementedFiles: ['crates/u2/src/b.rs'],
              testFiles: ['crates/u2/src/b.rs'],
              dischargedPlaceholders: [],
            },
          };
        }

        await writeTargetFile(
          req.cwd,
          'crates/u3/src/c.rs',
          'pub fn c_fn(x: i32) -> i32 { x + 3 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::c_fn(1), 4); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'u3 impl',
            taskId,
            implementedFiles: ['crates/u3/src/c.rs'],
            testFiles: ['crates/u3/src/c.rs'],
            dischargedPlaceholders: [],
          },
        };
      },
      resolver: async (req) => {
        unitResolverCalls += 1;
        await writeTargetFile(
          req.cwd,
          'crates/u2/src/b.rs',
          'pub fn b_fn(x: i32) -> i32 { x + 2 }\n// REPAIRED\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::b_fn(1), 3); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Fixed unit lint issue in u2',
            resolvedFindingIds: ['unit-lint-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u2/src/b.rs'],
          },
        };
      },
      auditor: async (req) => ({
        json: {
          status: 'completed',
          summary: 'Audit passed',
          outputFiles: [],
          passed: true,
          coverage: {
            checkedFiles: [req.unitId ? `crates/${req.unitId}/src/lib.rs` : 'Cargo.toml'],
            checkedSymbols: ['fn'],
          },
          findings: [],
        },
      }),
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      if (req.command.includes('mock-lint')) {
        const bPath = join(req.cwd, 'crates/u2/src/b.rs');
        const content = await readFile(bPath, 'utf-8').catch(() => '');
        if (content.includes('NEEDS_UNIT_REPAIR')) {
          u2LintAttempts += 1;
          return {
            exitCode: 1,
            stdout: '',
            stderr: 'error: strict dead-code lint failed on crates/u2/src/b.rs',
            durationMs: 2,
            timedOut: false,
          };
        }
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-chaos-stage3-recovery',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const res = await runtime.run();
    expect(res.status).toBe('completed');
    // u1 authored shared_facade.rs on its stateful unit branch in 1 attempt with zero artificial ownership walls!
    expect(u1ImplAttempts).toBe(1);
    expect(u2LintAttempts).toBeGreaterThanOrEqual(1);
    expect(unitResolverCalls).toBe(1);
    expect(res.stage3?.certifiedUnits.map((c) => c.unitId).sort()).toEqual(['u1', 'u2', 'u3']);
    expect(res.stage3?.safeCuts).toHaveLength(3);
  });

  it('4. Stage 4 resolver recovery re-runs ALL build + lint + test + oracle gates and rejects a fix that breaks tests while passing oracle', async () => {
    const root = await makeTempDir('stage4-resolver');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/calc.c'), 'int calc(int x) { return x * 42; }\n');

    const spec = parseMigrationSpec({
      projectName: 'chaos-stage4-resolver',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 2 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/calc.c', symbolName: 'calc' },
    ]);
    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Calc', targetPath: 'crates/u1', sourceFiles: ['src/calc.c'], dependsOn: [] },
    ];

    let resolverAttempt = 0;
    const stage4GateLog: Array<{ cmd: string; state: string; passed: boolean }> = [];

    const handler = makeStandardAgentHandler(units, {
      implementer: async (req) => {
        // Passes unit tests (`TESTS_OK`) but fails whole-repo oracle (`ORACLE_BAD`)
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/calc.rs',
          '// TESTS_OK ORACLE_BAD\npub fn calc(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::calc(1), 1); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Implemented calc (initial)',
            taskId: req.taskId!,
            implementedFiles: ['crates/u1/src/calc.rs'],
            testFiles: ['crates/u1/src/calc.rs'],
            dischargedPlaceholders: [],
          },
        };
      },
      resolver: async (req) => {
        resolverAttempt += 1;
        if (resolverAttempt === 1) {
          // BAD FIX: makes oracle pass (`ORACLE_OK`) but BREAKS unit tests (`TESTS_BROKEN`)!
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/calc.rs',
            '// TESTS_BROKEN ORACLE_OK\npub fn calc(x: i32) -> i32 { x * 42 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Resolver attempt 1 (breaks tests)',
              resolvedFindingIds: ['oracle-1'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/calc.rs'],
            },
          };
        }
        // GOOD FIX: satisfies BOTH tests (`TESTS_OK`) AND oracle (`ORACLE_OK`)
        await writeTargetFile(
          req.cwd,
          'crates/u1/src/calc.rs',
          '// TESTS_OK ORACLE_OK\npub fn calc(x: i32) -> i32 { x * 42 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::calc(1), 42); } }\n',
        );
        return {
          json: {
            status: 'completed',
            summary: 'Resolver attempt 2 (all gates green)',
            resolvedFindingIds: ['oracle-1', 'test-1'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/u1/src/calc.rs'],
          },
        };
      },
    });

    const sandbox = createMockSandbox(handler, async (req) => {
      const calcPath = join(req.cwd, 'crates/u1/src/calc.rs');
      const content = await readFile(calcPath, 'utf-8').catch(() => '');
      const stateTag = content.includes('TESTS_BROKEN')
        ? 'TESTS_BROKEN+ORACLE_OK'
        : content.includes('ORACLE_OK')
          ? 'TESTS_OK+ORACLE_OK'
          : 'TESTS_OK+ORACLE_BAD';

      if (req.command === 'mock-build' || req.command === 'mock-lint') {
        stage4GateLog.push({ cmd: req.command, state: stateTag, passed: true });
        return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
      }
      if (req.command === 'mock-test') {
        const ok = !content.includes('TESTS_BROKEN');
        stage4GateLog.push({ cmd: 'mock-test', state: stateTag, passed: ok });
        return {
          exitCode: ok ? 0 : 1,
          stdout: ok
            ? 'running 2 tests\ntest result: ok. 2 passed; 0 failed; 0 ignored; 0 measured;\n'
            : 'running 2 tests\ntest result: FAILED. 1 passed; 1 failed;\n',
          stderr: ok ? '' : 'test calc::tests::ok FAILED',
          durationMs: 1,
          timedOut: false,
        };
      }
      if (req.command === 'verify-oracle') {
        const ok = content.includes('ORACLE_OK');
        stage4GateLog.push({ cmd: 'verify-oracle', state: stateTag, passed: ok });
        return {
          exitCode: ok ? 0 : 1,
          stdout: ok ? 'oracle match\n' : '',
          stderr: ok ? '' : 'oracle mismatch: expected 42, got 1',
          durationMs: 1,
          timedOut: false,
        };
      }
      return undefined;
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-chaos-stage4-resolver',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const res = await runtime.run();
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    // Resolver had to run TWICE because attempt 1's fix (ORACLE_OK + TESTS_BROKEN) was REJECTED!
    expect(resolverAttempt).toBe(2);

    // Verify the broken-test tree ran ALL 4 gates (build, lint, test, oracle) and failed test while passing oracle
    const brokenStateChecks = stage4GateLog.filter((g) => g.state === 'TESTS_BROKEN+ORACLE_OK');
    expect(brokenStateChecks.map((g) => g.cmd).sort()).toEqual([
      'mock-build',
      'mock-lint',
      'mock-test',
      'verify-oracle',
    ]);
    expect(brokenStateChecks.find((g) => g.cmd === 'verify-oracle')?.passed).toBe(true);
    expect(brokenStateChecks.find((g) => g.cmd === 'mock-test')?.passed).toBe(false);
  });

  it('5. Stage 4 optional refactorer polish re-verifies exact finalTree + assurance labels (differentially-verified, synthesized-oracle-verified, built-and-audited)', async () => {
    // 5a: Polish enabled + operator oracle -> differentially-verified on exact post-refactorer finalTree
    {
      const root = await makeTempDir('polish-diff');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/m.c'), 'int m(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-polish-diff',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: {
          stateDir,
          polish: { enabled: true },
          confinement: { enabled: false },
        },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'M', targetPath: 'crates/u1', sourceFiles: ['src/m.c'], dependsOn: [] },
      ];
      let refactorerCalls = 0;
      const postRefactorChecks: string[] = [];

      const handler = makeStandardAgentHandler(units, {
        refactorer: async (req) => {
          refactorerCalls += 1;
          await writeTargetFile(req.cwd, 'crates/u1/src/polished.rs', '// POLISHED_PASS\npub fn helper() -> i32 { 7 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Refactored idioms',
              refactoredFiles: ['crates/u1/src/polished.rs'],
              improvements: ['Extracted helper'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        const hasPolished = await access(join(req.cwd, 'crates/u1/src/polished.rs')).then(() => true, () => false);
        if (hasPolished) {
          postRefactorChecks.push(req.command);
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-polish-diff',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/m.c', symbolName: 'm' }]),
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(refactorerCalls).toBe(1);
      expect(res.stage4?.finalTree).not.toBe(res.stage4?.verifiedTree);
      expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
      // Build, lint, test, AND oracle all re-ran on the post-refactorer tree!
      expect(postRefactorChecks).toEqual(
        expect.arrayContaining(['mock-build', 'mock-lint', 'mock-test', 'verify-oracle']),
      );
    }

    // 5b: Synthesized oracle (captureCommand + synthesize: true, no operator verifyCommand) -> synthesized-oracle-verified
    {
      const root = await makeTempDir('synth-oracle');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const mutatedDir = join(root, 'mutated-target');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await mkdir(mutatedDir, { recursive: true });
      await writeFile(join(sourceDir, 'src/s.c'), 'int s(int x) { return x + 1; }\n');
      await writeFile(join(mutatedDir, 'BROKEN_MUTATION'), '1\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-synth-oracle',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: {
          captureCommand: 'capture-oracle',
          synthesize: true,
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'S', targetPath: 'crates/u1', sourceFiles: ['src/s.c'], dependsOn: [] },
      ];

      const sandbox = createMockSandbox(makeStandardAgentHandler(units), async (req) => {
        if (req.command === 'synth-verify') {
          const isMutated = await access(join(req.cwd, 'BROKEN_MUTATION')).then(() => true, () => false);
          return {
            exitCode: isMutated ? 1 : 0,
            stdout: isMutated ? '' : 'synthesized oracle passed\n',
            stderr: isMutated ? 'mutation detected and rejected' : '',
            durationMs: 2,
            timedOut: false,
          };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-synth-oracle',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/s.c', symbolName: 's' }]),
        synthesizedOracleConfig: {
          verifyCommand: 'synth-verify',
          mutatedTargetDir: mutatedDir,
          sourceCommitOid: 'src-sha-1234',
          capturedFromCommitOid: 'src-sha-1234',
        },
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(res.stage4?.assuranceLevel).toBe('synthesized-oracle-verified');
    }

    // 5c: No operator oracle & synthesize: false -> built-and-audited
    {
      const root = await makeTempDir('built-audited');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/b.c'), 'int b(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-built-audited',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'B', targetPath: 'crates/u1', sourceFiles: ['src/b.c'], dependsOn: [] },
      ];

      const runtime = new AamfRuntime(spec, {
        runId: 'run-built-audited',
        sandbox: createMockSandbox(makeStandardAgentHandler(units)),
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/b.c', symbolName: 'b' }]),
      });

      const res = await runtime.run();
      expect(res.status).toBe('completed');
      expect(res.stage4?.assuranceLevel).toBe('built-and-audited');
    }

    // 5d: Negative polish test: if refactorer breaks tests, Stage 4 MUST reject it
    {
      const root = await makeTempDir('polish-broken');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/p.c'), 'int p(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'chaos-polish-broken',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        verification: { auditMode: 'risk-gated', sampleRate: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: {
          stateDir,
          polish: { enabled: true },
          confinement: { enabled: false },
        },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'P', targetPath: 'crates/u1', sourceFiles: ['src/p.c'], dependsOn: [] },
      ];

      const handler = makeStandardAgentHandler(units, {
        refactorer: async (req) => {
          await writeTargetFile(req.cwd, 'crates/u1/src/REGRESSION', 'broken\n');
          return {
            json: {
              status: 'completed',
              summary: 'Introduced regression',
              refactoredFiles: ['crates/u1/src/REGRESSION'],
              improvements: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'mock-test') {
          const broken = await access(join(req.cwd, 'crates/u1/src/REGRESSION')).then(() => true, () => false);
          if (broken) {
            return { exitCode: 1, stdout: '', stderr: 'regression detected after refactorer', durationMs: 1, timedOut: false };
          }
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-polish-broken',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/p.c', symbolName: 'p' }]),
      });

      await expect(runtime.run()).rejects.toThrow(/post-refactorer verification failed/);
    }
  });

  it('6. Stage 4 iterative full-workspace convergence: full-workspace prompt, warm cache env, untruncated read-only log, open audit-debt, multi-round convergence, and fast stall detection', async () => {
    const { computeStage4FailureSignature } = await import('../../src/pipeline/index.js');

    const sigA = computeStage4FailureSignature([
      {
        gateName: 'verified-oracle',
        tier: 3,
        passed: false,
        treeOid: 'a'.repeat(40),
        durationMs: 5,
        findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'missing 88 symbols' }],
        evidence: { stderr: 'missing 88 symbols' },
      },
    ]);
    const sigB = computeStage4FailureSignature([
      {
        gateName: 'verified-oracle',
        tier: 3,
        passed: false,
        treeOid: 'b'.repeat(40),
        durationMs: 5,
        findings: [{ id: 'f1', severity: 'critical', category: 'oracle', message: 'missing 40 symbols' }],
        evidence: { stderr: 'missing 40 symbols' },
      },
    ]);
    expect(sigA.signature).not.toBe(sigB.signature);

    // 6a: Multi-round iterative convergence (>3 rounds) with:
    // - Open audit-debt fed into Stage 4 resolver prompt
    // - Untruncated verification log written in readOnlyDirs (NEVER committed into promoted Git tree!)
    // - Warm cache env (`CARGO_TARGET_DIR`) + `cacheDir` in `writableRoots`
    // - Round 1: emits ignored apiChangeRequest with 0 edits -> retry reminder on Round 2
    // - Round 2: returns partial `status: "failed"` WITH real edits -> preserved & promoted!
    // - Round 3: makes incremental progress (remaining symbols 2 -> 1) -> resets stall counter
    // - Round 4: fixes final symbol -> passes all cold gates + oracle!
    {
      const root = await makeTempDir('stage4-iterative-convergence');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-convergence',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1, maxStage4Rounds: 8 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];

      let stage4ResolverRound = 0;
      let sawFullWorkspaceContract = false;
      let sawOpenAuditDebtInPrompt = false;
      let sawWarmCacheEnvAndWritableDir = false;
      let sawStallReminderAfterApiReq = false;
      let untruncatedDiagLogPath: string | undefined;
      let untruncatedLogContent = '';

      const handler = makeStandardAgentHandler(units, {
        implementer: async (req) => {
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// STAGE4_MISSING=3\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'initial impl',
              taskId: req.taskId!,
              implementedFiles: ['crates/u1/src/core.rs'],
              testFiles: ['crates/u1/src/core.rs'],
              dischargedPlaceholders: [],
            },
          };
        },
        auditor: async (req) => {
          // Leave contested parity debt on Stage 3 unit gate so Stage 4 sees open audit-debt!
          if (req.unitId === 'u1') {
            return {
              json: {
                status: 'completed',
                summary: 'contested parity debt',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/u1/src/core.rs:edge_case',
                    severity: 'major',
                    category: 'parity',
                    message: 'edge case parity debt for stage4',
                    filePath: 'crates/u1/src/core.rs',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'stage4 cross-unit audit clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
            },
          };
        },
        resolver: async (req) => {
          // Stage 3 unit-gate audit resolver (scoped to u1)
          if (req.unitId === 'u1') {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=3\n// tuned\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'stage3 tuned',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/u1/src/core.rs:edge_case'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }

          // Stage 4 full-workspace resolver
          stage4ResolverRound += 1;
          if (
            req.prompt.includes('Stage 4 Full-Workspace Repair Contract')
            && req.prompt.includes('DO NOT emit `apiChangeRequest`')
          ) {
            sawFullWorkspaceContract = true;
          }
          if (
            req.prompt.includes('Open Audit-Debt Obligations')
            && req.prompt.includes('edge case parity debt for stage4')
          ) {
            sawOpenAuditDebtInPrompt = true;
          }
          const cacheDir = req.env?.['CARGO_TARGET_DIR'];
          if (cacheDir && req.writableRoots?.includes(cacheDir)) {
            sawWarmCacheEnvAndWritableDir = true;
          }
          const logMatch = /`([^`]+verification-output\.log)`/.exec(req.prompt);
          if (logMatch?.[1]) {
            untruncatedDiagLogPath = logMatch[1];
            const logDir = untruncatedDiagLogPath.slice(0, untruncatedDiagLogPath.lastIndexOf('/'));
            expect(req.readableRoots).toContain(logDir);
            expect(untruncatedDiagLogPath.startsWith(req.cwd)).toBe(false);
            if (stage4ResolverRound === 1) {
              untruncatedLogContent = await readFile(untruncatedDiagLogPath, 'utf-8');
            }
          }

          if (stage4ResolverRound === 1) {
            // Ignored apiChangeRequest with ZERO edits -> stall 1/2, should retry with reminder!
            return {
              json: {
                status: 'needs-review',
                summary: 'mistakenly emitted apiChangeRequest in stage4',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: [],
                apiChangeRequest: {
                  targetUnit: 'u1',
                  kind: 'additive',
                  reason: 'not allowed in stage4',
                  proposedApi: 'pub fn foo()',
                },
              },
            };
          }
          if (stage4ResolverRound === 2) {
            if (req.prompt.includes('Previous Round Stall Reminder')) {
              sawStallReminderAfterApiReq = true;
            }
            // Partial progress with status='failed' -> MUST still promote edits!
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=2\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'failed',
                summary: 'partial progress: 1 of 3 missing symbols fixed',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }
          if (stage4ResolverRound === 3) {
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/core.rs',
              '// STAGE4_MISSING=1\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
            );
            return {
              json: {
                status: 'completed',
                summary: 'incremental progress: 2 of 3 fixed',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['oracle'],
                modifiedFiles: ['crates/u1/src/core.rs'],
              },
            };
          }
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// STAGE4_MISSING=0\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 2); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'all missing symbols resolved',
              resolvedFindingIds: ['oracle'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const longTailMarker = 'UNTRUNCATED_SYMBOL_88_TAIL_MARKER';
      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/core.rs'), 'utf-8').catch(() => '');
          const m = /STAGE4_MISSING=(\d+)/.exec(content);
          const remaining = m ? Number(m[1]) : 0;
          if (remaining > 0) {
            const filler = 'x'.repeat(10_000);
            return {
              exitCode: 1,
              stdout: '',
              stderr: `oracle mismatch: ${remaining} missing symbols\n${filler}\n${longTailMarker}\n`,
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-convergence',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
      expect(stage4ResolverRound).toBe(4);
      expect(sawFullWorkspaceContract).toBe(true);
      expect(sawOpenAuditDebtInPrompt).toBe(true);
      expect(sawWarmCacheEnvAndWritableDir).toBe(true);
      expect(sawStallReminderAfterApiReq).toBe(true);
      expect(untruncatedLogContent).toContain(longTailMarker);

      // Scratch diagnostic file cleaned up AND never leaked into the promoted Git tree
      expect(untruncatedDiagLogPath).toBeDefined();
      expect(await access(untruncatedDiagLogPath!).then(() => true, () => false)).toBe(false);
      const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-stage4-convergence' });
      const entries = await gitRepo.readTreeEntries(res.stage4!.verifiedTree);
      expect([...entries.keys()].some((p) => p.includes('verification-output.log'))).toBe(false);
    }

    // 6b: Fast fail on 2 consecutive zero-progress stalled rounds (does NOT burn all 15 rounds!)
    {
      const root = await makeTempDir('stage4-stall-fast-fail');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-stall',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 15 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let stallResolverCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          stallResolverCalls += 1;
          return {
            json: {
              status: 'needs-review',
              summary: 'stalled with zero edits',
              resolvedFindingIds: [],
              unresolvedFindingIds: ['oracle'],
              modifiedFiles: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 1, stdout: '', stderr: 'permanent oracle failure', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-stall',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtime.run({ until: 'verified' })).rejects.toThrow(/Stage 4 convergence stalled/);
      expect(stallResolverCalls).toBe(2);
    }

    // 6c: Volatile path/PID/timestamp/duration normalization in computeStage4FailureSignature
    {
      const sigLease1 = computeStage4FailureSignature([
        {
          gateName: 'verified-oracle',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'oracle',
              message: 'error at /Users/dev/.aamf/worktrees/stage4-verify-verified-11111111/crates/capi/src/lib.rs:42 (pid 12345) at 2026-12-14T09:00:01.123Z finished in 1.42s',
            },
          ],
          evidence: {
            stderr: 'Compiling in /tmp/run-aaa/worktrees/stage4-verify-verified-11111111/crates/capi/src/lib.rs pid=12345 Duration 2.34s 09:00:01.123',
            stdout: 'Elapsed: 540ms',
          },
        },
      ]);
      const sigLease2 = computeStage4FailureSignature([
        {
          gateName: 'verified-oracle',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 99,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'oracle',
              message: 'error at /Users/ci/.aamf/worktrees/stage4-verify-verified-99999999/crates/capi/src/lib.rs:42 (pid 67890) at 2026-12-14T10:15:59.999Z finished in 4.88s',
            },
          ],
          evidence: {
            stderr: 'Compiling in /tmp/run-zzz/worktrees/stage4-verify-verified-99999999/crates/capi/src/lib.rs pid=67890 Duration 9.01s 10:15:59.999',
            stdout: 'Elapsed: 12ms',
          },
        },
      ]);
      expect(sigLease1.signature).toBe(sigLease2.signature);
    }

    // 6d: Multi-step cross-crate repairs where 3 consecutive tree-changing rounds see the EXACT same
    // oracle failure signature MUST NOT falsely abort as stalled (succeeds on round 4!), while
    // explicit `maxFinalRetries: 0` honors 0 retries (1 verification attempt, 0 resolver calls).
    {
      const root = await makeTempDir('stage4-multistep-same-sig');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-multistep',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 10 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let multiStepCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          multiStepCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            `// STEP=${multiStepCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n`,
          );
          return {
            json: {
              status: 'completed',
              summary: `multi-step edit ${multiStepCalls}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/core.rs'), 'utf-8').catch(() => '');
          // Identical oracle error across steps 0, 1, 2, 3 (3 tree-changing edits); passes on step 4!
          if (!content.includes('STEP=4')) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'undefined symbol: capi_export_fn',
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-multistep',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(multiStepCalls).toBe(4);

      // And 4 consecutive tree-changing rounds with the EXACT same failure signature DO abort as stalled!
      const rootStall = await makeTempDir('stage4-multistep-stall');
      const sourceDirS = join(rootStall, 'source');
      const targetDirS = join(rootStall, 'target');
      const stateDirS = join(rootStall, 'state');
      await mkdir(join(sourceDirS, 'src'), { recursive: true });
      await writeFile(join(sourceDirS, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const specS = parseMigrationSpec({
        projectName: 'stage4-multistep-stall',
        source: { path: sourceDirS, language: 'c' },
        target: {
          outputPath: targetDirS,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 10 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir: stateDirS, confinement: { enabled: false } },
      });
      let unchangedEditCalls = 0;
      const runtimeS = new AamfRuntime(specS, {
        runId: 'run-stage4-multistep-stall',
        sandbox: createMockSandbox(
          makeStandardAgentHandler(units, {
            resolver: async (req) => {
              unchangedEditCalls += 1;
              await writeTargetFile(
                req.cwd,
                'crates/u1/src/core.rs',
                `// UNCHANGED_SIG_EDIT=${unchangedEditCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n`,
              );
              return {
                json: {
                  status: 'completed',
                  summary: `edit ${unchangedEditCalls}`,
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/u1/src/core.rs'],
                },
              };
            },
          }),
          async (req) => {
            if (req.command === 'verify-oracle') {
              return { exitCode: 1, stdout: '', stderr: 'permanent link error: capi_export_fn', durationMs: 1, timedOut: false };
            }
            return undefined;
          },
        ),
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDirS, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtimeS.run({ until: 'verified' })).rejects.toThrow(
        /Stage 4 convergence stalled after 4 consecutive edit round\(s\)/,
      );
      expect(unchangedEditCalls).toBe(4);
    }

    // 6e: Explicit `maxFinalRetries: 0` (without `maxStage4Rounds`) runs 1 verification attempt & 0 resolver calls;
    // also verifies synthesized oracle failure writes stdout + stderr into diagnostic log!
    {
      const root = await makeTempDir('stage4-zero-retries');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-zero-retries',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxFinalRetries: 0 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let zeroRetryResolverCalls = 0;

      const handler = makeStandardAgentHandler(units, {
        resolver: async () => {
          zeroRetryResolverCalls += 1;
          return {
            json: {
              status: 'completed',
              summary: 'should not be called',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: [],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 1, stdout: '', stderr: 'oracle fail', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-zero-retries',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
      });

      await expect(runtime.run({ until: 'verified' })).rejects.toThrow(/failed after 1 attempt\(s\)/);
      expect(zeroRetryResolverCalls).toBe(0);
    }

    // 6f: Synthesized oracle failure includes stdout & stderr in evidence so untruncated log captures them
    {
      const root = await makeTempDir('stage4-synth-oracle-streams');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      const mutatedDir = join(root, 'mutated');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await mkdir(mutatedDir, { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

      const spec = parseMigrationSpec({
        projectName: 'stage4-synth-streams',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test' },
        },
        oracle: { captureCommand: 'capture-oracle', synthesize: true },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxStage4Rounds: 3 },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
      });

      const units: CompilationUnitSpec[] = [
        { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
      ];
      let synthFixed = false;
      let diagLogText = '';

      const handler = makeStandardAgentHandler(units, {
        resolver: async (req) => {
          const logMatch = /`([^`]+verification-output\.log)`/.exec(req.prompt);
          if (logMatch?.[1]) {
            diagLogText = await readFile(logMatch[1], 'utf-8');
          }
          synthFixed = true;
          await writeTargetFile(
            req.cwd,
            'crates/u1/src/core.rs',
            '// SYNTH_FIXED\npub fn core_fn(x: i32) -> i32 { x }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::core_fn(1), 1); } }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'fixed synth oracle',
              resolvedFindingIds: ['synthesized-oracle:exec-failed'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/core.rs'],
            },
          };
        },
      });

      const sandbox = createMockSandbox(handler, async (req) => {
        if (req.command === 'synth-verify') {
          if (req.cwd === sourceDir) {
            return { exitCode: 0, stdout: 'source ok\n', stderr: '', durationMs: 1, timedOut: false };
          }
          // Mutated target must fail for synthesized oracle validation to pass
          if (req.cwd === mutatedDir) {
            return { exitCode: 1, stdout: '', stderr: 'mutation caught\n', durationMs: 1, timedOut: false };
          }
          if (!synthFixed) {
            return {
              exitCode: 1,
              stdout: 'SYNTH_ORACLE_STDOUT_DETAIL\n',
              stderr: 'SYNTH_ORACLE_STDERR_DETAIL\n',
              durationMs: 1,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'synth ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      });

      const runtime = new AamfRuntime(spec, {
        runId: 'run-stage4-synth-streams',
        sandbox,
        backend: new MockBackendAdapter(),
        sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/core.c', symbolName: 'core_fn' }]),
        synthesizedOracleConfig: {
          verifyCommand: 'synth-verify',
          mutatedTargetDir: mutatedDir,
          sourceCommitOid: 'src-sha-1234',
          capturedFromCommitOid: 'src-sha-1234',
        },
      });

      const res = await runtime.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(diagLogText).toContain('SYNTH_ORACLE_STDOUT_DETAIL');
      expect(diagLogText).toContain('SYNTH_ORACLE_STDERR_DETAIL');
    }
  });
});
