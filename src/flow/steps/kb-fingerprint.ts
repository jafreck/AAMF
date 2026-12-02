/**
 * KB index input resolution and Lore fingerprint adapter.
 *
 * Delegates fingerprinting, hoisted SCIP binary discovery, executable
 * candidate resolution, source revision lookup, and persisted-embedding
 * verification directly to `@jafreck/lore`.
 */

import { resolve } from 'node:path';
import { realpath } from 'node:fs/promises';
import {
  LORE_VERSION,
  collectHoistedBinDirs,
  computeIndexFingerprint,
  computeIndexFingerprints,
  executableCandidates,
  hasPersistedEmbeddings as loreHasPersistedEmbeddings,
  resolveSourceRevision,
  type CollectHoistedBinDirsOptions,
  type IndexExecutionOptions,
  type IndexFingerprintOptions,
  type IndexInputFingerprints,
  type IndexValidationPolicy,
  type ScipScope,
  type SourceRevision,
  type WalkerConfig,
} from '@jafreck/lore';
import type { MigrationFlowContext } from '../context.js';

const loadLore = () => import('@jafreck/lore');
export type LoreModule = Awaited<ReturnType<typeof loadLore>>;

export const AAMF_INDEX_FINGERPRINT_KEY = 'aamf_index_fingerprint_v3';

export {
  collectHoistedBinDirs,
  executableCandidates,
  resolveSourceRevision,
  type CollectHoistedBinDirsOptions,
  type IndexFingerprintOptions as KbFingerprintOptions,
  type IndexInputFingerprints as KbInputFingerprints,
  type SourceRevision,
};

export async function computeKbInputFingerprints(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
): Promise<IndexInputFingerprints> {
  return computeIndexFingerprints(rootDir, walkerConfig, indexConfiguration);
}

export async function computeKbInputFingerprint(
  rootDir: string,
  walkerConfig: WalkerConfig,
  indexConfiguration: unknown,
  options: IndexFingerprintOptions = {},
): Promise<string> {
  return computeIndexFingerprint(rootDir, walkerConfig, indexConfiguration, options);
}

export function hasPersistedEmbeddings(
  lore: LoreModule,
  db: Parameters<LoreModule['getLoreMeta']>[0],
  embeddingModelName: string | undefined,
): boolean {
  if (typeof lore.hasPersistedEmbeddings === 'function') {
    return lore.hasPersistedEmbeddings(db, embeddingModelName);
  }
  return loreHasPersistedEmbeddings(db, embeddingModelName);
}

const INDEX_VALIDATION_POLICY = {
  profile: 'migration-grade' as const,
  thresholds: { minCallRefs: 1, maxSymbolLessFiles: 0 },
  requireStructuralIndex: true,
  requireValidSpans: true,
  requireIndexerSuccess: true,
  requireProvenance: true,
  requireExecutedCompilerDiagnostics: true,
} satisfies IndexValidationPolicy;

export interface KbIndexInputs {
  sourceRoot: string;
  sourceRevision: SourceRevision | null;
  walkerConfig: WalkerConfig;
  scipScope: ScipScope;
  execution: IndexExecutionOptions;
  embeddingModelName: string | undefined;
  validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' };
  fingerprintConfiguration: unknown;
  stableFingerprint: string;
  currentFingerprint: string;
}

export function resolveLoreExecutionOptions(
  configuredExecution: IndexExecutionOptions | undefined,
  projectRoot: string,
): IndexExecutionOptions {
  return {
    allowSubprocessExecution: configuredExecution?.allowSubprocessExecution ?? false,
    allowBuildExecution: configuredExecution?.allowBuildExecution ?? false,
    allowCustomIndexerCommands: configuredExecution?.allowCustomIndexerCommands ?? false,
    allowCustomLspCommands: configuredExecution?.allowCustomLspCommands ?? false,
    allowAutoInstall: configuredExecution?.allowAutoInstall ?? false,
    allowedCwdRoots: (configuredExecution?.allowedCwdRoots ?? [])
      .map(root => resolve(projectRoot, root)),
  };
}

export async function resolveKbIndexInputs(ctx: MigrationFlowContext): Promise<KbIndexInputs> {
  const resolvedSourcePath = resolve(ctx.projectRoot, ctx.config.source.path);
  const sourceRoot = await realpath(resolvedSourcePath).catch(() => resolvedSourcePath);
  const sourceRevision = await resolveSourceRevision(sourceRoot);
  const embCfg = ctx.config.options.kbIndex?.embeddings;
  const embeddingModelName = embCfg?.enabled
    ? (embCfg.model ?? 'Qwen/Qwen3-Embedding-0.6B') : undefined;
  const includeGlobs = [...ctx.config.source.includePatterns];
  const excludeGlobs = [...ctx.config.source.excludePatterns];
  const walkerConfig: WalkerConfig = {
    rootDir: sourceRoot,
    branch: ctx.config.source.branch,
    includeGlobs,
    excludeGlobs,
  };
  const scipScope: ScipScope = {
    languages: [...new Set(
      (ctx.config.source.languages ?? [ctx.config.source.language])
        .map(language => language.trim().toLowerCase()),
    )],
    includeGlobs,
    excludeGlobs,
  };
  const execution = resolveLoreExecutionOptions(
    ctx.config.options.kbIndex?.execution,
    ctx.projectRoot,
  );
  const entryPoints = ctx.config.source.entryPoints ?? [];
  const configuredValidation = ctx.config.options.kbIndex?.validation;
  const requiredGlobs = [...new Set([
    ...entryPoints,
    ...(configuredValidation?.requiredGlobs ?? []),
  ])];
  const validationPolicy: IndexValidationPolicy & { profile: 'migration-grade' } = {
    ...INDEX_VALIDATION_POLICY,
    ...configuredValidation,
    profile: 'migration-grade',
    includeGlobs,
    excludeGlobs,
    thresholds: {
      ...INDEX_VALIDATION_POLICY.thresholds,
      ...configuredValidation?.thresholds,
    },
    ...(requiredGlobs.length > 0 ? { requiredGlobs } : {}),
  };
  const fingerprintConfiguration = {
    loreVersion: LORE_VERSION,
    sourceLanguage: ctx.config.source.language,
    sourceLanguages: scipScope.languages,
    scipScope,
    embeddingModel: embeddingModelName,
    scip: true,
    lsp: false,
    execution,
    validation: validationPolicy,
  };
  const { current: currentFingerprint, stable: stableFingerprint } =
    await computeKbInputFingerprints(
      sourceRoot,
      walkerConfig,
      fingerprintConfiguration,
    );
  return {
    sourceRoot,
    sourceRevision,
    walkerConfig,
    scipScope,
    execution,
    embeddingModelName,
    validationPolicy,
    fingerprintConfiguration,
    stableFingerprint,
    currentFingerprint,
  };
}
