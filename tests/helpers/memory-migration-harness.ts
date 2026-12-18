export { takeBlockedNativeCalls } from './memory-migration-guard.js';

import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readRunInvalidation } from '../../src/observability/ledger-availability.js';
import { projectRunState } from '../../src/observability/run-state-projector.js';
import type { SourceIndexService } from '../../src/analysis/index.js';
import { AamfRuntime, type AamfRuntimeOptions } from '../../src/pipeline/index.js';
import type { RuntimeResourceOptions } from '../../src/pipeline/runtime/resources.js';
import type { MigrationSpec } from '../../src/spec/index.js';
import { isPathInsideRoot } from '../../src/util/fs.js';
import type { FaultInjector } from '../../src/workspace/index.js';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { createKeyedFakeWorkspace } from './fake-git-workspace.js';
import { newMemoryWorkspaceRoot, observeMemoryWorkspace, workspaceFs, type MemoryFsPoint } from './memory-workspace-fs.js';
import { ScenarioClock, type ScriptedMigrationIO } from './scripted-migration-io.js';

interface MemoryMigrationFixture {
  readonly spec: MigrationSpec;
  readonly script: ScriptedMigrationIO;
  readonly sourceIndexService: Pick<SourceIndexService, 'index'>;
}

export const targetMcp = 'http://127.0.0.1:10102/mcp';

type Faults = {
  fs?: (point: MemoryFsPoint) => void;
  git?: FaultInjector;
  write?: NonNullable<RuntimeResourceOptions['ledger']>['onWrite'];
  open?: (path: string, readOnly: boolean) => void;
  index?: (action: 'source' | 'start' | 'update' | 'close') => void;
  worktree?: (operation: 'acquire' | 'release' | 'promoteSeed' | 'cleanupOrphans', phase: 'before' | 'after') => void;
  isPidAlive?: (pid: number) => boolean;
  which?: (binary: string) => Promise<string | undefined>;
};

