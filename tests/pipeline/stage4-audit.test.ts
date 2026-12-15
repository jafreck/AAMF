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
  buildStage4SourceContextSection,
  buildStage4WorkspaceUnitPrefix,
  createStage4CrossUnitAuditState,
  didChangesInvalidateShard,
  evaluateStage4DiffAuditTrigger,
  partitionStage4FailureClusters,
  resolveStage4AuditFreezeAfterSweeps,
  runShardedCrossUnitAudit,
  runStage4DiffAudit,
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

    // Sweep 3 with freezeAfterSweeps = 2 -> strict-frozen (drops ALL unlinked new findings, even missing-export!)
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
    expect(strict.addedToFrozenQueue.map((f) => f.id)).toEqual(['reg-wire-host']);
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
  }): PipelineContext {
    let spanCounter = 0;
    return {
      spec: options.spec,
      getGeneration: () => 0,
      ...(options.signal ? { signal: options.signal } : {}),
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      progress: { notify: () => undefined },
      obligationLedger: { list: () => [] },
      getMcpServers: () => ({}),
      gitRepo: {
        diffTrees: options.diffTrees ?? (async () => []),
        diffTreesPatch: async () => '',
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

  // ─── 4. Source Grounding & Incremental Diff-Scoped Stage 4 Audit ─────────

  it('buildStage4SourceContextSection resolves sourceFiles + boundaryContracts from targetUnitIds, findings (filePath & repairPaths), and changedPaths, caps large lists, and returns undefined when unmatched', () => {
    expect(buildStage4SourceContextSection({})).toBeUndefined();
    expect(
      buildStage4SourceContextSection({ plan: makePlan([]), targetUnitIds: ['core'] }),
    ).toBeUndefined();

    const manyFiles = Array.from({ length: 25 }, (_, i) => `src/core_${i + 1}.c`);
    const secondUnitFiles = Array.from({ length: 25 }, (_, i) => `src/sql_${i + 1}.c`);
    const thirdUnitFiles = Array.from({ length: 5 }, (_, i) => `src/api_${i + 1}.c`);
    const plan: FrozenPlan = {
      ...makePlan([
        { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: manyFiles, dependsOn: [] },
        { id: 'sql', name: 'SQL', targetPath: 'crates/sql', sourceFiles: secondUnitFiles, dependsOn: ['core'] },
        { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: thirdUnitFiles, dependsOn: ['sql'] },
        { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/catalog.c'], dependsOn: ['core'] },
        { id: 'unused', name: 'Unused', targetPath: 'crates/unused', sourceFiles: ['src/unused.c'], dependsOn: [] },
      ]),
      boundaryContracts: [
        ...Array.from({ length: 11 }, (_, i) => ({
          unitId: 'core',
          contract: `Core contract #${i + 1}`,
          ...(i === 0 ? { sharedTypes: ['PageId', 'Txn'] } : {}),
        })),
        { unitId: 'engine', contract: 'Engine catalog contract' },
        { unitId: 'unused', contract: 'Must not appear' },
      ],
    };

    // Unmatched paths / unit IDs return undefined
    expect(
      buildStage4SourceContextSection({
        plan,
        targetUnitIds: ['nonexistent'],
        changedPaths: ['README.md'],
      }),
    ).toBeUndefined();

    // Match api via targetUnitIds, core via findings[].filePath, engine via findings[].repairPaths, sql via changedPaths
    const section = buildStage4SourceContextSection({
      plan,
      targetUnitIds: ['api'],
      findings: [
        {
          id: 'f1',
          severity: 'major',
          category: 'parity',
          filePath: 'crates/core/src/page.rs',
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'Page/catalog mismatch',
        },
      ],
      changedPaths: ['crates/sql/src/parser.rs:42'],
    });

    expect(section).toBeDefined();
    // Units sorted alphabetically: api (5), core (20, +5 more), engine (1), sql (14 left in 40 total budget, +11 more)
    expect(section).toContain('`api` (`crates/api`)');
    expect(section).toContain('`src/api_1.c`');
    expect(section).toContain('`core` (`crates/core`)');
    expect(section).toContain('`src/core_20.c`');
    expect(section).not.toContain('`src/core_21.c`');
    expect(section).toContain('... (+5 more; use Lore MCP to inspect)');
    expect(section).toContain('`engine` (`crates/engine`)');
    expect(section).toContain('`src/catalog.c`');
    expect(section).toContain('`sql` (`crates/sql`)');
    expect(section).toContain('`src/sql_14.c`');
    expect(section).not.toContain('`src/sql_15.c`');
    expect(section).toContain('... (+11 more; use Lore MCP to inspect)');
    expect(section).not.toContain('crates/unused');
    // Boundary contracts capped at 10 and exclude unmatched units
    expect(section).toContain('Core contract #1 (shared types: PageId, Txn)');
    expect(section).toContain('Core contract #10');
    expect(section).not.toContain('Core contract #11');
    expect(section).toContain('... (+2 more boundary contract(s))');
    expect(section).not.toContain('Must not appear');
    // Grounding rule present
    expect(section).toContain('mounted read-only');
  });

  it('evaluateStage4DiffAuditTrigger fires strictly on structural and hard-risk signals with zero magic line counts', () => {
    const plan = makePlan([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
      { id: 'sql', name: 'SQL', targetPath: 'crates/sql', sourceFiles: ['src/sql.c'], dependsOn: ['core'] },
      { id: 'capi', name: 'C-API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: ['sql'], isPublicBoundary: true },
    ]);

    // 1. Single-unit safe-Rust modification (plus comments mentioning unsafe/Mutex) -> NO trigger
    const safePatch = [
      'diff --git a/crates/core/src/engine.rs b/crates/core/src/engine.rs',
      '--- a/crates/core/src/engine.rs',
      '+++ b/crates/core/src/engine.rs',
      '@@ -1,2 +1,5 @@',
      '+// Note: avoids unsafe and Mutex and #[repr(C)]',
      '+pub fn compute(x: i32) -> i32 { x + 1 }',
    ].join('\n');
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [{ path: 'crates/core/src/engine.rs', status: 'M' }],
        patch: safePatch,
        plan,
      }),
    ).toEqual({
      shouldAudit: false,
      reasons: [],
      changedProductionFiles: ['crates/core/src/engine.rs'],
    });

    // 2. Test-only addition (even adding unsafe/Mutex) -> NO trigger
    const testOnlyPatch = [
      'diff --git a/crates/core/tests/foo_test.rs b/crates/core/tests/foo_test.rs',
      '--- /dev/null',
      '+++ b/crates/core/tests/foo_test.rs',
      '@@ -0,0 +1,2 @@',
      '+unsafe fn test_helper() {}',
      '+let m = std::sync::Mutex::new(0);',
    ].join('\n');
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [{ path: 'crates/core/tests/foo_test.rs', status: 'A' }],
        patch: testOnlyPatch,
        plan,
      }),
    ).toEqual({
      shouldAudit: false,
      reasons: [],
      changedProductionFiles: [],
    });

    // 2c. Deleted-only production files (including public-boundary or across 2 units) -> NO trigger
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [
          { path: 'crates/capi/src/dead_shim.rs', status: 'D' },
          { path: 'crates/core/src/unused.rs', status: 'D' },
        ],
        patch: '',
        plan,
      }),
    ).toEqual({
      shouldAudit: false,
      reasons: [],
      changedProductionFiles: [],
    });

    // 2b. Safe production edit + unsafe test addition in same round -> still NO trigger
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [
          { path: 'crates/core/src/engine.rs', status: 'M' },
          { path: 'crates/core/tests/foo_test.rs', status: 'A' },
        ],
        patch: `${safePatch}\n${testOnlyPatch}`,
        plan,
      }),
    ).toEqual({
      shouldAudit: false,
      reasons: [],
      changedProductionFiles: ['crates/core/src/engine.rs'],
    });

    // 3. New production file added -> triggers 'new-production-file'
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [{ path: 'crates/core/src/new_mod.rs', status: 'A' }],
        patch: 'diff --git a/crates/core/src/new_mod.rs b/crates/core/src/new_mod.rs\n+++ b/crates/core/src/new_mod.rs\n+pub fn fresh() {}\n',
        plan,
      }),
    ).toEqual({
      shouldAudit: true,
      reasons: ['new-production-file'],
      changedProductionFiles: ['crates/core/src/new_mod.rs'],
    });

    // 4. Cross-unit seam edit spanning 2 units -> triggers 'cross-unit-seam-edit'
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [
          { path: 'crates/core/src/engine.rs', status: 'M' },
          { path: 'crates/sql/src/parser.rs', status: 'M' },
        ],
        patch: safePatch,
        plan,
      }),
    ).toEqual({
      shouldAudit: true,
      reasons: ['cross-unit-seam-edit'],
      changedProductionFiles: ['crates/core/src/engine.rs', 'crates/sql/src/parser.rs'],
    });

    // 5. Public-boundary unit edit -> triggers 'public-boundary-edit'
    expect(
      evaluateStage4DiffAuditTrigger({
        diffs: [{ path: 'crates/capi/src/lib.rs', status: 'M' }],
        patch: 'diff --git a/crates/capi/src/lib.rs b/crates/capi/src/lib.rs\n+++ b/crates/capi/src/lib.rs\n+pub fn api_ok() -> i32 { 0 }\n',
        plan,
      }),
    ).toEqual({
      shouldAudit: true,
      reasons: ['public-boundary-edit'],
      changedProductionFiles: ['crates/capi/src/lib.rs'],
    });

    // 6. Single-unit hard risk: Mutex, unsafe, #[cfg(target_os = ...)], #[repr(C)]
    for (const [snippet, expectedReason] of [
      ['+let lock = Mutex::new(1);', 'concurrency-unsafe-or-platform'],
      ['+unsafe { ptr::read(p) }', 'concurrency-unsafe-or-platform'],
      ['+#[cfg(target_os = "linux")]', 'concurrency-unsafe-or-platform'],
      ['+#[repr(C)]', 'wire-format-or-external-abi'],
    ] as const) {
      const patch = [
        'diff --git a/crates/core/src/engine.rs b/crates/core/src/engine.rs',
        '--- a/crates/core/src/engine.rs',
        '+++ b/crates/core/src/engine.rs',
        '@@ -1 +1,2 @@',
        snippet,
      ].join('\n');
      const res = evaluateStage4DiffAuditTrigger({
        diffs: [{ path: 'crates/core/src/engine.rs', status: 'M' }],
        patch,
        plan,
      });
      expect(res.shouldAudit).toBe(true);
      expect(res.reasons).toContain(expectedReason);
    }

    // 7. Language pack custom ffiPatterns also trigger via shared risk-gate helper
    const packRes = evaluateStage4DiffAuditTrigger({
      diffs: [{ path: 'crates/core/src/engine.rs', status: 'M' }],
      patch: 'diff --git a/crates/core/src/engine.rs b/crates/core/src/engine.rs\n+++ b/crates/core/src/engine.rs\n+custom_native_bridge();\n',
      plan,
      languagePack: { policyPatterns: { ffiPatterns: ['custom_native_bridge'] } },
    });
    expect(packRes.shouldAudit).toBe(true);
    expect(packRes.reasons).toContain('concurrency-unsafe-or-platform');
  });

  it('runStage4DiffAudit filters waivers & minor findings, includes triggerReasons and Upstream Source Context, tolerates transient failures, and respects cancellation', async () => {
    const spec = makeMinimalSpec({
      waivers: [
        { id: 'w-diff', scope: 'audit-debt:core:waived-1', reason: 'Known variance' },
      ],
    });
    const plan = makePlan([
      { id: 'core', name: 'Core', targetPath: 'crates/core', sourceFiles: ['src/core.c'], dependsOn: [] },
    ]);

    let capturedTargetFiles: readonly string[] | undefined;
    let capturedSections: Record<string, string> | undefined;
    let leaseReleased = 0;
    const spanKinds: string[] = [];

    const makeCtx = (
      onLaunch: Parameters<typeof makeDirectAuditContext>[0]['onLaunch'],
      signal?: AbortSignal,
    ): PipelineContext => {
      const base = makeDirectAuditContext({
        spec,
        ...(signal ? { signal } : {}),
        onLaunch,
        onLeaseRelease: () => {
          leaseReleased += 1;
        },
        onSpanStart: (kind) => {
          spanKinds.push(kind);
          return `sp-${spanKinds.length}`;
        },
      });
      return {
        ...base,
        frozenPlan: plan,
        promptAssembler: {
          assemble: async (req: {
            taskContext?: { targetFiles?: readonly string[]; extraSections?: Record<string, string> };
          }) => {
            capturedTargetFiles = req.taskContext?.targetFiles;
            capturedSections = req.taskContext?.extraSections;
            return { combinedPrompt: JSON.stringify(req.taskContext?.extraSections ?? {}) };
          },
        },
      } as unknown as PipelineContext;
    };

    // 1. Happy path with waived + minor + blocking findings
    const res1 = await runStage4DiffAudit({
      ctx: makeCtx(async () => ({
        ok: true,
        output: {
          status: 'completed',
          summary: 'Found diff issues',
          passed: false,
          coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['run'] },
          findings: [
            { id: 'waived-1', severity: 'critical', category: 'parity', filePath: 'crates/core/src/lib.rs', message: 'Waived' },
            { id: 'minor-1', severity: 'minor', category: 'style', filePath: 'crates/core/src/lib.rs', message: 'Style nit' },
            { id: 'real-bug', severity: 'major', category: 'unwired-integration', filePath: 'crates/core/src/lib.rs', line: 12, message: 'Silent no-op fallback' },
          ],
        },
      })),
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      scopeLabel: 'verified',
      round: 1,
      changedProductionFiles: ['crates/core/src/lib.rs'],
      triggerReasons: ['new-production-file', 'concurrency-unsafe-or-platform'],
      patch: 'diff --git a/crates/core/src/lib.rs b/crates/core/src/lib.rs\n+fn x() {}\n',
    });

    expect(spanKinds).toEqual(['stage4-diff-audit']);
    expect(leaseReleased).toBe(1);
    expect(capturedTargetFiles).toEqual(['crates/core/src/lib.rs']);
    expect(capturedSections?.['Diff-Scoped Stage 4 Audit Scope']).toContain(
      'triggered by: new-production-file, concurrency-unsafe-or-platform',
    );
    expect(capturedSections?.['Upstream Source Context']).toContain('`src/core.c`');
    expect(res1.blockingFindings.map((f) => f.id)).toEqual(['real-bug']);
    expect(res1.gateResult?.gateName).toBe('verified-diff-audit');
    expect(res1.gateResult?.passed).toBe(false);
    expect(res1.gateResult?.findings.map((f) => f.id)).toEqual(['real-bug']);
    expect(res1.gateResult?.evidence?.triggerReasons).toEqual([
      'new-production-file',
      'concurrency-unsafe-or-platform',
    ]);

    // 2. Transient provider failure returns empty blockingFindings without throwing
    const res2 = await runStage4DiffAudit({
      ctx: makeCtx(async () => ({
        ok: false,
        errorKind: 'transport',
        error: 'HTTP 422 transient error',
      })),
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      scopeLabel: 'verified',
      round: 2,
      changedProductionFiles: ['crates/core/src/lib.rs'],
      triggerReasons: ['new-production-file'],
      patch: '+fn x() {}\n',
    });
    expect(res2.blockingFindings).toEqual([]);
    expect(res2.gateResult).toBeUndefined();
    expect(leaseReleased).toBe(2);

    // 3. Cancellation throws cleanly
    const ac = new AbortController();
    ac.abort();
    await expect(
      runStage4DiffAudit({
        ctx: makeCtx(async () => ({ ok: true, output: {} }), ac.signal),
        commitOid: 'a'.repeat(40),
        treeOid: 'b'.repeat(40),
        scopeLabel: 'verified',
        round: 3,
        changedProductionFiles: ['crates/core/src/lib.rs'],
        triggerReasons: ['new-production-file'],
        patch: '+fn x() {}\n',
      }),
    ).rejects.toThrow(/cancelled/i);

    // 4. Strips test-file diff --git sections before truncation and avoids splitting UTF-16 surrogate pairs
    const hugeTestSection = [
      'diff --git a/crates/core/tests/huge_test.rs b/crates/core/tests/huge_test.rs',
      '--- a/crates/core/tests/huge_test.rs',
      '+++ b/crates/core/tests/huge_test.rs',
      '@@ -0,0 +1,1 @@',
      `+${'T'.repeat(20_000)}`,
    ].join('\n');
    const prodHeader = [
      'diff --git a/crates/core/src/lib.rs b/crates/core/src/lib.rs',
      '--- a/crates/core/src/lib.rs',
      '+++ b/crates/core/src/lib.rs',
      '@@ -0,0 +1,1 @@',
      '+// PROD_SENTINEL ',
    ].join('\n');
    // Place UTF-16 surrogate pair '🚀' (2 code units) so its high surrogate lands exactly at index 15_999 (the 16_000 boundary!)
    const padLen = 15_999 - prodHeader.length;
    const mixedPatch = `${hugeTestSection}\n${prodHeader}${'p'.repeat(padLen)}🚀TRAILING_AFTER_EMOJI`;

    await runStage4DiffAudit({
      ctx: makeCtx(async () => ({
        ok: true,
        output: {
          status: 'completed',
          summary: 'clean',
          passed: true,
          coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['run'] },
          findings: [],
        },
      })),
      commitOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      scopeLabel: 'verified',
      round: 4,
      changedProductionFiles: ['crates/core/src/lib.rs'],
      triggerReasons: ['public-boundary-edit'],
      patch: mixedPatch,
    });

    const scopeText = capturedSections?.['Diff-Scoped Stage 4 Audit Scope'] ?? '';
    expect(scopeText).not.toContain('huge_test.rs');
    expect(scopeText).toContain('PROD_SENTINEL');
    expect(scopeText).toContain('... [truncated ');
    // Extract the diff fence content and verify no lone high surrogate exists anywhere
    const fenceMatch = /```diff\n([\s\S]*?)\n```/.exec(scopeText);
    expect(fenceMatch?.[1]).toBeDefined();
    const diffBody = fenceMatch![1]!;
    for (let i = 0; i < diffBody.length; i++) {
      const code = diffBody.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = diffBody.charCodeAt(i + 1);
        expect(next).toBeGreaterThanOrEqual(0xdc00);
        expect(next).toBeLessThanOrEqual(0xdfff);
      }
    }
  });

  it('triggers Stage 4 diff-scoped audit on structural/risk-gate signals, grounds serial resolvers with Upstream Source Context, forwards blocking findings once, and tolerates transient diff-audit errors', async () => {
    const root = await makeTempDir('stage4-diff-audit-e2e');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-diff-audit-e2e',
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
        maxStage4Rounds: 6,
        stage4ParallelWidth: 1,
      },
      policy: {
        waivers: [
          { id: 'w-core-diff', scope: 'audit-debt:u1:waived-diff-item', reason: 'Waived diff finding' },
        ],
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const resolverPrompts: string[] = [];
    const diffAuditPrompts: string[] = [];
    let crossUnitAuditCalls = 0;

    const sandbox = createMockSandbox(
      async (req) => {
        if (req.role === 'architect') {
          return {
            json: {
              status: 'completed',
              summary: 'Arch',
              outputFiles: [],
              units,
              patterns: '# Patterns',
              boundaryContracts: [{ unitId: 'u1', contract: 'Core parity contract' }],
              ownershipSketch: {},
            },
          };
        }
        if (req.role === 'implementer') {
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { 0 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Impl u1',
              taskId: req.taskId!,
              implementedFiles: ['crates/u1/src/impl_u1.rs'],
              testFiles: ['crates/u1/src/impl_u1.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.prompt.includes('Diff-Scoped Stage 4 Audit Scope')) {
            diffAuditPrompts.push(req.prompt);
            // Diff audit #1 (after Round 1 new production file + Mutex): returns 1 waived + 1 real blocking finding
            if (diffAuditPrompts.length === 1) {
              return {
                json: {
                  status: 'completed',
                  summary: 'Diff audit flagged silent fallback',
                  passed: false,
                  coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
                  findings: [
                    {
                      id: 'waived-diff-item',
                      severity: 'major',
                      category: 'parity',
                      filePath: 'crates/u1/src/impl_u1.rs',
                      message: 'Waived item must be filtered out',
                    },
                    {
                      id: 'diff-noop-hook',
                      severity: 'critical',
                      category: 'unwired-integration',
                      filePath: 'crates/u1/src/impl_u1.rs',
                      line: 5,
                      message: 'Silent no-op hook left in production path',
                    },
                  ],
                },
              };
            }
            // Diff audit #2 (after Round 3 #[repr(C)] hard-risk edit): transient failure -> MUST NOT abort convergence!
            return { failExit: 1, stderr: 'transient 422 provider error' };
          }

          if (req.prompt.includes('Cross-Unit Final Audit Scope')) {
            crossUnitAuditCalls += 1;
            const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
            // Fail first cross-unit audit to verify isAuditOnlyFailure new production file does NOT trigger duplicate diff audit!
            if (!content.includes('AUDIT_FINAL_OK')) {
              return {
                json: {
                  status: 'completed',
                  summary: 'Need final marker',
                  passed: false,
                  coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
                  findings: [
                    {
                      id: 'final-seam',
                      severity: 'major',
                      category: 'parity',
                      filePath: 'crates/u1/src/impl_u1.rs',
                      message: 'Add AUDIT_FINAL_OK',
                    },
                  ],
                },
              };
            }
            return {
              json: {
                status: 'completed',
                summary: 'Cross-unit clean',
                passed: true,
                coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
                findings: [],
              },
            };
          }

          return {
            json: {
              status: 'completed',
              summary: 'Stage 3 clean',
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }

        if (req.role === 'resolver') {
          resolverPrompts.push(req.prompt);
          const idx = resolverPrompts.length;
          if (idx === 1) {
            // Round 1: new production file + Mutex -> triggers diff audit #1!
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ROUND_1\nuse std::sync::Mutex;\npub fn run_u1() -> i32 { let _m = Mutex::new(1); 1 }\n',
            );
            await writeTargetFile(req.cwd, 'crates/u1/src/hook.rs', 'pub fn hook_fn() -> i32 { 1 }\n');
          } else if (idx === 2) {
            // Round 2: single-unit safe-Rust modification + new test file -> MUST NOT trigger diff audit!
            const existing = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', existing.replace('// ROUND_1', '// ROUND_2'));
            await writeTargetFile(
              req.cwd,
              'crates/u1/tests/big_test.rs',
              '#[test] fn t_1() { let _m = std::sync::Mutex::new(0); assert_eq!(1, 1); }\n',
            );
          } else if (idx === 3) {
            // Round 3: wire/ABI hard-risk edit (#[repr(C)]) fixing oracle -> triggers diff audit #2 (transient error, tolerated!)
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ORACLE_PASS\n#[repr(C)]\npub struct WireHdr { pub magic: u32 }\npub fn run_u1() -> i32 { 42 }\n',
            );
          } else {
            // Round 4 (isAuditOnlyFailure): new production file -> MUST NOT trigger duplicate diff audit!
            await writeTargetFile(
              req.cwd,
              'crates/u1/src/impl_u1.rs',
              '// ORACLE_PASS AUDIT_FINAL_OK\npub fn run_u1() -> i32 { 42 }\n',
            );
            await writeTargetFile(req.cwd, 'crates/u1/src/audit_fix.rs', 'pub fn audit_fix() {}\n');
          }
          return {
            json: {
              status: 'completed',
              summary: `Resolver round ${idx}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }

        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (content.includes('ORACLE_PASS')) {
            return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
          }
          const roundTag = content.includes('ROUND_2') ? 'r2' : content.includes('ROUND_1') ? 'r1' : 'r0';
          return {
            exitCode: 1,
            stdout: '',
            stderr: `  [FAIL] crates/u1/src/impl_u1.rs: oracle mismatch (${roundTag})\n`,
            durationMs: 1,
            timedOut: false,
          };
        }
        return undefined;
      },
    );

    const runtime = new AamfRuntime(spec, {
      runId: 'run-diff-audit-e2e',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(crossUnitAuditCalls).toBe(2);
    // Only Round 1 (new-production-file + concurrency) and Round 3 (wire-format-or-external-abi) triggered diff-audit!
    expect(diffAuditPrompts).toHaveLength(2);
    expect(diffAuditPrompts[0]).toContain('triggered by: new-production-file, concurrency-unsafe-or-platform');
    expect(diffAuditPrompts[0]).toContain('Upstream Source Context');
    expect(diffAuditPrompts[0]).toContain('`src/core.c`');
    expect(diffAuditPrompts[1]).toContain('triggered by: wire-format-or-external-abi');

    expect(resolverPrompts).toHaveLength(4);
    // Every serial resolver received Upstream Source Context with mapped source file & boundary contract
    expect(resolverPrompts[0]).toContain('Upstream Source Context');
    expect(resolverPrompts[0]).toContain('`src/core.c`');
    expect(resolverPrompts[0]).toContain('Core parity contract');
    // Round 2 resolver received Round 1's blocking diff-audit finding (and NOT the waived one!)
    expect(resolverPrompts[1]).toContain('Diff-Scoped Audit Findings from Previous Round');
    expect(resolverPrompts[1]).toContain('Silent no-op hook left in production path');
    expect(resolverPrompts[1]).not.toContain('Waived item must be filtered out');
    // Round 3 resolver did NOT receive stale Round 1 diff-audit findings again
    expect(resolverPrompts[2]).not.toContain('Diff-Scoped Audit Findings from Previous Round');

    // Verify verified-diff-audit gate row and stage4-diff-audit spans were persisted in run.db
    const ledger = new RunLedger(join(stateDir, 'run.db'), { readOnly: true });
    try {
      const diffAuditSpans = ledger.listSpans({ stage: 4 }).filter((s) => s.kind === 'stage4-diff-audit');
      expect(diffAuditSpans).toHaveLength(2);
      const diffAuditGates = ledger
        .listGateResults({ scopeKind: 'stage', scopeId: 'verified' })
        .filter((g) => g.gateName === 'verified-diff-audit');
      expect(diffAuditGates).toHaveLength(1);
      expect(diffAuditGates[0]?.passed).toBe(false);
    } finally {
      ledger.close();
    }
  });

  it('skips incremental Stage 4 diff-scoped audit for large single-unit safe-Rust modifications without structural or hard-risk signals', async () => {
    const root = await makeTempDir('stage4-diff-audit-safe-skip');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-diff-audit-safe-skip',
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
        maxStage4Rounds: 3,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];
    let diffAuditCalls = 0;

    const sandbox = createMockSandbox(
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
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { 0 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Impl u1',
              taskId: req.taskId!,
              implementedFiles: ['crates/u1/src/impl_u1.rs'],
              testFiles: ['crates/u1/src/impl_u1.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.prompt.includes('Diff-Scoped Stage 4 Audit Scope')) {
            diffAuditCalls += 1;
          }
          return {
            json: {
              status: 'completed',
              summary: 'Audit ok',
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        if (req.role === 'resolver') {
          // 300 lines of purely safe single-unit Rust -> zero structural/risk signals -> MUST NOT trigger diff audit!
          const bigBody = Array.from({ length: 300 }, (_, i) => `pub fn fn_${i}() -> i32 { ${i} }`).join('\n');
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', `// ORACLE_PASS\n${bigBody}\npub fn run_u1() -> i32 { 42 }\n`);
          return {
            json: {
              status: 'completed',
              summary: 'Large safe fix',
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: ['crates/u1/src/impl_u1.rs'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (content.includes('ORACLE_PASS')) {
            return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
          }
          return { exitCode: 1, stdout: '', stderr: '  [FAIL] crates/u1/src/impl_u1.rs: mismatch\n', durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const runtime = new AamfRuntime(spec, {
      runId: 'run-diff-audit-safe-skip',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(diffAuditCalls).toBe(0);
  });

  it('retains pendingDiffAuditFindings across a zero-edit round and clears them only after edits are promoted', async () => {
    const root = await makeTempDir('stage4-diff-audit-zero-edit-retention');
    const sourceDir = join(root, 'source');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(join(sourceDir, 'src'), { recursive: true });
    await writeFile(join(sourceDir, 'src/core.c'), 'int core_fn(int x) { return x + 1; }\n');

    const spec = parseMigrationSpec({
      projectName: 'stage4-diff-audit-zero-edit',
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
        maxStage4Rounds: 6,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 1 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const units: CompilationUnitSpec[] = [
      { id: 'u1', name: 'Core', targetPath: 'crates/u1', sourceFiles: ['src/core.c'], dependsOn: [] },
    ];

    const resolverPrompts: string[] = [];
    let diffAuditCalls = 0;

    const sandbox = createMockSandbox(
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
          await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', 'pub fn run_u1() -> i32 { 0 }\n');
          return {
            json: {
              status: 'completed',
              summary: 'Impl u1',
              taskId: req.taskId!,
              implementedFiles: ['crates/u1/src/impl_u1.rs'],
              testFiles: ['crates/u1/src/impl_u1.rs'],
              dischargedPlaceholders: [],
            },
          };
        }
        if (req.role === 'auditor') {
          if (req.prompt.includes('Diff-Scoped Stage 4 Audit Scope')) {
            diffAuditCalls += 1;
            return {
              json: {
                status: 'completed',
                summary: 'Diff audit flagged defect',
                passed: false,
                coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
                findings: [
                  {
                    id: 'diff-survive-zero-edit',
                    severity: 'critical',
                    category: 'parity',
                    filePath: 'crates/u1/src/impl_u1.rs',
                    line: 3,
                    message: 'Must survive zero-edit round',
                  },
                ],
              },
            };
          }
          return {
            json: {
              status: 'completed',
              summary: 'Audit ok',
              passed: true,
              coverage: { checkedFiles: ['crates/u1/src/impl_u1.rs'], checkedSymbols: ['run_u1'] },
              findings: [],
            },
          };
        }
        if (req.role === 'resolver') {
          resolverPrompts.push(req.prompt);
          const idx = resolverPrompts.length;
          if (idx === 1) {
            // Round 1: adds new production file -> triggers diff audit producing `diff-survive-zero-edit`
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', '// R1\npub fn run_u1() -> i32 { 1 }\n');
            await writeTargetFile(req.cwd, 'crates/u1/src/extra.rs', 'pub fn extra() -> i32 { 1 }\n');
          } else if (idx === 2) {
            // Round 2: ZERO edits -> pendingDiffAuditFindings MUST be retained for Round 3!
          } else if (idx === 3) {
            // Round 3: single-unit safe edit -> promotes edit & clears pendingDiffAuditFindings without re-triggering diff audit!
            const existing = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', existing.replace('// R1', '// R3'));
          } else {
            // Round 4: safe edit fixing oracle
            const existing = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8');
            await writeTargetFile(req.cwd, 'crates/u1/src/impl_u1.rs', existing.replace('// R3', '// ORACLE_PASS'));
          }
          return {
            json: {
              status: 'completed',
              summary: `Resolver round ${idx}`,
              resolvedFindingIds: [],
              unresolvedFindingIds: [],
              modifiedFiles: idx === 2 ? [] : ['crates/u1/src/impl_u1.rs'],
            },
          };
        }
        return { json: { status: 'completed', summary: 'ok' } };
      },
      async (req) => {
        if (req.command === 'verify-oracle') {
          const content = await readFile(join(req.cwd, 'crates/u1/src/impl_u1.rs'), 'utf-8').catch(() => '');
          if (content.includes('ORACLE_PASS')) {
            return { exitCode: 0, stdout: 'oracle ok\n', stderr: '', durationMs: 1, timedOut: false };
          }
          const tag = content.includes('// R3') ? 'r3' : content.includes('// R1') ? 'r1' : 'r0';
          return { exitCode: 1, stdout: '', stderr: `  [FAIL] crates/u1/src/impl_u1.rs: mismatch (${tag})\n`, durationMs: 1, timedOut: false };
        }
        return undefined;
      },
    );

    const runtime = new AamfRuntime(spec, {
      runId: 'run-diff-audit-zero-edit',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/core.c', symbolName: 'core_fn' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('completed');
    expect(diffAuditCalls).toBe(1);
    expect(resolverPrompts).toHaveLength(4);
    // Round 2 receives finding from Round 1's diff audit, makes zero edits
    expect(resolverPrompts[1]).toContain('Must survive zero-edit round');
    // Round 3 STILL receives the finding because Round 2 promoted zero edits!
    expect(resolverPrompts[2]).toContain('Must survive zero-edit round');
    // Round 4 does NOT receive it because Round 3 promoted edits!
    expect(resolverPrompts[3]).not.toContain('Must survive zero-edit round');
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
});
