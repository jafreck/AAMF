/**
 * Shared types, stop boundaries, and deterministic workspace helpers for the
 * AAMF v2 5-stage pipeline.
 *
 * @module pipeline/types
 */

import { copyFile, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import type {
  ArchitectureProposal,
  ProposalBoundaryReview,
  SkeletonInventory,
  SourceIndexResult,
  SourceIndexService,
  TargetIndexService,
} from '../analysis/index.js';
import type {
  ArchitectOutput,
  McpServerConfig,
  V2AgentLauncher,
  V2PromptAssembler,
} from '../agents/index.js';
import type { LanguagePack } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import type { V2ObservabilityReport, V2ProgressReporter } from '../observability/index.js';
import {
  resolveSourceAssetRole,
  type AssuranceLevel,
  type AuthoredDelta,
  type CompilationUnitSpec,
  type DeclarativeWiringDelta,
  type FrozenPlan,
  type GateResult,
  type MigrationSpec,
  type PromotionReceipt,
  type SandboxExecutor,
  type SourceAsset,
  type UnitCertificate,
} from '../spec/index.js';
import type { ObligationLedger, OracleRunner } from '../verification/index.js';
import type {
  ExcludeMatcher,
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  WorktreePool,
} from '../workspace/index.js';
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

export interface Stage1Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly proposal: ArchitectureProposal;
  readonly patternsMd: string;
  readonly charterMd: string;
  readonly boundaryReview?: ProposalBoundaryReview;
  readonly repairRounds: number;
  readonly unitCount: number;
}

export interface Stage2Output {
  readonly safePointCommit: string;
  readonly safePointTree: string;
  readonly plan: FrozenPlan;
  readonly skeletonInventory: SkeletonInventory;
  readonly skippedContracts: boolean;
  readonly contractedUnitIds: readonly string[];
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
  readonly report: V2ObservabilityReport;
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
  readonly promptAssembler: V2PromptAssembler;
  readonly launcher: V2AgentLauncher;
  readonly languagePack: LanguagePack;
  readonly oracleRunner: OracleRunner;
  readonly obligationLedger: ObligationLedger;
  readonly progress: V2ProgressReporter;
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
  skeletonInventory?: SkeletonInventory;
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

/**
 * Create a deterministic `ExcludeMatcher` for `GitWorkspaceRepo.writeTreeFromDir`
 * excluding `.git`, language pack `excludedDirs`, and `buildOutputMarkers`.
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
    if (isDir && excludedSet.has(basename(relPosixPath))) return true;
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

function normalizeRustModuleName(raw: string): string {
  return raw
    .trim()
    .replace(/^(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+/, '')
    .replace(/;+$/, '')
    .trim();
}

function normalizeRustExportStmt(raw: string): string {
  const trimmed = raw.trim().replace(/;+$/, '').trim();
  if (/^(?:pub(?:\s*\([^)]*\))?\s+)?use\s+/.test(trimmed)) {
    return `${trimmed};`;
  }
  return `pub use ${trimmed};`;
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

/**
 * Apply declarative `wiringDelta` inside a verification worktree (outside the
 * writer lock). Handles Rust/TypeScript/generic module exports and manifest
 * dependency declarations deterministically without giving workers direct write
 * access to protected manifests or root barrels.
 */
export async function applyDeclarativeWiring(
  worktreeDir: string,
  delta: DeclarativeWiringDelta,
  _authoredDelta: AuthoredDelta,
  pack: LanguagePack,
  unitTargetPath?: string,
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

    const linesToAppend: string[] = [];
    for (const rawModName of delta.modules ?? []) {
      if (pack.id === 'rust') {
        const modName = normalizeRustModuleName(rawModName);
        if (!modName) continue;
        const alreadyDeclared = new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?mod\\s+${modName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*;`, 'm');
        const stmt = `pub mod ${modName};`;
        if (!alreadyDeclared.test(existing) && !linesToAppend.includes(stmt)) {
          linesToAppend.push(stmt);
        }
      } else {
        const stmt = pack.id === 'typescript' || pack.id === 'javascript'
          ? `export * from './${rawModName}.js';`
          : `// module: ${rawModName}`;
        if (!existing.includes(stmt) && !linesToAppend.includes(stmt)) linesToAppend.push(stmt);
      }
    }
    for (const exp of delta.exports ?? []) {
      const stmt = pack.id === 'rust'
        ? normalizeRustExportStmt(exp)
        : pack.id === 'typescript' || pack.id === 'javascript'
          ? (exp.startsWith('export ') ? exp : `export { ${exp} };`)
          : exp;
      if (!existing.includes(stmt) && !linesToAppend.includes(stmt)) linesToAppend.push(stmt);
    }

    if (linesToAppend.length > 0) {
      const sep = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      await writeFile(barrelPath, `${existing}${sep}${linesToAppend.join('\n')}\n`, 'utf-8');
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
