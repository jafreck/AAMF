/**
 * Shared types, stop boundaries, and deterministic workspace helpers for the
 * AAMF 6-stage pipeline.
 *
 * @module pipeline/types
 */

import { copyFile, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type {
  ArchitectureProposal,
  ConsumerClusterHint,
  ProposalBoundaryReview,
  SourceIndexResult,
  SourceIndexService,
  TargetIndexService,
  UnitDagCriticalPathReport,
} from '../analysis/index.js';
import type {
  AgentLauncher,
  ArchitectOutput,
  LaunchAgentRequest,
  McpServerConfig,
  PromptAssembler,
  UnitPrefixInput,
} from '../agents/index.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import type { ObservabilityReport, ProgressReporter } from '../observability/index.js';
import {
  resolveSourceAssetRole,
  type AgentRole,
  type AssuranceLevel,
  type AuthoredDelta,
  type BoundaryContract,
  type CompilationUnitSpec,
  type CycleBreak,
  type DeclarativeWiringDelta,
  type FrozenPlan,
  type GateResult,
  type MigrationSpec,
  type SandboxExecutor,
  type SourceAsset,
  type UnitCertificate,
} from '../spec/index.js';
import {
  GateRunner,
  bindGate,
  buildDiagnosticPack,
  createCommandGate,
  type BoundGateStep,
  type ObligationLedger,
  type OracleRunner,
} from '../verification/index.js';
import {
  isPathInsidePrefix,
  type ExcludeMatcher,
  type MergeQueue,
  type RunLedger,
  type SpanStatus,
  type TreeDiffEntry,
  type WorkspaceGitRepo,
  type WorkspaceWorktreePool,
} from '../workspace/index.js';
export { isPathInsidePrefix, overlayScopedDelta } from '../workspace/index.js';
import { ensureDir } from '../util/fs.js';

/** Convert Git tree diff entries into an `AuthoredDelta` (`added`, `modified`, `deleted`). */
export function authoredDeltaFromDiffs(
  diffs: readonly Pick<TreeDiffEntry, 'path' | 'status'>[],
): AuthoredDelta {
  return {
    added: diffs.filter((d) => d.status === 'A').map((d) => d.path),
    modified: diffs.filter((d) => d.status === 'M' || d.status === 'T').map((d) => d.path),
    deleted: diffs.filter((d) => d.status === 'D').map((d) => d.path),
  };
}

export type StopBoundary =
  | 'plan'
  | 'skeleton'
  | 'oracle'
  | 'verified'
  | 'final'
  | `unit:${string}`;

export interface ParsedStopBoundary {
  readonly kind: 'plan' | 'skeleton' | 'unit' | 'oracle' | 'verified' | 'final';
  readonly unitId?: string;
}

export function parseStopBoundary(raw?: StopBoundary): ParsedStopBoundary {
  if (!raw || raw === 'final') return { kind: 'final' };
  if (raw === 'plan' || raw === 'skeleton' || raw === 'oracle' || raw === 'verified') {
    return { kind: raw };
  }
  if (raw.startsWith('unit:')) {
    const unitId = raw.slice('unit:'.length).trim();
    if (!unitId) {
      throw new Error(`Invalid stop boundary "${raw}": unit ID must be non-empty`);
    }
    return { kind: 'unit', unitId };
  }
  throw new Error(`Unsupported stop boundary: "${String(raw)}"`);
}

export interface Stage0Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly fingerprint: string;
  readonly obligationsSeeded: number;
  readonly oracleBaselineDir?: string;
  readonly oracleBaselineRef?: string;
}

export interface SchedulingRefinementPlanSnapshot {
  readonly totalEstimatedCost: number;
  readonly totalEstimatedLines: number;
  readonly unitCount: number;
  readonly taskCount: number;
  readonly unitsOnAllCriticalPaths: readonly string[];
  readonly units: UnitDagCriticalPathReport['units'];
}

export interface SchedulingRefinementRecord {
  readonly decision: 'skipped' | 'accepted' | 'rolled-back';
  readonly reason: string;
  readonly flaggedUnitId?: string;
  readonly candidateClusters?: readonly ConsumerClusterHint[];
  readonly originalEstimate: SchedulingRefinementPlanSnapshot;
  readonly refinedEstimate?: SchedulingRefinementPlanSnapshot;
  readonly unresolvedCallEdgeCount: number;
  readonly omittedOversizedSccCount: number;
}

export interface Stage1Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly proposal: ArchitectureProposal;
  readonly patternsMd: string;
  readonly charterMd: string;
  readonly boundaryReview?: ProposalBoundaryReview;
  readonly schedulingRefinement?: SchedulingRefinementRecord;
  readonly repairRounds: number;
  readonly unitCount: number;
}

export interface Stage2Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly plan: FrozenPlan;
  readonly cacheKey?: string;
  readonly cacheSeedPromoted: boolean;
}

export interface Stage3Output {
  readonly integratedTasks: readonly string[];
  readonly certifiedUnits: readonly UnitCertificate[];
  readonly safeCuts: readonly string[];
  readonly stoppedAtUnit?: string;
}

export interface Stage4Output {
  readonly oracleCommit: string;
  readonly oracleTree: string;
  readonly operatorOraclePassed: boolean;
  readonly synthesizedOracleVerified: boolean;
}

export interface Stage5Output {
  readonly verifiedCommit: string;
  readonly verifiedTree: string;
  readonly finalCommit: string;
  readonly finalTree: string;
  readonly assuranceLevel: AssuranceLevel;
  readonly assuranceReasons: readonly string[];
  readonly report: ObservabilityReport;
  readonly reportJsonPath: string;
  readonly reportMarkdownPath: string;
  readonly stoppedAtVerified: boolean;
}

