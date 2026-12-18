/**
 * Shared deterministic in-memory replay harness for the 8-invariant suite.
 */

import { randomUUID } from 'node:crypto';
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
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import type { WorkspaceGitRepo } from '../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';
import { isMemoryPath, newMemoryWorkspaceRoot } from '../helpers/memory-workspace-fs.js';
import { writeVitestTestReport } from '../helpers/test-reports.js';

export interface SourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
  readonly calls?: readonly string[];
  readonly content?: string;
}

export interface AgentRequestContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
}

export interface SandboxBehavior {
  readonly onAgent: (ctx: AgentRequestContext) => Promise<{
    readonly json?: Record<string, unknown>;
    readonly exitCode?: number;
    readonly stderr?: string;
    readonly usage?: { inputTokens: number; cachedTokens: number; outputTokens: number };
  }>;
  readonly onCommand?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>;
}

export interface TwoUnitProjectFixture {
  readonly root: string;
  readonly sourceDir: string;
  readonly targetDir: string;
  readonly stateDir: string;
  readonly spec: MigrationSpec;
  readonly units: readonly CompilationUnitSpec[];
  readonly sourceIndexService: Pick<SourceIndexService, 'index'>;
}

export async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

export async function readTreeSnapshot(
  gitRepo: WorkspaceGitRepo,
  treeOid: string,
): Promise<Readonly<Record<string, string>>> {
  const entries = await gitRepo.readTreeEntries(treeOid);
  const out: Record<string, string> = {};
  for (const path of [...entries.keys()].sort()) {
    const entry = entries.get(path)!;
    out[path] = await gitRepo.readBlob(entry.oid);
  }
  return out;
}

export function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly SourceFileSpec[],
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
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 160, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 14, ?, 1, 'baseline', 0)`,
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
            insSym.run(fileId, fs.symbolName, `fn ${fs.symbolName}(x: number): number`).lastInsertRowid,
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
          fingerprint: 'fp-invariants-v1',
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

export class InvariantReplayBackend implements AgentBackendAdapter {
  readonly name = 'replay' as const;

  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'inv-agent',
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

export function createInvariantSandbox(behavior: SandboxBehavior): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'inv-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await behavior.onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
        });
        if (res.exitCode && res.exitCode !== 0) {
          return {
            exitCode: res.exitCode,
            stdout: '',
            stderr: res.stderr ?? `agent exited ${res.exitCode}`,
            durationMs: 1,
            timedOut: false,
          };
        }
        const textContent = `Done.\n\n\`\`\`aamf-json\n${JSON.stringify(res.json ?? {}, null, 2)}\n\`\`\`\n`;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: res.usage ?? { inputTokens: 1200, cachedTokens: 800, outputTokens: 200 },
          }),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }

      if (behavior.onCommand) {
        const custom = await behavior.onCommand(req);
        if (custom) return custom;
      }

      if (req.command === 'capture-oracle') {
        const oracleDir = req.env?.['AAMF_ORACLE_DIR'];
        if (!oracleDir) return { exitCode: 1, stdout: '', stderr: 'no oracle dir', durationMs: 1, timedOut: false };
        await mkdir(oracleDir, { recursive: true });
        await writeFile(join(oracleDir, 'golden.json'), JSON.stringify({ ok: true }), 'utf-8');
        return { exitCode: 0, stdout: 'captured\n', stderr: '', durationMs: 1, timedOut: false };
      }

      if (req.command === 'verify-oracle') {
        return { exitCode: 0, stdout: 'oracle passed\n', stderr: '', durationMs: 1, timedOut: false };
      }

      if (req.command.includes('mock-test')) {
        await writeVitestTestReport(req.env?.['AAMF_TEST_REPORT_DIR'], 4);
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      }

      return { exitCode: 0, stdout: 'ok\n', stderr: '', durationMs: 1, timedOut: false };
    },
  };
}

