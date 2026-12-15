/**
 * Focused regression tests for Stage 4 Sharded Seam Cross-Unit Audits and
 * Per-Shard Staged Causal Freeze (`src/pipeline/stage4-audit.ts`).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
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
  AamfRuntime,
  applyStage4ShardCausalFilter,
  buildStage4AuditShardPromptSections,
  buildStage4CrossUnitAuditShards,
  buildStage4WorkspaceUnitPrefix,
  createStage4CrossUnitAuditState,
  didChangesInvalidateShard,
  partitionStage4FailureClusters,
  resolveStage4AuditFreezeAfterSweeps,
  resolveStrictFrozenRegressionBudget,
  runShardedCrossUnitAudit,
  selectStage4AuditShardObligations,
  type PipelineContext,
} from '../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type FrozenPlan,
  type GateFinding,
  type GateResult,
  type MigrationSpec,
  type ObligationRecord,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../src/spec/index.js';
import { extractChangedDiffInfo } from '../../src/verification/index.js';
import { RunLedger } from '../../src/workspace/index.js';
import { createKeyedFakeWorkspace } from '../helpers/fake-git-workspace.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline', 'stage4-audit');
const createdDirs: string[] = [];
const fakeWs = createKeyedFakeWorkspace();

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

afterAll(async () => {
  fakeWs.clear();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeMinimalSpec(overrides?: Partial<{
  readonly stage4AuditFreezeAfterSweeps?: number;
  readonly assets?: MigrationSpec['source']['assets'];
  readonly buildProfiles?: MigrationSpec['source']['buildProfiles'];
  readonly waivers?: MigrationSpec['policy']['waivers'];
}>): MigrationSpec {
  return parseMigrationSpec({
    projectName: 'stage4-audit-unit-test',
    source: {
      path: '/source',
      language: 'c',
      ...(overrides?.assets ? { assets: overrides.assets } : {}),
      ...(overrides?.buildProfiles ? { buildProfiles: overrides.buildProfiles } : {}),
    },
    target: { outputPath: '/target', language: 'rust' },
    verification: {
      ...(overrides?.stage4AuditFreezeAfterSweeps !== undefined
        ? { stage4AuditFreezeAfterSweeps: overrides.stage4AuditFreezeAfterSweeps }
        : {}),
    },
    ...(overrides?.waivers ? { policy: { waivers: [...overrides.waivers] } } : {}),
  });
}

function makePlan(units: readonly CompilationUnitSpec[]): FrozenPlan {
  return {
    planHash: 'plan-hash-test',
    units: [...units],
    tasks: [],
    effectiveParallelWidth: 2,
    serializationRatio: 0.5,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

interface FakeSourceFileSpec {
  readonly path: string;
  readonly symbolName: string;
}

function createFakeSourceIndexService(
  sourceRoot: string,
  fileSpecs: readonly FakeSourceFileSpec[],
): Pick<SourceIndexService, 'index'> {
  return {
    async index(spec: MigrationSpec): Promise<SourceIndexResult> {
      const dbPath = join(spec.pipeline.stateDir, 'kb.db');
      await mkdir(dirname(dbPath), { recursive: true });
      const wdb = openDb(dbPath);
      try {
        wdb
          .prepare('INSERT OR REPLACE INTO baseline_generations (branch, generation) VALUES (?, ?)')
          .run(spec.source.branch, 0);
        wdb.prepare('DELETE FROM symbol_refs').run();
        wdb.prepare('DELETE FROM symbols').run();
        wdb.prepare('DELETE FROM files').run();

        const insFile = wdb.prepare(
          `INSERT INTO files (path, branch, language, size_bytes, layer, generation) VALUES (?, ?, ?, 120, 'baseline', 0)`,
        );
        const insSym = wdb.prepare(
          `INSERT INTO symbols (file_id, name, kind, start_line, end_line, signature, is_exported, layer, generation)
           VALUES (?, ?, 'function', 1, 12, ?, 1, 'baseline', 0)`,
        );

        for (const fs of fileSpecs) {
          const fileId = Number(
            insFile.run(fs.path, spec.source.branch, spec.source.language).lastInsertRowid,
          );
          insSym.run(fileId, fs.symbolName, `int ${fs.symbolName}(int x)`);
        }
      } finally {
        wdb.close();
      }

      const rdb = openReadOnly(dbPath, { consumer: 'stage4-audit-test' });
      const summary = buildCodebaseSummary(rdb, { branch: spec.source.branch });
      const graph = extractSourceGraphSnapshot(rdb, {
        branch: spec.source.branch,
        rootDir: sourceRoot,
      });
      rdb.close();

      return {
        dbPath,
        fingerprint: 'fp-stage4-audit',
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

interface AgentHandlerContext {
  readonly role: AgentRole;
  readonly cwd: string;
  readonly taskId?: string;
  readonly unitId?: string;
  readonly attempt: number;
  readonly prompt: string;
}

class MockBackendAdapter implements AgentBackendAdapter {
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
    const parsed = JSON.parse(stdout) as {
      textContent: string;
      usage: { inputTokens: number; cachedTokens: number; outputTokens: number };
    };
    return { success: true, textContent: parsed.textContent, usage: parsed.usage };
  }
}

function createMockSandbox(
  onAgent: (ctx: AgentHandlerContext) => Promise<
    | { readonly json: Record<string, unknown> }
    | { readonly failExit: number; readonly stderr: string }
  >,
  onOfflineExec?: (req: SandboxExecRequest) => Promise<SandboxExecResult | undefined>,
): SandboxExecutor {
  return {
    confined: true,
    async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
      const start = Date.now();
      if (req.profile === 'online-agent' && req.command === 'mock-agent') {
        const [role, taskId, unitId, attemptStr] = req.args ?? [];
        const res = await onAgent({
          role: role as AgentRole,
          cwd: req.cwd,
          ...(taskId ? { taskId } : {}),
          ...(unitId ? { unitId } : {}),
          attempt: Number(attemptStr || '1'),
          prompt: req.stdin ?? '',
        });
        if ('failExit' in res) {
          return {
            exitCode: res.failExit,
            stdout: '',
            stderr: res.stderr,
            durationMs: Date.now() - start,
            timedOut: false,
          };
        }
        const textContent = `\`\`\`aamf-json\n${JSON.stringify(res.json)}\n\`\`\``;
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            textContent,
            usage: { inputTokens: 50, cachedTokens: 20, outputTokens: 25 },
          }),
          stderr: '',
          durationMs: Date.now() - start,
          timedOut: false,
        };
      }

      if (onOfflineExec) {
        const custom = await onOfflineExec(req);
        if (custom) return custom;
      }

      if (req.command.includes('mock-test') || /\bcargo\s+test\b/.test(req.command)) {
        return {
          exitCode: 0,
          stdout: 'running 4 tests\ntest result: ok. 4 passed; 0 failed; 0 ignored; 0 measured;\n',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        };
      }
      return {
        exitCode: 0,
        stdout: 'ok\n',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      };
    },
  };
}

// ─── 1. Unit Tests: Shard Partitioning, Invalidation & Causal Freeze ─────────

describe.concurrent('Stage 4 sharded cross-unit audit & staged causal freeze', () => {
  it('falls back to a single workspace shard for missing or single-unit plans', () => {
    const spec = makeMinimalSpec();
    const obs: ObligationRecord[] = [
      { id: 'routed-audit:1', kind: 'audit-debt', subject: 'Check root export', status: 'open' },
    ];

    const noPlanShards = buildStage4CrossUnitAuditShards(undefined, spec, obs);
    expect(noPlanShards).toHaveLength(1);
    expect(noPlanShards[0]).toMatchObject({
      id: 'workspace',
      kind: 'workspace',
      label: 'cross-unit',
      watchWorkspaceRoot: true,
    });
    expect(noPlanShards[0]!.routedObligations).toHaveLength(1);

    const singlePlan = makePlan([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ]);
    const singleShards = buildStage4CrossUnitAuditShards(singlePlan, spec, obs);
    expect(singleShards).toHaveLength(1);
    expect(singleShards[0]!.id).toBe('workspace');
    expect(singleShards[0]!.kind).toBe('workspace');
  });

  it('partitions multi-unit workspaces into public-boundary, integrator-seam, and workspace-seam shards while skipping leaf units', () => {
    const spec = makeMinimalSpec({
      assets: [
        { path: 'data/schema.sql', kind: 'asset', role: 'deliverable', targetPath: 'assets/schema.sql' },
        { path: 'tests/corpus.txt', kind: 'corpus' },
      ],
      buildProfiles: [{ name: 'fts', defines: ['ENABLE_FTS'] }],
    });

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: ['leaf-a'] },
      {
        id: 'engine',
        name: 'Engine',
        targetPath: 'crates/engine',
        sourceFiles: ['engine.c'],
        dependsOn: ['leaf-a', 'leaf-b'],
      },
      {
        id: 'public-api',
        name: 'Public API',
        targetPath: 'crates/public-api',
        sourceFiles: ['api.c'],
        dependsOn: ['engine', 'leaf-a'],
        isPublicBoundary: true,
        externalContract: 'include/api.h',
      },
    ];

    const routedObs: ObligationRecord[] = [
      { id: 'routed-audit:api', kind: 'audit-debt', unitId: 'public-api', subject: 'ABI check', status: 'open' },
      { id: 'routed-audit:eng', kind: 'audit-debt', unitId: 'engine', subject: 'Host wire', status: 'open' },
      { id: 'routed-audit:leaf', kind: 'audit-debt', unitId: 'leaf-a', subject: 'Leaf follow-up', status: 'open' },
      { id: 'routed-audit:root', kind: 'audit-debt', subject: 'Workspace license', status: 'open' },
    ];

    const shards = buildStage4CrossUnitAuditShards(makePlan(units), spec, routedObs);
    expect(shards.map((s) => `${s.kind}:${s.id}`)).toEqual([
      'public-boundary:public-boundary:public-api',
      'integrator-seam:integrator:engine',
      'workspace-seam:workspace-seam',
    ]);

    // Public-boundary shard is NOT duplicated into integrator-seam even though dependsOn.length === 2
    expect(shards.filter((s) => s.unitId === 'public-api')).toHaveLength(1);
    // Leaf units do not get dedicated shards
    expect(shards.some((s) => s.unitId === 'leaf-a' || s.unitId === 'leaf-b')).toBe(false);

    const apiShard = shards[0]!;
    expect(apiShard.watchedPaths).toEqual(['crates/engine', 'crates/leaf-a', 'crates/public-api']);
    expect(apiShard.routedObligations.map((o) => o.id)).toEqual(['routed-audit:api']);
    expect(apiShard.scopeInstructions).toContain('include/api.h');
    expect(apiShard.scopeInstructions).toContain('fts');

    const engineShard = shards[1]!;
    expect(engineShard.watchedPaths).toEqual(['crates/engine', 'crates/leaf-a', 'crates/leaf-b']);
    expect(engineShard.routedObligations.map((o) => o.id)).toEqual(['routed-audit:eng']);
    expect(engineShard.scopeInstructions).toContain('Do NOT re-litigate internal algorithms');

    const wsShard = shards[2]!;
    expect(wsShard.watchedPaths).toEqual(['assets/schema.sql', 'crates/leaf-a']);
    expect(wsShard.routedObligations.map((o) => o.id)).toEqual(['routed-audit:leaf', 'routed-audit:root']);
  });

  it('covers all cross-unit boundaries in workspace-seam when no public-boundary or integrator units exist', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['b.c'], dependsOn: ['u1'] },
    ];
    const shards = buildStage4CrossUnitAuditShards(makePlan(units), spec, []);
    expect(shards).toHaveLength(1);
    expect(shards[0]!.id).toBe('workspace-seam');
    expect(shards[0]!.watchedPaths).toEqual(['*']);
    expect(didChangesInvalidateShard(shards[0]!, new Set(['crates/u1/src/lib.rs']), ['crates/u1', 'crates/u2'])).toBe(true);
  });

  it('resolves stage4AuditFreezeAfterSweeps automatically (<10 units -> 1, >=10 units -> 2) and respects explicit config', () => {
    const autoSpec = makeMinimalSpec();
    const nineUnits = Array.from({ length: 9 }, (_, i) => ({
      id: `u${i}`,
      name: `U${i}`,
      targetPath: `crates/u${i}`,
      sourceFiles: [`f${i}.c`],
      dependsOn: [],
    }));
    const tenUnits = [
      ...nineUnits,
      { id: 'u9', name: 'U9', targetPath: 'crates/u9', sourceFiles: ['f9.c'], dependsOn: [] },
    ];

    expect(resolveStage4AuditFreezeAfterSweeps(autoSpec, undefined)).toBe(1);
    expect(resolveStage4AuditFreezeAfterSweeps(autoSpec, makePlan(nineUnits))).toBe(1);
    expect(resolveStage4AuditFreezeAfterSweeps(autoSpec, makePlan(tenUnits))).toBe(2);

    const explicitSpec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 3 });
    expect(resolveStage4AuditFreezeAfterSweeps(explicitSpec, makePlan(nineUnits))).toBe(3);

    expect(() => makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 0 })).toThrow();
    expect(() => makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 6 })).toThrow();
  });

  it('invalidates only shards whose watched paths or workspace-root scope changed', () => {
    const spec = makeMinimalSpec({
      assets: [{ path: 'data/seed.sql', kind: 'asset', role: 'deliverable', targetPath: 'assets/seed.sql' }],
    });
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['e.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const allUnitPaths = units.map((u) => u.targetPath);
    const [apiShard, engineShard, wsShard] = buildStage4CrossUnitAuditShards(makePlan(units), spec, []);

    // Edit inside `crates/api` invalidates ONLY `apiShard`
    const apiEdit = new Set(['crates/api/src/export.rs']);
    expect(didChangesInvalidateShard(apiShard!, apiEdit, allUnitPaths)).toBe(true);
    expect(didChangesInvalidateShard(engineShard!, apiEdit, allUnitPaths)).toBe(false);
    expect(didChangesInvalidateShard(wsShard!, apiEdit, allUnitPaths)).toBe(false);

    // Edit inside direct dependency `crates/engine` invalidates BOTH `engineShard` and `apiShard`, NOT `wsShard`
    const engineEdit = new Set(['crates/engine/src/wire.rs']);
    expect(didChangesInvalidateShard(apiShard!, engineEdit, allUnitPaths)).toBe(true);
    expect(didChangesInvalidateShard(engineShard!, engineEdit, allUnitPaths)).toBe(true);
    expect(didChangesInvalidateShard(wsShard!, engineEdit, allUnitPaths)).toBe(false);

    // Edit to workspace-root `Cargo.toml` or deliverable asset invalidates `wsShard` only
    const rootEdit = new Set(['Cargo.toml']);
    expect(didChangesInvalidateShard(apiShard!, rootEdit, allUnitPaths)).toBe(false);
    expect(didChangesInvalidateShard(engineShard!, rootEdit, allUnitPaths)).toBe(false);
    expect(didChangesInvalidateShard(wsShard!, rootEdit, allUnitPaths)).toBe(true);

    const assetEdit = new Set(['assets/seed.sql']);
    expect(didChangesInvalidateShard(wsShard!, assetEdit, allUnitPaths)).toBe(true);

    // `/`-bounded path non-collision: `crates/foo-ext` must NOT invalidate `crates/foo`
    const fooUnits: CompilationUnitSpec[] = [
      { id: 'foo', name: 'Foo', targetPath: 'crates/foo', sourceFiles: ['foo.c'], dependsOn: [], isPublicBoundary: true },
      { id: 'foo-ext', name: 'Foo Ext', targetPath: 'crates/foo-ext', sourceFiles: ['ext.c'], dependsOn: [] },
    ];
    const [fooShard, fooWsShard] = buildStage4CrossUnitAuditShards(makePlan(fooUnits), makeMinimalSpec(), []);
    const fooExtEdit = new Set(['crates/foo-ext/src/lib.rs']);
    expect(didChangesInvalidateShard(fooShard!, fooExtEdit, ['crates/foo', 'crates/foo-ext'])).toBe(false);
    expect(didChangesInvalidateShard(fooWsShard!, fooExtEdit, ['crates/foo', 'crates/foo-ext'])).toBe(false);
  });

  it('enforces relaxed causal filtering on Sweep 2..freezeAfterSweeps and strict frozen causal filtering on Sweep > freezeAfterSweeps', () => {
    const patch = [
      'diff --git a/crates/engine/src/wire.rs b/crates/engine/src/wire.rs',
      '--- a/crates/engine/src/wire.rs',
      '+++ b/crates/engine/src/wire.rs',
      '@@ -10,4 +10,5 @@ pub fn wire_host()',
      ' pub fn wire_host() -> i32 {',
      '-  1',
      '+  compute_bridge()',
      ' }',
    ].join('\n');
    const diffInfo = extractChangedDiffInfo(patch);
    const changedFiles = new Set(['crates/engine/src/wire.rs']);
    const frozenIds = new Set(['f0-existing']);

    const f0: GateFinding = {
      id: 'f0-existing',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/engine/src/wire.rs',
      message: 'Unresolved Sweep 1 finding',
    };
    const causalRegression: GateFinding = {
      id: 'reg-wire-host',
      severity: 'critical',
      category: 'correctness',
      filePath: 'crates/engine/src/wire.rs',
      line: 12,
      causedByChange: 'crates/engine/src/wire.rs::wire_host',
      message: 'Regression introduced in wire_host',
    };
    const newStructural: GateFinding = {
      id: 'new-missing-export',
      severity: 'major',
      category: 'missing-export',
      filePath: 'crates/engine/src/lib.rs',
      message: 'Missing public re-export',
    };
    const newUnwired: GateFinding = {
      id: 'new-unwired-integration',
      severity: 'critical',
      category: 'unwired-integration',
      filePath: 'crates/engine/src/host.rs',
      message: 'Host callback still stubbed',
    };
    const newNitTests: GateFinding = {
      id: 'new-nit-tests',
      severity: 'major',
      category: 'tests',
      filePath: 'crates/engine/src/lib.rs',
      message: 'Please add more unit tests for internal helper',
    };
    const newNitStyle: GateFinding = {
      id: 'new-nit-style',
      severity: 'minor',
      category: 'style',
      filePath: 'crates/engine/src/lib.rs',
      message: 'Rename local variable',
    };

    const allFindings = [f0, causalRegression, newStructural, newUnwired, newNitTests, newNitStyle];

    // Sweep 2 with freezeAfterSweeps = 2 -> relaxed-causal
    const relaxed = applyStage4ShardCausalFilter({
      sweepNumber: 2,
      freezeAfterSweeps: 2,
      findings: allFindings,
      frozenQueueIds: frozenIds,
      changedFiles,
      changedDiffInfo: diffInfo,
    });
    expect(relaxed.phase).toBe('relaxed-causal');
    expect(relaxed.retainedFindings.map((f) => f.id)).toEqual([
      'f0-existing',
      'reg-wire-host',
      'new-missing-export',
      'new-unwired-integration',
    ]);
    expect(relaxed.droppedFindings.map((f) => f.id)).toEqual(['new-nit-tests', 'new-nit-style']);
    expect(relaxed.addedToFrozenQueue.map((f) => f.id)).toEqual([
      'reg-wire-host',
      'new-missing-export',
      'new-unwired-integration',
    ]);

    // Sweep 3 with freezeAfterSweeps = 2 -> strict-frozen (drops ALL unlinked new findings, even missing-export,
    // and tracks diff-proven regressions in activeRegressions rather than expanding F_0!)
    const strict = applyStage4ShardCausalFilter({
      sweepNumber: 3,
      freezeAfterSweeps: 2,
      findings: allFindings,
      frozenQueueIds: frozenIds,
      changedFiles,
      changedDiffInfo: diffInfo,
    });
    expect(strict.phase).toBe('strict-frozen');
    expect(strict.retainedFindings.map((f) => f.id)).toEqual(['f0-existing', 'reg-wire-host']);
    expect(strict.droppedFindings.map((f) => f.id)).toEqual([
      'new-missing-export',
      'new-unwired-integration',
      'new-nit-tests',
      'new-nit-style',
    ]);
    expect(strict.addedToFrozenQueue).toEqual([]);
    expect(strict.addedToActiveRegressions.map((f) => f.id)).toEqual(['reg-wire-host']);
  });

  it('injects the oracle-aware note into shard prompts when operatorOraclePassed is true and clusters aggregated shard findings into disjoint wave workers', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['e.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const [apiShard] = buildStage4CrossUnitAuditShards(makePlan(units), spec, []);
    const treeOid = '0123456789abcdef0123456789abcdef01234567';

    const withOracle = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 1,
      freezeAfterSweeps: 1,
      operatorOraclePassed: true,
      unresolvedFrozenFindings: [],
      changedFiles: new Set(),
    });
    expect(withOracle['Cross-Unit Final Audit Scope']).toContain('public-boundary:api');
    expect(withOracle['External Oracle Status']).toContain('0123456789ab');
    expect(withOracle['External Oracle Status']).toContain('Do NOT duplicate external oracle checks');

    const withoutOracle = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 1,
      freezeAfterSweeps: 1,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [],
      changedFiles: new Set(),
    });
    expect(withoutOracle['External Oracle Status']).toBeUndefined();

    // Aggregated audit GateResult findings naturally partition 1-to-1 into disjoint wave clusters
    const aggregatedAuditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid,
      durationMs: 100,
      findings: [
        { id: 'api-1', severity: 'major', category: 'missing-export', filePath: 'crates/api/src/lib.rs', message: 'Missing export A' },
        { id: 'api-2', severity: 'major', category: 'missing-export', filePath: 'crates/api/src/ffi.rs', message: 'Missing export B' },
        { id: 'eng-1', severity: 'major', category: 'unwired-integration', filePath: 'crates/engine/src/wire.rs', message: 'Unwired callback A' },
        { id: 'eng-2', severity: 'major', category: 'unwired-integration', filePath: 'crates/engine/src/host.rs', message: 'Unwired callback B' },
      ],
      evidence: { gateKind: 'semantic-audit' },
    };
    const partition = partitionStage4FailureClusters({
      results: [aggregatedAuditGate],
      maxClusters: 2,
      units,
    });
    expect(partition.clusters).toHaveLength(2);
    expect(partition.clusters.map((c) => c.targetUnits)).toEqual([['api'], ['engine']]);
  });

  // ─── 2. End-to-End Stage 4 Runtime Convergence Tests ───────────────────────

  it('runs sharded seam audits in parallel, skips clean untouched shards, invalidates watched dependency shards, injects oracle note, and converges past moving-goalpost findings after freeze', async () => {
    const root = await makeTempDir('e2e-sharded-freeze');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/api.c'), 'int public_entry(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      {
        id: 'engine',
        name: 'Engine',
        targetPath: 'crates/engine',
        sourceFiles: ['src/engine.c'],
        dependsOn: ['leaf-a', 'leaf-b'],
      },
      {
        id: 'public-api',
        name: 'Public API',
        targetPath: 'crates/public-api',
        sourceFiles: ['src/api.c'],
        dependsOn: ['engine'],
        isPublicBoundary: true,
        externalContract: 'include/public_api.h',
      },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-sharded-freeze-e2e',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxStage4Rounds: 4,
        stage4ParallelWidth: 1,
        // 4 units (< 10) -> auto freezeAfterSweeps === 1
      },
      agents: { runtime: 'replay', concurrency: 4 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const shardAuditCalls = new Map<string, number>();
    const shardPromptsWithOracleNote: string[] = [];
    let resolverCalls = 0;

    const sandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: '4-unit DAG',
              units,
              boundaryContracts: [],
              cycleBreaks: [],
              charter: '# Cross-Cutting Contract Charter\n\nUse Result error handling and forbid unsafe.',
              patterns: '# Shared Patterns\n\nWorkspace layout with unit tests.',
            },
          };
        }

        if (req.role === 'implementer') {
          const unitId = req.unitId ?? 'leaf-a';
          const file = `crates/${unitId}/src/impl_${unitId.replace('-', '_')}.rs`;
          await writeTargetFile(req.cwd, file, `pub fn run_${unitId.replace('-', '_')}() -> i32 { 1 }\n`);
          return {
            json: {
              status: 'completed',
              taskId: req.taskId ?? `${unitId}-t01`,
              summary: `Implemented ${unitId}`,
              outputFiles: [file],
            },
          };
        }

        if (req.role === 'auditor') {
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return {
              json: {
                status: 'completed',
                summary: 'Stage 3 unit audit ok',
                passed: true,
                coverage: { checkedFiles: ['crates/leaf-a/src/lib.rs'], checkedSymbols: ['run'] },
                findings: [],
              },
            };
          }

          const shardMatch = /Shard `([^`]+)`/.exec(req.prompt);
          const shardLabel = shardMatch?.[1] ?? 'unknown';
          const count = (shardAuditCalls.get(shardLabel) ?? 0) + 1;
          shardAuditCalls.set(shardLabel, count);

          if (req.prompt.includes('The external verification and differential oracle suite has already PASSED')) {
            shardPromptsWithOracleNote.push(shardLabel);
          }

          if (shardLabel === 'integrator:engine') {
            if (count === 1) {
              // Sweep 1 (discovery): report 1 real F_0 seam finding
              return {
                json: {
                  status: 'completed',
                  summary: 'Engine host seam incomplete',
                  passed: false,
                  coverage: {
                    checkedFiles: ['crates/engine/src/impl_engine.rs'],
                    checkedSymbols: ['run_engine'],
                  },
                  findings: [
                    {
                      id: 'f0-engine-wire',
                      severity: 'major',
                      category: 'unwired-integration',
                      filePath: 'crates/engine/src/impl_engine.rs',
                      message: 'Engine must call leaf_a and leaf_b hosts',
                    },
                  ],
                },
              };
            }
            // Sweep 2 (strict-frozen since freezeAfterSweeps === 1):
            // f0-engine-wire is fixed, but auditor tries to move the goalposts with TWO unlinked new findings!
            return {
              json: {
                status: 'completed',
                summary: 'Moving goalpost findings',
                passed: false,
                coverage: {
                  checkedFiles: ['crates/engine/src/impl_engine.rs'],
                  checkedSymbols: ['run_engine'],
                },
                findings: [
                  {
                    id: 'goalpost-nit-tests',
                    severity: 'major',
                    category: 'tests',
                    filePath: 'crates/engine/src/impl_engine.rs',
                    message: 'Add exhaustive property tests',
                  },
                  {
                    id: 'goalpost-unlinked-export',
                    severity: 'major',
                    category: 'missing-export',
                    filePath: 'crates/engine/src/lib.rs',
                    message: 'Unlinked missing export invented after freeze',
                  },
                ],
              },
            };
          }

          return {
            json: {
              status: 'completed',
              summary: `Shard ${shardLabel} passed`,
              passed: true,
              coverage: {
                checkedFiles: [`crates/${req.unitId ?? 'public-api'}/src/lib.rs`],
                checkedSymbols: ['check'],
              },
              findings: [],
            },
          };
        }

        if (req.role === 'resolver') {
          resolverCalls += 1;
          await writeTargetFile(
            req.cwd,
            'crates/engine/src/impl_engine.rs',
            'pub fn run_engine() -> i32 { 42 }\n',
          );
          return {
            json: {
              status: 'completed',
              summary: 'Wired engine host cleanly',
              resolvedFindingIds: ['f0-engine-wire'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/engine/src/impl_engine.rs'],
            },
          };
        }

        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 0, stdout: 'oracle passed\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-sharded-freeze-e2e',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
        { path: 'src/api.c', symbolName: 'public_entry' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(res.stage4?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCalls).toBe(1);

    // Leaf units were never audited as dedicated Stage 4 shards.
    expect(shardAuditCalls.has('leaf-a')).toBe(false);
    expect(shardAuditCalls.has('leaf-b')).toBe(false);
    // workspace-seam ran on Round 1 and was SKIPPED on Round 2 (clean & untouched)!
    expect(shardAuditCalls.get('workspace-seam')).toBe(1);
    // integrator:engine ran on Round 1 (discovered f0) + Round 2 (strict-frozen dropped moving-goalpost findings -> passed!)
    expect(shardAuditCalls.get('integrator:engine')).toBe(2);
    // public-boundary:public-api ran on Round 1 (clean) AND re-ran on Round 2 because its direct dependency `crates/engine` changed!
    expect(shardAuditCalls.get('public-boundary:public-api')).toBe(2);

    // Every executed shard prompt received the oracle-aware note
    expect(shardPromptsWithOracleNote).toHaveLength(5);

    // Ledger recorded aggregated `verified-cross-unit-audit` gate results with `evidence.shards` AND `stage4-audit-shard` spans
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const generation = ledger.getRunMeta()?.generation ?? 0;
      const auditGates = ledger
        .listGateResults({ generation, scopeId: 'verified' })
        .filter((g) => g.gateName === 'verified-cross-unit-audit');
      expect(auditGates).toHaveLength(2);
      expect(auditGates[0]!.passed).toBe(false);
      expect(auditGates[1]!.passed).toBe(true);
      expect(auditGates[1]!.evidence?.['skippedShardCount']).toBe(1);
      expect(auditGates[1]!.evidence?.['droppedUnlinkedCount']).toBe(2);

      const round2Shards = auditGates[1]!.evidence?.['shards'] as Array<Record<string, unknown>>;
      expect(round2Shards.map((s) => `${String(s['id'])}:${String(s['phase'])}`)).toEqual([
        'public-boundary:public-api:strict-frozen',
        'integrator:engine:strict-frozen',
        'workspace-seam:skipped-clean',
      ]);

      const shardSpans = ledger
        .listSpans({ generation, stage: 4 })
        .filter((sp) => sp.kind === 'stage4-audit-shard');
      expect(shardSpans).toHaveLength(5);
    } finally {
      ledger.close();
    }
  });

  it('recovers from a single transient shard error, retains structural missing-export during relaxed Sweep 2 while dropping nits, and freezes strictly on Sweep 3', async () => {
    const root = await makeTempDir('e2e-relaxed-then-strict');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      {
        id: 'engine',
        name: 'Engine',
        targetPath: 'crates/engine',
        sourceFiles: ['src/engine.c'],
        dependsOn: ['leaf-a', 'leaf-b'],
      },
    ];

    const spec = parseMigrationSpec({
      projectName: 'stage4-relaxed-then-strict',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxStage4Rounds: 5,
        stage4ParallelWidth: 1,
        stage4AuditFreezeAfterSweeps: 2,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let engineAuditorInvocations = 0;
    let workspaceAuditorInvocations = 0;
    const resolverPrompts: string[] = [];

    const sandbox = createMockSandbox(async (req) => {
      if (req.role === 'architect') {
        return {
          json: {
            status: 'completed',
            summary: '3-unit DAG',
            units,
            boundaryContracts: [],
            cycleBreaks: [],
            charter: '# Cross-Cutting Contract Charter\n\nUse Result error handling and forbid unsafe.',
            patterns: '# Shared Patterns\n\nWorkspace layout with unit tests.',
          },
        };
      }

      if (req.role === 'implementer') {
        const unitId = req.unitId ?? 'leaf-a';
        const file = `crates/${unitId}/src/impl_${unitId.replace('-', '_')}.rs`;
        await writeTargetFile(req.cwd, file, `pub fn run_${unitId.replace('-', '_')}() -> i32 { 1 }\n`);
        return {
          json: {
            status: 'completed',
            taskId: req.taskId ?? `${unitId}-t01`,
            summary: `Impl ${unitId}`,
            outputFiles: [file],
          },
        };
      }

      if (req.role === 'auditor') {
        if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 ok',
              passed: true,
              coverage: { checkedFiles: ['crates/leaf-a/src/lib.rs'], checkedSymbols: ['run'] },
              findings: [],
            },
          };
        }

        if (req.prompt.includes('Shard `workspace-seam`')) {
          workspaceAuditorInvocations += 1;
          return {
            json: {
              status: 'completed',
              summary: 'workspace seam ok',
              passed: true,
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['workspace'] },
              findings: [],
            },
          };
        }

        // `integrator:engine` shard
        engineAuditorInvocations += 1;
        if (engineAuditorInvocations === 1) {
          // Transient CLI error on first try -> MUST be retried once without aborting Stage 4!
          return { failExit: 1, stderr: 'transient provider timeout' };
        }
        if (engineAuditorInvocations === 2) {
          // Retry of Sweep 1 succeeds with F_0 finding `f0-wire`
          return {
            json: {
              status: 'completed',
              summary: 'Found f0-wire',
              passed: false,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
              findings: [
                {
                  id: 'f0-wire',
                  severity: 'major',
                  category: 'unwired-integration',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  message: 'Missing host integration',
                },
              ],
            },
          };
        }
        if (engineAuditorInvocations === 3) {
          // Sweep 2 (relaxed-causal): f0-wire fixed; auditor emits 1 structural missing-export (RETAIN) + 1 tests nit (DROP)
          return {
            json: {
              status: 'completed',
              summary: 'Relaxed sweep findings',
              passed: false,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
              findings: [
                {
                  id: 'f2-structural-export',
                  severity: 'major',
                  category: 'missing-export',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  message: 'Missing public re-export for engine API',
                },
                {
                  id: 'f2-dropped-nit',
                  severity: 'major',
                  category: 'tests',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  message: 'Non-structural test-harness nit that must be dropped',
                },
              ],
            },
          };
        }
        // Sweep 3 (strict-frozen): f2-structural-export fixed; auditor tries unlinked missing-export -> MUST BE DROPPED!
        return {
          json: {
            status: 'completed',
            summary: 'Post-freeze unlinked finding',
            passed: false,
            coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
            findings: [
              {
                id: 'f3-unlinked-export',
                severity: 'major',
                category: 'missing-export',
                filePath: 'crates/engine/src/lib.rs',
                message: 'Unlinked finding after freeze',
              },
            ],
          },
        };
      }

      if (req.role === 'resolver') {
        resolverPrompts.push(req.prompt);
        const editNum = resolverPrompts.length;
        await writeTargetFile(
          req.cwd,
          'crates/engine/src/impl_engine.rs',
          `pub fn run_engine() -> i32 { ${editNum + 10} }\n`,
        );
        return {
          json: {
            status: 'completed',
            summary: `Resolver fix ${editNum}`,
            resolvedFindingIds: editNum === 1 ? ['f0-wire'] : ['f2-structural-export'],
            unresolvedFindingIds: [],
            modifiedFiles: ['crates/engine/src/impl_engine.rs'],
          },
        };
      }

      return { json: { status: 'completed', summary: 'ok' } };
    });

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-relaxed-then-strict',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(workspaceAuditorInvocations).toBe(1);
    // 1 transient failure + 1 retry (Sweep 1) + Sweep 2 (relaxed) + Sweep 3 (strict) = 4
    expect(engineAuditorInvocations).toBe(4);
    expect(resolverPrompts).toHaveLength(2);
    // Round 2 resolver MUST see structural `missing-export` finding and NEVER see dropped `tests` nit
    expect(resolverPrompts[1]).toContain('Missing public re-export for engine API');
    expect(resolverPrompts[1]).not.toContain('Non-structural test-harness nit');
  });

  // ─── 3. Direct Unit/Integration Regression Tests for Edge Cases ───────────

  function makeDirectAuditContext(options: {
    readonly spec: MigrationSpec;
    readonly signal?: AbortSignal;
    readonly onLaunch: (req: {
      readonly unitId?: string;
      readonly attempt: number;
      readonly prompt: string;
    }) => Promise<
      | { readonly ok: true; readonly output: Record<string, unknown> }
      | { readonly ok: false; readonly errorKind: string; readonly error: string }
    >;
    readonly onLeaseRelease?: () => void;
    readonly onSpanStart?: (kind: string, label?: string) => string;
    readonly onSpanEnd?: (spanId: string, status: string) => void;
    readonly diffTrees?: (fromTree: string, toTree: string) => Promise<readonly { path: string }[]>;
    readonly diffTreesPatch?: (fromTree: string, toTree: string) => Promise<string>;
    readonly onLogInfo?: (msg: string) => void;
  }): PipelineContext {
    let spanCounter = 0;
    return {
      spec: options.spec,
      getGeneration: () => 0,
      ...(options.signal ? { signal: options.signal } : {}),
      logger: {
        info: (msg: string) => options.onLogInfo?.(msg),
        warn: () => undefined,
        error: () => undefined,
        debug: () => undefined,
      },
      progress: { notify: () => undefined },
      obligationLedger: { list: () => [] },
      getMcpServers: () => ({}),
      gitRepo: {
        diffTrees: options.diffTrees ?? (async () => []),
        diffTreesPatch: options.diffTreesPatch ?? (async () => ''),
      },
      withSpan: async <T>(
        spanInput: { kind: string; label?: string },
        fn: (spanId: string) => Promise<T>,
      ): Promise<T> => {
        const spanId = options.onSpanStart
          ? options.onSpanStart(spanInput.kind, spanInput.label)
          : `span-${++spanCounter}`;
        let status = 'ok';
        try {
          return await fn(spanId);
        } catch (err) {
          status = 'error';
          throw err;
        } finally {
          options.onSpanEnd?.(spanId, status);
        }
      },
      worktreePool: {
        acquire: async () => ({
          path: '/mock/worktree',
          release: async () => {
            options.onLeaseRelease?.();
          },
        }),
      },
      promptAssembler: {
        assemble: async (req: { taskContext?: { extraSections?: Record<string, string> } }) => ({
          combinedPrompt: JSON.stringify(req.taskContext?.extraSections ?? {}),
        }),
      },
      launcher: {
        launch: async (req: { unitId?: string; attempt: number; prompt: { combinedPrompt: string } }) =>
          options.onLaunch({
            ...(req.unitId ? { unitId: req.unitId } : {}),
            attempt: req.attempt,
            prompt: req.prompt.combinedPrompt,
          }),
      },
    } as unknown as PipelineContext;
  }

  it('fails closed on unrecovered single-shard crash after retry (auditorInvocationFailed + resets lastPassed) while sibling shards succeed', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage4CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    // Pre-seed api shard as previously clean with an existing frozen finding to prove error resets lastPassed without mutating sweepsRun/F_0
    const apiState = auditState.shardStates.get('public-boundary:api')!;
    apiState.lastPassed = true;
    apiState.sweepsRun = 1;
    apiState.lastAuditedTree = '1'.repeat(40);
    apiState.frozenQueue.set('existing-f0', {
      id: 'existing-f0',
      severity: 'major',
      category: 'parity',
      message: 'Keep intact on crash',
    });

    const apiAttempts: number[] = [];
    let wsCalls = 0;
    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async () => [{ path: 'crates/api/src/lib.rs' }],
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          apiAttempts.push(req.attempt);
          return { ok: false, errorKind: 'cli', error: 'persistent provider failure' };
        }
        wsCalls += 1;
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'workspace ok',
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['workspace'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '2'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });

    expect(result.passed).toBe(false);
    expect(result.evidence?.['auditorInvocationFailed']).toBe(true);
    expect(apiAttempts).toEqual([1, 2]); // initial + 1 retry
    expect(wsCalls).toBe(1);
    // Api shard reset lastPassed to false while preserving sweepsRun & F_0
    expect(apiState.lastPassed).toBe(false);
    expect(apiState.sweepsRun).toBe(1);
    expect(apiState.frozenQueue.has('existing-f0')).toBe(true);
    // Sibling workspace-seam shard succeeded cleanly
    expect(auditState.shardStates.get('workspace-seam')!.lastPassed).toBe(true);
    expect(result.findings.some((f) => f.category === 'audit-error')).toBe(true);
  });

  it('settles all in-flight shards and closes child spans before releasing worktree lease on cancellation, and aborts before retry launch', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage4CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const abortController = new AbortController();
    const events: string[] = [];
    const spanLabels = new Map<string, string>();
    let spanSeq = 0;

    const ctx = makeDirectAuditContext({
      spec,
      signal: abortController.signal,
      onSpanStart: (_kind, label) => {
        const id = `sp-${++spanSeq}`;
        spanLabels.set(id, label ?? id);
        return id;
      },
      onSpanEnd: (spanId) => {
        events.push(`span-end:${spanLabels.get(spanId)}`);
      },
      onLeaseRelease: () => {
        events.push('lease-release');
      },
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          abortController.abort();
          return { ok: false, errorKind: 'cancelled', error: 'user aborted' };
        }
        // Sibling shard takes longer to finish; lease must NOT be released until this finishes & closes its span!
        await new Promise((r) => setTimeout(r, 40));
        events.push('sibling-settled');
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ok',
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
    });

    await expect(
      runShardedCrossUnitAudit({
        ctx,
        commitOid: 'c'.repeat(40),
        treeOid: '3'.repeat(40),
        scopeLabel: 'verified',
        auditState,
        operatorOraclePassed: false,
        attempt: 1,
      }),
    ).rejects.toThrow(/cancelled/i);

    const leaseIdx = events.indexOf('lease-release');
    const siblingIdx = events.indexOf('sibling-settled');
    const spanEndIndices = events.map((e, i) => (e.startsWith('span-end:') ? i : -1)).filter((i) => i >= 0);
    expect(siblingIdx).toBeGreaterThanOrEqual(0);
    expect(leaseIdx).toBeGreaterThan(siblingIdx);
    expect(spanEndIndices).toHaveLength(2);
    expect(Math.max(...spanEndIndices)).toBeLessThan(leaseIdx);

    // Pre-aborted signal must bail BEFORE calling launcher.launch
    const preAborted = new AbortController();
    preAborted.abort();
    let launchesWhenAborted = 0;
    const abortedCtx = makeDirectAuditContext({
      spec,
      signal: preAborted.signal,
      onLaunch: async () => {
        launchesWhenAborted += 1;
        return { ok: true, output: { status: 'completed', summary: 'ok', passed: true, findings: [] } };
      },
    });
    const freshState = createStage4CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    await expect(
      runShardedCrossUnitAudit({
        ctx: abortedCtx,
        commitOid: 'c'.repeat(40),
        treeOid: '3'.repeat(40),
        scopeLabel: 'verified',
        auditState: freshState,
        operatorOraclePassed: false,
        attempt: 1,
      }),
    ).rejects.toThrow(/cancelled/i);
    expect(launchesWhenAborted).toBe(0);
  });

  it('preserves distinct cross-shard findings with colliding generic IDs (F1) while deduplicating true duplicates by keeping higher severity', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['e.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const auditState = createStage4CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });

    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'api findings',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/lib.rs'], checkedSymbols: ['api'] },
              findings: [
                { id: 'F1', severity: 'major', category: 'missing-export', filePath: 'crates/api/src/lib.rs', line: 10, message: 'API missing export' },
                { id: 'SHARED', severity: 'major', category: 'parity', filePath: './crates/engine/src/seam.rs', line: 42, message: 'Shared seam defect (major)' },
              ],
            },
          };
        }
        if (req.unitId === 'engine') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'engine findings',
              passed: false,
              coverage: { checkedFiles: ['crates/engine/src/wire.rs'], checkedSymbols: ['engine'] },
              findings: [
                // Colliding ID `F1`, DIFFERENT file/category -> MUST be preserved and disambiguated!
                { id: 'F1', severity: 'major', category: 'unwired-integration', filePath: 'crates/engine/src/wire.rs', line: 25, message: 'Engine host unwired' },
                // True duplicate of SHARED (same normalized path, line, category, id) with HIGHER severity -> deduplicate & keep critical!
                { id: 'SHARED', severity: 'critical', category: 'parity', filePath: 'crates/engine/src/seam.rs', line: 42, message: 'Shared seam defect (critical)' },
              ],
            },
          };
        }
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ws ok',
            passed: true,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '4'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });

    expect(result.passed).toBe(false);
    expect(result.findings).toHaveLength(3);
    expect(result.findings.find((f) => f.id === 'F1')?.filePath).toBe('crates/api/src/lib.rs');
    expect(result.findings.find((f) => f.id === 'integrator:engine:F1')?.filePath).toBe('crates/engine/src/wire.rs');
    expect(result.findings.find((f) => f.id === 'SHARED')?.severity).toBe('critical');
    // Per-shard frozenQueues still track local IDs cleanly
    expect(auditState.shardStates.get('public-boundary:api')!.frozenQueue.has('F1')).toBe(true);
    expect(auditState.shardStates.get('integrator:engine')!.frozenQueue.has('F1')).toBe(true);
  });

  it('excludes policy-waived findings from F_0 without tripping empty-coverage, passes minor-only Sweep 1, and prunes findings downgraded to minor from F_0', async () => {
    const spec = makeMinimalSpec({
      waivers: [
        { id: 'w-api-1', scope: 'audit-debt:api:waived-f1', reason: 'Accepted ABI variance' },
      ],
    });
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage4CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    let wsSweep = 0;

    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async () => [{ path: 'Cargo.toml' }],
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          // Only finding is waived AND auditor omitted checkedFiles/checkedSymbols -> must pass cleanly without semantic-audit-empty-coverage!
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'Only waived finding',
              passed: false,
              coverage: { checkedFiles: [], checkedSymbols: [] },
              findings: [
                { id: 'waived-f1', severity: 'critical', category: 'abi', filePath: 'crates/api/src/ffi.rs', message: 'Waived ABI difference' },
              ],
            },
          };
        }
        wsSweep += 1;
        if (wsSweep === 1) {
          // Sweep 1: one major finding entering F_0 + one minor finding
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'ws sweep 1',
              passed: false,
              coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
              findings: [
                { id: 'f0-downgraded', severity: 'major', category: 'parity', filePath: 'Cargo.toml', message: 'Needs check' },
              ],
            },
          };
        }
        // Sweep 2: f0-downgraded is downgraded to minor -> must pass AND be pruned from frozenQueue!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'ws sweep 2 minor only',
            passed: false,
            coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['ws'] },
            findings: [
              { id: 'f0-downgraded', severity: 'minor', category: 'parity', filePath: 'Cargo.toml', message: 'Now minor nit only' },
            ],
          },
        };
      },
    });

    // Round 1: api passes (waived finding excluded from F_0), ws fails with f0-downgraded in F_0
    const round1 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '5'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(round1.passed).toBe(false);
    expect(auditState.shardStates.get('public-boundary:api')!.lastPassed).toBe(true);
    expect(auditState.shardStates.get('public-boundary:api')!.frozenQueue.size).toBe(0);
    expect(round1.findings.map((f) => f.id)).toEqual(['f0-downgraded']);
    expect(auditState.shardStates.get('workspace-seam')!.frozenQueue.has('f0-downgraded')).toBe(true);

    // Round 2: api skipped clean, ws downgrades f0-downgraded to minor -> passes and prunes F_0!
    const round2 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'd'.repeat(40),
      treeOid: '6'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 2,
    });
    expect(round2.passed).toBe(true);
    expect(auditState.shardStates.get('workspace-seam')!.frozenQueue.size).toBe(0);

    // Unified Sweep 1 minor-only pass + fail-closed on passed:false with 0 findings
    const singleSpec = makeMinimalSpec();
    const minorState = createStage4CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
    const minorCtx = makeDirectAuditContext({
      spec: singleSpec,
      onLaunch: async () => ({
        ok: true,
        output: {
          status: 'completed',
          summary: 'minor only on sweep 1',
          passed: false,
          coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
          findings: [{ id: 'm1', severity: 'minor', category: 'style', filePath: 'src/lib.rs', message: 'Minor style note' }],
        },
      }),
    });
    const minorRes = await runShardedCrossUnitAudit({
      ctx: minorCtx,
      commitOid: 'c'.repeat(40),
      treeOid: '7'.repeat(40),
      scopeLabel: 'verified',
      auditState: minorState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(minorRes.passed).toBe(true);
    expect(minorState.shardStates.get('workspace')!.frozenQueue.size).toBe(0);

    const zeroFindingFailState = createStage4CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
    const zeroFailCtx = makeDirectAuditContext({
      spec: singleSpec,
      onLaunch: async () => ({
        ok: true,
        output: {
          status: 'completed',
          summary: 'failed with empty findings',
          passed: false,
          coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
          findings: [],
        },
      }),
    });
    const zeroFailRes = await runShardedCrossUnitAudit({
      ctx: zeroFailCtx,
      commitOid: 'c'.repeat(40),
      treeOid: '7'.repeat(40),
      scopeLabel: 'verified',
      auditState: zeroFindingFailState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(zeroFailRes.passed).toBe(false);
  });

  it('retries safety-refusal shard failures with neutral framing without echoing provider safety text', async () => {
    const spec = makeMinimalSpec();
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];

    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        if (prompts.length === 1) {
          return {
            ok: false,
            errorKind: 'safety-refusal',
            error: '422 This content was flagged for possible cybersecurity risk.',
          };
        }
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'audit ok after neutral retry',
            passed: true,
            coverage: { checkedFiles: ['src/lib.rs'], checkedSymbols: ['run'] },
            findings: [],
          },
        };
      },
    });

    const result = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '8'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: true,
      attempt: 1,
    });

    expect(result.passed).toBe(true);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('authorized first-party source-to-target code review');
    expect(prompts[1]).not.toContain('cybersecurity');
  });

  it('continues Stage 4 convergence on partial shard invocation failure when healthy shards produce actionable findings, stripping audit-error from resolvers and re-running the failed shard next round', async () => {
    const root = await makeTempDir('partial-shard-failure-recovery');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/leaf_a.c'), 'int leaf_a(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/leaf_b.c'), 'int leaf_b(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/engine.c'), 'int engine_run(int x) { return x; }\n');
    await writeFile(join(sourceDir, 'src/api.c'), 'int public_entry(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-partial-shard-recovery',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      oracle: { verifyCommand: 'verify-oracle' },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxStage4Rounds: 4,
        stage4ParallelWidth: 2,
      },
      agents: { runtime: 'replay', concurrency: 3 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'public-api', name: 'Public API', targetPath: 'crates/public-api', sourceFiles: ['src/api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];

    let engineAuditLaunches = 0;
    let apiAuditLaunches = 0;
    const resolverPrompts: string[] = [];

    const baseSandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Arch',
              outputFiles: [],
              units,
              patterns: '# Patterns',
              boundaryContracts: [],
              ownershipSketch: {},
            },
          };
        }
        if (req.role === 'implementer') {
          const unitId = req.unitId ?? 'leaf-a';
          const targetFile = `crates/${unitId}/src/impl_${unitId.replaceAll('-', '_')}.rs`;
          await writeTargetFile(req.cwd, targetFile, `pub fn run_${unitId.replaceAll('-', '_')}() -> i32 { 1 }\n`);
          return {
            json: {
              status: 'completed',
              summary: `Impl ${unitId}`,
              taskId: req.taskId!,
              implementedFiles: [targetFile],
              testFiles: [targetFile],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          if (!req.prompt.includes('Cross-Unit Final Audit Scope')) {
            return {
              json: {
                status: 'completed',
                summary: 'stage3 ok',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: ['run'] },
                findings: [],
              },
            };
          }
          if (req.prompt.includes('public-boundary:public-api')) {
            apiAuditLaunches += 1;
            const content = await readFile(join(req.cwd, 'crates/public-api/src/impl_public_api.rs'), 'utf-8').catch(() => '');
            if (!content.includes('API_EXPORT_FIXED')) {
              return {
                json: {
                  status: 'completed',
                  summary: 'missing export in public-api',
                  outputFiles: [],
                  passed: false,
                  coverage: { checkedFiles: ['crates/public-api/src/impl_public_api.rs'], checkedSymbols: ['run_public_api'] },
                  findings: [
                    {
                      id: 'missing-export:api',
                      severity: 'critical',
                      category: 'missing-export',
                      filePath: 'crates/public-api/src/impl_public_api.rs',
                      line: 1,
                      message: 'Missing C export public_entry',
                    },
                  ],
                },
              };
            }
          }
          return {
            json: { status: 'completed', summary: 'shard clean', outputFiles: [], passed: true, coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: [] }, findings: [] },
          };
        }
        if (req.role === 'resolver') {
          resolverPrompts.push(req.prompt);
          await writeTargetFile(req.cwd, 'crates/public-api/src/impl_public_api.rs', '// API_EXPORT_FIXED\npub fn run_public_api() -> i32 { 42 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Added missing public_entry export',
              resolvedFindingIds: ['missing-export:api'],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/public-api/src/impl_public_api.rs'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    // Fail `integrator:engine` shard persistently during Round 1 (initial + shard retry = 2 launches),
    // then let it succeed on Round 2 so we prove both partial-wave progress AND fail-closed re-audit.
    const sandbox: SandboxExecutor = {
      confined: true,
      async exec(req) {
        if (
          req.profile === 'online-agent'
          && req.command === 'mock-agent'
          && req.args?.[0] === 'auditor'
          && (req.stdin ?? '').includes('integrator:engine')
        ) {
          engineAuditLaunches += 1;
          if (engineAuditLaunches <= 2) {
            return {
              exitCode: 1,
              stdout: '',
              stderr: 'transient engine shard crash',
              durationMs: 1,
              timedOut: false,
            };
          }
        }
        return baseSandbox.exec(req);
      },
    };

    const runtime = new AamfRuntime(spec, {
      ...fakeWs.runtimeOptions,
      runId: 'run-partial-shard-recovery',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
        { path: 'src/api.c', symbolName: 'public_entry' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(resolverPrompts).toHaveLength(1);
    // Resolver received the real healthy-shard finding and NEVER the synthetic audit-error crash
    expect(resolverPrompts[0]).toContain('Missing C export public_entry');
    expect(resolverPrompts[0]).not.toContain('transient engine shard crash');
    expect(resolverPrompts[0]).not.toContain('audit-error');
    // Engine shard failed twice in Round 1 and re-ran cleanly in Round 2 (fail-closed)
    expect(engineAuditLaunches).toBe(3);
    expect(apiAuditLaunches).toBe(2);
  });

  it('filters discharged and oracle-superseded obligations per audit shard and caps count so Layer 3 never truncates audit scope', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['src/api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const routedLeafOb: ObligationRecord = {
      id: 'routed-audit:leaf-a:edge',
      kind: 'audit-debt',
      unitId: 'leaf-a',
      subject: 'routed leaf-a obligation',
      status: 'open',
    };
    const routedApiOb: ObligationRecord = {
      id: 'routed-audit:api:abi',
      kind: 'audit-debt',
      unitId: 'api',
      subject: 'routed api obligation',
      status: 'open',
    };
    const shards = buildStage4CrossUnitAuditShards(makePlan(units), spec, [routedLeafOb, routedApiOb]);
    const apiShard = shards.find((s) => s.id === 'public-boundary:api')!;
    const workspaceSeamShard = shards.find((s) => s.id === 'workspace-seam')!;

    const allObs: ObligationRecord[] = [
      // Already discharged obligations MUST NEVER be included
      { id: 'source-file:src/api.c', kind: 'source-file', unitId: 'api', subject: 'src/api.c', status: 'discharged' },
      { id: 'skeleton:api:1', kind: 'skeleton-placeholder', unitId: 'api', subject: 'stub', status: 'discharged' },
      // Historical Stage 3 audit-debt (excluded when operator oracle passed, kept when false)
      { id: 'audit-debt:api:historical', kind: 'audit-debt', unitId: 'api', subject: 'stage3 debt', status: 'open' },
      { id: 'audit-debt:engine:historical', kind: 'audit-debt', unitId: 'engine', subject: 'engine debt', status: 'open' },
      // Routed audit debt (always kept for owning shard)
      routedApiOb,
      routedLeafOb,
      // Open workspace-level obligations
      { id: 'build-profile:default', kind: 'build-profile', subject: 'default', status: 'open' },
      { id: 'non-code-asset:LICENSE.md', kind: 'non-code-asset', subject: 'LICENSE.md', status: 'open' },
      { id: 'entry-point:src/main.c', kind: 'entry-point', subject: 'src/main.c', status: 'open' },
    ];

    // With operatorOraclePassed=true: apiShard sees routed obligation first, then build-profile
    expect(selectStage4AuditShardObligations(allObs, apiShard, true).map((o) => o.id)).toEqual([
      'routed-audit:api:abi',
      'build-profile:default',
    ]);
    // With operatorOraclePassed=false: apiShard keeps routed + build-profile ahead of historical audit-debt (still never discharged or engine's debt)
    expect(selectStage4AuditShardObligations(allObs, apiShard, false).map((o) => o.id)).toEqual([
      'routed-audit:api:abi',
      'build-profile:default',
      'audit-debt:api:historical',
    ]);
    // workspace-seam sees routed leaf-a + workspace-level open obligations in priority order (never api's or discharged)
    expect(selectStage4AuditShardObligations(allObs, workspaceSeamShard, true).map((o) => o.id)).toEqual([
      'routed-audit:leaf-a:edge',
      'build-profile:default',
      'entry-point:src/main.c',
      'non-code-asset:LICENSE.md',
    ]);

    // Multi-unit fallback workspace-seam (watchedPaths: ['*'], no dedicated unit shards) MUST keep unit-scoped open obligations
    const linearUnits: CompilationUnitSpec[] = [
      { id: 'u1', name: 'U1', targetPath: 'crates/u1', sourceFiles: ['src/u1.c'], dependsOn: [] },
      { id: 'u2', name: 'U2', targetPath: 'crates/u2', sourceFiles: ['src/u2.c'], dependsOn: ['u1'] },
    ];
    const [fallbackWsShard] = buildStage4CrossUnitAuditShards(makePlan(linearUnits), spec, []);
    expect(fallbackWsShard?.kind).toBe('workspace-seam');
    expect(fallbackWsShard?.watchedPaths).toEqual(['*']);
    expect(
      selectStage4AuditShardObligations(allObs, fallbackWsShard!, false).map((o) => o.id),
    ).toContain('audit-debt:engine:historical');

    // Priority cap check: >60 bulk audit-debt + non-code-asset items MUST NOT crowd out routed-audit or build-profile
    const mixedManyObs: ObligationRecord[] = [
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `audit-debt:api:item-${String(i).padStart(3, '0')}`,
        kind: 'audit-debt' as const,
        unitId: 'api',
        subject: `debt ${i}`,
        status: 'open' as const,
      })),
      ...Array.from({ length: 80 }, (_, i) => ({
        id: `non-code-asset:asset-${String(i).padStart(3, '0')}`,
        kind: 'non-code-asset' as const,
        subject: `asset ${i}`,
        status: 'open' as const,
      })),
      routedApiOb,
      routedLeafOb,
      { id: 'build-profile:default', kind: 'build-profile', subject: 'default', status: 'open' },
      { id: 'boundary-contract:api', kind: 'boundary-contract', unitId: 'api', subject: 'C ABI', status: 'open' },
    ];
    const cappedApi = selectStage4AuditShardObligations(mixedManyObs, apiShard, false);
    expect(cappedApi).toHaveLength(60);
    expect(cappedApi.slice(0, 3).map((o) => o.id)).toEqual([
      'routed-audit:api:abi',
      'boundary-contract:api',
      'build-profile:default',
    ]);
    const cappedWs = selectStage4AuditShardObligations(mixedManyObs, workspaceSeamShard, true);
    expect(cappedWs).toHaveLength(60);
    expect(cappedWs.slice(0, 2).map((o) => o.id)).toEqual([
      'routed-audit:leaf-a:edge',
      'build-profile:default',
    ]);

    // buildStage4WorkspaceUnitPrefix builds compact run-invariant Layer 2 without sourceFiles bloat
    const wsPrefix = buildStage4WorkspaceUnitPrefix({
      frozenPlan: {
        ...makePlan(units),
        cycleBreaks: [{ fromUnit: 'engine', toUnit: 'api', contract: 'callback trait seam' }],
        boundaryContracts: [{ unitId: 'api', contract: 'export C ABI', sharedTypes: ['DbHandle'] }],
      },
      charterMd: '## Charter\nKeep engine 100% safe.',
      patternsMd: '## Patterns\nUse DbResult<T>.',
    });
    expect(wsPrefix?.architecture).toContain('`api` (API) at `crates/api` — depends on: engine [public-boundary]');
    expect(wsPrefix?.architecture).not.toContain('src/api.c');
    expect(wsPrefix?.crossUnitContracts).toContain('callback trait seam');
    expect(wsPrefix?.crossUnitContracts).toContain('export C ABI (shared types: DbHandle)');
    expect(wsPrefix?.charterMd).toContain('Keep engine 100% safe.');
    expect(wsPrefix?.patternsMd).toContain('Use DbResult<T>.');
  });

  // ─── 4. F_0 Immutability, Umbrella Drift Guard & Bounded Strict-Frozen Regressions ──

  it('enforces atomic-finding (Sweep 1), no-ID-reuse (Sweep 2+), and regression-only + budget-exhausted (strict-frozen) prompt contracts', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const [apiShard] = buildStage4CrossUnitAuditShards(makePlan(units), spec, []);
    const treeOid = 'a'.repeat(40);
    const f0Finding: GateFinding = {
      id: 'missing-export:crates/api/src/ext.rs:fn_a',
      severity: 'major',
      category: 'missing-export',
      filePath: 'crates/api/src/ext.rs',
      line: 12,
      message: 'Original F_0 defect: fn_a export missing',
    };
    const activeReg: GateFinding = {
      id: 'parity:crates/api/src/ext.rs:reg_1',
      severity: 'critical',
      category: 'parity',
      filePath: 'crates/api/src/ext.rs',
      line: 45,
      causedByChange: 'crates/api/src/ext.rs::wire_fn_a',
      message: 'Regression in wire_fn_a null check',
    };

    // Sweep 1 (discovery): atomic-finding guidance, no Re-Audit Causal Scope
    const sweep1 = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 1,
      freezeAfterSweeps: 2,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [],
      changedFiles: new Set(),
    });
    expect(sweep1['Cross-Unit Final Audit Scope']).toContain('one atomic, concrete finding per distinct defect');
    expect(sweep1['Cross-Unit Final Audit Scope']).toContain('catch-all umbrella finding');
    expect(sweep1['Re-Audit Causal Scope']).toBeUndefined();

    // Sweep 2 (relaxed-causal): no-ID-reuse guidance + verbatim original F_0
    const sweep2 = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 2,
      freezeAfterSweeps: 2,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [f0Finding],
      changedFiles: new Set(['crates/api/src/ext.rs']),
    });
    expect(sweep2['Re-Audit Causal Scope']).toContain('verify ONLY the specific defect originally stated');
    expect(sweep2['Re-Audit Causal Scope']).toContain('NEVER reuse an existing queued/`F_0` ID');
    expect(sweep2['Re-Audit Causal Scope']).toContain('Original F_0 defect: fn_a export missing');

    // Sweep 2 with zero unresolved queued findings omits the queued-finding verification rule
    const sweep2Empty = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 2,
      freezeAfterSweeps: 2,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [],
      changedFiles: new Set(['crates/api/src/ext.rs']),
    });
    expect(sweep2Empty['Re-Audit Causal Scope']).not.toContain('verify ONLY the specific defect originally stated');

    // Sweep 3 with only active regressions (no unresolved F_0) still emits the queued-finding verification rule
    const sweep3ActiveRegOnly = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 3,
      freezeAfterSweeps: 2,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [],
      unresolvedActiveRegressions: [activeReg],
      changedFiles: new Set(['crates/api/src/ext.rs']),
    });
    expect(sweep3ActiveRegOnly['Re-Audit Causal Scope']).toContain('verify ONLY the specific defect originally stated');

    // Sweep 3 (strict-frozen with budget exhausted): regression-only rule + active regressions + budget-exhausted notice
    const sweep3 = buildStage4AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      sweepNumber: 3,
      freezeAfterSweeps: 2,
      operatorOraclePassed: false,
      unresolvedFrozenFindings: [f0Finding],
      unresolvedActiveRegressions: [activeReg],
      strictFrozenRegressionBudgetRemaining: 0,
      changedFiles: new Set(['crates/api/src/ext.rs']),
    });
    expect(sweep3['Re-Audit Causal Scope']).toContain('directly BROKE existing behavior');
    expect(sweep3['Re-Audit Causal Scope']).toContain('NEVER report pre-existing unimplemented features or edge cases');
    expect(sweep3['Re-Audit Causal Scope']).toContain('NEVER reuse an existing queued/`F_0` ID');
    expect(sweep3['Re-Audit Causal Scope']).toContain('Unresolved diff-proven regressions still pending fix:');
    expect(sweep3['Re-Audit Causal Scope']).toContain('Regression in wire_fn_a null check');
    expect(sweep3['Re-Audit Causal Scope']).toContain('Strict-frozen new-regression budget for this shard is exhausted');
  });

  it('drops umbrella-drifted F_0 IDs jumping files without diff proof, enforces strict diff-hunk proof, and prioritizes critical regressions within budget', () => {
    const patch = [
      'diff --git a/crates/api/src/ext.rs b/crates/api/src/ext.rs',
      '--- a/crates/api/src/ext.rs',
      '+++ b/crates/api/src/ext.rs',
      '@@ -20,4 +20,5 @@ pub fn export_alpha()',
      ' pub fn export_alpha() -> i32 {',
      '-  0',
      '+  1',
      ' }',
    ].join('\n');
    const diffInfo = extractChangedDiffInfo(patch);
    const changedFiles = new Set(['crates/api/src/ext.rs']);

    const f0SameFile: GateFinding = {
      id: 'f0-alpha',
      severity: 'major',
      category: 'missing-export',
      filePath: 'crates/api/src/ext.rs',
      line: 20,
      message: 'Original: export_alpha missing',
    };
    const f0Drifted: GateFinding = {
      id: 'f0-umbrella',
      severity: 'major',
      category: 'missing-export',
      filePath: 'crates/api/src/ext.rs',
      line: 50,
      message: 'Original: fn_a and fn_b missing',
    };
    const f0DiffProvenJump: GateFinding = {
      id: 'f0-jump-proven',
      severity: 'major',
      category: 'parity',
      filePath: 'crates/api/src/old.rs',
      line: 10,
      message: 'Original in old.rs',
    };
    const frozenQueue = new Map<string, GateFinding>([
      [f0SameFile.id, f0SameFile],
      [f0Drifted.id, f0Drifted],
      [f0DiffProvenJump.id, f0DiffProvenJump],
    ]);

    const res = applyStage4ShardCausalFilter({
      sweepNumber: 2,
      freezeAfterSweeps: 1,
      frozenQueue,
      strictFrozenRegressionBudgetRemaining: 1,
      changedFiles,
      changedDiffInfo: diffInfo,
      findings: [
        // Normalized same file (`./` prefix) -> retained
        { ...f0SameFile, filePath: './crates/api/src/ext.rs', message: 'Still missing export_alpha' },
        // Jumped to different file without diff proof -> dropped as umbrella drift!
        {
          id: 'f0-umbrella',
          severity: 'major',
          category: 'missing-export',
          filePath: 'crates/api/src/legacy.rs',
          message: 'Previous examples fixed, but deprecated_fn_x in legacy.rs remains',
        },
        // Jumped file WITH valid strict diff-proven causedByChange -> retained
        {
          id: 'f0-jump-proven',
          severity: 'major',
          category: 'parity',
          filePath: 'crates/api/src/ext.rs',
          line: 22,
          causedByChange: 'crates/api/src/ext.rs::export_alpha',
          message: 'Broken by export_alpha edit',
        },
        // Unverified symbol qualifier on modified file with omitted line -> dropped by strict diff-hunk proof!
        {
          id: 'fake-causal-no-line',
          severity: 'major',
          category: 'parity',
          filePath: 'crates/api/src/ext.rs',
          causedByChange: 'crates/api/src/ext.rs::untouched_distant_fn',
          message: 'Pre-existing edge case 800 lines away',
        },
        // Two genuine diff-proven regressions competing for 1 budget slot -> critical wins, major dropped!
        {
          id: 'reg-major-1',
          severity: 'major',
          category: 'parity',
          filePath: 'crates/api/src/ext.rs',
          line: 21,
          causedByChange: 'crates/api/src/ext.rs::export_alpha',
          message: 'Major regression in export_alpha',
        },
        {
          id: 'reg-critical-1',
          severity: 'critical',
          category: 'correctness',
          filePath: 'crates/api/src/ext.rs',
          line: 22,
          causedByChange: 'crates/api/src/ext.rs::export_alpha',
          message: 'Critical regression in export_alpha',
        },
      ],
    });

    expect(res.phase).toBe('strict-frozen');
    expect(res.retainedFindings.map((f) => f.id)).toEqual(['f0-alpha', 'f0-jump-proven', 'reg-critical-1']);
    expect(res.droppedUmbrellaDriftFindings.map((f) => f.id)).toEqual(['f0-umbrella']);
    expect(res.droppedBudgetExceededFindings.map((f) => f.id)).toEqual(['reg-major-1']);
    expect(res.droppedFindings.map((f) => f.id)).toEqual(['f0-umbrella', 'fake-causal-no-line', 'reg-major-1']);
    expect(res.addedToFrozenQueue).toEqual([]);
    expect(res.addedToActiveRegressions.map((f) => f.id)).toEqual(['reg-critical-1']);
    expect(res.relocatedQueuePaths.get('f0-jump-proven')).toBe('crates/api/src/ext.rs');
    expect(res.relocatedQueuePaths.size).toBe(1);
  });

  it('preserves immutable original F_0 text across sweeps and logs + drops umbrella-drifted F_0 IDs in strict-frozen', async () => {
    const spec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 1 });
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];
    const infoLogs: string[] = [];
    let call = 0;

    const ctx = makeDirectAuditContext({
      spec,
      onLogInfo: (msg) => infoLogs.push(msg),
      diffTrees: async () => [{ path: 'crates/api/src/ext.rs' }],
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        call += 1;
        if (call === 1) {
          // Sweep 1 (discovery): establish original F_0 entry
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 1',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fn_a'] },
              findings: [
                {
                  id: 'missing-export:api:public',
                  severity: 'major',
                  category: 'missing-export',
                  filePath: 'crates/api/src/ext.rs',
                  line: 15,
                  message: 'ORIGINAL_F0: missing fn_a and fn_b',
                },
              ],
            },
          };
        }
        if (call === 2) {
          // Sweep 2 (strict-frozen): auditor re-emits same file with MUTATED wording -> F_0 text must stay immutable!
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 2 mutated wording',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fn_a'] },
              findings: [
                {
                  id: 'missing-export:api:public',
                  severity: 'major',
                  category: 'missing-export',
                  filePath: 'crates/api/src/ext.rs',
                  line: 99,
                  message: 'MUTATED_SWEEP2: fn_a/fn_b fixed, now check niche_fn_y',
                },
              ],
            },
          };
        }
        // Sweep 3 (strict-frozen): auditor drifts F_0 ID to a different file without diff proof -> dropped & shard passes!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'sweep 3 umbrella drift',
            passed: false,
            coverage: { checkedFiles: ['crates/api/src/other.rs'], checkedSymbols: ['niche_fn_y'] },
            findings: [
              {
                id: 'missing-export:api:public',
                severity: 'major',
                category: 'missing-export',
                filePath: 'crates/api/src/other.rs',
                line: 40,
                message: 'DRIFTED_SWEEP3: niche_fn_y in other.rs',
              },
            ],
          },
        };
      },
    });

    const r1 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '1'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 1,
    });
    expect(r1.passed).toBe(false);

    const r2 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '2'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 2,
    });
    expect(r2.passed).toBe(false);
    // Stored F_0 entry kept its original immutable message/line
    const st = auditState.shardStates.get('workspace')!;
    expect(st.frozenQueue.get('missing-export:api:public')?.message).toBe('ORIGINAL_F0: missing fn_a and fn_b');
    expect(st.frozenQueue.get('missing-export:api:public')?.line).toBe(15);

    const r3 = await runShardedCrossUnitAudit({
      ctx,
      commitOid: 'c'.repeat(40),
      treeOid: '3'.repeat(40),
      scopeLabel: 'verified',
      auditState,
      operatorOraclePassed: false,
      attempt: 3,
    });
    // Sweep 3 prompt MUST still show the original immutable F_0 text, never the mutated Sweep 2 wording!
    expect(prompts[2]).toContain('ORIGINAL_F0: missing fn_a and fn_b');
    expect(prompts[2]).not.toContain('MUTATED_SWEEP2');
    // Umbrella-drifted finding was mechanically dropped, logged at INFO, pruned from F_0, and shard converged to pass!
    expect(r3.passed).toBe(true);
    expect(r3.evidence?.['droppedUmbrellaDriftCount']).toBe(1);
    expect(st.frozenQueue.size).toBe(0);
    expect(
      infoLogs.some(
        (m) =>
          m.includes('umbrella-drifted queued finding(s)')
          && m.includes('missing-export:api:public')
          && m.includes('crates/api/src/ext.rs -> crates/api/src/other.rs'),
      ),
    ).toBe(true);
  });

  it('retains genuine strict-frozen regressions across rounds that edit unrelated files without expanding F_0, until verified fixed', async () => {
    const spec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 1 });
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];
    let round = 0;

    const extPatch = [
      'diff --git a/crates/api/src/ext.rs b/crates/api/src/ext.rs',
      '--- a/crates/api/src/ext.rs',
      '+++ b/crates/api/src/ext.rs',
      '@@ -10,3 +10,4 @@ pub fn fix_f0()',
      '-  0',
      '+  1',
    ].join('\n');
    const unrelatedPatch = [
      'diff --git a/crates/api/src/unrelated.rs b/crates/api/src/unrelated.rs',
      '--- a/crates/api/src/unrelated.rs',
      '+++ b/crates/api/src/unrelated.rs',
      '@@ -1,2 +1,3 @@ pub fn touch_other()',
      '+  let _ = 1;',
    ].join('\n');

    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async (_from, to) =>
        to.startsWith('2') ? [{ path: 'crates/api/src/ext.rs' }] : [{ path: 'crates/api/src/unrelated.rs' }],
      diffTreesPatch: async (_from, to) => (to.startsWith('2') ? extPatch : unrelatedPatch),
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        round += 1;
        if (round === 1) {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 1',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fix_f0'] },
              findings: [
                { id: 'f0-init', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 10, message: 'Initial F_0 bug' },
              ],
            },
          };
        }
        if (round === 2) {
          // Strict-frozen: f0-init fixed, but resolver diff introduced real regression R1
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 2 real regression',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fix_f0'] },
              findings: [
                {
                  id: 'reg-r1',
                  severity: 'critical',
                  category: 'correctness',
                  filePath: 'crates/api/src/ext.rs',
                  line: 11,
                  causedByChange: 'crates/api/src/ext.rs::fix_f0',
                  message: 'Real regression R1 introduced by fix_f0',
                },
              ],
            },
          };
        }
        if (round === 3) {
          // Next round edited unrelated.rs (did NOT fix R1). Auditor re-reports R1 with no diff on ext.rs -> MUST remain active!
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 3 R1 still unresolved',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fix_f0'] },
              findings: [
                {
                  id: 'reg-r1',
                  severity: 'critical',
                  category: 'correctness',
                  filePath: 'crates/api/src/ext.rs',
                  line: 11,
                  message: 'R1 still broken',
                },
              ],
            },
          };
        }
        // Round 4: R1 fixed -> shard passes cleanly!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'sweep 4 clean',
            passed: true,
            coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['fix_f0'] },
            findings: [],
          },
        };
      },
    });

    const st = auditState.shardStates.get('workspace')!;
    await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '1'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 1 });
    expect(st.frozenQueue.size).toBe(1);

    const r2 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '2'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 2 });
    expect(r2.passed).toBe(false);
    expect(r2.findings.map((f) => f.id)).toEqual(['reg-r1']);
    // F_0 did NOT expand — f0-init was resolved and reg-r1 lives in activeRegressions!
    expect(st.frozenQueue.size).toBe(0);
    expect(st.activeRegressions.has('reg-r1')).toBe(true);
    expect(st.strictFrozenRegressionsAdded).toBe(1);

    const r3 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 3 });
    expect(prompts[2]).toContain('Unresolved diff-proven regressions still pending fix:');
    expect(prompts[2]).toContain('Real regression R1 introduced by fix_f0');
    expect(r3.passed).toBe(false);
    expect(r3.findings.map((f) => f.id)).toEqual(['reg-r1']);
    expect(st.activeRegressions.has('reg-r1')).toBe(true);
    // Re-reporting an already-active regression does NOT double-count budget
    expect(st.strictFrozenRegressionsAdded).toBe(1);

    const r4 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '4'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 4 });
    expect(r4.passed).toBe(true);
    expect(st.frozenQueue.size).toBe(0);
    expect(st.activeRegressions.size).toBe(0);
  });

  it('bounds strict-frozen new-regression admissions per shard so repeated edge-case spawning converges finitely to passed: true', async () => {
    const spec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 1 });
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];
    const infoLogs: string[] = [];
    const expectedBudget = resolveStrictFrozenRegressionBudget(1);
    expect(expectedBudget).toBe(4);

    let sweep = 0;
    const patch = [
      'diff --git a/crates/api/src/ext.rs b/crates/api/src/ext.rs',
      '--- a/crates/api/src/ext.rs',
      '+++ b/crates/api/src/ext.rs',
      '@@ -10,3 +10,4 @@ pub fn handler()',
      '-  old()',
      '+  new()',
    ].join('\n');

    const ctx = makeDirectAuditContext({
      spec,
      onLogInfo: (msg) => infoLogs.push(msg),
      diffTrees: async () => [{ path: 'crates/api/src/ext.rs' }],
      diffTreesPatch: async () => patch,
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        sweep += 1;
        if (sweep === 1) {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 1',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
              findings: [
                { id: 'f0-1', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 10, message: 'Initial F_0' },
              ],
            },
          };
        }
        // Every strict-frozen sweep resolves the previous finding and spawns 2 new diff-proven edge-case findings!
        const firstIdx = (sweep - 2) * 2 + 1;
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: `sweep ${sweep} spawns new edge cases`,
            passed: false,
            coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
            findings: [
              {
                id: `spawn-${firstIdx}`,
                severity: 'major',
                category: 'parity',
                filePath: 'crates/api/src/ext.rs',
                line: 11,
                causedByChange: 'crates/api/src/ext.rs::handler',
                message: `Spawned edge case ${firstIdx}`,
              },
              {
                id: `spawn-${firstIdx + 1}`,
                severity: 'major',
                category: 'parity',
                filePath: 'crates/api/src/ext.rs',
                line: 12,
                causedByChange: 'crates/api/src/ext.rs::handler',
                message: `Spawned edge case ${firstIdx + 1}`,
              },
            ],
          },
        };
      },
    });

    const st = auditState.shardStates.get('workspace')!;
    // Sweep 1: establishes F_0 = {f0-1}
    const r1 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '1'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 1 });
    expect(r1.passed).toBe(false);
    expect(st.frozenQueue.size).toBe(1);

    // Sweep 2 (strict-frozen): f0-1 fixed, admits spawn-1 & spawn-2 (budget 2/4), F_0 = 0
    const r2 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '2'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 2 });
    expect(r2.passed).toBe(false);
    expect(r2.findings.map((f) => f.id)).toEqual(['spawn-1', 'spawn-2']);
    expect(st.frozenQueue.size).toBe(0);
    expect(st.strictFrozenRegressionsAdded).toBe(2);

    // Sweep 3 (strict-frozen): spawn-1/2 fixed, admits spawn-3 & spawn-4 (budget 4/4 exhausted!)
    const r3 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 3 });
    expect(r3.passed).toBe(false);
    expect(r3.findings.map((f) => f.id)).toEqual(['spawn-3', 'spawn-4']);
    expect(st.frozenQueue.size).toBe(0);
    expect(st.strictFrozenRegressionsAdded).toBe(4);

    // Sweep 4 (strict-frozen): spawn-3/4 fixed, auditor tries to spawn-5 & spawn-6 -> BOTH dropped by budget -> converges to passed: true!
    const r4 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '4'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 4 });
    expect(prompts[3]).toContain('Strict-frozen new-regression budget for this shard is exhausted');
    expect(r4.passed).toBe(true);
    expect(r4.findings).toEqual([]);
    expect(r4.evidence?.['droppedBudgetExceededCount']).toBe(2);
    expect(st.frozenQueue.size).toBe(0);
    expect(st.activeRegressions.size).toBe(0);
    expect(st.strictFrozenRegressionsAdded).toBe(4);
    expect(infoLogs.some((m) => m.includes('strict-frozen regression budget (4/4)'))).toBe(true);
  });

  it('tracks diff-proven relocated filePath (a.rs -> b.rs) while keeping message immutable so a subsequent unrelated c.rs edit does not falsely drop it as umbrella drift', async () => {
    const spec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 1 });
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const prompts: string[] = [];
    let round = 0;

    const patchB = [
      'diff --git a/crates/api/src/b.rs b/crates/api/src/b.rs',
      '--- a/crates/api/src/b.rs',
      '+++ b/crates/api/src/b.rs',
      '@@ -10,3 +10,4 @@ pub fn moved_fn()',
      '-  0',
      '+  1',
    ].join('\n');
    const patchC = [
      'diff --git a/crates/api/src/c.rs b/crates/api/src/c.rs',
      '--- a/crates/api/src/c.rs',
      '+++ b/crates/api/src/c.rs',
      '@@ -1,2 +1,3 @@ pub fn unrelated_fn()',
      '+  let _ = 1;',
    ].join('\n');

    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async (_from, to) =>
        to.startsWith('2') ? [{ path: 'crates/api/src/b.rs' }] : [{ path: 'crates/api/src/c.rs' }],
      diffTreesPatch: async (_from, to) => (to.startsWith('2') ? patchB : patchC),
      onLaunch: async (req) => {
        prompts.push(req.prompt);
        round += 1;
        if (round === 1) {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 1',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/a.rs'], checkedSymbols: ['moved_fn'] },
              findings: [
                {
                  id: 'f0-reloc',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/api/src/a.rs',
                  line: 10,
                  message: 'ORIGINAL_RELOC_F0: moved_fn returns wrong code',
                },
              ],
            },
          };
        }
        if (round === 2) {
          // Strict-frozen: resolver moved code from a.rs -> b.rs with strict diff-hunk proof.
          // Auditor also mutates wording; filePath MUST update to b.rs while message stays immutable!
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 2 relocated',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/b.rs'], checkedSymbols: ['moved_fn'] },
              findings: [
                {
                  id: 'f0-reloc',
                  severity: 'major',
                  category: 'parity',
                  filePath: 'crates/api/src/b.rs',
                  line: 11,
                  causedByChange: 'crates/api/src/b.rs::moved_fn',
                  message: 'MUTATED_RELOC_MSG: moved_fn in b.rs still wrong',
                },
                {
                  id: 'reg-reloc',
                  severity: 'critical',
                  category: 'correctness',
                  filePath: 'crates/api/src/b.rs',
                  line: 12,
                  causedByChange: 'crates/api/src/b.rs::moved_fn',
                  message: 'MUTATED_REG_MSG: reg_reloc in b.rs',
                },
              ],
            },
          };
        }
        // Round 3: unrelated c.rs edit; auditor re-reports both at b.rs with NO diff on b.rs -> MUST be retained!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'sweep 3 still at b.rs',
            passed: false,
            coverage: { checkedFiles: ['crates/api/src/b.rs'], checkedSymbols: ['moved_fn'] },
            findings: [
              {
                id: 'f0-reloc',
                severity: 'major',
                category: 'parity',
                filePath: 'crates/api/src/b.rs',
                line: 11,
                message: 'Still failing in b.rs',
              },
              {
                id: 'reg-reloc',
                severity: 'critical',
                category: 'correctness',
                filePath: 'crates/api/src/b.rs',
                line: 12,
                message: 'Reg still failing in b.rs',
              },
            ],
          },
        };
      },
    });

    const st = auditState.shardStates.get('workspace')!;
    await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '1'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 1 });
    // Seed an existing active regression at a.rs to verify both F_0 and activeRegressions relocate cleanly.
    st.activeRegressions.set('reg-reloc', {
      id: 'reg-reloc',
      severity: 'critical',
      category: 'correctness',
      filePath: 'crates/api/src/a.rs',
      line: 12,
      message: 'ORIGINAL_RELOC_REG: reg_reloc original message',
    });
    expect(st.frozenQueue.get('f0-reloc')?.filePath).toBe('crates/api/src/a.rs');

    const r2 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '2'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 2 });
    expect(r2.passed).toBe(false);
    expect(r2.findings.map((f) => f.id)).toEqual(['f0-reloc', 'reg-reloc']);
    expect(r2.evidence?.['droppedUmbrellaDriftCount']).toBeUndefined();
    expect(st.frozenQueue.get('f0-reloc')?.filePath).toBe('crates/api/src/b.rs');
    expect(st.frozenQueue.get('f0-reloc')?.message).toBe('ORIGINAL_RELOC_F0: moved_fn returns wrong code');
    expect(st.activeRegressions.get('reg-reloc')?.filePath).toBe('crates/api/src/b.rs');
    expect(st.activeRegressions.get('reg-reloc')?.message).toBe('ORIGINAL_RELOC_REG: reg_reloc original message');

    const r3 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 3 });
    expect(r3.passed).toBe(false);
    expect(r3.findings.map((f) => f.id)).toEqual(['f0-reloc', 'reg-reloc']);
    expect(r3.evidence?.['droppedUmbrellaDriftCount']).toBeUndefined();
    expect(prompts[2]).toContain('ORIGINAL_RELOC_F0: moved_fn returns wrong code');
    expect(prompts[2]).toContain('ORIGINAL_RELOC_REG: reg_reloc original message');
    expect(prompts[2]).toContain('crates/api/src/b.rs');
    expect(prompts[2]).not.toContain('MUTATED_RELOC_MSG');
    expect(prompts[2]).not.toContain('MUTATED_REG_MSG');
  });

  it('snapshots strictFrozenBaselineSize above floor of 4 (F_0.size = 6 shrinking to 1) so budget remains 6 on subsequent sweeps', async () => {
    const spec = makeMinimalSpec({ stage4AuditFreezeAfterSweeps: 1 });
    const auditState = createStage4CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const infoLogs: string[] = [];
    let sweep = 0;

    const patch = [
      'diff --git a/crates/api/src/ext.rs b/crates/api/src/ext.rs',
      '--- a/crates/api/src/ext.rs',
      '+++ b/crates/api/src/ext.rs',
      '@@ -10,3 +10,4 @@ pub fn handler()',
      '-  old()',
      '+  new()',
    ].join('\n');

    const ctx = makeDirectAuditContext({
      spec,
      onLogInfo: (msg) => infoLogs.push(msg),
      diffTrees: async () => [{ path: 'crates/api/src/ext.rs' }],
      diffTreesPatch: async () => patch,
      onLaunch: async () => {
        sweep += 1;
        if (sweep === 1) {
          // Discovery sweep establishes F_0 with 6 blocking findings (above the floor of 4).
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 1 six F_0 findings',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
              findings: Array.from({ length: 6 }, (_, i) => ({
                id: `f0-${i + 1}`,
                severity: 'major',
                category: 'parity',
                filePath: 'crates/api/src/ext.rs',
                line: 10 + i,
                message: `Initial F_0 #${i + 1}`,
              })),
            },
          };
        }
        if (sweep === 2) {
          // First strict-frozen sweep: 5 of 6 F_0 findings fixed (F_0 shrinks 6 -> 1), plus 2 new regressions admitted (2/6).
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 2 shrinks F_0 to 1',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
              findings: [
                { id: 'f0-1', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 10, message: 'Initial F_0 #1' },
                { id: 'reg-1', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 11, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 1' },
                { id: 'reg-2', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 12, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 2' },
              ],
            },
          };
        }
        if (sweep === 3) {
          // Second strict-frozen sweep: admits 3 more regressions (total 5/6 — would have been capped at 4 if budget had shrunk!).
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'sweep 3 admits 3 more regressions',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
              findings: [
                { id: 'reg-3', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 11, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 3' },
                { id: 'reg-4', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 11, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 4' },
                { id: 'reg-5', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 12, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 5' },
              ],
            },
          };
        }
        // Third strict-frozen sweep: 2 more proposed -> admits reg-6 (6/6) and drops reg-7!
        return {
          ok: true,
          output: {
            status: 'completed',
            summary: 'sweep 4 hits budget 6/6',
            passed: false,
            coverage: { checkedFiles: ['crates/api/src/ext.rs'], checkedSymbols: ['handler'] },
            findings: [
              { id: 'reg-6', severity: 'critical', category: 'correctness', filePath: 'crates/api/src/ext.rs', line: 11, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 6' },
              { id: 'reg-7', severity: 'major', category: 'parity', filePath: 'crates/api/src/ext.rs', line: 12, causedByChange: 'crates/api/src/ext.rs::handler', message: 'Reg 7' },
            ],
          },
        };
      },
    });

    const st = auditState.shardStates.get('workspace')!;
    await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '1'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 1 });
    expect(st.frozenQueue.size).toBe(6);
    expect(st.strictFrozenBaselineSize).toBeUndefined();

    const r2 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '2'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 2 });
    expect(r2.passed).toBe(false);
    expect(st.strictFrozenBaselineSize).toBe(6);
    expect(st.frozenQueue.size).toBe(1);
    expect(st.strictFrozenRegressionsAdded).toBe(2);

    const r3 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 3 });
    expect(r3.passed).toBe(false);
    expect(r3.findings.map((f) => f.id)).toEqual(['reg-3', 'reg-4', 'reg-5']);
    expect(r3.evidence?.['droppedBudgetExceededCount']).toBeUndefined();
    expect(st.strictFrozenBaselineSize).toBe(6);
    expect(st.strictFrozenRegressionsAdded).toBe(5);

    const r4 = await runShardedCrossUnitAudit({ ctx, commitOid: 'c'.repeat(40), treeOid: '4'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: false, attempt: 4 });
    expect(r4.passed).toBe(false);
    expect(r4.findings.map((f) => f.id)).toEqual(['reg-6']);
    expect(r4.evidence?.['droppedBudgetExceededCount']).toBe(1);
    expect(st.strictFrozenRegressionsAdded).toBe(6);
    expect(infoLogs.some((m) => m.includes('strict-frozen regression budget (6/6)'))).toBe(true);
  });
});