export interface PipelineContext {
  readonly spec: MigrationSpec;
  readonly runId: string;
  readonly stateDir: string;
  readonly gitRepo: WorkspaceGitRepo;
  readonly ledger: RunLedger;
  readonly sandbox: SandboxExecutor;
  readonly worktreePool: WorkspaceWorktreePool;
  readonly mergeQueue: MergeQueue;
  readonly promptAssembler: PromptAssembler;
  readonly launcher: AgentLauncher;
  readonly languagePack: LanguagePack;
  readonly oracleRunner: OracleRunner;
  readonly obligationLedger: ObligationLedger;
  readonly progress: ProgressReporter;
  readonly logger: Logger;
  readonly targetIndex?: TargetIndexService;
  readonly sourceIndexService?: Pick<SourceIndexService, 'index'>;
  readonly excludeMatcher: ExcludeMatcher;
  readonly until?: StopBoundary;
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
  readonly taskGuidanceOverrides?: Readonly<Record<string, string>>;
  readonly synthesizedOracleConfig?: {
    readonly verifyCommand: string;
    readonly mutatedTargetDir: string;
    readonly sourceCommitOid: string;
    readonly capturedFromCommitOid: string;
  };
  readonly sessionId?: string;
  /** Set when resuming via `--from-safe-point <name>`. */
  readonly fromSafePoint?: string;
  readonly startSpan?: (
    input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
      readonly generation?: number;
    },
  ) => string;
  readonly endSpan?: (
    spanId: string,
    status: Exclude<SpanStatus, 'running'>,
    meta?: Record<string, unknown>,
  ) => void;
  readonly withSpan?: <T>(
    input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
      readonly generation?: number;
    },
    fn: (spanId: string) => Promise<T>,
  ) => Promise<T>;

  // Mutable stage-populated state
  sourceIndex?: SourceIndexResult;
  oracleBaselineDir?: string;
  hasCapturedBaseline?: boolean;
  proposal?: ArchitectureProposal;
  architectOutput?: ArchitectOutput;
  patternsMd?: string;
  charterMd?: string;
  boundaryReview?: ProposalBoundaryReview;
  frozenPlan?: FrozenPlan;
  cacheKey?: string;
  stage0?: Stage0Output;
  stage1?: Stage1Output;
  stage2?: Stage2Output;
  stage3?: Stage3Output;
  stage4?: Stage4Output;
  stage5?: Stage5Output;

  getGeneration(): number;
  getRunPlanHash(): string;
  getMcpServers(): Readonly<Record<string, McpServerConfig>> | undefined;
}

type StageAgentRequest<R extends AgentRole> = Pick<LaunchAgentRequest<R>,
  'role' | 'stage' | 'generation' | 'prompt' | 'taskId' | 'unitId' | 'difficulty' | 'attempt' | 'retryKind' | 'readOnlyDirs'
> & {
  readonly workspace: R extends 'architect' | 'auditor'
    ? string
    : { readonly path: string; readonly cacheDir?: string; readonly env: Readonly<Record<string, string | undefined>> };
};

export function launchStageAgent<R extends AgentRole>(
  ctx: PipelineContext,
  { workspace, readOnlyDirs, ...request }: StageAgentRequest<R>,
) {
  return ctx.launcher.launch<R>({
    ...request,
    cwd: typeof workspace === 'string' ? workspace : workspace.path,
    ...(typeof workspace === 'string' ? { writableDirs: [] } : {
      writableDirs: workspace.cacheDir ? [workspace.path, workspace.cacheDir] : [workspace.path],
      extraEnv: workspace.env,
    }),
    readOnlyDirs: [ctx.spec.source.path, ...(readOnlyDirs ?? [])],
    mcpServers: ctx.getMcpServers(),
    signal: ctx.signal,
  });
}

/**
 * Execute `fn` inside a structured telemetry activity span when `ctx.withSpan`
 * is provided, falling back transparently to direct execution for minimal test
 * contexts.
 */
export async function runWithSpan<T>(
  ctx: Pick<PipelineContext, 'withSpan'>,
  input: Omit<Parameters<RunLedger['startSpan']>[0], 'sessionId' | 'generation'> & {
    readonly generation?: number;
  },
  fn: (spanId: string) => Promise<T>,
): Promise<T> {
  if (ctx.withSpan) {
    return ctx.withSpan(input, fn);
  }
  return fn('');
}

const OS_METADATA_EXCLUDES: ReadonlySet<string> = new Set([
  '.DS_Store',
  'Thumbs.db',
  'Desktop.ini',
]);

/**
 * Create a deterministic `ExcludeMatcher` for `GitWorkspaceRepo.writeTreeFromDir`
 * excluding `.git`, OS metadata junk (`.DS_Store`, `Thumbs.db`, `Desktop.ini`,
 * AppleDouble `._*`), language pack `excludedDirs`, and `buildOutputMarkers`.
 */
export function createLanguageExcludeMatcher(pack: LanguagePack): ExcludeMatcher {
  const excludedSet = new Set<string>([
    '.git',
    ...pack.excludedDirs.map((d) => d.replace(/\/+$/, '')),
    ...pack.buildOutputMarkers.map((m) => m.dir.replace(/\/+$/, '')),
  ]);
  return (relPosixPath: string, isDir: boolean): boolean => {
    const segments = relPosixPath.split('/');
    for (const seg of segments) {
      if (excludedSet.has(seg)) return true;
    }
    const base = basename(relPosixPath);
    if (!isDir && (OS_METADATA_EXCLUDES.has(base) || base.startsWith('._'))) {
      return true;
    }
    if (isDir && excludedSet.has(base)) return true;
    return false;
  };
}

/**
 * Resolve a compilation unit's package name from manifest files on disk via
 * `LanguagePack.resolveUnitPackageName`, falling back to `unit.packageName` or
 * `unit.id`.
 */
