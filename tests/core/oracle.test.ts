import { describe, it, expect, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { FlowRunner, defineFlow, conditional, step } from '@cadre-dev/framework/flow';
import {
  runOracleCapture,
  runOracleVerify,
  runOracleVerifyWithRecovery,
  summarizeOracleDiff,
} from '../../src/core/oracle.js';
import { MigrationError } from '../../src/flow/steps/shared.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import {
  setupFlowTest,
  makeAgentResult,
  type FlowTestEnv,
} from '../helpers/flow-mocks.js';

let env: FlowTestEnv | undefined;

afterEach(async () => {
  if (env) {
    await env.cleanup();
    env = undefined;
  }
});

async function createOracleEnv(
  oracle: NonNullable<Parameters<typeof setupFlowTest>[1]>['oracle'],
  launcherFn?: Parameters<typeof setupFlowTest>[0],
  maxRetriesPerTask = 2,
): Promise<{ env: FlowTestEnv; sourceDir: string; targetDir: string }> {
  const created = await setupFlowTest(
    launcherFn ?? (async inv => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId })),
    {
      oracle,
      options: { maxRetriesPerTask, git: { enabled: false, autoInit: false, commitPerTask: false, allowEmptyTaskCommits: false, authorName: 'Test', authorEmail: 'test@local.invalid' } },
    },
  );
  env = created;
  const sourceDir = join(created.tempDir, 'source');
  const targetDir = created.ctx.config.target.outputPath;
  await mkdir(sourceDir, { recursive: true });
  await mkdir(targetDir, { recursive: true });
  (created.ctx.config.source as { path: string }).path = sourceDir;
  return { env: created, sourceDir, targetDir };
}

describe('summarizeOracleDiff', () => {
  it('returns (no output) when stdout and stderr are empty', () => {
    expect(summarizeOracleDiff('', '   ')).toBe('(no output)');
  });

  it('truncates long output by line count and character limit', () => {
    const manyLines = Array.from({ length: 10 }, (_, i) => `line-${i}`).join('\n');
    const lineCapped = summarizeOracleDiff(manyLines, '', 3, 2000);
    expect(lineCapped).toContain('line-0');
    expect(lineCapped).toContain('line-2');
    expect(lineCapped).toContain('7 more line(s)');

    const charCapped = summarizeOracleDiff('a'.repeat(100), '', 25, 20);
    expect(charCapped).toContain('... (truncated)');
  });
});

