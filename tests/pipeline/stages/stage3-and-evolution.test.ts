import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import { Logger } from '../../../src/logging/logger.js';
import {
  PriorityWorkerPool,
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../../src/spec/index.js';
import {
  MergeQueue,
  RunLedger,
  UnitLocalMergeQueue,
} from '../../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../../src/languages/index.js';
import { AamfRuntime, sanitizeStepBLeafWiringDelta } from '../../../src/pipeline/index.js';
import { ApiEvolutionCoordinator } from '../../../src/pipeline/units/api-evolution.js';
import { UnitBranch } from '../../../src/pipeline/units/branch.js';
import { withScopedUnitWiring } from '../../../src/pipeline/units/wiring.js';
import { cleanupPublishedUnitWip } from '../../../src/pipeline/stages/stage3/unit.js';
import type { PipelineContext } from '../../../src/pipeline/runtime/context.js';
import {
  FakeGitWorkspaceRepo,
  FakeWorktreePool,
  createKeyedFakeWorkspace,
} from '../../helpers/fake-git-workspace.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'v31-stage3');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

function awaitBarrier<T>(promise: Promise<T>, label: string, timeoutMs = 20_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Test barrier timed out after ${timeoutMs}ms: ${label}`)),
      timeoutMs,
    );
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

async function writeTargetFile(cwd: string, relPath: string, content: string): Promise<void> {
  const full = join(cwd, relPath);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf-8');
}

class MockAdapter implements AgentBackendAdapter {
  readonly name = 'replay' as const;
  buildCommand(req: BackendCommandRequest): BackendCommandSpec {
    return {
      command: 'mock-agent',
      args: [req.role, req.taskId ?? '', req.unitId ?? '', String(req.attempt ?? 1)],
      env: { ...req.extraEnv },
      stdin: req.prompt.combinedPrompt,
    };
  }
  parseOutput(stdout: string, stderr: string, exitCode: number): BackendParsedOutput {
    if (exitCode !== 0) {
      return {
        success: false,
        textContent: stdout,
        usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
        error: stderr || `exit ${exitCode}`,
      };
    }
    return {
      success: true,
      textContent: stdout,
      usage: { inputTokens: 100, cachedTokens: 50, outputTokens: 40 },
    };
  }
}

interface MockReq {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
}

function createMockSandbox(
  onAgent: (req: MockReq) => Promise<Record<string, unknown>>,
  onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const json = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr ?? '1'),
          prompt: req.stdin ?? '',
        });
        return {
          exitCode: 0,
          stdout: `\`\`\`aamf-json\n${JSON.stringify(json)}\n\`\`\``,
          stderr: '',
          durationMs: 5,
          timedOut: false,
        };
      }
      if (onExec) {
        const custom = await onExec(req);
        if (custom) return custom;
      }
      if (req.command.includes('test')) {
        return {
          exitCode: 0,
          stdout: 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n',
          stderr: '',
          durationMs: 2,
          timedOut: false,
        };
      }
      return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2, timedOut: false };
    },
  };
}

