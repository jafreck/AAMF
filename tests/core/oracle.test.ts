import { describe, it, expect, afterEach } from 'vitest';
import { join, resolve } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { FlowRunner, defineFlow, conditional, step } from '@cadre-dev/framework/flow';
import { loadConfig } from '../../src/config/loader.js';
import {
  hasOracleVerification,
  runOracleCapture,
  runOracleVerify,
  runOracleVerifyWithRecovery,
  runUnitOracleVerify,
  runUnitOracleVerifyWithRecovery,
  summarizeOracleDiff,
} from '../../src/core/oracle.js';
import { MigrationError } from '../../src/flow/steps/shared.js';
import { PHASE } from '../../src/flow/phases.js';
import type { MigrationFlowContext } from '../../src/flow/context.js';
import {
  commitBaselineTargetFiles,
  setupFlowTest,
  makeAgentResult,
  makeTask,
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
  targetOverrides?: Partial<NonNullable<Parameters<typeof setupFlowTest>[1]>['target']>,
): Promise<{ env: FlowTestEnv; sourceDir: string; targetDir: string }> {
  const created = await setupFlowTest(
    launcherFn ?? (async inv => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId })),
    {
      oracle,
      target: {
        ...(targetOverrides ?? {}),
        git: { autoInit: true, authorName: 'Test', authorEmail: 'test@local.invalid' },
      },
      execution: { maxRetriesPerTask },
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

  it('kills and throws MigrationError when captureCommand exceeds execution.commandTimeout', async () => {
    const { env: testEnv } = await createOracleEnv({
      captureCommand: 'sleep 5',
    });
    testEnv.ctx.config.execution.commandTimeout = 80;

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
    await commitBaselineTargetFiles(testEnv);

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

describe('oracle.policyCommand and post-recovery verification gates', () => {
  it('detects configured whole-target oracle verification commands via hasOracleVerification', () => {
    expect(hasOracleVerification(undefined)).toBe(false);
    expect(hasOracleVerification({ captureCommand: 'echo cap' })).toBe(false);
    expect(hasOracleVerification({ policyCommand: 'echo policy' })).toBe(true);
    expect(hasOracleVerification({ verifyCommand: 'echo verify' })).toBe(true);
    expect(hasOracleVerification({ differentialCommand: 'echo diff' })).toBe(true);
  });

  it('runs oracle.policyCommand in target.outputPath and fails when policy is violated', async () => {
    const { env: testEnv, targetDir } = await createOracleEnv({
      policyCommand: 'test ! -f unsafe.flag || (echo "POLICY: unsafe forbidden" >&2; exit 1)',
    });

    const cleanResult = await runOracleVerify(testEnv.ctx);
    expect(cleanResult.passed).toBe(true);
    expect(cleanResult.outputPath).toContain(join('logs', 'commands', 'oracle'));

    await writeFile(join(targetDir, 'unsafe.flag'), 'unsafe {}', 'utf-8');
    const failedResult = await runOracleVerify(testEnv.ctx);
    expect(failedResult.passed).toBe(false);
    expect(failedResult.error).toContain('oracle policy command failed');
    expect(failedResult.diffSummary).toContain('POLICY: unsafe forbidden');
  });

  it('feeds post-recovery build/lint/test gate failures into the next recovery attempt before accepting', async () => {
    let attemptCount = 0;
    const { env: testEnv, targetDir } = await createOracleEnv(
      {
        verifyCommand: 'test -f oracle.ok || (echo "oracle missing" >&2; exit 1)',
      },
      async (inv) => {
        attemptCount++;
        await writeFile(join(targetDir, 'oracle.ok'), 'ok\n', 'utf-8');
        if (attemptCount === 1) {
          // Attempt 1 fixes oracle but breaks testCommand!
          await writeFile(join(targetDir, 'broken-test.flag'), 'broken\n', 'utf-8');
        } else {
          // Attempt 2 fixes testCommand while preserving oracle.ok
          await writeFile(join(targetDir, 'test.ok'), 'ok\n', 'utf-8');
        }
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      2,
      {
        buildCommand: 'test -f oracle.ok',
        lintCommand: 'echo lint-ok',
        testCommand: 'test -f test.ok || (echo "unit test regression" >&2; exit 1)',
      },
    );

    const completionRef = {
      executionId: 'aamf-migration/oracle-verify-run',
      flowId: 'aamf-migration',
      ownerPhase: PHASE.FINAL_PARITY,
    };
    const result = await runOracleVerifyWithRecovery(testEnv.ctx, testEnv.ctx.signal, completionRef);

    expect(result.passed).toBe(true);
    expect(attemptCount).toBe(2);
    expect(testEnv.mockLauncher.invocations).toHaveLength(2);
    // Second invocation received the verification-gate remediation context & log artifact
    const secondCtx = JSON.parse(await readFile(testEnv.mockLauncher.invocations[1]!.contextPath, 'utf-8')) as {
      payload?: {
        failureReport?: string;
        remediationContext?: {
          failureKind?: string;
          failureTarget?: { check?: string };
          priorAttempts?: Array<{ attempt: number }>;
        };
      };
    };
    expect(secondCtx.payload?.remediationContext?.failureKind).toBe('verification-gate');
    expect(secondCtx.payload?.remediationContext?.failureTarget?.check).toBe('verification-gate');
    expect(secondCtx.payload?.remediationContext?.priorAttempts).toHaveLength(1);
    expect(secondCtx.payload?.failureReport).toBeDefined();
    // completionRef was durably recorded in checkpoint
    expect(testEnv.checkpoint.hasCompletedExecution(completionRef)).toBe(true);
  });

  it('rolls back target edits and throws MigrationError when post-recovery build/test gate stays failing', async () => {
    const { env: testEnv, targetDir } = await createOracleEnv(
      {
        verifyCommand: 'test -f oracle.ok || (echo "oracle missing" >&2; exit 1)',
      },
      async (inv) => {
        // Resolver fixes oracle.ok but breaks buildCommand permanently
        await writeFile(join(targetDir, 'oracle.ok'), 'ok\n', 'utf-8');
        await writeFile(join(targetDir, 'src.txt'), 'broken-edit\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      1,
      {
        buildCommand: 'echo "compile error" >&2; exit 1',
      },
    );

    await writeFile(join(targetDir, 'src.txt'), 'original\n', 'utf-8');

    let caught: unknown;
    try {
      await runOracleVerifyWithRecovery(testEnv.ctx, testEnv.ctx.signal, {
        executionId: 'aamf-migration/post-refactor-oracle-verify-run',
        flowId: 'aamf-migration',
        ownerPhase: PHASE.IDIOMATIC,
      }, {
        phase: PHASE.IDIOMATIC,
        phaseName: 'Idiomatic Refactor',
        scopeId: 'phase-7-oracle-recovery',
        taskId: 'post-refactor-oracle-verify',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(MigrationError);
    const migrationErr = caught as MigrationError;
    expect(migrationErr.phaseId).toBe(PHASE.IDIOMATIC);
    expect(migrationErr.phaseName).toBe('Idiomatic Refactor');
    expect(migrationErr.message).toContain('build gate failed');
    // Shadow-Git rolled back broken resolver changes
    expect(await readFile(join(targetDir, 'src.txt'), 'utf-8')).toBe('original\n');
  });
});

describe('runUnitOracleVerify and runUnitOracleVerifyWithRecovery', () => {
  it('is a no-op when unitId is not configured in unitVerifyCommands', async () => {
    const { env: testEnv } = await createOracleEnv({
      unitVerifyCommands: { xxhash: 'echo xxhash-ok' },
    });

    const result = await runUnitOracleVerify(testEnv.ctx, 'fse');
    expect(result).toEqual({ passed: true });
  });

  it('runs unitVerifyCommands[unitId] and policyCommand in target.outputPath with AAMF_UNIT_ID', async () => {
    const { env: testEnv, targetDir } = await createOracleEnv({
      policyCommand: 'echo "policy-for-$AAMF_UNIT_ID" > policy.out',
      unitVerifyCommands: {
        xxhash: 'printf "%s|%s" "$(pwd -P)" "$AAMF_UNIT_ID" > unit.out && echo "xxhash-ok"',
      },
    });

    const result = await runUnitOracleVerify(testEnv.ctx, 'xxhash');
    expect(result.passed).toBe(true);
    expect(result.outputPath).toContain('unit-xxhash-');

    const unitOut = await readFile(join(targetDir, 'unit.out'), 'utf-8');
    expect(unitOut).toContain('|xxhash');
    expect(await readFile(join(targetDir, 'policy.out'), 'utf-8')).toBe('policy-for-xxhash\n');
  });

  it('recovers unit oracle failure with parity-failure-resolver and runs revalidateAfterFix', async () => {
    let revalidated = 0;
    const { env: testEnv, targetDir } = await createOracleEnv(
      {
        unitVerifyCommands: {
          xxhash: 'test -f xxhash.ok || (echo "xxhash mismatch" >&2; exit 1)',
        },
      },
      async (inv) => {
        await writeFile(join(targetDir, 'xxhash.ok'), 'ok\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      2,
    );

    const task = { ...makeTask('task-xxh'), compilationUnit: 'xxhash', sourceFiles: ['lib/common/xxhash.c'], targetFiles: ['crates/xxhash/src/lib.rs'] };
    const result = await runUnitOracleVerifyWithRecovery(testEnv.ctx, 'xxhash', testEnv.ctx.signal, {
      tasks: [task],
      revalidateAfterFix: async () => {
        revalidated++;
      },
    });

    expect(result.passed).toBe(true);
    expect(revalidated).toBe(1);
    expect(testEnv.mockLauncher.invocations).toHaveLength(1);
    expect(testEnv.mockLauncher.invocations[0]!.phase).toBe(PHASE.MIGRATION);
    expect(testEnv.mockLauncher.invocations[0]!.workItemId).toBe('unit-oracle-xxhash');
  });

  it('rejects and rolls back a real cheating patch that makes oracle exit 0 by breaking testCommand', async () => {
    const { env: testEnv, targetDir } = await createOracleEnv(
      undefined,
      async (inv) => {
        // Cheating patch: makes oracle-check.mjs exit 0 by hardcoding 'expected-output'
        // while breaking add(2, 3) === 5 checked by run-tests.mjs!
        await writeFile(
          join(targetDir, 'app.mjs'),
          [
            'export function add() { return 999; }',
            'export function cliOutput() { return "expected-output"; }',
            '',
          ].join('\n'),
          'utf-8',
        );
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      1,
    );

    const originalApp = [
      'export function add(a, b) { return a + b; }',
      'export function cliOutput() { return "wrong-output"; }',
      '',
    ].join('\n');
    await writeFile(join(targetDir, 'app.mjs'), originalApp, 'utf-8');
    await writeFile(
      join(targetDir, 'run-tests.mjs'),
      [
        "import { add } from './app.mjs';",
        'if (add(2, 3) !== 5) { console.error("unit test regression: add(2,3) !== 5"); process.exit(1); }',
        '',
      ].join('\n'),
      'utf-8',
    );
    await writeFile(
      join(targetDir, 'oracle-check.mjs'),
      [
        "import { cliOutput } from './app.mjs';",
        'if (cliOutput() !== "expected-output") { console.error("oracle mismatch"); process.exit(1); }',
        '',
      ].join('\n'),
      'utf-8',
    );

    testEnv.ctx.config.target.buildCommand = `${JSON.stringify(process.execPath)} --check app.mjs`;
    testEnv.ctx.config.target.testCommand = `${JSON.stringify(process.execPath)} run-tests.mjs`;
    testEnv.ctx.config.oracle = {
      verifyCommand: `${JSON.stringify(process.execPath)} oracle-check.mjs`,
    };

    const completionRef = {
      executionId: 'aamf-migration/oracle-verify-run',
      flowId: 'aamf-migration',
      ownerPhase: PHASE.FINAL_PARITY,
    };

    await expect(
      runOracleVerifyWithRecovery(testEnv.ctx, testEnv.ctx.signal, completionRef),
    ).rejects.toThrow(/test gate failed/i);

    // Must NOT mark completionRef complete and MUST roll back app.mjs to exact pre-recovery content.
    expect(testEnv.checkpoint.hasCompletedExecution(completionRef)).toBe(false);
    expect(await readFile(join(targetDir, 'app.mjs'), 'utf-8')).toBe(originalApp);
  });

  it('handles unit oracle recovery edge paths: failed resolver attempt, gate failure retry, exhaustion, and non-MigrationError propagation', async () => {
    // 1. Attempt 1: resolver fails; Attempt 2: revalidateAfterFix throws MigrationError; Attempt 3: succeeds
    let resolverAttempt = 0;
    let revalidateCalls = 0;
    const { env: env1, targetDir: dir1 } = await createOracleEnv(
      {
        unitVerifyCommands: {
          xxhash: 'test -f xxhash.ok || (echo "xxhash mismatch" >&2; exit 1)',
        },
      },
      async (inv) => {
        resolverAttempt++;
        if (resolverAttempt === 1) {
          return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'resolver crashed' });
        }
        await writeFile(join(dir1, 'xxhash.ok'), 'ok\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      3,
    );

    const res1 = await runUnitOracleVerifyWithRecovery(env1.ctx, 'xxhash', env1.ctx.signal, {
      revalidateAfterFix: async () => {
        revalidateCalls++;
        if (revalidateCalls === 1) {
          throw new MigrationError(PHASE.MIGRATION, 'Iterative Migration', {
            phase: PHASE.MIGRATION,
            name: 'Iterative Migration',
            success: false,
            duration: 0,
            error: 'unit post-recovery lint failed',
          });
        }
      },
    });
    expect(res1.passed).toBe(true);
    expect(resolverAttempt).toBe(3);
    expect(revalidateCalls).toBe(2);

    // 2. Non-MigrationError from revalidateAfterFix propagates immediately without retrying
    const { env: env2 } = await createOracleEnv(
      { unitVerifyCommands: { fse: 'exit 1' } },
      async (inv) => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId }),
      2,
    );
    await expect(
      runUnitOracleVerifyWithRecovery(env2.ctx, 'fse', env2.ctx.signal, {
        revalidateAfterFix: async () => {
          throw new TypeError('unexpected gate crash');
        },
      }),
    ).rejects.toThrow('unexpected gate crash');
    expect(env2.mockLauncher.invocations).toHaveLength(1);

    // 3. Exhausting unit oracle attempts throws MigrationError (and covers default source/target fallback)
    const { env: env3 } = await createOracleEnv(
      { unitVerifyCommands: { huf: 'echo "still broken" >&2; exit 1' } },
      async (inv) => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId }),
      2,
    );
    await expect(runUnitOracleVerifyWithRecovery(env3.ctx, 'huf', env3.ctx.signal)).rejects.toThrow(
      /Unit oracle verification for "huf" failed after 2 recovery attempt/,
    );
    expect(env3.mockLauncher.invocations).toHaveLength(2);
  });

  it('handles runOracleVerifyWithRecovery failed resolver retry, command timeout, and summarizeOracleDiff bounds', async () => {
    expect(summarizeOracleDiff('', '')).toBe('(no output)');
    const manyShortLines = Array.from({ length: 40 }, (_, i) => `line-${i}`).join('\n');
    expect(summarizeOracleDiff(manyShortLines, '', 5, 2000)).toContain('... (35 more line(s))');
    const longOutput = Array.from({ length: 40 }, (_, i) => `line-${i}: ${'x'.repeat(80)}`).join('\n');
    const summary = summarizeOracleDiff(longOutput, '', 5, 120);
    expect(summary).toContain('... (truncated)');

    // Timeout / killed branch in executeOracleCommand via short execution.commandTimeout
    const { env: timeoutEnv } = await createOracleEnv({
      verifyCommand: 'sleep 5',
    });
    timeoutEnv.ctx.config.execution.commandTimeout = 50;
    const timeoutRes = await runOracleVerify(timeoutEnv.ctx, timeoutEnv.ctx.signal);
    expect(timeoutRes.passed).toBe(false);
    expect(timeoutRes.error).toMatch(/hung|timed out/i);

    // Resolver fails attempt 1, succeeds attempt 2 in runOracleVerifyWithRecovery
    let attempts = 0;
    const { env: retryEnv, targetDir } = await createOracleEnv(
      { verifyCommand: 'test -f recovered.ok || (echo "not ready" >&2; exit 1)' },
      async (inv) => {
        attempts++;
        if (attempts === 1) {
          return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId, success: false, exitCode: 1, error: 'attempt 1 error' });
        }
        await writeFile(join(targetDir, 'recovered.ok'), 'ok\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      2,
    );
    const recovered = await runOracleVerifyWithRecovery(retryEnv.ctx, retryEnv.ctx.signal);
    expect(recovered.passed).toBe(true);
    expect(attempts).toBe(2);
  });

  it('restores pre-attempt tree on failed resolver attempt, forwards strategyApplied/resolverNotes, and enforces tokenBudget', async () => {
    let attempts = 0;
    const { env: testEnv, targetDir } = await createOracleEnv(
      { verifyCommand: 'test -f oracle.ok && ! test -f corrupt.tmp || (echo "oracle mismatch" >&2; exit 1)' },
      async (inv) => {
        attempts++;
        if (attempts === 1) {
          // Crashed resolver leaves corrupt.tmp on disk — must be restored before Attempt 2!
          await writeFile(join(targetDir, 'corrupt.tmp'), 'partial garbage\n', 'utf-8');
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            success: false,
            exitCode: 1,
            error: 'resolver crashed mid-edit',
          });
        }
        if (attempts === 2) {
          // Attempt 2 succeeds logically (preserving its edit) with structured metadata, but oracle still fails
          await writeFile(join(targetDir, 'step2.ok'), 'ok\n', 'utf-8');
          return makeAgentResult({
            agent: inv.agent,
            workItemId: inv.workItemId,
            extensions: {
              outputParsed: true,
              structuredOutput: {
                status: 'completed',
                strategyApplied: 'Added step2 marker',
                notes: 'Still need oracle.ok',
              },
            },
          });
        }
        // Attempt 3 sees step2.ok preserved AND corrupt.tmp cleaned up
        await writeFile(join(targetDir, 'oracle.ok'), 'ok\n', 'utf-8');
        return makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId });
      },
      3,
    );

    const result = await runOracleVerifyWithRecovery(testEnv.ctx, testEnv.ctx.signal);
    expect(result.passed).toBe(true);
    expect(attempts).toBe(3);

    // Attempt 3 context received Attempt 2's strategyApplied & resolverNotes in priorAttempts
    const thirdCtx = JSON.parse(await readFile(testEnv.mockLauncher.invocations[2]!.contextPath, 'utf-8')) as {
      payload?: {
        remediationContext?: {
          priorAttempts?: Array<{ attempt: number; strategyApplied?: string; resolverNotes?: string }>;
        };
      };
    };
    const attempt2Record = thirdCtx.payload?.remediationContext?.priorAttempts?.find(a => a.attempt === 2);
    expect(attempt2Record?.strategyApplied).toBe('Added step2 marker');
    expect(attempt2Record?.resolverNotes).toBe('Still need oracle.ok');

    // Budget enforcement inside runOracleVerifyWithRecovery
    const { env: budgetEnv } = await createOracleEnv(
      { verifyCommand: 'exit 1' },
      async (inv) => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId }),
      2,
    );
    budgetEnv.ctx.config.execution.tokenBudget = 100;
    budgetEnv.ctx.tokenTracker.record('code-migrator', 4, 200);
    await expect(runOracleVerifyWithRecovery(budgetEnv.ctx, budgetEnv.ctx.signal)).rejects.toThrow(
      /Token budget exceeded/,
    );
    expect(budgetEnv.mockLauncher.invocations).toHaveLength(0);
  });

  it('preserves final-parity-loop checkpoint when Phase 5 oracle rollback fires', async () => {
    const { env: testEnv } = await createOracleEnv(
      { verifyCommand: 'echo "mismatch" >&2; exit 1' },
      async (inv) => makeAgentResult({ agent: inv.agent, workItemId: inv.workItemId }),
      1,
    );
    const state = testEnv.checkpoint.getState();
    state.__flowCheckpoint = {
      flowId: 'aamf-migration',
      status: 'running',
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedExecutionIds: [
        'aamf-migration/final-parity-loop',
        'aamf-migration/final-parity-convergence-gate',
        'aamf-migration/oracle-verify',
        'aamf-migration/e2e-test-plan',
      ],
      outputs: {
        'final-parity-loop': { ok: true },
        'final-parity-convergence-gate': true,
        'oracle-verify': { passed: true },
        'e2e-test-plan': { suiteCount: 1 },
      },
      executionOutputs: {},
    };
    await testEnv.checkpoint.save(state);

    await expect(runOracleVerifyWithRecovery(testEnv.ctx, testEnv.ctx.signal)).rejects.toThrow(
      /Oracle verification failed/,
    );

    const after = testEnv.checkpoint.getState().__flowCheckpoint!;
    expect(after.completedExecutionIds).toContain('aamf-migration/final-parity-loop');
    expect(after.completedExecutionIds).toContain('aamf-migration/final-parity-convergence-gate');
    expect(after.completedExecutionIds).not.toContain('aamf-migration/oracle-verify');
    expect(after.completedExecutionIds).not.toContain('aamf-migration/e2e-test-plan');
  });
});

describe('zstd executable policy harness (verify-zstd-rust.mjs)', () => {
  const fixtureDir = resolve(import.meta.dirname ?? new URL('.', import.meta.url).pathname, '../fixtures/zstd-c-project');
  const harnessScript = join(fixtureDir, 'verify-zstd-rust.mjs');

  it('passes --policy on a clean safe-Rust workspace (including #![forbid(unsafe_code)] and package name zstd)', async () => {
    const { targetDir } = await createOracleEnv(undefined);
    await mkdir(join(targetDir, 'src'), { recursive: true });
    await mkdir(join(targetDir, 'target', 'debug'), { recursive: true });
    await writeFile(
      join(targetDir, 'Cargo.toml'),
      [
        '[package]',
        'name = "zstd"',
        'version = "0.1.0"',
        'edition = "2021"',
        '',
        '[dependencies]',
        'thiserror = "1"',
        '',
      ].join('\n'),
      'utf-8',
    );
    await writeFile(
      join(targetDir, 'src', 'lib.rs'),
      [
        '#![forbid(unsafe_code)]',
        '// Never use unsafe { ... }, *const u8, extern "C", or std::ffi here.',
        'use std::ffi::{OsStr, OsString};',
        'pub fn parse_arg(arg: &OsStr) -> OsString { arg.to_os_string() }',
        '/* Nested /* unsafe fn ignored() */ comment */',
        'pub fn parse<\'a>(input: &\'a [u8]) -> u32 {',
        '    let _note = "unsafe { } extern \\"C\\" *mut u8 std::ffi";',
        '    let _raw = r#"unsafe fn nope() {}"#;',
        '    u32::from_le_bytes([input[0], input[1], input[2], input[3]])',
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );
    // Files under target/ must be ignored by --policy
    await writeFile(join(targetDir, 'target', 'debug', 'generated.rs'), 'unsafe fn ignored() {}\n', 'utf-8');

    const res = spawnSync(process.execPath, [harnessScript, '--policy'], {
      cwd: targetDir,
      env: { ...process.env, AAMF_TARGET_PATH: targetDir },
      encoding: 'utf-8',
    });

    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Policy check passed');
    expect(res.stdout).toContain('0 violations');
  });

  it('fails --policy on unsafe Rust, raw pointers, extern "C", std::ffi/core::ffi, and prohibited crates', async () => {
    const { targetDir } = await createOracleEnv(undefined);
    await mkdir(join(targetDir, 'src'), { recursive: true });
    await writeFile(
      join(targetDir, 'Cargo.toml'),
      [
        '[package]',
        'name = "zstd-port"',
        'version = "0.1.0"',
        '',
        '[dependencies]',
        'zstd-sys = "2.0"',
        'libc = "0.2"',
        'my_alias = { package = "zstd-safe", version = "7" }',
        '',
        '[build-dependencies]',
        'cc = "1.0"',
        'bindgen = "0.69"',
        '',
      ].join('\n'),
      'utf-8',
    );
    await writeFile(
      join(targetDir, 'src', 'bad.rs'),
      [
        'use std::ffi::c_void;',
        'use core::ffi::c_int;',
        'extern "C" { fn foo(p: *const u8) -> *mut c_void; }',
        'pub unsafe fn bar(x: c_int) -> i32 {',
        '    unsafe { x as i32 }',
        '}',
        '',
      ].join('\n'),
      'utf-8',
    );

    const res = spawnSync(process.execPath, [harnessScript, '--policy'], {
      cwd: targetDir,
      env: { ...process.env, AAMF_TARGET_PATH: targetDir },
      encoding: 'utf-8',
    });

    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Policy check failed');
    expect(res.stderr).toContain('prohibited `unsafe` Rust construct');
    expect(res.stderr).toContain('prohibited raw pointer type');
    expect(res.stderr).toContain('prohibited extern "C" ABI declaration');
    expect(res.stderr).toContain('prohibited FFI import/usage');
    expect(res.stderr).toContain('prohibited dependency crate "zstd-sys"');
    expect(res.stderr).toContain('prohibited dependency crate "libc"');
    expect(res.stderr).toContain('prohibited renamed dependency crate "zstd-safe"');
    expect(res.stderr).toContain('prohibited dependency crate "cc"');
    expect(res.stderr).toContain('prohibited dependency crate "bindgen"');
  });

  it('loads migration.live.config.json cleanly with oracle policyCommand and differentialCommand', async () => {
    const loaded = await loadConfig(join(fixtureDir, 'migration.live.config.json'));
    expect(loaded.projectName).toBe('zstd-to-rust');
    expect(loaded.oracle?.policyCommand).toContain('verify-zstd-rust.mjs --policy');
    expect(loaded.oracle?.differentialCommand).toContain('verify-zstd-rust.mjs --differential');
  });
});
