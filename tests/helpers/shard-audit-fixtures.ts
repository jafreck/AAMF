import { cargoTestReport } from './test-reports.js';
import type { AgentBackendAdapter, BackendCommandRequest, BackendCommandSpec, BackendParsedOutput } from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type FrozenPlan,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { inspectDeferredAuditFixtureFiles } from './deferred-audit-fixture.js';

export function makePlan(units: readonly CompilationUnitSpec[]): FrozenPlan {
  return {
    planHash: 'plan-hash-test',
    units: [...units],
    tasks: [],
    effectiveParallelWidth: 2,
    serializationRatio: 0.5,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

export function makeMinimalSpec(overrides?: Partial<{
  readonly assets?: MigrationSpec['source']['assets'];
  readonly buildProfiles?: MigrationSpec['source']['buildProfiles'];
  readonly waivers?: MigrationSpec['policy']['waivers'];
}>): MigrationSpec {
  return parseMigrationSpec({
    projectName: 'stage4-audit-unit-test',
    source: {
      path: '/source',
      language: 'c',
      ...(overrides?.assets ? { assets: overrides.assets } : {}),
      ...(overrides?.buildProfiles ? { buildProfiles: overrides.buildProfiles } : {}),
    },
    target: { outputPath: '/target', language: 'rust' },
    verification: {},
    ...(overrides?.waivers ? { policy: { waivers: [...overrides.waivers] } } : {}),
  });
}

interface AgentHandlerContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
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
        failureKind: exitCode === 75 ? 'transport' : undefined,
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
  onAgent: (ctx: AgentHandlerContext) => Promise<
    | { readonly json: Record<string, unknown> }
    | { readonly failExit: number; readonly stderr: string }
  >,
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
        });
        if ('failExit' in res) {
          return {
            exitCode: res.failExit,
            stdout: '',
            stderr: res.stderr,
            durationMs: Date.now() - start,
            timedOut: false,
          };
        }
        const output = await inspectDeferredAuditFixtureFiles(role, req, res.json);
        const textContent = `\`\`\`aamf-json\n${JSON.stringify(output)}\n\`\`\``;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: { inputTokens: 50, cachedTokens: 20, outputTokens: 25 },
          }),
          stderr: '',
          durationMs: Date.now() - start,
          timedOut: false,
        };
      }

      if (onOfflineExec) {
        const custom = await onOfflineExec(req);
        if (custom) return custom;
      }

      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: cargoTestReport(4),
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      };
    },
  };
}