describe('runOracleCapture', () => {
  it('is a no-op when captureCommand is not configured', async () => {
    const { env: testEnv } = await createOracleEnv(undefined);
    const result = await runOracleCapture(testEnv.ctx);
    expect(result).toBeUndefined();
  });

  it('runs captureCommand in source.path with AAMF_SOURCE_PATH, AAMF_TARGET_PATH, and AAMF_ORACLE_DIR', async () => {
    const { env: testEnv, sourceDir, targetDir } = await createOracleEnv({
      captureCommand:
        'printf "%s|%s|%s|%s" "$(pwd)" "$AAMF_SOURCE_PATH" "$AAMF_TARGET_PATH" "$AAMF_ORACLE_DIR" > "$AAMF_ORACLE_DIR/golden.txt" && echo "captured-ok"',
    });

    const result = await runOracleCapture(testEnv.ctx);
    expect(result).toBeDefined();
    expect(result!.success).toBe(true);
    expect(result!.phase).toBe(1);
    expect(result!.outputPath).toContain(join('logs', 'commands', 'oracle'));

    const oracleDir = join(testEnv.ctx.paths.root, 'artifacts', 'oracle');
    const golden = await readFile(join(oracleDir, 'golden.txt'), 'utf-8');
    const [cwd, envSource, envTarget, envOracleDir] = golden.split('|');
    expect(cwd).toContain('source');
    expect(envSource).toBe(sourceDir);
    expect(envTarget).toBe(targetDir);
    expect(envOracleDir).toBe(oracleDir);

    const log = await readFile(result!.outputPath!, 'utf-8');
    expect(log).toContain('captured-ok');
    expect(log).toContain('=== ORACLE CHECK: capture ===');
  });

  it('throws MigrationError (Phase 1) and writes log when captureCommand exits non-zero', async () => {
    const { env: testEnv } = await createOracleEnv({
      captureCommand: 'echo "capture boom" >&2; exit 4',
    });

    let caught: unknown;
    try {
      await runOracleCapture(testEnv.ctx);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const migrationErr = caught as MigrationError;
    expect(migrationErr.phaseId).toBe(1);
    expect(migrationErr.result.exitCode).toBe(4);
    expect(migrationErr.result.outputPath).toContain(join('logs', 'commands', 'oracle'));
    const log = await readFile(migrationErr.result.outputPath!, 'utf-8');
    expect(log).toContain('capture boom');
  });

  it('kills and throws MigrationError when captureCommand exceeds oracle.timeout', async () => {
    const { env: testEnv } = await createOracleEnv({
      captureCommand: 'sleep 5',
      timeout: 80,
    });

    await expect(runOracleCapture(testEnv.ctx)).rejects.toMatchObject({
      name: 'MigrationError',
      phaseId: 1,
    });
  });
});

describe('runOracleVerify', () => {
  it('returns passed=true when no verify or differential commands are set', async () => {
    const { env: testEnv } = await createOracleEnv(undefined);
    const result = await runOracleVerify(testEnv.ctx);
    expect(result).toEqual({ passed: true });
  });

  it('runs verifyCommand in target.outputPath and differentialCommand in projectRoot', async () => {
    const { env: testEnv, sourceDir, targetDir } = await createOracleEnv({
      verifyCommand: 'test "$(pwd -P)" = "$(cd "$AAMF_TARGET_PATH" && pwd -P)" && echo "verify-ok"',
      differentialCommand: 'test -d "$AAMF_SOURCE_PATH" && test -d "$AAMF_TARGET_PATH" && test -d "$AAMF_ORACLE_DIR" && echo "diff-ok"',
    });

    const result = await runOracleVerify(testEnv.ctx);
    expect(result.passed).toBe(true);
    expect(result.outputPath).toContain(join('logs', 'commands', 'oracle'));
    expect(sourceDir).toBe(testEnv.ctx.config.source.path);
    expect(targetDir).toBe(testEnv.ctx.config.target.outputPath);

    const log = await readFile(result.outputPath!, 'utf-8');
    expect(log).toContain('verify-ok');
    expect(log).toContain('diff-ok');
  });

  it('returns passed=false with diffSummary and log file on mismatch', async () => {
    const { env: testEnv } = await createOracleEnv({
      verifyCommand: 'echo "expected 42, got 41" >&2; exit 1',
      differentialCommand: 'echo "diff: line 3 mismatch"; exit 2',
    });

    const result = await runOracleVerify(testEnv.ctx);
    expect(result.passed).toBe(false);
    expect(result.error).toContain('oracle verify command failed');
    expect(result.error).toContain('oracle differential command failed');
    expect(result.diffSummary).toContain('expected 42, got 41');
    expect(result.diffSummary).toContain('diff: line 3 mismatch');
    expect(result.outputPath).toBeDefined();

    const log = await readFile(result.outputPath!, 'utf-8');
    expect(log).toContain('=== DIFF SUMMARY ===');
    expect(log).toContain('expected 42, got 41');
  });
});

describe('runOracleVerifyWithRecovery', () => {
  it('skips parity-failure-resolver when initial oracle verify passes', async () => {
    const { env: testEnv } = await createOracleEnv({
      verifyCommand: 'echo "all good"',
    });

    const result = await runOracleVerifyWithRecovery(testEnv.ctx);
    expect(result.passed).toBe(true);
    expect(testEnv.mockLauncher.invocations).toHaveLength(0);
  });

  it('invokes parity-failure-resolver with the oracle diff log and recovers when fixed', async () => {
    const markerFileName = 'fixed.flag';
    let capturedContextPath: string | undefined;

    const { env: testEnv, targetDir } = await createOracleEnv(
      {
        verifyCommand: `test -f "${markerFileName}" || (echo "MISMATCH: missing ${markerFileName}" >&2; exit 1)`,
      },
      async (inv) => {
        capturedContextPath = inv.contextPath;
        await writeFile(join(targetDir, markerFileName), 'ok\n', 'utf-8');
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          extensions: {
            outputParsed: true,
            structuredOutput: {
              agent: 'parity-failure-resolver',
              status: 'completed',
              failureType: 'parity',
              strategyApplied: 'Created missing target output',
            },
          },
        });
      },
      2,
    );

    const result = await runOracleVerifyWithRecovery(testEnv.ctx);
    expect(result.passed).toBe(true);
    expect(testEnv.mockLauncher.invocations).toHaveLength(1);
    expect(testEnv.mockLauncher.invocations[0]!.agent).toBe('parity-failure-resolver');
    expect(testEnv.mockLauncher.invocations[0]!.phase).toBe(5);

    expect(capturedContextPath).toBeDefined();
    const writtenContext = JSON.parse(await readFile(capturedContextPath!, 'utf-8')) as {
      payload?: { failureReport?: string; failureType?: string; attemptNumber?: number };
    };
    expect(writtenContext.payload?.failureType).toBe('oracle');
    expect(writtenContext.payload?.attemptNumber).toBe(1);
    expect(writtenContext.payload?.failureReport).toContain(join('logs', 'commands', 'oracle'));
  });

  it('retries after a failed resolver attempt and throws Phase 5 MigrationError when exhausted', async () => {
    let attempts = 0;
    const { env: testEnv } = await createOracleEnv(
      {
        differentialCommand: 'echo "persistent mismatch" >&2; exit 1',
      },
      async (inv) => {
        attempts++;
        return makeAgentResult({
          agent: inv.agent,
          workItemId: inv.workItemId,
          success: attempts > 1,
          exitCode: attempts > 1 ? 0 : 1,
          error: attempts > 1 ? undefined : 'resolver failed',
        });
      },
      2,
    );

    let caught: unknown;
    try {
      await runOracleVerifyWithRecovery(testEnv.ctx);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const migrationErr = caught as MigrationError;
    expect(migrationErr.phaseId).toBe(5);
    expect(migrationErr.phaseName).toBe('Final Parity Verification');
    expect(migrationErr.message).toContain('after 2 recovery attempt(s)');
    expect(testEnv.mockLauncher.invocations).toHaveLength(2);
  });
});