export async function resolveUnitPackageName(
  pack: LanguagePack,
  worktreeRoot: string,
  unit: CompilationUnitSpec,
): Promise<string> {
  if (pack.resolveUnitPackageName) {
    const unitDir = join(worktreeRoot, unit.targetPath);
    const resolved = await pack.resolveUnitPackageName({
      readUnitFile: async (relativePath: string) => {
        const clean = posix.normalize(relativePath.replaceAll('\\', '/'));
        if (clean.startsWith('..') || clean.startsWith('/')) return undefined;
        try {
          return await readFile(join(unitDir, clean), 'utf-8');
        } catch {
          return undefined;
        }
      },
    });
    if (resolved) return resolved;
  }
  return unit.packageName ?? unit.id;
}

/** Expand `{unit}` placeholder in unit-scoped commands safely. */
export function expandUnitCommand(template: string, packageName: string): string {
  return template.replaceAll('{unit}', packageName);
}

export const AUTO_GENERATED_LOCKFILES: readonly string[] = [
  'Cargo.lock',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'go.sum',
  'poetry.lock',
  'uv.lock',
];

/**
 * Restore auto-generated root lockfiles (e.g. `Cargo.lock`) back to their
 * `baseTreeOid` state before snapshotting a worktree so toolchain-side lockfile
 * refreshes never trigger ownership violations outside `unit.targetPath`.
 */
export async function restoreAutoGeneratedLockfiles(
  ctx: PipelineContext,
  baseTreeOid: string,
  worktreePath: string,
  lockfiles: readonly string[] = AUTO_GENERATED_LOCKFILES,
): Promise<void> {
  const baseEntries = await ctx.gitRepo.readTreeEntries(baseTreeOid);
  for (const lockName of lockfiles) {
    const absPath = join(worktreePath, lockName);
    const baseEntry = baseEntries.get(lockName);
    if (baseEntry) {
      const content = await ctx.gitRepo.readBlob(baseEntry.oid);
      await writeFile(absPath, content, 'utf-8');
    } else {
      await rm(absPath, { force: true });
    }
  }
}

function hasManifestWiring(delta: DeclarativeWiringDelta): boolean {
  return Boolean(
    (delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0)
    || (delta.manifestEntries && Object.keys(delta.manifestEntries).length > 0),
  );
}

export interface DeclarativeWiringOptions {
  readonly allowedLocalDepPaths?: readonly string[];
  readonly disallowedWorkspaceDepNames?: readonly string[];
}

/**
 * Compute declarative `manifestDeps` constraints for `unit` from the frozen
 * unit DAG: only transitive upstream prerequisite units may be referenced as
 * local path dependencies, and all non-upstream units (including `unit` itself)
 * are disallowed as workspace/package references.
 */
export function buildUnitWiringDepConstraints(
  plan: FrozenPlan,
  unit: CompilationUnitSpec,
): DeclarativeWiringOptions {
  const unitById = new Map(plan.units.map((u) => [u.id, u]));
  const upstreamIds = new Set<string>();
  const visit = (id: string): void => {
    for (const depId of unitById.get(id)?.dependsOn ?? []) {
      if (depId === unit.id || upstreamIds.has(depId)) continue;
      upstreamIds.add(depId);
      visit(depId);
    }
  };
  visit(unit.id);

  const allowedLocalDepPaths: string[] = [];
  const disallowedWorkspaceDepNames = new Set<string>();
  for (const candidate of plan.units) {
    if (upstreamIds.has(candidate.id)) {
      allowedLocalDepPaths.push(candidate.targetPath);
    } else {
      disallowedWorkspaceDepNames.add(candidate.id);
      if (candidate.packageName) {
        disallowedWorkspaceDepNames.add(candidate.packageName);
      }
    }
  }
  return {
    allowedLocalDepPaths,
    disallowedWorkspaceDepNames: [...disallowedWorkspaceDepNames],
  };
}

/**
 * Temporarily apply declarative wiring deltas and scoped `syncModuleTree`
 * inside a verification worktree (for Wide-Unit Step B leaves or unwired WIP
 * verification) without mutating committed Git trees.
 */
export async function applyTemporaryUnitWiring(input: {
  readonly ctx: PipelineContext;
  readonly worktreePath: string;
  readonly unitTargetPath: string;
  readonly treeOid: string;
  readonly treeEntries?: ReadonlyMap<string, unknown>;
  readonly wiringDeltas: readonly DeclarativeWiringDelta[];
  readonly activeWiringDelta?: {
    readonly delta: DeclarativeWiringDelta;
    readonly authoredDelta: AuthoredDelta;
  };
  readonly options?: DeclarativeWiringOptions;
}): Promise<{ readonly applied: boolean; readonly manifestWiringApplied: boolean }> {
  const { ctx, worktreePath, unitTargetPath, treeOid, wiringDeltas, activeWiringDelta, options } = input;
  let applied = false;
  let manifestWiringApplied = false;

  for (const delta of wiringDeltas) {
    await applyDeclarativeWiring(
      worktreePath,
      delta,
      { added: [], modified: [], deleted: [] },
      ctx.languagePack,
      unitTargetPath,
      ctx.logger,
      options,
    );
    applied = true;
    if (hasManifestWiring(delta)) manifestWiringApplied = true;
  }
  if (activeWiringDelta) {
    await applyDeclarativeWiring(
      worktreePath,
      activeWiringDelta.delta,
      activeWiringDelta.authoredDelta,
      ctx.languagePack,
      unitTargetPath,
      ctx.logger,
      options,
    );
    applied = true;
    if (hasManifestWiring(activeWiringDelta.delta)) manifestWiringApplied = true;
  }
  if (ctx.languagePack.syncModuleTree) {
    const entries = input.treeEntries ?? (await ctx.gitRepo.readTreeEntries(treeOid));
    const unitAbsFiles = [...entries.keys()]
      .filter((p) => isPathInsidePrefix(p, unitTargetPath))
      .map((p) => join(worktreePath, p));
    if (unitAbsFiles.length > 0) {
      await ctx.languagePack.syncModuleTree(worktreePath, ctx.logger, {
        onlyFiles: unitAbsFiles,
      });
      applied = true;
    }
  }
  return { applied, manifestWiringApplied };
}

