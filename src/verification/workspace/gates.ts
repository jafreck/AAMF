import type { CompilationUnitSpec, GateTier, SandboxExecutor } from '../../spec/contracts.js';
import type { MigrationSpec } from '../../spec/schema.js';
import type { LanguagePack } from '../../languages/types.js';
import type { WorktreeLease } from '../../workspace/index.js';
import { applyOfflineVerifyFlag } from '../../languages/registry.js';
import { ensureDir } from '../../util/fs.js';
import { GateRunner, bindGate, createCommandGate, type BoundGateStep, type CommandGateConfig } from '../gate-runner.js';
import { buildDiagnosticPack } from '../diagnostic-pack.js';
import { resolveUnitPackageName, expandUnitCommand } from '../../languages/unit-manifest.js';
import type { GateResult } from '../../spec/contracts.js';

export interface VerificationContext {
  readonly spec: MigrationSpec;
  readonly sandbox: SandboxExecutor;
  readonly languagePack: LanguagePack;
  readonly signal?: AbortSignal;
}

export type VerificationScope =
  | { readonly kind: 'task'; readonly unit: CompilationUnitSpec; readonly taskId: string }
  | { readonly kind: 'unit'; readonly unit: CompilationUnitSpec }
  | { readonly kind: 'workspace'; readonly operation: 'convergence' | 'adopt' };

export interface VerificationCommand {
  readonly scope: VerificationScope;
  readonly kind: 'build' | 'lint' | 'test';
  readonly name: string;
  readonly tier: GateTier;
  readonly treeOid: string;
  readonly worktreePath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cacheDir?: string;
  readonly strictDeadCode?: boolean;
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  readonly command?: string;
  readonly packageName?: string;
}

/** Shared verification policy: command expansion, scope, evidence and waiver attribution. */
export class VerificationService {
  constructor(private readonly ctx: VerificationContext) {}

  command(input: VerificationCommand): BoundGateStep | undefined {
    const { scope, kind } = input;
    const commands = this.ctx.spec.target.commands;
    const raw = input.command ?? (scope.kind === 'workspace'
      ? commands[kind]
      : kind === 'build' ? commands.unitBuild ?? commands.build
        : kind === 'test' ? commands.unitTest ?? commands.test : commands.lint);
    if (!raw) return undefined;
    const packageName = scope.kind === 'workspace' ? undefined : input.packageName ?? scope.unit.packageName ?? scope.unit.id;
    const command = applyOfflineVerifyFlag(
      this.ctx.spec.target.language,
      packageName ? expandUnitCommand(raw, packageName) : raw,
      this.ctx.spec.verification.offlineVerify,
      this.ctx.spec.languages,
    );
    const config: CommandGateConfig = {
      name: input.name, tier: input.tier, kind, command,
      cwd: input.worktreePath, sandbox: this.ctx.sandbox,
      writableRoots: [input.worktreePath, ...(input.cacheDir ? [input.cacheDir] : [])],
      ...(input.env ? { env: input.env } : {}),
      timeoutMs: this.ctx.spec.verification.commandTimeoutMs, signal: this.ctx.signal,
      targetLanguage: this.ctx.spec.target.language, customPacks: this.ctx.spec.languages,
      ...(scope.kind !== 'workspace' && kind === 'lint' ? {
        unitPackageName: packageName,
        relaxDeadCode: input.strictDeadCode === undefined ? !this.ctx.spec.policy.strictDeadCodeLint : !input.strictDeadCode,
      } : {}),
    };
    return bindGate(createCommandGate(config), { treeOid: input.treeOid }, {
      gateKind: kind,
      waiverScope: kind === 'test'
        ? input.waiverScope ?? (scope.kind === 'task' ? scope.taskId : scope.kind === 'unit' ? scope.unit.id : scope.operation)
        : undefined,
      waiverScopes: kind === 'test' ? input.waiverScopes : undefined,
    });
  }

  workspace(lease: WorktreeLease, treeOid: string, label: string, env?: Readonly<Record<string, string | undefined>>, options?: Parameters<typeof buildWorkspaceDeterministicGateSteps>[5]): BoundGateStep[] {
    return buildWorkspaceDeterministicGateSteps(this.ctx, lease, treeOid, label, env, options);
  }

  unit(input: Parameters<typeof runUnitCommandGates>[0]): ReturnType<typeof runUnitCommandGates> {
    return runUnitCommandGates({ ...input, ctx: this.ctx });
  }
}

export function verificationService(ctx: VerificationContext & { readonly verification?: VerificationService }): VerificationService {
  return ctx.verification ?? new VerificationService(ctx);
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
  readonly packageName?: string;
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
  const unitPkg = input.packageName ?? await resolveUnitPackageName(ctx.languagePack, worktreePath, unit);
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
    readonly waiverScopes?: readonly string[];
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
        { gateKind: 'test', waiverScope: options?.waiverScope, waiverScopes: options?.waiverScopes },
      ),
    );
  }

  return steps;
}


export function buildStage4DeterministicGateSteps(
  ctx: VerificationContext, lease: WorktreeLease, treeOid: string, scopeLabel: string,
  gateEnv?: Readonly<Record<string, string | undefined>>,
): BoundGateStep[] {
  return buildWorkspaceDeterministicGateSteps(ctx, lease, treeOid, scopeLabel, gateEnv, { waiverScope: 'stage4' });
}