describe('flow conditional integration', () => {
  it('runs oracle-capture and oracle-verify conditional nodes with recovery inside FlowRunner', async () => {
    const { env: testEnv, targetDir } = await createOracleEnv(
      {
        captureCommand: 'echo "golden-42" > "$AAMF_ORACLE_DIR/expected.txt"',
        differentialCommand: 'diff -u "$AAMF_ORACLE_DIR/expected.txt" "$AAMF_TARGET_PATH/actual.txt"',
      },
      async (inv) => {
        await writeFile(join(targetDir, 'actual.txt'), 'golden-42\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      2,
    );

    // Seed mismatched target output before oracle-verify runs
    await writeFile(join(targetDir, 'actual.txt'), 'wrong-0\n', 'utf-8');

    const flow = defineFlow<MigrationFlowContext>('oracle-test-flow', [
      conditional<MigrationFlowContext>({
        id: 'oracle-capture',
        when: ctx => Boolean(ctx.context.config.oracle?.captureCommand),
        then: [
          step<MigrationFlowContext>({
            id: 'oracle-capture-run',
            run: async ctx => runOracleCapture(ctx.context, ctx.signal),
          }),
        ],
      }),
      conditional<MigrationFlowContext>({
        id: 'oracle-verify',
        dependsOn: ['oracle-capture'],
        when: ctx => Boolean(
          ctx.context.config.oracle?.verifyCommand ||
          ctx.context.config.oracle?.differentialCommand,
        ),
        then: [
          step<MigrationFlowContext>({
            id: 'oracle-verify-run',
            run: async ctx => runOracleVerifyWithRecovery(ctx.context, ctx.signal),
          }),
        ],
      }),
    ]);

    const runner = new FlowRunner<MigrationFlowContext>();
    const flowResult = await runner.run(flow, testEnv.ctx);
    expect(flowResult.status).toBe('completed');
    expect(testEnv.mockLauncher.invocations).toHaveLength(1);
    expect(testEnv.mockLauncher.invocations[0]!.agent).toBe('parity-failure-resolver');
  });
});
