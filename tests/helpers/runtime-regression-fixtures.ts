import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cargoTestReport } from './test-reports.js';
import { replaySourcePolicy } from './source-policy.js';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { buildInitialObligations, extractSourceGraphSnapshot, type SourceIndexResult, type SourceIndexService } from '../../src/analysis/index.js';
import type { AgentBackendAdapter, BackendCommandRequest, BackendCommandSpec, BackendParsedOutput } from '../../src/agents/index.js';
import {
  type AgentRole,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { isMemoryPath } from './memory-workspace-fs.js';

export class MockAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-edge-agent',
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
    const parsed = JSON.parse(stdout) as { textContent: string };
    return {
      success: true,
      textContent: parsed.textContent,
      usage: { inputTokens: 400, cachedTokens: 200, outputTokens: 100 },
    };
  }
}

export function createFakeSourceIndex(
  sourceRoot: string,
  files: readonly { readonly path: string; readonly symbol: string; readonly calls?: readonly string[] }[],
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
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 100, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 10, ?, 1, 'baseline', 0)`,
        );
        const insRef = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'resolved', 'baseline', 0)`,
        );
        const idsBySymbol = new Map<string, { fileId: number; symId: number }>();
        for (const f of files) {
          const fid = Number(insFile.run(f.path, spec.source.branch, spec.source.language).lastInsertRowid);
          const sid = Number(insSym.run(fid, f.symbol, `int ${f.symbol}(int x)`).lastInsertRowid);
          idsBySymbol.set(f.symbol, { fileId: fid, symId: sid });
        }
        for (const f of files) {
          const caller = idsBySymbol.get(f.symbol);
          if (!caller || !f.calls) continue;
          for (const calleeName of f.calls) {
            const callee = idsBySymbol.get(calleeName);
            if (callee) {
              insRef.run(caller.symId, caller.fileId, callee.symId, calleeName);
            }
          }
        }
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, { branch: spec.source.branch, rootDir: sourceRoot });
        return {
          dbPath,
          fingerprint: 'fp-edge',
          snapshotRoot: sourceRoot,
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

export function createMockSandbox(
  onAgent: (ctx: {
    readonly role: AgentRole;
    readonly cwd: string;
    readonly taskId?: string;
    readonly unitId?: string;
    readonly attempt: number;
    readonly prompt: string;
  }) => Promise<{ readonly json?: Record<string, unknown>; readonly fail?: string }>,
  onOffline?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-edge-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
        });
        if (res.fail) {
          return { exitCode: 1, stdout: '', stderr: res.fail, durationMs: 1, timedOut: false };
        }
        const output = await inspectDeferredAuditFixtureFiles(role, req, res.json ?? {});
        const textContent = `Done.\n\n\`\`\`aamf-json\n${JSON.stringify(output, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ textContent }),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      if (onOffline) {
        const custom = await onOffline(req);
        if (custom) return custom;
      }
      const sourcePolicy = replaySourcePolicy(req);
      if (sourcePolicy) return sourcePolicy;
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
  };
}