export function makeStandardAgentHandler(
  units: readonly CompilationUnitSpec[],
  hooks?: {
    readonly onImplementer?: (ctx: AgentRequestContext) => Promise<void>;
    readonly onCall?: (ctx: AgentRequestContext) => void;
    readonly failAuditor?: boolean;
  },
): SandboxBehavior['onAgent'] {
  return async (ctx) => {
    hooks?.onCall?.(ctx);

    if (ctx.role === 'architect') {
      return {
        json: {
          status: 'completed',
          summary: 'Proposed clean two-unit architecture',
          outputFiles: [],
          units,
          patterns: '# Patterns\n- Deterministic pure TypeScript modules.\n',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        },
      };
    }

    if (ctx.role === 'implementer') {
      await hooks?.onImplementer?.(ctx);
      const unitId = ctx.unitId ?? units[0]!.id;
      const unit = units.find((u) => u.id === unitId) ?? units[0]!;
      const rel = `${unit.targetPath}/src/${unit.id}.ts`;
      const testRel = `${unit.targetPath}/src/${unit.id}.test.ts`;
      await writeTargetFile(
        ctx.cwd,
        rel,
        `export function run_${unit.id}(x: number): number {\n  return x + ${unit.id.length};\n}\n`,
      );
      await writeTargetFile(
        ctx.cwd,
        testRel,
        `import { run_${unit.id} } from './${unit.id}.js';\nexport const ok_${unit.id} = run_${unit.id}(1) > 1;\n`,
      );
      await writeTargetFile(
        ctx.cwd,
        `${unit.targetPath}/src/index.ts`,
        `export { run_${unit.id} } from './${unit.id}.js';\n`,
      );
      return {
        json: {
          status: 'completed',
          summary: `Implemented ${unit.id}`,
          taskId: ctx.taskId ?? `task:${unit.id}:1`,
          implementedFiles: [rel, `${unit.targetPath}/src/index.ts`],
          testFiles: [testRel],
          dischargedPlaceholders: [],
        },
      };
    }

    if (ctx.role === 'auditor') {
      const checkedFiles = ctx.unitId
        ? [`packages/${ctx.unitId}/src/${ctx.unitId}.ts`, `packages/${ctx.unitId}/src/index.ts`]
        : units.flatMap((u) => [`${u.targetPath}/src/${u.id}.ts`, `${u.targetPath}/src/index.ts`]);
      const checkedSymbols = ctx.unitId
        ? [`run_${ctx.unitId}`]
        : units.map((u) => `run_${u.id}`);
      if (hooks?.failAuditor) {
        return {
          json: {
            status: 'completed',
            summary: 'Found blocking parity defect',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles, checkedSymbols },
            findings: [
              {
                id: 'audit:blocking:defect',
                severity: 'critical',
                category: 'parity',
                message: 'Unresolved parity mismatch',
                filePath: checkedFiles[0],
                line: 1,
                repairPaths: [checkedFiles[0]!],
              },
            ],
          },
        };
      }
      return {
        json: {
          status: 'completed',
          summary: 'Verified full parity',
          outputFiles: [],
          passed: true,
          coverage: { checkedFiles, checkedSymbols },
          findings: [],
        },
      };
    }

    if (ctx.role === 'e2e-tester') {
      await writeTargetFile(ctx.cwd, 'tests/e2e.test.ts', 'export const e2eOk = true;\n');
      return {
        json: {
          status: 'completed',
          summary: 'Added E2E smoke test',
          suites: [
            {
              name: 'e2e',
              filePath: 'tests/e2e.test.ts',
              coveredUnits: units.map((u) => u.id),
              scenarios: ['smoke'],
            },
          ],
        },
      };
    }

    if (ctx.role === 'doc-writer') {
      await writeTargetFile(ctx.cwd, 'README.md', '# Migrated Project\nDeterministic output.\n');
      return {
        json: {
          status: 'completed',
          summary: 'Wrote README',
          documents: [{ path: 'README.md', kind: 'readme', title: 'README' }],
        },
      };
    }

    return {
      json: {
        status: 'completed',
        summary: `Handled ${ctx.role}`,
        outputFiles: [],
      },
    };
  };
}

export function createInvariantHarness() {
  const scratchRoot = newMemoryWorkspaceRoot();
  const createdDirs: string[] = [];
  const fakeWs = createKeyedFakeWorkspace();

  async function makeTempDir(label: string): Promise<string> {
    const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
    await mkdir(dir, { recursive: true });
    createdDirs.push(dir);
    return dir;
  }

  async function setupTwoUnitTsProject(
    label: string,
    options?: {
      readonly projectName?: string;
      readonly independent?: boolean;
      readonly concurrency?: number;
      readonly auditMode?: 'risk-gated' | 'every-task';
      readonly withOracle?: boolean;
      readonly maxTaskRetries?: number;
      readonly maxUnitRetries?: number;
    },
  ): Promise<TwoUnitProjectFixture> {
    const root = await makeTempDir(label);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'pkg'), { recursive: true });

    const independent = options?.independent ?? false;
    const unitAId = independent ? 'alpha' : 'core';
    const unitBId = independent ? 'beta' : 'app';
    const fileA = independent ? 'pkg/alpha.py' : 'pkg/core.py';
    const fileB = independent ? 'pkg/beta.py' : 'pkg/app.py';
    const symA = independent ? 'compute_alpha' : 'core_add';
    const symB = independent ? 'compute_beta' : 'app_run';

    await writeFile(join(sourceDir, fileA), `def ${symA}(x):\n    return x + 1\n`, 'utf-8');
    await writeFile(
      join(sourceDir, fileB),
      independent
        ? `def ${symB}(x):\n    return x * 2\n`
        : `from core import ${symA}\ndef ${symB}(x):\n    return ${symA}(x) * 2\n`,
      'utf-8',
    );

    const spec = parseMigrationSpec({
      projectName: options?.projectName ?? label,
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
      ...(options?.withOracle !== false
        ? { oracle: { captureCommand: 'capture-oracle', verifyCommand: 'verify-oracle' } }
        : {}),
      verification: {
        auditMode: options?.auditMode ?? 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: options?.maxTaskRetries ?? 1,
        maxUnitRetries: options?.maxUnitRetries ?? 1,
      },
      agents: { runtime: 'replay', concurrency: options?.concurrency ?? 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      {
        id: unitAId,
        name: `Unit ${unitAId}`,
        targetPath: `packages/${unitAId}`,
        sourceFiles: [fileA],
        dependsOn: [],
      },
      {
        id: unitBId,
        name: `Unit ${unitBId}`,
        targetPath: `packages/${unitBId}`,
        sourceFiles: [fileB],
        dependsOn: independent ? [] : [unitAId],
      },
    ];

    const sourceIndexService = createFakeSourceIndexService(sourceDir, [
      { path: fileA, symbolName: symA },
      { path: fileB, symbolName: symB, ...(independent ? {} : { calls: [symA] }) },
    ]);

    return { root, sourceDir, targetDir, stateDir, spec, units, sourceIndexService };
  }

  async function cleanup(): Promise<void> {
    fakeWs.clear();
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop()!;
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  return { fakeWs, makeTempDir, setupTwoUnitTsProject, cleanup };
}
