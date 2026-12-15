import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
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

const execFileAsync = promisify(execFile);

export async function gitIn(cwd: string, args: string[]): Promise<string> {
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

export async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

export function deferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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

export function makeStandardAgentHandler(
  units: readonly CompilationUnitSpec[],
  overrides?: Partial<Record<AgentRole, (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse>>>,
): (ctx: AgentHandlerContext) => Promise<AgentHandlerResponse> {
  return async (req) => {
    const custom = overrides?.[req.role];
    if (custom) return custom(req);

    if (req.role === 'architect') {
      if (req.taskId?.startsWith('stage4-triage') || req.taskId?.startsWith('stage5-triage')) {
        const findingIds = [
          ...new Set(
            [...req.prompt.matchAll(/^- `([^`]+)` \*\*(?:CRITICAL|MAJOR|MINOR)\*\*/gm)].map(
              (m) => m[1]!,
            ),
          ),
        ];
        const ids = findingIds.length > 0 ? findingIds : ['audit:fallback:1'];
        return {
          json: {
            status: 'completed',
            summary: `Triaged ${ids.length} blocking audit finding(s) into 1 work package`,
            outputFiles: [],
            duplicates: [],
            packages: [
              {
                id: 'wp-1',
                title: 'Remediate cross-unit audit findings',
                findingIds: ids,
                targetUnits: units.map((u) => u.id),
                affectedPaths: units.map((u) => u.targetPath),
                dependsOn: [],
                designBrief: 'Resolve all assigned cross-unit audit findings at their root cause across units.',
                antiPatterns: ['Avoid local per-callsite workarounds'],
                verificationHint: 'Run workspace build, lint, and tests.',
              },
            ],
          },
        };
      }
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
