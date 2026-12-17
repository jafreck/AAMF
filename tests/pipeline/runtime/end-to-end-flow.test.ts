import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildCodebaseSummary,
  openDb,
  openReadOnly,
} from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SafePointRecord,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../../src/spec/index.js';
import { GitWorkspaceRepo, RunLedger, type CostSummary } from '../../../src/workspace/index.js';
import {
  AamfRuntime,
  type OverviewInspectResult,
} from '../../../src/pipeline/index.js';

const execFileAsync = promisify(execFile);
const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'end-to-end');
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

afterAll(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Fake SourceIndexService ─────────────────────────────────────────────────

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
        wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(spec.source.branch, 0);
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
          const fileId = Number(insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid);
          const symId = Number(insSym.run(fileId, fs.symbolName, `int ${fs.symbolName}(int x)`).lastInsertRowid);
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

      const rdb = openReadOnly(dbPath, { consumer: 'e2e-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, { branch: spec.source.branch, rootDir: sourceRoot });
      rdb.close();

      const obligations = buildInitialObligations(spec, graph);
      return {
        dbPath,
        fingerprint: 'fp-fake-v3',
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

// ─── Programmable Mock Backend & Sandbox ─────────────────────────────────────

interface AgentHandlerContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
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
      args: [
        req.role,
        req.taskId ?? '',
        req.unitId ?? '',
        String(req.attempt ?? 1),
      ],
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
  options?: {
    readonly onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>;
  },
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
        });
        const textContent = `Completed ${role}.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json, null, 2)}\n\`\`\`\n`;
        const payload = JSON.stringify({
          textContent,
          usage: res.usage ?? { inputTokens: 1000, cachedTokens: 600, outputTokens: 200 },
        });
        return {
          exitCode: 0,
          stdout: payload,
          stderr: '',
          durationMs: Math.max(1, Date.now() - start),
          timedOut: false,
        };
      }

      if (options?.onOfflineExec) {
        const custom = await options.onOfflineExec(req);
        if (custom) return custom;
      }

      // Deterministic offline verification commands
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
        return { exitCode: 0, stdout: 'oracle verified ok\n', stderr: '', durationMs: 2, timedOut: false };
      }

      if (req.command.includes('mock-test')) {
        return {
          exitCode: 0,
          stdout: 'running 4 tests\ntest result: ok. 4 passed; 0 failed; 0 ignored; 0 measured;\n',
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }

      // mock-build / mock-lint
      return {
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        durationMs: 2,
        timedOut: false,
      };
    },
  };
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

// ─── End-to-End Pipeline Tests ───────────────────────────────────────────────

