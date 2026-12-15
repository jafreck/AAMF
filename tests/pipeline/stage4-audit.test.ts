/**
 * Focused regression tests for Stage 4 Sharded Seam Cross-Unit Audits and
 * Per-Shard Staged Causal Freeze (`src/pipeline/stage4-audit.ts`).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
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
  AamfRuntime,
  applyStage4ShardCausalFilter,
  buildStage4AuditShardPromptSections,
  buildStage4CrossUnitAuditShards,
  didChangesInvalidateShard,
  partitionStage4FailureClusters,
  resolveStage4AuditFreezeAfterSweeps,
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

const SCRATCH_ROOT = join(process.cwd(), 'tmp', 'pipeline-tests', 'stage4-audit');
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

afterEach(async () => {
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

describe('Stage 4 sharded cross-unit audit & staged causal freeze', () => {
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
});
