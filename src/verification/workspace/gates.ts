import type { CompilationUnitSpec, FrozenPlan, GateFinding, GateResult, GateTier, SandboxExecutor } from '../../spec/contracts.js';
import type { MigrationSpec } from '../../spec/schema.js';
import type { LanguagePack, UnitManifestReader } from '../../languages/types.js';
import type { ExcludeMatcher, GitTreeReader, WorkspaceGitRepo, WorktreeLease } from '../../workspace/index.js';
import { isEditableManifestPath } from '../../workspace/manifests.js';
import { ensureDir } from '../../util/fs.js';
import { resolvePolicySpec } from '../../spec/schema.js';
import { GateRunner, bindGate, createCommandGate, createContractWitnessGate, type BoundGateStep } from '../gate-runner.js';
import { buildDiagnosticPack } from '../diagnostic-pack.js';
import { externalDepsGuardGate, prohibitedDepsGate, type ManifestFileContent } from '../static-gates.js';
import { resolveUnitPackageName, expandUnitCommand } from '../../languages/unit-manifest.js';
import { runRecordedGateExecution, type GateResultLedgerContext } from './ledger.js';

export function unavailableCertificationEvidence(results: readonly GateResult[]): GateFinding | undefined {
  for (const result of results) {
    if (result.passed) continue;
    const category = result.gateName === 'source-policy' ? 'source-policy-unavailable'
      : result.gateName === 'resolved-dependencies' ? 'resolved-dependency-evidence-unavailable'
        : undefined;
    const missing = category === undefined ? undefined : result.findings.find((finding) => finding.category === category);
    if (missing) return missing;
  }
  return undefined;
}

export interface VerificationContext {
  readonly spec: MigrationSpec;
  readonly sandbox: SandboxExecutor;
  readonly languagePack: LanguagePack;
  readonly signal?: AbortSignal;
}

export type VerificationScope =
  | { readonly kind: 'task'; readonly unit: CompilationUnitSpec; readonly taskId: string }
  | { readonly kind: 'unit'; readonly unit: CompilationUnitSpec }
  | { readonly kind: 'workspace'; readonly operation: 'scaffold' | 'convergence' | 'adopt' };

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
  /** Task lint is opt-in only for packs that can actually scope it to this unit. */
  readonly requireUnitScope?: boolean;
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  readonly command?: string;
  readonly packageName?: string;
  readonly testProbe?: { readonly kind: 'serial' } | { readonly kind: 'scoped'; readonly allowedWritePaths: readonly string[] };
}

export interface BoundVerificationCommand extends BoundGateStep {
  readonly command: string;
}

export interface UnitCommandInput {
  readonly ctx?: VerificationContext;
  readonly unit: CompilationUnitSpec;
  readonly worktreePath: string;
  readonly treeOid: string;
  readonly env: Readonly<Record<string, string>>;
  readonly cacheDir?: string;
  readonly namePrefix: string;
  readonly tier: 1 | 2;
  readonly includeLint?: boolean;
  readonly packageName?: string;
  readonly readUnitFile?: UnitManifestReader['readUnitFile'];
  readonly assertTreeUnchanged?: (afterGate?: string) => Promise<void>;
}

export interface WorkspaceGateOptions {
  readonly operation?: 'scaffold' | 'convergence' | 'adopt';
  readonly waiverScope?: string;
  readonly waiverScopes?: readonly string[];
  readonly tiers?: Partial<Record<'build' | 'lint' | 'test', GateTier>>;
}

export interface UnitBoundaryCommandInput {
  readonly unit: CompilationUnitSpec;
  readonly treeOid: string;
  readonly worktreePath: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cacheDir?: string;
  readonly packageName?: string;
  readonly tier?: GateTier;
}

/** Shared verification policy: command expansion, scope, evidence and waiver attribution. */
export class VerificationService {
  constructor(private readonly ctx: VerificationContext) {}

  resolvePackageName(unit: CompilationUnitSpec, worktreePath: string, readUnitFile?: UnitManifestReader['readUnitFile']): Promise<string> {
    return resolveUnitPackageName(this.ctx.languagePack, worktreePath, unit, readUnitFile);
  }

  private packageName(unit: CompilationUnitSpec, supplied?: string): string {
    return supplied ?? unit.packageName ?? unit.id;
  }

  private effectiveCommand(raw: string, packageName?: string): string {
    const command = packageName === undefined ? raw : expandUnitCommand(raw, packageName);
    return this.ctx.spec.verification.offlineVerify
      ? this.ctx.languagePack.applyOfflineVerifyFlag?.(command) ?? command
      : command;
  }