describe('pipeline/end-to-end-flow (5-stage AAMF v2 runtime)', () => {
  it('runs Stage 0 -> Stage 1 (with repair) -> Stage 2 -> Stage 3 (interleaved safe/cut-1 exclusion) -> Stage 4 -> safe/final + inspect()', async () => {
    const root = await makeTempDir('full-e2e');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/alpha.c'), 'int alpha(int x) { return x + 1; }\n');
    await writeFile(join(sourceDir, 'src/beta.c'), 'int beta(int x) { return x * 2; }\n');
    await writeFile(join(sourceDir, 'src/gamma.c'), 'int gamma(int x) { return x + 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'e2e-full',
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
      oracle: {
        captureCommand: 'capture-oracle',
        verifyCommand: 'verify-oracle',
      },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
      },
      agents: {
        runtime: 'replay',
        concurrency: 3,
      },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
      },
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/alpha.c', symbolName: 'alpha' },
      { path: 'src/beta.c', symbolName: 'beta' },
      { path: 'src/gamma.c', symbolName: 'gamma' },
    ]);

    // Synchronization latch so u2's first task (beta) lands on integration BEFORE u1's unit gate certifies,
    // proving safe/cut-1 deterministically replays ONLY u1 and excludes uncertified u2 bytes!
    let resolveBetaLanded!: () => void;
    const betaLanded = new Promise<void>((res) => { resolveBetaLanded = res; });
    let resolveU1CutReady!: () => void;
    const u1CutReady = new Promise<void>((res) => { resolveU1CutReady = res; });

    let architectCalls = 0;

    const unitsValid: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Unit Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
      { id: 'u2', name: 'Unit BetaGamma', targetPath: 'crates/u2', sourceFiles: ['src/beta.c', 'src/gamma.c'], dependsOn: [] },
    ];

    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        architectCalls += 1;
        if (architectCalls === 1) {
          // Intentionally omit src/gamma.c to exercise Stage 1 deterministic repair loop!
          return {
            json: {
              status: 'completed',
              summary: 'Initial incomplete proposal',
              outputFiles: [],
              units: [
                { id: 'u1', name: 'Unit Alpha', targetPath: 'crates/u1', sourceFiles: ['src/alpha.c'], dependsOn: [] },
                { id: 'u2', name: 'Unit Beta', targetPath: 'crates/u2', sourceFiles: ['src/beta.c'], dependsOn: [] },
              ],
              patterns: '# Patterns\nUse Result.',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        // Verify repairPromptSummary was fed back on attempt 2
        expect(req.prompt).toContain('uncovered-source-file');
        expect(req.prompt).toContain('src/gamma.c');
        return {
          json: {
            status: 'completed',
            summary: 'Repaired 2-unit proposal',
            outputFiles: [],
            units: unitsValid,
            patterns: '# Patterns\nUse Result and checked arithmetic.',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        };
      }

      if (req.role === 'implementer') {
        const taskId = req.taskId!;
        const unitId = req.unitId!;
        const isAlpha = req.prompt.includes('src/alpha.c');
        const isBeta = req.prompt.includes('src/beta.c');
        const stem = isAlpha ? 'alpha' : isBeta ? 'beta' : 'gamma';
        const targetFile = `crates/${unitId}/src/${stem}.rs`;

        if (!isAlpha && !isBeta) {
          // Hold gamma (second task of u2) until u1's unit gate has run!
          await u1CutReady;
        }

        await writeTargetFile(
          req.cwd,
          targetFile,
          `pub fn ${stem}(x: i32) -> i32 { x + 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::${stem}(1), 2); } }\n`,
        );

        if (isBeta) {
          // Release beta shortly after writing so it integrates before u1's unit gate
          setTimeout(() => resolveBetaLanded(), 10);
        }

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
      }

      if (req.role === 'auditor') {
        if (req.unitId === 'u1') {
          // Wait until u2's beta task has landed on integrationTip so u1's certification
          // triggers safe/cut-1 deterministic replay excluding uncertified u2 bytes!
          await betaLanded;
          setTimeout(() => resolveU1CutReady(), 50);
        }
        return {
          json: {
            status: 'completed',
            summary: 'Audit passed',
            outputFiles: [],
            passed: true,
            coverage: {
              checkedFiles: [req.unitId ? `crates/${req.unitId}/src/lib.rs` : 'Cargo.toml'],
              checkedSymbols: ['alpha'],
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
            summary: 'Added E2E suite',
            suites: [{ name: 'e2e', filePath: 'tests/e2e.rs', coveredUnits: ['u1', 'u2'], scenarios: ['smoke'] }],
          },
        };
      }

      if (req.role === 'doc-writer') {
        await writeTargetFile(req.cwd, 'MIGRATION.md', '# Migrated Project\n');
        return {
          json: {
            status: 'completed',
            summary: 'Wrote migration docs',
            documents: [{ path: 'MIGRATION.md', kind: 'migration-notes', title: 'Migration Notes' }],
          },
        };
      }

      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-e2e-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    const res = await runtime.run();
    const progressHtml = await readFile(join(stateDir, 'progress.html'), 'utf-8');
    expect(progressHtml).toContain('e2e-full');
    expect(progressHtml).toContain('State Legend');
    expect(res.status).toBe('completed');
    expect(architectCalls).toBe(2);
    expect(res.stage1?.repairRounds).toBe(1);
    expect(res.stage1?.charterMd).toBeTruthy();
    expect(res.stage2?.plan.units.length).toBe(2);
    expect(res.stage3?.certifiedUnits.map((c) => c.unitId).sort()).toEqual(['u1', 'u2']);
    expect(res.stage3?.safeCuts).toEqual(['cut-1', 'cut-2']);
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');

    // Verify safe/cut-1 contains u1's alpha.rs and ZERO uncertified bytes from u2's beta.rs!
    const safePoints = (await runtime.inspect('safe-points')) as SafePointRecord[];
    const cut1 = safePoints.find((sp) => sp.name === 'cut-1');
    const cut2 = safePoints.find((sp) => sp.name === 'cut-2');
    expect(cut1).toBeDefined();
    expect(cut2).toBeDefined();
    expect(cut1!.unitCerts.map((c) => c.unitId)).toEqual(['u1']);
    expect(cut2!.unitCerts.map((c) => c.unitId).sort()).toEqual(['u1', 'u2']);

    const gitRepo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-e2e-1' });
    const cut1Entries = await gitRepo.readTreeEntries(cut1!.treeOid);
    expect(cut1Entries.has('crates/u1/src/alpha.rs')).toBe(true);
    expect(cut1Entries.has('crates/u2/src/beta.rs')).toBe(false);
    expect(cut1Entries.has('crates/u2/src/gamma.rs')).toBe(false);

    const cut2Entries = await gitRepo.readTreeEntries(cut2!.treeOid);
    expect(cut2Entries.has('crates/u1/src/alpha.rs')).toBe(true);
    expect(cut2Entries.has('crates/u2/src/beta.rs')).toBe(true);
    expect(cut2Entries.has('crates/u2/src/gamma.rs')).toBe(true);

    // Verify all 7 read-only inspect views
    const overview = (await runtime.inspect('overview')) as OverviewInspectResult;
    expect(overview.certifiedUnitsCount).toBe(2);
    expect(overview.integratedTasksCount).toBe(3);
    expect(overview.obligationsOpen).toBe(0);
    expect((await runtime.inspect('units'))).toHaveLength(2);
    expect((await runtime.inspect('tasks'))).toHaveLength(3);
    expect((await runtime.inspect('obligations'))).toHaveLength(3);
    const cost = (await runtime.inspect('cost')) as CostSummary;
    expect(cost.invocations).toBeGreaterThanOrEqual(8);
    expect(cost.cachedTokens).toBeGreaterThan(0);
    expect(await runtime.inspect('failures')).toBeDefined();

    // Verify Stage 5 report artifacts were written with final 'completed' status (not 'running')
    const reportMd = await readFile(res.stage5!.reportMarkdownPath, 'utf-8');
    const reportJson = JSON.parse(await readFile(res.stage5!.reportJsonPath, 'utf-8')) as { status: string };
    expect(reportJson.status).toBe('completed');
    expect(res.stage5!.report.status).toBe('completed');
    expect(reportMd).toContain('`differentially-verified`');
    expect(reportMd).toContain('status: `completed`');
    expect(reportMd).not.toContain('status: `running`');

    // Verify unified SQLite telemetry: sessions, spans across stages 0..4, gate duration/session,
    // invocation startedAt/sessionId, and WIP task completion flags
    const telemetryLedger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const sessions = telemetryLedger.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0]).toMatchObject({
        command: 'run',
        exitStatus: 'completed',
        generation: 0,
      });
      expect(sessions[0]?.endedAt).toBeDefined();
      const sid = sessions[0]!.sessionId;

      const spans = telemetryLedger.listSpans({ sessionId: sid });
      expect(spans.length).toBeGreaterThan(10);
      expect(spans.every((s) => s.status === 'ok' && s.durationMs !== undefined)).toBe(true);
      const spanKinds = new Set(spans.map((s) => s.kind));
      for (const expectedKind of [
        'stage',
        'stage0-index',
        'stage0-oracle',
        'stage1-architect',
        'stage2-scaffold',
        'stage2-build',
        'unit',
        'task',
        'unit-gate-det',
        'unit-gate-audit',
        'unit-audit-shard',
        'stage4-round',
        'stage4-verify',
        'stage5-round',
        'stage5-audit',
        'stage5-e2e',
        'stage5-docs',
      ]) {
        expect(spanKinds.has(expectedKind)).toBe(true);
      }

      const gateResults = telemetryLedger.listGateResults();
      expect(gateResults.length).toBeGreaterThan(0);
      expect(gateResults.every((g) => g.sessionId === sid && g.durationMs >= 0)).toBe(true);

      const invocations = telemetryLedger.listInvocations();
      expect(invocations).toHaveLength(cost.invocations);
      expect(invocations.every((i) => i.sessionId === sid && Boolean(i.startedAt))).toBe(true);
      expect(telemetryLedger.getFailures().unsettledInvocations).toEqual([]);
      expect(telemetryLedger.getTokenBudgetUsage().totalTokens).toBe(cost.inputTokens + cost.outputTokens);

      const tasks = telemetryLedger.listTasks();
      expect(tasks).toHaveLength(3);
      expect(tasks.every((t) => t.status === 'integrated' && t.wipCompleted === false)).toBe(true);
      expect(spanKinds.has('unit-publish')).toBe(true);
    } finally {
      telemetryLedger.close();
    }
  });

  it('auto-skips contract-designer for trivial single-unit acyclic plans in Stage 2', async () => {
    const root = await makeTempDir('trivial-skip');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/only.c'), 'int only_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'e2e-trivial',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'mock-lint',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const rolesInvoked: string[] = [];
    const sandbox = createMockSandbox(async (req) => {
      rolesInvoked.push(req.role);
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: 'Single unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/only.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        };
      }
      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-trivial-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/only.c', symbolName: 'only_fn' }]),
    });

    const res = await runtime.run({ until: 'skeleton' });
    expect(res.status).toBe('stopped');
    expect(res.stoppedAt).toBe('skeleton');
    expect(res.stopReason).toBe('Stopped cleanly at --until skeleton');
    expect(rolesInvoked).toEqual(['architect']);
    expect(res.stage2?.plan.units.map((u) => u.id)).toEqual(['core']);
    expect(res.stage3).toBeUndefined();
    const overview = (await runtime.inspect('overview')) as OverviewInspectResult;
    expect(overview.meta?.status).toBe('stopped');
  });

  it('supports --until plan, --until skeleton, resume(), and resume({ fromSafePoint: "skeleton" }) preserving spend history', async () => {
    const root = await makeTempDir('boundaries-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'e2e-resume',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'mock-lint',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let architectCalls = 0;
    let implementerCalls = 0;

    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        architectCalls += 1;
        return {
          json: {
            status: 'completed',
            summary: 'Plan',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        };
      }
      if (req.role === 'implementer') {
        implementerCalls += 1;
        await writeTargetFile(req.cwd, 'crates/core/src/a.rs', `pub fn a(x: i32) -> i32 { x + ${implementerCalls} }\n`);
        return {
          json: {
            status: 'completed',
            summary: 'Implemented a',
            taskId: req.taskId!,
            implementedFiles: ['crates/core/src/a.rs'],
            testFiles: [],
            dischargedPlaceholders: [],
          },
        };
      }
      if (req.role === 'auditor') {
        return {
          json: {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/a.rs'], checkedSymbols: ['a'] },
            findings: [],
          },
        };
      }
      if (req.role === 'e2e-tester') {
        return { json: { status: 'completed', summary: 'ok', suites: [] } };
      }
      if (req.role === 'doc-writer') {
        return { json: { status: 'completed', summary: 'ok', documents: [] } };
      }
      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-resume-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [{ path: 'src/a.c', symbolName: 'a' }]),
    });

    // 1. Stop at --until plan
    const rPlan = await runtime.run({ until: 'plan' });
    expect(rPlan.stage1).toBeDefined();
    expect(rPlan.stage2).toBeUndefined();
    expect(architectCalls).toBe(1);

    // 2. Resume to --until skeleton (architect must NOT re-run!)
    const rSkel = await runtime.resume({ until: 'skeleton' });
    expect(rSkel.stage2).toBeDefined();
    expect(rSkel.stage3).toBeUndefined();
    expect(architectCalls).toBe(1);

    // 3. Resume to completion
    const rFinal = await runtime.resume();
    expect(rFinal.stage5?.assuranceLevel).toBe('built-and-audited');
    expect(implementerCalls).toBe(1);

    const costBefore = (await runtime.inspect('cost')) as CostSummary;
    const overviewBefore = (await runtime.inspect('overview')) as OverviewInspectResult;

    // Verify progress.json and progress.md preserved ALL prior invocations, tokens, cost,
    // safe points, startedAt, and certified units across the two resume() restarts!
    const progressAfterResume = JSON.parse(
      await readFile(join(stateDir, 'progress.json'), 'utf-8'),
    ) as {
      startedAt: string;
      invocations: number;
      inputTokens: number;
      cachedTokens: number;
      outputTokens: number;
      costUsd: number;
      safePoints: Array<{ name: string; kind: string; recordedAt: string }>;
      unitsCertified: number;
      tasksCompleted: number;
    };
    const progressMdAfterResume = await readFile(join(stateDir, 'progress.md'), 'utf-8');
    expect(progressAfterResume.startedAt).toBe(overviewBefore.meta!.createdAt);
    expect(progressAfterResume.invocations).toBe(costBefore.invocations);
    expect(progressAfterResume.inputTokens).toBe(costBefore.inputTokens);
    expect(progressAfterResume.cachedTokens).toBe(costBefore.cachedTokens);
    expect(progressAfterResume.outputTokens).toBe(costBefore.outputTokens);
    expect(progressAfterResume.costUsd).toBeCloseTo(costBefore.costUsd, 6);
    expect(progressAfterResume.unitsCertified).toBe(1);
    expect(progressAfterResume.tasksCompleted).toBeGreaterThanOrEqual(1);
    expect(progressAfterResume.safePoints.map((sp) => sp.name)).toEqual(
      expect.arrayContaining(['init', 'plan', 'skeleton', 'cut-1', 'verified', 'final']),
    );
    expect(progressMdAfterResume).toContain(`(${costBefore.invocations} invocations)`);
    expect(progressMdAfterResume).toContain('`init`');
    expect(progressMdAfterResume).toContain('`plan`');
    expect(progressMdAfterResume).toContain('`skeleton`');

    // 4. Rewind to skeleton safe point -> generation bumps 0 -> 1, spend preserved without double-counting!
    const rRewound = await runtime.resume({ fromSafePoint: 'skeleton' });
    expect(rRewound.generation).toBe(1);
    expect(implementerCalls).toBe(2);
    expect(architectCalls).toBe(1);

    const costAfter = (await runtime.inspect('cost')) as CostSummary;
    expect(costAfter.invocations).toBeGreaterThan(costBefore.invocations);
    expect(costAfter.costUsd).toBeGreaterThan(costBefore.costUsd);

    const progressAfterRewind = JSON.parse(
      await readFile(join(stateDir, 'progress.json'), 'utf-8'),
    ) as {
      startedAt: string;
      invocations: number;
      inputTokens: number;
      cachedTokens: number;
      outputTokens: number;
      costUsd: number;
      safePoints: Array<{ name: string }>;
    };
    expect(progressAfterRewind.startedAt).toBe(overviewBefore.meta!.createdAt);
    expect(progressAfterRewind.invocations).toBe(costAfter.invocations);
    expect(progressAfterRewind.inputTokens).toBe(costAfter.inputTokens);
    expect(progressAfterRewind.cachedTokens).toBe(costAfter.cachedTokens);
    expect(progressAfterRewind.outputTokens).toBe(costAfter.outputTokens);
    expect(progressAfterRewind.costUsd).toBeCloseTo(costAfter.costUsd, 6);
    expect(progressAfterRewind.safePoints.map((sp) => sp.name)).toEqual(
      expect.arrayContaining(['init', 'plan', 'skeleton', 'verified', 'final']),
    );
  });

  it('surgically retries a task invalidating transitive dependents while preserving independent tasks, and adopts explicit operator commits', async () => {
    const root = await makeTempDir('retry-adopt');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/base.c'), 'int base_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/dep.c'), 'int dep_fn(int x) { return base_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/indep.c'), 'int indep_fn(int x) { return x + 9; }\n');

    const spec = parseMigrationSpec({
      projectName: 'e2e-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'mock-lint',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      policy: { prohibitedDependencies: ['banned-crate'] },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const implementerPrompts: Record<string, string[]> = {};
    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: '3 units',
            outputFiles: [],
            units: [
              { id: 'u-base', name: 'Base', targetPath: 'crates/u-base', sourceFiles: ['src/base.c'], dependsOn: [] },
              { id: 'u-dep', name: 'Dep', targetPath: 'crates/u-dep', sourceFiles: ['src/dep.c'], dependsOn: ['u-base'] },
              { id: 'u-indep', name: 'Indep', targetPath: 'crates/u-indep', sourceFiles: ['src/indep.c'], dependsOn: [] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
        };
      }
      if (req.role === 'implementer') {
        const taskId = req.taskId!;
        (implementerPrompts[taskId] ??= []).push(req.prompt);
        const unitId = req.unitId!;
        const stem = unitId === 'u-base' ? 'base' : unitId === 'u-dep' ? 'dep' : 'indep';
        await writeTargetFile(req.cwd, `crates/${unitId}/src/${stem}.rs`, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n`);
        return {
          json: {
            status: 'completed',
            summary: `ok ${stem}`,
            taskId,
            implementedFiles: [`crates/${unitId}/src/${stem}.rs`],
            testFiles: [],
            dischargedPlaceholders: [],
          },
        };
      }
      if (req.role === 'auditor') {
        return {
          json: {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['base_fn'] },
            findings: [],
          },
        };
      }
      if (req.role === 'e2e-tester') return { json: { status: 'completed', summary: 'ok', suites: [] } };
      if (req.role === 'doc-writer') return { json: { status: 'completed', summary: 'ok', documents: [] } };
      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      runId: 'run-retry-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/base.c', symbolName: 'base_fn' },
        { path: 'src/dep.c', symbolName: 'dep_fn', calls: ['base_fn'] },
        { path: 'src/indep.c', symbolName: 'indep_fn' },
      ]),
    });

    const runRes = await runtime.run();
    expect(runRes.status).toBe('completed');

    const tasks = runRes.stage2!.plan.tasks;
    const baseTask = tasks.find((t) => t.unitId === 'u-base')!;
    const depTask = tasks.find((t) => t.unitId === 'u-dep')!;
    const indepTask = tasks.find((t) => t.unitId === 'u-indep')!;

    // Surgical retry of baseTask must invalidate baseTask + dependent depTask, while preserving indepTask!
    const retryRes = await runtime.retry(baseTask.id, {
      guidance: 'Use saturating_add for safety',
    });
    expect(retryRes.status).toBe('completed');
    if (retryRes.status === 'completed') {
      expect(retryRes.invalidatedTaskIds).toContain(baseTask.id);
      expect(retryRes.invalidatedTaskIds).toContain(depTask.id);
      expect(retryRes.invalidatedTaskIds).not.toContain(indepTask.id);
      expect(retryRes.preservedTaskIds).toContain(indepTask.id);
      expect(retryRes.generation).toBe(1);
    }
    expect(implementerPrompts[baseTask.id]!.at(-1)).toContain('Use saturating_add for safety');

    // Adopt an explicit operator commit while dirty operator files exist untouched in targetDir!
    await writeFile(join(targetDir, 'DIRTY_OPERATOR_NOTE.txt'), 'do not sweep me\n');
    await writeFile(join(targetDir, 'HOTFIX.md'), 'operator hotfix content\n');
    await gitIn(targetDir, ['add', 'HOTFIX.md']);
    await gitIn(targetDir, ['commit', '-m', 'operator hotfix']);
    const hotfixSha = await gitIn(targetDir, ['rev-parse', 'HEAD']);

    const adopted = await runtime.adopt(hotfixSha, {
      message: 'Adopt operator hotfix',
      safePointName: 'adopted-hotfix',
    });
    expect(adopted.safePoint.kind).toBe('adopted');
    expect(adopted.safePoint.name).toBe('adopted-hotfix');
    expect(adopted.authoredDelta.added).toContain('HOTFIX.md');
    expect(adopted.authoredDelta.added).not.toContain('DIRTY_OPERATOR_NOTE.txt');

    // Adopt also updates progress.json with the new safe point while preserving cumulative spend
    const costAfterAdopt = (await runtime.inspect('cost')) as CostSummary;
    const progressAfterAdopt = JSON.parse(
      await readFile(join(stateDir, 'progress.json'), 'utf-8'),
    ) as {
      invocations: number;
      costUsd: number;
      safePoints: Array<{ name: string }>;
    };
    expect(progressAfterAdopt.invocations).toBe(costAfterAdopt.invocations);
    expect(progressAfterAdopt.costUsd).toBeCloseTo(costAfterAdopt.costUsd, 6);
    expect(progressAfterAdopt.safePoints.map((sp) => sp.name)).toContain('adopted-hotfix');

    // Verify dirty operator file remained untouched on disk
    expect(await readFile(join(targetDir, 'DIRTY_OPERATOR_NOTE.txt'), 'utf-8')).toBe('do not sweep me\n');

    // Reject an adopt patch introducing a prohibited dependency (fail closed)
    const badPatch = [
      'diff --git a/crates/u-bad/Cargo.toml b/crates/u-bad/Cargo.toml',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/crates/u-bad/Cargo.toml',
      '@@ -0,0 +1,5 @@',
      '+[package]',
      '+name = "u-bad"',
      '+version = "0.1.0"',
      '+[dependencies]',
      '+banned-crate = "1.0"',
      '',
    ].join('\n');
    await expect(runtime.adopt(badPatch, { safePointName: 'bad-adopt' })).rejects.toThrow(
      /Adopt rejected/i,
    );
  });

  it('preserves cumulative tokens, cost, safe points, certified units, and WIP tasks in progress.json across mid-Stage-3 crash + resume', async () => {
    const root = await makeTempDir('stage3-crash-resume-progress');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b1.c'), 'int fn_b1(int x) { return fn_a(x) + 1; }\n');
    await writeFile(join(sourceDir, 'src/b2.c'), 'int fn_b2(int x) { return fn_b1(x) + 2; }\n');

    const spec = parseMigrationSpec({
      projectName: 'e2e-stage3-progress',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'mock-lint',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let failSecondTaskInB = true;
    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: '2 units',
            outputFiles: [],
            units: [
              { id: 'u-a', name: 'Unit A', targetPath: 'crates/u-a', sourceFiles: ['src/a.c'], dependsOn: [] },
              { id: 'u-b', name: 'Unit B', targetPath: 'crates/u-b', sourceFiles: ['src/b1.c', 'src/b2.c'], dependsOn: ['u-a'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          },
          usage: { inputTokens: 1000, cachedTokens: 400, outputTokens: 200 },
        };
      }
      if (req.role === 'implementer') {
        if (req.unitId === 'u-b' && req.prompt.includes('src/b2.c') && failSecondTaskInB) {
          throw new Error('simulated mid-unit crash on b2');
        }
        if (req.unitId === 'u-a') {
          await writeTargetFile(req.cwd, 'crates/u-a/src/a.rs', 'pub fn fn_a(x: i32) -> i32 { x }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Implemented a',
              taskId: req.taskId!,
              implementedFiles: ['crates/u-a/src/a.rs'],
              testFiles: [],
              dischargedPlaceholders: [],
            },
            usage: { inputTokens: 2000, cachedTokens: 1500, outputTokens: 300 },
          };
        }
        const implementedFiles: string[] = [];
        if (req.prompt.includes('src/b1.c')) {
          await writeTargetFile(req.cwd, 'crates/u-b/src/b1.rs', 'pub fn fn_b1(x: i32) -> i32 { x + 1 }\n');
          implementedFiles.push('crates/u-b/src/b1.rs');
        }
        if (req.prompt.includes('src/b2.c')) {
          await writeTargetFile(req.cwd, 'crates/u-b/src/b2.rs', 'pub fn fn_b2(x: i32) -> i32 { x + 2 }\n');
          implementedFiles.push('crates/u-b/src/b2.rs');
        }
        return {
          json: {
            status: 'completed',
            summary: `Implemented ${req.taskId}`,
            taskId: req.taskId!,
            implementedFiles,
            testFiles: [],
            dischargedPlaceholders: [],
          },
          usage: { inputTokens: 2000, cachedTokens: 1500, outputTokens: 300 },
        };
      }
      if (req.role === 'auditor') {
        return {
          json: {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: {
              checkedFiles: ['crates/u-a/src/a.rs', 'crates/u-b/src/b1.rs', 'crates/u-b/src/b2.rs'],
              checkedSymbols: ['fn_a', 'fn_b1', 'fn_b2'],
            },
            findings: [],
          },
          usage: { inputTokens: 800, cachedTokens: 600, outputTokens: 100 },
        };
      }
      if (req.role === 'e2e-tester') {
        return {
          json: { status: 'completed', summary: 'ok', suites: [] },
          usage: { inputTokens: 600, cachedTokens: 300, outputTokens: 100 },
        };
      }
      if (req.role === 'doc-writer') {
        return {
          json: { status: 'completed', summary: 'ok', documents: [] },
          usage: { inputTokens: 500, cachedTokens: 250, outputTokens: 100 },
        };
      }
      return { json: { status: 'completed', summary: 'ok' } };
    });

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: 'src/a.c', symbolName: 'fn_a' },
      { path: 'src/b1.c', symbolName: 'fn_b1', calls: ['fn_a'] },
      { path: 'src/b2.c', symbolName: 'fn_b2', calls: ['fn_b1'] },
    ]);

    const runtime1 = new AamfRuntime(spec, {
      runId: 'run-stage3-progress-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });

    // Run until u-a is certified and u-b crashes after completing b1 (saved in WIP ref)
    await expect(runtime1.run()).rejects.toThrow(/simulated mid-unit crash on b2/);

    const preResumeCost = (await runtime1.inspect('cost')) as CostSummary;
    const preResumeOverview = (await runtime1.inspect('overview')) as OverviewInspectResult;
    expect(preResumeCost.invocations).toBeGreaterThanOrEqual(3);
    expect(preResumeOverview.certifiedUnitsCount).toBe(1);

    // Resume in a brand-new AamfRuntime instance and finish cleanly
    failSecondTaskInB = false;
    const runtime2 = new AamfRuntime(spec, {
      runId: 'run-stage3-progress-1',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService,
    });
    const resumed = await runtime2.resume();
    expect(resumed.status).toBe('completed');

    const finalCost = (await runtime2.inspect('cost')) as CostSummary;
    expect(finalCost.invocations).toBeGreaterThan(preResumeCost.invocations);

    const progressJson = JSON.parse(
      await readFile(join(stateDir, 'progress.json'), 'utf-8'),
    ) as {
      startedAt: string;
      invocations: number;
      inputTokens: number;
      cachedTokens: number;
      outputTokens: number;
      cacheHitRate: number;
      costUsd: number;
      unitsCertified: number;
      unitsTotal: number;
      tasksCompleted: number;
      tasksTotal: number;
      safePoints: Array<{ name: string }>;
    };
    const progressMd = await readFile(join(stateDir, 'progress.md'), 'utf-8');

    expect(progressJson.startedAt).toBe(preResumeOverview.meta!.createdAt);
    expect(progressJson.invocations).toBe(finalCost.invocations);
    expect(progressJson.inputTokens).toBe(finalCost.inputTokens);
    expect(progressJson.cachedTokens).toBe(finalCost.cachedTokens);
    expect(progressJson.outputTokens).toBe(finalCost.outputTokens);
    expect(progressJson.costUsd).toBeCloseTo(finalCost.costUsd, 6);
    expect(progressJson.cacheHitRate).toBeCloseTo(finalCost.cachedTokens / finalCost.inputTokens, 4);
    expect(progressJson.unitsCertified).toBe(2);
    expect(progressJson.unitsTotal).toBe(2);
    expect(progressJson.tasksCompleted).toBe(progressJson.tasksTotal);
    expect(progressJson.safePoints.map((sp) => sp.name)).toEqual(
      expect.arrayContaining(['init', 'plan', 'skeleton', 'cut-1', 'cut-2', 'verified', 'final']),
    );
    expect(progressMd).toContain(`(${finalCost.invocations} invocations)`);
    expect(progressMd).toContain('## Safe Points');
  });
});
