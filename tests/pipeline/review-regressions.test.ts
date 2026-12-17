/**
 * Focused regression tests for all Critical & Major findings from the v3.1
 * independent architecture & code review (Issues 1–13).
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import {
  buildInitialObligations,
  extractSourceGraphSnapshot,
  type SourceIndexResult,
  type SourceIndexService,
} from '../../src/analysis/index.js';
import {
  ArchitectOutputSchema,
  type AgentBackendAdapter,
  type BackendCommandRequest,
  type BackendCommandSpec,
  type BackendParsedOutput,
} from '../../src/agents/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type MigrationSpec,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
  type UnitCertificate,
} from '../../src/spec/index.js';
import {
  MergeQueue,
  RunLedger,
} from '../../src/workspace/index.js';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { OracleRunner } from '../../src/verification/oracle.js';
import { syncRustModuleTree } from '../../src/languages/rust-module-sync.js';
import { AamfRuntime, applyDeclarativeWiring, createLanguageExcludeMatcher } from '../../src/pipeline/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';

import { isMemoryPath, newMemoryWorkspaceRoot } from '../helpers/memory-workspace-fs.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'v31-review-regressions');
const MEMORY_ROOT = newMemoryWorkspaceRoot();
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

async function makeTempDir(label: string, scratchRoot = MEMORY_ROOT): Promise<string> {
  const dir = join(scratchRoot, `${label}-${randomUUID().slice(0, 8)}`);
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
  onAgent: (req: MockReq) => Promise<{ json?: Record<string, unknown>; fail?: string }>,
  onExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr ?? '1'),
          prompt: req.stdin ?? '',
        });
        if (res.fail) {
          return { exitCode: 1, stdout: '', stderr: res.fail, durationMs: 5, timedOut: false };
        }
        return {
          exitCode: 0,
          stdout: `\`\`\`aamf-json\n${JSON.stringify(res.json ?? {})}\n\`\`\``,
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
      const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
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
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, { branch: spec.source.branch, rootDir: sourceRoot });
        return {
          dbPath,
          fingerprint: 'fp-v31-reg',
          summary,
          graph,
          fileSccs: graph.fileSccs,
          obligations: buildInitialObligations(spec, graph),
          moduleDocsDir: join(spec.pipeline.stateDir, 'analysis', 'module-docs'),
          mcpUrl: '',
          close: async () => undefined,
        };
      } finally {
        wdb.close();
      }
    },
  };
}

afterAll(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    await rm(createdDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe.concurrent('v3.1 Review Regression Fixes (Issues 1–13)', () => {
  it('Issue 1: re-audit launch error preserves frozenQueue as unresolved (never falsely certifies)', async () => {
    const root = await makeTempDir('issue1-reaudit-err');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue1-reaudit',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let auditCalls = 0;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-issue1',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          auditCalls += 1;
          if (auditCalls === 1) {
            return {
              json: {
                status: 'completed',
                summary: 'found parity bug',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [{ id: 'parity:crates/core/src/core.rs:core_fn', severity: 'critical', category: 'parity', message: 'broken overflow', filePath: 'crates/core/src/core.rs', repairPaths: ['crates/core/src/core.rs'] }],
              },
            };
          }
          // Re-audit crashes / fails to launch -> MUST NOT clear frozenQueue or certify!
          return { fail: 'CLI crashed during re-audit' };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// fix attempt\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fix', resolvedFindingIds: ['parity:crates/core/src/core.rs:core_fn'], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(auditCalls).toBe(2);
    const cert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'core');
    expect(cert?.status).toBe('provisional');
    expect(cert?.openAuditDebt?.map((f) => f.id)).toEqual(['parity:crates/core/src/core.rs:core_fn']);
  });

  it('Issue 3 & 4: crash-recovery replays provisional unit-publish and api-evolution faithfully, and rewindToSafePoint resets stale unit/cert refs', async () => {
    const root = await makeTempDir('issue3-4-recovery-rewind');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-i34' });
    const init = await repo.initIntegration({ planHash: 'plan-i34' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-i34', planHash: 'plan-i34', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-i34' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      ledger.upsertUnit(0, { unitId: 'core', targetPath: 'crates/core', status: 'pending' });
      ledger.upsertUnit(0, { unitId: 'app', targetPath: 'crates/app', status: 'pending' });

      // 1. Publish core@v1 cleanly + record cut-1 safe point
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn c() -> i32 { 1 }\n');
      const coreTree = await repo.writeTreeFromDir(l1.path);
      await l1.release();

      let cut1Commit = '';
      const corePub = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-i34',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: coreTree,
        ownedUnitPaths: ['crates/core'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'unit-build:core', tier: 2, passed: true, treeOid: coreTree, durationMs: 1, findings: [] }],
        buildUnitMeta: () => ({
          status: 'certified',
          unitVersion: 1,
          dependencyVersions: {},
          evidenceClass: 'unit-tests-only',
          prerequisiteContracts: {},
        }),
        onProject: ({ commitOid, treeOid, receipt }) => {
          const cert: UnitCertificate = {
            unitId: 'core',
            generation: 0,
            planHash: 'plan-i34',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            checks: [],
            certifiedAt: receipt.timestamp,
          };
          ledger.recordUnitCertificate(0, cert);
        },
        recordSafeCut: {
          nextCutName: () => 'cut-1',
          onRecorded: (sp) => {
            cut1Commit = sp.commitOid;
          },
        },
      });
      expect(corePub.status).toBe('merged');
      if (corePub.status !== 'merged') throw new Error('expected core merged');
      expect(cut1Commit).toBe(corePub.commitOid);

      // 2. Inject crash RIGHT AFTER Git CAS on a PROVISIONAL unit-publish for `app`!
      const l2 = await pool.acquire(corePub.commitOid);
      await writeTargetFile(l2.path, 'crates/app/src/lib.rs', 'pub fn a() -> i32 { 2 }\n');
      const appTree = await repo.writeTreeFromDir(l2.path);
      await l2.release();

      repo.setFaultInjector({
        afterGitCas() {
          throw new Error('CRASH_AFTER_PROVISIONAL_CAS');
        },
      });

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-i34',
          unitId: 'app',
          unitVersion: 1,
          baseCommit: corePub.commitOid,
          authoredTreeOid: appTree,
          ownedUnitPaths: ['crates/app'],
          pinnedDependencyVersions: { core: corePub.commitOid },
          getCurrentUpstreamTips: async () => ({ core: (await repo.getUnitTip('core'))! }),
          initialGateResults: [{ gateName: 'unit-build:app', tier: 2, passed: true, treeOid: appTree, durationMs: 1, findings: [] }],
          buildUnitMeta: ({ dependencyVersions }) => ({
            status: 'provisional',
            unitVersion: 1,
            dependencyVersions: { ...dependencyVersions },
            evidenceClass: 'unit-oracle',
            openAuditDebt: [{ id: 'debt-1', severity: 'major', category: 'parity', message: 'contested edge' }],
            prerequisiteContracts: { core: corePub.treeOid },
          }),
        }),
      ).rejects.toThrow('CRASH_AFTER_PROVISIONAL_CAS');

      repo.setFaultInjector(undefined);

      // Reconcile MUST faithfully replay `app` as PROVISIONAL (never upgraded to certified!) + restore unit/cert refs!
      const recon = await repo.reconcile(ledger);
      expect(recon.status).toBe('replayed');
      const appRow = ledger.getUnit('app');
      expect(appRow?.status).toBe('provisional');
      expect(appRow?.cert?.status).toBe('provisional');
      expect(appRow?.cert?.evidenceClass).toBe('unit-oracle');
      expect(appRow?.cert?.openAuditDebt?.map((d) => d.id)).toEqual(['debt-1']);
      expect(await repo.getUnitTip('app')).toBe(recon.tipCommit);
      expect(await repo.getRef(repo.unitCertRef('app'))).toBe(recon.tipCommit);
      expect(ledger.listObligations({ unitId: 'app' }).some((o) => o.id === 'audit-debt:app:debt-1' && o.status === 'open')).toBe(true);

      // 3. Issue 4: rewindToSafePoint('cut-1') MUST delete unpreserved `app` unit/version/cert refs
      //    and reset preserved `core` unit/cert refs back to cut-1!
      await repo.rewindToSafePoint(ledger, 'cut-1', 'test rewind');
      expect(await repo.getUnitTip('app')).toBeUndefined();
      expect(await repo.getRef(repo.unitCertRef('app'))).toBeUndefined();
      expect(await repo.getRef(repo.unitVersionRef('app', 1))).toBeUndefined();
      expect(await repo.getUnitTip('core')).toBe(corePub.commitOid);
      expect(await repo.getRef(repo.unitCertRef('core'))).toBe(corePub.commitOid);
    } finally {
      ledger.close();
    }
  });

  it('Issue 7 & 13: minor out-of-unit findings are ignored, major routed-audit findings discharge on Stage 4 cross-unit audit (built-and-audited), and cycleBreaks pass ArchitectOutputSchema', async () => {
    // Issue 13 schema check
    const parsedArch = ArchitectOutputSchema.safeParse({
      status: 'completed',
      summary: 'arch with cycleBreaks',
      outputFiles: [],
      units: [
        { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/a.c'], dependsOn: [] },
      ],
      patterns: '# Patterns',
      cycleBreaks: [{ fromUnit: 'u1', toUnit: 'u2', contract: 'Opaque handle trait' }],
    });
    expect(parsedArch.success).toBe(true);

    // Issue 7 end-to-end without operator differential oracle -> built-and-audited!
    const root = await makeTempDir('issue7-routed-audit');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue7-routed',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0 },
    });

    let stage4AuditSawRouted = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-issue7',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'single unit',
              outputFiles: [],
              units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'impl', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            // Emit one minor and one major out-of-unit finding -> unit certifies cleanly,
            // only the major finding is routed to Stage 4!
            return {
              json: {
                status: 'completed',
                summary: 'in-unit ok, out-of-unit notes',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  { id: 'doc:README.md:minor-typo', severity: 'minor', category: 'doc', message: 'minor typo', filePath: 'README.md' },
                  { id: 'doc:LICENSE.md:missing-header', severity: 'major', category: 'doc', message: 'check root license', filePath: 'LICENSE.md', repairPaths: ['LICENSE.md'] },
                ],
              },
            };
          }
          stage4AuditSawRouted =
            req.prompt.includes('Routed Out-of-Unit Findings Requiring Verification')
            && req.prompt.includes('check root license')
            && !req.prompt.includes('minor typo');
          return {
            json: {
              status: 'completed',
              summary: 'stage4 cross-unit audit verified routed finding',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs', 'LICENSE.md'], checkedSymbols: ['core_fn'] },
              verdicts: [{
                findingId: /`(routed-audit:[^`]+)`/.exec(req.prompt)?.[1],
                status: 'confirmed-fixed',
                evidence: 'Verified upstream license in LICENSE.md',
              }],
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(stage4AuditSawRouted).toBe(true);
    expect(res.stage5?.assuranceLevel).toBe('built-and-audited');
  });

  it('Issue 6 & 8: Phase 3B audit-resolver apiChangeRequest preserves prior gate edits and does NOT burn an audit round; auditor apiChangeRequest triggers evolution', async () => {
    const root = await makeTempDir('issue6-8-audit-evo');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue6-8-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let appResolverCalls = 0;
    let coreEvolvedFromAudit = false;
    let sawAppFixOnReaudit = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i68',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${uid}.rs`], testFiles: [`crates/${uid}/src/${uid}.rs`], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8');
          if (appTxt.includes('APP_RESOLVED_AFTER_EVO')) {
            sawAppFixOnReaudit = true;
            return { json: { status: 'completed', summary: 'fixed', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] }, findings: [], verdicts: [{ findingId: 'parity:crates/app/src/app.rs:app_fn', status: 'confirmed-fixed', evidence: 'verified crates/app/src/app.rs' }] } };
          }
          return {
            json: {
              status: 'completed',
              summary: 'needs upstream helper',
              outputFiles: [],
              passed: false,
              coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
              findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'needs core::extra()', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
            },
          };
        }
        if (req.role === 'resolver') {
          if (req.unitId === 'core') {
            coreEvolvedFromAudit = true;
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn extra() -> i32 { 7 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'added extra', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          appResolverCalls += 1;
          if (appResolverCalls === 1) {
            // Round 1 requests upstream evolution -> MUST NOT burn the single allowed audit round!
            return {
              json: {
                status: 'needs-review',
                summary: 'requesting core::extra()',
                resolvedFindingIds: [],
                unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'],
                modifiedFiles: [],
                apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'audit requires extra', proposedApi: 'pub fn extra() -> i32' },
              },
            };
          }
          // Second resolver call (still round 1!) edits app.rs after rebase
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// APP_RESOLVED_AFTER_EVO\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fixed app', resolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'], unresolvedFindingIds: [], modifiedFiles: ['crates/app/src/app.rs'] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(coreEvolvedFromAudit).toBe(true);
    expect(appResolverCalls).toBe(2);
    expect(sawAppFixOnReaudit).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('certified');
  });

  it('Issue 10: failed-attempt hydration creates nested parent directories via ensureDir before writeFile', async () => {
    const root = await makeTempDir('issue10-nested-hydration');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue10-nested',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 0 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]);
    let failTest = true;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i10',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: 'single unit',
                outputFiles: [],
                units: [{ id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] }],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            // Write into a brand-new deeply nested subdir that does not exist on the base tree!
            await writeTargetFile(req.cwd, 'crates/core/src/deep/nested/helper.rs', '// NESTED_PARTIAL_ATTEMPT\npub fn h() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'nested', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs', 'crates/core/src/deep/nested/helper.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          if (req.command.includes('mock-test') && failTest) {
            return { exitCode: 1, stdout: 'FAILED', stderr: '', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'unit:core' })).rejects.toThrow(/failed after 1 attempt/);

    failTest = false;
    let restoredNested = '';
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i10',
      backend: new MockAdapter(),
      sourceIndexService,
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer') {
          restoredNested = await readFile(join(req.cwd, 'crates/core/src/deep/nested/helper.rs'), 'utf-8');
          return { json: { status: 'completed', summary: 'resumed', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'unit:core' });
    expect(resumed.status).toBe('stopped');
    expect(restoredNested).toContain('NESTED_PARTIAL_ATTEMPT');
  });

  it('Issue 3 (api-evolution crash-recovery): replays api-evolution receipts including co-evolved dependent certificates & Git refs', async () => {
    const root = await makeTempDir('issue3-api-evo-crash');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const repo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-i3-evo' });
    const init = await repo.initIntegration({ planHash: 'plan-i3-evo' });
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    ledger.initRun({ runId: 'run-i3-evo', planHash: 'plan-i3-evo', activeCommit: init.commitOid });
    const gitDir = await repo.getGitDir();
    const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: 'run-i3-evo' });
    const queue = new MergeQueue({ gitRepo: repo, ledger, worktreePool: pool });

    try {
      // Seed certified core@v1 and certified dep@v1
      const l1 = await pool.acquire(init.commitOid);
      await writeTargetFile(l1.path, 'crates/core/src/lib.rs', 'pub fn c() -> i32 { 1 }\n');
      await writeTargetFile(l1.path, 'crates/dep/src/lib.rs', 'pub fn d() -> i32 { 1 }\n');
      const v1Tree = await repo.writeTreeFromDir(l1.path);
      await l1.release();

      const pub1 = await queue.submitUnitBranch({
        generation: 0,
        planHash: 'plan-i3-evo',
        unitId: 'core',
        unitVersion: 1,
        baseCommit: init.commitOid,
        authoredTreeOid: v1Tree,
        ownedUnitPaths: ['crates/core', 'crates/dep'],
        pinnedDependencyVersions: {},
        getCurrentUpstreamTips: async () => ({}),
        initialGateResults: [{ gateName: 'unit-build:core', tier: 2, passed: true, treeOid: v1Tree, durationMs: 1, findings: [] }],
        onProject: ({ commitOid, treeOid, receipt }) => {
          ledger.recordUnitCertificate(0, {
            unitId: 'core',
            generation: 0,
            planHash: 'plan-i3-evo',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            checks: [],
            certifiedAt: receipt.timestamp,
          });
          ledger.recordUnitCertificate(0, {
            unitId: 'dep',
            generation: 0,
            planHash: 'plan-i3-evo',
            treeOid,
            commitOid,
            status: 'certified',
            unitVersion: 1,
            dependencyVersions: { core: commitOid },
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: { core: treeOid },
            checks: [],
            certifiedAt: receipt.timestamp,
          });
        },
      });
      expect(pub1.status).toBe('merged');
      if (pub1.status !== 'merged') throw new Error('expected merged');

      // Now simulate crash right after Git CAS on an api-evolution co-evolving core@v2 and dep@v2!
      const l2 = await pool.acquire(pub1.commitOid);
      await writeTargetFile(l2.path, 'crates/core/src/lib.rs', 'pub fn c(x: i32) -> i32 { x }\n');
      await writeTargetFile(l2.path, 'crates/dep/src/lib.rs', 'pub fn d() -> i32 { 2 }\n');
      const v2Tree = await repo.writeTreeFromDir(l2.path);
      await l2.release();

      repo.setFaultInjector({
        afterGitCas() {
          throw new Error('CRASH_AFTER_API_EVO_CAS');
        },
      });

      await expect(
        queue.submitUnitBranch({
          generation: 0,
          planHash: 'plan-i3-evo',
          kind: 'api-evolution',
          unitId: 'core',
          unitVersion: 2,
          baseCommit: pub1.commitOid,
          authoredTreeOid: v2Tree,
          ownedUnitPaths: ['crates/core', 'crates/dep'],
          pinnedDependencyVersions: {},
          additionalUnitRefUpdates: [{ unitId: 'dep', version: 2 }],
          getCurrentUpstreamTips: async () => ({}),
          initialGateResults: [{ gateName: 'api-evo-build:core', tier: 2, passed: true, treeOid: v2Tree, durationMs: 1, findings: [] }],
          buildUnitMeta: () => ({
            status: 'certified',
            unitVersion: 2,
            dependencyVersions: {},
            evidenceClass: 'unit-tests-only',
            prerequisiteContracts: {},
            upgradedDependents: [{ unitId: 'dep', coEvolved: true, unitVersion: 2 }],
          }),
        }),
      ).rejects.toThrow('CRASH_AFTER_API_EVO_CAS');

      repo.setFaultInjector(undefined);

      const recon = await repo.reconcile(ledger);
      expect(recon.status).toBe('replayed');
      expect(ledger.getUnit('core')?.unitVersion).toBe(2);
      expect(ledger.getUnit('core')?.cert?.commitOid).toBe(recon.tipCommit);
      expect(ledger.getUnit('dep')?.unitVersion).toBe(2);
      expect(ledger.getUnit('dep')?.cert?.dependencyVersions['core']).toBe(recon.tipCommit);
      expect(await repo.getUnitTip('core')).toBe(recon.tipCommit);
      expect(await repo.getUnitTip('dep')).toBe(recon.tipCommit);
      expect(await repo.getRef(repo.unitCertRef('dep'))).toBe(recon.tipCommit);
    } finally {
      ledger.close();
    }
  });

  it('Issue 1b & 5: multi-shard re-audit falls back when frozen finding references a directory/missing file, and Wide-Unit Step B applies leaf wiringDelta + leaf apiChangeRequest', async () => {
    const root = await makeTempDir('issue1b-5-multishard-wide');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    for (const f of ['m1', 'm2', 'm3']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return core_fn(x); }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'issue1b-5-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let m1Attempts = 0;
    let wideAuditSweeps = 0;
    let reauditRanOnMissingPath = false;
    let stepCSawWiredLib = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i1b5',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/m1.c', symbol: 'm1_fn', lines: 400, calls: ['core_fn'] },
        { path: 'src/m2.c', symbol: 'm2_fn', lines: 400, calls: ['core_fn'] },
        { path: 'src/m3.c', symbol: 'm3_fn', lines: 400, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/m1.c', 'src/m2.c', 'src/m3.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
          }
          if (req.taskId === 'spine:wide') {
            // Create 7 extra files so wide unit triggers multi-shard auditing (> 6 files)!
            await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
            for (let i = 1; i <= 5; i++) {
              await writeTargetFile(req.cwd, `crates/wide/src/extra_${i}.rs`, `pub const E${i}: i32 = ${i};\n`);
            }
            return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] } };
          }
          if (req.taskId === 'integrate:wide') {
            const libTxt = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
            stepCSawWiredLib = libTxt.includes('pub mod m2;');
            return { json: { status: 'completed', summary: 'integrated', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] } };
          }
          const stem = req.prompt.includes('src/m1.c') ? 'm1' : req.prompt.includes('src/m2.c') ? 'm2' : 'm3';
          if (stem === 'm1') {
            m1Attempts += 1;
            if (m1Attempts === 1) {
              // Issue 5: leaf task requests upstream API evolution via leaf-aware onUnitRebased!
              return {
                json: {
                  status: 'needs-review',
                  summary: 'leaf needs core helper',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: { targetUnit: 'core', kind: 'additive', reason: 'm1 needs helper', proposedApi: 'pub fn leaf_helper() -> i32' },
                },
              };
            }
          }
          const rel = `crates/wide/src/${stem}.rs`;
          await writeTargetFile(req.cwd, rel, `pub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return {
            json: {
              status: 'completed',
              summary: stem,
              taskId: req.taskId,
              implementedFiles: [rel],
              testFiles: [rel],
              dischargedPlaceholders: [],
              ...(stem === 'm2' ? { wiringDelta: { modules: ['m2'] } } : {}),
            },
          };
        }
        if (req.role === 'resolver') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn leaf_helper() -> i32 { 1 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'evolved core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          await writeTargetFile(req.cwd, 'crates/wide/src/m1.rs', '// resolved\npub fn m1_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'fixed wide', resolvedFindingIds: ['parity:crates/wide/src/renamed_ghost.rs:bug'], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/m1.rs'] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'core') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          wideAuditSweeps += 1;
          if (req.prompt.includes('Frozen Queue F_0')) {
            reauditRanOnMissingPath = true;
            return { json: { status: 'completed', summary: 'verified resolved', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] }, findings: [], verdicts: [{ findingId: 'parity:crates/wide/src/renamed_ghost.rs:bug', status: 'confirmed-fixed', evidence: 'verified crates/wide/src/m1.rs' }] } };
          }
          if (wideAuditSweeps === 1) {
            // Finding references a deleted/renamed file path absent from shard.files -> multi-shard fallback MUST still re-audit!
            return {
              json: {
                status: 'completed',
                summary: 'finding on deleted/renamed path',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] },
                findings: [{ id: 'parity:crates/wide/src/renamed_ghost.rs:bug', severity: 'major', category: 'parity', message: 'missing check', filePath: 'crates/wide/src/renamed_ghost.rs', repairPaths: ['crates/wide/src/renamed_ghost.rs', 'crates/wide/src/m1.rs'] }],
              },
            };
          }
          return { json: { status: 'completed', summary: 'shard ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/m2.rs'], checkedSymbols: ['m2_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    expect(stepCSawWiredLib).toBe(true);
    expect(reauditRanOnMissingPath).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
  });

  it('Issue 12: runtime.retry() invalidates api-evolution commits touching invalidated units and reopens/retires obligations cleanly', async () => {
    const root = await makeTempDir('issue12-retry-obligations');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'issue12-retry',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxAuditRounds: 1 },
    });

    let appPassAudit = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-i12',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          const uid = req.unitId!;
          await writeTargetFile(req.cwd, `crates/${uid}/src/${uid}.rs`, `pub fn ${uid}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${uid}.rs`], testFiles: [`crates/${uid}/src/${uid}.rs`], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'app' && !appPassAudit) {
            // Make app provisional with open audit-debt on initial run
            return {
              json: {
                status: 'completed',
                summary: 'contested app finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                findings: [{ id: 'parity:crates/app/src/app.rs:app_fn', severity: 'major', category: 'parity', message: 'stale debt', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
              },
            };
          }
          const uid = req.unitId ?? 'core';
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] } };
        }
        if (req.role === 'resolver') {
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// tuned\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'tuned', resolvedFindingIds: [], unresolvedFindingIds: ['parity:crates/app/src/app.rs:app_fn'], modifiedFiles: ['crates/app/src/app.rs'] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const initial = await rt.run({ until: 'unit:app' });
    expect(initial.status).toBe('stopped');
    expect(initial.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('provisional');

    // Now retry `app` cleanly -> stale audit-debt MUST be retired and source-file re-discharged!
    appPassAudit = true;
    const retryRes = await rt.retry('app', { guidance: 'fix stale debt cleanly' });
    expect(retryRes.status).toBe('completed');

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      expect(ledger.getUnit('app')?.status).toBe('certified');
      expect(ledger.listObligations({ unitId: 'app' }).filter((o) => o.kind === 'audit-debt')).toHaveLength(0);
      expect(ledger.listObligations().filter((o) => o.kind === 'source-file').every((o) => o.status === 'discharged')).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('Stage 0 reuses a pre-seeded certified oracle-baseline at $0 and cleanly re-captures a stale baseline under real SandboxService', async () => {
    const architectPayload = JSON.stringify({
      status: 'completed',
      summary: '1 unit',
      outputFiles: [],
      units: [
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      ],
      patterns: '# Patterns',
      boundaryContracts: [],
      ownershipSketch: {},
      risks: [],
    });

    const nodeArchitectBackend: AgentBackendAdapter = {
      name: 'replay',
      buildCommand() {
        return {
          command: process.execPath,
          args: ['-e', `process.stdout.write(${JSON.stringify(`\`\`\`aamf-json\n${architectPayload}\n\`\`\``)})`],
          env: {},
        };
      },
      parseOutput(stdout, stderr, exitCode) {
        if (exitCode !== 0) {
          return { success: false, textContent: stdout, usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }, error: stderr || `exit ${exitCode}` };
        }
        return { success: true, textContent: stdout, usage: { inputTokens: 10, cachedTokens: 0, outputTokens: 10 } };
      },
    };

    // Case 1: Pre-seeded valid certified baseline matching sourceRoot -> reused at $0 without running captureCommand or failing SandboxPolicyError
    const rootReuse = await makeTempDir('stage0-baseline-reuse', SCRATCH_ROOT);
    const sourceDir = join(rootReuse, 'source');
    const targetDir = join(rootReuse, 'target');
    const stateDir = join(rootReuse, 'state');
    const baselineDir = join(stateDir, 'oracle-baseline');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await mkdir(baselineDir, { recursive: true });
    const goldenContent = JSON.stringify({ expected: 42 });
    await writeFile(join(baselineDir, 'reference-baseline.json'), goldenContent, 'utf-8');
    const runner = new OracleRunner({
      confined: true,
      async exec() {
        return { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
      },
    }, { captureCommand: 'capture' });
    const capture = await runner.captureGoldenBaseline(sourceDir, baselineDir, { sourceFingerprint: 'fp-v31-reg' });
    expect(capture.passed).toBe(true);

    const reuseSpec = parseMigrationSpec({
      projectName: 'stage0-reuse-demo',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      oracle: {
        // Fails immediately if Stage 0 attempts re-capture instead of reusing the certified baseline
        captureCommand: 'exit 99',
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const rtReuse = new AamfRuntime(reuseSpec, {
      runId: 'run-baseline-reuse',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: nodeArchitectBackend,
    });
    const reuseRes = await rtReuse.run({ until: 'plan' });
    expect(reuseRes.status).toBe('stopped');
    expect(reuseRes.stage0?.oracleBaselineDir).toBe(baselineDir);
    expect(reuseRes.stage0?.oracleBaselineRef).toBeTruthy();

    // Case 2: Pre-seeded stale baseline from a different sourceRoot -> re-captures cleanly under real SandboxService without protected-root overlap
    const rootStale = await makeTempDir('stage0-baseline-stale', SCRATCH_ROOT);
    const staleSourceDir = join(rootStale, 'source');
    const staleTargetDir = join(rootStale, 'target');
    const staleStateDir = join(rootStale, 'state');
    const staleBaselineDir = join(staleStateDir, 'oracle-baseline');
    await mkdir(join(staleSourceDir, 'src'), { recursive: true });
    await writeFile(join(staleSourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await mkdir(staleBaselineDir, { recursive: true });
    await writeFile(join(staleBaselineDir, 'stale.json'), '{"stale":true}', 'utf-8');
    await writeFile(
      join(staleBaselineDir, '.aamf-baseline-manifest.json'),
      JSON.stringify({
        version: 1,
        sourceRoot: '/some/other/source/root',
        capturedAt: new Date().toISOString(),
        files: { 'stale.json': createHash('sha256').update('{"stale":true}').digest('hex') },
        manifestHash: 'mismatch',
      }),
      'utf-8',
    );

    const staleSpec = parseMigrationSpec({
      projectName: 'stage0-stale-demo',
      source: { path: staleSourceDir, language: 'c' },
      target: { outputPath: staleTargetDir, language: 'rust' },
      oracle: {
        captureCommand: `${JSON.stringify(process.execPath)} -e "require('node:fs').writeFileSync(require('node:path').join(process.env.AAMF_ORACLE_DIR, 'fresh.json'), '{\\"fresh\\":true}')"`,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir: staleStateDir, confinement: { enabled: false } },
    });

    const rtStale = new AamfRuntime(staleSpec, {
      runId: 'run-baseline-stale',
      sourceIndexService: createFakeSourceIndex(staleSourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: nodeArchitectBackend,
    });
    const staleRes = await rtStale.run({ until: 'plan' });
    expect(staleRes.status).toBe('stopped');
    const refreshedManifest = JSON.parse(await readFile(join(staleBaselineDir, '.aamf-baseline-manifest.json'), 'utf-8')) as {
      sourceRoot: string;
      files: Record<string, string>;
    };
    expect(refreshedManifest.sourceRoot).toBe(resolve(staleSourceDir));
    expect(Object.keys(refreshedManifest.files)).toEqual(['fresh.json']);
  });

  it('Stage 3 task retries preserve candidate worktree files in-place and enforce Frozen Queue F_0 on task-audit re-audits', async () => {
    const root = await makeTempDir('stage3-task-retry-f0');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage3-task-f0-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build', unitTest: 'mock-test' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 2 },
    });

    let implAttempt = 0;
    let attempt2SawPriorFile = false;
    let attempt2PromptHadPriorNotice = false;
    let taskAuditCalls = 0;
    let reauditSawFrozenQueue = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-retry-f0',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          implAttempt += 1;
          const filePath = join(req.cwd, 'crates/core/src/core.rs');
          if (implAttempt === 1) {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// ATTEMPT_1_MARKER\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          } else {
            const existing = await readFile(filePath, 'utf-8').catch(() => '');
            attempt2SawPriorFile = existing.includes('ATTEMPT_1_MARKER');
            attempt2PromptHadPriorNotice = req.prompt.includes('Prior Attempt Materialized');
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `${existing.replace('x }', 'x + 1 }')}`);
          }
          return {
            json: {
              status: 'completed',
              summary: `impl attempt ${implAttempt}`,
              taskId: req.taskId,
              implementedFiles: ['crates/core/src/core.rs'],
              testFiles: ['crates/core/src/core.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            taskAuditCalls += 1;
            if (taskAuditCalls === 1) {
              return {
                json: {
                  status: 'completed',
                  summary: 'initial task audit found 1 parity bug',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                  findings: [
                    {
                      id: 'parity:crates/core/src/core.rs:core_fn',
                      severity: 'critical',
                      category: 'parity',
                      message: 'core_fn must return x + 1',
                      filePath: 'crates/core/src/core.rs',
                      repairPaths: ['crates/core/src/core.rs'],
                    },
                  ],
                },
              };
            }
            reauditSawFrozenQueue = req.prompt.includes('Prior Task Audit Findings (Frozen Queue F_0)');
            // F_0 finding is resolved, but auditor tries to move goalposts with an unlinked brand-new finding
            return {
              json: {
                status: 'completed',
                summary: 'F_0 fixed, attempting unlinked new finding',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:brand_new_unlinked',
                    severity: 'critical',
                    category: 'parity',
                    message: 'Unlinked brand-new nitpick not in F_0 and with no causedByChange',
                    filePath: 'crates/core/src/core.rs',
                    repairPaths: ['crates/core/src/core.rs'],
                  },
                ],
              },
            };
          }
          // Unit gate audit
          return {
            json: {
              status: 'completed',
              summary: 'unit audit ok',
              outputFiles: [],
              passed: true,
              coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
              findings: [],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    expect(implAttempt).toBe(2);
    expect(attempt2SawPriorFile).toBe(true);
    expect(attempt2PromptHadPriorNotice).toBe(true);
    expect(taskAuditCalls).toBe(2);
    expect(reauditSawFrozenQueue).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.status).toBe('certified');
  });

  it('createLanguageExcludeMatcher ignores OS metadata files (.DS_Store, Thumbs.db, ._*) without excluding normal files', () => {
    const matcher = createLanguageExcludeMatcher(resolveTargetLanguagePack('rust'));
    expect(matcher('.DS_Store', false)).toBe(true);
    expect(matcher('crates/core/.DS_Store', false)).toBe(true);
    expect(matcher('crates/core/._lib.rs', false)).toBe(true);
    expect(matcher('Thumbs.db', false)).toBe(true);
    expect(matcher('Desktop.ini', false)).toBe(true);
    expect(matcher('crates/core/src/lib.rs', false)).toBe(false);
    expect(matcher('.gitignore', false)).toBe(false);
  });

  it('applyDeclarativeWiring normalizes nested Rust module paths and syncRustModuleTree skips pub use ... as aliases', async () => {
    const root = await makeTempDir('rust-nested-wiring-and-alias');
    await writeTargetFile(root, 'crates/syntax/Cargo.toml', '[package]\nname = "syntax"\nversion = "0.1.0"\nedition = "2021"\n');
    await writeTargetFile(root, 'crates/syntax/src/lib.rs', 'pub mod existing;\n');
    await writeTargetFile(root, 'crates/syntax/src/parse/part_01.rs', 'pub fn parse() {}\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3/mod.rs', 'pub use crate::fts3_eval as part_02;\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3/part_02.rs', 'pub fn unused() {}\n');
    await writeTargetFile(root, 'crates/syntax/src/fts3_eval.rs', 'pub fn eval() {}\n');

    await applyDeclarativeWiring(
      root,
      { modules: ['parse::part_01', 'fts3/part_02.rs', 'crate::fts3_eval', 'lib'] },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/syntax',
    );
    const libAfterWiring = await readFile(join(root, 'crates/syntax/src/lib.rs'), 'utf-8');
    expect(libAfterWiring).toContain('pub mod parse;');
    expect(libAfterWiring).toContain('pub mod fts3;');
    expect(libAfterWiring).toContain('pub mod fts3_eval;');
    expect(libAfterWiring).not.toContain('::');
    expect(libAfterWiring).not.toContain('pub mod lib;');

    await syncRustModuleTree(root);
    const fts3Mod = await readFile(join(root, 'crates/syntax/src/fts3/mod.rs'), 'utf-8');
    expect(fts3Mod).not.toContain('pub mod part_02;');
    const parseMod = await readFile(join(root, 'crates/syntax/src/parse/mod.rs'), 'utf-8');
    expect(parseMod).toContain('pub mod part_01;');

    // Empty and invalid module names are safely ignored
    await applyDeclarativeWiring(
      root,
      { modules: ['', '   ', 'invalid module name', 'crate::'] },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/syntax',
    );
    const libUnchanged = await readFile(join(root, 'crates/syntax/src/lib.rs'), 'utf-8');
    expect(libUnchanged).toBe(libAfterWiring);
  });

  it('API evolution restores auto-generated Cargo.lock during both maintainer and co-evolution paths', async () => {
    const root = await makeTempDir('api-evo-cargo-lock');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/dep.c'), 'int dep_fn(int x) { return core_fn(x); }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'api-evo-lockfile-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    let appAttempts = 0;
    let depCoEvolved = false;
    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-api-evo-lockfile',
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn' },
        { path: 'src/dep.c', symbol: 'dep_fn', calls: ['core_fn'] },
        { path: 'src/app.c', symbol: 'app_fn', calls: ['core_fn'] },
      ]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '3 units',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'dep', name: 'Dep', targetPath: 'crates/dep', sourceFiles: ['src/dep.c'], dependsOn: ['core'] },
                  { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core', 'dep'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            if (req.unitId === 'dep') {
              await writeTargetFile(req.cwd, 'crates/dep/src/dep.rs', '// DEP_V1\npub fn dep_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'dep', taskId: req.taskId, implementedFiles: ['crates/dep/src/dep.rs'], testFiles: ['crates/dep/src/dep.rs'], dischargedPlaceholders: [] } };
            }
            appAttempts += 1;
            if (appAttempts === 1) {
              return {
                json: {
                  status: 'needs-review',
                  summary: 'need v2 core_fn',
                  taskId: req.taskId,
                  implementedFiles: [],
                  testFiles: [],
                  dischargedPlaceholders: [],
                  apiChangeRequest: { targetUnit: 'core', kind: 'breaking', reason: 'update core_fn signature', proposedApi: 'pub fn core_fn(x: i32, y: i32) -> i32' },
                },
              };
            }
            await writeTargetFile(req.cwd, 'crates/app/src/app.rs', 'pub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'app', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
          }
          if (req.role === 'resolver' && req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'Cargo.lock', '# auto-generated by cargo\nversion = 4\n');
            if (req.prompt.includes('Co-Evolution') || req.prompt.includes('broken')) {
              depCoEvolved = true;
              await writeTargetFile(req.cwd, 'crates/dep/src/dep.rs', '// DEP_V2\npub fn dep_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'co-evolved dep', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/dep/src/dep.rs'] } };
            }
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V2\npub fn core_fn(x: i32, _y: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'updated core', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId!;
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${uid}.rs`], checkedSymbols: [`${uid}_fn`] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (execReq.command.includes('mock-build -p dep') || execReq.command.includes('mock-test -p dep')) {
            const coreTxt = await readFile(join(execReq.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
            const depTxt = await readFile(join(execReq.cwd, 'crates/dep/src/dep.rs'), 'utf-8').catch(() => '');
            if (coreTxt.includes('CORE_V2') && depTxt.includes('DEP_V1')) {
              return { exitCode: 1, stdout: '', stderr: 'error[E0061]: core_fn takes 2 arguments', durationMs: 2, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(depCoEvolved).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'core')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'dep')?.unitVersion).toBe(2);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'app')?.status).toBe('certified');
  });

  it('Wide-Unit Step B temporarily wires leaf modules for build/test/audit and restores pure leaf tree before retries and merge', async () => {
    const root = await makeTempDir('wide-unit-temp-leaf-wiring');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    for (const f of ['m1', 'm2', 'm3']) {
      await writeFile(join(sourceDir, `src/${f}.c`), `int ${f}_fn(int x) { return x; }\n`);
    }

    const spec = parseMigrationSpec({
      projectName: 'wide-leaf-temp-wiring-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: {
        stateDir,
        coalesceSmallTasks: false,
        wideUnit: { minParallelWidth: 3, minEstimatedLines: 1000 },
        confinement: { enabled: false },
      },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 2 },
    });

    let m1AuditCalls = 0;
    let m1BuildSawWiredLib = false;
    let m1AuditSawTempWiringAndNotice = false;
    let m1Attempt2SawCleanLib = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-wide-temp-wiring',
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/m1.c', symbol: 'm1_fn', lines: 500 },
        { path: 'src/m2.c', symbol: 'm2_fn', lines: 500 },
        { path: 'src/m3.c', symbol: 'm3_fn', lines: 500 },
      ]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '1 wide unit',
                outputFiles: [],
                units: [
                  { id: 'wide', name: 'Wide', targetPath: 'crates/wide', sourceFiles: ['src/m1.c', 'src/m2.c', 'src/m3.c'], dependsOn: [] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.taskId?.startsWith('spine:')) {
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', 'pub mod spine;\n');
              return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/spine.rs', 'crates/wide/src/lib.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (req.taskId?.startsWith('integrate:')) {
              return { json: { status: 'completed', summary: 'integrate', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
            }
            const idx = Number(req.taskId?.slice(-2) ?? '1');
            const stem = `m${idx}`;
            const rel = `crates/wide/src/${stem}.rs`;
            if (stem === 'm1' && req.attempt === 2) {
              const lib = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8');
              const checkLedger = new RunLedger(join(stateDir, 'run.db'));
              const checkRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-wide-temp-wiring' });
              let pinnedLib = '';
              try {
                const latest = req.taskId ? checkLedger.getLatestAttempt(req.taskId, 1) ?? checkLedger.getLatestAttempt(req.taskId, 0) : undefined;
                if (latest?.authoredTree) {
                  const entries = await checkRepo.readTreeEntries(latest.authoredTree);
                  const entry = entries.get('crates/wide/src/lib.rs');
                  if (entry) pinnedLib = await checkRepo.readBlob(entry.oid);
                }
              } finally {
                checkLedger.close();
              }
              // Worktree is pre-wired for the implementer on retry, while the persisted pure leaf tree stayed clean
              m1Attempt2SawCleanLib = lib.includes('pub mod m1;') && pinnedLib.length > 0 && !pinnedLib.includes('pub mod m1;');
            }
            await writeTargetFile(req.cwd, rel, `pub fn ${stem}_fn(x: i32) -> i32 { x + ${req.attempt} }\n#[test] fn t() {}\n`);
            return {
              json: {
                status: 'completed',
                summary: stem,
                taskId: req.taskId,
                implementedFiles: [rel],
                testFiles: [rel],
                dischargedPlaceholders: [],
                wiringDelta: { modules: [stem] },
              },
            };
          }
          if (req.role === 'auditor') {
            if (req.taskId?.endsWith('t01')) {
              m1AuditCalls += 1;
              const lib = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8');
              if (lib.includes('pub mod m1;') && req.prompt.includes('Wide-Unit Leaf Wiring')) {
                m1AuditSawTempWiringAndNotice = true;
              }
              if (m1AuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: 'retry once',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] },
                    findings: [{ id: 'parity:crates/wide/src/m1.rs:m1_fn', severity: 'major', category: 'parity', message: 'fix m1', filePath: 'crates/wide/src/m1.rs', repairPaths: ['crates/wide/src/m1.rs'] }],
                  },
                };
              }
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/m1.rs'], checkedSymbols: ['m1_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (execReq.command.includes('mock-build')) {
            const m1Exists = await readFile(join(execReq.cwd, 'crates/wide/src/m1.rs'), 'utf-8').then(() => true, () => false);
            if (m1Exists) {
              const lib = await readFile(join(execReq.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (lib.includes('pub mod m1;')) {
                m1BuildSawWiredLib = true;
              }
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:wide' });
    expect(res.status).toBe('stopped');
    expect(m1BuildSawWiredLib).toBe(true);
    expect(m1AuditSawTempWiringAndNotice).toBe(true);
    expect(m1Attempt2SawCleanLib).toBe(true);
    expect(res.stage3?.certifiedUnits.find((c) => c.unitId === 'wide')?.status).toBe('certified');
  });

  it('Resumed task hydration snapshots onto fresh checkpointTreeOid so retry rollback never deletes newer sibling units', async () => {
    const root = await makeTempDir('hydrate-fresh-checkpoint');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/a.c'), 'int a_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/b.c'), 'int b_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'hydrate-fresh-base-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'risk-gated', sampleRate: 0, maxTaskRetries: 2 },
    });

    const sourceIndexService = createFakeSourceIndex(sourceDir, [
      { path: 'src/a.c', symbol: 'a_fn' },
      { path: 'src/b.c', symbol: 'b_fn' },
    ]);

    // Run 1: unit `b` fails and pins its authoredTree BEFORE unit `a` finishes certifying onto integration
    let bShouldFailBuild = true;
    const rt1 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-hydrate-fresh-base',
      sourceIndexService,
      backend: new MockAdapter(),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2 parallel units',
                outputFiles: [],
                units: [
                  { id: 'ua', name: 'Unit A', targetPath: 'crates/ua', sourceFiles: ['src/a.c'], dependsOn: [] },
                  { id: 'ub', name: 'Unit B', targetPath: 'crates/ub', sourceFiles: ['src/b.c'], dependsOn: [] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            const uid = req.unitId!;
            const stem = uid === 'ua' ? 'a' : 'b';
            if (uid === 'ua') {
              await new Promise((r) => setTimeout(r, 80));
            }
            await writeTargetFile(req.cwd, `crates/${uid}/src/${stem}.rs`, `// ${uid.toUpperCase()}_RUN1\npub fn ${stem}_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
            return { json: { status: 'completed', summary: uid, taskId: req.taskId, implementedFiles: [`crates/${uid}/src/${stem}.rs`], testFiles: [`crates/${uid}/src/${stem}.rs`], dischargedPlaceholders: [] } };
          }
          if (req.role === 'auditor') {
            const uid = req.unitId!;
            const stem = uid === 'ua' ? 'a' : 'b';
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${stem}.rs`], checkedSymbols: [`${stem}_fn`] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (execReq) => {
          if (bShouldFailBuild && execReq.command.includes('mock-build -p ub')) {
            return { exitCode: 1, stdout: '', stderr: 'simulated ub build failure', durationMs: 2, timedOut: false };
          }
          return undefined;
        },
      ),
    });

    await expect(rt1.run({ until: 'verified' })).rejects.toThrow();

    // Run 2 (resume): `ua` is already certified on integration; `ub` hydrates its stale pre-ua attempt tree.
    // On attempt 1, `ub` submits a rejected apiChangeRequest triggering rollback to lastValidAttemptTreeOid.
    // Attempt 2 MUST still see `crates/ua/src/a.rs` intact and succeed without pathViolation!
    bShouldFailBuild = false;
    let ubResumeAttempts = 0;
    let ubAttempt2SawUaFile = false;
    const rt2 = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-hydrate-fresh-base',
      sourceIndexService,
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'implementer' && req.unitId === 'ub') {
          ubResumeAttempts += 1;
          if (ubResumeAttempts === 1) {
            return {
              json: {
                status: 'needs-review',
                summary: 'invalid downstream api change request',
                taskId: req.taskId,
                implementedFiles: [],
                testFiles: [],
                dischargedPlaceholders: [],
                apiChangeRequest: { targetUnit: 'ua', kind: 'additive', reason: 'not an ancestor', proposedApi: 'pub fn x()' },
              },
            };
          }
          ubAttempt2SawUaFile = await readFile(join(req.cwd, 'crates/ua/src/a.rs'), 'utf-8').then(() => true, () => false);
          await writeTargetFile(req.cwd, 'crates/ub/src/b.rs', '// UB_FIXED\npub fn b_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
          return { json: { status: 'completed', summary: 'ub fixed', taskId: req.taskId, implementedFiles: ['crates/ub/src/b.rs'], testFiles: ['crates/ub/src/b.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          const uid = req.unitId!;
          const stem = uid === 'ua' ? 'a' : 'b';
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${uid}/src/${stem}.rs`], checkedSymbols: [`${stem}_fn`] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const resumed = await rt2.resume({ until: 'verified' });
    expect(resumed.status).toBe('stopped');
    expect(ubResumeAttempts).toBe(2);
    expect(ubAttempt2SawUaFile).toBe(true);
  });

  it('Task-level audit bounds contested LLM findings at maxAuditRounds when deterministic gates pass and retires task-deferred debt once Unit Gate certifies', async () => {
    const root = await makeTempDir('task-audit-bound-defer');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'task-audit-bound-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 4, maxAuditRounds: 1 },
    });

    let implCalls = 0;
    let taskAuditCalls = 0;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-task-audit-bound',
      sourceIndexService: createFakeSourceIndex(sourceDir, [{ path: 'src/core.c', symbol: 'core_fn' }]),
      backend: new MockAdapter(),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '1 unit',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          implCalls += 1;
          await writeTargetFile(req.cwd, 'crates/core/src/core.rs', `// att ${implCalls}\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.taskId) {
            taskAuditCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: 'contested obscure edge case',
                outputFiles: [],
                passed: false,
                coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] },
                findings: [
                  {
                    id: 'parity:crates/core/src/core.rs:obscure_edge',
                    severity: 'critical',
                    category: 'parity',
                    message: 'Contested static edge case',
                    filePath: 'crates/core/src/core.rs',
                    repairPaths: ['crates/core/src/core.rs'],
                    ...(taskAuditCalls > 1 ? { causedByChange: 'crates/core/src/core.rs' } : {}),
                  },
                ],
              },
            };
          }
          // Unit gate passes
          return { json: { status: 'completed', summary: 'unit ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });

    const res = await rt.run({ until: 'unit:core' });
    expect(res.status).toBe('stopped');
    // Bounded at Sweep 1 + maxAuditRounds (1) = 2 attempts, NOT exhausting all 5 attempts!
    expect(implCalls).toBe(2);
    expect(taskAuditCalls).toBe(2);

    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const debt = ledger.listObligations({ unitId: 'core' }).filter((o) => o.kind === 'audit-debt');
      expect(debt.length).toBeGreaterThanOrEqual(1);
      // Clean Unit Gate certification discharges the task-deferred audit-debt so Stage 4 closure stays clean
      expect(debt.every((o) => o.status === 'discharged')).toBe(true);
    } finally {
      ledger.close();
    }
  });

  it('Resume-time WIP health-check/repair handles both liveTip !== forkCommit and already-rebased broken liveTip === forkCommit without leaking temp wiring', async () => {
    const runResumeCase = async (opts: {
      readonly label: string;
      readonly advanceTipBeforeResume: boolean;
      readonly failRepair?: boolean;
    }) => {
      const root = await makeTempDir(`resume-wip-${opts.label}`);
      const sourceDir = join(root, 'source');
      const targetDir = join(root, 'target');
      const stateDir = join(root, 'state');
      await mkdir(join(sourceDir, 'src'), { recursive: true });
      await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
      for (const f of ['a', 'b', 'c']) {
        await writeFile(join(sourceDir, `src/${f}.c`), `int fn_${f}(int x) { return core_fn(x); }\n`);
      }

      const spec = parseMigrationSpec({
        projectName: `resume-wip-${opts.label}`,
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
        { path: 'src/core.c', symbol: 'core_fn', lines: 50 },
        { path: 'src/a.c', symbol: 'fn_a', lines: 400, calls: ['core_fn'] },
        { path: 'src/b.c', symbol: 'fn_b', lines: 400, calls: ['core_fn'] },
        { path: 'src/c.c', symbol: 'fn_c', lines: 400, calls: ['core_fn'] },
      ]);

      // Run 1: certify `core`, complete spine + leaf `a` in `wide` (saving Wide-Unit WIP), then crash on leaf `b`!
      const rt1 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-rw-${opts.label}`,
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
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
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', '// CORE_V1\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            if (req.taskId === 'spine:wide') {
              await writeTargetFile(req.cwd, 'crates/wide/src/lib.rs', '// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');
              await writeTargetFile(req.cwd, 'crates/wide/src/spine.rs', 'pub struct Spine;\n');
              return { json: { status: 'completed', summary: 'spine', taskId: req.taskId, implementedFiles: ['crates/wide/src/lib.rs', 'crates/wide/src/spine.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (req.prompt.includes('src/a.c')) {
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_NEEDS_REPAIR\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return {
                json: {
                  status: 'completed',
                  summary: 'leaf a',
                  taskId: req.taskId,
                  implementedFiles: ['crates/wide/src/a.rs'],
                  testFiles: ['crates/wide/src/a.rs'],
                  dischargedPlaceholders: [],
                  wiringDelta: { modules: ['a'] },
                },
              };
            }
            // Crash on leaf b so wide stops with a durable WIP ref!
            return { fail: 'simulated crash on leaf b' };
          }
          if (req.role === 'auditor') {
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/core/src/core.rs'], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        }),
      });
      await expect(rt1.run({ until: 'unit:wide' })).rejects.toThrow();

      // Inspect saved WIP and optionally advance integration tip (core -> v2) to test liveTip !== forkCommit!
      const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: `run-rw-${opts.label}` });
      const ledger = new RunLedger(join(stateDir, 'run.db'));
      const runMeta = ledger.getRunMeta()!;
      const savedWipBefore = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
      expect(savedWipBefore).toBeDefined();
      const origForkCommit = savedWipBefore!.state.forkCommit;

      let advancedTipCommit = origForkCommit;
      if (opts.advanceTipBeforeResume) {
        const gitDir = await gitRepo.getGitDir();
        const pool = fakeWs.createWorktreePool({ gitDir, stateDir, runId: `run-rw-${opts.label}` });
        const tip = await gitRepo.getTipCommit();
        const l = await pool.acquire(tip);
        await writeTargetFile(l.path, 'crates/core/src/core.rs', '// CORE_V2_ON_INTEGRATION\npub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
        const nextTree = await gitRepo.writeTreeFromDir(l.path, createLanguageExcludeMatcher(resolveTargetLanguagePack('rust')));
        await l.release();
        const promoted = await gitRepo.promote(ledger, {
          generation: runMeta.generation,
          planHash: runMeta.planHash,
          kind: 'api-evolution',
          unitId: 'core',
          expectedParentCommit: tip,
          resultTreeOid: nextTree,
        });
        await gitRepo.updateUnitRef('core', promoted.commitOid, 2);
        advancedTipCommit = promoted.commitOid;
      }
      ledger.close();

      // Run 2 (resume): wide WIP fails build until repaired; inspect saved WIP right after repair (before Step B leaf b runs)!
      let repairResolverCalls = 0;
      let repairSawTempWiring = false;
      let repairSawChangelog = false;
      let wipAfterRepairLib = '';
      let wipAfterRepairLeafA = '';
      let wipAfterRepairForkCommit = '';

      const rt2 = new AamfRuntime(spec, {
        ...fakeWs.runtimeOptions,
        runId: `run-rw-${opts.label}`,
        backend: new MockAdapter(),
        sourceIndexService,
        sandbox: createMockSandbox(
          async (req) => {
            if (req.role === 'resolver') {
              repairResolverCalls += 1;
              const libContent = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              if (libContent.includes('pub mod a;')) repairSawTempWiring = true;
              if (req.prompt.includes('CORE_V2_ON_INTEGRATION')) repairSawChangelog = true;
              if (opts.failRepair) {
                return { json: { status: 'completed', summary: 'unfixed', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: [] } };
              }
              await writeTargetFile(req.cwd, 'crates/wide/src/a.rs', '// LEAF_A_REPAIRED\npub fn fn_a(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'repaired a', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/wide/src/a.rs'] } };
            }
            if (req.role === 'implementer') {
              // Capture the persisted unit-wip BEFORE leaf b merges so we prove zero temp-wiring leakage!
              if (!wipAfterRepairLib && req.prompt.includes('src/b.c')) {
                const wipNow = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
                if (wipNow) {
                  const entries = await gitRepo.readTreeEntries(wipNow.treeOid);
                  wipAfterRepairLib = await gitRepo.readBlob(entries.get('crates/wide/src/lib.rs')!.oid);
                  wipAfterRepairLeafA = await gitRepo.readBlob(entries.get('crates/wide/src/a.rs')!.oid);
                  wipAfterRepairForkCommit = wipNow.state.forkCommit;
                }
              }
              if (req.taskId === 'integrate:wide') {
                return { json: { status: 'completed', summary: 'integrated', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
              }
              const stem = req.prompt.includes('src/b.c') ? 'b' : 'c';
              const rel = `crates/wide/src/${stem}.rs`;
              await writeTargetFile(req.cwd, rel, `pub fn fn_${stem}(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
              return { json: { status: 'completed', summary: stem, taskId: req.taskId, implementedFiles: [rel], testFiles: [rel], dischargedPlaceholders: [] } };
            }
            if (req.role === 'auditor') {
              return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: ['crates/wide/src/lib.rs'], checkedSymbols: ['fn_a', 'fn_b', 'fn_c'] }, findings: [] } };
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
          },
          async (req) => {
            if (req.command.includes('mock-unit-build -p wide')) {
              const libRs = await readFile(join(req.cwd, 'crates/wide/src/lib.rs'), 'utf-8').catch(() => '');
              const aRs = await readFile(join(req.cwd, 'crates/wide/src/a.rs'), 'utf-8').catch(() => '');
              if (aRs.includes('LEAF_A_NEEDS_REPAIR')) {
                if (!libRs.includes('pub mod a;')) {
                  return { exitCode: 1, stdout: '', stderr: 'missing temp wiring for a', durationMs: 1, timedOut: false };
                }
                return { exitCode: 1, stdout: '', stderr: 'error[E0308]: leaf a broken against upstream', durationMs: 1, timedOut: false };
              }
            }
            return undefined;
          },
        ),
      });

      if (opts.failRepair) {
        await expect(rt2.resume({ until: 'unit:wide' })).rejects.toThrow(/WIP health repair failed/);
        const wipStillOld = await gitRepo.loadUnitWip('wide', { generation: runMeta.generation, planHash: runMeta.planHash });
        return {
          repairResolverCalls,
          wipForkAfterFail: wipStillOld!.state.forkCommit,
          origForkCommit,
          advancedTipCommit,
        };
      }

      const res2 = await rt2.resume({ until: 'unit:wide' });
      expect(res2.status).toBe('stopped');
      return {
        repairResolverCalls,
        repairSawTempWiring,
        repairSawChangelog,
        wipAfterRepairLib,
        wipAfterRepairLeafA,
        wipAfterRepairForkCommit,
        origForkCommit,
        advancedTipCommit,
      };
    };

    // Case 1: liveTip !== forkCommit (upstream evolved while paused)
    const rebasedRepair = await runResumeCase({ label: 'tip-advanced', advanceTipBeforeResume: true });
    expect(rebasedRepair.repairResolverCalls).toBe(1);
    expect(rebasedRepair.repairSawTempWiring).toBe(true);
    expect(rebasedRepair.repairSawChangelog).toBe(true);
    expect(rebasedRepair.wipAfterRepairForkCommit).toBe(rebasedRepair.advancedTipCommit);
    expect(rebasedRepair.wipAfterRepairLeafA).toContain('LEAF_A_REPAIRED');
    // Zero temp-wiring leakage into persisted unit-wip!
    expect(rebasedRepair.wipAfterRepairLib).toBe('// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');

    // Case 2: already-rebased broken WIP (liveTip === forkCommit)
    const sameTipRepair = await runResumeCase({ label: 'same-tip', advanceTipBeforeResume: false });
    expect(sameTipRepair.repairResolverCalls).toBe(1);
    expect(sameTipRepair.repairSawTempWiring).toBe(true);
    expect(sameTipRepair.wipAfterRepairLeafA).toContain('LEAF_A_REPAIRED');
    expect(sameTipRepair.wipAfterRepairLib).toBe('// PURE_UNWIRED_WIDE_ROOT\npub mod spine;\n');

    // Case 3: fail-closed when repair exhausts 2 rounds (unit-wip forkCommit is NOT advanced!)
    const failedRepair = await runResumeCase({ label: 'fail-closed', advanceTipBeforeResume: true, failRepair: true });
    expect(failedRepair.repairResolverCalls).toBe(2);
    expect(failedRepair.wipForkAfterFail).toBe(failedRepair.origForkCommit);
  });

  it('rebasedOnAuditorRequest preserves multi-attempt candidate edits, keeps pre-task checkpointTreeOid, forwards changelogDiff, does not burn attempt/audit budget, and surfaces rejected auditor apiChangeRequest', async () => {
    const root = await makeTempDir('auditor-rebase-preserve');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/app.c'), 'int app_fn(int x) { return core_fn(x); }\n');

    const spec = parseMigrationSpec({
      projectName: 'auditor-rebase-demo',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', test: 'mock-test', unitBuild: 'mock-build -p {unit}', unitTest: 'mock-test -p {unit}' },
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
      // Tight budget (maxTaskRetries: 1 => maxAttempts = 2) so burning an attempt on auditor apiChangeRequest would fail!
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 1, maxAuditRounds: 1 },
    });

    let appImplCalls = 0;
    let appTaskAuditCalls = 0;
    let attempt3SawPriorFiles = false;
    let attempt3SawChangelog = false;
    let attempt3SawPriorSection = false;
    let attempt4SawRejectedNote = false;

    const rt = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-auditor-preserve',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 40 },
        { path: 'src/app.c', symbol: 'app_fn', lines: 40, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(
        async (req) => {
          if (req.role === 'architect') {
            return {
              json: {
                status: 'completed',
                summary: '2 units',
                outputFiles: [],
                units: [
                  { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                  { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
                ],
                patterns: '# Patterns',
                boundaryContracts: [],
                ownershipSketch: {},
                risks: [],
              },
            };
          }
          if (req.role === 'implementer') {
            if (req.unitId === 'core') {
              await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
            }
            appImplCalls += 1;
            if (appImplCalls === 1) {
              // Attempt 1 writes helper.rs + app.rs and fails build -> establishes multi-attempt edits
              await writeTargetFile(req.cwd, 'crates/app/src/helper.rs', '// PRESERVED_HELPER_V1\npub fn h() -> i32 { 1 }\n');
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// BUILD_FAIL_ATT1\npub fn app_fn(x: i32) -> i32 { x }\n');
              return { json: { status: 'completed', summary: 'att1', taskId: req.taskId, implementedFiles: ['crates/app/src/helper.rs', 'crates/app/src/app.rs'], testFiles: [], dischargedPlaceholders: [] } };
            }
            if (appImplCalls === 2) {
              // Attempt 2 fixes build (leaves helper.rs untouched); passes build, fails audit with merged apiChangeRequest on core!
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// ATT2_NEEDS_CORE_EXT\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'att2', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
            }
            if (appImplCalls === 3) {
              // Attempt 3 MUST still have helper.rs + app.rs materialized, receive core's changelogDiff, and NOT be out of budget!
              const helperTxt = await readFile(join(req.cwd, 'crates/app/src/helper.rs'), 'utf-8').catch(() => '');
              const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8').catch(() => '');
              const coreTxt = await readFile(join(req.cwd, 'crates/core/src/core.rs'), 'utf-8').catch(() => '');
              if (helperTxt.includes('PRESERVED_HELPER_V1') && appTxt.includes('ATT2_NEEDS_CORE_EXT') && coreTxt.includes('core_ext')) {
                attempt3SawPriorFiles = true;
              }
              if (req.prompt.includes('core_ext')) attempt3SawChangelog = true;
              if (req.prompt.includes('Prior Attempt Materialized')) attempt3SawPriorSection = true;
              // Modify app.rs ONLY — helper.rs must STILL be in final merged tree (proves checkpointTreeOid stayed pre-task base!)
              await writeTargetFile(req.cwd, 'crates/app/src/app.rs', '// ATT3_USES_CORE_EXT\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
              return { json: { status: 'completed', summary: 'att3', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
            }
            return { json: { status: 'completed', summary: 'extra', taskId: req.taskId, implementedFiles: [], testFiles: [], dischargedPlaceholders: [] } };
          }
          if (req.role === 'resolver' && req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\npub fn core_ext() -> i32 { 42 }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'added core_ext', resolvedFindingIds: [], unresolvedFindingIds: [], modifiedFiles: ['crates/core/src/core.rs'] } };
          }
          if (req.role === 'auditor') {
            if (req.unitId === 'app' && req.taskId) {
              appTaskAuditCalls += 1;
              if (appTaskAuditCalls === 1) {
                return {
                  json: {
                    status: 'completed',
                    summary: 'needs core_ext',
                    outputFiles: [],
                    passed: false,
                    coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                    findings: [{ id: 'parity:app:needs-core-ext', severity: 'major', category: 'parity', message: 'Use core_ext', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                    apiChangeRequest: {
                      targetUnit: 'core',
                      kind: 'additive',
                      reason: 'app needs core_ext',
                      proposedApi: 'pub fn core_ext() -> i32',
                    },
                  },
                };
              }
              // Second task-audit passes (proving taskAuditFailures wasn't incremented and re-audit saw clean diff!)
              return {
                json: {
                  status: 'completed',
                  summary: 'resolved',
                  outputFiles: [],
                  passed: true,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [],
                },
              };
            }
            return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] } };
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
        },
        async (req) => {
          if (req.command.includes('mock-build -p app')) {
            const appTxt = await readFile(join(req.cwd, 'crates/app/src/app.rs'), 'utf-8').catch(() => '');
            if (appTxt.includes('BUILD_FAIL_ATT1')) {
              return { exitCode: 1, stdout: '', stderr: 'compile error on attempt 1', durationMs: 1, timedOut: false };
            }
          }
          return undefined;
        },
      ),
    });

    const res = await rt.run({ until: 'unit:app' });
    expect(res.status).toBe('stopped');
    expect(appImplCalls).toBe(3);
    expect(appTaskAuditCalls).toBe(2);
    expect(attempt3SawPriorFiles).toBe(true);
    expect(attempt3SawChangelog).toBe(true);
    expect(attempt3SawPriorSection).toBe(true);
    const appCert = res.stage3?.certifiedUnits.find((c) => c.unitId === 'app');
    const gitRepo = fakeWs.createGitRepo({ targetRoot: targetDir, stateDir, runId: 'run-auditor-preserve' });
    const appEntries = await gitRepo.readTreeEntries(appCert!.treeOid);
    // helper.rs from attempt 1 MUST be present in the merged tree!
    expect(appEntries.has('crates/app/src/helper.rs')).toBe(true);
    expect(await gitRepo.readBlob(appEntries.get('crates/app/src/helper.rs')!.oid)).toContain('PRESERVED_HELPER_V1');
    expect(await gitRepo.readBlob(appEntries.get('crates/app/src/app.rs')!.oid)).toContain('ATT3_USES_CORE_EXT');

    // Now also verify rejected auditor apiChangeRequest surfaces rejection reason in implementer diagnostics!
    const rejRoot = await makeTempDir('auditor-rebase-rejected');
    const rejTarget = join(rejRoot, 'target');
    const rejState = join(rejRoot, 'state');
    const rejSpec = parseMigrationSpec({
      ...spec,
      target: { ...spec.target, outputPath: rejTarget },
      pipeline: { ...spec.pipeline, stateDir: rejState },
      verification: { auditMode: 'every-task', sampleRate: 1, maxTaskRetries: 2, maxAuditRounds: 2 },
    });
    let rejAppImplCalls = 0;
    let rejAppAuditCalls = 0;
    const rtRej = new AamfRuntime(rejSpec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-auditor-rejected',
      backend: new MockAdapter(),
      sourceIndexService: createFakeSourceIndex(sourceDir, [
        { path: 'src/core.c', symbol: 'core_fn', lines: 40 },
        { path: 'src/app.c', symbol: 'app_fn', lines: 40, calls: ['core_fn'] },
      ]),
      sandbox: createMockSandbox(async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '2 units',
              outputFiles: [],
              units: [
                { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
                { id: 'app', name: 'App', targetPath: 'crates/app', sourceFiles: ['src/app.c'], dependsOn: ['core'] },
              ],
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
              risks: [],
            },
          };
        }
        if (req.role === 'implementer') {
          if (req.unitId === 'core') {
            await writeTargetFile(req.cwd, 'crates/core/src/core.rs', 'pub fn core_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n');
            return { json: { status: 'completed', summary: 'core', taskId: req.taskId, implementedFiles: ['crates/core/src/core.rs'], testFiles: ['crates/core/src/core.rs'], dischargedPlaceholders: [] } };
          }
          rejAppImplCalls += 1;
          if (rejAppImplCalls === 2 && req.prompt.includes('Auditor API change request for "nonexistent" rejected')) {
            attempt4SawRejectedNote = true;
          }
          await writeTargetFile(req.cwd, 'crates/app/src/app.rs', `// ATT_${rejAppImplCalls}\npub fn app_fn(x: i32) -> i32 { x }\n#[test] fn t() {}\n`);
          return { json: { status: 'completed', summary: 'app', taskId: req.taskId, implementedFiles: ['crates/app/src/app.rs'], testFiles: ['crates/app/src/app.rs'], dischargedPlaceholders: [] } };
        }
        if (req.role === 'auditor') {
          if (req.unitId === 'app' && req.taskId) {
            rejAppAuditCalls += 1;
            if (rejAppAuditCalls === 1) {
              return {
                json: {
                  status: 'completed',
                  summary: 'wants bogus unit',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/app/src/app.rs'], checkedSymbols: ['app_fn'] },
                  findings: [{ id: 'parity:app:fix-locally', severity: 'major', category: 'parity', message: 'Fix locally', filePath: 'crates/app/src/app.rs', repairPaths: ['crates/app/src/app.rs'] }],
                  apiChangeRequest: {
                    targetUnit: 'nonexistent',
                    kind: 'additive',
                    reason: 'bogus target unit',
                    proposedApi: 'fn nope()',
                  },
                },
              };
            }
          }
          return { json: { status: 'completed', summary: 'ok', outputFiles: [], passed: true, coverage: { checkedFiles: [`crates/${req.unitId}/src/lib.rs`], checkedSymbols: ['core_fn'] }, findings: [] } };
        }
        return { json: { status: 'completed', summary: 'ok', outputFiles: [] } };
      }),
    });
    const rejRes = await rtRej.run({ until: 'unit:app' });
    expect(rejRes.status).toBe('stopped');
    expect(attempt4SawRejectedNote).toBe(true);
  });

  it('applyDeclarativeWiring logs idempotent duplicate-export skips at debug and genuine malformed entries at warn', async () => {
    const dir = await makeTempDir('barrel-warn-level');
    await mkdir(join(dir, 'crates/demo/src'), { recursive: true });
    await writeFile(
      join(dir, 'crates/demo/src/lib.rs'),
      'pub mod a;\npub use a::ExistingSym;\n',
      'utf-8',
    );

    const debugMsgs: string[] = [];
    const warnMsgs: string[] = [];
    const spyLogger = {
      debug: (msg: string) => debugMsgs.push(msg),
      info: () => undefined,
      warn: (msg: string) => warnMsgs.push(msg),
      error: () => undefined,
    } as unknown as import('../../src/logging/logger.js').Logger;

    await applyDeclarativeWiring(
      dir,
      {
        modules: ['a'],
        exports: [
          'a::ExistingSym', // already bound -> debug
          'a::self', // already declared -> debug
          'a::{unclosed', // genuine malformed syntax -> warn
        ],
      },
      { added: [], modified: [], deleted: [] },
      resolveTargetLanguagePack('rust'),
      'crates/demo',
      spyLogger,
    );

    expect(debugMsgs.some((m) => m.includes('"ExistingSym"') && /already bound/i.test(m))).toBe(true);
    expect(debugMsgs.some((m) => m.includes('"a"') && /already declared/i.test(m))).toBe(true);
    expect(warnMsgs.some((m) => m.includes('malformed Rust use tree'))).toBe(true);
    expect(warnMsgs.some((m) => /already (?:bound|declared|exported)/i.test(m))).toBe(false);
  });
});