/**
 * Run deterministic unit-level command gates (`unitBuild`, `unitTest`, and
 * optionally `lint`) for API evolution verification and WIP health checks.
 */
export async function runUnitCommandGates(input: {
  readonly ctx: PipelineContext;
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

async function resolveUnitBarrelRelPath(unitRoot: string, pack: LanguagePack): Promise<string | undefined> {
  if (pack.unitRootBarrels.length === 0) return undefined;
  const candidates = pack.usesSrcSubdir
    ? [
        ...pack.unitRootBarrels.filter((b) => b.startsWith('src/')),
        ...pack.unitRootBarrels.filter((b) => !b.startsWith('src/')),
      ]
    : [...pack.unitRootBarrels];

  for (const rel of candidates) {
    try {
      await readFile(join(unitRoot, rel), 'utf-8');
      return rel;
    } catch {
      // Try next barrel candidate
    }
  }
  return candidates[0];
}

function normalizeGenericLine(line: string): string {
  return line.trim().replace(/\s+/g, ' ');
}

const CARGO_DEP_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const CARGO_DEPS_HEADER_RE = /^[ \t]*\[dependencies\][ \t]*(?:#[^\r\n]*)?\r?$/m;
const FORBIDDEN_JS_DEP_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizeCargoDepName(name: string): string {
  return name.trim().toLowerCase().replaceAll('_', '-');
}

function validateLocalManifestDepPath(
  rawPath: string,
  worktreeDir: string,
  unitRoot: string,
  allowedLocalDepPaths?: readonly string[],
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return 'empty local dependency path';
  if (hasControlChars(trimmed)) return 'local dependency path contains control characters';
  if (isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\')) {
    return `absolute or drive-prefixed path "${trimmed}" is forbidden`;
  }
  const normalizedRel = trimmed.replaceAll('\\', '/');
  const absWorktree = resolve(worktreeDir);
  const absUnitRoot = resolve(unitRoot);
  const absTarget = resolve(absUnitRoot, normalizedRel);
  const relToWorktree = relative(absWorktree, absTarget);
  if (relToWorktree === '..' || relToWorktree.startsWith(`..${sep}`) || isAbsolute(relToWorktree)) {
    return `path "${trimmed}" escapes worktree root`;
  }
  if (absTarget === absUnitRoot) {
    return `path "${trimmed}" references the unit itself`;
  }
  if (allowedLocalDepPaths !== undefined) {
    const allowed = allowedLocalDepPaths.some(
      (p) => resolve(absWorktree, p.replaceAll('\\', '/')) === absTarget,
    );
    if (!allowed) {
      return `path "${trimmed}" is not an allowed upstream prerequisite unit path`;
    }
  }
  return undefined;
}

type TomlInlineValue = string | boolean | readonly string[];

function parseTomlStringToken(
  input: string,
  start: number,
): { readonly value: string; readonly next: number } | undefined {
  const quote = input[start];
  if (quote === "'") {
    const end = input.indexOf("'", start + 1);
    if (end === -1) return undefined;
    return { value: input.slice(start + 1, end), next: end + 1 };
  }
  if (quote !== '"') return undefined;
  let out = '';
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === '\\') {
      i += 1;
      if (i >= input.length) return undefined;
      const esc = input[i]!;
      switch (esc) {
        case '"': out += '"'; i += 1; break;
        case '\\': out += '\\'; i += 1; break;
        case 'b': out += '\b'; i += 1; break;
        case 't': out += '\t'; i += 1; break;
        case 'n': out += '\n'; i += 1; break;
        case 'f': out += '\f'; i += 1; break;
        case 'r': out += '\r'; i += 1; break;
        case 'u': {
          const hex = input.slice(i + 1, i + 5);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return undefined;
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
          out += String.fromCodePoint(cp);
          i += 5;
          break;
        }
        case 'U': {
          const hex = input.slice(i + 1, i + 9);
          if (!/^[0-9A-Fa-f]{8}$/.test(hex)) return undefined;
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
          out += String.fromCodePoint(cp);
          i += 9;
          break;
        }
        default:
          return undefined;
      }
    } else {
      out += ch;
      i += 1;
    }
  }
  return undefined;
}

/**
 * Dependency-free single-line TOML inline-table parser/validator for Cargo
 * `manifestDeps` entries. Allows bare keys (`/^[A-Za-z0-9_-]+$/`) and values
 * limited to valid basic/literal strings, booleans, or flat string arrays,
 * rejecting trailing tokens/comments or malformed syntax.
 */
function parseTomlInlineTable(raw: string): Map<string, TomlInlineValue> | undefined {
  if (!raw.startsWith('{')) return undefined;
  const len = raw.length;
  let i = 1;
  const skipWs = (): void => {
    while (i < len && (raw[i] === ' ' || raw[i] === '\t')) i += 1;
  };
  skipWs();
  if (i >= len || raw[i] === '}') return undefined;

  const fields = new Map<string, TomlInlineValue>();
  let tableClosed = false;
  while (i < len) {
    skipWs();
    const keyStart = i;
    while (i < len && /[A-Za-z0-9_-]/.test(raw[i]!)) i += 1;
    if (i === keyStart) return undefined;
    const key = raw.slice(keyStart, i);
    if (fields.has(key)) return undefined;

    skipWs();
    if (raw[i] !== '=') return undefined;
    i += 1;
    skipWs();
    if (i >= len) return undefined;

    let value: TomlInlineValue;
    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const str = parseTomlStringToken(raw, i);
      if (!str) return undefined;
      value = str.value;
      i = str.next;
    } else if (raw.startsWith('true', i) && !/[A-Za-z0-9_-]/.test(raw[i + 4] ?? '')) {
      value = true;
      i += 4;
    } else if (raw.startsWith('false', i) && !/[A-Za-z0-9_-]/.test(raw[i + 5] ?? '')) {
      value = false;
      i += 5;
    } else if (ch === '[') {
      i += 1;
      skipWs();
      const items: string[] = [];
      let arrayClosed = false;
      if (raw[i] === ']') {
        i += 1;
        arrayClosed = true;
      } else {
        while (i < len) {
          const item = parseTomlStringToken(raw, i);
          if (!item) return undefined;
          items.push(item.value);
          i = item.next;
          skipWs();
          if (raw[i] === ',') {
            i += 1;
            skipWs();
            if (raw[i] === ']') {
              i += 1;
              arrayClosed = true;
              break;
            }
            continue;
          }
          if (raw[i] === ']') {
            i += 1;
            arrayClosed = true;
            break;
          }
          return undefined;
        }
      }
      if (!arrayClosed) return undefined;
      value = items;
    } else {
      return undefined;
    }

    fields.set(key, value);
    skipWs();
    if (raw[i] === ',') {
      i += 1;
      skipWs();
      if (i >= len || raw[i] === '}') return undefined;
      continue;
    }
    if (raw[i] === '}') {
      i += 1;
      tableClosed = true;
      break;
    }
    return undefined;
  }

  if (!tableClosed) return undefined;
  skipWs();
  if (i !== len) return undefined;
  return fields;
}

