/**
 * Shared types, stop boundaries, and deterministic workspace helpers for the
 * AAMF 5-stage pipeline.
 *
 * @module pipeline/types
 */

import { copyFile, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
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
  McpServerConfig,
  PromptAssembler,
} from '../agents/index.js';
import { applyOfflineVerifyFlag } from '../languages/registry.js';
import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import type { ObservabilityReport, ProgressReporter } from '../observability/index.js';
import {
  resolveSourceAssetRole,
  type AssuranceLevel,
  type AuthoredDelta,
  type BoundaryContract,
  type CompilationUnitSpec,
  type CycleBreak,
  type DeclarativeWiringDelta,
  type FrozenPlan,
  type GateResult,
  type MigrationSpec,
  type PromotionReceipt,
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
  type GitWorkspaceRepo,
  type MergeQueue,
  type RunLedger,
  type WorktreePool,
} from '../workspace/index.js';
export { isPathInsidePrefix, overlayScopedDelta } from '../workspace/index.js';
import { ensureDir } from '../util/fs.js';

export type StopBoundary =
  | 'plan'
  | 'skeleton'
  | 'verified'
  | 'final'
  | `unit:${string}`;

export interface ParsedStopBoundary {
  readonly kind: 'plan' | 'skeleton' | 'unit' | 'verified' | 'final';
  readonly unitId?: string;
}

export function parseStopBoundary(raw?: StopBoundary): ParsedStopBoundary {
  if (!raw || raw === 'final') return { kind: 'final' };
  if (raw === 'plan' || raw === 'skeleton' || raw === 'verified') {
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

export interface TaskExecutionOutput {
  readonly taskId: string;
  readonly unitId: string;
  readonly commitOid: string;
  readonly treeOid: string;
  readonly receipt: PromotionReceipt;
  readonly attempts: number;
  readonly audited: boolean;
}

export interface Stage3Output {
  readonly integratedTasks: readonly string[];
  readonly certifiedUnits: readonly UnitCertificate[];
  readonly safeCuts: readonly string[];
  readonly stoppedAtUnit?: string;
}

export interface Stage4Output {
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
  readonly gitRepo: GitWorkspaceRepo;
  readonly ledger: RunLedger;
  readonly sandbox: SandboxExecutor;
  readonly worktreePool: WorktreePool;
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

  getGeneration(): number;
  getRunPlanHash(): string;
  getMcpServers(): Readonly<Record<string, McpServerConfig>> | undefined;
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
): Promise<void> {
  const baseEntries = await ctx.gitRepo.readTreeEntries(baseTreeOid);
  for (const lockName of AUTO_GENERATED_LOCKFILES) {
    const absPath = join(worktreePath, lockName);
    const baseEntry = baseEntries.get(lockName);
    if (baseEntry) {
      const content = await ctx.gitRepo.readBlob(baseEntry.oid);
      await writeFile(absPath, content, 'utf-8');
    } else {
      await rm(absPath, { force: true }).catch(() => undefined);
    }
  }
}

function hasManifestWiring(delta: DeclarativeWiringDelta): boolean {
  return Boolean(
    (delta.manifestDeps && Object.keys(delta.manifestDeps).length > 0)
    || (delta.manifestEntries && Object.keys(delta.manifestEntries).length > 0),
  );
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
}): Promise<{ readonly applied: boolean; readonly manifestWiringApplied: boolean }> {
  const { ctx, worktreePath, unitTargetPath, treeOid, wiringDeltas, activeWiringDelta } = input;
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
        if (!cargo.includes('[dependencies]')) {
          cargo = `${cargo.trimEnd()}\n\n[dependencies]\n`;
        }
        const additions: string[] = [];
        for (const [dep, ver] of Object.entries(delta.manifestDeps)) {
          const re = new RegExp(`^\\s*${dep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`, 'm');
          if (!re.test(cargo)) {
            additions.push(`${dep} = "${ver}"`);
          }
        }
        if (additions.length > 0) {
          cargo = cargo.replace('[dependencies]', `[dependencies]\n${additions.join('\n')}`);
          await writeFile(cargoPath, cargo, 'utf-8');
        }
      } catch {
        // Cargo.toml absent in unit root; skip cleanly.
      }
    } else if (pack.id === 'typescript' || pack.id === 'javascript') {
      const pkgPath = join(unitRoot, 'package.json');
      try {
        const pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) as Record<string, unknown>;
        const deps = (pkg['dependencies'] as Record<string, string> | undefined) ?? {};
        for (const [dep, ver] of Object.entries(delta.manifestDeps)) {
          if (!(dep in deps)) deps[dep] = ver;
        }
        pkg['dependencies'] = deps;
        await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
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
  } = {},
): void {
  for (const unit of plan.units) {
    const crossUnitContracts = formatUnitCrossUnitContracts(
      unit,
      plan,
      options.fallbackCycleBreaks,
    );
    promptAssembler.registerUnitPrefix(unit.id, {
      architecture: `Unit \`${unit.id}\` (${unit.name}) at \`${unit.targetPath}\`\nDepends on: ${unit.dependsOn.join(', ') || 'none'}`,
      ...(crossUnitContracts ? { crossUnitContracts } : {}),
      charterMd: options.charterMd,
      patternsMd: options.patternsMd,
    });
  }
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
