/**
 * Shared deterministic test harness for Stage 4 wave & convergence test suites.
 */

import { randomUUID } from 'node:crypto';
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
import type {
  AgentRole,
  CompilationUnitSpec,
  MigrationSpec,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
} from '../../src/spec/index.js';
import { createKeyedFakeWorkspace } from './fake-git-workspace.js';
import { isMemoryPath, newMemoryWorkspaceRoot } from './memory-workspace-fs.js';

export interface FakeSourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
}

export interface Stage4WaveAgentContext {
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

export async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

export function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly FakeSourceFileSpec[],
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
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 120, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 12, ?, 1, 'baseline', 0)`,
        );

        for (const fs of fileSpecs) {
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid,
          );
          insSym.run(fileId, fs.symbolName, `int ${fs.symbolName}(int x)`);
        }
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, {
          branch: spec.source.branch,
          rootDir: sourceRoot,
        });

        return {
          dbPath,
          fingerprint: 'fp-stage4-waves',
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

export class MockBackendAdapter implements AgentBackendAdapter {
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
    return { success: true, textContent: parsed.textContent, usage: parsed.usage };
  }
}

export function createMockSandbox(
  onAgent: (ctx: Stage4WaveAgentContext) => Promise<{ readonly json: Record<string, unknown> }>,
  onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return registerReplaySourcePolicy({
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
            usage: { inputTokens: 400, cachedTokens: 200, outputTokens: 100 },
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
        await writeFile(join(oracleDir, 'golden.json'), '{"ok":true}', 'utf-8');
        return { exitCode: 0, stdout: 'captured\n', stderr: '', durationMs: 1, timedOut: false };
      }
      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: cargoTestReport(2),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    },
  });
}

export function makeStandardAgentHandler(
  units: readonly CompilationUnitSpec[],
  overrides?: Partial<
    Record<AgentRole, (ctx: Stage4WaveAgentContext) => Promise<{ readonly json: Record<string, unknown> }>>
  >,
): (ctx: Stage4WaveAgentContext) => Promise<{ readonly json: Record<string, unknown> }> {
  return async (req) => {
    const custom = overrides?.[req.role];
    if (custom) return custom(req);

    if (req.role === 'architect') {
      return {
        json: {
          status: 'completed',
          summary: 'Arch',
          outputFiles: [],
          units,
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
        },
      };
    }
    if (req.role === 'implementer') {
      const unitId = req.unitId ?? units[0]!.id;
      const targetFile = `crates/${unitId}/src/impl_${unitId}.rs`;
      await writeTargetFile(
        req.cwd,
        targetFile,
        `// INITIAL_${unitId.toUpperCase()}\npub fn run_${unitId}() -> i32 { 1 }\n#[cfg(test)] mod tests { #[test] fn ok() { assert_eq!(super::run_${unitId}(), 1); } }\n`,
      );
      return {
        json: {
          status: 'completed',
          summary: `Impl ${unitId}`,
          taskId: req.taskId!,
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
          summary: 'Audit ok',
          outputFiles: [],
          passed: true,
          coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['init'] },
          findings: [],
        },
      };
    }
    return {
      json: {
        status: 'completed',
        summary: `Done ${req.role}`,
        resolvedFindingIds: [],
        unresolvedFindingIds: [],
        modifiedFiles: [],
      },
    };
  };
}

export function createStage4WavesHarness(subdir = 'stage4-waves') {
  const MEMORY_ROOT = newMemoryWorkspaceRoot();
  const DISK_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', subdir);
  const createdDirs: string[] = [];
  const fakeWs = createKeyedFakeWorkspace();

  async function makeTempDir(label: string, scratchRoot = MEMORY_ROOT): Promise<string> {
    const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  async function cleanup(): Promise<void> {
    fakeWs.clear();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return {
    MEMORY_ROOT,
    DISK_ROOT,
    fakeWs,
    makeTempDir,
    cleanup,
  };
}