function extractCargoDependenciesSection(cargo: string): string {
  const lines = cargo.split(/\r?\n/);
  const sectionLines: string[] = [];
  let inDeps = false;
  for (const line of lines) {
    if (/^[ \t]*\[dependencies\][ \t]*(?:#.*)?$/.test(line)) {
      inDeps = true;
      continue;
    }
    if (inDeps) {
      if (/^[ \t]*\[/.test(line)) {
        inDeps = false;
        continue;
      }
      sectionLines.push(line);
    }
  }
  return sectionLines.join('\n');
}

/**
 * Apply declarative `wiringDelta` inside a verification worktree (outside the
 * writer lock). Delegates root barrel merging to `pack.mergeBarrelWiring` when
 * available (falling back to safe line-normalized export deduplication without
 * injecting comment syntax), and applies manifest dependency additions
 * deterministically without giving workers direct write access to protected
 * manifests or root barrels.
 */
export async function applyDeclarativeWiring(
  worktreeDir: string,
  delta: DeclarativeWiringDelta,
  _authoredDelta: AuthoredDelta,
  pack: LanguagePack,
  unitTargetPath?: string,
  logger?: Logger,
  options?: DeclarativeWiringOptions,
): Promise<void> {
  const unitRoot = unitTargetPath ? join(worktreeDir, unitTargetPath) : worktreeDir;

  // 1. Barrel exports / module declarations (prefer active existing barrel on disk)
  const barrelRel = await resolveUnitBarrelRelPath(unitRoot, pack);
  if (barrelRel && ((delta.modules && delta.modules.length > 0) || (delta.exports && delta.exports.length > 0))) {
    const barrelPath = join(unitRoot, barrelRel);
    let existing = '';
    try {
      existing = await readFile(barrelPath, 'utf-8');
    } catch {
      await ensureDir(dirname(barrelPath));
    }

    if (pack.mergeBarrelWiring) {
      const merged = pack.mergeBarrelWiring({
        existingContent: existing,
        barrelRelPath: barrelRel,
        modules: delta.modules ?? [],
        exports: delta.exports ?? [],
      });
      for (const warning of merged.warnings) {
        if (/already (?:bound|declared|exported)/i.test(warning)) {
          logger?.debug(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        } else {
          logger?.warn(`Barrel wiring (${pack.id}:${barrelRel}): ${warning}`);
        }
      }
      if (merged.changed) {
        await writeFile(barrelPath, merged.content, 'utf-8');
      }
    } else {
      if (delta.modules && delta.modules.length > 0) {
        logger?.debug(
          `Skipping declarative modules [${delta.modules.join(', ')}] for pack "${pack.id}" (no mergeBarrelWiring hook registered)`,
        );
      }
      const existingNormalized = new Set(
        existing
          .split(/\r?\n/)
          .map(normalizeGenericLine)
          .filter((l) => l.length > 0),
      );
      const linesToAppend: string[] = [];
      for (const exp of delta.exports ?? []) {
        const trimmed = exp.trim();
        if (!trimmed) continue;
        const normalized = normalizeGenericLine(trimmed);
        if (existingNormalized.has(normalized)) continue;
        existingNormalized.add(normalized);
        linesToAppend.push(trimmed);
      }
      if (linesToAppend.length > 0) {
        const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
        await writeFile(barrelPath, `${existing}${sep}${linesToAppend.join('\n')}\n`, 'utf-8');
      }
    }
  }

  // 2. Manifest dependency additions (Cargo.toml / package.json)
  if (delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0) {
    if (pack.id === 'rust') {
      const cargoPath = join(unitRoot, 'Cargo.toml');
      try {
        let cargo = await readFile(cargoPath, 'utf-8');
        if (!CARGO_DEPS_HEADER_RE.test(cargo)) {
          cargo = `${cargo.trimEnd()}\n\n[dependencies]\n`;
        }
        const depsSection = extractCargoDependenciesSection(cargo);
        const disallowedCargoNames = options?.disallowedWorkspaceDepNames
          ? new Set(options.disallowedWorkspaceDepNames.map(normalizeCargoDepName))
          : undefined;
        const additions: string[] = [];

        for (const [dep, ver] of Object.entries(delta.manifestDeps)) {
          if (!CARGO_DEP_NAME_RE.test(dep)) {
            logger?.warn(`Manifest wiring (rust): skipping invalid Cargo dependency name "${dep}"`);
            continue;
          }
          if (typeof ver !== 'string' || hasControlChars(ver)) {
            logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with control characters`);
            continue;
          }
          const trimmed = ver.trim();
          if (!trimmed) {
            logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with empty spec`);
            continue;
          }

          const esc = dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const inDepsSectionRe = new RegExp(`^[ \\t]*["']?${esc}["']?[ \\t]*(?:=|\\.)`, 'm');
          const subtableRe = new RegExp(`^[ \\t]*\\[dependencies\\.["']?${esc}["']?(?:\\]|\\.)`, 'm');
          if (inDepsSectionRe.test(depsSection) || subtableRe.test(cargo)) {
            continue;
          }

          if (trimmed.startsWith('{')) {
            const parsed = parseTomlInlineTable(trimmed);
            if (!parsed) {
              logger?.warn(`Manifest wiring (rust): skipping malformed Cargo inline table for "${dep}": ${trimmed}`);
              continue;
            }
            if (parsed.has('path')) {
              const pathVal = parsed.get('path');
              if (typeof pathVal !== 'string') {
                logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with non-string path`);
                continue;
              }
              const pathErr = validateLocalManifestDepPath(
                pathVal,
                worktreeDir,
                unitRoot,
                options?.allowedLocalDepPaths,
              );
              if (pathErr) {
                logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" (${pathErr})`);
                continue;
              }
            }
            const hasPackageField = parsed.has('package');
            const pkgAlias = hasPackageField ? parsed.get('package') : undefined;
            if (
              hasPackageField
              && (typeof pkgAlias !== 'string' || hasControlChars(pkgAlias) || !CARGO_DEP_NAME_RE.test(pkgAlias))
            ) {
              logger?.warn(`Manifest wiring (rust): skipping Cargo dependency "${dep}" with invalid package alias`);
              continue;
            }
            if (
              disallowedCargoNames
              && (disallowedCargoNames.has(normalizeCargoDepName(dep))
                || (typeof pkgAlias === 'string' && disallowedCargoNames.has(normalizeCargoDepName(pkgAlias))))
            ) {
              logger?.warn(
                `Manifest wiring (rust): skipping Cargo dependency "${dep}" referencing non-upstream workspace unit`,
              );
              continue;
            }
            additions.push(`${dep} = ${trimmed}`);
          } else {
            if (disallowedCargoNames?.has(normalizeCargoDepName(dep))) {
              logger?.warn(
                `Manifest wiring (rust): skipping Cargo dependency "${dep}" referencing non-upstream workspace unit`,
              );
              continue;
            }
            let normalized = trimmed;
            if (
              normalized.length >= 2
              && ((normalized.startsWith('"') && normalized.endsWith('"'))
                || (normalized.startsWith("'") && normalized.endsWith("'")))
            ) {
              normalized = normalized.slice(1, -1);
            }
            if (!normalized || /["'\\#{}[\]=]/.test(normalized)) {
              logger?.warn(`Manifest wiring (rust): skipping unsafe Cargo version spec for "${dep}": ${ver}`);
              continue;
            }
            additions.push(`${dep} = "${normalized}"`);
          }
        }
        if (additions.length > 0) {
          cargo = cargo.replace(CARGO_DEPS_HEADER_RE, (match) => `${match}\n${additions.join('\n')}`);
          await writeFile(cargoPath, cargo, 'utf-8');
        }
      } catch {
        // Cargo.toml absent in unit root; skip cleanly.
      }
    } else if (pack.id === 'typescript' || pack.id === 'javascript') {
      const pkgPath = join(unitRoot, 'package.json');
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) as Record<string, unknown>;
        const rawDeps = pkg['dependencies'];
        const deps: Record<string, string> =
          rawDeps && typeof rawDeps === 'object' && !Array.isArray(rawDeps)
            ? { ...(rawDeps as Record<string, string>) }
            : {};
        const disallowedJsNames = options?.disallowedWorkspaceDepNames
          ? new Set(options.disallowedWorkspaceDepNames.map((n) => n.trim().toLowerCase()))
          : undefined;
        let changed = false;

        for (const [dep, ver] of Object.entries(delta.manifestDeps)) {
          if (
            !dep
            || dep !== dep.trim()
            || FORBIDDEN_JS_DEP_KEYS.has(dep)
            || hasControlChars(dep)
          ) {
            logger?.warn(`Manifest wiring (${pack.id}): skipping unsafe package dependency name "${dep}"`);
            continue;
          }
          if (typeof ver !== 'string' || !ver.trim() || hasControlChars(ver)) {
            logger?.warn(`Manifest wiring (${pack.id}): skipping unsafe version spec for "${dep}"`);
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(deps, dep)) continue;

          const trimmedVer = ver.trim();
          const lowerVer = trimmedVer.toLowerCase();
          if (lowerVer.startsWith('file:') || lowerVer.startsWith('link:')) {
            const rawLocalPath = trimmedVer.slice(trimmedVer.indexOf(':') + 1);
            const pathErr = validateLocalManifestDepPath(
              rawLocalPath,
              worktreeDir,
              unitRoot,
              options?.allowedLocalDepPaths,
            );
            if (pathErr) {
              logger?.warn(`Manifest wiring (${pack.id}): skipping package dependency "${dep}" (${pathErr})`);
              continue;
            }
          } else if (lowerVer.startsWith('workspace:')) {
            const wsSpec = trimmedVer.slice(trimmedVer.indexOf(':') + 1).trim();
            if (wsSpec.startsWith('.') || wsSpec.includes('/') || wsSpec.includes('\\')) {
              const pathErr = validateLocalManifestDepPath(
                wsSpec,
                worktreeDir,
                unitRoot,
                options?.allowedLocalDepPaths,
              );
              if (pathErr) {
                logger?.warn(`Manifest wiring (${pack.id}): skipping workspace path dependency "${dep}" (${pathErr})`);
                continue;
              }
            } else if (disallowedJsNames?.has(dep.toLowerCase())) {
              logger?.warn(
                `Manifest wiring (${pack.id}): skipping workspace dependency "${dep}" referencing non-upstream unit`,
              );
              continue;
            }
          }

          deps[dep] = trimmedVer;
          changed = true;
        }
        if (changed) {
          pkg['dependencies'] = deps;
          await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
        }
      } catch {
        // package.json absent; skip cleanly.
      }
    }
  }
}

