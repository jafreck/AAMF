/**
 * @module core/target-indexer
 *
 * Manages incremental Lore indexing of the migrated target codebase.
 *
 * After each task's code-migrator commit, the runtime calls
 * `updateForFiles()` to re-index only the changed target files.
 * The resulting SQLite DB (`kb-target.db`) is served by a second
 * `KbServerProcess` instance so that agents can query the evolving
 * target codebase alongside the source index.
 */

import { rm } from 'node:fs/promises';
import type { IndexExecutionOptions } from '@jafreck/lore';
import type { Logger } from '../logging/logger.js';
import { getTargetIndexExcludeGlobs } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';

export interface TargetIndexBuilder {
  build(): Promise<void>;
  update(changedFiles: string[]): Promise<void>;
}

export interface TargetIndexerOptions {
  /** Host-trusted Lore execution grants (e.g. `allowSubprocessExecution`). */
  execution?: IndexExecutionOptions;
  /** Additional exclude globs merged with default target build-cache exclusions. */
  excludeGlobs?: readonly string[];
  /** Enable SCIP semantic indexing when constructing a builder. */
  scip?: boolean;
  /** Target language used to resolve pack-specific build-cache exclusions. */
  targetLanguage?: string;
  /** Optional custom/overridden language packs from `migration.config.json`. */
  customPacks?: LanguagePackOverrides;
}

export const DEFAULT_TARGET_EXCLUDE_GLOBS = getTargetIndexExcludeGlobs();

export type TargetIndexBuilderFactory = (
  dbPath: string,
  rootDir: string,
  options?: TargetIndexerOptions,
) => Promise<TargetIndexBuilder>;

interface PendingIndexRequest {
  files: string[];
  forceBuild: boolean;
  useScip: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const createLoreBuilder: TargetIndexBuilderFactory = async (dbPath, rootDir, options) => {
  const lore = await import('@jafreck/lore');
  const excludeGlobs = [...new Set([
    ...getTargetIndexExcludeGlobs(options?.targetLanguage, options?.customPacks),
    ...(options?.excludeGlobs ?? []),
  ])];
  return new lore.IndexBuilder(
    dbPath,
    { rootDir, excludeGlobs },
    undefined,
    {
      lsp: false,
      scip: options?.scip === true,
      ...(options?.execution ? { execution: options.execution } : {}),
    },
  );
};

export class TargetIndexer {
  private readonly dbPath: string;
  private readonly rootDir: string;
  private readonly logger: Logger;
  private readonly createBuilder: TargetIndexBuilderFactory;
  private readonly options: TargetIndexerOptions;
  private built = false;
  private hasIndexed = false;
  private scipFresh = false;
  private builder?: TargetIndexBuilder;
  private pending: PendingIndexRequest[] = [];
  private draining?: Promise<void>;
  private onFirstBuild?: () => Promise<void>;
  private onBuildReady?: () => Promise<void>;

  constructor(
    dbPath: string,
    rootDir: string,
    logger: Logger,
    createBuilder: TargetIndexBuilderFactory = createLoreBuilder,
    options: TargetIndexerOptions = {},
  ) {
    this.dbPath = dbPath;
    this.rootDir = rootDir;
    this.logger = logger;
    this.createBuilder = createBuilder;
    this.options = options;
  }

  /** Register a one-shot callback that fires once after the first build completes. */
  setOnFirstBuild(callback: () => Promise<void>): void {
    this.onFirstBuild = callback;
  }

  /**
   * Register a persistent callback invoked after every completed build, rebuild,
   * or incremental update so dependent services (such as the target KB server)
   * can be started or resurrected after rollbacks or transient startup failures.
   */
  setOnBuildReady(callback: () => Promise<void>): void {
    this.onBuildReady = callback;
  }

  /** Full build of the target index from scratch. */
  async build(options?: { scip?: boolean }): Promise<void> {
    return this.enqueue([], true, options?.scip === true);
  }

  /**
   * Perform a full semantic rebuild using SCIP (for compilation-unit boundaries)
   * when `options.execution.allowSubprocessExecution === true`. Falls back
   * gracefully to a tree-sitter build if subprocess execution is disabled or
   * SCIP fails so target indexing never blocks a migration.
   */
  async rebuildWithScip(): Promise<void> {
    return this.enqueue([], true, true);
  }

