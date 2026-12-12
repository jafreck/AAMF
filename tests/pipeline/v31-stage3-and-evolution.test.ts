import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb, openReadOnly } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import type {
  AgentBackendAdapter,
  BackendCommandRequest,
  BackendCommandSpec,
  BackendParsedOutput,
} from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import {
  GitWorkspaceRepo,
  MergeQueue,
  RunLedger,
  WorktreePool,
} from '../../src/workspace/index.js';
import { AamfV2Runtime } from '../../src/pipeline/index.js';

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'pipeline-tests', 'v31-stage3');
const createdDirs: string[] = [];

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

afterEach(async () => {
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('AAMF v3.1 Pillars 2, 3 & 4 Integration', () => {
  it('runs Wide-Unit Mode (JIT Spine -> Parallel Leaf Sub-Branches via UnitLocalMergeQueue -> Final Integration) + Progressive Oracle Slice', async () => {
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
        contractMode: 'minimal',
        coalesceSmallTasks: false,
        // Configure wide-unit threshold to trigger cleanly on 3 parallel 400-line tasks (1200 total)
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    const events: string[] = [];
    let sliceOracleRan = false;
    const rt = new AamfV2Runtime(spec, {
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

  it('exercises Breaking Co-Evolution Path (core -> depA broken -> scoped resolver updates [core, depA] atomically)', async () => {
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
      pipeline: { stateDir, contractMode: 'minimal', confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    let depBImplCalls = 0;
    let sawCoEvolutionResolverPrompt = false;

    const rt = new AamfV2Runtime(spec, {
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
  });

  it('prevents TOCTOU on MergeQueue.submitUnitBranch by rebasing + re-verifying outside writerLock when upstream evolves in flight', async () => {
    const root = await makeTempDir('toctou-rebase');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = new GitWorkspaceRepo({ targetRoot: targetDir, stateDir, runId: 'run-toctou' });
    const init = await repo.initIntegration({ planHash: 'plan-toctou' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-toctou', planHash: 'plan-toctou', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = new WorktreePool({ gitDir, stateDir, runId: 'run-toctou' });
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

  it('discharges provisional unit audit-debt in Stage 4 when operator differential oracle passes (and via operator waiver)', async () => {
    const runWithOracleOrWaiver = async (mode: 'oracle' | 'waiver') => {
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
        ...(mode === 'oracle'
          ? { oracle: { differentialCommand: 'mock-diff-oracle' } }
          : {
              policy: {
                waivers: [{ id: 'w-debt', scope: 'audit-debt:core', reason: 'operator reviewed contested audit debt' }],
              },
            }),
        agents: { runtime: 'replay', concurrency: 1 },
        pipeline: { stateDir, contractMode: 'minimal', confinement: { enabled: false } },
        verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
      });

      const rt = new AamfV2Runtime(spec, {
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
                findings: [{ id: 'parity:crates/core/src/core.rs:contested', severity: 'major', category: 'parity', message: 'contested style/parity', filePath: 'crates/core/src/core.rs' }],
              };
            }
            return {
              status: 'completed',
              summary: 'stage4 cross-unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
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

      return rt.run({ until: 'verified' });
    };

    const withOracle = await runWithOracleOrWaiver('oracle');
    expect(withOracle.status).toBe('completed');
    expect(withOracle.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    expect(withOracle.stage4?.assuranceLevel).toBe('differentially-verified');

    const withWaiver = await runWithOracleOrWaiver('waiver');
    expect(withWaiver.status).toBe('completed');
    expect(withWaiver.stage3?.certifiedUnits[0]?.status).toBe('provisional');
    // Operator explicitly waived audit-debt:core -> Stage 4 passes as built-and-audited!
    expect(withWaiver.stage4?.assuranceLevel).toBe('built-and-audited');
  });

  it('runs concurrent API evolutions targeting distinct upstream units (core & vfs) in parallel without global lock blocking', async () => {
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
      pipeline: { stateDir, contractMode: 'minimal', confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 3 },
    });

    const implCount = new Map<string, number>();
    let activeEvoResolvers = 0;
    let maxConcurrentEvoResolvers = 0;
    let releaseBoth!: () => void;
    const bothInEvo = new Promise<void>((r) => {
      releaseBoth = r;
    });

    const rt = new AamfV2Runtime(spec, {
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
          await Promise.race([bothInEvo, new Promise((r) => setTimeout(r, 200))]);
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

  it('blocks a unit on deterministic build/test failure (status=blocked) and refuses Stage 3 certification', async () => {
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
      pipeline: { stateDir, contractMode: 'minimal', confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxUnitRetries: 1 },
    });

    const rt = new AamfV2Runtime(spec, {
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
});