  command(input: VerificationCommand): BoundVerificationCommand | undefined {
    const { scope, kind } = input;
    const commands = this.ctx.spec.target.commands;
    const raw = input.command ?? (scope.kind === 'workspace'
      ? commands[kind]
      : kind === 'build' ? commands.unitBuild ?? commands.build
        : kind === 'test' ? commands.unitTest ?? commands.test : commands.lint);
    if (!raw) return undefined;
    const packageName = scope.kind === 'workspace' ? undefined : this.packageName(scope.unit, input.packageName);
    let command = this.effectiveCommand(raw, packageName);

    if (kind === 'lint' && scope.kind !== 'workspace') {
      const scoped = packageName ? this.ctx.languagePack.scopeUnitLintCommand?.(command, packageName) : undefined;
      if (input.requireUnitScope && scoped === undefined) return undefined;
      if (scoped !== undefined) command = scoped;
    }
    if (kind === 'lint') {
      const strict = input.strictDeadCode ?? (scope.kind === 'workspace' || this.ctx.spec.policy.strictDeadCodeLint);
      if (!strict) command = this.ctx.languagePack.relaxDeadCodeLintCommand?.(command) ?? command;
    }
    if (kind === 'test' && input.testProbe && scope.kind !== 'workspace') {
      const probe = input.testProbe;
      const derived = probe.kind === 'serial'
        ? this.ctx.languagePack.buildSerialTestCommand?.(command)
        : this.ctx.languagePack.buildScopedTestCommand?.(command, probe.allowedWritePaths, scope.unit.targetPath);
      if (derived === undefined) return undefined;
      command = derived;
    }

    const gate = createCommandGate({
      name: input.name, tier: input.tier, kind, command,
      languagePack: this.ctx.languagePack,
      testRunner: scope.kind === 'workspace'
        ? commands.testRunner
        : commands.unitTestRunner ?? commands.testRunner,
      cwd: input.worktreePath, sandbox: this.ctx.sandbox,
      writableRoots: [input.worktreePath, ...(input.cacheDir ? [input.cacheDir] : [])],
      ...(input.env ? { env: input.env } : {}),
      timeoutMs: this.ctx.spec.verification.commandTimeoutMs, signal: this.ctx.signal,
    });
    return {
      ...bindGate(gate, { treeOid: input.treeOid }, {
        gateKind: kind,
        waiverScope: kind === 'test'
          ? input.waiverScope ?? (scope.kind === 'task' ? scope.taskId : scope.kind === 'unit' ? scope.unit.id : scope.operation)
          : undefined,
        waiverScopes: kind === 'test' ? input.waiverScopes : undefined,
      }),
      command,
    };
  }

  /** A configured downstream boundary check is distinct from the ordinary unit build. */
  boundaryCheck(input: UnitBoundaryCommandInput): BoundVerificationCommand | undefined {
    const raw = this.ctx.spec.target.commands.unitBoundaryCheck;
    if (!raw || (!input.unit.isPublicBoundary && !input.unit.externalContract)) return undefined;
    const packageName = this.packageName(input.unit, input.packageName);
    const command = this.effectiveCommand(raw, packageName);
    const gate = createContractWitnessGate({
      name: `unit-boundary-check:${input.unit.id}`, tier: input.tier ?? 2, boundaryId: input.unit.id,
      witnessCommand: command, cwd: input.worktreePath, sandbox: this.ctx.sandbox,
      env: {
        ...input.env,
        AAMF_UNIT_ID: input.unit.id, AAMF_UNIT_PACKAGE: packageName, AAMF_UNIT_PATH: input.unit.targetPath,
      },
      writableRoots: [input.worktreePath, ...(input.cacheDir ? [input.cacheDir] : [])],
      timeoutMs: this.ctx.spec.verification.commandTimeoutMs, signal: this.ctx.signal,
    });
    return { ...bindGate(gate, { treeOid: input.treeOid }, { gateKind: 'contract-witness' }), command };
  }