export async function createMemoryMigrationHarness<T extends MemoryMigrationFixture>(seed: (root: string) => Promise<T>) {
  const root = newMemoryWorkspaceRoot();
  const ws = createKeyedFakeWorkspace();
  const fixture = await seed(root);
  const { script, spec, sourceIndexService } = fixture;
  const stateDir = resolve(spec.pipeline.stateDir);
  const targetPath = resolve(spec.target.outputPath);
  for (const path of [resolve(spec.source.path), stateDir, targetPath]) {
    if (path === root || !isPathInsideRoot(root, path)) throw new Error(`Scenario path must be inside the virtual root: ${path}`);
  }
  const clock = new ScenarioClock();
  const dbPath = join(stateDir, 'run.db');
  const fault: Faults = {};
  const uri = `file:aamf-scenario-${randomUUID()}?mode=memory&cache=shared`;
  let anchor: DatabaseSync | undefined;
  const openConnection = (path: string, readOnly: boolean): DatabaseSync => {
    if (resolve(path) !== dbPath) throw new Error(`Memory harness cannot open ledger ${path}`);
    script.trace.record('ledger.open', { path, readOnly });
    fault.open?.(path, readOnly);
    if (!anchor) {
      if (readOnly) throw Object.assign(new Error(`Missing scenario ledger: ${path}`), { code: 'ENOENT' });
      workspaceFs.mkdirSync(dirname(path), { recursive: true });
      const store = new DatabaseSync(uri);
      try {
        workspaceFs.writeFileSync(path, 'in-memory AAMF ledger\n', { flag: 'wx' });
        anchor = store;
      } catch (error) {
        store.close();
        throw error;
      }
    }
    const connection = new DatabaseSync(uri);
    try {
      connection.exec(`PRAGMA temp_store = MEMORY;${readOnly ? ' PRAGMA query_only = ON;' : ''}`);
      return connection;
    } catch (error) {
      connection.close();
      throw error;
    }
  };
  const observe = (point: MemoryFsPoint) => {
    script.trace.record('fs.operation', point);
    fault.fs?.(point);
  };
  const stopObserving = [observeMemoryWorkspace(root, observe)];
  const observedRepos = new Set<string>();
  const activeLeases = new Set<string>();
  const runtime = (
    overrides: Pick<AamfRuntimeOptions, 'backend' | 'sandbox' | 'recipe'> = {},
    runtimeSpec = spec,
  ) => new AamfRuntime(runtimeSpec, {
    ...ws.runtimeOptions,
    backend: script.backend,
    sandbox: script.sandbox,
    agentTiming: clock,
    ledger: {
      openConnection,
      onWrite: point => { script.trace.record('ledger.write', point); fault.write?.(point); },
    },
    createGitRepo(options) {
      const repo = ws.createGitRepo(options);
      if (!observedRepos.has(repo.workspaceRoot)) {
        stopObserving.push(observeMemoryWorkspace(repo.workspaceRoot, observe));
        observedRepos.add(repo.workspaceRoot);
      }
      return repo;
    },
    createWorktreePool(options) {
      const pool = ws.createWorktreePool(options);
      const acquire = pool.acquire.bind(pool);
      const promoteSeed = pool.promoteSeed.bind(pool);
      const cleanupOrphans = pool.cleanupOrphans.bind(pool);
      pool.acquire = async (ref, opts) => {
        script.trace.record('worktree.acquire', { ref, opts });
        fault.worktree?.('acquire', 'before');
        const lease = await acquire(ref, opts);
        activeLeases.add(lease.path);
        fault.worktree?.('acquire', 'after');
        const release = lease.release.bind(lease);
        return { ...lease, release: async () => {
          fault.worktree?.('release', 'before');
          await release();
          activeLeases.delete(lease.path);
          script.trace.record('worktree.release', { path: lease.path, id: lease.leaseId });
          fault.worktree?.('release', 'after');
        } };
      };
      pool.promoteSeed = async (...args) => {
        script.trace.record('worktree.cache-promote', args);
        fault.worktree?.('promoteSeed', 'before');
        const result = await promoteSeed(...args);
        fault.worktree?.('promoteSeed', 'after');
        return result;
      };
      pool.cleanupOrphans = async () => {
        fault.worktree?.('cleanupOrphans', 'before');
        const cleaned = await cleanupOrphans();
        for (const path of activeLeases) {
          if (!workspaceFs.existsSync(path)) activeLeases.delete(path);
        }
        script.trace.record('worktree.cleanup', { directory: pool.runWorktreesDir });
        fault.worktree?.('cleanupOrphans', 'after');
        return cleaned;
      };
      return pool;
    },
    targetLockDir: join(root, 'locks'),
    lockHost: {
      pid: 100,
      hostname: 'memory-test',
      isPidAlive: pid => fault.isPidAlive ? fault.isPidAlive(pid) : pid === 100,
      async findRepositoryRoot(path) {
        script.trace.record('lock.repository', { path });
        return undefined;
      },
    },
    preflight: {
      sandbox: {
        confined: true,
        preflightCheck: async () => ({ ok: true, confined: true, mechanism: 'sandbox-exec', platform: process.platform }),
      },
      whichFn: binary => fault.which ? fault.which(binary) : Promise.resolve(`/fixture/bin/${binary}`),
      async checkGit(binary, path) { script.trace.record('preflight.git', { binary, path }); },
    },
    faultInjector: {
      async afterSafePoint(point) { script.trace.record('git.safe-point', point); await fault.git?.afterSafePoint?.(point); },
      async afterUnitWip(point) { script.trace.record('git.unit-wip', point); await fault.git?.afterUnitWip?.(point); },
      async beforeCommit(point) { script.trace.record('git.before-commit', point); await fault.git?.beforeCommit?.(point); },
      async afterProjection(point) { script.trace.record('git.projection', point); await fault.git?.afterProjection?.(point); },
      async afterRecoveryIntent(point) { script.trace.record('git.recovery-intent', point); await fault.git?.afterRecoveryIntent?.(point); },
      async afterFence(point) { script.trace.record('git.fence', point); await fault.git?.afterFence?.(point); },
    },
    sourceIndexService: {
      async index(migrationSpec) {
        fault.index?.('source');
        script.trace.record('source.index', { path: migrationSpec.source.path });
        const index = await sourceIndexService.index(migrationSpec);
        return { ...index, close: async () => { await index.close(); script.trace.record('source.close', {}); } };
      },
    },
    createTargetIndex({ getCurrentGeneration }) {
      let url: string | null = null;
      return {
        get mcpUrl() { return url; },
        async start(request) {
          fault.index?.('start');
          script.trace.record('target.index.start', request);
          url = targetMcp;
          return url;
        },
        async scheduleUpdate(request) {
          fault.index?.('update');
          script.trace.record('target.index.update', request);
          const current = request.generation === getCurrentGeneration();
          return {
            status: current ? 'applied' : 'discarded-stale',
            generation: request.generation,
            commitOid: request.commitOid,
            filesIndexed: current ? request.changedFiles : [],
            advisoryOnly: true,
          };
        },
        async close() {
          fault.index?.('close');
          script.trace.record('target.index.close', {});
          url = null;
        },
      };
    },
    ...overrides,
  });

  const read = <R>(reader: (ledger: RunLedger) => R): R => {
    const ledger = new RunLedger(dbPath, { readOnly: true, openConnection });
    try { return ledger.readSnapshot(() => reader(ledger)); }
    finally { ledger.close(); }
  };
  return {
    ...fixture, fault, runtime, clock, dbPath,
    project: () => projectRunState(stateDir, { openLedgerConnection: openConnection }),
    revision: () => readRunInvalidation(dbPath, openConnection),
    read,
    repo() {
      const runId = read(ledger => ledger.getRunIdentity());
      if (!runId) throw new Error('Scenario has no run identity');
      return ws.createGitRepo({ runId, targetRoot: targetPath, stateDir });
    },
    assertComplete() {
      script.assertComplete();
      if (clock.waiting) throw new Error(`${clock.waiting} agent clock waits leaked`);
      if (activeLeases.size) throw new Error(`Leaked worktrees: ${[...activeLeases].join(', ')}`);
    },
    async close() {
      for (const unsubscribe of stopObserving) unsubscribe();
      anchor?.close();
      ws.clear();
      await rm(root, { force: true, recursive: true });
    },
  };
}
