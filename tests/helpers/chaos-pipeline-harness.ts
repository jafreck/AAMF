import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import { isMemoryPath } from './memory-workspace-fs.js';
import { cargoTestReport } from './test-reports.js';
import { registerReplaySourcePolicy } from './source-policy.js';
import { makeSourceParityFixtureAudit } from './source-parity-fixtures.js';
import { sourceSnippetReader } from '../../src/analysis/source-index.js';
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
import { writeWorkspaceFile as writeTargetFile } from './test-resources.js';
export { gitIn } from './native-git.js';

export { writeWorkspaceFile as writeTargetFile } from './test-resources.js';

export interface FakeSourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
  readonly calls?: readonly string[];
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
          `INSERT INTO files (path, branch, language, source, size_bytes, layer, generation) VALUES (?, ?, ?, ?, 120, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 0, 0, ?, 1, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'scip_definition', 'baseline', 0)`,
        );

        const symByName = new Map<string, { id: number; fileId: number }>();
        for (const fs of fileSpecs) {
          const source = await readFile(join(sourceRoot, fs.path), 'utf8');
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language, source).lastInsertRowid,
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
        const rdb = isMemoryPath(dbPath) ? wdb : openReadOnly(dbPath, { consumer: 'chaos-pipeline-test' });
        try {
          const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
          const graph = extractSourceGraphSnapshot(rdb, {
            branch: spec.source.branch,
            rootDir: sourceRoot,
          });

          const obligations = buildInitialObligations(spec, graph);
          const readSnippet = sourceSnippetReader(rdb, graph);
          if (rdb !== wdb) wdb.close();
          return {
            dbPath,
            fingerprint: 'fp-chaos-v3',
            summary,
            graph,
            fileSccs: graph.fileSccs,
            obligations,
            snapshotRoot: sourceRoot,
            readSnippet,
            moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
            mcpUrl: '',
            close: async () => { rdb.close(); },
          };
        } catch (error) {
          if (rdb !== wdb) rdb.close();
          throw error;
        }
      } catch (error) {
        wdb.close();
        throw error;
      }
    },
  };
}

export interface AgentHandlerContext {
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

export interface AgentHandlerResponse {
  readonly json: Record<string, unknown>;
  readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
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
    return {
      success: true,
      textContent: parsed.textContent,
      usage: parsed.usage,
    };
  }
}

export function createMockSandbox(
  onAgent: (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>,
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
        const output = await inspectDeferredAuditFixtureFiles(role, req, res.json);
        const textContent = `Completed ${role}.\n\n\`\`\`aamf-json\n${JSON.stringify(output, null, 2)}\n\`\`\`\n`;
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
          stdout: cargoTestReport(2),
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }

      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 2, timedOut: false };
    },
  });
}

export function makeStandardAgentHandler(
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
          risks: [],
        },
      };
    }
    if (req.role === 'implementer') {
      const taskId = req.taskId!;
      const unitId = req.unitId!;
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
        },
      };
    }
    if (req.role === 'auditor') {
      const focused = await makeSourceParityFixtureAudit(req.prompt, req.readableRoots);
      if (focused) return { json: focused };
      return {
        json: {
          status: 'completed',
          summary: 'Audit passed',
          outputFiles: [],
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
          outputFiles: ['tests/e2e.rs'],
        },
      };
    }
    if (req.role === 'doc-writer') {
      await writeTargetFile(req.cwd, 'MIGRATION.md', '# Migration Report\n');
      return {
        json: {
          status: 'completed',
          summary: 'Docs added',
          outputFiles: ['MIGRATION.md'],
        },
      };
    }
    return {
      json: {
        status: 'completed',
        summary: 'Resolved issue',
        resolvedFindingIds: ['resolved-1'],
        unresolvedFindingIds: [],
      },
    };
  };
}