  /** Attribute the public-boundary witness to its explicit check, or to the build when no check is configured. */
  publicBoundaryWitness(input: {
    readonly unit: CompilationUnitSpec;
    readonly treeOid: string;
    readonly build?: BoundVerificationCommand;
    readonly boundaryCheck?: BoundVerificationCommand;
    readonly tier?: GateTier;
  }): { readonly build?: BoundGateStep; readonly boundaryCheck?: BoundGateStep; readonly witness?: BoundGateStep } {
    const { unit, treeOid, build, boundaryCheck } = input;
    if (!unit.externalContract && !unit.isPublicBoundary) return { build, boundaryCheck };
    const configured = Boolean(this.ctx.spec.target.commands.unitBoundaryCheck);
    let buildPassed: boolean | undefined;
    let boundaryCheckPassed: boolean | undefined;
    const track = (step: BoundVerificationCommand | undefined, update: (passed: boolean) => void): BoundGateStep | undefined =>
      step && { ...step, run: async () => { const res = await step.run(); update(res.passed); return res; } };
    const tier = input.tier ?? 2;
    return {
      build: track(build, (passed) => { buildPassed = passed; }),
      boundaryCheck: track(boundaryCheck, (passed) => { boundaryCheckPassed = passed; }),
      witness: {
        name: `contract-witness:${unit.id}`, tier, gateKind: 'contract-witness',
        run: async (): Promise<GateResult> => {
          const passed = boundaryCheck
            ? boundaryCheckPassed === true && (!build || buildPassed === true)
            : !configured && build ? buildPassed === true : false;
          const reason = configured && !boundaryCheck
            ? 'configured unit-boundary-check was not supplied'
            : !build && !boundaryCheck
              ? 'no unit-build or unit-boundary-check was configured'
              : build && buildPassed !== true
                ? 'unit-build did not pass'
                : 'unit-boundary-check did not pass';
          return {
            gateName: `contract-witness:${unit.id}`, tier, passed, treeOid, durationMs: 0,
            findings: passed ? [] : [{
              id: `contract-witness:${unit.id}:witness-failed`, severity: 'critical', category: 'contract-witness-failure',
              message: `Public boundary witness '${unit.id}' failed because ${reason}`,
            }],
            evidence: {
              gateKind: 'contract-witness', boundaryId: unit.id,
              ...(boundaryCheck || (!configured && build) ? { witnessCommand: boundaryCheck?.command ?? build?.command } : {}),
              ...(boundaryCheck ? { boundaryGate: boundaryCheck.name } : !configured && build ? { reusedGate: build.name } : {}),
              exitCode: passed ? 0 : 1,
            },
          };
        },
      },
    };
  }

  workspace(lease: WorktreeLease, treeOid: string, label: string, env?: Readonly<Record<string, string | undefined>>, options?: WorkspaceGateOptions): BoundVerificationCommand[] {
    const steps: BoundVerificationCommand[] = [];
    const operation = options?.operation ?? (label === 'adopt' ? 'adopt' : 'convergence');
    for (const kind of ['build', 'lint', 'test'] as const) {
      const input: VerificationCommand = {
        scope: { kind: 'workspace', operation }, kind, name: `${label}-${kind}`, tier: options?.tiers?.[kind] ?? 3,
        treeOid, worktreePath: lease.path, env, cacheDir: lease.cacheDir,
        waiverScope: options?.waiverScope ?? (operation === 'adopt' ? 'adopt' : options?.operation === 'convergence' ? 'convergence' : ''),
        waiverScopes: options?.waiverScopes,
      };
      if (kind === 'build') {
        steps.push(...this.profileBuilds(input));
        continue;
      }
      const step = this.command(input);
      if (step) steps.push(step);
    }
    return steps;
  }

  /** One workspace build per host-available source build profile, each recording the profile it selected. */
  private profileBuilds(input: VerificationCommand): BoundVerificationCommand[] {
    const profiles = this.ctx.spec.source.buildProfiles.filter((p) => !p.platform || p.platform === process.platform);
    if (profiles.length === 0) {
      const step = this.command(input);
      return step ? [step] : [];
    }
    return profiles.flatMap((profile) => {
      const step = this.command({
        ...input, name: `${input.name}:${profile.name}`,
        env: { ...input.env, AAMF_BUILD_PROFILE: profile.name, AAMF_BUILD_PROFILE_DEFINES: profile.defines.join('\n') },
      });
      if (!step) return [];
      return [{
        ...step,
        run: async (): Promise<GateResult> => {
          const result = await step.run();
          return { ...result, evidence: { ...result.evidence, buildProfile: profile.name } };
        },
      }];
    });
  }

  unit(input: UnitCommandInput): ReturnType<typeof runUnitCommandGates> {
    return runUnitCommandGates({ ...input, ctx: this.ctx });
  }
}