  /**
   * Incrementally update the target index for the given changed files.
   * If the index has never been built, performs a full build instead.
   */
  async updateForFiles(changedFiles: string[]): Promise<void> {
    if (changedFiles.length === 0) return;
    return this.enqueue(changedFiles, false, false);
  }

  /** Whether the target index DB has been built at least once. */
  get isBuilt(): boolean {
    return this.built;
  }

  /** Whether at least one target file has been indexed into the target KB. */
  get hasIndexedFiles(): boolean {
    return this.built && this.hasIndexed;
  }

  /** Whether a SCIP rebuild has completed since the last target index mutation. */
  get isScipFresh(): boolean {
    return this.scipFresh;
  }

  /** Mark the index as already built (for resume scenarios). */
  markBuilt(): void {
    this.built = true;
    this.hasIndexed = true;
    this.scipFresh = false;
  }

  /** Discard index state after a target rollback so stale code is never served. */
  async invalidate(): Promise<void> {
    this.builder = undefined;
    this.built = false;
    this.hasIndexed = false;
    this.scipFresh = false;
    await Promise.all([
      rm(this.dbPath, { force: true }),
      rm(`${this.dbPath}-wal`, { force: true }),
      rm(`${this.dbPath}-shm`, { force: true }),
    ]);
  }

  private enqueue(files: string[], forceBuild: boolean, useScip: boolean): Promise<void> {
    const request = new Promise<void>((resolve, reject) => {
      this.pending.push({ files: [...new Set(files)], forceBuild, useScip, resolve, reject });
    });
    this.ensureDrain();
    return request;
  }

  private ensureDrain(): void {
    if (this.draining) return;
    this.draining = Promise.resolve()
      .then(() => this.drain())
      .finally(() => {
        this.draining = undefined;
        if (this.pending.length > 0) this.ensureDrain();
      });
  }

  private async drain(): Promise<void> {
    while (this.pending.length > 0) {
      const requests = this.pending.splice(0);
      const files = [...new Set(requests.flatMap(request => request.files))].sort();
      const forceBuild = requests.some(request => request.forceBuild);
      const useScip = requests.some(request => request.useScip);

      try {
        await this.applyUpdate(files, forceBuild, useScip);
        for (const request of requests) request.resolve();
      } catch (error) {
        for (const request of requests) request.reject(error);
      }
    }
  }

  private async applyUpdate(files: string[], forceBuild: boolean, useScip: boolean): Promise<void> {
    if (useScip) {
      if (this.options.execution?.allowSubprocessExecution === true) {
        try {
          const scipBuilder = await this.createBuilder(
            this.dbPath,
            this.rootDir,
            { ...this.options, scip: true },
          );
          await scipBuilder.build();
          // Clear cached tree-sitter builder so future incremental updates open fresh state.
          this.builder = undefined;
          this.scipFresh = true;
          await this.markBuildComplete('Target index rebuilt with SCIP');
          return;
        } catch (error) {
          this.builder = undefined;
          this.logger.warn(
            `Target index SCIP rebuild failed; falling back to tree-sitter build: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        this.logger.debug(
          'Target index SCIP rebuild skipped (allowSubprocessExecution disabled); using tree-sitter build',
        );
      }
    }

    const builder = await this.getBuilder();
    if (!this.built || forceBuild) {
      try {
        await builder.build();
      } catch (error) {
        this.builder = undefined;
        this.built = false;
        this.hasIndexed = false;
        this.scipFresh = false;
        throw error;
      }
      this.scipFresh = useScip;
      await this.markBuildComplete(
        !this.built
          ? `Target index initial build (triggered by ${files.length} file(s))`
          : 'Target index rebuilt',
      );
      return;
    }

    await builder.update(files);
    if (files.length > 0) this.hasIndexed = true;
    this.scipFresh = false;
    this.logger.debug(`Target index updated for ${files.length} file(s)`);
    if (this.onBuildReady) {
      await this.onBuildReady();
    }
  }

  private async markBuildComplete(logMessage: string): Promise<void> {
    const wasInitialBuild = !this.built;
    this.built = true;
    this.hasIndexed = true;
    this.logger.info(logMessage);
    if (wasInitialBuild && this.onFirstBuild) {
      const callback = this.onFirstBuild;
      this.onFirstBuild = undefined;
      await callback();
    }
    if (this.onBuildReady) {
      await this.onBuildReady();
    }
  }

  private async getBuilder(): Promise<TargetIndexBuilder> {
    this.builder ??= await this.createBuilder(this.dbPath, this.rootDir, this.options);
    return this.builder;
  }
}
