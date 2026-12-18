/**
 * Shared deterministic test harness for Stage 3 & regression test suites.
 */

import { randomUUID } from 'node:crypto';
import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { cargoTestReport } from './test-reports.js';
import { registerReplaySourcePolicy } from './source-policy.js';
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
import { AamfRuntime } from '../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { createKeyedFakeWorkspace } from './fake-git-workspace.js';
import { isMemoryPath, newMemoryWorkspaceRoot } from './memory-workspace-fs.js';

export function awaitBarrier<T>(promise: Promise<T>, label: string, timeoutMs = 20_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Test barrier timed out after ${timeoutMs}ms: ${label}`)),
      timeoutMs,
    );
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

export class MockAdapter implements AgentBackendAdapter {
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
    return {
      success: true,
      textContent: stdout,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 40 },
    };
  }
}

export interface MockReq {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
}

export const passingTaskAudit = {
  status: 'completed', summary: 'task audit passed', outputFiles: [],
  coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: [] }, findings: [],
};

export function createMockSandbox(
  onAgent: (req: MockReq) => Promise<Record<string, unknown>>,
  onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return registerReplaySourcePolicy({
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const json = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr ?? '1'),
          prompt: req.stdin ?? '',
        });
        return {
          exitCode: 0,
          stdout: `\`\`\`aamf-json\n${JSON.stringify(await inspectDeferredAuditFixtureFiles(role, req, json))}\n\`\`\``,
          stderr: '',
          durationMs: 5,
          timedOut: false,
        };
      }
      if (onExec) {
        const custom = await onExec(req);
        if (custom) return custom;
      }
      if (req.command.includes('test')) {
        return {
          exitCode: 0,
          stdout: cargoTestReport(2),
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2, timedOut: false };
    },
  });
}

export function createFailCapableMockSandbox(
  onAgent: (req: MockReq) => Promise<{ json?: Record<string, unknown>; fail?: string }>,
  onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return registerReplaySourcePolicy({
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr ?? '1'),
          prompt: req.stdin ?? '',
        });
        if (res.fail) {
          return { exitCode: 1, stdout: '', stderr: res.fail, durationMs: 5, timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: `\`\`\`aamf-json\n${JSON.stringify(await inspectDeferredAuditFixtureFiles(role, req, res.json ?? {}))}\n\`\`\``,
          stderr: '',
          durationMs: 5,
          timedOut: false,
        };
      }
      if (onExec) {
        const custom = await onExec(req);
        if (custom) return custom;
      }
      if (req.command.includes('test')) {
        return {
          exitCode: 0,
          stdout: cargoTestReport(2),
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2, timedOut: false };
    },
  });
}

export function createFakeSourceIndex(
  sourceRoot: string,
  files: readonly { path: string; symbol: string; lines?: number; calls?: readonly string[] }[],
  fingerprint = 'fp-v31',
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
      try {
        wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();
        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 500, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, ?, ?, 1, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        const symMap = new Map<string, { id: number; fileId: number }>();
        for (const f of files) {
          const fid = Number(insFile.run(f.path, spec.source.branch, spec.source.language).lastInsertRowid);
          const sid = Number(insSym.run(fid, f.symbol, f.lines ?? 20, `int ${f.symbol}(int x)`).lastInsertRowid);
          symMap.set(f.symbol, { id: sid, fileId: fid });
        }
        for (const f of files) {
          const caller = symMap.get(f.symbol)!;
          for (const callee of f.calls ?? []) {
            const target = symMap.get(callee);
            if (target) insCall.run(caller.id, caller.fileId, target.id, callee);
          }
        }
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, { branch: spec.source.branch, rootDir: sourceRoot });
        return {
          dbPath,
          fingerprint,
          summary,
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(spec, graph),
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

export function structuredGateFailure(finding: { readonly id: string; readonly filePath: string; readonly line?: number; readonly category?: string; readonly message: string }): SandboxExecResult {
  const report = { findings: [{ severity: 'critical', category: 'diagnostic', ...finding }] };
  return { exitCode: 1, stdout: `AAMF_GATE_FINDINGS_V1 ${JSON.stringify(report)}\n`, stderr: finding.message, durationMs: 2, timedOut: false };
}

export const implDone = (taskId: string | undefined, _files: string[], summary = 'ok') => ({
  status: 'completed',
  summary,
  taskId,
});

export function createStage3Harness(subdir: string) {
  const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', subdir);
  const MEMORY_ROOT = newMemoryWorkspaceRoot();
  const createdDirs: string[] = [];
  const fakeWs = createKeyedFakeWorkspace();

  async function makeTempDir(label: string, scratchRoot = MEMORY_ROOT): Promise<string> {
    const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  async function runWideUnitScenario(opts: {
    label: string;
    unitId?: string;
    files?: readonly { path: string; symbol: string; code?: string; lines?: number; calls?: readonly string[] }[];
    submoduleSplits?: Record<
      string,
      readonly { targetPath: string; startLine: number; endLine: number; symbols?: readonly string[] }[]
    >;
    commands?: Record<string, string>;
    maxTaskRetries?: number;
    offlineVerify?: boolean;
    onImplementer: (
      req: MockReq,
      dirs: { targetDir: string; stateDir: string; runId: string },
    ) => Promise<Record<string, unknown>>;
    onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>;
    wrapSandbox?: (base: SandboxExecutor) => SandboxExecutor;
  }) {
    const unitId = opts.unitId ?? 'gc';
    const runId = `run-${opts.label}`;
    const root = await makeTempDir(opts.label);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const files = opts.files ?? [
      { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
      { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
      { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
    ];
    for (const f of files) {
      await writeTargetFile(sourceDir, f.path, f.code ?? `int ${f.symbol}(int x) { return x; }\n`);
    }
    const spec = parseMigrationSpec({
      projectName: opts.label,
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: opts.commands ?? {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
        },
      },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: opts.maxTaskRetries ?? 2,
        ...(opts.offlineVerify !== undefined ? { offlineVerify: opts.offlineVerify } : {}),
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });
    const baseSandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [
              {
                id: unitId,
                name: unitId.toUpperCase(),
                targetPath: `crates/${unitId}`,
                sourceFiles: files.map((f) => f.path),
                dependsOn: [],
              },
            ],
            ...(opts.submoduleSplits ? { submoduleSplits: opts.submoduleSplits } : {}),
            patterns: '# Patterns',
            boundaryContracts: [],
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          return opts.onImplementer(req, { targetDir, stateDir, runId });
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            coverage: { checkedFiles: [`crates/${unitId}/src/lib.rs`], checkedSymbols: ['Spine'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      },
      opts.onExec,
    );
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: opts.wrapSandbox ? opts.wrapSandbox(baseSandbox) : baseSandbox,
    });
    return rt.run({ until: `unit:${unitId}` });
  }

  async function cleanup(): Promise<void> {
    fakeWs.clear();
    while (createdDirs.length > 0) {
      await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    SCRATCH_ROOT,
    MEMORY_ROOT,
    fakeWs,
    makeTempDir,
    runWideUnitScenario,
    cleanup,
  };
}
