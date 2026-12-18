/**
 * Async, generation-pinned, non-executing target indexer (`kb-target.db`).
 *
 * Strictly advisory (`advisoryOnly: true`) — never accepted as verification or
 * certification evidence. Serializes updates via `p-limit(1)`, coalesces rapid
 * dirty file sets within the active generation, materializes pinned Git trees
 * outside the checkout, stages writes off the live DB, and silently discards
 * any job whose generation becomes stale before swap.
 *
 * @module analysis/target-index
 */

import { access, copyFile, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import pLimit from 'p-limit';
import { IndexBuilder, LoreHttpServer, listSymbols, openReadOnly, type IndexExecutionOptions } from '@jafreck/lore';
import { getTargetIndexExcludeGlobs } from '../languages/metadata.js';
import type { LanguagePackOverrides } from '../languages/types.js';
import type { Logger } from '../logging/logger.js';
import { GitWorkspaceRepo, type WorkspaceGitRepo } from '../workspace/git-repo.js';
import { normalizeGitPath, normalizeRepoRelativePath } from '../workspace/paths.js';
import type { TargetContextSection } from './target-context.js';

export interface TargetIndexBuilder {
  build(): Promise<void>;
  update(changedFiles: string[]): Promise<void>;
}

export interface TargetIndexServer {
  readonly url: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface TargetIndexBuilderFactoryOptions {
  readonly excludeGlobs: readonly string[];
  readonly execution: IndexExecutionOptions;
}

export type TargetIndexBuilderFactory = (
  dbPath: string,
  rootDir: string,
  options: TargetIndexBuilderFactoryOptions,
) => Promise<TargetIndexBuilder>;

export type TargetIndexServerFactory = (dbPath: string, port?: number) => TargetIndexServer;

export interface TargetIndexUpdateRequest {
  readonly generation: number;
  readonly commitOid: string;
  readonly changedFiles: readonly string[];
  readonly forceRebuild?: boolean;
}

export interface TargetIndexUpdateResult {
  readonly status: 'applied' | 'discarded-stale' | 'skipped-empty';
  readonly generation: number;
  readonly commitOid: string;
  readonly filesIndexed: readonly string[];
  readonly advisoryOnly: true;
}

export interface TargetIndexStatus {
  readonly advisoryOnly: true;
  readonly dbPath: string;
  readonly lastIndexedGeneration: number | null;
  readonly lastCommitOid: string | null;
  readonly mcpUrl: string | null;
  readonly discardedStaleCount: number;
  readonly appliedUpdateCount: number;
}

export interface TargetIndexServiceOptions {
  readonly dbPath: string;
  readonly targetRoot: string;
  readonly getCurrentGeneration: () => number;
  readonly targetLanguage?: string;
  /** Git tree reader; defaults to the Git repository at `targetRoot` (never the checkout contents). */
  readonly gitRepo?: Pick<WorkspaceGitRepo, 'getCommitTree' | 'diffTrees' | 'materializeTreeToDir' | 'isAncestor'>;
  readonly customPacks?: LanguagePackOverrides;
  readonly excludeGlobs?: readonly string[];
  readonly startMcpServer?: boolean;
  readonly mcpPort?: number;
  readonly logger?: Logger;
  readonly builderFactory?: TargetIndexBuilderFactory;
  readonly serverFactory?: TargetIndexServerFactory;
  readonly onServerStarted?: (url: string) => void;
}

interface PendingBatch {
  generation: number;
  commitOid: string;
  files: Set<string>;
  forceRebuild: boolean;
  waiters: Array<{ resolve: (r: TargetIndexUpdateResult) => void; reject: (err: unknown) => void }>;
}

const NON_EXECUTING_LORE_OPTIONS: Readonly<IndexExecutionOptions> = Object.freeze({
  allowSubprocessExecution: false,
  allowBuildExecution: false,
  allowCustomIndexerCommands: false,
  allowCustomLspCommands: false,
  allowAutoInstall: false,
  allowedCwdRoots: [],
});

const pathExists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);
const removeTriplet = (p: string): Promise<unknown> =>
  Promise.all([rm(p, { force: true }), rm(`${p}-wal`, { force: true }), rm(`${p}-shm`, { force: true })]);

const staleResult = (generation: number, commitOid: string): TargetIndexUpdateResult => ({
  status: 'discarded-stale',
  generation,
  commitOid,
  filesIndexed: [],
  advisoryOnly: true,
});

const defaultBuilderFactory: TargetIndexBuilderFactory = async (dbPath, rootDir, options) =>
  new IndexBuilder(dbPath, { rootDir, excludeGlobs: [...options.excludeGlobs] }, undefined, {
    scip: false,
    lsp: false,
    embeddings: false,
    execution: options.execution,
  });

export class TargetIndexService {
  readonly advisoryOnly = true as const;

  private readonly dbPath: string;
  private readonly targetRoot: string;
  private readonly snapshotRoot: string;
  private readonly gitRepo: NonNullable<TargetIndexServiceOptions['gitRepo']>;
  private readonly getCurrentGeneration: () => number;
  private readonly excludeGlobs: readonly string[];
  private readonly startMcpServer: boolean;
  private readonly logger?: Logger;
  private readonly builderFactory: TargetIndexBuilderFactory;
  private readonly customServerFactory?: TargetIndexServerFactory;
  private readonly configuredMcpPort: number;
  private readonly onServerStarted?: (url: string) => void;

  private readonly limit = pLimit(1);
  private decisions: Promise<void> = Promise.resolve();
  private pendingBatch: PendingBatch | null = null;
  private activeBatch: Pick<PendingBatch, 'generation' | 'commitOid'> | null = null;
  private drainScheduled = false;
  private stagingCounter = 0;

  private server?: TargetIndexServer;
  private serverUrl: string | null = null;
  private boundPort?: number;
  private hasLiveDb = false;
  private lastIndexedGeneration: number | null = null;
  private lastCommitOid: string | null = null;
  private liveContext: { readonly generation: number; readonly treeOid: string } | null = null;
  private discardedStaleCount = 0;
  private appliedUpdateCount = 0;
  private closed = false;

  constructor(options: TargetIndexServiceOptions) {
    this.dbPath = resolve(options.dbPath);
    this.targetRoot = resolve(options.targetRoot);
    this.snapshotRoot = `${this.dbPath}.snapshot`;
    this.gitRepo = options.gitRepo ?? new GitWorkspaceRepo({
      targetRoot: this.targetRoot, stateDir: dirname(this.dbPath), runId: 'target-index', autoInit: false,
    });
    this.getCurrentGeneration = options.getCurrentGeneration;
    this.excludeGlobs = [...new Set([
      ...getTargetIndexExcludeGlobs(options.targetLanguage, options.customPacks),
      ...(options.excludeGlobs ?? []),
    ])].sort();
    this.startMcpServer = options.startMcpServer ?? true;
    this.logger = options.logger;
    this.builderFactory = options.builderFactory ?? defaultBuilderFactory;
    this.customServerFactory = options.serverFactory;
    this.configuredMcpPort = options.mcpPort ?? 0;
    this.onServerStarted = options.onServerStarted;
  }

  get mcpUrl(): string | null {
    return this.serverUrl;
  }

  /**
   * Ensure the advisory target index DB exists and its HTTP MCP server is
   * running, returning the bound MCP URL (or `null` when closed or MCP is disabled).
   */
  async start(options?: {
    readonly generation?: number;
    readonly commitOid?: string;
  }): Promise<string | null> {
    if (this.closed || !this.startMcpServer) {
      return this.serverUrl;
    }
    if (this.server) {
      return this.serverUrl;
    }
    if (this.hasLiveDb && (await pathExists(this.dbPath))) {
      await this.limit(async () => {
        await this.ensureServerStarted();
      });
      return this.serverUrl;
    }
    await this.scheduleUpdate({
      generation: options?.generation ?? this.getCurrentGeneration(),
      commitOid: options?.commitOid ?? 'HEAD',
      changedFiles: [],
      forceRebuild: true,
    });
    return this.serverUrl;
  }

  getStatus(): TargetIndexStatus {
    return {
      advisoryOnly: true,
      dbPath: this.dbPath,
      lastIndexedGeneration: this.lastIndexedGeneration,
      lastCommitOid: this.lastCommitOid,
      mcpUrl: this.serverUrl,
      discardedStaleCount: this.discardedStaleCount,
      appliedUpdateCount: this.appliedUpdateCount,
    };
  }

  /** Do not use records from an older tree or from an index update still in flight. */
  async readIndexedSignatures(
    treeOid: string, paths: readonly string[], includeInternal: boolean,
  ): Promise<ReadonlyMap<string, readonly TargetContextSection[]>> {
    const current = () => !this.closed && this.liveContext?.treeOid === treeOid
      && this.liveContext.generation === this.getCurrentGeneration();
    if (!current()) return new Map();
    return this.limit(() => {
      const sections = new Map<string, TargetContextSection[]>();
      if (!current()) return sections;
      const db = openReadOnly(this.dbPath, { consumer: 'AAMF target prompt context' });
      try {
        for (const path of paths) {
          const absolute = resolve(this.snapshotRoot, path);
          const rows = [absolute, path].flatMap((key) => listSymbols(db, { pathPrefix: key, limit: 32 }))
            .filter((row) => (row.file_path === absolute || row.file_path === path) && row.signature?.trim()
              && row.start_line > 0 && (includeInternal || row.is_exported === 1))
            .sort((a, b) => a.start_line - b.start_line || a.id - b.id);
          const seen = new Set<number>();
          const items: TargetContextSection[] = [];
          for (const row of rows) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            items.push({ path, firstLine: row.start_line, kind: 'indexed signature', lines: row.signature!.split(/\r?\n/) });
          }
          if (items.length) sections.set(path, items);
        }
        return sections;
      } finally {
        db.close();
      }
    });
  }

  /**
   * Queue a generation-pinned non-executing target index update.
   * Coalesces queued dirty paths within the active generation and discards
   * stale generations silently without touching DB or MCP state.
   */
  scheduleUpdate(request: TargetIndexUpdateRequest): Promise<TargetIndexUpdateResult> {
    if (this.closed || request.generation !== this.getCurrentGeneration()) {
      this.discardedStaleCount += 1;
      return Promise.resolve(staleResult(request.generation, request.commitOid));
    }
    let resolve!: (result: TargetIndexUpdateResult) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<TargetIndexUpdateResult>((res, rej) => { resolve = res; reject = rej; });
    const decision = this.decisions.then(async () => {
      if (this.closed || request.generation !== this.getCurrentGeneration()) {
        this.discardedStaleCount += 1;
        resolve(staleResult(request.generation, request.commitOid));
        return;
      }
      const candidates = [
        this.pendingBatch,
        this.activeBatch,
        this.lastIndexedGeneration === request.generation ? { generation: request.generation, commitOid: this.lastCommitOid } : null,
      ];
      for (const candidate of candidates) {
        if (!candidate?.commitOid || candidate.generation !== request.generation || candidate.commitOid === request.commitOid) continue;
        if (await this.gitRepo.isAncestor(request.commitOid, candidate.commitOid)) {
          this.discardedStaleCount += 1;
          resolve(staleResult(request.generation, request.commitOid));
          return;
        }
      }
      if (this.closed || request.generation !== this.getCurrentGeneration()) {
        this.discardedStaleCount += 1;
        resolve(staleResult(request.generation, request.commitOid));
        return;
      }
      if (!request.forceRebuild && request.changedFiles.length === 0
        && (!this.hasLiveDb || this.lastCommitOid === request.commitOid)) {
        resolve({ status: 'skipped-empty', generation: request.generation, commitOid: request.commitOid, filesIndexed: [], advisoryOnly: true });
        return;
      }
      if (this.pendingBatch && this.pendingBatch.generation !== request.generation) {
        this.discardPendingBatch();
      }
      if (!this.pendingBatch) {
        this.pendingBatch = {
          generation: request.generation,
          commitOid: request.commitOid,
          files: new Set(request.changedFiles),
          forceRebuild: request.forceRebuild === true,
          waiters: [{ resolve, reject }],
        };
      } else {
        this.pendingBatch.commitOid = request.commitOid;
        for (const f of request.changedFiles) this.pendingBatch.files.add(f);
        if (request.forceRebuild) this.pendingBatch.forceRebuild = true;
        this.pendingBatch.waiters.push({ resolve, reject });
      }
      this.scheduleDrain();
    });
    this.decisions = decision.catch(reject);
    return result;
  }

  /** Stop the MCP server and remove the advisory DB after rewind/invalidation. */
  async invalidate(): Promise<void> {
    await this.decisions;
    this.discardPendingBatch();
    await this.limit(async () => {
      await this.stopServer();
      await removeTriplet(this.dbPath);
      this.hasLiveDb = false;
      this.lastIndexedGeneration = null;
      this.lastCommitOid = null;
      this.liveContext = null;
      await rm(this.snapshotRoot, { recursive: true, force: true });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.invalidate();
  }

  private discardPendingBatch(): void {
    if (!this.pendingBatch) return;
    const stale = this.pendingBatch;
    this.pendingBatch = null;
    this.discardedStaleCount += stale.waiters.length;
    const res = staleResult(stale.generation, stale.commitOid);
    for (const w of stale.waiters) w.resolve(res);
  }

  private scheduleDrain(): void {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    void this.limit(async () => {
      this.drainScheduled = false;
      while (this.pendingBatch) {
        const batch = this.pendingBatch;
        this.pendingBatch = null;
        this.activeBatch = batch;
        try {
          const result = await this.executeBatch(batch);
          for (const w of batch.waiters) w.resolve(result);
        } catch (err) {
          for (const w of batch.waiters) w.reject(err);
        } finally {
          if (this.activeBatch === batch) this.activeBatch = null;
        }
      }
    });
  }

  private async executeBatch(batch: PendingBatch): Promise<TargetIndexUpdateResult> {
    const files = new Set<string>();
    for (const raw of batch.files) {
      const normalized = normalizeRepoRelativePath(isAbsolute(raw) ? relative(this.targetRoot, raw) : raw);
      if (normalized) files.add(normalized);
    }
    const isCurrent = () => !this.closed && batch.generation === this.getCurrentGeneration();

    if (!isCurrent()) {
      this.discardedStaleCount += 1;
      return staleResult(batch.generation, batch.commitOid);
    }

    await mkdir(dirname(this.dbPath), { recursive: true });
    const stagingPath = `${this.dbPath}.gen-${batch.generation}-${++this.stagingCounter}.tmp`;
    await removeTriplet(stagingPath);

    const liveContext = this.liveContext;
    let canIncremental = !batch.forceRebuild && liveContext?.generation === batch.generation
      && (await pathExists(this.dbPath));

    try {
      const treeOid = await this.gitRepo.getCommitTree(batch.commitOid);
      if (canIncremental && liveContext && liveContext.treeOid !== treeOid) {
        const changes = await this.gitRepo.diffTrees(liveContext.treeOid, treeOid);
        if (changes.length === 0) canIncremental = false;
        for (const diff of changes) {
          const path = normalizeGitPath(diff.path);
          if (path === undefined || path === '.') canIncremental = false;
          else files.add(path);
        }
      }
      if (canIncremental && files.size === 0) {
        await removeTriplet(stagingPath);
        this.lastCommitOid = batch.commitOid;
        return { status: 'skipped-empty', generation: batch.generation, commitOid: batch.commitOid, filesIndexed: [], advisoryOnly: true };
      }
      if (!isCurrent()) {
        await removeTriplet(stagingPath);
        this.discardedStaleCount += 1;
        return staleResult(batch.generation, batch.commitOid);
      }
      if (canIncremental) await copyFile(this.dbPath, stagingPath);
      await this.gitRepo.materializeTreeToDir(treeOid, this.snapshotRoot);
      const builder = await this.builderFactory(stagingPath, this.snapshotRoot, {
        excludeGlobs: this.excludeGlobs,
        execution: { ...NON_EXECUTING_LORE_OPTIONS },
      });
      if (!isCurrent()) {
        await removeTriplet(stagingPath);
        this.discardedStaleCount += 1;
        return staleResult(batch.generation, batch.commitOid);
      }

      if (canIncremental) await builder.update([...files].sort().map((file) => resolve(this.snapshotRoot, file)));
      else await builder.build();

      // Re-verify generation before touching live DB or MCP state.
      if (!isCurrent()) {
        await removeTriplet(stagingPath);
        this.discardedStaleCount += 1;
        this.logger?.debug(`Discarded stale target index update for generation ${batch.generation}`);
        return staleResult(batch.generation, batch.commitOid);
      }

      const stagingExists = await pathExists(stagingPath);
      if (stagingExists) {
        await this.stopServer();
        this.liveContext = null;
        await rename(stagingPath, this.dbPath);
        await Promise.all([
          rm(`${this.dbPath}-wal`, { force: true }), rm(`${this.dbPath}-shm`, { force: true }),
          rm(`${stagingPath}-wal`, { force: true }), rm(`${stagingPath}-shm`, { force: true }),
        ]);
      }

      this.hasLiveDb = true;
      this.lastIndexedGeneration = batch.generation;
      this.lastCommitOid = batch.commitOid;
      if (stagingExists) this.liveContext = { treeOid, generation: batch.generation };
      this.appliedUpdateCount += 1;

      if (this.startMcpServer && (stagingExists || !this.server)) {
        await this.ensureServerStarted();
      }

      return {
        status: 'applied',
        generation: batch.generation,
        commitOid: batch.commitOid,
        filesIndexed: [...files].sort(),
        advisoryOnly: true,
      };
    } catch (error) {
      await removeTriplet(stagingPath);
      this.logger?.warn(`Advisory target index update failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  private createServer(port: number): TargetIndexServer {
    if (this.customServerFactory) {
      return this.customServerFactory(this.dbPath, port);
    }
    return new LoreHttpServer(this.dbPath, undefined, undefined, undefined, { port });
  }

  private async ensureServerStarted(): Promise<void> {
    if (this.closed || this.server) return;
    const preferredPort = this.boundPort ?? this.configuredMcpPort;
    let server = this.createServer(preferredPort);
    try {
      await server.start();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (preferredPort !== 0 && this.configuredMcpPort === 0 && code === 'EADDRINUSE') {
        this.logger?.warn(`Target index MCP port ${preferredPort} busy on restart; falling back to ephemeral port`);
        server = this.createServer(0);
        await server.start();
      } else {
        throw err;
      }
    }
    this.server = server;
    this.serverUrl = server.url;
    try {
      const parsedPort = Number(new URL(server.url).port);
      if (Number.isInteger(parsedPort) && parsedPort > 0) {
        this.boundPort = parsedPort;
      }
    } catch {
      // Custom mock servers may return non-URL strings in tests
    }
    this.onServerStarted?.(server.url);
  }

  private async stopServer(): Promise<void> {
    if (!this.server) return;
    const active = this.server;
    this.server = undefined;
    this.serverUrl = null;
    await active.stop();
  }
}
