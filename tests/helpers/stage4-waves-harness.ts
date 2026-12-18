/**
 * Shared deterministic test harness for Stage 4 wave & convergence test suites.
 */

import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cargoTestReport } from './test-reports.js';
import { registerReplaySourcePolicy } from './source-policy.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import type {
  AgentRole,
  CompilationUnitSpec,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExecutor,
} from '../../src/spec/index.js';
import { createKeyedFakeWorkspace } from './fake-git-workspace.js';
import { fixtureSourceIndex, type FixtureSourceFile } from './fixture-source-index.js';
import { createTestResources, writeWorkspaceFile as writeTargetFile } from './test-resources.js';
import { extractSourceParityAssignments } from './source-parity-fixtures.js';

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

export { writeWorkspaceFile as writeTargetFile } from './test-resources.js';

export function waveSourceIndex(files: readonly FixtureSourceFile[]) {
  return fixtureSourceIndex(files.map(file => ({ estimatedLines: 12, ...file })));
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
        const output = await inspectDeferredAuditFixtureFiles(role, req, res.json);
        const textContent = `Completed ${role}.\n\n\`\`\`aamf-json\n${JSON.stringify(output, null, 2)}\n\`\`\`\n`;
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
    const parity = req.role === 'auditor' ? extractSourceParityAssignments(req.prompt) : [];
    if (parity.length > 0) {
      return { json: {
        status: 'completed', summary: 'Stage 4 fixture changes retain parity', outputFiles: [], findings: [],
        coverage: { checkedFiles: parity.map(({ path }) => path), checkedSymbols: [] },
        verdicts: parity.map(({ id, path, sourceRef }) => ({
          findingId: id, status: 'confirmed-fixed',
          evidence: 'The repaired fixture implements the mapped result for the changed branch.',
          parity: { checkedPaths: [path], sourceRefs: [sourceRef] },
        })),
      } };
    }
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
        },
      };
    }
    if (req.role === 'auditor') {
      return {
        json: {
          status: 'completed',
          summary: 'Audit ok',
          outputFiles: [],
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
      },
    };
  };
}

export function createStage4WavesHarness(subdir = 'stage4-waves') {
  const resources = createTestResources();
  const fakeWs = createKeyedFakeWorkspace();

  const makeTempDir = (label: string) =>
    resources.directory('memory', `${subdir}-${label}`);

  async function cleanup(): Promise<void> {
    fakeWs.clear();
    await resources.cleanup();
  }

  return {


    fakeWs,
    makeTempDir,
    cleanup,
  };
}