/**
 * Materialize declared `spec.source.assets` entries whose resolved asset role
 * is `'deliverable'` and that specify a safe relative `targetPath`, copying
 * from `sourceRoot` into `targetDir`. Never copies `fixture`, `schema`, or
 * `reference` assets (such as `test/` or `parse.y`). Existing files in
 * `targetDir` are preserved. Returns relative POSIX paths copied into `targetDir`.
 */
export async function materializeDeclaredAssets(
  sourceRoot: string,
  assets: readonly SourceAsset[],
  targetDir: string,
  logger?: Logger,
): Promise<string[]> {
  const materialized: string[] = [];
  const absSourceRoot = resolve(sourceRoot);
  const absTargetRoot = resolve(targetDir);

  for (const asset of assets) {
    if (resolveSourceAssetRole(asset) !== 'deliverable' || !asset.targetPath) continue;
    const srcRel = asset.path.replaceAll('\\', '/').replace(/^\.\//, '');
    const dstRel = asset.targetPath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (
      !srcRel
      || !dstRel
      || isAbsolute(asset.path)
      || isAbsolute(asset.targetPath)
      || /^[A-Za-z]:/.test(srcRel)
      || /^[A-Za-z]:/.test(dstRel)
      || srcRel.split('/').includes('..')
      || dstRel.split('/').includes('..')
    ) {
      logger?.warn(
        `Skipping declared asset with unsafe path (path="${asset.path}", targetPath="${asset.targetPath}")`,
      );
      continue;
    }

    const srcAbs = resolve(absSourceRoot, srcRel);
    const dstAbs = resolve(absTargetRoot, dstRel);
    const srcRelCheck = relative(absSourceRoot, srcAbs);
    const dstRelCheck = relative(absTargetRoot, dstAbs);
    if (
      srcRelCheck.startsWith('..')
      || isAbsolute(srcRelCheck)
      || dstRelCheck.startsWith('..')
      || isAbsolute(dstRelCheck)
    ) {
      logger?.warn(
        `Skipping declared asset escaping workspace root (path="${asset.path}", targetPath="${asset.targetPath}")`,
      );
      continue;
    }

    try {
      const srcInfo = await stat(srcAbs);
      if (!srcInfo.isFile()) continue;
    } catch {
      logger?.warn(`Declared source asset "${asset.path}" not found at "${srcAbs}"; skipping`);
      continue;
    }

    const alreadyPresent = await stat(dstAbs).then(() => true, () => false);
    if (alreadyPresent) continue;

    await ensureDir(dirname(dstAbs));
    await copyFile(srcAbs, dstAbs);
    materialized.push(posix.normalize(dstRel));
  }

  return materialized;
}

/**
 * Format relevant cross-unit `cycleBreaks` (matching `fromUnit`, `toUnit`, or
 * `units`) and boundary contracts for a compilation unit into a deterministic,
 * path-agnostic Layer 2 prefix section.
 */
export function formatUnitCrossUnitContracts(
  unit: CompilationUnitSpec,
  plan: Pick<FrozenPlan, 'cycleBreaks' | 'boundaryContracts'>,
  fallbackCycleBreaks?: readonly CycleBreak[],
): string | undefined {
  const allCycleBreaks =
    plan.cycleBreaks && plan.cycleBreaks.length > 0
      ? plan.cycleBreaks
      : (fallbackCycleBreaks ?? []);
  const relevantCycleBreaks = allCycleBreaks.filter(
    (cb) =>
      cb.fromUnit === unit.id
      || cb.toUnit === unit.id
      || Boolean(cb.units?.includes(unit.id)),
  );

  const depSet = new Set(unit.dependsOn);
  const relevantBoundaries: BoundaryContract[] = [];
  const seenBoundary = new Set<string>();
  for (const bc of plan.boundaryContracts ?? []) {
    if (bc.unitId !== unit.id && !depSet.has(bc.unitId)) continue;
    const key = `${bc.unitId}\0${bc.contract}`;
    if (seenBoundary.has(key)) continue;
    seenBoundary.add(key);
    relevantBoundaries.push(bc);
  }
  if (unit.externalContract) {
    const key = `${unit.id}\0${unit.externalContract}`;
    if (!seenBoundary.has(key)) {
      seenBoundary.add(key);
      relevantBoundaries.push({ unitId: unit.id, contract: unit.externalContract });
    }
  }

  if (relevantCycleBreaks.length === 0 && relevantBoundaries.length === 0) {
    return undefined;
  }

  const lines: string[] = [];
  if (relevantCycleBreaks.length > 0) {
    lines.push('### Explicit Cross-Unit Cycle Breaks');
    for (const cb of relevantCycleBreaks) {
      const extraUnits = cb.units && cb.units.length > 0 ? ` [units: ${cb.units.join(', ')}]` : '';
      lines.push(`- \`${cb.fromUnit}\` <-> \`${cb.toUnit}\`${extraUnits}: ${cb.contract}`);
    }
  }
  if (relevantBoundaries.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push('### Cross-Unit Boundary Contracts');
    for (const bc of relevantBoundaries) {
      const types = bc.sharedTypes && bc.sharedTypes.length > 0 ? ` (shared types: ${bc.sharedTypes.join(', ')})` : '';
      lines.push(`- \`${bc.unitId}\`: ${bc.contract}${types}`);
    }
  }
  return lines.join('\n');
}

/**
 * Register deterministic Layer 2 unit prefixes for every unit in `plan`,
 * propagating relevant cross-unit `cycleBreaks`, boundary contracts,
 * `charter.md`, and `patterns.md`.
 */
export function registerUnitPrefixesForPlan(
  promptAssembler: PromptAssembler,
  plan: Pick<FrozenPlan, 'units' | 'cycleBreaks' | 'boundaryContracts'>,
  options: {
    readonly charterMd?: string;
    readonly patternsMd?: string;
    readonly fallbackCycleBreaks?: readonly CycleBreak[];
    readonly upstreamApiSignaturesByUnit?: ReadonlyMap<string, string>;
  } = {},
): void {
  for (const unit of plan.units) {
    const crossUnitContracts = formatUnitCrossUnitContracts(
      unit,
      plan,
      options.fallbackCycleBreaks,
    );
    const upstreamApiSignatures = options.upstreamApiSignaturesByUnit?.get(unit.id);
    promptAssembler.registerUnitPrefix(unit.id, {
      architecture: `Unit \`${unit.id}\` (${unit.name}) at \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}`,
      ...(crossUnitContracts ? { crossUnitContracts } : {}),
      charterMd: options.charterMd,
      patternsMd: options.patternsMd,
      ...(upstreamApiSignatures ? { upstreamApiSignatures } : {}),
    });
  }
}

/**
 * Build a deterministic, run-invariant Layer 2 workspace prefix for Stage 4
 * full-workspace / multi-unit invocations (wave workers, lint-rescue, serial
 * resolvers, `workspace-seam` auditor, and finalization roles).
 *
 * Intentionally omits per-unit `sourceFiles` so large repositories stay compact
 * and every Stage 4 invocation shares an identical Layer 1 + Layer 2 prefix for
 * KV-cache reuse across concurrent workers and rounds.
 */
export function buildStage4WorkspaceUnitPrefix(
  ctx: Pick<PipelineContext, 'frozenPlan' | 'proposal' | 'charterMd' | 'patternsMd'>,
): UnitPrefixInput | undefined {
  const plan = ctx.frozenPlan;
  let architecture: string | undefined;
  let crossUnitContracts: string | undefined;

  if (plan && plan.units.length > 0) {
    const sortedUnits = [...plan.units].sort((a, b) => a.id.localeCompare(b.id));
    architecture = sortedUnits
      .map((u) => {
        const deps = u.dependsOn.length > 0 ? u.dependsOn.join(', ') : 'none';
        const boundaryTag = u.isPublicBoundary ? ' [public-boundary]' : '';
        return `- \`${u.id}\` (${u.name}) at \`${u.targetPath}\` — depends on: ${deps}${boundaryTag}`;
      })
      .join('\n');

    const cycleBreaks = (
      plan.cycleBreaks && plan.cycleBreaks.length > 0
        ? plan.cycleBreaks
        : (ctx.proposal?.cycleBreaks ?? [])
    )
      .slice()
      .sort(
        (a, b) =>
          a.fromUnit.localeCompare(b.fromUnit)
          || a.toUnit.localeCompare(b.toUnit)
          || a.contract.localeCompare(b.contract),
      );

    const boundaries: BoundaryContract[] = [];
    const seenBoundary = new Set<string>();
    for (const bc of plan.boundaryContracts ?? []) {
      const key = `${bc.unitId}\0${bc.contract}`;
      if (seenBoundary.has(key)) continue;
      seenBoundary.add(key);
      boundaries.push(bc);
    }
    for (const u of sortedUnits) {
      if (!u.externalContract) continue;
      const key = `${u.id}\0${u.externalContract}`;
      if (seenBoundary.has(key)) continue;
      seenBoundary.add(key);
      boundaries.push({ unitId: u.id, contract: u.externalContract });
    }
    boundaries.sort(
      (a, b) => a.unitId.localeCompare(b.unitId) || a.contract.localeCompare(b.contract),
    );

    const contractLines: string[] = [];
    if (cycleBreaks.length > 0) {
      contractLines.push('### Explicit Cross-Unit Cycle Breaks');
      for (const cb of cycleBreaks) {
        const extraUnits = cb.units && cb.units.length > 0 ? ` [units: ${cb.units.join(', ')}]` : '';
        contractLines.push(`- \`${cb.fromUnit}\` <-> \`${cb.toUnit}\`${extraUnits}: ${cb.contract}`);
      }
    }
    if (boundaries.length > 0) {
      if (contractLines.length > 0) contractLines.push('');
      contractLines.push('### Cross-Unit Boundary Contracts');
      for (const bc of boundaries) {
        const types =
          bc.sharedTypes && bc.sharedTypes.length > 0
            ? ` (shared types: ${bc.sharedTypes.join(', ')})`
            : '';
        contractLines.push(`- \`${bc.unitId}\`: ${bc.contract}${types}`);
      }
    }
    if (contractLines.length > 0) {
      crossUnitContracts = contractLines.join('\n');
    }
  }

  const charterMd = ctx.charterMd?.trim() ? ctx.charterMd : undefined;
  const patternsMd = ctx.patternsMd?.trim() ? ctx.patternsMd : undefined;
  if (!architecture && !crossUnitContracts && !charterMd && !patternsMd) {
    return undefined;
  }

  return {
    ...(architecture ? { architecture } : {}),
    ...(crossUnitContracts ? { crossUnitContracts } : {}),
    ...(charterMd ? { charterMd } : {}),
    ...(patternsMd ? { patternsMd } : {}),
  };
}

/** Build a synthetic GateResult from a read-only AuditorOutput bound to `treeOid`. */
export function auditorOutputToGateResult(
  gateName: string,
  tier: 1 | 2 | 3,
  treeOid: string,
  durationMs: number,
  output: {
    readonly passed: boolean;
    readonly summary: string;
    readonly coverage: { readonly checkedFiles: readonly string[]; readonly checkedSymbols: readonly string[] };
    readonly findings: readonly GateResult['findings'][number][];
    readonly apiChangeRequest?: unknown;
  },
): GateResult {
  return {
    gateName,
    tier,
    passed: output.passed,
    treeOid,
    durationMs,
    findings: [...output.findings],
    evidence: {
      gateKind: 'semantic-audit',
      status: output.passed ? 'passed' : 'failed',
      summary: output.summary,
      checkedFiles: [...output.coverage.checkedFiles],
      checkedSymbols: [...output.coverage.checkedSymbols],
      ...(output.apiChangeRequest !== undefined ? { apiChangeRequest: output.apiChangeRequest } : {}),
    },
  };
}
