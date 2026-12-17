import type { CompilationUnitSpec, GateTier, SandboxExecutor } from '../spec/contracts.js';
import type { MigrationSpec } from '../spec/schema.js';
import type { LanguagePack } from '../languages/types.js';
import type { WorktreeLease } from '../workspace/index.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import { ensureDir } from '../util/fs.js';
import { GateRunner, bindGate, createCommandGate, type BoundGateStep } from './gate-runner.js';
import { buildDiagnosticPack } from './diagnostic-pack.js';
import { resolveUnitPackageName, expandUnitCommand } from '../languages/unit-manifest.js';
import type { GateResult } from '../spec/contracts.js';

export interface VerificationContext {
  readonly spec: MigrationSpec;
  readonly sandbox: SandboxExecutor;
  readonly languagePack: LanguagePack;
  readonly signal?: AbortSignal;
}

/**
 * Run deterministic unit-level command gates (`unitBuild`, `unitTest`, and
 * optionally `lint`) for API evolution verification and WIP health checks.
 */
export async function runUnitCommandGates(input: {
  readonly ctx: VerificationContext;
  readonly unit: CompilationUnitSpec;
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly namePrefix: string;
  readonly tier: 1 | 2;
  readonly includeLint?: boolean;
}): Promise<{
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly failedResults: readonly GateResult[];
  readonly summary: string;
}> {
  const { ctx, unit, worktreePath, treeOid, env, cacheDir, namePrefix, tier, includeLint = false } = input;
  if (cacheDir) {
    await ensureDir(cacheDir);
  }
  const unitPkg = await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
  const writableRoots = [worktreePath, ...(cacheDir ? [cacheDir] : [])];
  const offline = ctx.spec.verification.offlineVerify;
  const steps: BoundGateStep[] = [];
  const formatCmd = (tpl: string): string =>
    applyOfflineVerifyFlag(ctx.spec.target.language, expandUnitCommand(tpl, unitPkg), offline, ctx.spec.languages);

  const buildTpl = ctx.spec.target.commands.unitBuild ?? ctx.spec.target.commands.build;
  if (buildTpl) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${namePrefix}-build:${unit.id}`,
          tier,
          kind: 'build',
          command: formatCmd(buildTpl),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'build' },
      ),
    );
  }

  const testTpl = ctx.spec.target.commands.unitTest ?? ctx.spec.target.commands.test;
  if (testTpl) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${namePrefix}-test:${unit.id}`,
          tier,
          kind: 'test',
          command: formatCmd(testTpl),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'test', waiverScope: unit.id },
      ),
    );
  }

  if (includeLint && ctx.spec.target.commands.lint) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${namePrefix}-lint:${unit.id}`,
          tier,
          kind: 'lint',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.lint,
            offline,
            ctx.spec.languages,
          ),
          cwd: worktreePath,
          sandbox: ctx.sandbox,
          env,
          writableRoots,
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
          unitPackageName: unitPkg,
          relaxDeadCode: !ctx.spec.policy.strictDeadCodeLint,
        }),
        { treeOid },
        { gateKind: 'lint' },
      ),
    );
  }

  if (steps.length === 0) {
    return { passed: true, results: [], failedResults: [], summary: '' };
  }

  const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
  const summary = await runner.runAll(treeOid, steps);
  const pack = summary.passed ? undefined : buildDiagnosticPack(summary.failedResults);
  return {
    passed: summary.passed,
    results: summary.results,
    failedResults: summary.failedResults,
    summary: pack?.commandOutput ?? pack?.summary ?? '',
  };
}

/**
 * Construct the bound deterministic workspace gate steps (`build`, `lint`,
 * `test`) for a Stage 4 verification lease.
 */
export function buildWorkspaceDeterministicGateSteps(
  ctx: VerificationContext,
  lease: WorktreeLease,
  treeOid: string,
  scopeLabel: string,
  gateEnv?: Readonly<Record<string, string | undefined>>,
  options?: {
    readonly waiverScope?: string;
    readonly tiers?: Partial<Record<'build' | 'lint' | 'test', GateTier>>;
  },
): BoundGateStep[] {
  const steps: BoundGateStep[] = [];
  const offline = ctx.spec.verification.offlineVerify;
  const writableRoots = [lease.path, ...(lease.cacheDir ? [lease.cacheDir] : [])];

  if (ctx.spec.target.commands.build) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-build`,
          tier: options?.tiers?.build ?? 3,
          kind: 'build',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.build,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'build' },
      ),
    );
  }

  if (ctx.spec.target.commands.lint) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-lint`,
          tier: options?.tiers?.lint ?? 3,
          kind: 'lint',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.lint,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
          relaxDeadCode: false,
        }),
        { treeOid },
        { gateKind: 'lint' },
      ),
    );
  }

  if (ctx.spec.target.commands.test) {
    steps.push(
      bindGate(
        createCommandGate({
          name: `${scopeLabel}-test`,
          tier: options?.tiers?.test ?? 3,
          kind: 'test',
          command: applyOfflineVerifyFlag(
            ctx.spec.target.language,
            ctx.spec.target.commands.test,
            offline,
            ctx.spec.languages,
          ),
          cwd: lease.path,
          sandbox: ctx.sandbox,
          writableRoots,
          ...(gateEnv ? { env: gateEnv } : {}),
          timeoutMs: ctx.spec.verification.commandTimeoutMs,
          signal: ctx.signal,
          targetLanguage: ctx.spec.target.language,
          customPacks: ctx.spec.languages,
        }),
        { treeOid },
        { gateKind: 'test', waiverScope: options?.waiverScope ?? 'stage4' },
      ),
    );
  }

  return steps;
}


export const buildStage4DeterministicGateSteps = buildWorkspaceDeterministicGateSteps;