export function verificationService(ctx: VerificationContext & { readonly verification?: VerificationService }): VerificationService {
  return ctx.verification ?? new VerificationService(ctx);
}

/** Run deterministic unit-level command gates for API evolution and WIP health checks. */
export async function runUnitCommandGates(input: UnitCommandInput & { readonly ctx: VerificationContext }): Promise<{
  readonly passed: boolean;
  readonly results: readonly GateResult[];
  readonly failedResults: readonly GateResult[];
  readonly summary: string;
}> {
  const { ctx, unit, worktreePath, treeOid, env, cacheDir, namePrefix, tier, includeLint = false } = input;
  if (cacheDir) await ensureDir(cacheDir);
  const service = verificationService(ctx);
  const packageName = input.packageName ?? await service.resolvePackageName(unit, worktreePath, input.readUnitFile);
  const steps: BoundGateStep[] = [];
  for (const kind of ['build', 'test', 'lint'] as const) {
    if (kind === 'lint' && !includeLint) continue;
    const step = service.command({
      scope: { kind: 'unit', unit }, kind, name: `${namePrefix}-${kind}:${unit.id}`, tier, treeOid, worktreePath, env, cacheDir, packageName,
    });
    if (step) steps.push(step);
  }
  if (steps.length === 0) return { passed: true, results: [], failedResults: [], summary: '' };
  const runner = new GateRunner({ waivers: ctx.spec.policy.waivers, assertTreeUnchanged: input.assertTreeUnchanged });
  const summary = await runner.runAll(treeOid, steps);
  const pack = summary.passed ? undefined : buildDiagnosticPack(summary.failedResults);
  return {
    passed: summary.passed, results: summary.results, failedResults: summary.failedResults,
    summary: pack?.commandOutput ?? pack?.summary ?? '',
  };
}

/** Construct the bound deterministic workspace gate steps for convergence or adoption. */
export function buildWorkspaceDeterministicGateSteps(
  ctx: VerificationContext, lease: WorktreeLease, treeOid: string, scopeLabel: string,
  gateEnv?: Readonly<Record<string, string | undefined>>, options?: WorkspaceGateOptions,
): BoundGateStep[] {
  return verificationService(ctx).workspace(lease, treeOid, scopeLabel, gateEnv, options);
}

export function buildStage4DeterministicGateSteps(
  ctx: VerificationContext, lease: WorktreeLease, treeOid: string, scopeLabel: string,
  gateEnv?: Readonly<Record<string, string | undefined>>,
): BoundGateStep[] {
  return buildWorkspaceDeterministicGateSteps(ctx, lease, treeOid, scopeLabel, gateEnv, convergenceWaiverOptions(4));
}

export interface ManifestPolicyContext extends VerificationContext {
  readonly gitRepo: GitTreeReader;
  readonly frozenPlan?: Pick<FrozenPlan, 'units'>;
}

interface WorkspaceTreeGuardContext {
  readonly gitRepo: Pick<WorkspaceGitRepo, 'writeTreeFromDir' | 'diffTrees'>;
  readonly excludeMatcher: ExcludeMatcher;
}

interface ConvergenceGateContext extends ManifestPolicyContext, Omit<WorkspaceTreeGuardContext, 'gitRepo'> {
  readonly gitRepo: ManifestPolicyContext['gitRepo'] & WorkspaceTreeGuardContext['gitRepo'];
}

export function workspaceTreeGuard(ctx: WorkspaceTreeGuardContext, lease: Pick<WorktreeLease, 'path'>, treeOid: string) {
  return async (afterGate?: string): Promise<void> => {
    const actualTree = await ctx.gitRepo.writeTreeFromDir(lease.path, ctx.excludeMatcher);
    if (actualTree === treeOid) return;
    const diffs = await ctx.gitRepo.diffTrees(treeOid, actualTree);
    const phase = afterGate ? `after gate '${afterGate}'` : 'before running gates';
    throw new Error(`Verification workspace differs from candidate ${treeOid} ${phase}: ${diffs.map((diff) => diff.path).join(', ')}`);
  };
}