function createFakeSourceIndex(
  sourceRoot: string,
  files: readonly { path: string; symbol: string; lines?: number; calls?: readonly string[] }[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(dbPath);
      try {
        wdb.prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)').run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();
        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 500, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, ?, ?, 1, 'baseline', 0)`,
        );
        const insCall = wdb.prepare(
          `INSERT INTO symbol_refs (caller_id, file_id, callee_id, callee_name, call_line, call_kind, resolution_method, layer, generation)
           VALUES (?, ?, ?, ?, 5, 'direct', 'scip_definition', 'baseline', 0)`,
        );
        const symMap = new Map<string, { id: number; fileId: number }>();
        for (const f of files) {
          const fid = Number(insFile.run(f.path, spec.source.branch, spec.source.language).lastInsertRowid);
          const sid = Number(insSym.run(fid, f.symbol, f.lines ?? 20, `int ${f.symbol}(int x)`).lastInsertRowid);
          symMap.set(f.symbol, { id: sid, fileId: fid });
        }
        for (const f of files) {
          const caller = symMap.get(f.symbol)!;
          for (const callee of f.calls ?? []) {
            const target = symMap.get(callee);
            if (target) insCall.run(caller.id, caller.fileId, target.id, callee);
          }
        }
      } finally {
        wdb.close();
      }
      const rdb = openReadOnly(dbPath, { consumer: 'v31-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, { branch: spec.source.branch, rootDir: sourceRoot });
      rdb.close();
      return {
        dbPath,
        fingerprint: 'fp-v31',
        summary,
        graph,
        fileSccs: graph.fileSccs,
        obligations: buildInitialObligations(spec, graph),
        moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
        mcpUrl: '',
        close: async () => undefined,
      };
    },
  };
}

afterAll(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('AAMF v3.1 Pillars 2, 3 & 4 Integration', () => {
  it('normal unit publication uses a stable candidate operation and clears WIP safely after Git CAS', async () => {
    const root = await makeTempDir('unit-publish-cas-wip');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(int x) { return x; }\n');
    const spec = parseMigrationSpec({
      projectName: 'unit-publish-cas-wip', source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust', commands: { build: 'mock-build', test: 'mock-test' } },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 1 }, pipeline: { stateDir, confinement: { enabled: false } },
    });
    const candidateIds: string[] = [];
    let publicationCount = 0;
    let implementerCalls = 0;
    let crash = true;
    let publicationCommit = '';
    let orphan: Awaited<ReturnType<FakeGitWorkspaceRepo['loadUnitWip']>>;
    const original = Object.getOwnPropertyDescriptor(MergeQueue.prototype, 'submitUnitBranch')!.value as MergeQueue['submitUnitBranch'];
    const spy = vi.spyOn(MergeQueue.prototype, 'submitUnitBranch').mockImplementation(function (this: MergeQueue, candidate) {
      if (candidate.unitId === 'pubcore') {
        const id = (candidate as typeof candidate & { readonly opId?: string }).opId;
        if (id) candidateIds.push(id);
      }
      return original.call(this, candidate);
    });
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions, runId: 'run-unit-publish-cas-wip', backend: new MockAdapter(),
      faultInjector: { afterGitCas: async ({ kind, unitId, commitOid }) => {
        if (kind !== 'unit-publish' || unitId !== 'pubcore') return;
        publicationCount++;
        publicationCommit = commitOid;
        if (crash) {
          crash = false;
          const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-unit-publish-cas-wip' });
          const ledger = new RunLedger(join(stateDir, 'run.db'));
          try {
            const meta = ledger.getRunMeta()!;
            orphan = await repo.loadUnitWip('pubcore', { generation: meta.generation, planHash: meta.planHash });
          } finally {
            ledger.close();
          }
          throw new Error('crash after normal unit Git CAS');
        }
      } },
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'pubcore', name: 'Pub Core', targetPath: 'crates/pubcore', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          implementerCalls++;
          const file = 'crates/pubcore/src/core.rs';
          await writeTargetFile(req.cwd, file, 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return implDone(req.taskId, [file]);
        }
        return { status: 'completed', summary: 'clean', passed: true, coverage: { checkedFiles: ['crates/pubcore/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] };
      }),
    });
    try {
      await expect(runtime().run({ until: 'unit:pubcore' })).rejects.toThrow(/crash after normal unit Git CAS/);
      expect(publicationCount).toBe(1);
      const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-unit-publish-cas-wip' });
      expect(await repo.loadUnitWip('pubcore', { generation: 0, planHash: (await repo.readReceipt(publicationCommit)).planHash })).toBeUndefined();
      const receipt = await repo.readReceipt(publicationCommit);
      expect(candidateIds).toHaveLength(1);
      expect(receipt.gateEvidence.some((gate) => gate.evidence?.['operationId'] === candidateIds[0])).toBe(true);
      if (receipt.opId.startsWith('unit-publish:')) expect(receipt.opId).toBe(candidateIds[0]);
      expect(orphan).toBeDefined();
      await repo.saveUnitWip({ state: orphan!.state, treeOid: orphan!.treeOid, expectedOldCommit: '', subject: 'restore orphaned publication WIP' });
      const resumed = await runtime().resume({ until: 'unit:pubcore' });
      expect(resumed.status).toBe('completed');
      expect(publicationCount).toBe(1);
      expect(implementerCalls).toBe(1);
      expect(candidateIds).toHaveLength(1);
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      try {
        await cleanupPublishedUnitWip({
          gitRepo: repo, ledger, runId: 'run-unit-publish-cas-wip',
          getRunPlanHash: () => receipt.planHash,
        } as unknown as PipelineContext, 'pubcore', 0);
        await cleanupPublishedUnitWip({
          gitRepo: repo, ledger, runId: 'run-unit-publish-cas-wip',
          getRunPlanHash: () => receipt.planHash,
        } as unknown as PipelineContext, 'pubcore', 0);
        expect(await repo.loadUnitWip('pubcore', { generation: 0, planHash: receipt.planHash })).toBeUndefined();
      } finally {
        ledger.close();
      }
    } finally {
      spy.mockRestore();
    }
  });

  it.each(['sweep', 'reaudit', 'git-cas'] as const)('replays a pending audit API request across the %s boundary', async (mode) => {
    const root = await makeTempDir(`audit-api-wip-${mode}`);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(int x) { return x; }\n');
    await writeTargetFile(sourceDir, 'src/app.c', 'int app_fn(int x) { return core_fn(x); }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-api-wip', source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust', commands: { build: 'mock-build', test: 'mock-test' } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 1 }, pipeline: { stateDir, confinement: { enabled: false } },
    });
    let crash = true;
    let upstreamCalls = 0;
    let sameCheckpoint = false;
    const statuses: string[] = [];
    const requestIds = new Map<string, string>();
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      ...(mode === 'git-cas' ? { faultInjector: { afterGitCas: ({ kind }) => {
        if (crash && kind === 'api-evolution') { crash = false; throw new Error('crash after API Git CAS'); }
      } } } : {}),
      createGitRepo: (options) => {
        const repo = fakeWs.createGitRepo(options);
        const save = repo.saveUnitWip.bind(repo);
        repo.saveUnitWip = async (input) => {
          const saved = await save(input);
          const pending = input.state.auditWip?.apiRequests?.find((entry) => entry.status === 'pending');
          for (const entry of input.state.auditWip?.apiRequests ?? []) {
            statuses.push(entry.status);
            requestIds.set(entry.status, entry.id);
          }
          if (mode === 'reaudit' && input.state.auditWip?.round === 2 && pending) {
            sameCheckpoint = input.state.auditWip.shardReceipts.some((gate) => gate.treeOid === input.treeOid);
          }
          if (mode !== 'git-cas' && crash && pending && (mode === 'sweep' || input.state.auditWip?.round === 2)) {
            crash = false;
            throw new Error('crash between audit WIP save and API dispatch');
          }
          return saved;
        };
        return repo;
      },
      runId: `run-audit-api-wip-${mode}`, backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }, { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }, { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] }],
        };
        if (req.role === 'implementer') {
          const id = req.unitId!;
          const file = `crates/${id}/src/${id}.rs`;
          await writeTargetFile(req.cwd, file, `pub fn ${id}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return implDone(req.taskId, [file]);
        }
        if (req.role === 'auditor' && req.unitId === 'app' && req.prompt.includes('Unit Gate Scope') && req.attempt === 1) return {
          status: 'completed', summary: 'needs API', passed: false, coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
          findings: [{ id: 'app-api', severity: 'major', category: 'parity', message: 'needs API', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
          ...(mode !== 'reaudit' ? { apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need helper', proposedApi: 'pub fn helper() -> i32' } } : {}),
        };
        if (mode === 'reaudit' && req.role === 'auditor' && req.unitId === 'app' && req.prompt.includes('Unit Gate Scope') && req.attempt === 2) return {
          status: 'completed', summary: 'reaudit needs API', passed: true, coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] }, findings: [],
          verdicts: [{ findingId: 'app-api', status: 'confirmed-fixed', evidence: 'Checked crates/app/src/app.rs' }],
          apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need helper', proposedApi: 'pub fn helper() -> i32' },
        };
        if (req.role === 'resolver' && req.unitId === 'core') {
          upstreamCalls++;
          const file = 'crates/core/src/core.rs';
          const previous = await readFile(join(req.cwd, file), 'utf8');
          await writeTargetFile(req.cwd, file, `${previous}\npub fn helper() -> i32 { 1 }\n`);
          return { status: 'completed', summary: 'helper', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        if (req.role === 'resolver' && req.unitId === 'app') {
          const file = 'crates/app/src/app.rs';
          await writeTargetFile(req.cwd, file, '// fixed\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'fixed', resolvedFindingIds: ['app-api'], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        return { status: 'completed', summary: 'clean', passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/${req.unitId}.rs`], checkedSymbols: ['fn'] }, findings: [] };
      }),
    });
    await expect(runtime().run({ until: 'unit:app' })).rejects.toThrow(mode === 'git-cas' ? /crash after API Git CAS/ : /crash between audit WIP save and API dispatch/);
    expect(upstreamCalls).toBe(mode === 'git-cas' ? 1 : 0);
    expect(statuses).toContain('pending');
    if (mode === 'reaudit') expect(sameCheckpoint).toBe(true);
    const resumed = await runtime().resume({ until: 'unit:app' });
    expect(resumed.status).toBe('completed');
    expect(upstreamCalls).toBe(1);
    expect(statuses).toContain('merged');
    expect(requestIds.get('pending')).toBe(requestIds.get('merged'));
    expect(resumed.stage3?.certifiedUnits.find((unit) => unit.unitId === 'core')?.unitVersion).toBe(2);
  });

  it('UnitBranch checkpoints transitions in task/wiring order and wiring guard restores on failure', async () => {
    const root = await makeTempDir('branch-wiring-guard');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'branch-wiring-guard' });
    const init = await repo.initIntegration({ planHash: 'plan' });
    const pool = fakeWs.createWorktreePool({ gitDir: await repo.getGitDir(), stateDir, runId: 'branch-wiring-guard' });
    const lease = await pool.acquire(init.commitOid);
    try {
      await writeTargetFile(lease.path, 'crates/core/src/lib.rs', '// pure\n');
      const tree = await repo.writeTreeFromDir(lease.path);
      const branch = new UnitBranch(repo, 'core', 'wide-unit', undefined, {
        runId: 'branch-wiring-guard', generation: 0, planHash: 'plan', forkCommit: init.commitOid, forkTreeOid: init.treeOid, spineDone: false,
      });
      const first = await branch.saveTask(tree, 'first', { taskId: 'first', spineDone: true, wiring: { taskId: 'first', delta: { modules: ['a'] } } });
      const second = await branch.saveTask(tree, 'second', { taskId: 'second', wiring: { taskId: 'second', delta: { modules: ['b'] } } });
      expect(second).not.toBe(first);
      expect(branch.checkpoint.commit).toBe(second);
      expect(branch.snapshot().completedTaskIds).toEqual(['first', 'second']);
      expect(branch.snapshot().wiringDeltas.map((entry) => entry.taskId)).toEqual(['first', 'second']);
      const save = vi.spyOn(repo, 'saveUnitWip').mockRejectedValueOnce(new Error('CAS failure'));
      await expect(branch.saveTask(tree, 'failed', { taskId: 'third', integrateDone: true })).rejects.toThrow('CAS failure');
      save.mockRestore();
      expect(branch.integrateDone).toBe(false);
      expect(branch.snapshot().completedTaskIds).toEqual(['first', 'second']);
      const ctx = { gitRepo: repo, languagePack: resolveTargetLanguagePack('rust'), logger: new Logger({ logDir: stateDir, level: 'warn', console: false }), excludeMatcher: () => false } as unknown as PipelineContext;
      await expect(withScopedUnitWiring({
        ctx, worktreePath: lease.path, unitTargetPath: 'crates/core', treeOid: tree,
        wiringDeltas: [{ modules: ['a'] }],
      }, async () => {
        expect(await readFile(join(lease.path, 'crates/core/src/lib.rs'), 'utf8')).toContain('pub mod a;');
        throw new Error('verification failed');
      })).rejects.toThrow('verification failed');
      expect(await readFile(join(lease.path, 'crates/core/src/lib.rs'), 'utf8')).toBe('// pure\n');
    } finally {
      await lease.release();
    }
  });

  it('hydrates task audit counters and frozen F0 without resetting a crash retry', async () => {
    const root = await makeTempDir('task-audit-counters');
    const sourceDir = join(root, 'source');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(int x) { return x; }\n');
    const spec = parseMigrationSpec({
      projectName: 'task-audit-counters', source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust', commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { auditMode: 'every-task', sampleRate: 1, maxAuditRounds: 1, maxTaskRetries: 3 },
      agents: { runtime: 'replay', concurrency: 1 }, pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    const file = 'crates/core/src/core.rs';
    const attempts: number[] = [];
    let crash = true;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions, runId: 'task-audit-counters', backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          attempts.push(req.attempt);
          if (crash && req.attempt === 2) { crash = false; throw new Error('crash after task audit failure'); }
          await writeTargetFile(req.cwd, file, 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return implDone(req.taskId, [file]);
        }
        if (req.role === 'auditor' && req.taskId) {
          if (req.attempt === 2) expect(req.prompt).toContain('Prior Task Audit Findings (Frozen Queue F_0)');
          return { status: 'completed', summary: 'contested', passed: false, coverage: { checkedFiles: [file], checkedSymbols: ['core_fn'] },
            findings: [{ id: 'frozen', severity: 'major', category: 'parity', message: 'contested', filePath: file, repairPaths: [file] }] };
        }
        return { status: 'completed', summary: 'clean', passed: true, coverage: { checkedFiles: [file], checkedSymbols: ['core_fn'] }, findings: [] };
      }),
    });
    await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow(/crash after task audit failure/);
    const resumed = await runtime().resume({ until: 'unit:core' });
    expect(resumed.status).toBe('completed');
    expect(attempts).toEqual([1, 2, 2]);
  });

  it('replays a failed disjoint audit candidate after a crash without losing its resolver edits', async () => {
    const root = await makeTempDir('failed-audit-candidate');
    const sourceDir = join(root, 'source');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'failed-audit-candidate', source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust', commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 1 }, pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    const files = ['crates/core/src/a.rs', 'crates/core/src/b.rs'];
    const repairs = new Map<string, number>();
    let failCombined = true;
    let crash = true;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      createGitRepo: (options) => {
        const repo = fakeWs.createGitRepo(options);
        const save = repo.saveUnitWip.bind(repo);
        repo.saveUnitWip = async (input) => {
          const saved = await save(input);
          if (crash && input.state.auditWip?.groups.some((group) => group.status === 'failed' && group.candidateTree)) {
            crash = false;
            throw new Error('crash after failed candidate saved');
          }
          return saved;
        };
        return repo;
      },
      runId: 'failed-audit-candidate', backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          for (const file of files) await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\n#[test] fn t() {}\n');
          return implDone(req.taskId, files);
        }
        if (req.role === 'resolver') {
          const file = files.find((path) => req.prompt.includes(`fix:${path}`))!;
          repairs.set(file, (repairs.get(file) ?? 0) + 1);
          await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 1 }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'fixed', resolvedFindingIds: [`fix:${file}`], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        const coverage = { checkedFiles: files, checkedSymbols: ['core_fn'] };
        if (req.taskId) return { status: 'completed', summary: 'task', passed: true, coverage, findings: [] };
        if (req.attempt === 1) return { status: 'completed', summary: 'defects', passed: false, coverage,
          findings: files.map((path) => ({ id: `fix:${path}`, severity: 'major', category: 'parity', message: 'fix', filePath: path, repairPaths: [path] })) };
        return { status: 'completed', summary: 'clean', passed: true, coverage, findings: [],
          verdicts: files.map((path) => ({ findingId: `fix:${path}`, status: 'confirmed-fixed', evidence: `Checked ${path}` })) };
      }, async (req) => {
        if (failCombined && req.command === 'mock-build') {
          const a = await readFile(join(req.cwd, files[0]!), 'utf8').catch(() => '');
          const b = await readFile(join(req.cwd, files[1]!), 'utf8').catch(() => '');
          if (a.includes('{ 1 }') && b.includes('{ 1 }')) {
            failCombined = false;
            return { exitCode: 1, stdout: '', stderr: 'combined failure once', durationMs: 1, timedOut: false };
          }
        }
        return undefined;
      }),
    });
    await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow(/crash after failed candidate saved/);
    expect(repairs.get(files[1]!)).toBe(1);
    const aRepairsBeforeResume = repairs.get(files[0]!);
    const resumed = await runtime().resume({ until: 'unit:core' });
    expect(resumed.status).toBe('completed');
    expect(repairs.get(files[0]!)).toBe(aRepairsBeforeResume);
    expect(repairs.get(files[1]!)).toBe(1);
  });

  it.each([1, 2])('verifies the combined repair tree and retains causal evidence across interruption (workers=%i)', async concurrency => {
    const root = await makeTempDir('audit-repair-replay');
    const sourceDir = join(root, 'source');
    await writeTargetFile(sourceDir, 'src/core.c', 'int core_fn(void) { return 1; }\n');
    const spec = parseMigrationSpec({
      projectName: 'audit-repair-replay',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: join(root, 'target'), language: 'rust',
        commands: { unitBuild: 'mock-build', unitTest: 'mock-test', build: 'mock-build', test: 'mock-test' } },
      verification: { sampleRate: 0, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency },
      pipeline: { stateDir: join(root, 'state'), confinement: { enabled: false } },
    });
    const files = ['crates/core/src/a.rs', 'crates/core/src/b.rs'];
    const repairs: string[] = [];
    let interrupt = concurrency === 2;
    const runtime = () => new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions, runId: `audit-replay-${concurrency}`, backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn', lines: 1 }]),
      sandbox: createMockSandbox(async req => {
        if (req.role === 'architect') return {
          status: 'completed', summary: 'plan', patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
        };
        if (req.role === 'implementer') {
          for (const file of files) await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 0 }\n#[test] fn smoke() {}\n');
          return implDone(req.taskId, files);
        }
        if (req.role === 'resolver') {
          const file = files.find((path) => req.prompt.includes(`fix:${path}`))!;
          repairs.push(file);
          await writeTargetFile(req.cwd, file, 'pub fn core_fn() -> i32 { 1 }\n#[test] fn smoke() {}\n');
          return { status: 'completed', summary: 'fixed', resolvedFindingIds: [`fix:${file}`], unresolvedFindingIds: [], modifiedFiles: [file] };
        }
        const coverage = { checkedFiles: files, checkedSymbols: ['core_fn'] };
        if (req.taskId) return { status: 'completed', summary: 'task', passed: true, coverage, findings: [] };
        if (req.attempt === 1) return {
          status: 'completed', summary: 'defects', passed: false, coverage,
          findings: files.map((path) => ({ id: `fix:${path}`, message: 'return one', category: 'parity',
            severity: 'major', filePath: path, repairPaths: [path] })),
        };
        for (const path of files) expect(await readFile(join(req.cwd, path), 'utf8')).toContain('{ 1 }');
        if (interrupt) {
          interrupt = false;
          throw new Error('interrupt after both groups landed');
        }
        if (concurrency === 2) return {
          status: 'completed', summary: 'new regression', passed: false, coverage,
          findings: [{ id: 'regression', severity: 'major', category: 'missing-export', message: 'new regression',
            filePath: files[0], repairPaths: [files[0]], causedByChange: `${files[0]}:1`, line: 1 }],
        };
        return {
          status: 'completed', summary: 'fixed', passed: true, coverage, findings: [],
          verdicts: files.map((path) => ({ findingId: `fix:${path}`, status: 'confirmed-fixed', evidence: `Checked ${path}` })),
        };
      }),
    });
    if (interrupt) {
      await expect(runtime().run({ until: 'unit:core' })).rejects.toThrow(/interrupt after both groups landed/);
      await expect(runtime().resume({ until: 'unit:core' })).rejects.toThrow(/new regression/);
    } else {
      const result = await runtime().run({ until: 'unit:core' });
      const cert = result.stage3!.certifiedUnits[0]!;
      expect(cert.status).toBe('certified');
      expect(cert.checks.find((check) => check.gateName === 'unit-build:core')?.treeOid).toBe(cert.treeOid);
    }
    expect(repairs.sort()).toEqual(files);
  });

  it.concurrent('runs Wide-Unit Mode (JIT Spine -> Parallel Leaf Sub-Branches via UnitLocalMergeQueue -> Final Integration) + Progressive Oracle Slice', async () => {
    const root = await makeTempDir('wide-unit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const name of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${name}.c`), `int fn_${name}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-unit-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      oracle: {
        sliceCommands: { engine: 'mock-slice-oracle {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        // Configure wide-unit threshold to trigger cleanly on 3 parallel 400-line tasks (1200 total)
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const events: string[] = [];
    let sliceOracleRan = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide engine unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
              patterns: '# Patterns',
              charter: '# Charter\n- Engine invariants',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            events.push(req.taskId ?? 'unknown');
            if (req.taskId === 'spine:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct EngineState;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/lib.rs', 'pub mod spine;\npub mod a;\npub mod b;\npub mod c;\n');
              return { status: 'completed', summary: 'integrated', taskId: req.taskId, implementedFiles: ['crates/engine/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() { assert_eq!(fn_${stem}(1), 1); }\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-slice-oracle')) {
            sliceOracleRan = true;
            return { exitCode: 0, stdout: 'slice ok', stderr: '', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('completed');
    // Step A spine ran FIRST, Step C integrate ran LAST, and all 3 leaves ran between!
    expect(events[0]).toBe('spine:engine');
    expect(events[events.length - 1]).toBe('integrate:engine');
    expect(events).toHaveLength(5);
    expect(sliceOracleRan).toBe(true);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'engine');
    expect(cert?.evidenceClass).toBe('differential-oracle');
  });

  it.concurrent('exercises Breaking Co-Evolution Path (core -> depA broken -> scoped resolver updates [core, depA] atomically)', async () => {
    const root = await makeTempDir('breaking-co-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/dep_a.c'), 'int dep_a_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/dep_b.c'), 'int dep_b_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/top.c'), 'int top_fn(int x) { return dep_a_fn(x) + dep_b_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'co-evo-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    let depBImplCalls = 0;
    let sawCoEvolutionResolverPrompt = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-coevo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 100 },
        { path: 'src/dep_a.c', symbol: 'dep_a_fn', lines: 300, calls: ['core_fn'] },
        { path: 'src/dep_b.c', symbol: 'dep_b_fn', lines: 50, calls: ['core_fn'] },
        { path: 'src/top.c', symbol: 'top_fn', lines: 40, calls: ['dep_a_fn', 'dep_b_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '4 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'dep-a', name: 'Dep A', targetPath: 'crates/dep-a', sourceFiles: ['src/dep_a.c'], dependsOn: ['core'] },
                { id: 'dep-b', name: 'Dep B', targetPath: 'crates/dep-b', sourceFiles: ['src/dep_b.c'], dependsOn: ['core'] },
                { id: 'top', name: 'Top', targetPath: 'crates/top', sourceFiles: ['src/top.c'], dependsOn: ['dep-a', 'dep-b'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
            }
            if (req.unitId === 'dep-a') {
              await writeTargetFile(req.cwd, 'crates/dep-a/src/dep_a.rs', '// CALLS_V1_CORE\npub fn dep_a_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'dep-a', taskId: req.taskId, implementedFiles: ['crates/dep-a/src/dep_a.rs'], testFiles: ['crates/dep-a/src/dep_a.rs'], dischargedPlaceholders: [] };
            }
            if (req.unitId === 'top') {
              await writeTargetFile(req.cwd, 'crates/top/src/top.rs', 'pub fn top_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'top', taskId: req.taskId, implementedFiles: ['crates/top/src/top.rs'], testFiles: ['crates/top/src/top.rs'], dischargedPlaceholders: [] };
            }
            depBImplCalls += 1;
            if (depBImplCalls === 1) {
              return {
                status: 'needs-review',
                summary: 'Need breaking signature change on core',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'core',
                  kind: 'breaking',
                  reason: 'core_fn needs context parameter',
                  proposedApi: 'pub fn core_fn(ctx: usize, x: i32) -> i32',
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/dep-b/src/dep_b.rs', 'pub fn dep_b_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'dep-b', taskId: req.taskId, implementedFiles: ['crates/dep-b/src/dep_b.rs'], testFiles: ['crates/dep-b/src/dep_b.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            if (req.prompt.includes('Breaking API Co-Evolution Scope')) {
              sawCoEvolutionResolverPrompt = true;
              await writeTargetFile(req.cwd, 'crates/dep-a/src/dep_a.rs', '// UPDATED_FOR_V2_CORE\npub fn dep_a_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'co-evolved dep-a', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep-a/src/dep_a.rs'] };
            }
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// V2_BREAKING\npub fn core_fn(_ctx: usize, x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved core to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'core';
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: ['fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          // Simulate dep-a failing compile when core is V2_BREAKING while dep-a is still CALLS_V1_CORE!
          if (req.command.includes('-p dep-a')) {
            const coreTxt = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const depATxt = await readFile(join(req.cwd, 'crates/dep-a/src/dep_a.rs'), 'utf-8').catch(() => '');
            if (coreTxt.includes('V2_BREAKING') && depATxt.includes('CALLS_V1_CORE')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0061]: core_fn takes 2 arguments', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:top' });
    expect(res.status).toBe('completed');
    expect(sawCoEvolutionResolverPrompt).toBe(true);
    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const depACert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'dep-a');
    expect(coreCert?.unitVersion).toBe(2);
    expect(depACert?.unitVersion).toBe(2);
    expect(depACert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
    for (const gate of coreCert?.checks.filter((check) => check.gateName.startsWith('api-evo-')) ?? []) {
      expect(gate.treeOid).toBe(coreCert?.treeOid);
      expect(gate.passed).toBe(true);
    }
    expect(coreCert?.checks.some((check) => check.gateName === 'api-evo-build:dep-a' && check.treeOid === coreCert.treeOid && check.passed)).toBe(true);
    expect(depACert?.checks.some((check) => check.gateName === 'api-evo-test:dep-a' && check.treeOid === depACert.treeOid && check.passed)).toBe(true);
  });

  it.concurrent('prevents TOCTOU on MergeQueue.submitUnitBranch by rebasing + re-verifying outside writerLock when upstream evolves in flight', async () => {
    const root = await makeTempDir('toctou-rebase');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-toctou' });
    const init = await repo.initIntegration({ planHash: 'plan-toctou' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-toctou', planHash: 'plan-toctou', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-toctou' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      // 1. Publish core@v1
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn v1() -> i32 { 1 }\n');
      const coreV1Tree = await repo.writeTreeFromDir(l1.path);
      await l1.release();
      const coreV1 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: coreV1Tree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
      });
      expect(coreV1.status).toBe('merged');
      if (coreV1.status !== 'merged') throw new Error('expected merged');

      // 2. Downstream unit `app` forks off core@v1
      const appLease = await pool.acquire(coreV1.commitOid);
      await writeTargetFile(appLease.path, 'crates/app/src/lib.rs', 'pub fn app() -> i32 { 2 }\n');
      const appTree = await repo.writeTreeFromDir(appLease.path);
      await appLease.release();

      // 3. Meanwhile `core` evolves to core@v2 BEFORE `app` publishes!
      const l2 = await pool.acquire(coreV1.commitOid);
      await writeTargetFile(l2.path, 'crates/core/src/lib.rs', 'pub fn v1() -> i32 { 1 }\npub fn v2() -> i32 { 2 }\n');
      const coreV2Tree = await repo.writeTreeFromDir(l2.path);
      await l2.release();
      const coreV2 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        kind: 'api-evolution',
        unitId: 'core',
        unitVersion: 2,
        baseCommit: coreV1.commitOid,
        authoredTreeOid: coreV2Tree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
      });
      expect(coreV2.status).toBe('merged');
      if (coreV2.status !== 'merged') throw new Error('expected merged');

      // 4. Now `app` submits with stale pinnedDependencyVersions={ core: coreV1.commitOid }!
      //    MergeQueue MUST detect stale upstream, rebase onto coreV2, run reverifyAfterRebase
      //    with compact upstreamChangelogDiff OUTSIDE writerLock, and publish with coreV2 bound!
      let sawStaleUpstreams: readonly string[] = [];
      let sawChangelog = '';
      const appRes = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-toctou',
        unitId: 'app',
        unitVersion: 1,
        baseCommit: coreV1.commitOid,
        authoredTreeOid: appTree,
        ownedUnitPaths: ['crates/app'],
        pinnedDependencyVersions: { core: coreV1.commitOid },
        getCurrentUpstreamTips: async () => ({ core: (await repo.getUnitTip('core'))! }),
        reverifyAfterRebase: async (ctx) => {
          sawStaleUpstreams = ctx.staleUpstreamUnits;
          sawChangelog = ctx.upstreamChangelogDiff;
          return { passed: true, gateResults: [] };
        },
      });

      expect(appRes.status).toBe('merged');
      if (appRes.status === 'merged') {
        expect(appRes.rebasedOnUpstreamEvolution).toBe(true);
        expect(appRes.dependencyVersions['core']).toBe(coreV2.commitOid);
      }
      expect(sawStaleUpstreams).toEqual(['core']);
      expect(sawChangelog).toContain('pub fn v2() -> i32 { 2 }');
    } finally {
      ledger.close();
    }
  });

  it.concurrent('requires individual Stage 5 verdicts as well as a differential oracle for provisional debt, or an operator waiver', async () => {
    const runWithOracleOrWaiver = async (mode: 'oracle' | 'waiver' | 'omitted') => {
      const root = await makeTempDir(`stage4-provisional-${mode}`);
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

      const spec = parseMigrationSpec({
        projectName: `prov-${mode}`,
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        ...(mode !== 'waiver'
          ? { oracle: { differentialCommand: 'mock-diff-oracle' } }
          : {
              policy: {
                waivers: [{ id: 'w-debt', scope: 'audit-debt:core', reason: 'operator reviewed contested audit debt' }],
              },
            }),
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
      });

      let reviewedDebt = 0;
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-prov-${mode}`,
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            // Stage 3 unit gate persistently flags contested finding -> provisional; Stage 4 cross-unit audit passes
            if (req.unitId === 'core') {
              return {
                status: 'completed',
                summary: 'contested finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [{ id: 'parity:crates/core/src/core.rs:contested', severity: 'major', category: 'parity', message: 'contested style/parity', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'] }],
              };
            }
            if (req.prompt.includes('`audit-debt:core:parity:crates/core/src/core.rs:contested`')) reviewedDebt++;
            return {
              status: 'completed',
              summary: 'stage4 cross-unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              verdicts: mode === 'oracle' ? [{
                findingId: 'audit-debt:core:parity:crates/core/src/core.rs:contested',
                status: 'confirmed-fixed',
                evidence: 'Verified crates/core/src/core.rs::core_fn against src/core.c',
              }] : [],
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// tuned\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'tuned', resolvedFindingIds: [], unresolvedFindingIds: ['parity:crates/core/src/core.rs:contested'], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const result = await rt.run({ until: 'verified' });
      if (mode === 'oracle') {
        await rt.resume({ fromSafePoint: 'oracle', until: 'verified' });
        expect(reviewedDebt).toBe(2);
      }
      return result;
    };

    await expect(runWithOracleOrWaiver('omitted')).rejects.toThrow(/Missing or inconsistent obligation verdict/);
    const withOracle = await runWithOracleOrWaiver('oracle');
    expect(withOracle.status).toBe('completed');
    expect(withOracle.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    expect(withOracle.stage5?.assuranceLevel).toBe('differentially-verified');

    const withWaiver = await runWithOracleOrWaiver('waiver');
    expect(withWaiver.status).toBe('completed');
    expect(withWaiver.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    // Operator explicitly waived audit-debt:core -> Stage 5 passes as built-and-audited!
    expect(withWaiver.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it.concurrent('runs concurrent API evolutions targeting distinct upstream units (core & vfs) in parallel without global lock blocking', async () => {
    const root = await makeTempDir('concurrent-api-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['core', 'vfs', 'app1', 'app2']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'concurrent-evo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const implCount = new Map<string, number>();
    let activeEvoResolvers = 0;
    let maxConcurrentEvoResolvers = 0;
    let releaseBoth!: () => void;
    const bothInEvo = new Promise<void>((r) => {
      releaseBoth = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-conc-evo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/vfs.c', symbol: 'vfs_fn' },
        { path: 'src/app1.c', symbol: 'app1_fn', calls: ['core_fn'] },
        { path: 'src/app2.c', symbol: 'app2_fn', calls: ['vfs_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '4 units',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'vfs', name: 'VFS', targetPath: 'crates/vfs', sourceFiles: ['src/vfs.c'], dependsOn: [] },
              { id: 'app1', name: 'App1', targetPath: 'crates/app1', sourceFiles: ['src/app1.c'], dependsOn: ['core'] },
              { id: 'app2', name: 'App2', targetPath: 'crates/app2', sourceFiles: ['src/app2.c'], dependsOn: ['vfs'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          const c = (implCount.get(uid) ?? 0) + 1;
          implCount.set(uid, c);
          if ((uid === 'app1' || uid === 'app2') && c === 1) {
            return {
              status: 'needs-review',
              summary: `request evo on ${uid === 'app1' ? 'core' : 'vfs'}`,
              taskId: req.taskId,
              implementedFiles: [],
              testFiles: [],
              dischargedPlaceholders: [],
              apiChangeRequest: {
                targetUnit: uid === 'app1' ? 'core' : 'vfs',
                kind: 'additive',
                reason: 'need helper',
                proposedApi: 'pub fn helper() -> i32',
              },
            };
          }
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${uid}.rs`], testFiles: [`crates/${uid}/src/${uid}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'resolver') {
          activeEvoResolvers += 1;
          maxConcurrentEvoResolvers = Math.max(maxConcurrentEvoResolvers, activeEvoResolvers);
          if (activeEvoResolvers === 2) releaseBoth();
          // Verify actual overlap, independent of how long the second unit takes to reach its resolver.
          await bothInEvo;
          activeEvoResolvers -= 1;
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\npub fn helper() -> i32 { 1 }\n#[test] fn t() {}\n`);
          return { status: 'completed', summary: `evolved ${uid}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [`crates/${uid}/src/${uid}.rs`] };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'core';
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    // Both upstream maintainers (core and vfs) ran CONCURRENTLY — proving zero global-lock blocking!
    expect(maxConcurrentEvoResolvers).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'vfs')?.unitVersion).toBe(2);
  });

  it.concurrent('blocks a unit on deterministic build/test failure (status=blocked) and refuses Stage 3 certification', async () => {
    const root = await makeTempDir('unit-blocked-det');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'blocked-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 1 },
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-blocked',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// attempted lint fix\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'attempted lint fix', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            return { exitCode: 1, stdout: '', stderr: 'clippy error: persistent deterministic lint failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt.run({ until: 'unit:core' })).rejects.toThrow(/blocked on deterministic gate failure/);
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledger.getUnit('core')?.status).toBe('blocked');
    } finally {
      ledger.close();
    }
  });

  it.concurrent('runs multi-shard Unit Gate audits concurrently (bounded by agents.concurrency) with deterministic ascending shard fan-in', async () => {
    const root = await makeTempDir('parallel-audit-shards');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'parallel-shards-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    let activeAuditors = 0;
    let maxConcurrentAuditors = 0;
    let enteredShards = 0;
    const completionOrder: number[] = [];

    let releaseAllEntered!: () => void;
    const allEntered = new Promise<void>((r) => {
      releaseAllEntered = r;
    });
    let markShard3Done!: () => void;
    const shard3Done = new Promise<void>((r) => {
      markShard3Done = r;
    });
    let markShard2Done!: () => void;
    const shard2Done = new Promise<void>((r) => {
      markShard2Done = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-shards',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'single large unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          // Author 14 files × 900 lines in crates/core/src/ (plus lib.rs = 15 files, ~12.6k LOC -> 3 shards at 5k LOC/shard)
          const padding = '\n// pad'.repeat(900);
          const implementedFiles: string[] = [];
          for (let i = 1; i <= 14; i++) {
            const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
            implementedFiles.push(rel);
          }
          await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          implementedFiles.push('crates/core/src/lib.rs');
          return {
            status: 'completed',
            summary: 'authored 15 files',
            taskId: req.taskId,
            implementedFiles,
            testFiles: ['crates/core/src/lib.rs'],
            dischargedPlaceholders: [],
          };
        }
        if (req.role === 'auditor') {
          const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
          const shardNum = match ? Number(match[1]) : 1;

          activeAuditors += 1;
          maxConcurrentAuditors = Math.max(maxConcurrentAuditors, activeAuditors);
          enteredShards += 1;
          if (enteredShards === 3) releaseAllEntered();
          await Promise.race([allEntered, new Promise((r) => setTimeout(r, 500))]);

          // Force reverse completion order: shard 3 -> shard 2 -> shard 1
          if (shardNum === 2) {
            await Promise.race([shard3Done, new Promise((r) => setTimeout(r, 500))]);
          } else if (shardNum === 1) {
            await Promise.race([shard2Done, new Promise((r) => setTimeout(r, 500))]);
          }

          completionOrder.push(shardNum);
          activeAuditors -= 1;
          if (shardNum === 3) markShard3Done();
          if (shardNum === 2) markShard2Done();

          const fileForShard =
            shardNum === 1
              ? 'crates/core/src/mod_01.rs'
              : shardNum === 2
                ? 'crates/core/src/mod_07.rs'
                : 'crates/core/src/mod_14.rs';
          return {
            status: 'completed',
            summary: `shard ${shardNum} verified`,
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [fileForShard], checkedSymbols: ['core_fn'] },
            findings: [
              {
                id: `note:shard-${shardNum}`,
                severity: 'minor',
                category: 'style',
                message: `minor observation from shard ${shardNum}`,
                filePath: fileForShard,
              },
            ],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect(maxConcurrentAuditors).toBeGreaterThanOrEqual(2);
    expect(maxConcurrentAuditors).toBeLessThanOrEqual(spec.agents.concurrency);
    expect(completionOrder).toEqual([3, 2, 1]);

    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('certified');
    const shardChecks = (cert?.checks ?? []).filter((c) => c.gateName.startsWith('unit-audit:core:shard-'));
    expect(shardChecks.map((c) => c.gateName)).toEqual([
      'unit-audit:core:shard-1',
      'unit-audit:core:shard-2',
      'unit-audit:core:shard-3',
    ]);
    expect(shardChecks.flatMap((c) => c.findings.map((f) => f.id))).toEqual([
      'note:shard-1',
      'note:shard-2',
      'note:shard-3',
    ]);
  });

  it.concurrent('preserves deterministic order, causal re-audit filtering, and !launched.ok frozenQueue handling across concurrent audit shards', async () => {
    const root = await makeTempDir('parallel-audit-reaudit-err');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'parallel-reaudit-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let resolverPromptSeen = '';
    let activeResolvers = 0;
    let maxConcurrentResolvers = 0;
    const resolverWorktrees = new Set<string>();
    let releaseResolvers!: () => void;
    const bothResolversEntered = new Promise<void>((resolve) => { releaseResolvers = resolve; });
    let activeReauditShards = 0;
    let maxConcurrentReauditShards = 0;
    let reauditEntered = 0;
    let releaseReaudit!: () => void;
    const bothReauditEntered = new Promise<void>((r) => {
      releaseReaudit = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-parallel-reaudit',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: {
        confined: true,
        async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
          if (req.profile === 'online-agent' && req.command === 'mock-agent') {
            const [role, taskId, , attemptStr] = req.args ?? [];
            const attempt = Number(attemptStr ?? '1');
            const prompt = req.stdin ?? '';

            if (role === 'architect') {
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'single large unit',
                  outputFiles: [],
                  units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                  patterns: '# Patterns',
                  boundaryContracts: [],
                  ownershipSketch: {},
                  risks: [],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'implementer') {
              const padding = '\n// pad'.repeat(900);
              const implementedFiles: string[] = [];
              for (let i = 1; i <= 14; i++) {
                const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
                await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
                implementedFiles.push(rel);
              }
              await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              implementedFiles.push('crates/core/src/lib.rs');
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'authored 15 files',
                  taskId,
                  implementedFiles,
                  testFiles: ['crates/core/src/lib.rs'],
                  dischargedPlaceholders: [],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'resolver') {
              resolverPromptSeen += prompt;
              activeResolvers += 1;
              maxConcurrentResolvers = Math.max(maxConcurrentResolvers, activeResolvers);
              resolverWorktrees.add(req.cwd);
              if (activeResolvers === 2) releaseResolvers();
              await Promise.race([bothResolversEntered, new Promise((resolve) => setTimeout(resolve, 500))]);
              activeResolvers -= 1;
              if (prompt.includes('parity:shard1:bug')) await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', '// fixed shard 1\npub fn f_1(x: i32) -> i32 { x + 1 }\n');
              if (prompt.includes('parity:shard3:bug')) await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', '// fixed shard 3\npub fn f_14(x: i32) -> i32 { x + 14 }\n');
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'fixed shard 1 and shard 3',
                  resolvedFindingIds: ['parity:shard1:bug', 'parity:shard3:bug'],
                  unresolvedFindingIds: [],
                  modifiedFiles: prompt.includes('parity:shard1:bug') ? ['crates/core/src/mod_01.rs'] : ['crates/core/src/mod_14.rs'],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }

            if (role === 'auditor') {
              const match = prompt.match(/\((\d+)\/(\d+)\)/);
              const shardNum = match ? Number(match[1]) : 1;

              // Sweep 1: shard 3 finishes faster than shard 1; both report major bugs, shard 2 passes
              if (attempt === 1) {
                if (shardNum === 1) {
                  await new Promise((r) => setTimeout(r, 30));
                  return {
                    exitCode: 0,
                    stdout: `\`\`\`aamf-json\n${JSON.stringify({
                      status: 'completed',
                      summary: 'shard 1 bug',
                      outputFiles: [],
                      passed: false,
                      coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
                      findings: [
                        {
                          id: 'parity:shard1:bug',
                          severity: 'major',
                          category: 'parity',
                          message: 'bug in shard 1',
                          filePath: 'crates/core/src/mod_01.rs',
                          repairPaths: ['crates/core/src/mod_01.rs'],
                        },
                      ],
                    })}\n\`\`\``,
                    stderr: '',
                    durationMs: 30,
                    timedOut: false,
                  };
                }
                if (shardNum === 3) {
                  return {
                    exitCode: 0,
                    stdout: `\`\`\`aamf-json\n${JSON.stringify({
                      status: 'completed',
                      summary: 'shard 3 bug',
                      outputFiles: [],
                      passed: false,
                      coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                      findings: [
                        {
                          id: 'parity:shard3:bug',
                          severity: 'major',
                          category: 'parity',
                          message: 'bug in shard 3',
                          filePath: 'crates/core/src/mod_14.rs',
                          repairPaths: ['crates/core/src/mod_14.rs'],
                        },
                      ],
                    })}\n\`\`\``,
                    stderr: '',
                    durationMs: 5,
                    timedOut: false,
                  };
                }
                return {
                  exitCode: 0,
                  stdout: `\`\`\`aamf-json\n${JSON.stringify({
                    status: 'completed',
                    summary: 'shard 2 ok',
                    outputFiles: [],
                    passed: true,
                    coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
                    findings: [],
                  })}\n\`\`\``,
                  stderr: '',
                  durationMs: 5,
                  timedOut: false,
                };
              }

              // Re-audit (attempt === 2): shards 1 and 3 run concurrently.
              // Shard 1 fails to launch (!launched.ok); Shard 3 passes + emits unlinked noise dropped by causal filter.
              activeReauditShards += 1;
              maxConcurrentReauditShards = Math.max(maxConcurrentReauditShards, activeReauditShards);
              reauditEntered += 1;
              if (reauditEntered === 2) releaseReaudit();
              await Promise.race([bothReauditEntered, new Promise((r) => setTimeout(r, 500))]);
              activeReauditShards -= 1;

              if (shardNum === 1) {
                return {
                  exitCode: 1,
                  stdout: '',
                  stderr: 'CLI crashed during concurrent shard-1 re-audit',
                  durationMs: 10,
                  timedOut: false,
                };
              }
              return {
                exitCode: 0,
                stdout: `\`\`\`aamf-json\n${JSON.stringify({
                  status: 'completed',
                  summary: 'shard 3 re-audit resolved',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                  findings: [
                    {
                      id: 'unlinked:preexisting:noise',
                      severity: 'major',
                      category: 'style',
                      message: 'unlinked pre-existing finding without causedByChange',
                      filePath: 'crates/core/src/mod_13.rs',
                      repairPaths: ['crates/core/src/mod_13.rs'],
                    },
                  ],
                })}\n\`\`\``,
                stderr: '',
                durationMs: 5,
                timedOut: false,
              };
            }
          }

          if (req.command.includes('test')) {
            return {
              exitCode: 0,
              stdout: 'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;\n',
              stderr: '',
              durationMs: 2,
              timedOut: false,
            };
          }
          return { exitCode: 0, stdout: 'ok', stderr: '', durationMs: 2, timedOut: false };
        },
      },
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    // Resolver received Sweep 1 findings in deterministic ascending shard order (shard 1 before shard 3)
    const idx1 = resolverPromptSeen.indexOf('parity:shard1:bug');
    const idx3 = resolverPromptSeen.indexOf('parity:shard3:bug');
    expect(idx1).toBeGreaterThan(-1);
    expect(idx3).toBeGreaterThan(-1);
    expect(maxConcurrentResolvers).toBe(2);
    expect(resolverWorktrees.size).toBe(2);

    // Re-audit ran matching shards (1 & 3) concurrently
    expect(maxConcurrentReauditShards).toBe(2);

    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    // Shard 1 !launched.ok preserved frozenQueue -> provisional (never falsely certified)
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:shard1:bug', 'parity:shard3:bug']);

    // Re-audit gate results appear in deterministic ascending shard order; unlinked noise was filtered out of shard 3
    const reauditChecks = (cert?.checks ?? []).filter((c) => c.gateName.startsWith('unit-audit:core:shard-'));
    expect(reauditChecks.map((c) => c.gateName)).toEqual([
      'unit-audit:core:shard-1',
      'unit-audit:core:shard-3',
    ]);
    expect(reauditChecks[0]?.passed).toBe(false);
    expect(reauditChecks[1]?.passed).toBe(false);
    expect(reauditChecks[1]?.findings.map((f) => f.id)).toEqual(['parity:shard3:bug']);
  });

  it.concurrent('resumes an unpublished stateful unit from its Git WIP ref without re-running or re-auditing previously passed tasks', async () => {
    const root = await makeTempDir('wip-stateful-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    // Two independent source files in one unit -> 2 tasks in stateful-unit-branch mode
    await writeFile(join(sourceDir, 'src/part_a.c'), 'int fn_a(int x) { return x + 1; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/part_b.c'), 'int fn_b(int x) { return x + 2; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-stateful',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 3 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/part_a.c', symbol: 'fn_a' },
      { path: 'src/part_b.c', symbol: 'fn_b' },
    ]);

    const run1Executed: string[] = [];
    let firstTaskId = '';
    let firstTaskAuditFails = 1;
    let crashSecondTask = true;

    const makeAgentHandler = (executedLog: string[], onSecondTaskDisk?: (hasFirstFile: boolean) => void) =>
      async (req: MockReq): Promise<Record<string, unknown>> => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'one unit with two tasks',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/part_a.c', 'src/part_b.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId!;
          executedLog.push(`impl:${tid}:a${req.attempt}`);
          if (!firstTaskId) firstTaskId = tid;
          if (tid === firstTaskId) {
            await writeTargetFile(req.cwd, 'crates/core/src/part_a.rs', `pub fn fn_a(x: i32) -> i32 { x + 1 } // attempt ${req.attempt}\n#[test] fn ta() {}\n`);
            return { status: 'completed', summary: 'a', taskId: tid, implementedFiles: ['crates/core/src/part_a.rs'], testFiles: ['crates/core/src/part_a.rs'], dischargedPlaceholders: [] };
          }
          // Second task: check first task's file is already materialized on disk
          if (onSecondTaskDisk) {
            const firstContent = await readFile(join(req.cwd, 'crates/core/src/part_a.rs'), 'utf-8').catch(() => '');
            onSecondTaskDisk(firstContent.includes('// attempt 2'));
          }
          if (crashSecondTask) {
            throw new Error('simulated crash during second task');
          }
          await writeTargetFile(req.cwd, 'crates/core/src/part_b.rs', 'pub fn fn_b(x: i32) -> i32 { x + 2 }\n#[test] fn tb() {}\n');
          return { status: 'completed', summary: 'b', taskId: tid, implementedFiles: ['crates/core/src/part_b.rs'], testFiles: ['crates/core/src/part_b.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            executedLog.push(`audit:${req.taskId}:a${req.attempt}`);
            if (req.taskId === firstTaskId && firstTaskAuditFails > 0) {
              firstTaskAuditFails -= 1;
              return {
                status: 'completed',
                summary: 'audit fail attempt 1',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/part_a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'f:a:1', severity: 'major', category: 'parity', message: 'fix part_a', filePath: 'crates/core/src/part_a.rs', repairPaths: ['crates/core/src/part_a.rs'] }],
              };
            }
          }
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/part_a.rs', 'crates/core/src/part_b.rs'], checkedSymbols: ['fn_a', 'fn_b'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      };

    // Run 1: t01 fails audit attempt 1, passes attempt 2 (saved to WIP), then t02 crashes!
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-stateful',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeAgentHandler(run1Executed)),
    });
    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/simulated crash/);

    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-stateful' });
    expect(await gitRepo.getRef(gitRepo.unitWipRef('core', 0))).toBeDefined();
    expect(await gitRepo.getRef(gitRepo.attemptRef(firstTaskId))).toBeUndefined();

    // Run 2 (resume): t01 MUST be skipped completely (no re-impl, no re-audit, no failed attempt resurrection!)
    crashSecondTask = false;
    const run2Executed: string[] = [];
    let secondTaskSawVerifiedFirstFile = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-stateful',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeAgentHandler(run2Executed, (has) => { secondTaskSawVerifiedFirstFile = has; })),
    });
    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('completed');
    expect(secondTaskSawVerifiedFirstFile).toBe(true);
    expect(run2Executed.filter((e) => e.includes(firstTaskId))).toEqual([]);
    // WIP ref is cleaned up after unit publication
    expect(await gitRepo.getRef(gitRepo.unitWipRef('core', 0))).toBeUndefined();
  });

  it.concurrent('resumes Wide-Unit Mode from Git WIP ref skipping spine and completed leaves while preserving merge-ordered wiringDeltas', async () => {
    const root = await makeTempDir('wip-wide-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const name of ['op_a', 'op_b', 'op_c']) {
      await writeFile(join(sourceDir, `src/${name}.c`), `int ${name}(int x) { return x + 1; }\n`.repeat(15));
    }

    const spec = parseMigrationSpec({
      projectName: 'wip-wide',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/op_a.c', symbol: 'op_a', lines: 400 },
      { path: 'src/op_b.c', symbol: 'op_b', lines: 400 },
      { path: 'src/op_c.c', symbol: 'op_c', lines: 400 },
    ]);

    let completedLeaf1Id = '';
    let crashSecondLeaf = true;
    const run2Tasks: string[] = [];
    let integrateSawLeaf1Wiring = false;

    const makeWideHandler = (recordRun2: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'wide unit',
          outputFiles: [],
          units: [{ id: 'vm', name: 'VM', targetPath: 'crates/vm', sourceFiles: ['src/op_a.c', 'src/op_b.c', 'src/op_c.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const tid = req.taskId!;
        if (recordRun2) run2Tasks.push(tid);
        if (tid === 'spine:vm') {
          await writeTargetFile(req.cwd, 'crates/vm/src/lib.rs', 'pub struct VmState;\n');
          return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/vm/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] };
        }
        if (tid === 'integrate:vm') {
          const libRs = await readFile(join(req.cwd, 'crates/vm/src/lib.rs'), 'utf-8').catch(() => '');
          integrateSawLeaf1Wiring = /pub mod op_[abc];/.test(libRs);
          return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
        }
        const stem = req.prompt.includes('src/op_a.c')
          ? 'op_a'
          : req.prompt.includes('src/op_b.c')
            ? 'op_b'
            : 'op_c';
        const rel = `crates/vm/src/${stem}.rs`;
        if (!completedLeaf1Id) {
          completedLeaf1Id = tid;
          await writeTargetFile(req.cwd, rel, `pub fn ${stem}() -> i32 { 1 }\n#[test] fn t1() {}\n`);
          return {
            status: 'completed',
            summary: 'leaf 1',
            taskId: tid,
            implementedFiles: [rel],
            testFiles: [rel],
            dischargedPlaceholders: [],
            wiringDelta: { modules: [stem] },
          };
        }
        if (crashSecondLeaf) {
          throw new Error('simulated wide-leaf crash');
        }
        await writeTargetFile(req.cwd, rel, `pub fn ${stem}() -> i32 { 2 }\n#[test] fn t() {}\n`);
        return {
          status: 'completed',
          summary: tid,
          taskId: tid,
          implementedFiles: [rel],
          testFiles: [rel],
          dischargedPlaceholders: [],
        };
      }
      if (req.role === 'auditor') {
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/vm/src/lib.rs'], checkedSymbols: ['VmState'] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    // Run 1: spine + leaf1 complete and checkpoint to WIP; leaf2 crashes
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-wide',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeWideHandler(false)),
    });
    await expect(rt1.run({ until: 'unit:vm' })).rejects.toThrow(/simulated wide-leaf crash/);

    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-wide' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    const planHash = ledgerCheck.getRunMeta()!.planHash;
    ledgerCheck.close();
    const loadedWip = await gitRepo.loadUnitWip('vm', { generation: 0, planHash });
    expect(loadedWip?.state.spineDone).toBe(true);
    expect(loadedWip?.state.completedTaskIds).toEqual([completedLeaf1Id]);
    expect(loadedWip?.state.wiringDeltas.map((w) => w.taskId)).toEqual([completedLeaf1Id]);

    // Run 2 (resume): spine & leaf1 MUST NOT re-run; leaf1's wiringDelta MUST be applied before integrate!
    crashSecondLeaf = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-wide',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeWideHandler(true)),
    });
    const resumed = await rt2.resume({ until: 'unit:vm' });
    expect(resumed.status).toBe('completed');
    expect(run2Tasks).not.toContain('spine:vm');
    expect(run2Tasks).not.toContain(completedLeaf1Id);
    expect(run2Tasks).toContain('integrate:vm');
    expect(integrateSawLeaf1Wiring).toBe(true);
    expect(await gitRepo.getRef(gitRepo.unitWipRef('vm', 0))).toBeUndefined();
  });

  it.concurrent('invalidates unpublished unit WIP on retry() so operator guidance re-executes the target task', async () => {
    const root = await makeTempDir('wip-retry-invalidation');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fa(int x) { return x; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/b.c'), 'int fb(int x) { return x; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/a.c', symbol: 'fa' },
      { path: 'src/b.c', symbol: 'fb' },
    ]);

    let firstTaskId = '';
    let crashSecond = true;
    let retryGuidanceSeen = false;
    const retryExecuted: string[] = [];

    const makeHandler = (isRetry: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'one unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const tid = req.taskId!;
        if (!firstTaskId) firstTaskId = tid;
        if (isRetry) {
          retryExecuted.push(tid);
          if (tid === firstTaskId && req.prompt.includes('Use checked_add here')) {
            retryGuidanceSeen = true;
          }
        }
        if (tid === firstTaskId) {
          await writeTargetFile(req.cwd, 'crates/core/src/a.rs', 'pub fn fa(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return { status: 'completed', summary: 'a', taskId: tid, implementedFiles: ['crates/core/src/a.rs'], testFiles: ['crates/core/src/a.rs'], dischargedPlaceholders: [] };
        }
        if (crashSecond) throw new Error('crash before publish');
        await writeTargetFile(req.cwd, 'crates/core/src/b.rs', 'pub fn fb(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
        return { status: 'completed', summary: 'b', taskId: tid, implementedFiles: ['crates/core/src/b.rs'], testFiles: ['crates/core/src/b.rs'], dischargedPlaceholders: [] };
      }
      if (req.role === 'auditor') {
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/a.rs', 'crates/core/src/b.rs'], checkedSymbols: ['fa', 'fb'] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-retry',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(false)),
    });
    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/crash before publish/);

    // Retry firstTaskId with guidance: must clear unpublished WIP and re-run firstTaskId with guidance!
    crashSecond = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-retry',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(true)),
    });
    const retryRes = await rt2.retry(firstTaskId, { guidance: 'Use checked_add here' });
    expect(retryRes.status).toBe('completed');
    expect(retryExecuted).toContain(firstTaskId);
    expect(retryGuidanceSeen).toBe(true);
  });

  it.concurrent('detects transitive upstream API evolution on WIP resume and rebases without re-running verified tasks', async () => {
    const root = await makeTempDir('wip-transitive-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_f(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/mid.c'), 'int mid_f(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app1.c'), 'int app1_f(int x) { return x; }\n'.repeat(20));
    await writeFile(join(sourceDir, 'src/app2.c'), 'int app2_f(int x) { return x; }\n'.repeat(20));

    const spec = parseMigrationSpec({
      projectName: 'wip-transitive',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/core.c', symbol: 'core_f' },
      { path: 'src/mid.c', symbol: 'mid_f' },
      { path: 'src/app1.c', symbol: 'app1_f' },
      { path: 'src/app2.c', symbol: 'app2_f' },
    ]);

    let firstAppTask = '';
    let crashSecondAppTask = true;
    const run2AppTasks: string[] = [];
    let app2SawEvolvedCore = false;

    const makeHandler = (isResume: boolean) => async (req: MockReq): Promise<Record<string, unknown>> => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: 'core -> mid -> app',
          outputFiles: [],
          units: [
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
            { id: 'mid', name: 'Mid', targetPath: 'crates/mid', sourceFiles: ['src/mid.c'], dependsOn: ['core'] },
            { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app1.c', 'src/app2.c'], dependsOn: ['mid'] },
          ],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const uid = req.unitId!;
        const tid = req.taskId!;
        if (uid === 'core') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_f(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
          return { status: 'completed', summary: 'core', taskId: tid, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
        }
        if (uid === 'mid') {
          await writeTargetFile(req.cwd, 'crates/mid/src/mid.rs', 'pub fn mid_f(x: i32) -> i32 { x }\n#[test] fn tm() {}\n');
          return { status: 'completed', summary: 'mid', taskId: tid, implementedFiles: ['crates/mid/src/mid.rs'], testFiles: ['crates/mid/src/mid.rs'], dischargedPlaceholders: [] };
        }
        if (!firstAppTask) firstAppTask = tid;
        if (isResume) run2AppTasks.push(tid);
        if (tid === firstAppTask) {
          await writeTargetFile(req.cwd, 'crates/app/src/app1.rs', 'pub fn app1_f(x: i32) -> i32 { x }\n#[test] fn ta1() {}\n');
          return { status: 'completed', summary: 'app1', taskId: tid, implementedFiles: ['crates/app/src/app1.rs'], testFiles: ['crates/app/src/app1.rs'], dischargedPlaceholders: [] };
        }
        if (crashSecondAppTask) throw new Error('crash mid-app');
        const coreContent = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
        app2SawEvolvedCore = coreContent.includes('pub fn evolved_helper');
        await writeTargetFile(req.cwd, 'crates/app/src/app2.rs', 'pub fn app2_f(x: i32) -> i32 { x }\n#[test] fn ta2() {}\n');
        return { status: 'completed', summary: 'app2', taskId: tid, implementedFiles: ['crates/app/src/app2.rs'], testFiles: ['crates/app/src/app2.rs'], dischargedPlaceholders: [] };
      }
      if (req.role === 'auditor') {
        const uid = req.unitId ?? 'core';
        return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] }, findings: [] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    };

    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-transitive',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(false)),
    });
    await expect(rt1.run({ until: 'verified' })).rejects.toThrow(/crash mid-app/);

    // Simulate transitive fast API evolution of `core` while `app` was paused (mid's unit ref stays unchanged!)
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-transitive' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const tip = await gitRepo.getTipCommit();
      const tipTree = await gitRepo.getCommitTree(tip);
      const evoDir = join(root, 'evo-tmp');
      await mkdir(evoDir, { recursive: true });
      await gitRepo.materializeTreeToDir(tipTree, evoDir);
      await writeTargetFile(
        evoDir,
        'crates/core/src/core.rs',
        'pub fn core_f(x: i32) -> i32 { x }\npub fn evolved_helper() -> i32 { 42 }\n#[test] fn tc() {}\n',
      );
      const evolvedTree = await gitRepo.writeTreeFromDir(evoDir);
      const planHash = ledger.getRunMeta()!.planHash;
      const promoted = await gitRepo.promote(ledger, {
        generation: 0,
        planHash,
        kind: 'api-evolution',
        unitId: 'core',
        expectedParentCommit: tip,
        resultTreeOid: evolvedTree,
        subject: 'aamf: api-evolution core@v2 (fast)',
        onProject: ({ commitOid, treeOid, receipt }) => {
          const prevCore = ledger.getUnit('core')!.cert!;
          ledger.recordUnitCertificate(0, {
            ...prevCore,
            commitOid,
            treeOid,
            unitVersion: 2,
            certifiedAt: receipt.timestamp,
          });
        },
      });
      await gitRepo.updateUnitRef('core', promoted.commitOid, 2);
    } finally {
      ledger.close();
    }

    // Resume: `app` detects transitive evolution of `core` (even though direct dep `mid` didn't move!),
    // rebases WIP onto evolved `integration` tip without re-running `app1`, and completes `app2` seeing `evolved_helper`!
    crashSecondAppTask = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-transitive',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(makeHandler(true)),
    });
    const resumed = await rt2.resume({ until: 'verified' });
    expect(resumed.status).toBe('completed');
    expect(run2AppTasks).not.toContain(firstAppTask);
    expect(app2SawEvolvedCore).toBe(true);
  });

  it.concurrent('temporarily wires already-merged sibling leaf modules and prior wiringDeltas during Wide-Unit Step B leaf verification', async () => {
    const root = await makeTempDir('wide-unit-sibling-wiring');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/d.c'), 'int fn_d(int x) { return fn_a(x) + fn_b(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'wide-sibling-wiring',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build',
          unitTest: 'mock-test',
        },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['memchr'],
      },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let leafDSawSiblingModulesInBuild = false;
    let leafDSawPriorManifestDepInBuild = false;
    let leafDSawStrippedExportAbsent = false;
    let leafDSawWiringPolicyPrompt = false;
    let leafDSawCleanLibOnRetry = false;
    let leafDAttempts = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-sibling-wiring',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a', 'fn_b'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit with dependent leaf d',
              outputFiles: [],
              units: [
                {
                  id: 'engine',
                  name: 'Engine',
                  targetPath: 'crates/engine',
                  sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'],
                  dependsOn: [],
                },
              ],
              patterns: '# Patterns',
              charter: '# Charter',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const tid = req.taskId ?? 'unknown';
            if (tid === 'spine:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (tid === 'integrate:engine') {
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/d.c')) {
              leafDAttempts += 1;
              if (req.prompt.includes('Wide-Unit Leaf Wiring Policy')) {
                leafDSawWiringPolicyPrompt = true;
              }
              if (leafDAttempts === 2) {
                // With Step B pre-wiring before implementer launch, lib.rs is pre-wired with
                // both this leaf's module and already-merged sibling modules so the implementer
                // can run unit build/test/lint directly, while the persisted WIP tree stays pure.
                const libBeforeRetry = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8');
                leafDSawCleanLibOnRetry =
                  libBeforeRetry.includes('pub mod d;')
                  && libBeforeRetry.includes('pub mod a;')
                  && libBeforeRetry.includes('pub mod b;');
              }
              await writeTargetFile(
                req.cwd,
                'crates/engine/src/d.rs',
                'pub fn fn_d(x: i32) -> i32 { crate::a::fn_a(x) + crate::b::fn_b(x) }\n#[test] fn td() {}\n',
              );
              // Intentionally omit wiringDelta on leaf d to prove host temp wiring includes sibling a/b/c!
              return {
                status: 'completed',
                summary: 'leaf d',
                taskId: tid,
                implementedFiles: ['crates/engine/src/d.rs'],
                testFiles: ['crates/engine/src/d.rs'],
                dischargedPlaceholders: [],
              };
            }
            const stem = req.prompt.includes('src/a.c')
              ? 'a'
              : req.prompt.includes('src/b.c')
                ? 'b'
                : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a'
                ? {
                    wiringDelta: {
                      // Step B sanitizer must strip `exports` while preserving `manifestDeps`
                      exports: ['pub use a::fn_a;'],
                      manifestDeps: { memchr: '2.7' },
                    },
                  }
                : {}),
            };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c', 'fn_d'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && req.cwd.includes('leaf-')) {
            const libRs = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8').catch(() => '');
            const cargoToml = await readFile(join(req.cwd, 'crates/engine/Cargo.toml'), 'utf-8').catch(() => '');
            if (libRs.includes('pub mod d;')) {
              const hasSiblings = libRs.includes('pub mod a;') && libRs.includes('pub mod b;');
              const hasPriorDep = cargoToml.includes('memchr = "2.7"');
              const strippedExportAbsent = !libRs.includes('pub use a::fn_a;');
              if (leafDAttempts === 1) {
                // Simulate a transient attempt-1 failure to verify attempt-2 restores candidateTreeOid cleanly
                // and still re-wires siblings a & b without needing wiringDelta on leaf d!
                return { exitCode: 1, stdout: '', stderr: 'transient attempt-1 failure', durationMs: 2, timedOut: false };
              }
              leafDSawSiblingModulesInBuild = hasSiblings;
              leafDSawPriorManifestDepInBuild = hasPriorDep;
              leafDSawStrippedExportAbsent = strippedExportAbsent;
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('completed');
    expect(leafDAttempts).toBe(2);
    expect(leafDSawWiringPolicyPrompt).toBe(true);
    expect(leafDSawCleanLibOnRetry).toBe(true);
    expect(leafDSawSiblingModulesInBuild).toBe(true);
    expect(leafDSawPriorManifestDepInBuild).toBe(true);
    expect(leafDSawStrippedExportAbsent).toBe(true);
  });

  it.concurrent('sanitizeStepBLeafWiringDelta strips exports, scopes modules to owned existing files, skips TS/JS modules, and preserves manifestDeps', () => {
    const rustPack = resolveTargetLanguagePack('rust');
    const tsPack = resolveTargetLanguagePack('typescript');
    const pyPack = resolveTargetLanguagePack('python');

    expect(
      sanitizeStepBLeafWiringDelta({
        delta: undefined,
        unitTargetPath: 'crates/u',
        allowedWritePaths: ['crates/u/src/a.rs'],
        existingFiles: new Set(['crates/u/src/a.rs']),
        pack: rustPack,
      }),
    ).toBeUndefined();

    // Rust: strips exports, keeps owned existing `a` and `parse::part_01`, drops sibling `b` & missing `ghost`
    const rustSanitized = sanitizeStepBLeafWiringDelta({
      delta: {
        modules: ['a', 'b', 'ghost', 'parse::part_01'],
        exports: ['a::fn_a'],
        manifestDeps: { serde: '1.0' },
        manifestEntries: { feature: 'std' },
      },
      unitTargetPath: 'crates/u',
      allowedWritePaths: ['crates/u/src/a.rs', 'crates/u/src/parse/part_01.rs', 'crates/u/src/ghost.rs'],
      existingFiles: new Set(['crates/u/src/a.rs', 'crates/u/src/b.rs', 'crates/u/src/parse/part_01.rs']),
      pack: rustPack,
      taskId: 't-a',
    });
    expect(rustSanitized).toEqual({
      modules: ['a', 'parse::part_01'],
      manifestDeps: { serde: '1.0' },
      manifestEntries: { feature: 'std' },
    });

    // TypeScript: skips modules (glob-reexport semantics) and exports -> returns undefined when empty
    expect(
      sanitizeStepBLeafWiringDelta({
        delta: { modules: ['math'], exports: ["export { add } from './math.js';"] },
        unitTargetPath: 'packages/u',
        allowedWritePaths: ['packages/u/src/math.ts'],
        existingFiles: new Set(['packages/u/src/math.ts']),
        pack: tsPack,
      }),
    ).toBeUndefined();

    // Python: keeps owned existing module, drops unowned sibling
    const pySanitized = sanitizeStepBLeafWiringDelta({
      delta: { modules: ['utils', 'other'], exports: ['from .utils import run'] },
      unitTargetPath: 'py_pkg',
      allowedWritePaths: ['py_pkg/utils.py'],
      existingFiles: new Set(['py_pkg/utils.py', 'py_pkg/other.py']),
      pack: pyPack,
    });
    expect(pySanitized).toEqual({ modules: ['utils'] });
  });

  it.concurrent('enforces Step B leaf wiring sanitization, ownership-scoped modules, and manifest policy re-read during Step B', async () => {
    const root = await makeTempDir('wide-unit-stepb-sanitize');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stepb-sanitize',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      policy: {
        allowExternalDependencies: true,
        prohibitedDependencies: ['forbidden-crate'],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let leafAAttempts = 0;
    let leafASawProhibitedDiag = false;
    let stepCLibRs = '';

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepb-sanitize',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            charter: '# Charter',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId ?? 'unknown';
          if (tid === 'spine:core') {
            await writeTargetFile(req.cwd, 'crates/core/src/spine.rs', 'pub struct Spine;\n');
            return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/core/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
          }
          if (tid === 'integrate:core') {
            stepCLibRs = await readFile(join(req.cwd, 'crates/core/src/lib.rs'), 'utf-8');
            return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
          const rel = `crates/core/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          if (stem === 'a') {
            leafAAttempts += 1;
            if (leafAAttempts === 1) {
              return {
                status: 'completed',
                summary: 'a bad dep',
                taskId: tid,
                implementedFiles: [rel],
                testFiles: [rel],
                dischargedPlaceholders: [],
                wiringDelta: {
                  modules: ['a', 'b', 'ghost'],
                  exports: ['pub use a::fn_a;'],
                  manifestDeps: { 'forbidden-crate': '1.0' },
                },
              };
            }
            if (req.prompt.includes('forbidden-crate')) leafASawProhibitedDiag = true;
            return {
              status: 'completed',
              summary: 'a fixed',
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              wiringDelta: {
                modules: ['a', 'b', 'ghost'],
                exports: ['pub use a::fn_a;'],
              },
            };
          }
          return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    // Manifest re-read caught `forbidden-crate` on attempt 1!
    expect(leafAAttempts).toBe(2);
    expect(leafASawProhibitedDiag).toBe(true);
    // Step B leaf `exports` and hallucinated `ghost` module were stripped before Step C
    expect(stepCLibRs).not.toContain('pub use a::fn_a;');
    expect(stepCLibRs).not.toContain('pub mod ghost;');
    expect(stepCLibRs).toContain('pub mod a;');
    expect(stepCLibRs).toContain('pub mod b;');
    expect(stepCLibRs).toContain('pub mod c;');
  });

  it.concurrent('resumes legacy #396 WIP checkpoints with overlapping fts5 varint exports cleanly via deduplicated barrel merge', async () => {
    const root = await makeTempDir('wide-unit-legacy-fts5-resume');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/varint.c'), 'int fts5_get_varint_len(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/expr.c'), 'int fts5_expr(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/index.c'), 'int fts5_index(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/vocab.c'), 'int fts5_vocab(int x) { return fts5_get_varint_len(x); }\n');
    await writeFile(join(sourceDir, 'src/driver.c'), 'int fts5_driver(int x) { return fts5_expr(x) + fts5_index(x) + fts5_vocab(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'legacy-fts5-resume',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/varint.c', symbol: 'fts5_get_varint_len', lines: 400 },
      { path: 'src/expr.c', symbol: 'fts5_expr', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/index.c', symbol: 'fts5_index', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/vocab.c', symbol: 'fts5_vocab', lines: 400, calls: ['fts5_get_varint_len'] },
      { path: 'src/driver.c', symbol: 'fts5_driver', lines: 400, calls: ['fts5_expr', 'fts5_index', 'fts5_vocab'] },
    ]);

    let crashOnDriver = true;
    let leafDriverLibRs = '';
    let stepCLibRs = '';

    const makeSandbox = () =>
      createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'fts5 wide unit',
              outputFiles: [],
              units: [
                {
                  id: 'fts5',
                  name: 'FTS5',
                  targetPath: 'crates/fts5',
                  sourceFiles: ['src/varint.c', 'src/expr.c', 'src/index.c', 'src/vocab.c', 'src/driver.c'],
                  dependsOn: [],
                },
              ],
              patterns: '# Patterns',
              charter: '# Charter',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const tid = req.taskId ?? 'unknown';
            if (tid === 'spine:fts5') {
              await writeTargetFile(req.cwd, 'crates/fts5/src/spine.rs', 'pub struct Fts5Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/fts5/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (tid === 'integrate:fts5') {
              stepCLibRs = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8');
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/driver.c')) {
              if (crashOnDriver) {
                throw new Error('simulated crash before driver leaf');
              }
              await writeTargetFile(
                req.cwd,
                'crates/fts5/src/driver.rs',
                'pub fn fts5_driver(x: i32) -> i32 { crate::fts5_get_varint_len(x) }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'driver', taskId: tid, implementedFiles: ['crates/fts5/src/driver.rs'], testFiles: ['crates/fts5/src/driver.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/varint.c')
              ? 'varint'
              : req.prompt.includes('src/expr.c')
                ? 'expr'
                : req.prompt.includes('src/index.c')
                  ? 'index'
                  : 'vocab';
            const rel = `crates/fts5/src/${stem}.rs`;
            const body =
              stem === 'varint'
                ? 'pub fn fts5_get_varint_len(x: i32) -> i32 { x }\npub fn fts5_put_varint(x: i32) -> i32 { x }\npub fn fts5_get_varint(x: i32) -> i32 { x }\n#[test] fn t() {}\n'
                : `pub fn fts5_${stem}(x: i32) -> i32 { crate::fts5_get_varint_len(x) }\n#[test] fn t() {}\n`;
            await writeTargetFile(req.cwd, rel, body);
            return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/fts5/src/lib.rs'], checkedSymbols: ['fts5_get_varint_len', 'fts5_driver'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && !crashOnDriver && req.cwd.includes('leaf-')) {
            const lib = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8').catch(() => '');
            if (lib.includes('pub mod driver;')) {
              leafDriverLibRs = lib;
              // Simulate rustc E0252 failure if any varint symbol was exported twice!
              const lenMatches = lib.match(/fts5_get_varint_len/g)?.length ?? 0;
              if (lenMatches !== 1) {
                return { exitCode: 1, stdout: '', stderr: `error[E0252]: duplicate fts5_get_varint_len (${lenMatches}x)`, durationMs: 2, timedOut: false };
              }
            }
          }
          return undefined;
        },
      );

    // Run 1: crashes right before `driver` leaf; varint, expr, index, vocab are persisted in WIP
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-legacy-fts5',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(),
    });
    await expect(rt1.run({ until: 'unit:fts5' })).rejects.toThrow(/simulated crash/);

    // Inject legacy #396 overlapping `wiringDeltas` into the persisted WIP checkpoint
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-legacy-fts5' });
    const ledgerCheck = new RunLedger(join(stateDir, 'run.db'));
    const planHash = ledgerCheck.getRunMeta()!.planHash;
    ledgerCheck.close();
    const existingWip = await gitRepo.loadUnitWip('fts5', { generation: 0, planHash });
    expect(existingWip).toBeDefined();
    expect(existingWip!.state.mode).toBe('wide-unit');
    await gitRepo.saveUnitWip({
      state: {
        ...existingWip!.state,
        wiringDeltas: [
          { taskId: 'legacy-t1', delta: { exports: ['pub use varint::{fts5_get_varint_len, fts5_put_varint};'] } },
          { taskId: 'legacy-t2', delta: { exports: ['varint::fts5_get_varint_len'] } },
          { taskId: 'legacy-t3', delta: { exports: ['pub use varint::{fts5_get_varint, fts5_get_varint_len};'] } },
        ],
      },
      treeOid: existingWip!.treeOid,
      expectedOldCommit: existingWip!.commitOid,
      subject: 'inject legacy #396 overlapping fts5 wiringDeltas',
    });

    // Run 2: resume cleanly replays legacy exports through mergeRustBarrelWiring without duplicates!
    crashOnDriver = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-legacy-fts5',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(),
    });
    const resumed = await rt2.resume({ until: 'unit:fts5' });
    expect(resumed.status).toBe('completed');
    expect(leafDriverLibRs.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(leafDriverLibRs.match(/fts5_put_varint/g)?.length).toBe(1);
    expect(leafDriverLibRs.match(/fts5_get_varint(?!_len)/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_get_varint_len/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_put_varint/g)?.length).toBe(1);
    expect(stepCLibRs.match(/fts5_get_varint(?!_len)/g)?.length).toBe(1);
  });

  it.concurrent('runs Step C syncModuleTree even when collectedLeafWiringEntries is empty', async () => {
    const root = await makeTempDir('wide-unit-stepc-sync-empty-deltas');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stepc-sync-empty',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let libRsAtStepCEntry = '';

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepc-sync-empty',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            charter: '# Charter',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const tid = req.taskId ?? 'unknown';
          if (tid === 'spine:engine') {
            await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct Spine;\n');
            return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
          }
          if (tid === 'integrate:engine') {
            libRsAtStepCEntry = await readFile(join(req.cwd, 'crates/engine/src/lib.rs'), 'utf-8');
            return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
          const rel = `crates/engine/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          // Zero leaves emit wiringDelta!
          return { status: 'completed', summary: stem, taskId: tid, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:engine' });
    expect(res.status).toBe('completed');
    expect(libRsAtStepCEntry).toContain('pub mod a;');
    expect(libRsAtStepCEntry).toContain('pub mod b;');
    expect(libRsAtStepCEntry).toContain('pub mod c;');
  });

  it.concurrent('lazy base-tree build probe fails fast in 1 attempt on poisoned prior wiring and does not false-positive on leaf-authored errors', async () => {
    // Sub-case A: Poisoned prior wiring -> fails fast in 1 attempt (not 1 + maxTaskRetries)
    const rootA = await makeTempDir('wide-unit-probe-poisoned');
    const sourceDirA = join(rootA, 'source');
    const targetDirA = join(rootA, 'target');
    const stateDirA = join(rootA, 'state');
    await mkdir(join(sourceDirA, 'src'), { recursive: true });
    await writeFile(join(sourceDirA, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDirA, 'src/d.c'), 'int fn_d(int x) { return fn_a(x); }\n');

    const specA = parseMigrationSpec({
      projectName: 'probe-poisoned',
      source: { path: sourceDirA, language: 'c' },
      target: {
        outputPath: targetDirA,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['poisoned-dep'],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir: stateDirA,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    let poisonedLeafDAttempts = 0;
    let poisonArmed = false;

    const rtA = new AamfRuntime(specA, {
      ...fakeWs.runtimeOptions,
      runId: 'run-probe-poisoned',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirA, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'], dependsOn: [] }],
              patterns: '# Patterns',
              charter: '# Charter',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const tid = req.taskId ?? 'unknown';
            if (tid === 'spine:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/d.c')) {
              poisonedLeafDAttempts += 1;
              poisonArmed = true;
              await writeTargetFile(req.cwd, 'crates/engine/src/d.rs', 'pub fn fn_d(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'd', taskId: tid, implementedFiles: ['crates/engine/src/d.rs'], testFiles: ['crates/engine/src/d.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a' ? { wiringDelta: { manifestDeps: { 'poisoned-dep': '0.1' } } } : {}),
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (poisonArmed && req.command.includes('mock-unit-build') && req.cwd.includes('leaf-')) {
            const cargo = await readFile(join(req.cwd, 'crates/engine/Cargo.toml'), 'utf-8').catch(() => '');
            if (cargo.includes('poisoned-dep')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0252]: pre-existing host wiring failure', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    await expect(rtA.run({ until: 'unit:engine' })).rejects.toThrow(
      /Pre-existing host\/prior-leaf wiring failure/,
    );
    // Must fail fast on attempt 1 instead of wasting maxTaskRetries=3!
    expect(poisonedLeafDAttempts).toBe(1);

    // Sub-case B: Baseline builds clean, leaf d fails attempt 1 with E0603, retries & succeeds on attempt 2
    const rootB = await makeTempDir('wide-unit-probe-leaf-error');
    const sourceDirB = join(rootB, 'source');
    const targetDirB = join(rootB, 'target');
    const stateDirB = join(rootB, 'state');
    await mkdir(join(sourceDirB, 'src'), { recursive: true });
    await writeFile(join(sourceDirB, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/c.c'), 'int fn_c(int x) { return x; }\n');
    await writeFile(join(sourceDirB, 'src/d.c'), 'int fn_d(int x) { return fn_a(x); }\n');

    const specB = parseMigrationSpec({
      projectName: 'probe-leaf-error',
      source: { path: sourceDirB, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-unit-build', unitTest: 'mock-test' },
      },
      policy: {
        allowExternalDependencies: true,
        allowedDependencies: ['memchr'],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir: stateDirB,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let cleanProbeLeafDAttempts = 0;
    let baselineProbeSawNoLeafD = false;

    const rtB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-probe-leaf-error',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirB, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        { path: 'src/d.c', symbol: 'fn_d', lines: 400, calls: ['fn_a'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
              outputFiles: [],
              units: [{ id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c'], dependsOn: [] }],
              patterns: '# Patterns',
              charter: '# Charter',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const tid = req.taskId ?? 'unknown';
            if (tid === 'spine:engine') {
              await writeTargetFile(req.cwd, 'crates/engine/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: tid, implementedFiles: ['crates/engine/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (tid === 'integrate:engine') {
              return { status: 'completed', summary: 'integrate', taskId: tid, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/d.c')) {
              cleanProbeLeafDAttempts += 1;
              const code =
                cleanProbeLeafDAttempts === 1
                  ? 'pub fn fn_d(x: i32) -> i32 { crate::fn_a(x) }\n#[test] fn t() {}\n'
                  : 'pub fn fn_d(x: i32) -> i32 { crate::a::fn_a(x) }\n#[test] fn t() {}\n';
              await writeTargetFile(req.cwd, 'crates/engine/src/d.rs', code);
              return { status: 'completed', summary: 'd', taskId: tid, implementedFiles: ['crates/engine/src/d.rs'], testFiles: ['crates/engine/src/d.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/engine/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: stem,
              taskId: tid,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'a' ? { wiringDelta: { manifestDeps: { memchr: '2.7' } } } : {}),
            };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c', 'fn_d'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build') && req.cwd.includes('leaf-') && cleanProbeLeafDAttempts > 0) {
            const dRs = await readFile(join(req.cwd, 'crates/engine/src/d.rs'), 'utf-8').catch(() => undefined);
            if (dRs === undefined) {
              // Baseline probe materialized checkpointTreeOid without d.rs -> builds clean!
              baselineProbeSawNoLeafD = true;
              return { exitCode: 0, stdout: 'baseline ok', stderr: '', durationMs: 2, timedOut: false };
            }
            if (dRs.includes('crate::fn_a(')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0603]: function `fn_a` is private', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const resB = await rtB.run({ until: 'unit:engine' });
    expect(resB.status).toBe('completed');
    expect(baselineProbeSawNoLeafD).toBe(true);
    expect(cleanProbeLeafDAttempts).toBe(2);
  });

  it.concurrent('ApiEvolutionCoordinator verifies active Wide-Unit WIP dependents in scratch worktree (refines to backwards-compatible, fails closed on exhaustion, ignores pre-existing baseline failures)', async () => {
    const root = await makeTempDir('api-evo-wip-compat');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/fts5.c'), 'int fts5_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/vtab.c'), 'int vtab_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'wip-compat-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    // Helper to build an isolated ApiEvolutionCoordinator harness with core certified and fts5 in wide-unit Step B WIP
    const {
      ApiEvolutionCoordinator,
      createLanguageExcludeMatcher,
    } = await import('../../../src/pipeline/index.js');
    const { PromptAssembler, AgentLauncher } = await import('../../../src/agents/index.js');
    const { Logger } = await import('../../../src/logging/logger.js');
    const { ProgressReporter } = await import('../../../src/observability/index.js');
    const { ObligationLedger, OracleRunner } = await import('../../../src/verification/index.js');

    const runScenario = async (opts: {
      readonly label: string;
      readonly mode: 'refine-compat' | 'exhaust-fail' | 'preexisting-broken-wip' | 'new-wip' | 'queued-wip' | 'intent-wip';
    }) => {
      const sRoot = join(root, opts.label);
      const sTarget = join(sRoot, 'target');
      const sState = join(sRoot, 'state');
      const sSpec = parseMigrationSpec({
        ...spec,
        target: { ...spec.target, outputPath: sTarget },
        pipeline: { ...spec.pipeline, stateDir: sState },
      });
      const pack = resolveTargetLanguagePack('rust');
      const excludeMatcher = createLanguageExcludeMatcher(pack);
      let publicationHook: (() => Promise<{ readonly ok: boolean; readonly reason?: string }>) | undefined;
      let changedAtIntent = false;
      let intentHookRejected = false;
      const gitRepo = fakeWs.createGitRepo({
        targetRoot: sTarget, stateDir: sState, runId: `run-${opts.label}`,
        faultInjector: { afterIntent: async ({ kind }) => {
          if (opts.mode !== 'intent-wip' || kind !== 'api-evolution' || changedAtIntent) return;
          changedAtIntent = true;
          const current = await gitRepo.loadUnitWip('fts5', { generation: 0, planHash: 'plan-wip-evo' });
          await gitRepo.saveUnitWip({
            state: { ...current!.state, completedTaskIds: [...current!.state.completedTaskIds, 'fts5-intent'], updatedAt: new Date().toISOString() },
            treeOid: current!.treeOid, expectedOldCommit: current!.commitOid, subject: 'aamf: fts5 changed after intent',
          });
          const validation = await publicationHook?.();
          intentHookRejected = validation?.ok === false;
          if (intentHookRejected) throw new Error(`wip-dependents-changed:core`);
        } },
      });
      const init = await gitRepo.initIntegration({ planHash: 'plan-wip-evo' });
      const ledger = new RunLedger(join(sState, 'run.db'));
      ledger.initRun({ runId: `run-${opts.label}`, planHash: 'plan-wip-evo', activeCommit: init.commitOid });
      const gitDir = await gitRepo.getGitDir();
      const pool = fakeWs.createWorktreePool({ gitDir, stateDir: sState, runId: `run-${opts.label}` });
      const mergeQueue = new MergeQueue({ gitRepo, ledger, worktreePool: pool, languagePack: pack });
      const logger = new Logger({ logDir: sState, level: 'debug', console: false });

      try {
        // Seed skeleton + certified `core` unit (v1 trait with `fn query(&self) -> i32`)
        const seed = await pool.acquire(init.commitOid);
        await writeTargetFile(seed.path, 'crates/core/Cargo.toml', '[package]\nname = "core"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/core/src/lib.rs', '// CORE_V1_TRAIT\npub trait Engine { fn query(&self) -> i32; }\n');
        await writeTargetFile(seed.path, 'crates/fts5/Cargo.toml', '[package]\nname = "fts5"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/fts5/src/lib.rs', '// UNWIRED_FTS5_ROOT\n');
        await writeTargetFile(seed.path, 'crates/vtab/Cargo.toml', '[package]\nname = "vtab"\nversion = "0.1.0"\n');
        await writeTargetFile(seed.path, 'crates/vtab/src/lib.rs', '// VTAB_ROOT\n');
        const baseTree = await gitRepo.writeTreeFromDir(seed.path, excludeMatcher);
        await seed.release();

        const coreBase = await gitRepo.promote(ledger, {
          generation: 0,
          planHash: 'plan-wip-evo',
          kind: 'unit-publish',
          unitId: 'core',
          expectedParentCommit: init.commitOid,
          resultTreeOid: baseTree,
        });
        await gitRepo.updateUnitRef('core', coreBase.commitOid, 1);
        ledger.recordUnitCertificate(0, {
          unitId: 'core',
          generation: 0,
          planHash: 'plan-wip-evo',
          treeOid: coreBase.treeOid,
          commitOid: coreBase.commitOid,
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
          checks: [],
          certifiedAt: new Date().toISOString(),
        });

        // Save active Wide-Unit Step B WIP for `fts5` (`integrateDone: false`, unwired lib.rs, wiringDeltas present!)
        const wipLease = await pool.acquire(coreBase.commitOid);
        await writeTargetFile(
          wipLease.path,
          'crates/fts5/src/index_mod.rs',
          opts.mode === 'preexisting-broken-wip'
            ? '// PREEXISTING_BROKEN_FTS5\npub fn broken_impl() {}\n'
            : '// FTS5_IMPLS_V1_ENGINE\npub struct Fts5Idx;\n',
        );
        const fts5WipTree = await gitRepo.writeTreeFromDir(wipLease.path, excludeMatcher);
        await wipLease.release();

        await gitRepo.saveUnitWip({
          state: {
            version: 1,
            runId: `run-${opts.label}`,
            generation: 0,
            planHash: 'plan-wip-evo',
            unitId: 'fts5',
            mode: 'wide-unit',
            forkCommit: coreBase.commitOid,
            forkTreeOid: coreBase.treeOid,
            completedTaskIds: ['fts5-t1'],
            spineDone: true,
            integrateDone: false,
            wiringDeltas: [{ taskId: 'fts5-t1', delta: { modules: ['index_mod'] } }],
            dischargedObligationIds: [],
            updatedAt: new Date().toISOString(),
          },
          treeOid: fts5WipTree,
          expectedOldCommit: '',
          subject: 'aamf: fts5 step-b wip',
        });

        let resolverCalls = 0;
        let sawWipGuidance = false;
        let sawNewWipGuidance = false;
        let scratchSawWiredFts5Lib = false;
        let addedWip = false;
        const sandbox = createMockSandbox(
          async (req) => {
            resolverCalls += 1;
            if (req.prompt.includes('Active In-Flight WIP Dependents') && req.prompt.includes('fts5')) {
              sawWipGuidance = true;
            }
            if (req.prompt.includes('Active In-Flight WIP Dependents') && req.prompt.includes('vtab')) sawNewWipGuidance = true;
            if (opts.mode === 'new-wip' && !addedWip) {
              addedWip = true;
              await gitRepo.saveUnitWip({
                state: {
                  version: 1, runId: `run-${opts.label}`, generation: 0, planHash: 'plan-wip-evo', unitId: 'vtab',
                  mode: 'stateful-unit-branch', forkCommit: coreBase.commitOid, forkTreeOid: coreBase.treeOid,
                  completedTaskIds: ['vtab-t1'], spineDone: false, integrateDone: false, wiringDeltas: [],
                  dischargedObligationIds: [], updatedAt: new Date().toISOString(),
                },
                treeOid: coreBase.treeOid, expectedOldCommit: '', subject: 'aamf: new vtab WIP',
              });
            }
            if (opts.mode === 'preexisting-broken-wip' || opts.mode === 'new-wip' || opts.mode === 'queued-wip' || opts.mode === 'intent-wip') {
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_ADDITIVE\npub trait Engine { fn query(&self) -> i32; fn extra(&self) -> i32 { 0 } }\n',
              );
            } else if (opts.mode === 'refine-compat' && resolverCalls >= 2) {
              // Round 2 refines to backwards-compatible default method!
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_V2_COMPAT_DEFAULT\npub trait Engine { fn query(&self) -> i32; fn query_ex(&self) -> i32 { self.query() } }\n',
              );
            } else {
              // Breaking trait method without default
              await writeTargetFile(
                req.cwd,
                'crates/core/src/lib.rs',
                '// CORE_V2_BREAKING_NO_DEFAULT\npub trait Engine { fn query(&self) -> i32; fn query_ex(&self) -> i32; }\n',
              );
            }
            return {
              status: 'completed',
              summary: `round ${resolverCalls}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/core/src/lib.rs'],
            };
          },
          async (req) => {
            if (req.command.includes('-p fts5')) {
              const coreLib = await readFile(join(req.cwd, 'crates/core/src/lib.rs'), 'utf-8').catch(() => '');
              const fts5Lib = await readFile(join(req.cwd, 'crates/fts5/src/lib.rs'), 'utf-8').catch(() => '');
              const fts5Mod = await readFile(join(req.cwd, 'crates/fts5/src/index_mod.rs'), 'utf-8').catch(() => '');
              if (fts5Lib.includes('pub mod index_mod;')) {
                scratchSawWiredFts5Lib = true;
              }
              if (!fts5Lib.includes('pub mod index_mod;')) {
                return { exitCode: 1, stdout: '', stderr: 'fts5 wiring missing', durationMs: 1, timedOut: false };
              }
              if (fts5Mod.includes('PREEXISTING_BROKEN_FTS5')) {
                return { exitCode: 1, stdout: '', stderr: 'preexisting broken fts5 wip', durationMs: 1, timedOut: false };
              }
              if (coreLib.includes('CORE_V2_BREAKING_NO_DEFAULT')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0046]: not all trait items implemented, missing: `query_ex`', durationMs: 1, timedOut: false };
              }
            }
            return undefined;
          },
        );

        const plan = {
          planHash: 'plan-wip-evo',
          units: [
            { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
            { id: 'fts5', name: 'FTS5', targetPath: 'crates/fts5', sourceFiles: ['src/fts5.c'], dependsOn: ['core'] },
            { id: 'vtab', name: 'VTab', targetPath: 'crates/vtab', sourceFiles: ['src/vtab.c'], dependsOn: ['core'] },
          ],
          tasks: [],
          boundaryContracts: [],
          effectiveParallelWidth: 2,
          serializationRatio: 0.5,
          createdAt: new Date().toISOString(),
        };

        const promptAssembler = new PromptAssembler(sSpec);
        const launcher = new AgentLauncher({
          spec: sSpec,
          backend: new MockAdapter(),
          sandbox,
        });
        const ctx = {
          spec: sSpec,
          runId: `run-${opts.label}`,
          stateDir: sState,
          gitRepo,
          ledger,
          sandbox,
          worktreePool: pool,
          mergeQueue,
          promptAssembler,
          launcher,
          languagePack: pack,
          oracleRunner: new OracleRunner(sandbox, sSpec.oracle, sSpec.verification.commandTimeoutMs),
          obligationLedger: new ObligationLedger(),
          progress: new ProgressReporter({ projectName: 'wip-compat-demo', runId: `run-${opts.label}` }),
          logger,
          excludeMatcher,
          getGeneration: () => 0,
          getRunPlanHash: () => 'plan-wip-evo',
          getMcpServers: () => undefined,
        };

        const submit = mergeQueue.submitUnitBranch.bind(mergeQueue);
        const candidateIds = new Set<string>();
        let hookProvided = false;
        let hookInvokedByQueue = false;
        let checks = 0;
        mergeQueue.submitUnitBranch = async (candidate) => {
          const stageCandidate = candidate as typeof candidate & {
            readonly opId?: string;
            readonly validateBeforePublication?: () => Promise<{ readonly ok: boolean; readonly reason?: string }>;
          };
          if (stageCandidate.opId) candidateIds.add(stageCandidate.opId);
          hookProvided = typeof stageCandidate.validateBeforePublication === 'function';
          publicationHook = stageCandidate.validateBeforePublication;
          return submit({
            ...candidate,
            getCurrentUpstreamTips: async () => {
              const tips = await candidate.getCurrentUpstreamTips();
              checks++;
              if (opts.mode === 'queued-wip' && checks === 1) {
                const current = await gitRepo.loadUnitWip('fts5', { generation: 0, planHash: 'plan-wip-evo' });
                await gitRepo.saveUnitWip({
                  state: { ...current!.state, completedTaskIds: [...current!.state.completedTaskIds, 'fts5-t2'], updatedAt: new Date().toISOString() },
                  treeOid: current!.treeOid, expectedOldCommit: current!.commitOid, subject: 'aamf: fts5 changed while queued',
                });
                expect((await publicationHook?.())?.ok).toBe(false);
                await candidate.getCurrentUpstreamTips();
              }
              return tips;
            },
            ...(stageCandidate.validateBeforePublication ? { validateBeforePublication: async () => {
              hookInvokedByQueue = true;
              return stageCandidate.validateBeforePublication!();
            } } : {}),
          });
        };
        const coordinator = new ApiEvolutionCoordinator(ctx, plan, 2);
        const result = await coordinator.evolve('vtab', {
          targetUnit: 'core',
          kind: 'breaking',
          reason: 'Need query_ex on Engine trait',
          proposedApi: 'fn query_ex(&self) -> i32',
        });

        const tipTree = await gitRepo.getCommitTree(await gitRepo.getTipCommit());
        const tipEntries = await gitRepo.readTreeEntries(tipTree);
        const publication = result.commitOid ? await gitRepo.readReceipt(result.commitOid) : undefined;
        const operationId = [...candidateIds][0];
        if (publication && operationId) {
          expect(publication.gateEvidence.some((gate) => gate.evidence?.['operationId'] === operationId)).toBe(true);
          if (hookInvokedByQueue) expect(publication.opId).toBe(operationId);
        }
        return {
          result,
          resolverCalls,
          sawWipGuidance,
          sawNewWipGuidance,
          scratchSawWiredFts5Lib,
          fts5LeakedToIntegration: tipEntries.has('crates/fts5/src/index_mod.rs'),
          fts5RootLibInIntegration: await gitRepo.readBlob(tipEntries.get('crates/fts5/src/lib.rs')!.oid),
          coreLibInIntegration: await gitRepo.readBlob(tipEntries.get('crates/core/src/lib.rs')!.oid),
          candidateIds, hookProvided, hookInvokedByQueue, intentHookRejected,
        };
      } finally {
        ledger.close();
      }
    };

    // Case A: Breaking v1 breaks fts5 WIP in scratch worktree -> refined to backwards-compatible default method -> merges cleanly without leaking fts5!
    const refined = await runScenario({ label: 'refine', mode: 'refine-compat' });
    expect(refined.result.merged).toBe(true);
    expect(refined.resolverCalls).toBe(2);
    expect(refined.sawWipGuidance).toBe(true);
    expect(refined.scratchSawWiredFts5Lib).toBe(true);
    expect(refined.fts5LeakedToIntegration).toBe(false);
    expect(refined.fts5RootLibInIntegration).toBe('// UNWIRED_FTS5_ROOT\n');
    expect(refined.coreLibInIntegration).toContain('CORE_V2_COMPAT_DEFAULT');

    // Case B: Maintainer exhausts rounds with fts5 WIP still broken -> fails closed without polluting integration!
    const exhausted = await runScenario({ label: 'exhaust', mode: 'exhaust-fail' });
    expect(exhausted.result.merged).toBe(false);
    expect(exhausted.result.brokenDependents).toEqual(['fts5']);
    expect(exhausted.resolverCalls).toBe(2);
    expect(exhausted.fts5LeakedToIntegration).toBe(false);
    expect(exhausted.coreLibInIntegration).toContain('CORE_V1_TRAIT');

    // Case C: Lazy baseline probe — pre-existing broken WIP on baseTreeOid does NOT block an additive evolution!
    const baselineBroken = await runScenario({ label: 'baseline', mode: 'preexisting-broken-wip' });
    expect(baselineBroken.result.merged).toBe(true);
    expect(baselineBroken.resolverCalls).toBe(1);
    expect(baselineBroken.fts5LeakedToIntegration).toBe(false);
    expect(baselineBroken.coreLibInIntegration).toContain('CORE_ADDITIVE');

    const newWip = await runScenario({ label: 'new-wip', mode: 'new-wip' });
    expect(newWip.result.merged).toBe(true);
    expect(newWip.resolverCalls).toBe(2);
    expect(newWip.sawNewWipGuidance).toBe(true);

    const queuedWip = await runScenario({ label: 'queued-wip', mode: 'queued-wip' });
    expect(queuedWip.result.merged).toBe(true);
    expect(queuedWip.resolverCalls).toBe(2);
    expect(queuedWip.hookProvided).toBe(true);
    expect(queuedWip.candidateIds.size).toBe(1);

    const intentWip = await runScenario({ label: 'intent-wip', mode: 'intent-wip' });
    expect(intentWip.result.merged).toBe(true);
    expect(intentWip.resolverCalls).toBe(2);
    expect(intentWip.intentHookRejected).toBe(true);
    expect(intentWip.hookProvided).toBe(true);
    expect(intentWip.candidateIds.size).toBe(1);
  });

  it.concurrent('Wide-Unit Step B handles concurrent StaleUnitEpochError via $0-LLM auto-pass AND bounded re-adaptation after unit-wide rebase', async () => {
    const root = await makeTempDir('step-b-stale-epoch');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    for (const f of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return core_fn(x); }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'step-b-stale-epoch-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    // Coordinate deterministic concurrency:
    // 1. All 3 leaves (a, b, c) start on epoch 0 concurrently.
    // 2. Leaf B and Leaf C finish authoring on epoch 0, then wait until Leaf A's API evolution + rebaseOntoFreshTip bumps epoch -> 1.
    // 3. Leaf B's code is compatible with core@v2 -> hits StaleUnitEpochError -> $0-LLM auto-pass (impl calls = 1!).
    // 4. Leaf C's code uses an old symbol incompatible with core@v2 -> hits StaleUnitEpochError -> fails re-verify -> runs bounded re-adaptation (impl calls = 2, sees materialized file + diagnostics) -> merges cleanly!
    let allLeavesStarted = 0;
    let releaseAllStarted!: () => void;
    const allStartedPromise = new Promise<void>((r) => {
      releaseAllStarted = r;
    });
    let releaseEpochBumped!: () => void;
    const epochBumpedPromise = new Promise<void>((r) => {
      releaseEpochBumped = r;
    });

    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let leafCReadaptSawPriorFile = false;
    let leafCReadaptSawRebaseDiag = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stale-epoch',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_fn'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_fn'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V1\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                allLeavesStarted += 1;
                if (allLeavesStarted === 3) releaseAllStarted();
                await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
                return {
                  status: 'needs-review',
                  summary: 'a needs core_v2',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'core',
                    kind: 'additive',
                    reason: 'Need core_v2 helper',
                    proposedApi: 'pub fn core_v2(x: i32) -> i32',
                  },
                };
              }
              // After stepBOnUnitRebased bumped epoch -> 1, release B & C so they hit StaleUnitEpochError!
              releaseEpochBumped();
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/b.c')) {
              leafBCalls += 1;
              allLeavesStarted += 1;
              if (allLeavesStarted === 3) releaseAllStarted();
              await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// COMPAT_LEAF_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([epochBumpedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/wide/src/b.rs'], testFiles: ['crates/wide/src/b.rs'], dischargedPlaceholders: [] };
            }

            // Leaf C: first attempt incompatible with CORE_V2; re-adaptation updates it cleanly
            leafCCalls += 1;
            if (leafCCalls === 1) {
              allLeavesStarted += 1;
              if (allLeavesStarted === 3) releaseAllStarted();
              await Promise.race([allStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// NEEDS_ADAPT_FOR_CORE_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([epochBumpedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'c v1', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
            }
            const existingC = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (existingC.includes('NEEDS_ADAPT_FOR_CORE_V2')) leafCReadaptSawPriorFile = true;
            if (req.prompt.includes('rebased onto evolved upstream API')) leafCReadaptSawRebaseDiag = true;
            await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// ADAPTED_FOR_CORE_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'c v2', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V2\npub fn core_fn(x: i32) -> i32 { x }\npub fn core_v2(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved core to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build -p wide')) {
            const coreRs = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const cRs = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (coreRs.includes('CORE_V2') && cRs.includes('NEEDS_ADAPT_FOR_CORE_V2')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0308]: leaf C requires adaptation for CORE_V2', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('completed');
    // Leaf B hit StaleUnitEpochError and passed deterministic build+test at $0 LLM cost!
    expect(leafBCalls).toBe(1);
    // Leaf C hit StaleUnitEpochError, failed build against CORE_V2, and re-adapted in-place!
    expect(leafCCalls).toBe(2);
    expect(leafCReadaptSawPriorFile).toBe(true);
    expect(leafCReadaptSawRebaseDiag).toBe(true);

    const coreCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    const wideCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide');
    expect(coreCert?.unitVersion).toBe(2);
    expect(wideCert?.dependencyVersions['core']).toBe(coreCert?.commitOid);
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-stale-epoch' });
    const entries = await gitRepo.readTreeEntries(wideCert!.treeOid);
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/c.rs')!.oid)).toContain('ADAPTED_FOR_CORE_V2');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/b.rs')!.oid)).toContain('COMPAT_LEAF_B');
  });

  it.concurrent('Wide-Unit Step A receives planned leaf ownership/visibility contract and Step B supports intra-unit spine evolution (implementer + auditor + concurrent StaleUnitEpochError)', async () => {
    const root = await makeTempDir('wide-unit-spine-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['a', 'b', 'c']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-spine-evo-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'every-task', maxTaskRetries: 2 },
    });

    let spinePrompt = '';
    let leafAPromptPolicyMatched = false;
    let resolverSawUnmergedLeafGuidance = false;
    let leafASawPreservedPriorEdit = false;
    let leafASawSpineChangelog = false;
    let leafCSawPreservedCandidate = false;
    let leafCSawAuditorSpineChangelog = false;
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let leafCAuditCalls = 0;
    let resolverCalls = 0;
    let spineEvoRanWithoutTempWiringLeak = false;

    let leavesStarted = 0;
    let releaseLeavesStarted!: () => void;
    const leavesStartedPromise = new Promise<void>((r) => {
      releaseLeavesStarted = r;
    });
    let releaseSpineEvolved!: () => void;
    const spineEvolvedPromise = new Promise<void>((r) => {
      releaseSpineEvolved = r;
    });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-spine-evo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '1 wide unit',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId === 'spine:wide') {
              spinePrompt = req.prompt;
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PURE_LIB\npub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', '// SPINE_V1\npub struct Spine;\n');
              return {
                status: 'completed',
                summary: 'spine v1',
                taskId: req.taskId,
                implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'],
                testFiles: [],
                dischargedPlaceholders: [],
              };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                if (
                  req.prompt.includes('targetUnit: "wide"')
                  && req.prompt.includes('NEVER ask the spine to import, register, or wire your own unmerged leaf files')
                  && req.prompt.includes('source-level dead-code-as-error pragma/attribute')
                ) {
                  leafAPromptPolicyMatched = true;
                }
                leavesStarted += 1;
                if (leavesStarted === 3) releaseLeavesStarted();
                await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
                await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_PRIOR_EDIT\n// NEEDS_SPINE_V2\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
                return { status: 'completed', summary: 'a attempt 1', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
              }
              if (leafACalls === 2) {
                return {
                  status: 'needs-review',
                  summary: 'a requests local spine visibility update',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'Expose spine_helper as pub(crate) for Step B leaves',
                    proposedApi: 'pub(crate) fn spine_helper() -> i32',
                  },
                };
              }
              // Attempt 3 after local spine evolution: prior edit preserved + changelogDiff present!
              const existingA = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
              const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (existingA.includes('LEAF_A_PRIOR_EDIT')) leafASawPreservedPriorEdit = true;
              if (req.prompt.includes('SPINE_V2') && spineRs.includes('SPINE_V2')) leafASawSpineChangelog = true;
              // Verify persisted WIP tree did not leak temporary wiring into Git while pre-wiring exposed `a` to leaf A
              const wipRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-spine-evo' });
              const wipCommit =
                (await wipRepo.getRef(wipRepo.unitWipRef('wide', 1)))
                ?? (await wipRepo.getRef(wipRepo.unitWipRef('wide', 0)));
              const wipTree = wipCommit ? await wipRepo.getCommitTree(wipCommit) : undefined;
              const wipEntries = wipTree ? await wipRepo.readTreeEntries(wipTree) : undefined;
              const wipLibEntry = wipEntries?.get('crates/wide/src/lib.rs');
              const wipLibRs = wipLibEntry ? await wipRepo.readBlob(wipLibEntry.oid) : '';
              if (
                libRs.includes('// PURE_LIB')
                && libRs.includes('pub mod a;')
                && wipLibRs.includes('// PURE_LIB')
                && !wipLibRs.includes('pub mod a;')
              ) {
                spineEvoRanWithoutTempWiringLeak = true;
              }
              releaseSpineEvolved();
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_FINAL\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'a final', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }

            if (req.prompt.includes('src/b.c')) {
              leafBCalls += 1;
              leavesStarted += 1;
              if (leavesStarted === 3) releaseLeavesStarted();
              await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// LEAF_B_OK\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              await Promise.race([spineEvolvedPromise, new Promise((r) => setTimeout(r, 2000))]);
              return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/wide/src/b.rs'], testFiles: ['crates/wide/src/b.rs'], dischargedPlaceholders: [] };
            }

            // Leaf C: passes build+test on attempt 1, auditor requests local spine evolution -> attempt 2 sees preserved candidate + SPINE_V3!
            leafCCalls += 1;
            if (leafCCalls === 1) {
              leavesStarted += 1;
              if (leavesStarted === 3) releaseLeavesStarted();
              await Promise.race([leavesStartedPromise, new Promise((r) => setTimeout(r, 1000))]);
              await Promise.race([spineEvolvedPromise, new Promise((r) => setTimeout(r, 2000))]);
              await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// LEAF_C_V1\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'c v1', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
            }
            const existingC = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
            if (existingC.includes('LEAF_C_V1')) leafCSawPreservedCandidate = true;
            if (req.prompt.includes('SPINE_V3') && spineRs.includes('SPINE_V3')) leafCSawAuditorSpineChangelog = true;
            await writeTargetFile(req.cwd, 'crates/wide/src/c.rs', '// LEAF_C_V2\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'c v2', taskId: req.taskId, implementedFiles: ['crates/wide/src/c.rs'], testFiles: ['crates/wide/src/c.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            resolverCalls += 1;
            if (req.prompt.includes('unmerged files are intentionally absent')) {
              resolverSawUnmergedLeafGuidance = true;
            }
            if (req.prompt.includes('spine_helper')) {
              await writeTargetFile(
                req.cwd,
                'crates/wide/src/spine.rs',
                '// SPINE_V2\npub struct Spine;\npub(crate) fn spine_helper() -> i32 { 42 }\n',
              );
              return { status: 'completed', summary: 'evolved spine to v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
            }
            await writeTargetFile(
              req.cwd,
              'crates/wide/src/spine.rs',
              '// SPINE_V3\npub struct Spine;\npub(crate) fn spine_helper() -> i32 { 42 }\npub(crate) fn spine_c_helper() -> i32 { 7 }\n',
            );
            return { status: 'completed', summary: 'evolved spine to v3', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
          }
          if (req.role === 'auditor') {
            const cRs = await readFile(join(req.cwd, 'crates/wide/src/c.rs'), 'utf-8').catch(() => '');
            if (req.taskId && req.prompt.includes('crates/wide/src/c.rs') && cRs.includes('LEAF_C_V1') && leafCAuditCalls === 0) {
              leafCAuditCalls += 1;
              return {
                status: 'completed',
                summary: 'needs spine_c_helper',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/c.rs'], checkedSymbols: ['fn_c'] },
                findings: [{ id: 'aud-c-1', severity: 'major', category: 'parity', filePath: 'crates/wide/src/c.rs', repairPaths: ['crates/wide/src/c.rs'], message: 'Use shared spine_c_helper instead of inline constant' }],
                apiChangeRequest: {
                  targetUnit: 'wide',
                  kind: 'additive',
                  reason: 'Expose spine_c_helper on shared spine',
                  proposedApi: 'pub(crate) fn spine_c_helper() -> i32',
                },
              };
            }
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-unit-build -p wide')) {
            const spineRs = await readFile(join(req.cwd, 'crates/wide/src/spine.rs'), 'utf-8').catch(() => '');
            const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
            if (aRs.includes('NEEDS_SPINE_V2') && !spineRs.includes('SPINE_V2')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0603]: function `spine_helper` is private', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('completed');

    // Fix 1 assertions: Step A spine prompt contains sorted leaf ownership & visibility/non-collision contract
    expect(spinePrompt).toContain('Wide-Unit Step B Leaf Ownership & Spine Visibility Contract');
    expect(spinePrompt).toContain('Package/unit-internal visibility');
    expect(spinePrompt).toContain('No path collisions with planned leaf files');
    expect(spinePrompt).toContain('Defer source-level dead-code hard-errors to Step C / Unit Gate');
    expect(spinePrompt).toContain('crates/wide/src/a.rs');
    expect(spinePrompt).toContain('crates/wide/src/b.rs');
    expect(spinePrompt).toContain('crates/wide/src/c.rs');
    expect(spinePrompt.indexOf('crates/wide/src/a.rs')).toBeLessThan(spinePrompt.indexOf('crates/wide/src/b.rs'));
    expect(spinePrompt.indexOf('crates/wide/src/b.rs')).toBeLessThan(spinePrompt.indexOf('crates/wide/src/c.rs'));

    // Fix 2 assertions: implementer + auditor local spine evolution, zero temp-wiring leak, preserved edits, concurrent rebase!
    expect(leafAPromptPolicyMatched).toBe(true);
    expect(resolverSawUnmergedLeafGuidance).toBe(true);
    expect(leafASawPreservedPriorEdit).toBe(true);
    expect(leafASawSpineChangelog).toBe(true);
    expect(spineEvoRanWithoutTempWiringLeak).toBe(true);
    expect(leafCSawPreservedCandidate).toBe(true);
    expect(leafCSawAuditorSpineChangelog).toBe(true);
    expect(leafBCalls).toBe(1); // Concurrent sibling leaf rebased via StaleUnitEpochError at $0 LLM cost!
    expect(resolverCalls).toBe(2);

    const wideCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide');
    expect(wideCert).toBeDefined();
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-spine-evo' });
    const entries = await gitRepo.readTreeEntries(wideCert!.treeOid);
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/spine.rs')!.oid)).toContain('SPINE_V3');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/a.rs')!.oid)).toContain('LEAF_A_FINAL');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/b.rs')!.oid)).toContain('LEAF_B_OK');
    expect(await gitRepo.readBlob(entries.get('crates/wide/src/c.rs')!.oid)).toContain('LEAF_C_V2');
  });

  it('Wide-Unit Step B drains in-flight leaves before releasing unit lease, preserves passing leaf work, skips queued leaves, and stops retries cleanly', async () => {
    const root = await makeTempDir('wide-unit-stepb-drain');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['a', 'b', 'c', 'd', 'e']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-stepb-drain',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const events: string[] = [];
    let stepAUnitLeasePath = '';
    let spineEvoLeasePath = '';
    let spineEvoLeaseCacheDir: string | undefined;
    const leafLeasePaths: string[] = [];
    const origAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const acquireSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origAcquire.call(this, commitOid, opts);
      if (opts?.leaseId?.startsWith('unit-wide-spine-evo-')) {
        spineEvoLeasePath = lease.path;
        spineEvoLeaseCacheDir = lease.cacheDir;
        const origRelease = lease.release.bind(lease);
        return {
          ...lease,
          release: async () => {
            events.push('spine-evo-lease-release');
            return origRelease();
          },
        };
      }
      if (opts?.leaseId?.startsWith('unit-wide-')) {
        stepAUnitLeasePath = lease.path;
        const origRelease = lease.release.bind(lease);
        return {
          ...lease,
          release: async () => {
            events.push('step-a-unit-lease-release');
            return origRelease();
          },
        };
      }
      if (opts?.leaseId?.startsWith('leaf-')) {
        leafLeasePaths.push(lease.path);
      }
      return lease;
    });

    let activeReady = 0;
    let releaseActiveReady!: () => void;
    const activeReadyPromise = new Promise<void>((r) => {
      releaseActiveReady = r;
    });
    let releaseSpineEvoEntered!: () => void;
    const spineEvoEnteredPromise = new Promise<void>((r) => {
      releaseSpineEvoEntered = r;
    });
    let releaseLeaf1Failed!: () => void;
    const leaf1FailedPromise = new Promise<void>((r) => {
      releaseLeaf1Failed = r;
    });

    let leaf1Calls = 0;
    let leaf2Calls = 0;
    let leaf3Calls = 0;
    let leaf4Calls = 0;
    let leaf5Calls = 0;
    let leaf2SawIntactLease = false;
    let spineEvoSawIntactLease = false;
    let leaf1TaskId = '';
    let leaf2TaskId = '';
    let leaf4TaskId = '';

    // Hook Step B's shared queue AbortSignal via PriorityWorkerPool.acquire so
    // `leaf1FailedPromise` resolves at the exact synchronous instant `recordStepBFatalError`
    // records Leaf 1's fatal error and aborts queued Step B siblings (zero setTimeout races).
    let stepBAbortHooked = false;
    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as PriorityWorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: PriorityWorkerPool,
      priority: Parameters<PriorityWorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (!stepBAbortHooked && signal && priority.workId.startsWith('leaf:wide:')) {
        stepBAbortHooked = true;
        if (signal.aborted) {
          releaseLeaf1Failed();
        } else {
          signal.addEventListener('abort', () => releaseLeaf1Failed(), { once: true });
        }
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-wide-stepb-drain',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
          { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
          { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['fn_b'] },
          { path: 'src/d.c', symbol: 'fn_d', lines: 400 },
          { path: 'src/e.c', symbol: 'fn_e', lines: 400 },
        ]),
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'architect') {
              return {
                status: 'completed',
                summary: '1 wide unit',
                outputFiles: [],
                units: [
                  {
                    id: 'wide',
                    name: 'Wide',
                    targetPath: 'crates/wide',
                    sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c', 'src/d.c', 'src/e.c'],
                    dependsOn: [],
                  },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              };
            }
            if (req.role === 'implementer') {
              if (req.taskId === 'spine:wide') {
                await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
                await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', '// SPINE_V1\npub struct Spine;\n');
                return {
                  status: 'completed',
                  summary: 'spine',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 1 (a.c): waits until all 4 concurrent leaves start & Leaf 5 enters evolveLocalSpine, then fails fatally
              if (req.prompt.includes('src/a.c')) {
                leaf1Calls += 1;
                leaf1TaskId = req.taskId ?? '';
                if (leaf1Calls === 1) {
                  activeReady += 1;
                  if (activeReady === 4) releaseActiveReady();
                  await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf1)');
                  await awaitBarrier(spineEvoEnteredPromise, 'stepb drain: spine evo entered');
                }
                await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// ALWAYS_FAIL_LEAF1\npub fn fn_a() {}\n');
                return {
                  status: 'completed',
                  summary: 'a fail',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/a.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 2 (b.c): in-flight passing attempt; finishes AFTER Leaf 1 fails and persists to unit-wip
              if (req.prompt.includes('src/b.c')) {
                leaf2Calls += 1;
                leaf2TaskId = req.taskId ?? '';
                activeReady += 1;
                if (activeReady === 4) releaseActiveReady();
                await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf2)');
                await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (leaf2)');
                leaf2SawIntactLease = existsSync(req.cwd);
                await writeTargetFile(req.cwd, 'crates/wide/src/b.rs', '// LEAF_B_SAVED\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
                events.push('leaf2-returning-pass');
                return {
                  status: 'completed',
                  summary: 'b ok',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/b.rs'],
                  testFiles: ['crates/wide/src/b.rs'],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 3 (c.c): depends on b.c -> must NEVER start once Leaf 1 has failed!
              if (req.prompt.includes('src/c.c')) {
                leaf3Calls += 1;
                return { status: 'completed', summary: 'c', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
              }

              // Leaf 4 (d.c): in-flight attempt 1 fails AFTER Leaf 1 fails -> must NOT start attempt 2!
              if (req.prompt.includes('src/d.c')) {
                leaf4Calls += 1;
                leaf4TaskId = req.taskId ?? '';
                if (leaf4Calls === 1) {
                  activeReady += 1;
                  if (activeReady === 4) releaseActiveReady();
                  await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf4)');
                  await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (leaf4)');
                }
                await writeTargetFile(req.cwd, 'crates/wide/src/d.rs', '// FAIL_LEAF4_ATTEMPT1\npub fn fn_d() {}\n');
                events.push(`leaf4-attempt-${leaf4Calls}`);
                return {
                  status: 'completed',
                  summary: 'd fail 1',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/d.rs'],
                  testFiles: [],
                  dischargedPlaceholders: [],
                };
              }

              // Leaf 5 (e.c): starts evolveLocalSpine BEFORE Leaf 1 fails; resolver runs on unit lease.path while Leaf 1 fails
              leaf5Calls += 1;
              if (leaf5Calls === 1) {
                activeReady += 1;
                if (activeReady === 4) releaseActiveReady();
                await awaitBarrier(activeReadyPromise, 'stepb drain: 4 leaves active (leaf5)');
                return {
                  status: 'needs-review',
                  summary: 'e requests local spine evolution',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'Expose shared helper on spine',
                    proposedApi: 'pub(crate) fn drain_helper() -> i32',
                  },
                };
              }
              return { status: 'completed', summary: 'e attempt 2', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.role === 'resolver') {
              // Inside evolveWideUnitSpine running on unit lease.path!
              releaseSpineEvoEntered();
              await awaitBarrier(leaf1FailedPromise, 'stepb drain: leaf1 failure recorded (spine-evo)');
              spineEvoSawIntactLease =
                existsSync(req.cwd)
                && req.cwd === spineEvoLeasePath
                && (spineEvoLeaseCacheDir === undefined || existsSync(spineEvoLeaseCacheDir));
              await writeTargetFile(
                req.cwd,
                'crates/wide/src/spine.rs',
                '// SPINE_V2_DRAIN\npub struct Spine;\npub(crate) fn drain_helper() -> i32 { 1 }\n',
              );
              events.push('spine-evo-completed');
              return {
                status: 'completed',
                summary: 'evolved spine during drain',
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: ['crates/wide/src/spine.rs'],
              };
            }
            return { status: 'completed', summary: 'ok', outputFiles: [] };
          },
          async (req) => {
            if (req.command.includes('mock-unit-build -p wide')) {
              const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              if (aRs.includes('ALWAYS_FAIL_LEAF1')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0001]: leaf1_fatal_error', durationMs: 2, timedOut: false };
              }
              const dRs = await readFile(join(req.cwd, 'crates/wide/src/d.rs'), 'utf-8').catch(() => '');
              if (dRs.includes('FAIL_LEAF4_ATTEMPT1')) {
                return { exitCode: 1, stdout: '', stderr: 'error[E0004]: leaf4_attempt1_error', durationMs: 2, timedOut: false };
              }
            }
            return undefined;
          },
        ),
      });

      let thrownErr: unknown;
      try {
        await rt.run({ until: 'unit:wide' });
      } catch (err) {
        thrownErr = err;
      }
      expect(thrownErr).toBeInstanceOf(Error);
      expect((thrownErr as Error).message).toContain(`Task "${leaf1TaskId}"`);
      expect((thrownErr as Error).message).not.toContain(`Task "${leaf4TaskId}"`);
    } finally {
      poolAcquireSpy.mockRestore();
      acquireSpy.mockRestore();
    }

    // (a) Unit lease.path & cacheDir remained intact while Leaf 2 and in-flight evolveLocalSpine finished
    expect(leaf2SawIntactLease).toBe(true);
    expect(spineEvoSawIntactLease).toBe(true);

    // (b) Leaf 2's passing work and evolved spine both persisted durably to unit-wip
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-stepb-drain' });
    try {
      const planHash = ledger.getRunMeta()!.planHash;
      const wip = await gitRepo.loadUnitWip('wide', { generation: 0, planHash });
      expect(wip).toBeDefined();
      expect(wip!.state.completedTaskIds).toContain(leaf2TaskId);
      const wipEntries = await gitRepo.readTreeEntries(wip!.treeOid);
      expect(await gitRepo.readBlob(wipEntries.get('crates/wide/src/b.rs')!.oid)).toContain('LEAF_B_SAVED');
      expect(await gitRepo.readBlob(wipEntries.get('crates/wide/src/spine.rs')!.oid)).toContain('SPINE_V2_DRAIN');

      // (c) Queued/dependent Leaf 3 NEVER started
      expect(leaf3Calls).toBe(0);

      // (d) In-flight Leaf 4 stopped after attempt 1 without starting attempt 2 (and Leaf 5 stopped before attempt 2)
      expect(leaf4Calls).toBe(1);
      expect(leaf5Calls).toBe(1);
      const leaf4Attempt = ledger.getLatestAttempt(leaf4TaskId, 0);
      expect(leaf4Attempt?.status).toBe('failed');
    } finally {
      ledger.close();
    }

    // (e) Step A unit lease was released BEFORE Step B ran, while spine-evo's short-lived lease
    // stayed intact until spine-evo completed and all worktrees were cleaned up on drain.
    const stepAReleaseIdx = events.indexOf('step-a-unit-lease-release');
    const spineEvoReleaseIdx = events.indexOf('spine-evo-lease-release');
    expect(stepAReleaseIdx).toBe(0);
    expect(spineEvoReleaseIdx).toBeGreaterThan(-1);
    expect(events.indexOf('spine-evo-completed')).toBeLessThan(spineEvoReleaseIdx);
    expect(existsSync(stepAUnitLeasePath)).toBe(false);
    expect(existsSync(spineEvoLeasePath)).toBe(false);
    for (const lp of leafLeasePaths) {
      expect(existsSync(lp)).toBe(false);
    }
  });

  it('records wip-health gate results to RunLedger and logs diagnostic command excerpts in verifyAndRepairWipUnit, runBoundedUnitResolver, and Step B stale-epoch re-verification', async () => {
    const root = await makeTempDir('wip-health-observability');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int fn_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int fn_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), 'int fn_c(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'wip-health-obs',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-unit-build -p {unit}',
          unitTest: 'mock-unit-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
      { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
      { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
    ]);

    let failOnB = true;
    let resolverRound = 0;
    const warnMessages: string[] = [];
    const logger = new Logger({ logDir: join(stateDir, 'logs'), level: 'debug', console: false });
    vi.spyOn(logger, 'warn').mockImplementation((msg: string) => {
      warnMessages.push(msg);
    });

    const makeSandbox = (breakSavedWip: boolean) =>
      createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide unit',
              outputFiles: [],
              units: [{ id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              return { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/b.c') && failOnB) {
              throw new Error('simulated crash before leaf b');
            }
            const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
            const rel = `crates/wide/src/${stem}.rs`;
            await writeTargetFile(req.cwd, rel, `// OK_${stem}\npub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            resolverRound += 1;
            if (resolverRound === 1) {
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// STILL_BROKEN_ROUND1\npub fn fn_a(x: i32) -> i32 { x }\n');
              return { status: 'completed', summary: 'round 1 partial', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] };
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// REPAIRED_ROUND2\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'round 2 fixed', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (breakSavedWip && req.command.includes('mock-unit-build -p wide')) {
            const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
            if (aRs.includes('OK_a')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0425]: cannot find value `missing_wip_sym` in crates/wide/src/a.rs', durationMs: 2, timedOut: false };
            }
            if (aRs.includes('STILL_BROKEN_ROUND1')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0308]: mismatched types in resolver_round1_repair', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      );

    // Run 1: saves WIP checkpoint with spine + leaf a, then crashes before leaf b
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-health-obs',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(false),
    });
    await expect(rt1.run({ until: 'unit:wide' })).rejects.toThrow(/simulated crash/);

    // Run 2 (resume): verifyAndRepairWipUnit hits initial wip-health-build:wide failure, then resolver fails round 1 and fixes round 2
    failOnB = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-health-obs',
      logger,
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: makeSandbox(true),
    });
    const res2 = await rt2.resume({ until: 'unit:wide' });
    expect(res2.status).toBe('completed');

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const wipHealthGates = ledger
        .listGateResults({ scopeKind: 'unit', scopeId: 'wide' })
        .filter((g) => g.gateName === 'wip-health-build:wide');
      // Initial failed health check + resolver round 1 failed check + resolver round 2 passed check
      expect(wipHealthGates.filter((g) => !g.passed).length).toBeGreaterThanOrEqual(2);
      expect(wipHealthGates.some((g) => g.passed)).toBe(true);
    } finally {
      ledger.close();
    }

    expect(warnMessages.some((m) => m.includes('missing_wip_sym'))).toBe(true);
    expect(warnMessages.some((m) => m.includes('resolver_round1_repair'))).toBe(true);
  });

  it.concurrent('chunks Unit-Gate audit resolution into <= 8-finding batches, records failed recheckDet to RunLedger, and repairs deterministic errors without discarding semantic fixes', async () => {
    const root = await makeTempDir('unit-gate-chunk-and-repair');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'unit-gate-chunk-repair',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', lint: 'mock-lint' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let auditCalls = 0;
    const resolverPrompts: string[] = [];
    let resolverCalls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-unit-chunk-repair',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return {
              status: 'completed',
              summary: 'implemented',
              taskId: req.taskId,
              implementedFiles: ['crates/core/src/core.rs'],
              testFiles: ['crates/core/src/core.rs'],
              dischargedPlaceholders: [],
            };
          }
          if (req.role === 'auditor') {
            auditCalls += 1;
            if (auditCalls === 1) {
              const findings = Array.from({ length: 10 }, (_, i) => ({
                id: `parity:core:bug_${String(i + 1).padStart(2, '0')}`,
                severity: 'major' as const,
                category: 'parity',
                message: `defect ${i + 1}`,
                filePath: 'crates/core/src/core.rs',
                repairPaths: ['crates/core/src/core.rs'],
                line: 1,
              }));
              return {
                status: 'completed',
                summary: '10 findings',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings,
              };
            }
            const content = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            expect(content).toContain('SEMANTIC_CHUNK_1');
            expect(content).toContain('SEMANTIC_CHUNK_2');
            expect(content).toContain('CLIPPY_REPAIRED');
            return {
              status: 'completed',
              summary: 'all 10 resolved',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
              verdicts: Array.from({ length: 10 }, (_, i) => ({ findingId: `parity:core:bug_${String(i + 1).padStart(2, '0')}`, status: 'confirmed-fixed', evidence: 'verified crates/core/src/core.rs' })),
            };
          }
          if (req.role === 'resolver') {
            resolverCalls += 1;
            resolverPrompts.push(req.prompt);
            if (resolverCalls === 1) {
              // Chunk 1 semantic edit introduces a transient lint warning
              await writeTargetFile(
                req.cwd,
                'crates/core/src/core.rs',
                '// SEMANTIC_CHUNK_1 LINT_ERR\npub fn core_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'chunk 1', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
            }
            if (resolverCalls === 2) {
              // Localized deterministic repair preserves SEMANTIC_CHUNK_1 and fixes LINT_ERR
              const prev = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
              expect(prev).toContain('SEMANTIC_CHUNK_1');
              await writeTargetFile(
                req.cwd,
                'crates/core/src/core.rs',
                prev.replace('LINT_ERR', 'CLIPPY_REPAIRED'),
              );
              return { status: 'completed', summary: 'repaired lint', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
            }
            // Chunk 2 semantic edit builds on top of committed chunk 1
            const prev = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            expect(prev).toContain('SEMANTIC_CHUNK_1');
            expect(prev).toContain('CLIPPY_REPAIRED');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `// SEMANTIC_CHUNK_2\n${prev}`);
            return { status: 'completed', summary: 'chunk 2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            const content = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            if (content.includes('LINT_ERR')) {
              return { exitCode: 1, stdout: '', stderr: 'error: clippy::unused_var on SEMANTIC_CHUNK_1', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
    // 3 resolver invocations: chunk 1/2 -> localized det-repair -> chunk 2/2
    expect(resolverCalls).toBe(3);
    expect(resolverPrompts[0]).toContain('chunk 1/2');
    expect(resolverPrompts[1]).toContain('Preserve Semantic Fixes');
    expect(resolverPrompts[2]).toContain('chunk 2/2');

    // Failed recheckDet gate was durably recorded in RunLedger (never silently lost)
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const lintGates = ledger
        .listGateResults({ scopeKind: 'unit', scopeId: 'core' })
        .filter((g) => g.gateName === 'unit-lint:core');
      expect(lintGates.some((g) => !g.passed)).toBe(true);
      expect(lintGates.some((g) => g.passed)).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it.concurrent('rejects Step B unmerged-leaf self-reference apiChangeRequest at $0, injects sourceSpans into task-audit, and freezes frozenTaskAuditQueue once', async () => {
    const root = await makeTempDir('stepb-selfref-and-freeze-f0');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), '/* a.c */\nint fn_a(int x) { return x + 42; }\n' + '\n'.repeat(400));
    await writeFile(join(sourceDir, 'src/b.c'), '/* b.c */\nint fn_b(int x) { return x + 7; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c.c */\nint fn_c(int x) { return x + 9; }\n');

    const spec = parseMigrationSpec({
      projectName: 'selfref-freeze-f0',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 4, maxAuditRounds: 2 },
      agents: { runtime: 'replay' },
      pipeline: { stateDir, coalesceSmallTasks: false, wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 }, confinement: { enabled: false } },
    });

    let leafACalls = 0;
    let leafAAudits = 0;
    let resolverCalls = 0;
    let sawSourceSnippetInAudit = false;
    let secondAuditPromptSawOriginalF0Only = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-selfref-freeze-f0',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [{ id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'resolver') {
          resolverCalls += 1;
          return { status: 'completed', summary: 'unexpected resolver', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
        }
        if (req.role === 'implementer') {
          if (req.taskId === 'spine:wide') {
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub struct Spine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.taskId === 'integrate:wide') {
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct Spine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/a.c')) {
            leafACalls += 1;
            if (leafACalls === 1) {
              // Invalid Step B request asking spine to wire its own unmerged file a.rs -> must be rejected at $0!
              return {
                status: 'needs-review',
                summary: 'ask spine to wire a.rs',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: {
                  targetUnit: 'wide',
                  kind: 'additive',
                  reason: 'Please wire crates/wide/src/a.rs into lib.rs',
                  proposedApi: 'pub mod a;',
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', `pub fn fn_a(x: i32) -> i32 { x + ${leafACalls === 2 ? 1 : 42} }\n#[test] fn ta() {}\n`);
            return { status: 'completed', summary: 'a impl', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
          }
          const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
          await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
          return { status: 'completed', summary: `${stem} impl`, taskId: req.taskId, implementedFiles: [`crates/wide/src/${stem}.rs`], testFiles: [`crates/wide/src/${stem}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          if (req.taskId && req.taskId !== 'spine:wide' && req.taskId !== 'integrate:wide' && req.prompt.includes('src/a.c')) {
            leafAAudits += 1;
            if (req.prompt.includes('return x + 42')) sawSourceSnippetInAudit = true;
            if (leafAAudits === 1) {
              return {
                status: 'completed',
                summary: 'fail sweep 1',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'parity:a:f0_bug', severity: 'critical', category: 'parity', message: 'wrong offset', filePath: 'crates/wide/src/a.rs', repairPaths: ['crates/wide/src/a.rs'], line: 1 }],
              };
            }
            if (leafAAudits === 2) {
              // Emit a causally linked regression while leaving f0_bug resolved; F_0 must remain frozen on attempt 3
              return {
                status: 'completed',
                summary: 'fail sweep 2 with new causal finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
                findings: [{ id: 'parity:a:r2_new', severity: 'major', category: 'parity', message: 'r2 regression', filePath: 'crates/wide/src/a.rs', repairPaths: ['crates/wide/src/a.rs'], line: 1, causedByChange: 'fn_a' }],
              };
            }
            secondAuditPromptSawOriginalF0Only =
              req.prompt.includes('parity:a:f0_bug') && !req.prompt.includes('parity:a:r2_new');
            return {
              status: 'completed',
              summary: 'pass',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/wide/src/a.rs'], checkedSymbols: ['fn_a'] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['Spine'] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('completed');
    expect(resolverCalls).toBe(0);
    expect(leafAAudits).toBe(3);
    expect(sawSourceSnippetInAudit).toBe(true);
    expect(secondAuditPromptSawOriginalF0Only).toBe(true);
  });

  it.concurrent('executes mid-sized disjoint parallel units concurrently in Zero-Spine Parallel Leaf Mode without Step A or Step C LLM calls when deterministic integration passes', async () => {
    const root = await makeTempDir('zero-spine-parallel');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/p1.c'), 'int p1(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/p2.c'), 'int p2(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/p3.c'), 'int p3(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'zero-spine-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, coalesceSmallTasks: false, confinement: { enabled: false } },
    });

    const seenTaskIds: string[] = [];
    let activeLeaves = 0;
    let maxConcurrentLeaves = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((r) => { releaseBarrier = r; });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-zero-spine-demo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/p1.c', symbol: 'p1', lines: 1200 },
        { path: 'src/p2.c', symbol: 'p2', lines: 1200 },
        { path: 'src/p3.c', symbol: 'p3', lines: 1200 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'proto unit',
            outputFiles: [],
            units: [{ id: 'proto', name: 'Proto', targetPath: 'crates/proto', sourceFiles: ['src/p1.c', 'src/p2.c', 'src/p3.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.taskId) seenTaskIds.push(req.taskId);
          activeLeaves += 1;
          maxConcurrentLeaves = Math.max(maxConcurrentLeaves, activeLeaves);
          if (activeLeaves >= 2) releaseBarrier();
          await Promise.race([barrier, new Promise((r) => setTimeout(r, 300))]);
          activeLeaves -= 1;
          const stem = req.prompt.includes('src/p1.c') ? 'p1' : req.prompt.includes('src/p2.c') ? 'p2' : 'p3';
          await writeTargetFile(req.cwd, `crates/proto/src/${stem}.rs`, `pub fn ${stem}() -> i32 { 1 }\n#[test] fn t_${stem}() {}\n`);
          return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [`crates/proto/src/${stem}.rs`], testFiles: [`crates/proto/src/${stem}.rs`], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/proto/src/p1.rs', 'crates/proto/src/p2.rs', 'crates/proto/src/p3.rs'], checkedSymbols: ['p1', 'p2', 'p3'] }, findings: [] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:proto' });
    expect(res.status).toBe('completed');
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'proto')?.status).toBe('certified');
    expect(maxConcurrentLeaves).toBeGreaterThanOrEqual(2);
    expect(seenTaskIds.some((id) => id.startsWith('spine:'))).toBe(false);
    expect(seenTaskIds.some((id) => id.startsWith('integrate:'))).toBe(false);
    expect(seenTaskIds).toHaveLength(3);
  });

  it.concurrent('injects live upstream Layer 2 API signatures, runs Single-Pass Seam Audit on unchanged task-audited non-L0 files, and coalesces concurrent Step B spine evolutions', async () => {
    const root = await makeTempDir('single-pass-seam-and-coalesce');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), '/* core */\nint core_init(void) { return 0; }\n');
    await writeFile(join(sourceDir, 'src/a.c'), '/* a */\nint fn_a(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), '/* b */\nint fn_b(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c */\nint fn_c(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'seam-and-coalesce',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      verification: { auditMode: 'every-task', sampleRate: 1 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });

    let sawUpstreamSigInApp = false;
    let sawSeamAuditForApp = false;
    let spineEvoResolverCalls = 0;
    let leafACalls = 0;
    let leafBCalls = 0;
    let bothReadyCount = 0;
    let releaseBoth!: () => void;
    const bothReady = new Promise<void>((r) => { releaseBoth = r; });

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-seam-coalesce',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_init', lines: 100 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_init'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_init'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_init'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'two units',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: ['core'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_init() -> i32 { 0 }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/lib.rs'], testFiles: ['crates/core/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('Live Compiled Upstream Unit APIs') && req.prompt.includes('pub fn core_init() -> i32')) {
            sawUpstreamSigInApp = true;
          }
          if (req.taskId === 'spine:app') {
            await writeTargetFile(req.cwd, 'crates/app/src/lib.rs', 'pub struct AppSpine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/app/src/lib.rs'], testFiles: ['crates/app/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.taskId === 'integrate:app') {
            await writeTargetFile(req.cwd, 'crates/app/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct AppSpine;\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/app/src/lib.rs'], testFiles: ['crates/app/src/lib.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/a.c')) {
            leafACalls += 1;
            if (leafACalls === 1) {
              bothReadyCount += 1;
              if (bothReadyCount === 2) releaseBoth();
              await Promise.race([bothReady, new Promise((r) => setTimeout(r, 500))]);
              return {
                status: 'needs-review',
                summary: 'a wants spine helper_a',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'app', kind: 'additive', reason: 'Need helper_a', proposedApi: 'pub(crate) fn helper_a() -> i32' },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/a.rs', 'pub fn fn_a() -> i32 { 1 }\n#[test] fn ta() {}\n');
            return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/app/src/a.rs'], testFiles: ['crates/app/src/a.rs'], dischargedPlaceholders: [] };
          }
          if (req.prompt.includes('src/b.c')) {
            leafBCalls += 1;
            if (leafBCalls === 1) {
              bothReadyCount += 1;
              if (bothReadyCount === 2) releaseBoth();
              await Promise.race([bothReady, new Promise((r) => setTimeout(r, 500))]);
              return {
                status: 'needs-review',
                summary: 'b wants spine helper_b',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'app', kind: 'additive', reason: 'Need helper_b', proposedApi: 'pub(crate) fn helper_b() -> i32' },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/b.rs', 'pub fn fn_b() -> i32 { 2 }\n#[test] fn tb() {}\n');
            return { status: 'completed', summary: 'b', taskId: req.taskId, implementedFiles: ['crates/app/src/b.rs'], testFiles: ['crates/app/src/b.rs'], dischargedPlaceholders: [] };
          }
          await writeTargetFile(req.cwd, 'crates/app/src/c.rs', 'pub fn fn_c() -> i32 { 3 }\n#[test] fn tc() {}\n');
          return { status: 'completed', summary: 'c', taskId: req.taskId, implementedFiles: ['crates/app/src/c.rs'], testFiles: ['crates/app/src/c.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'resolver') {
          spineEvoResolverCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          await writeTargetFile(
            req.cwd,
            'crates/app/src/lib.rs',
            `pub struct AppSpine;\npub(crate) fn helper_a() -> i32 { ${spineEvoResolverCalls} }\npub(crate) fn helper_b() -> i32 { 2 }\n#[test] fn t() {}\n`,
          );
          return { status: 'completed', summary: 'evolved spine', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/app/src/lib.rs'] };
        }
        if (req.role === 'auditor') {
          if (req.prompt.includes('Cross-Task Integration & Seam Audit')) {
            sawSeamAuditForApp = true;
          }
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [req.unitId === 'core' ? 'crates/core/src/lib.rs' : 'crates/app/src/lib.rs'], checkedSymbols: ['ok'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('completed');
    expect(sawUpstreamSigInApp).toBe(true);
    expect(sawSeamAuditForApp).toBe(true);
    expect(spineEvoResolverCalls).toBeGreaterThanOrEqual(1);
    expect(spineEvoResolverCalls).toBeLessThanOrEqual(2);
  });

  it.concurrent('runs scoped task-lint with relaxed dead_code on Step A/B, defers Step B task-lint on pre-existing sibling lint debt, and allows legitimate leaf spine requests mentioning the leaf in reason', async () => {
    const root = await makeTempDir('task-lint-and-selfref-prose');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), '/* a */\nint fn_a(void) { return 1; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), '/* b */\nint fn_b(void) { return 2; }\n');
    await writeFile(join(sourceDir, 'src/c.c'), '/* c */\nint fn_c(void) { return 3; }\n');

    const spec = parseMigrationSpec({
      projectName: 'task-lint-probe',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          lint: 'cargo clippy --workspace --all-targets -- -D warnings',
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });

    const seenClippyCommands: string[] = [];
    let spineEvoCalls = 0;
    let leafACalls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-lint-probe',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'wide',
              outputFiles: [],
              units: [{ id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/a.c', 'src/b.c', 'src/c.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PREEXISTING_SPINE_LINT\npub struct Spine;\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
            }
            if (req.taskId === 'integrate:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod a; pub mod b; pub mod c;\npub struct Spine;\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'int', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: ['crates/wide/src/lib.rs'], dischargedPlaceholders: [] };
            }
            if (req.prompt.includes('src/a.c')) {
              leafACalls += 1;
              if (leafACalls === 1) {
                // Legitimate request mentioning a.rs in reason prose only (no wiring intent) -> MUST NOT be falsely rejected!
                return {
                  status: 'needs-review',
                  summary: 'request spine helper',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'a.rs needs pub(crate) Spine::shared_val() helper for parity',
                    proposedApi: 'pub(crate) fn shared_val(&self) -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a() -> i32 { 1 }\n#[test] fn ta() {}\n');
              return { status: 'completed', summary: 'a', taskId: req.taskId, implementedFiles: ['crates/wide/src/a.rs'], testFiles: ['crates/wide/src/a.rs'], dischargedPlaceholders: [] };
            }
            const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
            await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}() -> i32 { 1 }\n#[test] fn t_${stem}() {}\n`);
            return { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [`crates/wide/src/${stem}.rs`], testFiles: [`crates/wide/src/${stem}.rs`], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            spineEvoCalls += 1;
            await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PREEXISTING_SPINE_LINT\npub struct Spine;\nimpl Spine { pub(crate) fn shared_val(&self) -> i32 { 1 } }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'evolved spine', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/lib.rs'] };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['Spine'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('cargo clippy')) {
            seenClippyCommands.push(req.command);
            const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
            const hasLeaf =
              existsSync(join(req.cwd, 'crates/wide/src/a.rs'))
              || existsSync(join(req.cwd, 'crates/wide/src/b.rs'))
              || existsSync(join(req.cwd, 'crates/wide/src/c.rs'));
            // Simulate pre-existing spine lint debt after spine merges (visible during Step B leaves + base probe)
            if (libRs.includes('PREEXISTING_SPINE_LINT') && (hasLeaf || seenClippyCommands.length > 1)) {
              return { exitCode: 1, stdout: '', stderr: 'error: clippy::style in pre-existing spine', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('completed');
    // Legitimate prose mentioning a.rs in reason was NOT falsely rejected at $0
    expect(spineEvoCalls).toBe(1);
    // Step A and Step B task-lint commands relaxed dead_code; integrate/unit-lint kept strict dead_code
    expect(seenClippyCommands.some((c) => c.includes('-p wide') && c.includes('-A dead_code'))).toBe(true);
    expect(seenClippyCommands.some((c) => c.includes('-p wide') && !c.includes('-A dead_code'))).toBe(true);
  });

  it.concurrent('preserves partial semantic resolver edits across Phase 3A deterministic gate rounds and persists improved tree to unit-wip across resume', async () => {
    const root = await makeTempDir('phase3a-partial-resolver');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'phase3a-partial-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
          lint: 'mock-lint',
        },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 1, maxAuditRounds: 1 },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]);

    // Run 1 (maxUnitRetries=1): resolver attempt 1 fixes LINT_A (leaving LINT_B) and honestly
    // reports status="failed" (semantic error). Phase 3A MUST preserve LINT_A_FIXED into the
    // recheck AND persist it in unit-wip even though the unit blocks on LINT_B.
    let run1LintSawPartialFix = false;
    let run1ResolverCalls = 0;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-phase3a-partial',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// LINT_A LINT_B\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] };
          }
          if (req.role === 'resolver') {
            run1ResolverCalls += 1;
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', cur.replace('LINT_A', 'LINT_A_FIXED'));
            return {
              status: 'failed',
              summary: 'Fixed LINT_A; LINT_B still remains',
              resolvedFindingIds: [],
              unresolvedFindingIds: ['unit-lint:core:command-failed'],
              modifiedFiles: ['crates/core/src/core.rs'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            if (cur.includes('LINT_A_FIXED')) run1LintSawPartialFix = true;
            if (cur.includes('LINT_A ') || cur.includes('LINT_B')) {
              return {
                exitCode: 1,
                stdout: '',
                stderr: cur.includes('LINT_A_FIXED') ? 'remaining: LINT_B' : 'remaining: LINT_A, LINT_B',
                durationMs: 2,
                timedOut: false,
              };
            }
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/blocked on deterministic gate failure/);
    expect(run1ResolverCalls).toBe(1);
    expect(run1LintSawPartialFix).toBe(true);
    const snapAfterFail = JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8')) as {
      units: Array<{ unitId: string; status: string }>;
    };
    expect(snapAfterFail.units.find((u) => u.unitId === 'core')?.status).toBe('failed');

    // Run 2 (resume): MUST hydrate the persisted partial fix (LINT_A_FIXED) from unit-wip,
    // reset unit status from failed/blocked to in-progress in both progress.json and run.db
    // even though all tasks are skipped, fix LINT_B in 1 resolver round, and certify `core`!
    let run2ResolverSawPersistedPartialFix = false;
    let run2UnitStatusDuringGateInProgressJson: string | undefined;
    let run2UnitStatusDuringGateInLedger: string | undefined;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-phase3a-partial',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'resolver') {
            const snap = JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8')) as {
              units: Array<{ unitId: string; status: string }>;
            };
            run2UnitStatusDuringGateInProgressJson = snap.units.find((u) => u.unitId === 'core')?.status;
            const l = new RunLedger(join(stateDir, 'run.db'));
            try {
              run2UnitStatusDuringGateInLedger = l.getUnit('core')?.status;
            } finally {
              l.close();
            }
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8');
            run2ResolverSawPersistedPartialFix = cur.includes('LINT_A_FIXED') && cur.includes('LINT_B');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', cur.replace('LINT_B', 'LINT_B_FIXED'));
            return {
              status: 'completed',
              summary: 'Fixed remaining LINT_B',
              resolvedFindingIds: ['unit-lint:core:command-failed'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/core/src/core.rs'],
            };
          }
          if (req.role === 'auditor') {
            return { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-lint')) {
            const cur = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            if (cur.includes('LINT_A ') || cur.includes('LINT_B\n') || cur.includes('LINT_B ')) {
              return { exitCode: 1, stdout: '', stderr: 'remaining lint error', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('completed');
    expect(run2ResolverSawPersistedPartialFix).toBe(true);
    expect(run2UnitStatusDuringGateInProgressJson).toBe('in-progress');
    expect(run2UnitStatusDuringGateInLedger).toBe('in-progress');
    expect(resumed.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
  });

  it.concurrent('scopes Round-2+ multi-shard Unit-Gate re-audits to still-unresolved activeFindings and resolverChangedFiles rather than all Sweep-1 frozenQueue shards', async () => {
    const root = await makeTempDir('reaudit-shard-scoping');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'reaudit-shard-scoping',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const shardsByAttempt = new Map<number, number[]>();
    let round2PromptSeen = '';

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-reaudit-shard-scoping',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '1 unit',
            outputFiles: [],
            units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          const padding = '\n// pad'.repeat(900);
          const implementedFiles: string[] = [];
          for (let i = 1; i <= 14; i++) {
            const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
            implementedFiles.push(rel);
          }
          await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          implementedFiles.push('crates/core/src/lib.rs');
          return {
            status: 'completed',
            summary: 'authored 15 files',
            taskId: req.taskId,
            implementedFiles,
            testFiles: ['crates/core/src/lib.rs'],
            dischargedPlaceholders: [],
          };
        }
        if (req.role === 'auditor') {
          const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
          const shardNum = match ? Number(match[1]) : 1;
          const list = shardsByAttempt.get(req.attempt) ?? [];
          list.push(shardNum);
          shardsByAttempt.set(req.attempt, list);

          if (req.attempt === 1) {
            if (shardNum === 1) {
              return {
                status: 'completed',
                summary: 'shard 1 failed',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
                findings: [{ id: 'parity:s1:bug', severity: 'major', category: 'parity', message: 'bug 1', filePath: 'crates/core/src/mod_01.rs', repairPaths: ['crates/core/src/mod_01.rs'], line: 1 }],
              };
            }
            if (shardNum === 3) {
              return {
                status: 'completed',
                summary: 'shard 3 failed',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs'], line: 1 }],
              };
            }
            return {
              status: 'completed',
              summary: 'shard 2 ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
              findings: [],
            };
          }

          if (req.attempt === 2) {
            // Round-1 re-audit: shard 1 is now resolved, shard 3 still has parity:s3:bug
            if (shardNum === 3) {
              return {
                status: 'completed',
                summary: 'shard 3 still failing',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
                findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3 remains', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs'], line: 1 }],
              };
            }
            return {
              status: 'completed',
              summary: 'shard 1 resolved',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
              findings: [],
              verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }],
            };
          }

          // Round-2 re-audit (attempt === 3): MUST run ONLY shard 3 and show ONLY parity:s3:bug
          round2PromptSeen = req.prompt;
          return {
            status: 'completed',
            summary: 'shard 3 resolved',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
            findings: [],
            verdicts: [{ findingId: 'parity:s3:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_14.rs' }],
          };
        }
        if (req.role === 'resolver') {
          if (req.attempt === 1) {
            if (req.prompt.includes('parity:s1:bug')) {
              const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
              await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// fixed s1\n${p1}`);
              return { status: 'completed', summary: 'r1', resolvedFindingIds: ['parity:s1:bug'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/mod_01.rs'] };
            }
            const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// partial s3\n${p14}`);
            return { status: 'completed', summary: 'r1', resolvedFindingIds: [], unresolvedFindingIds: ['parity:s3:bug'], modifiedFiles: ['crates/core/src/mod_14.rs'] };
          }
          const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// fixed s3\n${p14}`);
          return { status: 'completed', summary: 'r2', resolvedFindingIds: ['parity:s3:bug'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/mod_14.rs'] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
    expect((shardsByAttempt.get(1) ?? []).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect((shardsByAttempt.get(2) ?? []).sort((a, b) => a - b)).toEqual([1, 3]);
    // Round-2 re-audit MUST run ONLY shard 3 (not already-clean shard 1 or shard 2)
    expect(shardsByAttempt.get(3)).toEqual([3]);
    expect(round2PromptSeen).toContain('parity:s3:bug');
    expect(round2PromptSeen).not.toContain('parity:s1:bug');
  });

  it.concurrent('pulls in resolver-touched clean shard on Round-2 re-audit and preserves only activeFindings on shard crash', async () => {
    const root = await makeTempDir('reaudit-shard-crash-and-touched-clean');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'reaudit-shard-crash-and-touched-clean',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const shardsByAttempt = new Map<number, number[]>();

    const baseSandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: '1 unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const padding = '\n// pad'.repeat(900);
        const implementedFiles: string[] = [];
        for (let i = 1; i <= 14; i++) {
          const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
          implementedFiles.push(rel);
        }
        await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
        implementedFiles.push('crates/core/src/lib.rs');
        return {
          status: 'completed',
          summary: 'authored 15 files',
          taskId: req.taskId,
          implementedFiles,
          testFiles: ['crates/core/src/lib.rs'],
          dischargedPlaceholders: [],
        };
      }
      if (req.role === 'auditor') {
        const match = req.prompt.match(/\((\d+)\/(\d+)\)/);
        const shardNum = match ? Number(match[1]) : 1;
        const list = shardsByAttempt.get(req.attempt) ?? [];
        list.push(shardNum);
        shardsByAttempt.set(req.attempt, list);

        if (req.attempt === 1) {
          if (shardNum === 1) {
            return {
              status: 'completed',
              summary: 'shard 1 failed',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
              findings: [{ id: 'parity:s1:bug', severity: 'major', category: 'parity', message: 'bug 1', filePath: 'crates/core/src/mod_01.rs', repairPaths: ['crates/core/src/mod_01.rs'], line: 1 }],
            };
          }
          if (shardNum === 3) {
            return {
              status: 'completed',
              summary: 'shard 3 failed',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
              findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs', 'crates/core/src/mod_07.rs'], line: 1 }],
            };
          }
          return {
            status: 'completed',
            summary: 'shard 2 ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
            findings: [],
          };
        }

        if (req.attempt === 2) {
          if (shardNum === 3) {
            return {
              status: 'completed',
              summary: 'shard 3 still failing',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/core/src/mod_14.rs'], checkedSymbols: ['f_14'] },
              findings: [{ id: 'parity:s3:bug', severity: 'major', category: 'parity', message: 'bug 3 remains', filePath: 'crates/core/src/mod_14.rs', repairPaths: ['crates/core/src/mod_14.rs', 'crates/core/src/mod_07.rs'], line: 1 }],
            };
          }
          return {
            status: 'completed',
            summary: 'shard 1 resolved',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
            findings: [],
            verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }],
          };
        }

        // Round-2 re-audit (attempt === 3): shard 2 passes (shard 3 crash handled by wrapper below)
        return {
          status: 'completed',
          summary: 'shard 2 re-verified ok',
          outputFiles: [],
          passed: true,
          coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
          findings: [],
        };
      }
      if (req.role === 'resolver') {
        if (req.attempt === 1) {
          if (req.prompt.includes('parity:s1:bug')) {
            const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// fixed s1\n${p1}`);
            return { status: 'completed', summary: 'r1', resolvedFindingIds: ['parity:s1:bug'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/mod_01.rs'] };
          }
          const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// partial s3\n${p14}`);
          return { status: 'completed', summary: 'r1', resolvedFindingIds: [], unresolvedFindingIds: ['parity:s3:bug'], modifiedFiles: ['crates/core/src/mod_14.rs'] };
        }
        // Round-2 resolver edits both shard 3 (mod_14.rs) and previously untouched clean shard 2 (mod_07.rs)
        const p7 = await readFile(join(req.cwd, 'crates/core/src/mod_07.rs'), 'utf-8');
        const p14 = await readFile(join(req.cwd, 'crates/core/src/mod_14.rs'), 'utf-8');
        await writeTargetFile(req.cwd, 'crates/core/src/mod_07.rs', `// helper touched in s2\n${p7}`);
        await writeTargetFile(req.cwd, 'crates/core/src/mod_14.rs', `// fixed s3\n${p14}`);
        return { status: 'completed', summary: 'r2', resolvedFindingIds: ['parity:s3:bug'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/mod_07.rs', 'crates/core/src/mod_14.rs'] };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    });

    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (req.profile === 'online-agent' && req.command === 'mock-agent') {
          const [role, , , attemptStr] = req.args ?? [];
          const attempt = Number(attemptStr ?? '1');
          const prompt = req.stdin ?? '';
          if (role === 'auditor' && attempt === 3 && prompt.includes('(3/3)')) {
            const list = shardsByAttempt.get(attempt) ?? [];
            list.push(3);
            shardsByAttempt.set(attempt, list);
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'CLI crashed during Round-2 shard-3 re-audit',
              durationMs: 10,
              timedOut: false,
            };
          }
        }
        return baseSandbox.exec(req);
      },
    };

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-reaudit-shard-crash-and-touched-clean',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox,
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    expect((shardsByAttempt.get(1) ?? []).sort((a, b) => a - b)).toEqual([1, 2, 3]);
    expect((shardsByAttempt.get(2) ?? []).sort((a, b) => a - b)).toEqual([1, 3]);
    // Round-2 re-audit pulls in resolver-touched Shard 2 alongside Shard 3 while still skipping untouched resolved Shard 1
    expect((shardsByAttempt.get(3) ?? []).sort((a, b) => a - b)).toEqual([2, 3]);

    // Shard-3 crash (!launched.ok) preserves ONLY still-unresolved activeFindings (parity:s3:bug), never resurrecting parity:s1:bug
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:s3:bug']);
  });

  it.concurrent('retries only failed non-code Sweep-1 shards, excludes audit-error from code resolver, and checkpoints landed Phase 3B audit chunks to unit-wip', async () => {
    const root = await makeTempDir('stage3-partial-shard-retry-and-wip');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'partial-shard-retry-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test' },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const sweepCallsByShard = new Map<number, number[]>();
    const resolverPrompts: string[] = [];
    let shard3FailsRemaining = 2; // Fails both Sweep-1 attempt 1 and targeted retry attempt 2
    let sawAuditWipCommitDuringReaudit = false;
    const { execFileSync } = await import('node:child_process');

    const baseSandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          status: 'completed',
          summary: '1 unit',
          outputFiles: [],
          units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
          patterns: '# Patterns',
          boundaryContracts: [],
          ownershipSketch: {},
          risks: [],
        };
      }
      if (req.role === 'implementer') {
        const padding = '\n// pad'.repeat(900);
        const implementedFiles: string[] = [];
        for (let i = 1; i <= 14; i++) {
          const rel = `crates/core/src/mod_${String(i).padStart(2, '0')}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn f_${i}(x: i32) -> i32 { x + ${i} }${padding}\n`);
          implementedFiles.push(rel);
        }
        await writeTargetFile(req.cwd, 'crates/core/src/lib.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
        implementedFiles.push('crates/core/src/lib.rs');
        return {
          status: 'completed',
          summary: 'authored 15 files',
          taskId: req.taskId,
          implementedFiles,
          testFiles: ['crates/core/src/lib.rs'],
          dischargedPlaceholders: [],
        };
      }
      if (req.role === 'auditor') {
        const shardNum = req.prompt.includes('(1/3)') ? 1 : req.prompt.includes('(2/3)') ? 2 : 3;
        const list = sweepCallsByShard.get(shardNum) ?? [];
        list.push(req.attempt);
        sweepCallsByShard.set(shardNum, list);

        // Sweep 1 (attempt 1): Shard 1 reports a code bug, Shard 2 is clean, Shard 3 crashes (handled in wrapper)
        if (req.attempt === 1 && shardNum === 1) {
          return {
            status: 'completed',
            summary: 'shard 1 bug',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/core/src/mod_01.rs'], checkedSymbols: ['f_1'] },
            findings: [
              {
                id: 'parity:s1:bug',
                severity: 'critical',
                category: 'parity',
                message: 'shard 1 parity bug',
                filePath: 'crates/core/src/mod_01.rs',
                repairPaths: ['crates/core/src/mod_01.rs', 'crates/core/src/actions/mod.rs', 'crates/core/src/actions/parity_tests.rs', 'crates/core/src/dispatch_tests.rs'],
                line: 1,
              },
            ],
          };
        }
        if (req.attempt === 1 && shardNum === 2) {
          return {
            status: 'completed',
            summary: 'shard 2 clean',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: ['crates/core/src/mod_07.rs'], checkedSymbols: ['f_7'] },
            findings: [],
          };
        }
        // Round-1 re-audit (attempt 2): verify landed audit chunk was checkpointed to unit-wip before re-audit
        const wipRefs = execFileSync(
          'git',
          ['-C', targetDir, 'for-each-ref', '--format=%(refname) %(subject)', 'refs/aamf/'],
          { encoding: 'utf-8' },
        );
        if (wipRefs.includes('unit-gate-audit-resolver')) {
          sawAuditWipCommitDuringReaudit = true;
        }
        return {
          status: 'completed',
          summary: `shard ${shardNum} clean`,
          outputFiles: [],
          passed: true,
          coverage: {
            checkedFiles: [shardNum === 1 ? 'crates/core/src/mod_01.rs' : 'crates/core/src/mod_14.rs'],
            checkedSymbols: ['f_1'],
          },
          findings: [],
          ...(shardNum === 1 && req.attempt === 2 ? { verdicts: [{ findingId: 'parity:s1:bug', status: 'confirmed-fixed', evidence: 'verified crates/core/src/mod_01.rs' }] } : {}),
        };
      }
      if (req.role === 'resolver') {
        resolverPrompts.push(req.prompt);
        const p1 = await readFile(join(req.cwd, 'crates/core/src/mod_01.rs'), 'utf-8');
        await writeTargetFile(req.cwd, 'crates/core/src/mod_01.rs', `// FIXED_S1\n${p1}`);
        // Create a #[cfg(test)]-only file wired via #[path] in a test module; finalizeScopedUnitEdit
        // must NOT overwrite actions/mod.rs with an unconditional `pub mod parity_tests;`.
        await writeTargetFile(req.cwd, 'crates/core/src/actions/mod.rs', 'pub fn run() {}\n');
        await writeTargetFile(req.cwd, 'crates/core/src/actions/parity_tests.rs', '#[test] fn parity() {}\n');
        await writeTargetFile(
          req.cwd,
          'crates/core/src/dispatch_tests.rs',
          '#[path = "actions/parity_tests.rs"]\nmod action_parity;\n',
        );
        return {
          status: 'completed',
          summary: 'fixed shard 1 parity bug',
          modifiedFiles: [
            'crates/core/src/mod_01.rs',
            'crates/core/src/actions/mod.rs',
            'crates/core/src/actions/parity_tests.rs',
            'crates/core/src/dispatch_tests.rs',
          ],
          resolvedFindingIds: ['parity:s1:bug'],
          unresolvedFindingIds: [],
        };
      }
      return { status: 'completed', summary: 'ok', outputFiles: [] };
    });

    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (req.profile === 'online-agent' && req.command === 'mock-agent') {
          const [role, , , attemptStr] = req.args ?? [];
          const attempt = Number(attemptStr ?? '1');
          const prompt = req.stdin ?? '';
          if (role === 'auditor' && prompt.includes('(3/3)') && shard3FailsRemaining > 0) {
            shard3FailsRemaining -= 1;
            const list = sweepCallsByShard.get(3) ?? [];
            list.push(attempt);
            sweepCallsByShard.set(3, list);
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'Provider flagged request (transient 422)',
              durationMs: 10,
              timedOut: false,
            };
          }
        }
        return baseSandbox.exec(req);
      },
    };

    const rt = new AamfRuntime(spec, {
      runId: 'run-partial-shard-retry-and-wip',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 20 },
      ]),
      sandbox,
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('completed');
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('certified');

    // Shard 2 was clean in Sweep 1 and untouched by resolver: MUST run only once (never retried with shard 3, never dragged into Round-1 re-audit!)
    expect(sweepCallsByShard.get(2)).toEqual([1]);
    // Shard 1 ran in Sweep 1 (attempt 1) + Round-1 re-audit (attempt 2), NOT retried during Sweep 1
    expect(sweepCallsByShard.get(1)).toEqual([1, 2]);
    // Shard 3 failed Sweep 1 attempt 1, retried alone at attempt 2, and then succeeded in Round-1 re-audit (attempt 2)
    expect(sweepCallsByShard.get(3)).toEqual([1, 2, 2]);

    // Code resolver MUST receive only the code finding (parity:s1:bug), NEVER the provider audit-error!
    expect(resolverPrompts.length).toBe(1);
    expect(resolverPrompts[0]).toContain('parity:s1:bug');
    expect(resolverPrompts[0]).not.toContain('audit-error');
    expect(resolverPrompts[0]).not.toContain('Provider flagged request');

    // Landed Phase 3B audit chunk MUST be persisted to unit-wip before re-audit
    expect(sawAuditWipCommitDuringReaudit).toBe(true);

    // Resolver-owned module layout must be preserved (no injected `pub mod parity_tests;` in actions/mod.rs)
    const actionsMod = execFileSync(
      'git',
      ['-C', targetDir, 'show', `${cert!.commitOid}:crates/core/src/actions/mod.rs`],
      { encoding: 'utf-8' },
    );
    expect(actionsMod).not.toContain('parity_tests');
  });

  const implDone = (taskId: string | undefined, files: string[], summary = 'ok') => ({
    status: 'completed',
    summary,
    taskId,
    implementedFiles: files,
    testFiles: files,
    dischargedPlaceholders: [],
  });

  async function runWideUnitScenario(opts: {
    label: string;
    unitId?: string;
    files?: readonly { path: string; symbol: string; code?: string; lines?: number; calls?: readonly string[] }[];
    submoduleSplits?: Record<
      string,
      readonly { targetPath: string; startLine: number; endLine: number; symbols?: readonly string[] }[]
    >;
    commands?: Record<string, string>;
    maxTaskRetries?: number;
    offlineVerify?: boolean;
    onImplementer: (
      req: MockReq,
      dirs: { targetDir: string; stateDir: string; runId: string },
    ) => Promise<Record<string, unknown>>;
    onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>;
    wrapSandbox?: (base: SandboxExecutor) => SandboxExecutor;
  }) {
    const unitId = opts.unitId ?? 'gc';
    const runId = `run-${opts.label}`;
    const root = await makeTempDir(opts.label);
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const files = opts.files ?? [
      { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
      { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
      { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
    ];
    for (const f of files) {
      await writeTargetFile(sourceDir, f.path, f.code ?? `int ${f.symbol}(int x) { return x; }\n`);
    }
    const spec = parseMigrationSpec({
      projectName: opts.label,
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: opts.commands ?? {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build',
          unitTest: 'mock-test',
        },
      },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxTaskRetries: opts.maxTaskRetries ?? 2,
        ...(opts.offlineVerify !== undefined ? { offlineVerify: opts.offlineVerify } : {}),
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
    });
    const baseSandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'wide unit',
            outputFiles: [],
            units: [
              {
                id: unitId,
                name: unitId.toUpperCase(),
                targetPath: `crates/${unitId}`,
                sourceFiles: files.map((f) => f.path),
                dependsOn: [],
              },
            ],
            ...(opts.submoduleSplits ? { submoduleSplits: opts.submoduleSplits } : {}),
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          return opts.onImplementer(req, { targetDir, stateDir, runId });
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [`crates/${unitId}/src/lib.rs`], checkedSymbols: ['Spine'] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      },
      opts.onExec,
    );
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId,
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: opts.wrapSandbox ? opts.wrapSandbox(baseSandbox) : baseSandbox,
    });
    return rt.run({ until: `unit:${unitId}` });
  }

  it.concurrent('pre-wires Wide-Unit Step B leaf worktrees before implementer launch, strips untouched transient wiring, and still rejects unauthorized unowned edits', async () => {
    let planAttempt = 0;
    let planSawPrewiredLibAndSubMod = false;
    let planSawPrewiringPolicyPrompt = false;
    let planAttempt2SawPathViolation = false;
    let wipLibStayedCleanAfterLeafMerge = false;

    const res = await runWideUnitScenario({
      label: 'stepb-prewire',
      files: [
        { path: 'src/a.c', symbol: 'fn_a', lines: 400 },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400 },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400 },
        {
          path: 'src/heap/plan.c',
          symbol: 'fn_plan',
          code: 'int fn_plan(int x) { return x; }\nint fn_sweep(int x) { return x; }\n',
          lines: 400,
          calls: ['fn_a'],
        },
      ],
      submoduleSplits: {
        'src/heap/plan.c': [
          { targetPath: 'crates/gc/src/heap/plan.rs', startLine: 1, endLine: 401, symbols: ['fn_plan'] },
          { targetPath: 'crates/gc/src/heap/sweep.rs', startLine: 402, endLine: 410 },
        ],
      },
      async onImplementer(req, { targetDir, stateDir, runId }) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// SPINE_ROOT\npub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          const wipRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId });
          const wipCommit =
            (await wipRepo.getRef(wipRepo.unitWipRef('gc', 1)))
            ?? (await wipRepo.getRef(wipRepo.unitWipRef('gc', 0)));
          if (wipCommit) {
            const entries = await wipRepo.readTreeEntries(await wipRepo.getCommitTree(wipCommit));
            const libEntry = entries.get('crates/gc/src/lib.rs');
            const libBlob = libEntry ? await wipRepo.readBlob(libEntry.oid) : '';
            wipLibStayedCleanAfterLeafMerge =
              libBlob.includes('// SPINE_ROOT')
              && !libBlob.includes('pub mod heap;')
              && !entries.has('crates/gc/src/heap/mod.rs');
          }
          return implDone(req.taskId, [], 'integrate');
        }
        if (req.prompt.includes('You own `crates/gc/src/heap/sweep.rs`')) {
          await writeTargetFile(req.cwd, 'crates/gc/src/heap/sweep.rs', 'pub fn fn_sweep(x: i32) -> i32 { x }\n#[test] fn t_sweep() {}\n');
          return implDone(req.taskId, ['crates/gc/src/heap/sweep.rs'], 'sweep');
        }
        if (req.prompt.includes('You own `crates/gc/src/heap/plan.rs`')) {
          planAttempt += 1;
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          const heapModRs = await readFile(join(req.cwd, 'crates/gc/src/heap/mod.rs'), 'utf-8').catch(() => '');
          if (planAttempt === 1 && libRs.includes('pub mod a;') && libRs.includes('pub mod heap;') && heapModRs.includes('pub mod plan;')) {
            planSawPrewiredLibAndSubMod = true;
          }
          if (req.prompt.includes('already temporarily wired in this worktree') && req.prompt.includes('Do NOT edit or format root barrel or manifest files')) {
            planSawPrewiringPolicyPrompt = true;
          }
          await writeTargetFile(req.cwd, 'crates/gc/src/heap/plan.rs', 'pub fn fn_plan(x: i32) -> i32 { crate::a::fn_a(x) }\n#[test] fn t_plan() {}\n');
          if (planAttempt === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', `${libRs}\n// UNAUTHORIZED_EDIT\n`);
            return implDone(req.taskId, ['crates/gc/src/heap/plan.rs'], 'illegal edit');
          }
          if (req.prompt.includes('Task edited files outside allowed paths')) planAttempt2SawPathViolation = true;
          return implDone(req.taskId, ['crates/gc/src/heap/plan.rs'], 'plan clean');
        }
        const stem = req.prompt.includes('src/a.c') ? 'a' : req.prompt.includes('src/b.c') ? 'b' : 'c';
        await writeTargetFile(req.cwd, `crates/gc/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
        return implDone(req.taskId, [`crates/gc/src/${stem}.rs`], stem);
      },
    });

    expect(res.status).toBe('completed');
    expect(planAttempt).toBe(2);
    expect(planSawPrewiredLibAndSubMod).toBe(true);
    expect(planSawPrewiringPolicyPrompt).toBe(true);
    expect(planAttempt2SawPathViolation).toBe(true);
    expect(wipLibStayedCleanAfterLeafMerge).toBe(true);
  });

  it.concurrent('grants bounded non-semantic retries for zero-progress schema failures without consuming semantic task attempts', async () => {
    let leafACalls = 0;
    const leafASeenAttempts: number[] = [];
    let leafA4SawBuildDiag = false;

    const res = await runWideUnitScenario({
      label: 'zero-progress-retry',
      unitId: 'wide',
      maxTaskRetries: 1,
      async onImplementer(req) {
        if (req.taskId === 'spine:wide') {
          await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub struct Spine;\n#[test] fn t() {}\n');
          return implDone(req.taskId, ['crates/wide/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:wide') return implDone(req.taskId, [], 'integrate');
        if (req.prompt.includes('src/a.c')) {
          if (leafACalls === 2) {
            await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// BROKEN_BUILD\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
            return implDone(req.taskId, ['crates/wide/src/a.rs'], 'broken');
          }
          if (req.prompt.includes('BROKEN_BUILD_DIAG')) leafA4SawBuildDiag = true;
          await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', 'pub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/wide/src/a.rs'], 'fixed');
        }
        const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
        await writeTargetFile(req.cwd, `crates/wide/src/${stem}.rs`, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
        return implDone(req.taskId, [`crates/wide/src/${stem}.rs`], stem);
      },
      async onExec(req) {
        if (req.command.includes('mock-build')) {
          const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
          if (aRs.includes('BROKEN_BUILD')) {
            return { exitCode: 1, stdout: '', stderr: 'BROKEN_BUILD_DIAG: missing semicolon', durationMs: 2, timedOut: false };
          }
        }
        return undefined;
      },
      wrapSandbox: (base) => ({
        confined: true,
        async exec(req) {
          if (req.profile === 'online-agent' && req.command === 'mock-agent') {
            const [role, taskId, , attemptStr] = req.args ?? [];
            if (role === 'implementer' && taskId !== 'spine:wide' && taskId !== 'integrate:wide' && (req.stdin ?? '').includes('src/a.c')) {
              leafACalls += 1;
              leafASeenAttempts.push(Number(attemptStr ?? '0'));
              if (leafACalls === 1 || leafACalls === 3) {
                return { exitCode: 0, stdout: '', stderr: '', durationMs: 5, timedOut: false };
              }
            }
          }
          return base.exec(req);
        },
      }),
    });

    expect(res.status).toBe('completed');
    expect(leafACalls).toBe(4);
    expect(leafASeenAttempts).toEqual([1, 1, 2, 2]);
    expect(leafA4SawBuildDiag).toBe(true);
  });

  it.concurrent('probes serial and leaf-scoped parallel task-test execution to defer Step B cross-module races to Step C while rejecting intra-leaf, Step C, and deterministic failures', async () => {
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafCCalls = 0;
    let integrateCalls = 0;
    let leafBSawIntraLeafRaceDiag = false;
    let leafCSawSerialProbeOutput = false;
    let integrateAttempt1SawDeferredRaceNotes = false;
    let integrateAttempt2SawOwnParallelRaceDiag = false;
    const seenTestCommands: string[] = [];

    const res = await runWideUnitScenario({
      label: 'parallel-test-race',
      offlineVerify: false,
      commands: {
        build: 'cargo build --workspace',
        test: 'cargo test --workspace',
        unitBuild: 'cargo build -p {unit}',
        unitTest: 'cargo test -p {unit}',
      },
      async onImplementer(req) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// UNLOCKED_SPINE_WRITE_WATCH\npub struct Spine;\n#[test] fn spine_t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          integrateCalls += 1;
          if (integrateCalls === 1) {
            if (req.prompt.includes('Deferred Cross-Module Parallel Test Races') && req.prompt.includes('crates/gc/src/a.rs')) {
              integrateAttempt1SawDeferredRaceNotes = true;
            }
            return implDone(req.taskId, [], 'int v1');
          }
          if (req.prompt.includes('Parallel test-isolation race in unit "gc"') && req.prompt.includes('--test-threads=1')) {
            integrateAttempt2SawOwnParallelRaceDiag = true;
          }
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', libRs.replace('UNLOCKED_SPINE_WRITE_WATCH', 'MUTEX_GUARDED_SPINE_WRITE_WATCH'));
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'int v2');
        }
        if (req.prompt.includes('src/a.c')) {
          leafACalls += 1;
          await writeTargetFile(req.cwd, 'crates/gc/src/a.rs', '// CROSS_MODULE_RACE_A\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/gc/src/a.rs'], 'leaf a');
        }
        if (req.prompt.includes('src/b.c')) {
          leafBCalls += 1;
          if (leafBCalls === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// INTRA_LEAF_RACE_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
            return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b racy');
          }
          if (req.prompt.includes('Parallel test-isolation race inside leaf') && req.prompt.includes('b::')) {
            leafBSawIntraLeafRaceDiag = true;
          }
          await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CLEAN_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
          return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b fixed');
        }
        leafCCalls += 1;
        if (leafCCalls === 1) {
          await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', '// DET_FAIL_C\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
          return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c buggy');
        }
        if (req.prompt.includes('SERIAL_ASSERTION_LEFT_EQ_RIGHT')) leafCSawSerialProbeOutput = true;
        await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', '// CLEAN_C\npub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
        return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c fixed');
      },
      async onExec(req) {
        if (!req.command.includes('cargo test')) return undefined;
        seenTestCommands.push(req.command);
        const isSerial = req.command.includes('--test-threads=1');
        const isScoped = req.command.includes('--lib -- ');
        const readSrc = (f: string) => readFile(join(req.cwd, `crates/gc/src/${f}`), 'utf-8').catch(() => '');
        const [libRs, aRs, bRs, cRs] = await Promise.all([readSrc('lib.rs'), readSrc('a.rs'), readSrc('b.rs'), readSrc('c.rs')]);
        if (cRs.includes('DET_FAIL_C')) {
          return isSerial
            ? { exitCode: 101, stdout: "thread 'c::tc' panicked at SERIAL_ASSERTION_LEFT_EQ_RIGHT\ntest result: FAILED. 1 passed; 1 failed; 0 ignored;\n", stderr: '', durationMs: 2, timedOut: false }
            : { exitCode: 138, stdout: '', stderr: "process didn't exit successfully (signal: 10, SIGBUS)", durationMs: 2, timedOut: false };
        }
        if (bRs.includes('INTRA_LEAF_RACE_B')) {
          if (isSerial) return { exitCode: 0, stdout: 'test result: ok. 3 passed; 0 failed; 0 ignored;\n', stderr: '', durationMs: 2, timedOut: false };
          return { exitCode: req.command.includes('--lib -- b::') ? 101 : 138, stdout: 'leaf b parallel race failure\n', stderr: 'signal: 10, SIGBUS', durationMs: 2, timedOut: false };
        }
        if (libRs.includes('UNLOCKED_SPINE_WRITE_WATCH') && aRs.includes('CROSS_MODULE_RACE_A') && !isSerial && !isScoped) {
          return { exitCode: 138, stdout: '', stderr: "process didn't exit successfully (signal: 10, SIGBUS)", durationMs: 2, timedOut: false };
        }
        return { exitCode: 0, stdout: 'test result: ok. 4 passed; 0 failed; 0 ignored;\n', stderr: '', durationMs: 2, timedOut: false };
      },
    });

    expect(res.status).toBe('completed');
    expect(leafACalls).toBe(1);
    expect(leafBCalls).toBe(2);
    expect(leafBSawIntraLeafRaceDiag).toBe(true);
    expect(leafCCalls).toBe(2);
    expect(leafCSawSerialProbeOutput).toBe(true);
    expect(integrateCalls).toBe(2);
    expect(integrateAttempt1SawDeferredRaceNotes).toBe(true);
    expect(integrateAttempt2SawOwnParallelRaceDiag).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc -- --test-threads=1'))).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc --lib -- a::'))).toBe(true);
    expect(seenTestCommands.some((c) => c.includes('cargo test -p gc --lib -- b::'))).toBe(true);
  });

  it.concurrent('composes Step B cross-module task-test deferral with base task-lint deferral while rejecting leaf-introduced lint errors', async () => {
    let leafACalls = 0;
    let leafBCalls = 0;
    let leafBSawOwnLintError = false;

    const res = await runWideUnitScenario({
      label: 'compose-deferrals',
      offlineVerify: false,
      commands: {
        build: 'cargo build --workspace',
        test: 'cargo test --workspace',
        unitBuild: 'cargo build -p {unit}',
        unitTest: 'cargo test -p {unit}',
        lint: 'cargo clippy --workspace -- -D warnings',
      },
      async onImplementer(req) {
        if (req.taskId === 'spine:gc') {
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', '// BASE_LINT_AND_RACE\npub struct Spine;\n#[test] fn spine_t() {}\n');
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'spine');
        }
        if (req.taskId === 'integrate:gc') {
          const libRs = await readFile(join(req.cwd, 'crates/gc/src/lib.rs'), 'utf-8');
          await writeTargetFile(req.cwd, 'crates/gc/src/lib.rs', libRs.replace('BASE_LINT_AND_RACE', 'CLEAN_SPINE'));
          return implDone(req.taskId, ['crates/gc/src/lib.rs'], 'integrate');
        }
        if (req.prompt.includes('src/a.c')) {
          leafACalls += 1;
          await writeTargetFile(req.cwd, 'crates/gc/src/a.rs', '// CROSS_RACE_AND_BASE_LINT\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn ta() {}\n');
          return implDone(req.taskId, ['crates/gc/src/a.rs'], 'leaf a');
        }
        if (req.prompt.includes('src/b.c')) {
          leafBCalls += 1;
          if (leafBCalls === 1) {
            await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CROSS_RACE_AND_OWN_LINT\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
            return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b lint err');
          }
          if (req.prompt.includes('LEAF_B_OWN_CLIPPY_ERROR')) leafBSawOwnLintError = true;
          await writeTargetFile(req.cwd, 'crates/gc/src/b.rs', '// CLEAN_B\npub fn fn_b(x: i32) -> i32 { x }\n#[test] fn tb() {}\n');
          return implDone(req.taskId, ['crates/gc/src/b.rs'], 'leaf b fixed');
        }
        await writeTargetFile(req.cwd, 'crates/gc/src/c.rs', 'pub fn fn_c(x: i32) -> i32 { x }\n#[test] fn tc() {}\n');
        return implDone(req.taskId, ['crates/gc/src/c.rs'], 'leaf c');
      },
      async onExec(req) {
        const readSrc = (f: string) => readFile(join(req.cwd, `crates/gc/src/${f}`), 'utf-8').catch(() => '');
        const [libRs, aRs, bRs] = await Promise.all([readSrc('lib.rs'), readSrc('a.rs'), readSrc('b.rs')]);
        if (req.command.includes('cargo test')) {
          const isProbe = req.command.includes('--test-threads=1') || req.command.includes('--lib -- ');
          if (libRs.includes('BASE_LINT_AND_RACE') && (aRs.includes('CROSS_RACE_AND_BASE_LINT') || bRs.includes('CROSS_RACE_AND_OWN_LINT')) && !isProbe) {
            return { exitCode: 138, stdout: '', stderr: 'signal: 10, SIGBUS', durationMs: 2, timedOut: false };
          }
          return { exitCode: 0, stdout: 'test result: ok. 3 passed; 0 failed; 0 ignored;\n', stderr: '', durationMs: 2, timedOut: false };
        }
        if (req.command.includes('cargo clippy')) {
          if (bRs.includes('CROSS_RACE_AND_OWN_LINT')) {
            return { exitCode: 101, stdout: '', stderr: 'error: LEAF_B_OWN_CLIPPY_ERROR', durationMs: 2, timedOut: false };
          }
          if (libRs.includes('BASE_LINT_AND_RACE') && !bRs.includes('CLEAN_B') && leafACalls === 1 && leafBCalls === 0) {
            return { exitCode: 101, stdout: '', stderr: 'error: pre-existing base spine clippy debt', durationMs: 2, timedOut: false };
          }
          return { exitCode: 0, stdout: '', stderr: '', durationMs: 2, timedOut: false };
        }
        return undefined;
      },
    });

    expect(res.status).toBe('completed');
    expect(leafACalls).toBe(1);
    expect(leafBCalls).toBe(2);
    expect(leafBSawOwnLintError).toBe(true);
  });

  it.concurrent('loads pre-PR-421 unit-wip commits without parallelTestRaceNotes cleanly on resume', async () => {
    const root = await makeTempDir('wip-resume-backcompat');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await writeTargetFile(targetDir, 'README.md', 'init\n');

    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-backcompat' });
    const init = await repo.initIntegration({ planHash: 'plan-abc' });
    const saved = await repo.saveUnitWip({
      state: {
        version: 1,
        runId: 'run-wip-backcompat',
        generation: 0,
        planHash: 'plan-abc',
        unitId: 'clr-gc',
        mode: 'wide-unit',
        forkCommit: init.commitOid,
        forkTreeOid: init.treeOid,
        completedTaskIds: ['leaf-1', 'leaf-2'],
        spineDone: true,
        integrateDone: false,
        wiringDeltas: [],
        dischargedObligationIds: [],
        updatedAt: new Date().toISOString(),
      },
      treeOid: init.treeOid,
    });
    const loaded = await repo.loadUnitWip('clr-gc', { generation: 0, planHash: 'plan-abc' });
    expect(loaded?.commitOid).toBe(saved.commitOid);
    expect(loaded?.state.completedTaskIds).toEqual(['leaf-1', 'leaf-2']);
    expect(loaded?.state.parallelTestRaceNotes).toBeUndefined();
  });

  it.concurrent('ApiEvolutionBudget scales ceiling by fan-in, preserves exact targetUnit case & internal whitespace, isolates per-caller stalls, and enforces shared unit ceiling', async () => {
    const {
      ApiEvolutionBudget,
      computeUnitApiEvolutionCeiling,
    } = await import('../../../src/pipeline/index.js');

    expect(computeUnitApiEvolutionCeiling({ dependsOn: [] })).toBe(8);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a', 'b'] })).toBe(8);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a', 'b', 'c', 'd', 'e'] })).toBe(10);
    expect(computeUnitApiEvolutionCeiling({ dependsOn: ['a'] }, 4)).toBe(4);

    const budget = new ApiEvolutionBudget('app', 10);
    // Allows > 3 distinct evolutions when they succeed
    for (let i = 1; i <= 4; i++) {
      expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: `pub fn f${i}() -> i32` }, 'task-1').allowed).toBe(true);
      budget.recordOutcome(true, 'task-1');
    }
    expect(budget.count).toBe(4);

    // Rejects conservative duplicate (leading/trailing whitespace & CRLF normalized)
    const dup = budget.tryAcquire({ targetUnit: ' core ', proposedApi: '  pub fn f2() -> i32\r\n' }, 'task-1');
    expect(dup.allowed).toBe(false);
    expect(dup.reason).toContain('Duplicate API evolution request');

    // Preserves case-sensitive targetUnit IDs and internal whitespace inside API strings/literals
    expect(budget.tryAcquire({ targetUnit: 'Core', proposedApi: 'pub fn f2() -> i32' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');
    expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: 'pub const SEP: &str = "a  b";' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');
    expect(budget.tryAcquire({ targetUnit: 'core', proposedApi: 'pub const SEP: &str = "a b";' }, 'task-1').allowed).toBe(true);
    budget.recordOutcome(true, 'task-1');

    // Stops caller `leaf-a` on 2 consecutive unmerged failures without stalling sibling `leaf-b`
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail1()' }, 'leaf-a').allowed).toBe(true);
    budget.recordOutcome(false, 'leaf-a');
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail2()' }, 'leaf-a').allowed).toBe(true);
    budget.recordOutcome(false, 'leaf-a');
    expect(budget.isExhaustedOrStalled('leaf-a')).toBe(true);
    expect(budget.isExhaustedOrStalled('leaf-b')).toBe(false);
    const stalled = budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn fail3()' }, 'leaf-a');
    expect(stalled.allowed).toBe(false);
    expect(stalled.reason).toContain('stalled');

    // Sibling `leaf-b` still succeeds until shared unit ceiling (10) is reached
    expect(budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn leaf_b_ok()' }, 'leaf-b').allowed).toBe(true);
    budget.recordOutcome(true, 'leaf-b');
    expect(budget.count).toBe(10);
    const limited = budget.tryAcquire({ targetUnit: 'vfs', proposedApi: 'pub fn over_limit()' }, 'unit-gate');
    expect(limited.allowed).toBe(false);
    expect(limited.reason).toContain('API evolution limit reached');
  });

  it.concurrent('allows >3 distinct Unit Gate API evolutions across upstream units, surfaces constraints on duplicate/stall, injects integrator/boundary guidance, runs unitBoundaryCheck, and blocks structural audit debt', async () => {
    const root = await makeTempDir('part1-unit-gate-evo-and-structural');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/vfs.c'), 'int vfs_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/capi.c'), 'int capi_fn(int x) { return core_fn(x) + vfs_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'part1-unit-gate',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
          unitBoundaryCheck: 'mock-boundary-check --unit {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 2 },
    });

    const units = [
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'vfs', name: 'VFS', targetPath: 'crates/vfs', sourceFiles: ['src/vfs.c'], dependsOn: [] },
      {
        id: 'capi',
        name: 'Public CAPI',
        targetPath: 'crates/capi',
        sourceFiles: ['src/capi.c'],
        dependsOn: ['core', 'vfs'],
        isPublicBoundary: true,
      },
    ];

    let implSawStructuralGuidance = false;
    let auditorSawStructuralGuidance = false;
    let resolverSawApiEvoConstraint = false;
    let capiAuditSweep = 0;
    let capiResolverCalls = 0;
    const evolvedApis: string[] = [];
    const boundaryCheckCommands: Array<{ cmd: string; unitId?: string; unitPkg?: string; unitPath?: string }> = [];

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-part1-evo',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/vfs.c', symbol: 'vfs_fn' },
        { path: 'src/capi.c', symbol: 'capi_fn', calls: ['core_fn', 'vfs_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: '3 units with public integrator',
              outputFiles: [],
              units,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (
              uid === 'capi'
              && req.prompt.includes('Structural Wiring & Public Boundary Contract')
              && req.prompt.includes('unwired-integration')
              && req.prompt.includes('missing-export')
            ) {
              implSawStructuralGuidance = true;
            }
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return {
              status: 'completed',
              summary: `impl ${uid}`,
              taskId: req.taskId,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
            };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'capi') {
              if (
                req.prompt.includes('Structural Wiring & Public Boundary Contract')
                && req.prompt.includes('unwired-integration')
                && req.prompt.includes('missing-export')
              ) {
                auditorSawStructuralGuidance = true;
              }
              if (req.prompt.includes('Unit Gate Scope')) {
                capiAuditSweep += 1;
                if (capiAuditSweep === 1) {
                  return {
                    status: 'completed',
                    summary: 'needs upstream APIs',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/capi/src/capi.rs'], checkedSymbols: ['capi_fn'] },
                    findings: [
                      {
                        id: 'parity:crates/capi/src/capi.rs:capi_fn',
                        severity: 'major',
                        category: 'parity',
                        message: 'needs 4 upstream helpers across core and vfs',
                        filePath: 'crates/capi/src/capi.rs',
                        repairPaths: ['crates/capi/src/capi.rs'],
                      },
                    ],
                    // 1st evolution from Sweep 1 auditor
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'need core_h1',
                      proposedApi: 'pub fn core_h1() -> i32',
                    },
                  };
                }
              }
            }
            return {
              status: 'completed',
              summary: 'clean audit',
              outputFiles: [],
              passed: true,
              coverage: {
                checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`],
                checkedSymbols: [`${req.unitId ?? 'core'}_fn`],
              },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            // Upstream maintainer invocations during ApiEvolutionCoordinator
            if (req.unitId === 'core' || req.unitId === 'vfs') {
              const apiMatch = /pub fn (\w+)\(\) -> i32/.exec(req.prompt);
              const fnName = apiMatch?.[1] ?? `evo_${evolvedApis.length + 1}`;
              evolvedApis.push(`${req.unitId}:${fnName}`);
              const rel = `crates/${req.unitId}/src/${req.unitId}.rs`;
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn ${fnName}() -> i32 { 1 }\n`);
              return {
                status: 'completed',
                summary: `evolved ${req.unitId} with ${fnName}`,
                resolvedFindingIds: [],
                unresolvedFindingIds: [],
                modifiedFiles: [rel],
              };
            }
            // Unit Gate audit resolver on `capi`: request 3 more distinct evolutions (total 4 > old cap 3!),
            // then a duplicate request (must warn + surface API Evolution Constraints instead of silently dropping!),
            // then land the fix!
            capiResolverCalls += 1;
            if (req.prompt.includes('API Evolution Constraints') && req.prompt.includes('Duplicate API evolution request')) {
              resolverSawApiEvoConstraint = true;
            }
            if (capiResolverCalls === 1) {
              return {
                status: 'needs-review',
                summary: 'evo 2',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need core_h2', proposedApi: 'pub fn core_h2() -> i32' },
              };
            }
            if (capiResolverCalls === 2) {
              return {
                status: 'needs-review',
                summary: 'evo 3',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'need vfs_h1', proposedApi: 'pub fn vfs_h1() -> i32' },
              };
            }
            if (capiResolverCalls === 3) {
              return {
                status: 'needs-review',
                summary: 'evo 4 (> old hardcoded cap 3!)',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'need vfs_h2', proposedApi: 'pub fn vfs_h2() -> i32' },
              };
            }
            if (capiResolverCalls === 4) {
              // Duplicate request: rejected by ApiEvolutionBudget without calling upstream maintainer again!
              return {
                status: 'needs-review',
                summary: 'duplicate evo',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'vfs', kind: 'additive', reason: 'retry duplicate', proposedApi: '  pub fn vfs_h2() -> i32\r\n' },
              };
            }
            await writeTargetFile(
              req.cwd,
              'crates/capi/src/capi.rs',
              '// RESOLVED_WITH_4_EVOS\npub fn capi_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n',
            );
            return {
              status: 'completed',
              summary: 'resolved capi using evolved upstream APIs',
              resolvedFindingIds: ['parity:crates/capi/src/capi.rs:capi_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/capi/src/capi.rs'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (req.command.includes('mock-boundary-check')) {
            boundaryCheckCommands.push({
              cmd: req.command,
              unitId: req.env?.['AAMF_UNIT_ID'],
              unitPkg: req.env?.['AAMF_UNIT_PACKAGE'],
              unitPath: req.env?.['AAMF_UNIT_PATH'],
            });
            return { exitCode: 0, stdout: 'boundary exports verified\n', stderr: '', durationMs: 1, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:capi' });
    expect(res.status).toBe('completed');
    expect(implSawStructuralGuidance).toBe(true);
    expect(auditorSawStructuralGuidance).toBe(true);
    expect(evolvedApis).toEqual(['core:core_h1', 'core:core_h2', 'vfs:vfs_h1', 'vfs:vfs_h2']);
    expect(resolverSawApiEvoConstraint).toBe(true);
    // unitBoundaryCheck ran ONLY on the public-boundary unit `capi`, with `{unit}` expanded and env vars set
    expect(boundaryCheckCommands.length).toBeGreaterThanOrEqual(1);
    expect(boundaryCheckCommands.every((c) => c.unitId === 'capi' && c.unitPath === 'crates/capi' && c.cmd.includes('--unit capi'))).toBe(true);

    // Sub-case B: Persistent `unwired-integration` / `missing-export` audit debt MUST block (never age out into provisional)
    const rootB = await makeTempDir('part1-structural-block');
    const sourceDirB = join(rootB, 'source');
    const targetDirB = join(rootB, 'target');
    const stateDirB = join(rootB, 'state');
    await mkdir(join(sourceDirB, 'src'), { recursive: true });
    await writeFile(join(sourceDirB, 'src/capi.c'), 'int capi_open(void) { return 0; }\n');

    const specB = parseMigrationSpec({
      projectName: 'part1-structural-block',
      source: { path: sourceDirB, language: 'c' },
      target: {
        outputPath: targetDirB,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: stateDirB, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    const rtB = new AamfRuntime(specB, {
      ...fakeWs.runtimeOptions,
      runId: 'run-structural-block',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDirB, [{ path: 'src/capi.c', symbol: 'capi_open' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'boundary unit',
            outputFiles: [],
            units: [{ id: 'capi', name: 'CAPI', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: [], isPublicBoundary: true }],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/capi/src/capi.rs', 'pub fn capi_open() -> i32 { 0 }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/capi/src/capi.rs'], testFiles: ['crates/capi/src/capi.rs'], dischargedPlaceholders: [] };
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'missing exports',
            outputFiles: [],
            passed: false,
            coverage: { checkedFiles: ['crates/capi/src/capi.rs'], checkedSymbols: ['capi_open'] },
            findings: [
              {
                id: 'missing-export:crates/capi/src/capi.rs:capi_open',
                severity: 'critical',
                category: 'missing-export',
                message: 'Declared public ABI export capi_open is not exported',
                filePath: 'crates/capi/src/capi.rs',
                repairPaths: ['crates/capi/src/capi.rs'],
              },
            ],
          };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/capi/src/capi.rs', '// still missing export\npub fn capi_open() -> i32 { 0 }\n#[test] fn t() {}\n');
          return { status: 'completed', summary: 'attempted fix', resolvedFindingIds: [], unresolvedFindingIds: ['missing-export:crates/capi/src/capi.rs:capi_open'], modifiedFiles: ['crates/capi/src/capi.rs'] };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    await expect(rtB.run({ until: 'unit:capi' })).rejects.toThrow(
      /blocked on structural completeness audit finding\(s\)/,
    );
    const ledgerB = new RunLedger(join(stateDirB, 'run.db'));
    try {
      expect(ledgerB.getUnit('capi')?.status).toBe('blocked');
    } finally {
      ledgerB.close();
    }
  });

  it.concurrent('preserves compiling resolver edits across accepted/rejected apiChangeRequest, enforces shared per-unit ceiling, and delivers constraints via immediate bounded retry on final audit round', async () => {
    // Case A: maxApiEvolutionsPerUnit=2 shared across implementer (1) + Unit Gate audit resolver (1);
    // - Audit resolver call 1 writes compiling partial edit + accepted apiChangeRequest -> rebased & preserved!
    // - Audit resolver call 2 writes compiling final edit + rejected (limit=2) apiChangeRequest -> preserved & landed!
    {
      const root = await makeTempDir('stage3-preserve-edits-and-shared-budget');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

      const spec = parseMigrationSpec({
        projectName: 'preserve-edits-shared-budget',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: {
          auditMode: 'risk-gated',
          sampleRate: 0,
          maxAuditRounds: 1,
          maxApiEvolutionsPerUnit: 2,
        },
      });

      const units = [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
      ];

      let appImplAttempts = 0;
      let appAuditSweeps = 0;
      let appResolverCalls = 0;
      let sawPreservedPartialAfterRebase = false;
      const upstreamEvos: string[] = [];

      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-preserve-edits',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/core.c', symbol: 'core_fn' },
          { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
        ]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return { status: 'completed', summary: '2 units', outputFiles: [], units, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (uid === 'app') {
              appImplAttempts += 1;
              if (appImplAttempts === 1) {
                // Uses 1/2 of shared unit ceiling
                return {
                  status: 'needs-review',
                  summary: 'need core_v1',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need v1', proposedApi: 'pub fn core_v1() -> i32' },
                };
              }
            }
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: `impl ${uid}`, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'app' && req.prompt.includes('Unit Gate Scope')) {
              appAuditSweeps += 1;
              if (appAuditSweeps === 1) {
                return {
                  status: 'completed',
                  summary: 'needs fix',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs parity fix', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                };
              }
            }
            return {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`], checkedSymbols: [`${req.unitId ?? 'core'}_fn`] },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              const fnName = /pub fn (\w+)\(\) -> i32/.exec(req.prompt)?.[1] ?? `e${upstreamEvos.length + 1}`;
              upstreamEvos.push(fnName);
              const rel = 'crates/core/src/core.rs';
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn ${fnName}() -> i32 { 1 }\n`);
              return { status: 'completed', summary: `evolved ${fnName}`, resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [rel] };
            }
            appResolverCalls += 1;
            const appFile = join(req.cwd, 'crates/app/src/app.rs');
            if (appResolverCalls === 1) {
              // Writes compiling partial edit AND emits accepted apiChangeRequest (2/2 of unit ceiling)
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// PRESERVED_ACROSS_REBASE\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return {
                status: 'needs-review',
                summary: 'partial edit + evo 2',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                modifiedFiles: ['crates/app/src/app.rs'],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'need v2', proposedApi: 'pub fn core_v2() -> i32' },
              };
            }
            // Call 2: verify Call 1's compiling edit survived the rebase, then write final compiling edit
            // AND emit a 3rd apiChangeRequest (exceeding shared unit ceiling 2 -> rejected, but valid edits MUST be preserved!)
            const existing = await readFile(appFile, 'utf-8');
            if (existing.includes('PRESERVED_ACROSS_REBASE')) {
              sawPreservedPartialAfterRebase = true;
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// PRESERVED_ACROSS_REBASE\n// PRESERVED_ON_REJECTED_EVO\npub fn app_fn(x: i32) -> i32 { x + 1 }\n#[test] fn t() {}\n');
            return {
              status: 'completed',
              summary: 'fixed locally while also requesting extra evo',
              resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/app/src/app.rs'],
              apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'over shared ceiling', proposedApi: 'pub fn core_v3() -> i32' },
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'unit:app' });
      expect(res.status).toBe('completed');
      // Shared unit ceiling of 2 enforced across implementer (core_v1) + Unit Gate (core_v2); core_v3 blocked!
      expect(upstreamEvos).toEqual(['core_v1', 'core_v2']);
      expect(sawPreservedPartialAfterRebase).toBe(true);
      expect(appResolverCalls).toBe(2);
      const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-preserve-edits' });
      const tipTree = await gitRepo.getCommitTree(await gitRepo.getTipCommit());
      const tipEntries = await gitRepo.readTreeEntries(tipTree);
      const finalApp = await gitRepo.readBlob(tipEntries.get('crates/app/src/app.rs')!.oid);
      expect(finalApp).toContain('PRESERVED_ACROSS_REBASE');
      expect(finalApp).toContain('PRESERVED_ON_REJECTED_EVO');
    }

    // Case B: Final audit round (maxAuditRounds=1) with rejected apiChangeRequest and NO edits ->
    // MUST immediately perform 1 bounded retry delivering `API Evolution Constraints`!
    {
      const root = await makeTempDir('stage3-final-round-constraint-retry');
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

      const spec = parseMigrationSpec({
        projectName: 'final-round-retry',
        source: { path: sourceDir, language: 'c' },
        target: {
          outputPath: targetDir,
          language: 'rust',
          commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
        },
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, confinement: { enabled: false } },
        verification: {
          auditMode: 'risk-gated',
          sampleRate: 0,
          maxAuditRounds: 1,
          maxApiEvolutionsPerUnit: 1,
        },
      });

      const units = [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
        { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
      ];

      let appAuditSweeps = 0;
      let appResolverCalls = 0;
      let sawConstraintOnFinalRoundRetry = false;

      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-final-round-retry',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, [
          { path: 'src/core.c', symbol: 'core_fn' },
          { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
        ]),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return { status: 'completed', summary: '2 units', outputFiles: [], units, patterns: '# Patterns', boundaryContracts: [], ownershipSketch: {}, risks: [] };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            const rel = `crates/${uid}/src/${uid}.rs`;
            await writeTargetFile(req.cwd, rel, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { status: 'completed', summary: `impl ${uid}`, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'app' && req.prompt.includes('Unit Gate Scope')) {
              appAuditSweeps += 1;
              if (appAuditSweeps === 1) {
                return {
                  status: 'completed',
                  summary: 'needs fix',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs fix', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                  // Consumes the 1/1 unit evolution budget in Sweep 1
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'initial', proposedApi: 'pub fn core_init() -> i32' },
                };
              }
            }
            return {
              status: 'completed',
              summary: 'clean',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/${req.unitId ?? 'core'}.rs`], checkedSymbols: [`${req.unitId ?? 'core'}_fn`] },
              findings: [],
            };
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              const rel = 'crates/core/src/core.rs';
              const prev = await readFile(join(req.cwd, rel), 'utf-8').catch(() => '');
              await writeTargetFile(req.cwd, rel, `${prev}\npub fn core_init() -> i32 { 1 }\n`);
              return { status: 'completed', summary: 'evolved', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [rel] };
            }
            appResolverCalls += 1;
            if (appResolverCalls === 1) {
              // Budget exhausted (1/1) and zero edits -> MUST trigger 1 immediate bounded retry even though maxAuditRounds=1!
              return {
                status: 'needs-review',
                summary: 'wants another evo',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'extra', proposedApi: 'pub fn core_extra() -> i32' },
              };
            }
            if (req.prompt.includes('API Evolution Constraints') && req.prompt.includes('API evolution limit reached')) {
              sawConstraintOnFinalRoundRetry = true;
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// FIXED_ON_IMMEDIATE_RETRY\npub fn app_fn(x: i32) -> i32 { x + 2 }\n#[test] fn t() {}\n');
            return {
              status: 'completed',
              summary: 'resolved locally on immediate constraint retry',
              resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/app/src/app.rs'],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'unit:app' });
      expect(res.status).toBe('completed');
      expect(sawConstraintOnFinalRoundRetry).toBe(true);
      expect(appResolverCalls).toBe(2);
      expect(appAuditSweeps).toBe(2);
    }
  });

  it.concurrent('bounds Stage 3 task admission and activeWorkers globally to agents.concurrency across concurrent wide units', async () => {
    const root = await makeTempDir('stage3-global-worker-limit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // Two independent wide units (u1, u2), each with 3 disjoint parallel leaves (6 leaves total) under concurrency=2
    const unitDefs = ['u1', 'u2'] as const;
    const leafNames = ['a', 'b', 'c'] as const;
    const files: Array<{ path: string; symbol: string; lines: number }> = [];
    const padding = '// pad\n'.repeat(1200);
    for (const u of unitDefs) {
      for (const l of leafNames) {
        const rel = `src/${u}_${l}.c`;
        await writeFile(join(sourceDir, rel), `${padding}int ${u}_${l}_fn(int x) { return x; }\n`);
        files.push({ path: rel, symbol: `${u}_${l}_fn`, lines: 1205 });
      }
    }

    const spec = parseMigrationSpec({
      projectName: 'global-worker-limit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 3000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let maxObservedTasksRunning = 0;
    let maxObservedActiveWorkers = 0;
    let maxObservedInFlightImpls = 0;
    let inFlightImpls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-global-limit',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '2 independent wide units',
            outputFiles: [],
            units: unitDefs.map((u) => ({
              id: u,
              name: `Unit ${u}`,
              targetPath: `crates/${u}`,
              sourceFiles: leafNames.map((l) => `src/${u}_${l}.c`),
              dependsOn: [],
            })),
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          inFlightImpls += 1;
          maxObservedInFlightImpls = Math.max(maxObservedInFlightImpls, inFlightImpls);
          try {
            await new Promise((r) => setTimeout(r, 30));
            const progress = JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8')) as {
              tasksRunning: number;
              activeWorkers: number;
            };
            maxObservedTasksRunning = Math.max(maxObservedTasksRunning, progress.tasksRunning);
            maxObservedActiveWorkers = Math.max(maxObservedActiveWorkers, progress.activeWorkers);

            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            const leafMatch = /src\/(u[12]_[abc])\.c/.exec(req.prompt);
            const leafName = leafMatch?.[1] ?? `${uid}_a`;
            const outRel = `crates/${uid}/src/${leafName}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${leafName}_fn(x: i32) -> i32 { x }\n#[test] fn t_${leafName}() {}\n`);
            return implDone(req.taskId ?? leafName, [outRel], leafName);
          } finally {
            inFlightImpls -= 1;
          }
        }
        if (req.role === 'auditor') {
          const uid = req.unitId ?? 'u1';
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(res.stage3?.certifiedUnits).toHaveLength(2);
    // Global admission cap: at most concurrency=2 tasks running & activeWorkers <= 2 across both wide units
    expect(maxObservedInFlightImpls).toBe(2);
    expect(maxObservedTasksRunning).toBeGreaterThanOrEqual(1);
    expect(maxObservedTasksRunning).toBeLessThanOrEqual(2);
    expect(maxObservedActiveWorkers).toBeGreaterThanOrEqual(1);
    expect(maxObservedActiveWorkers).toBeLessThanOrEqual(2);
    const finalProgress = JSON.parse(await readFile(join(stateDir, 'progress.json'), 'utf-8')) as {
      tasksRunning: number;
      activeWorkers: number;
    };
    expect(finalProgress.tasksRunning).toBe(0);
    expect(finalProgress.activeWorkers).toBe(0);
  });

  it('prevents wide-unit Step B leaves from starving higher-priority serialized stateful unit tasks and critical-path Unit Gate', async () => {
    const root = await makeTempDir('stage3-cross-unit-priority');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // `serial` (4 chained tasks) -> `downstream` (3 chained tasks, 500 LOC each)
    // vs standalone `wide` (6 disjoint leaves, 600 LOC each).
    // Even after `wide` queues all 6 Step B leaves in PriorityWorkerPool, every remaining
    // `serial` task AND `serial`'s Unit Gate have higher criticalPathTail than `wide` leaves.
    const files: Array<{ path: string; symbol: string; lines: number; calls?: readonly string[] }> = [];
    const pad600 = '// pad\n'.repeat(600);
    const pad500 = '// pad\n'.repeat(500);
    const pad200 = '// pad\n'.repeat(200);

    for (let i = 1; i <= 4; i++) {
      const rel = `src/ser_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad200}int ser_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `ser_${i}_fn`,
        lines: 205,
        ...(i > 1 ? { calls: [`ser_${i - 1}_fn`] } : {}),
      });
    }
    for (let i = 1; i <= 3; i++) {
      const rel = `src/ds_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad500}int ds_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `ds_${i}_fn`,
        lines: 505,
        calls: i === 1 ? ['ser_4_fn'] : [`ds_${i - 1}_fn`],
      });
    }
    for (let i = 1; i <= 6; i++) {
      const rel = `src/wide_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad600}int wide_${i}_fn(int x) { return x; }\n`);
      files.push({ path: rel, symbol: `wide_${i}_fn`, lines: 605 });
    }

    const spec = parseMigrationSpec({
      projectName: 'cross-unit-priority',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 3000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const launchEvents: string[] = [];
    let notifyAllWideLeavesQueued!: () => void;
    const allWideLeavesQueued = new Promise<void>((r) => {
      notifyAllWideLeavesQueued = r;
    });
    let notifySerialGateEntered!: () => void;
    const serialGateEntered = new Promise<void>((r) => {
      notifySerialGateEntered = r;
    });
    let wideLeavesQueued = 0;
    let wideLeavesStarted = 0;

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as PriorityWorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: PriorityWorkerPool,
      priority: Parameters<PriorityWorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      const result = origPoolAcquire.call(this, priority, signal);
      if (priority.workId.startsWith('leaf:wide:')) {
        wideLeavesQueued += 1;
        if (wideLeavesQueued === 6) {
          notifyAllWideLeavesQueued();
        }
      }
      return result;
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-cross-unit-prio',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'serial -> downstream + wide',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [1, 2, 3, 4, 5, 6].map((i) => `src/wide_${i}.c`), dependsOn: [] },
                { id: 'serial', name: 'Serial', targetPath: 'crates/serial', sourceFiles: [1, 2, 3, 4].map((i) => `src/ser_${i}.c`), dependsOn: [] },
                { id: 'downstream', name: 'Downstream', targetPath: 'crates/downstream', sourceFiles: [1, 2, 3].map((i) => `src/ds_${i}.c`), dependsOn: ['serial'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              launchEvents.push(`${uid}:${req.taskId}`);
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            const m = /src\/((?:ser|ds|wide)_\d+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? 'item';
            launchEvents.push(`${uid}:${stem}`);

            // Deterministic barrier: hold `ser_1` on slot 1 until `wide` has enqueued ALL 6 Step B
            // leaves into PriorityWorkerPool, and hold the single active `wide` leaf on slot 2 until
            // `serial` finishes ser_2..ser_4 AND enters `serial:unit-gate-audit` on slot 1.
            if (stem === 'ser_1') {
              await awaitBarrier(allWideLeavesQueued, 'all 6 wide leaves queued in PriorityWorkerPool');
            } else if (uid === 'wide') {
              wideLeavesStarted += 1;
              if (wideLeavesStarted === 1) {
                await awaitBarrier(serialGateEntered, 'serial entered unit-gate-audit ahead of queued wide leaves');
              }
            }

            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'serial';
            if (req.prompt.includes('Unit Gate Scope')) {
              launchEvents.push(`${uid}:unit-gate-audit`);
              if (uid === 'serial') {
                notifySerialGateEntered();
              }
            }
            const checkedFiles =
              uid === 'wide'
                ? ['crates/wide/src/lib.rs', ...[1, 2, 3, 4, 5, 6].map((i) => `crates/wide/src/wide_${i}.rs`)]
                : uid === 'serial'
                  ? ['crates/serial/src/lib.rs', ...[1, 2, 3, 4].map((i) => `crates/serial/src/ser_${i}.rs`)]
                  : ['crates/downstream/src/lib.rs', ...[1, 2, 3].map((i) => `crates/downstream/src/ds_${i}.rs`)];
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles, checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(res.stage3?.certifiedUnits).toHaveLength(3);

      // Every remaining `serial` task (ser_2..ser_4) AND `serial`'s Unit Gate MUST launch
      // strictly before ALL 5 queued `wide` Step B leaves (zero priority inversion).
      const serialGateIdx = launchEvents.indexOf('serial:unit-gate-audit');
      const wideLeafIndices = [1, 2, 3, 4, 5, 6]
        .map((i) => launchEvents.indexOf(`wide:wide_${i}`))
        .sort((a, b) => a - b);
      const secondWideLeafIdx = wideLeafIndices[1]!;
      expect(serialGateIdx).toBeGreaterThan(-1);
      expect(launchEvents.indexOf('serial:ser_2')).toBeLessThan(secondWideLeafIdx);
      expect(launchEvents.indexOf('serial:ser_3')).toBeLessThan(secondWideLeafIdx);
      expect(launchEvents.indexOf('serial:ser_4')).toBeLessThan(secondWideLeafIdx);
      expect(serialGateIdx).toBeLessThan(secondWideLeafIdx);
    } finally {
      poolAcquireSpy.mockRestore();
    }
  });

  it.concurrent('launches intra-unit Step B chain head ahead of alphabetically-earlier isolated leaves', async () => {
    const root = await makeTempDir('stage3-stepb-intra-priority');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(400);
    const files = [
      { path: 'src/a_iso.c', symbol: 'a_iso_fn', lines: 405 },
      { path: 'src/b_iso.c', symbol: 'b_iso_fn', lines: 405 },
      { path: 'src/c_iso.c', symbol: 'c_iso_fn', lines: 405 },
      { path: 'src/z_head.c', symbol: 'z_head_fn', lines: 405 },
      { path: 'src/z_mid.c', symbol: 'z_mid_fn', lines: 405, calls: ['z_head_fn'] },
      { path: 'src/z_tail.c', symbol: 'z_tail_fn', lines: 405, calls: ['z_mid_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${pad}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-intra-prio',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 2000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const stepBOrder: string[] = [];
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-stepb-intra-prio',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: '1 wide unit with chain + isolated leaves',
            outputFiles: [],
            units: [
              { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: files.map((f) => f.path), dependsOn: [] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer') {
          if (req.taskId === 'spine:wide' || req.taskId === 'integrate:wide') {
            const libRel = 'crates/wide/src/lib.rs';
            await writeTargetFile(req.cwd, libRel, 'pub fn root() -> i32 { 0 }\n#[test] fn t() {}\n');
            return implDone(req.taskId, [libRel], req.taskId);
          }
          const m = /src\/([a-z]+_[a-z]+)\.c/.exec(req.prompt);
          const stem = m?.[1] ?? 'leaf';
          stepBOrder.push(stem);
          const outRel = `crates/wide/src/${stem}.rs`;
          await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
          return implDone(req.taskId ?? stem, [outRel], stem);
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: {
              checkedFiles: [
                'crates/wide/src/lib.rs',
                'crates/wide/src/a_iso.rs',
                'crates/wide/src/b_iso.rs',
                'crates/wide/src/c_iso.rs',
                'crates/wide/src/z_head.rs',
                'crates/wide/src/z_mid.rs',
                'crates/wide/src/z_tail.rs',
              ],
              checkedSymbols: [],
            },
            findings: [],
          };
        }
        return { status: 'completed', summary: 'ok', outputFiles: [] };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('completed');
    // At concurrency=1, the multi-step critical chain prefixes (z_head -> z_mid) win the slot
    // strictly ahead of alphabetically-earlier isolated leaves (a_iso, b_iso, c_iso), after which
    // all remaining equal-weight 1-step terminal leaves tie-break deterministically by workId ASC.
    expect(stepBOrder.slice(0, 2)).toEqual(['z_head', 'z_mid']);
    expect(stepBOrder.slice(2)).toEqual(['a_iso', 'b_iso', 'c_iso', 'z_tail']);
  });

  it('acquires unit worktrees lazily only upon winning a worker slot and releases wide-unit worktree during Step B', async () => {
    const root = await makeTempDir('stage3-worktree-lifecycle');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // `hub` (1 task) -> `queued` (1 task, lower priority than wide leaves if small),
    // alongside `wide` (Step A + 4 leaves).
    // At concurrency=2: `wide` finishes Step A, releases its unit lease BEFORE Step B,
    // occupies both slots with 2 Step B leaves while `hub` finishes and unlocks `queued`.
    // While both `wide` leaves run, `queued` waits in PriorityWorkerPool with ZERO worktrees acquired,
    // and total live worktrees during Step B stays <= concurrency (2).
    const pad = '// pad\n'.repeat(600);
    const files = [
      { path: 'src/hub.c', symbol: 'hub_fn', lines: 50 },
      { path: 'src/queued.c', symbol: 'queued_fn', lines: 50, calls: ['hub_fn'] },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 605 },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 605 },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 605 },
      { path: 'src/w4.c', symbol: 'w4_fn', lines: 605 },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'worktree-lifecycle',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 2000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let activeWorktrees = 0;
    let activeWideWorktrees = 0;
    let peakWideStepBWorktrees = 0;
    let inStepB = false;
    let stepALeaseReleasedBeforeFirstLeaf = false;
    let stepALeaseReleased = false;
    let firstLeafSeen = false;
    let queuedWaitedBehindTwoLeaves = false;
    let queuedAcquiredWhileTwoLeavesActive = false;
    let activeStepBLeaves = 0;
    let notifyHubPublished!: () => void;
    const hubPublishedPromise = new Promise<void>((r) => {
      notifyHubPublished = r;
    });
    let notifyTwoLeavesActive!: () => void;
    const twoLeavesActivePromise = new Promise<void>((r) => {
      notifyTwoLeavesActive = r;
    });
    let notifyQueuedEnteredPool!: () => void;
    const queuedEnteredPoolPromise = new Promise<void>((r) => {
      notifyQueuedEnteredPool = r;
    });

    const origAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const acquireSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origAcquire.call(this, commitOid, opts);
      const id = opts?.leaseId ?? '';
      const isWideLease = id.startsWith('unit-wide-') || id.startsWith('leaf-');
      activeWorktrees += 1;
      if (isWideLease) activeWideWorktrees += 1;
      if (id.startsWith('leaf-')) {
        if (!firstLeafSeen) {
          firstLeafSeen = true;
          stepALeaseReleasedBeforeFirstLeaf = stepALeaseReleased;
        }
        inStepB = true;
        activeStepBLeaves += 1;
        if (activeStepBLeaves === 2) {
          notifyTwoLeavesActive();
        }
      }
      if (id.startsWith('unit-queued-') && activeStepBLeaves >= 2) {
        queuedAcquiredWhileTwoLeavesActive = true;
      }
      if (inStepB && activeStepBLeaves > 0) {
        peakWideStepBWorktrees = Math.max(peakWideStepBWorktrees, activeWideWorktrees);
      }
      const origRelease = lease.release.bind(lease);
      return {
        ...lease,
        release: async () => {
          activeWorktrees -= 1;
          if (isWideLease) activeWideWorktrees -= 1;
          if (id.startsWith('unit-wide-') && !firstLeafSeen) {
            stepALeaseReleased = true;
          }
          if (id.startsWith('leaf-')) {
            activeStepBLeaves -= 1;
          }
          return origRelease();
        },
      };
    });

    const origSubmitUnitBranch = Object.getOwnPropertyDescriptor(
      MergeQueue.prototype,
      'submitUnitBranch',
    )!.value as MergeQueue['submitUnitBranch'];
    const submitSpy = vi
      .spyOn(MergeQueue.prototype, 'submitUnitBranch')
      .mockImplementation(async function (this: MergeQueue, candidate) {
        const res = await origSubmitUnitBranch.call(this, candidate);
        if (candidate.unitId === 'hub') {
          notifyHubPublished();
        }
        return res;
      });

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as PriorityWorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: PriorityWorkerPool,
      priority: Parameters<PriorityWorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (priority.workId.startsWith('task:queued:')) {
        // Wait deterministically until `wide` holds BOTH worker slots + leaf worktrees so
        // `queued` is guaranteed to enqueue behind 2 active Step B leaves with 0 worktrees held.
        return awaitBarrier(twoLeavesActivePromise, 'two wide Step B leaves active').then(() => {
          queuedWaitedBehindTwoLeaves = activeStepBLeaves === 2 && this.activeCount === 2;
          const p = origPoolAcquire.call(this, priority, signal);
          notifyQueuedEnteredPool();
          return p;
        });
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-worktree-lifecycle',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'hub -> queued + wide',
              outputFiles: [],
              units: [
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c', 'src/w4.c'], dependsOn: [] },
                { id: 'hub', name: 'Hub', targetPath: 'crates/hub', sourceFiles: ['src/hub.c'], dependsOn: [] },
                { id: 'queued', name: 'Queued', targetPath: 'crates/queued', sourceFiles: ['src/queued.c'], dependsOn: ['hub'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `spine:${uid}` || req.taskId === `integrate:${uid}`) {
              if (req.taskId === 'spine:wide') {
                // Let `hub` complete and release slot 2 before `wide` enters Step B so `wide`
                // deterministically occupies BOTH slots with 2 Step B leaves (preventing `hub`
                // from being preempted by higher-priority Step B leaves).
                await awaitBarrier(hubPublishedPromise, 'hub published before wide Step B');
              }
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            if (uid === 'wide') {
              await awaitBarrier(queuedEnteredPoolPromise, 'queued unit entered PriorityWorkerPool');
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'wide';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(stepALeaseReleasedBeforeFirstLeaf).toBe(true);
      expect(peakWideStepBWorktrees).toBeLessThanOrEqual(2);
      expect(queuedWaitedBehindTwoLeaves).toBe(true);
      expect(queuedAcquiredWhileTwoLeavesActive).toBe(false);
      expect(activeWorktrees).toBe(0);
    } finally {
      poolAcquireSpy.mockRestore();
      submitSpy.mockRestore();
      acquireSpy.mockRestore();
    }
  });

  it.concurrent('does not deadlock at concurrency=1 when a Step B leaf triggers evolveLocalSpine and rebaseUnitStepB repair', async () => {
    const root = await makeTempDir('stage3-concurrency1-no-deadlock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(400);
    const files = [
      { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 405, calls: ['core_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 405, calls: ['core_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 405, calls: ['core_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'c1-no-deadlock',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let w1Calls = 0;
    let w2Calls = 0;
    let spineEvoResolved = false;
    let rebaseRepairResolved = false;
    let failNextWipHealthOnce = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-c1-no-deadlock',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, files),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'core -> wide',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return implDone('spine:wide', ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'], 'spine');
            }
            if (req.taskId === 'integrate:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\npub mod w1;\npub mod w2;\npub mod w3;\n#[test] fn t() {}\n');
              return implDone('integrate:wide', ['crates/wide/src/lib.rs'], 'integrate');
            }
            if (uid === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return implDone(req.taskId ?? 'core', ['crates/core/src/core.rs'], 'core');
            }
            if (req.prompt.includes('src/w1.c')) {
              w1Calls += 1;
              if (w1Calls === 1) {
                // Triggers evolveLocalSpine -> runBoundedUnitResolver INSIDE concurrency=1 slot
                return {
                  status: 'needs-review',
                  summary: 'request local spine helper',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'wide',
                    kind: 'additive',
                    reason: 'need shared spine helper',
                    proposedApi: 'pub(crate) fn spine_helper() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w1.rs', 'pub fn w1_fn(x: i32) -> i32 { x }\n#[test] fn t_w1() {}\n');
              return implDone(req.taskId ?? 'w1', ['crates/wide/src/w1.rs'], 'w1');
            }
            if (req.prompt.includes('src/w2.c')) {
              w2Calls += 1;
              if (w2Calls === 1) {
                // Triggers upstream API evolution -> rebaseUnitStepB -> verifyAndRepairWipUnit -> runBoundedUnitResolver INSIDE concurrency=1 slot
                failNextWipHealthOnce = true;
                return {
                  status: 'needs-review',
                  summary: 'request upstream core helper',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'core',
                    kind: 'additive',
                    reason: 'need upstream helper',
                    proposedApi: 'pub fn core_helper() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w2.rs', 'pub fn w2_fn(x: i32) -> i32 { x }\n#[test] fn t_w2() {}\n');
              return implDone(req.taskId ?? 'w2', ['crates/wide/src/w2.rs'], 'w2');
            }
            await writeTargetFile(req.cwd, 'crates/wide/src/w3.rs', 'pub fn w3_fn(x: i32) -> i32 { x }\n#[test] fn t_w3() {}\n');
            return implDone(req.taskId ?? 'w3', ['crates/wide/src/w3.rs'], 'w3');
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_helper() -> i32 { 1 }\n#[test] fn t() {}\n');
              return { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] };
            }
            if (req.prompt.includes('Intra-Unit Spine Evolution Request')) {
              spineEvoResolved = true;
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\npub(crate) fn spine_helper() -> i32 { 1 }\n');
              return { status: 'completed', summary: 'evolved local spine', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
            }
            if (req.prompt.includes('WIP Health Repair Policy')) {
              rebaseRepairResolved = true;
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\npub(crate) fn spine_helper() -> i32 { 2 }\n');
              return { status: 'completed', summary: 'repaired rebased WIP', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/spine.rs'] };
            }
            return { status: 'completed', summary: 'resolved', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'wide';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        },
        async (req) => {
          if (
            failNextWipHealthOnce
            && req.cwd.includes('unit-wide-rebase-')
            && req.command.includes('mock-build -p wide')
          ) {
            failNextWipHealthOnce = false;
            return { exitCode: 1, stdout: '', stderr: 'error[E0425]: rebase wip health failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(spineEvoResolved).toBe(true);
    expect(rebaseRepairResolved).toBe(true);
  });

  it('preserves pre-evolution pinnedDependencyVersions on loadedWip resume when upstream evolves while queued so reverifyAfterRebase triggers', async () => {
    const root = await makeTempDir('stage3-wip-queued-evo-pin');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(1500);
    const files = [
      { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
      { path: 'src/h1.c', symbol: 'h1_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/h2.c', symbol: 'h2_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/h3.c', symbol: 'h3_fn', lines: 1505, calls: ['core_fn'] },
      { path: 'src/r1.c', symbol: 'r1_fn', lines: 40, calls: ['core_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wip-queued-evo-pin',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, files);

    // Run 1: certify `core`, then stop before `high` and `resumed` finish so we can seed a durable
    // `loadedWip` for `resumed` at `forkCommit = core@v1` with `integrateDone: true` (`needsResumeHealth = false`).
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wip-queued-evo-pin',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            status: 'completed',
            summary: 'core -> high (zero-spine wide) + resumed (stateful)',
            outputFiles: [],
            units: [
              { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              { id: 'high', name: 'High', targetPath: 'crates/high', sourceFiles: ['src/h1.c', 'src/h2.c', 'src/h3.c'], dependsOn: ['core'] },
              { id: 'resumed', name: 'Resumed', targetPath: 'crates/resumed', sourceFiles: ['src/r1.c'], dependsOn: ['core'] },
            ],
            patterns: '# Patterns',
            boundaryContracts: [],
            ownershipSketch: {},
            risks: [],
          };
        }
        if (req.role === 'implementer' && req.unitId === 'core') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return implDone(req.taskId ?? 'core', ['crates/core/src/core.rs'], 'core');
        }
        if (req.role === 'auditor') {
          return {
            status: 'completed',
            summary: 'ok',
            outputFiles: [],
            passed: true,
            coverage: { checkedFiles: [`crates/${req.unitId ?? 'core'}/src/lib.rs`], checkedSymbols: [] },
            findings: [],
          };
        }
        throw new Error('pause after core');
      }),
    });
    await expect(rt1.run({ until: 'verified' })).rejects.toThrow(/pause after core/);

    // Seed durable WIP for `resumed` with all tasks completed and `integrateDone: true` at `core@v1` tip
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wip-queued-evo-pin' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const planHash = ledger.getRunMeta()!.planHash;
      const resumedTask = ledger.listTasks().find((t) => t.unitId === 'resumed')!;
      const forkCommit = await gitRepo.getTipCommit();
      const forkTreeOid = await gitRepo.getCommitTree(forkCommit);
      const seedDir = join(root, 'seed-wip');
      await mkdir(seedDir, { recursive: true });
      await gitRepo.materializeTreeToDir(forkTreeOid, seedDir);
      await writeTargetFile(
        seedDir,
        'crates/resumed/src/r1.rs',
        'pub fn r1_fn(x: i32) -> i32 { x }\n#[test] fn t_r1() {}\n',
      );
      const wipTreeOid = await gitRepo.writeTreeFromDir(seedDir);
      await gitRepo.saveUnitWip({
        state: {
          version: 1,
          runId: 'run-wip-queued-evo-pin',
          generation: 0,
          planHash,
          unitId: 'resumed',
          mode: 'stateful-unit-branch',
          forkCommit,
          forkTreeOid,
          completedTaskIds: [resumedTask.taskId],
          spineDone: false,
          integrateDone: true,
          wiringDeltas: [],
          dischargedObligationIds: [],
          updatedAt: new Date().toISOString(),
        },
        treeOid: wipTreeOid,
        expectedOldCommit: '',
        subject: 'aamf: seed resumed wip at core@v1',
      });
    } finally {
      ledger.close();
    }

    // Run 2 (resume): both `high` (zero-spine wide-unit, 3 leaves) and `resumed` (queued for `gate-init`)
    // enter `executeUnitBranchImpl` concurrently while `core` is still at v1.
    // `high` occupies BOTH worker slots with 2 Step B leaves (`h1`, `h2`):
    //   - `h1` waits until `resumed` has queued `gate-init` behind both active slots, then triggers
    //     upstream API evolution of `core` -> v2.
    //   - `h2` holds slot 2 until `updateUnitRef('core', ..., 2)` completes so `resumed` cannot acquire
    //     its `gate-init` slot (or call `ensureBaseInitialized`) until AFTER `core@v2` is published.
    // Because `resumed` pinned `core@v1` BEFORE queuing, `submitUnitBranch` MUST detect stale `core`
    // and run `reverifyAfterRebase` (adapting `resumed` for `core@v2`).
    let h1Calls = 0;
    let highSlotsEntered = 0;
    let notifyBothHighSlotsFilled!: () => void;
    const bothHighSlotsFilledPromise = new Promise<void>((r) => {
      notifyBothHighSlotsFilled = r;
    });
    let notifyResumedQueued!: () => void;
    const resumedQueuedPromise = new Promise<void>((r) => {
      notifyResumedQueued = r;
    });
    let coreV2Published = false;
    let notifyCoreV2Published!: () => void;
    const coreV2PublishedPromise = new Promise<void>((r) => {
      notifyCoreV2Published = r;
    });
    let resumedQueuedBehindFullPool = false;
    let publishRebaseResolverCalled = false;
    let resumedRebasedOnPublish = false;

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as PriorityWorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: PriorityWorkerPool,
      priority: Parameters<PriorityWorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      if (priority.workId === 'gate:resumed:gate-init') {
        // Deterministically gate `resumed` (which has already pinned `core@v1`) until `high`
        // holds BOTH worker slots (`h1` & `h2`) so `resumedQueuedBehindFullPool` never races.
        return awaitBarrier(bothHighSlotsFilledPromise, 'high filled both worker slots').then(() => {
          resumedQueuedBehindFullPool = this.activeCount === 2;
          const p = origPoolAcquire.call(this, priority, signal);
          notifyResumedQueued();
          return p;
        });
      }
      return origPoolAcquire.call(this, priority, signal);
    });

    const origUpdateUnitRef = Object.getOwnPropertyDescriptor(
      FakeGitWorkspaceRepo.prototype,
      'updateUnitRef',
    )!.value as FakeGitWorkspaceRepo['updateUnitRef'];
    const updateRefSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'updateUnitRef')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, unitId, commitOid, version) {
        await origUpdateUnitRef.call(this, unitId, commitOid, version);
        if (unitId === 'core' && version >= 2) {
          coreV2Published = true;
          notifyCoreV2Published();
        }
      });

    const origSubmitUnitBranch = Object.getOwnPropertyDescriptor(
      MergeQueue.prototype,
      'submitUnitBranch',
    )!.value as MergeQueue['submitUnitBranch'];
    const submitSpy = vi
      .spyOn(MergeQueue.prototype, 'submitUnitBranch')
      .mockImplementation(async function (this: MergeQueue, candidate) {
        const res = await origSubmitUnitBranch.call(this, candidate);
        if (candidate.unitId === 'resumed' && res.status === 'merged') {
          resumedRebasedOnPublish = res.rebasedOnUpstreamEvolution;
        }
        return res;
      });

    try {
      const rt2 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-wip-queued-evo-pin',
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'implementer') {
              if (req.prompt.includes('src/h1.c')) {
                h1Calls += 1;
                if (h1Calls === 1) {
                  highSlotsEntered += 1;
                  if (highSlotsEntered === 2) notifyBothHighSlotsFilled();
                  await awaitBarrier(resumedQueuedPromise, 'resumed queued behind full pool');
                  return {
                    status: 'needs-review',
                    summary: 'request core v2 helper',
                    taskId: req.taskId,
                    implementedFiles: [],
                    testFiles: [],
                    dischargedPlaceholders: [],
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'need core v2 api',
                      proposedApi: 'pub fn core_v2_api() -> i32',
                    },
                  };
                }
                await writeTargetFile(req.cwd, 'crates/high/src/h1.rs', 'pub fn h1_fn(x: i32) -> i32 { x }\n#[test] fn t_h1() {}\n');
                return implDone(req.taskId ?? 'h1', ['crates/high/src/h1.rs'], 'h1');
              }
              if (req.prompt.includes('src/h2.c')) {
                highSlotsEntered += 1;
                if (highSlotsEntered === 2) notifyBothHighSlotsFilled();
                await awaitBarrier(coreV2PublishedPromise, 'core@v2 published before h2 releases slot');
                await writeTargetFile(req.cwd, 'crates/high/src/h2.rs', 'pub fn h2_fn(x: i32) -> i32 { x }\n#[test] fn t_h2() {}\n');
                return implDone(req.taskId ?? 'h2', ['crates/high/src/h2.rs'], 'h2');
              }
              await writeTargetFile(req.cwd, 'crates/high/src/h3.rs', 'pub fn h3_fn(x: i32) -> i32 { x }\n#[test] fn t_h3() {}\n');
              return implDone(req.taskId ?? 'h3', ['crates/high/src/h3.rs'], 'h3');
            }
            if (req.role === 'resolver') {
              if (req.unitId === 'core') {
                await writeTargetFile(
                  req.cwd,
                  'crates/core/src/core.rs',
                  'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_v2_api() -> i32 { 2 }\n#[test] fn t() {}\n',
                );
                return {
                  status: 'completed',
                  summary: 'evolved core to v2',
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/core/src/core.rs'],
                };
              }
              if (req.unitId === 'resumed' && req.prompt.includes('Upstream API Evolution Changelog')) {
                publishRebaseResolverCalled = true;
                await writeTargetFile(
                  req.cwd,
                  'crates/resumed/src/r1.rs',
                  'pub fn r1_fn(x: i32) -> i32 { x }\npub fn adapted_for_v2() -> i32 { 2 }\n#[test] fn t_r1() {}\n',
                );
                return {
                  status: 'completed',
                  summary: 'adapted resumed for core v2',
                  resolvedFindingIds: [],
                  unresolvedFindingIds: [],
                  modifiedFiles: ['crates/resumed/src/r1.rs'],
                };
              }
              return { status: 'completed', summary: 'ok', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
            }
            if (req.role === 'auditor') {
              return {
                status: 'completed',
                summary: 'ok',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: [`crates/${req.unitId ?? 'resumed'}/src/lib.rs`], checkedSymbols: [] },
                findings: [],
              };
            }
            return { status: 'completed', summary: 'ok', outputFiles: [] };
          },
          async (req) => {
            // After `core@v2` is published, fail `mock-build -p resumed` on the rebased tree
            // (where `crates/core/src/core.rs` has `core_v2_api`) until `reverifyAfterRebase`'s
            // resolver writes `adapted_for_v2`.
            if (coreV2Published && req.command.includes('mock-build -p resumed')) {
              const coreText = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
              const r1Text = await readFile(join(req.cwd, 'crates/resumed/src/r1.rs'), 'utf-8').catch(() => '');
              if (coreText.includes('core_v2_api') && !r1Text.includes('adapted_for_v2')) {
                return {
                  exitCode: 1,
                  stdout: '',
                  stderr: 'error[E0425]: resumed needs adaptation for core_v2_api',
                  durationMs: 2,
                  timedOut: false,
                };
              }
            }
            return undefined;
          },
        ),
      });

      const resumed = await rt2.resume({ until: 'verified' });
      expect(resumed.status).toBe('completed');
      expect(resumedQueuedBehindFullPool).toBe(true);
      expect(coreV2Published).toBe(true);
      expect(resumedRebasedOnPublish).toBe(true);
      expect(publishRebaseResolverCalled).toBe(true);

      // Verify the final published integration tree contains the adapted `resumed` code
      const finalTip = await gitRepo.getTipCommit();
      const finalTree = await gitRepo.getCommitTree(finalTip);
      const verifyDir = join(root, 'verify-final');
      await mkdir(verifyDir, { recursive: true });
      await gitRepo.materializeTreeToDir(finalTree, verifyDir);
      const publishedR1 = await readFile(join(verifyDir, 'crates/resumed/src/r1.rs'), 'utf-8');
      expect(publishedR1).toContain('adapted_for_v2');
    } finally {
      poolAcquireSpy.mockRestore();
      updateRefSpy.mockRestore();
      submitSpy.mockRestore();
    }
  });

  it('immediately evicts queued Step B sibling leaves on fatal error under contention from a higher-priority unit', async () => {
    const root = await makeTempDir('stage3-stepb-fatal-evict');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const padWide = '// pad\n'.repeat(1000);
    const padHigh = '// pad\n'.repeat(3000);
    const files = [
      // `high` (full wide-unit feeding `down`): Step B has `h_root -> [h_c1, h_c2, h_c3]` so
      // finishing `h_root` enqueues 3 higher-priority leaves atomically BEFORE releasing slot 1.
      { path: 'src/h_root.c', symbol: 'h_root_fn', lines: 3005 },
      { path: 'src/h_c1.c', symbol: 'h_c1_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/h_c2.c', symbol: 'h_c2_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/h_c3.c', symbol: 'h_c3_fn', lines: 3005, calls: ['h_root_fn'] },
      { path: 'src/d1.c', symbol: 'd1_fn', lines: 500, calls: ['h_c1_fn'] },
      { path: 'src/d2.c', symbol: 'd2_fn', lines: 500, calls: ['d1_fn'] },
      { path: 'src/d3.c', symbol: 'd3_fn', lines: 500, calls: ['d2_fn'] },
      // `prep` unlocks `wide` once `h_root` already occupies slot 1, so `wide` gets slot 2 (`w1`)
      // and queues `w2, w3, w4` in PriorityWorkerPool cleanly.
      { path: 'src/prep.c', symbol: 'prep_fn', lines: 40 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 1005, calls: ['prep_fn'] },
      { path: 'src/w4.c', symbol: 'w4_fn', lines: 1005, calls: ['prep_fn'] },
    ];
    for (const f of files) {
      const prefix = f.lines >= 3000 ? padHigh : f.lines >= 1000 ? padWide : '';
      await writeFile(join(sourceDir, f.path), `${prefix}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-fatal-evict',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    let wideUnitSpanId = '';
    let wideUnitFailedWhileHighHeldSlots = false;
    let highChildrenHoldingSlots = 0;
    let notifyHRootEntered!: () => void;
    const hRootEnteredPromise = new Promise<void>((r) => {
      notifyHRootEntered = r;
    });
    let notifyW1Entered!: () => void;
    const w1EnteredPromise = new Promise<void>((r) => {
      notifyW1Entered = r;
    });
    let notifyHighChildEntered!: () => void;
    const highChildEnteredPromise = new Promise<void>((r) => {
      notifyHighChildEntered = r;
    });
    let notifyWideFailed!: () => void;
    const wideFailedPromise = new Promise<void>((r) => {
      notifyWideFailed = r;
    });
    const startedWideLeaves: string[] = [];

    const origStartSpan = Object.getOwnPropertyDescriptor(RunLedger.prototype, 'startSpan')!
      .value as RunLedger['startSpan'];
    const origEndSpan = Object.getOwnPropertyDescriptor(RunLedger.prototype, 'endSpan')!
      .value as RunLedger['endSpan'];
    const startSpy = vi.spyOn(RunLedger.prototype, 'startSpan').mockImplementation(function (this: RunLedger, input) {
      const id = origStartSpan.call(this, input);
      if (input.kind === 'unit' && input.unitId === 'wide') {
        wideUnitSpanId = id;
      }
      return id;
    });
    const endSpy = vi.spyOn(RunLedger.prototype, 'endSpan').mockImplementation(function (this: RunLedger, spanId, input) {
      origEndSpan.call(this, spanId, input);
      if (spanId === wideUnitSpanId && input.status === 'failed') {
        wideUnitFailedWhileHighHeldSlots = highChildrenHoldingSlots > 0;
        notifyWideFailed();
      }
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-stepb-fatal-evict',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'high -> down; prep -> wide',
              outputFiles: [],
              units: [
                { id: 'high', name: 'High', targetPath: 'crates/high', sourceFiles: ['src/h_root.c', 'src/h_c1.c', 'src/h_c2.c', 'src/h_c3.c'], dependsOn: [] },
                { id: 'down', name: 'Down', targetPath: 'crates/down', sourceFiles: ['src/d1.c', 'src/d2.c', 'src/d3.c'], dependsOn: ['high'] },
                { id: 'prep', name: 'Prep', targetPath: 'crates/prep', sourceFiles: ['src/prep.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c', 'src/w4.c'], dependsOn: ['prep'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === 'spine:high') {
              await writeTargetFile(req.cwd, 'crates/high/src/lib.rs', 'pub fn high_spine() -> i32 { 0 }\n#[test] fn t() {}\n');
              return implDone('spine:high', ['crates/high/src/lib.rs'], 'spine:high');
            }
            if (req.taskId === 'integrate:high') {
              await writeTargetFile(req.cwd, 'crates/high/src/lib.rs', 'pub fn high_root() -> i32 { 0 }\n#[test] fn t() {}\n');
              return implDone('integrate:high', ['crates/high/src/lib.rs'], 'integrate:high');
            }
            if (uid === 'prep') {
              // Hold `prep` until `high`'s `h_root` already occupies slot 1 so `wide` takes slot 2 (`w1`)
              await awaitBarrier(hRootEnteredPromise, 'fatal-evict: h_root entered slot 1');
              await writeTargetFile(req.cwd, 'crates/prep/src/prep.rs', 'pub fn prep_fn(x: i32) -> i32 { x }\n#[test] fn t_prep() {}\n');
              return implDone(req.taskId ?? 'prep', ['crates/prep/src/prep.rs'], 'prep');
            }
            if (uid === 'wide') {
              const m = /src\/(\w+)\.c/.exec(req.prompt);
              const stem = m?.[1] ?? 'unknown';
              startedWideLeaves.push(stem);
              notifyW1Entered();
              // Wait until `h_root` finishes and its higher-priority child `h_c1` takes slot 1
              // (with `h_c2` & `h_c3` queued ahead of `w2, w3, w4`), then fail fatally.
              await awaitBarrier(highChildEnteredPromise, 'fatal-evict: high child entered slot 1');
              throw new Error('step-b-leaf-fatal');
            }
            if (uid === 'high') {
              const m = /src\/(\w+)\.c/.exec(req.prompt);
              const stem = m?.[1] ?? 'h';
              if (stem === 'h_root') {
                notifyHRootEntered();
                await awaitBarrier(w1EnteredPromise, 'fatal-evict: w1 entered slot 2');
              } else {
                highChildrenHoldingSlots += 1;
                notifyHighChildEntered();
                try {
                  // Hold BOTH worker slots until `wide` has ALREADY propagated its fatal failure
                  // via immediate queue eviction (without eviction, `wide` stalls behind `high`!)
                  await awaitBarrier(wideFailedPromise, 'fatal-evict: wide propagated fatal failure');
                } finally {
                  highChildrenHoldingSlots -= 1;
                }
              }
              const outRel = `crates/high/src/${stem}.rs`;
              await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
              return implDone(req.taskId ?? stem, [outRel], stem);
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${req.unitId ?? 'high'}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      await expect(rt.run({ until: 'verified' })).rejects.toThrow(/step-b-leaf-fatal/);
      expect(wideUnitFailedWhileHighHeldSlots).toBe(true);
      expect(startedWideLeaves).toHaveLength(1);
    } finally {
      startSpy.mockRestore();
      endSpy.mockRestore();
    }
  });

  it('admits all ready units without hiding a 3rd higher-priority unit and releases preempted stateful worktrees while waiting', async () => {
    const root = await makeTempDir('stage3-unbounded-admission-preemption');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    // Priority layout at concurrency=2:
    // - `gate_opener` (1 task, 100 LOC) -> `urgent` (4 chained tasks x 600 LOC): highest priority.
    // - `low` (4 chained tasks x 200 LOC, stateful): low_1 (~2920) > wide leaf (~2600) > low_2 (~2320).
    // - `wide` (4 disjoint leaves x 1000 LOC, zero-spine wide): leaf (~2600).
    // All 3 roots (`gate_opener`, `low`, `wide`) enter PriorityWorkerPool immediately.
    // When `low_1` finishes while `gate_opener` still holds slot 1, `low` yields at `low_2` to
    // higher-priority `wide` leaf `w1` and releases its stateful worktree while waiting.
    // Then `gate_opener` unlocks `urgent` (a 3rd concurrently active unit alongside `wide` and `low`),
    // which immediately takes slot 1 and completes ahead of `low_2`.
    const files: Array<{ path: string; symbol: string; lines: number; calls?: readonly string[] }> = [];
    const pad100 = '// pad\n'.repeat(100);
    const pad200 = '// pad\n'.repeat(200);
    const pad600 = '// pad\n'.repeat(600);
    const pad1000 = '// pad\n'.repeat(1000);

    await writeFile(join(sourceDir, 'src/open_1.c'), `${pad100}int open_1_fn(int x) { return x; }\n`);
    files.push({ path: 'src/open_1.c', symbol: 'open_1_fn', lines: 105 });

    for (let i = 1; i <= 4; i++) {
      const rel = `src/urg_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad600}int urg_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `urg_${i}_fn`,
        lines: 605,
        calls: i === 1 ? ['open_1_fn'] : [`urg_${i - 1}_fn`],
      });
    }
    for (let i = 1; i <= 4; i++) {
      const rel = `src/low_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad200}int low_${i}_fn(int x) { return x; }\n`);
      files.push({
        path: rel,
        symbol: `low_${i}_fn`,
        lines: 205,
        ...(i > 1 ? { calls: [`low_${i - 1}_fn`] } : {}),
      });
    }
    for (let i = 1; i <= 4; i++) {
      const rel = `src/w_${i}.c`;
      await writeFile(join(sourceDir, rel), `${pad1000}int w_${i}_fn(int x) { return x; }\n`);
      files.push({ path: rel, symbol: `w_${i}_fn`, lines: 1005 });
    }

    const spec = parseMigrationSpec({
      projectName: 'unbounded-admission-preemption',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 1 },
    });

    const launchOrder: string[] = [];
    let lowActiveWorktrees = 0;
    let lowLeaseAcquires = 0;
    let lowHeldZeroWorktreesWhenWidePreempted = false;
    let low2SawRematerializedLow1 = false;
    let wideLeavesQueued = 0;
    let notifyAllWideQueued!: () => void;
    const allWideQueuedPromise = new Promise<void>((r) => {
      notifyAllWideQueued = r;
    });
    let notifyFirstWideLeafStarted!: () => void;
    const firstWideLeafStartedPromise = new Promise<void>((r) => {
      notifyFirstWideLeafStarted = r;
    });
    let notifyUrgentStarted!: () => void;
    const urgentStartedPromise = new Promise<void>((r) => {
      notifyUrgentStarted = r;
    });
    let firstWideLeafSeen = false;

    const origWorktreeAcquire = Object.getOwnPropertyDescriptor(FakeWorktreePool.prototype, 'acquire')!
      .value as FakeWorktreePool['acquire'];
    const worktreeSpy = vi.spyOn(FakeWorktreePool.prototype, 'acquire').mockImplementation(async function (
      this: FakeWorktreePool,
      commitOid: string,
      opts?: Parameters<FakeWorktreePool['acquire']>[1],
    ) {
      const lease = await origWorktreeAcquire.call(this, commitOid, opts);
      const id = opts?.leaseId ?? '';
      const isLow = id.startsWith('unit-low-');
      if (isLow) {
        lowActiveWorktrees += 1;
        lowLeaseAcquires += 1;
      }
      const origRelease = lease.release.bind(lease);
      return {
        ...lease,
        release: async () => {
          if (isLow) lowActiveWorktrees -= 1;
          return origRelease();
        },
      };
    });

    const origPoolAcquire = Object.getOwnPropertyDescriptor(PriorityWorkerPool.prototype, 'acquire')!
      .value as PriorityWorkerPool['acquire'];
    const poolAcquireSpy = vi.spyOn(PriorityWorkerPool.prototype, 'acquire').mockImplementation(function (
      this: PriorityWorkerPool,
      priority: Parameters<PriorityWorkerPool['acquire']>[0],
      signal?: AbortSignal,
    ) {
      const res = origPoolAcquire.call(this, priority, signal);
      if (priority.workId.startsWith('leaf:wide:')) {
        wideLeavesQueued += 1;
        if (wideLeavesQueued === 4) {
          notifyAllWideQueued();
        }
      }
      return res;
    });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-unbounded-admission',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'gate_opener -> urgent; low; wide',
              outputFiles: [],
              units: [
                { id: 'gate_opener', name: 'Opener', targetPath: 'crates/gate_opener', sourceFiles: ['src/open_1.c'], dependsOn: [] },
                { id: 'urgent', name: 'Urgent', targetPath: 'crates/urgent', sourceFiles: [1, 2, 3, 4].map((i) => `src/urg_${i}.c`), dependsOn: ['gate_opener'] },
                { id: 'low', name: 'Low', targetPath: 'crates/low', sourceFiles: [1, 2, 3, 4].map((i) => `src/low_${i}.c`), dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: [1, 2, 3, 4].map((i) => `src/w_${i}.c`), dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `integrate:${uid}`) {
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            const m = /src\/((?:open|urg|low|w)_\d+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            launchOrder.push(`${uid}:${stem}`);

            if (stem === 'low_1') {
              // Hold `low_1` until `wide` has queued all 4 Step B leaves into PriorityWorkerPool,
              // then finish so `low` hits `unitSlot.yieldTo(low_2, ..., releaseUnitLease)` and is
              // preempted by higher-priority `wide` leaves.
              await awaitBarrier(allWideQueuedPromise, 'preemption: all 4 wide leaves queued');
            } else if (stem === 'open_1') {
              // Hold `gate_opener` on slot 1 until `wide` has preempted `low` on slot 2, then
              // finish so `urgent` becomes the 3rd concurrently active unit alongside `wide` + `low`.
              await awaitBarrier(firstWideLeafStartedPromise, 'preemption: wide preempted low');
            } else if (uid === 'wide' && !firstWideLeafSeen) {
              firstWideLeafSeen = true;
              lowHeldZeroWorktreesWhenWidePreempted = lowActiveWorktrees === 0;
              notifyFirstWideLeafStarted();
              // Hold this `wide` leaf on slot 2 until `urgent` has actually started on slot 1,
              // proving `urgent` was admitted immediately without being hidden behind `wide` + `low`.
              await awaitBarrier(urgentStartedPromise, 'preemption: urgent admitted as 3rd active unit');
            } else if (stem === 'urg_1') {
              notifyUrgentStarted();
            } else if (stem === 'low_2') {
              // After preemption released `low`'s worktree, `ensureUnitLease()` must re-materialize `low_1.rs`
              const prev = await readFile(join(req.cwd, 'crates/low/src/low_1.rs'), 'utf-8').catch(() => '');
              low2SawRematerializedLow1 = prev.includes('pub fn low_1_fn');
            }

            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'auditor') {
            const uid = req.unitId ?? 'low';
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: [`crates/${uid}/src/lib.rs`], checkedSymbols: [] },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(res.stage3?.certifiedUnits).toHaveLength(4);

      // `low` was preempted between `low_1` and `low_2`, released its worktree while waiting,
      // re-acquired & re-materialized `low_1.rs` on re-admission, and BOTH `wide` leaf 1 AND
      // `urgent` (the 3rd concurrently active unit) ran strictly ahead of `low_2`.
      expect(lowHeldZeroWorktreesWhenWidePreempted).toBe(true);
      expect(lowLeaseAcquires).toBeGreaterThanOrEqual(2);
      expect(low2SawRematerializedLow1).toBe(true);
      expect(lowActiveWorktrees).toBe(0);

      const low2Idx = launchOrder.indexOf('low:low_2');
      const firstWideIdx = Math.min(...[1, 2, 3, 4].map((i) => launchOrder.indexOf(`wide:w_${i}`)));
      const urg1Idx = launchOrder.indexOf('urgent:urg_1');
      expect(firstWideIdx).toBeGreaterThan(-1);
      expect(urg1Idx).toBeGreaterThan(-1);
      expect(firstWideIdx).toBeLessThan(low2Idx);
      expect(urg1Idx).toBeLessThan(low2Idx);
    } finally {
      poolAcquireSpy.mockRestore();
      worktreeSpy.mockRestore();
    }
  });

  it('serializes concurrent rebaseUnitStepB calls so forkCommit stays monotonic and never regresses backwards', async () => {
    const root = await makeTempDir('stage3-stepb-rebase-monotonic');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });

    const pad = '// pad\n'.repeat(1000);
    const files = [
      { path: 'src/dep_a.c', symbol: 'dep_a_fn', lines: 50 },
      { path: 'src/dep_b.c', symbol: 'dep_b_fn', lines: 50 },
      { path: 'src/w1.c', symbol: 'w1_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
      { path: 'src/w2.c', symbol: 'w2_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
      { path: 'src/w3.c', symbol: 'w3_fn', lines: 1005, calls: ['dep_a_fn', 'dep_b_fn'] },
    ];
    for (const f of files) {
      await writeFile(join(sourceDir, f.path), `${f.lines > 100 ? pad : ''}int ${f.symbol}(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'stepb-rebase-monotonic',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: {
          build: 'mock-build',
          test: 'mock-test',
          unitBuild: 'mock-build -p {unit}',
          unitTest: 'mock-test -p {unit}',
        },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: {
        stateDir,
        confinement: { enabled: false },
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 10_000 },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let depAV2Commit = '';
    let depBV2Commit = '';
    let w1Calls = 0;
    let w2Calls = 0;
    let pausedFirstRebase = false;
    let activeRebases = 0;
    let maxConcurrentRebases = 0;
    const rebaseTargets: string[] = [];

    let notifyW1PausedInRebase!: () => void;
    const w1PausedInRebasePromise = new Promise<void>((r) => {
      notifyW1PausedInRebase = r;
    });
    let notifyW2EvolveDone!: () => void;
    const w2EvolveDonePromise = new Promise<void>((r) => {
      notifyW2EvolveDone = r;
    });

    const origUpdateUnitRef = Object.getOwnPropertyDescriptor(
      FakeGitWorkspaceRepo.prototype,
      'updateUnitRef',
    )!.value as FakeGitWorkspaceRepo['updateUnitRef'];
    const updateRefSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'updateUnitRef')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, unitId, commitOid, version) {
        await origUpdateUnitRef.call(this, unitId, commitOid, version);
        if (unitId === 'dep_a' && version >= 2) depAV2Commit = commitOid;
        if (unitId === 'dep_b' && version >= 2) depBV2Commit = commitOid;
      });

    const origGetCommitTree = Object.getOwnPropertyDescriptor(
      FakeGitWorkspaceRepo.prototype,
      'getCommitTree',
    )!.value as FakeGitWorkspaceRepo['getCommitTree'];
    const getCommitTreeSpy = vi
      .spyOn(FakeGitWorkspaceRepo.prototype, 'getCommitTree')
      .mockImplementation(async function (this: FakeGitWorkspaceRepo, commitOid: string) {
        // Pause `w1`'s `rebaseUnitStepB` RIGHT AFTER reading `liveTip = depAV2Commit` and BEFORE
        // calling `localQueue.rebaseOntoFreshTip`. Without `stepBRebaseChain`, `w2` would race
        // ahead, rebase onto `depBV2Commit`, and then `w1` would regress `forkCommit` back to `depAV2Commit`.
        if (!pausedFirstRebase && depAV2Commit && commitOid === depAV2Commit) {
          pausedFirstRebase = true;
          notifyW1PausedInRebase();
          await awaitBarrier(w2EvolveDonePromise, 'w2 finished dep_b evolution and entered rebaseUnitStepB');
        }
        return origGetCommitTree.call(this, commitOid);
      });

    const origEvolve = Object.getOwnPropertyDescriptor(
      ApiEvolutionCoordinator.prototype,
      'evolve',
    )!.value as ApiEvolutionCoordinator['evolve'];
    const evolveSpy = vi
      .spyOn(ApiEvolutionCoordinator.prototype, 'evolve')
      .mockImplementation(async function (this: ApiEvolutionCoordinator, consumerUnitId, req, attempt) {
        const res = await origEvolve.call(this, consumerUnitId, req, attempt);
        if (req.targetUnit === 'dep_b') {
          // Let `w2`'s continuation invoke `rebaseUnitStepB()` and queue on `stepBRebaseChain`
          // before releasing `w1`'s paused `getCommitTree(depAV2Commit)`.
          queueMicrotask(() => {
            queueMicrotask(() => {
              notifyW2EvolveDone();
            });
          });
        }
        return res;
      });

    const origRebaseOntoFreshTip = Object.getOwnPropertyDescriptor(
      UnitLocalMergeQueue.prototype,
      'rebaseOntoFreshTip',
    )!.value as UnitLocalMergeQueue['rebaseOntoFreshTip'];
    const rebaseSpy = vi
      .spyOn(UnitLocalMergeQueue.prototype, 'rebaseOntoFreshTip')
      .mockImplementation(async function (this: UnitLocalMergeQueue, input) {
        activeRebases += 1;
        maxConcurrentRebases = Math.max(maxConcurrentRebases, activeRebases);
        rebaseTargets.push(input.newBaseCommit);
        try {
          return await origRebaseOntoFreshTip.call(this, input);
        } finally {
          activeRebases -= 1;
        }
      });

    try {
      const rt = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: 'run-stepb-rebase-monotonic',
        backend: new MockAdapter(),
        sourceIndexService: createFakeSourceIndex(sourceDir, files),
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              status: 'completed',
              summary: 'dep_a, dep_b -> wide',
              outputFiles: [],
              units: [
                { id: 'dep_a', name: 'Dep A', targetPath: 'crates/dep_a', sourceFiles: ['src/dep_a.c'], dependsOn: [] },
                { id: 'dep_b', name: 'Dep B', targetPath: 'crates/dep_b', sourceFiles: ['src/dep_b.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/w1.c', 'src/w2.c', 'src/w3.c'], dependsOn: ['dep_a', 'dep_b'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            if (req.taskId === `integrate:${uid}`) {
              const libRel = `crates/${uid}/src/lib.rs`;
              await writeTargetFile(req.cwd, libRel, `pub fn ${uid}_root() -> i32 { 0 }\n#[test] fn t() {}\n`);
              return implDone(req.taskId, [libRel], req.taskId);
            }
            if (req.prompt.includes('src/w1.c')) {
              w1Calls += 1;
              if (w1Calls === 1) {
                return {
                  status: 'needs-review',
                  summary: 'evolve dep_a',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'dep_a',
                    kind: 'additive',
                    reason: 'need dep_a v2',
                    proposedApi: 'pub fn dep_a_v2() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w1.rs', 'pub fn w1_fn(x: i32) -> i32 { x }\n#[test] fn t_w1() {}\n');
              return implDone(req.taskId ?? 'w1', ['crates/wide/src/w1.rs'], 'w1');
            }
            if (req.prompt.includes('src/w2.c')) {
              w2Calls += 1;
              if (w2Calls === 1) {
                await awaitBarrier(w1PausedInRebasePromise, 'w1 paused inside rebaseUnitStepB');
                return {
                  status: 'needs-review',
                  summary: 'evolve dep_b',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: {
                    targetUnit: 'dep_b',
                    kind: 'additive',
                    reason: 'need dep_b v2',
                    proposedApi: 'pub fn dep_b_v2() -> i32',
                  },
                };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/w2.rs', 'pub fn w2_fn(x: i32) -> i32 { x }\n#[test] fn t_w2() {}\n');
              return implDone(req.taskId ?? 'w2', ['crates/wide/src/w2.rs'], 'w2');
            }
            const m = /src\/(\w+)\.c/.exec(req.prompt);
            const stem = m?.[1] ?? uid;
            const outRel = `crates/${uid}/src/${stem}.rs`;
            await writeTargetFile(req.cwd, outRel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t_${stem}() {}\n`);
            return implDone(req.taskId ?? stem, [outRel], stem);
          }
          if (req.role === 'resolver') {
            if (req.unitId === 'dep_a') {
              await writeTargetFile(
                req.cwd,
                'crates/dep_a/src/dep_a.rs',
                'pub fn dep_a_fn(x: i32) -> i32 { x }\npub fn dep_a_v2() -> i32 { 2 }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'dep_a v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep_a/src/dep_a.rs'] };
            }
            if (req.unitId === 'dep_b') {
              await writeTargetFile(
                req.cwd,
                'crates/dep_b/src/dep_b.rs',
                'pub fn dep_b_fn(x: i32) -> i32 { x }\npub fn dep_b_v2() -> i32 { 2 }\n#[test] fn t() {}\n',
              );
              return { status: 'completed', summary: 'dep_b v2', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep_b/src/dep_b.rs'] };
            }
            return { status: 'completed', summary: 'ok', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] };
          }
          if (req.role === 'auditor') {
            return {
              status: 'completed',
              summary: 'ok',
              outputFiles: [],
              passed: true,
              coverage: {
                checkedFiles: req.unitId === 'wide'
                  ? ['lib', 'w1', 'w2', 'w3'].map((name) => `crates/wide/src/${name}.rs`)
                  : [`crates/${req.unitId ?? 'wide'}/src/lib.rs`],
                checkedSymbols: [],
              },
              findings: [],
            };
          }
          return { status: 'completed', summary: 'ok', outputFiles: [] };
        }),
      });

      const res = await rt.run({ until: 'verified' });
      expect(res.status).toBe('completed');
      expect(depAV2Commit).toBeTruthy();
      expect(depBV2Commit).toBeTruthy();
      expect(depAV2Commit).not.toBe(depBV2Commit);
      expect(maxConcurrentRebases).toBe(1);
      // Strictly monotonic forward progression: T1 (dep_a@v2) -> T2 (dep_b@v2), never [T2, T1]
      expect(rebaseTargets).toEqual([depAV2Commit, depBV2Commit]);
    } finally {
      rebaseSpy.mockRestore();
      evolveSpy.mockRestore();
      getCommitTreeSpy.mockRestore();
      updateRefSpy.mockRestore();
    }
  });
});