export function manifestPolicyGates(
  ctx: VerificationContext, treeOid: string, manifests: readonly ManifestFileContent[], workspacePackageNames?: readonly string[],
): BoundGateStep[] {
  const policy = resolvePolicySpec(ctx.spec.policy);
  return [
    bindGate(prohibitedDepsGate, {
      treeOid, manifests, prohibitedDependencies: policy.prohibitedDependencies, languagePack: ctx.languagePack, waivers: policy.waivers,
    }, { gateKind: 'static' }),
    bindGate(externalDepsGuardGate, {
      treeOid, manifests, allowExternalDependencies: policy.allowExternalDependencies,
      allowedDependencies: policy.allowedDependencies, workspacePackageNames, languagePack: ctx.languagePack, waivers: policy.waivers,
    }, { gateKind: 'static' }),
  ];
}

/** Read manifest policy from the immutable candidate, not a possibly build-modified working copy. */
async function manifestPolicySteps(ctx: ManifestPolicyContext, treeOid: string, changedPaths?: readonly string[]): Promise<BoundGateStep[]> {
  if (changedPaths?.length === 0) return [];
  const entries = await ctx.gitRepo.readTreeEntries(treeOid);
  const paths = changedPaths ?? [...entries.keys()].filter((p) => isEditableManifestPath(p, ctx.languagePack));
  if (paths.length === 0) return [];
  const manifests = [];
  for (const path of paths) {
    const entry = entries.get(path);
    if (!entry) throw new Error(`Missing candidate manifest ${path} in tree ${treeOid}`);
    manifests.push({ path, content: await ctx.gitRepo.readBlob(entry.oid) });
  }
  const workspacePackageNames = (ctx.frozenPlan?.units ?? []).map((u) => u.packageName ?? u.id);
  return manifestPolicyGates(ctx, treeOid, manifests, workspacePackageNames);
}

export async function checkRecordedManifestPolicy(
  ctx: ManifestPolicyContext & GateResultLedgerContext, generation: number,
  stage: number, scopeId: string, treeOid: string, changedPaths?: readonly string[],
): Promise<readonly GateResult[]> {
  const steps = await manifestPolicySteps(ctx, treeOid, changedPaths);
  if (steps.length === 0) return [];
  const runner = new GateRunner({ waivers: ctx.spec.policy.waivers });
  const summary = await runRecordedGateExecution(ctx, generation, { stage, kind: 'stage', id: scopeId, treeOid },
    () => runner.runAll(treeOid, steps));
  return summary.failedResults;
}

export async function runConvergenceGates(
  ctx: ManifestPolicyContext,
  treeOid: string,
  steps: readonly BoundGateStep[],
  options: {
    changedManifestPaths?: readonly string[]; failFast: boolean;
    assertTreeUnchanged: (afterGate?: string) => Promise<void>; includeExecutionResults?: boolean;
  },
): Promise<{ passed: boolean; results: readonly GateResult[]; executionResults?: readonly GateResult[] }> {
  const manifestSteps = await manifestPolicySteps(ctx, treeOid, options.changedManifestPaths);
  const manifest = await new GateRunner({ waivers: ctx.spec.policy.waivers }).runAll(treeOid, manifestSteps);
  if (!manifest.passed) return {
    passed: false, results: manifest.failedResults,
    ...(options.includeExecutionResults ? { executionResults: manifest.results } : {}),
  };
  const summary = await new GateRunner({
    failFast: options.failFast, waivers: ctx.spec.policy.waivers, assertTreeUnchanged: options.assertTreeUnchanged,
  }).runAll(treeOid, steps);
  if (!options.includeExecutionResults) return summary;
  return { ...summary, executionResults: [...manifest.results, ...summary.results] };
}

export function convergenceWaiverOptions(stage: 4 | 5): { readonly waiverScope: string; readonly waiverScopes?: readonly string[] } {
  return stage === 5 ? { waiverScope: 'stage5', waiverScopes: ['stage4'] } : { waiverScope: 'stage4' };
}

/** Warm gates used for convergence-wave merges and remediation promotion. */
export async function runWarmDeterministicGates(
  ctx: ConvergenceGateContext, lease: WorktreeLease, treeOid: string, scopeLabel: string,
  changedManifestPaths?: readonly string[], waiverScope?: string, waiverScopes?: readonly string[],
  includeExecutionResults?: boolean,
) {
  const gateEnv = Object.keys(lease.env).length > 0 ? lease.env : undefined;
  const steps = verificationService(ctx).workspace(lease, treeOid, scopeLabel, gateEnv, { waiverScope, waiverScopes });
  return runConvergenceGates(ctx, treeOid, steps, {
    changedManifestPaths, failFast: true, assertTreeUnchanged: workspaceTreeGuard(ctx, lease, treeOid), includeExecutionResults,
  });
}
