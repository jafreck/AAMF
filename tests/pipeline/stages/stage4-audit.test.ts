/**
 * Focused regression tests for Stage 4 Sharded Seam Cross-Unit Audits and
 * Per-Shard Staged Causal Freeze (`src/pipeline/stage4-audit.ts`).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildCodebaseSummary, openDb } from '@jafreck/lore';
import { AgentLauncher } from '../../../src/agents/index.js';
import {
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
  AamfRuntime,
  buildStage5AuditShardPromptSections,
  buildStage5CrossUnitAuditShards,
  buildStage4WorkspaceUnitPrefix,
  collectStage4DiffHotspotFiles,
  collectStage5UnitAuditFiles,
  createStage5CrossUnitAuditState,
  didChangesInvalidateShard,
  hydrateStage5AuditState,
  partitionStage4FailureClusters,
  partitionStage5AuditShardObligations,
  runShardedCrossUnitAudit,
  selectStage5AuditShardObligations,
  serializeStage5AuditState,
  type PipelineContext,
} from '../../../src/pipeline/index.js';
import {
  parseMigrationSpec,
  type AgentRole,
  type CompilationUnitSpec,
  type FrozenPlan,
  type GateResult,
  type MigrationSpec,
  type ObligationRecord,
  type SandboxExecRequest,
  type SandboxExecResult,
  type SandboxExecutor,
} from '../../../src/spec/index.js';
import type { AuditFileInfo } from '../../../src/verification/index.js';
import { RunLedger } from '../../../src/workspace/index.js';
import * as workspacePaths from '../../../src/workspace/paths.js';
import { createKeyedFakeWorkspace } from '../../helpers/fake-git-workspace.js';
import { isMemoryPath, newMemoryWorkspaceRoot } from '../../helpers/memory-workspace-fs.js';
import { ScriptedMigrationIO } from '../../helpers/scripted-migration-io.js';

const SCRATCH_ROOT = newMemoryWorkspaceRoot();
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
    verification: {},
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
      const wdb = openDb(isMemoryPath(dbPath) ? ':memory:' : dbPath);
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
        const summary = buildCodebaseSummary(wdb, { branch: spec.source.branch });
        const graph = extractSourceGraphSnapshot(wdb, {
          branch: spec.source.branch,
          rootDir: sourceRoot,
        });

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
      } finally {
        wdb.close();
      }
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

    const noPlanShards = buildStage5CrossUnitAuditShards(undefined, spec, obs);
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
    const singleShards = buildStage5CrossUnitAuditShards(singlePlan, spec, obs);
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

    const shards = buildStage5CrossUnitAuditShards(makePlan(units), spec, routedObs);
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
    const shards = buildStage5CrossUnitAuditShards(makePlan(units), spec, []);
    expect(shards).toHaveLength(1);
    expect(shards[0]!.id).toBe('workspace-seam');
    expect(shards[0]!.watchedPaths).toEqual(['*']);
    expect(didChangesInvalidateShard(shards[0]!, new Set(['crates/u1/src/lib.rs']), ['crates/u1', 'crates/u2'])).toBe(true);
  });

  it('sub-shards oversized public-boundary and integrator seam units via buildUnitAuditShards with tight watchedPaths, upstream provenance, and Stage 4 diff hotspots', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['src/leaf_a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['src/leaf_b.c'], dependsOn: [] },
      { id: 'small-api', name: 'Small API', targetPath: 'crates/small-api', sourceFiles: ['src/small.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
      { id: 'big-engine', name: 'Big Engine', targetPath: 'crates/big-engine', sourceFiles: ['src/vm.c', 'src/exec.c'], dependsOn: ['leaf-a', 'leaf-b'] },
    ];
    const plan: FrozenPlan = {
      ...makePlan(units),
      tasks: [
        {
          id: 't-vm',
          unitId: 'big-engine',
          name: 'VM core',
          description: 'vm',
          sourceFiles: ['src/vm.c'],
          sourceRanges: [{ filePath: 'src/vm.c', startLine: 1, endLine: 3000 }],
          symbolNames: ['vm_step'],
          ownedPaths: ['crates/big-engine/src/vm/part1.rs', 'crates/big-engine/src/vm/part2.rs'],
          dependsOn: [],
          difficulty: 'high',
          estimatedLines: 3000,
          acceptanceCriteria: [],
        },
        {
          id: 't-exec',
          unitId: 'big-engine',
          name: 'Exec engine',
          description: 'exec',
          sourceFiles: ['src/exec.c'],
          sourceRanges: [{ filePath: 'src/exec.c', startLine: 100, endLine: 2800 }],
          symbolNames: ['exec_run'],
          ownedPaths: ['crates/big-engine/src/exec/run.rs'],
          dependsOn: [],
          difficulty: 'high',
          estimatedLines: 2700,
          acceptanceCriteria: [],
        },
      ],
      boundaryContracts: [{ unitId: 'big-engine', contract: 'Host VFS contract', sharedTypes: ['VfsHost'] }],
      cycleBreaks: [{ fromUnit: 'big-engine', toUnit: 'small-api', contract: 'Callback bridge' }],
    };

    const unitAuditFiles = new Map<string, AuditFileInfo[]>([
      ['small-api', [{ path: 'crates/small-api/src/lib.rs', estimatedLines: 400 }]],
      [
        'big-engine',
        [
          { path: 'crates/big-engine/src/exec/run.rs', estimatedLines: 12_000 },
          { path: 'crates/big-engine/src/vm/part1.rs', estimatedLines: 9_000 },
          { path: 'crates/big-engine/src/vm/part2.rs', estimatedLines: 8_000 },
        ],
      ],
    ]);
    const stage4Hotspots = new Set(['crates/big-engine/src/vm/part2.rs']);

    const shards = buildStage5CrossUnitAuditShards(plan, spec, [], {
      unitAuditFiles,
      stage4HotspotFiles: stage4Hotspots,
    });

    // Small unit stays a single clean shard without :s<N> suffix
    expect(shards.some((s) => s.id === 'public-boundary:small-api')).toBe(true);
    // Stage 5 packs seam sub-shards to ~20k LOC (not the 5k Stage 3 unit-audit budget): 29k LOC -> 2 shards
    const engineSubs = shards.filter((s) => s.id.startsWith('integrator:big-engine:s'));
    expect(engineSubs).toHaveLength(2);
    expect(engineSubs.map((s) => s.id)).toEqual(engineSubs.map((_, i) => `integrator:big-engine:s${i + 1}`));

    const execSub = engineSubs.find((s) => s.assignedFiles?.includes('crates/big-engine/src/exec/run.rs'))!;
    const vmSub = engineSubs.find((s) => s.assignedFiles?.includes('crates/big-engine/src/vm/part2.rs'))!;
    expect(execSub).toBeDefined();
    expect(vmSub).toBeDefined();

    // Tight watchedPaths: only assigned files + direct upstream dependency target paths (NOT sibling sub-shard files!)
    expect(execSub.watchedPaths).toEqual([
      'crates/big-engine/src/exec/run.rs',
      'crates/leaf-a',
      'crates/leaf-b',
    ]);
    expect(execSub.watchedPaths).not.toContain('crates/big-engine/src/vm/part2.rs');
    expect(execSub.scopeInstructions).toContain('src/exec.c:100-2800');
    expect(execSub.scopeInstructions).toContain('Host VFS contract (shared types: VfsHost)');
    expect(execSub.scopeInstructions).toContain('Callback bridge');
    expect(execSub.stage4HotspotFiles).toBeUndefined();

    // VM sub-shard sees its mapped sourceRanges AND Stage 4 diff hotspot!
    expect(vmSub.scopeInstructions).toContain('src/vm.c:1-3000');
    expect(vmSub.stage4HotspotFiles).toEqual(['crates/big-engine/src/vm/part2.rs']);
    expect(vmSub.scopeInstructions).toContain('Stage 4 diff hotspots');
    expect(vmSub.scopeInstructions).toContain('crates/big-engine/src/vm/part2.rs');
    const unitPaths = units.map((u) => u.targetPath);
    for (const path of ['crates/big-engine/Cargo.toml', 'crates/big-engine/src/new.rs']) {
      expect(engineSubs.some((s) => didChangesInvalidateShard(s, new Set([path]), unitPaths))).toBe(true);
    }
    const dep = 'crates/leaf-a/src/wire.rs';
    expect(engineSubs.filter((s) => didChangesInvalidateShard(s, new Set([dep]), unitPaths))).toHaveLength(1);
    expect(didChangesInvalidateShard(vmSub, new Set([dep]), unitPaths, [dep])).toBe(true);
  });

  it('collects live production files (excluding tests/manifests/lockfiles) and Stage 4 diff hotspots between latest cut-* and safe/oracle', async () => {
    const units: CompilationUnitSpec[] = [
      { id: 'leaf', name: 'Leaf', targetPath: 'crates/leaf', sourceFiles: ['leaf.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf'], isPublicBoundary: true },
    ];
    const blobs = new Map<string, string>([
      ['b-prod', 'pub fn a() {}\npub fn b() {}\npub fn c() {}\n'],
      ['b-test', 'fn test_it() {}\n'],
      ['b-manifest', '[package]\nname = "api"\n'],
      ['b-bin', 'abc\0def'],
    ]);
    const fakeCtx = {
      languagePack: { manifestNames: ['Cargo.toml'], manifestExtensions: [] },
      getGeneration: () => 0,
      gitRepo: {
        readTreeEntries: async () =>
          new Map([
            ['crates/api/src/lib.rs', { oid: 'b-prod', mode: '100644' }],
            ['crates/api/tests/it.rs', { oid: 'b-test', mode: '100644' }],
            ['crates/api/Cargo.toml', { oid: 'b-manifest', mode: '100644' }],
            ['crates/api/src/data.bin', { oid: 'b-bin', mode: '100644' }],
            ['crates/leaf/src/lib.rs', { oid: 'b-prod', mode: '100644' }],
          ]),
        readBlob: async (oid: string) => blobs.get(oid) ?? '',
        diffTrees: async (from: string, to: string) =>
          from === 'cut2-tree' && to === 'oracle-tree'
            ? [
                { path: 'crates/api/src/lib.rs', status: 'M' as const },
                { path: 'crates/api/tests/it.rs', status: 'M' as const },
                { path: 'crates/api/src/deleted.rs', status: 'D' as const },
              ]
            : [],
      },
      ledger: {
        getSafePoint: (name: string) =>
          name === 'oracle' ? { name: 'oracle', kind: 'stage', generation: 0, treeOid: 'oracle-tree', commitOid: 'c', unitCerts: [], createdAt: '' } : undefined,
        listSafePoints: () => [
          { name: 'cut-1', kind: 'cut', generation: 0, treeOid: 'cut1-tree', commitOid: 'c1', unitCerts: [], createdAt: '' },
          { name: 'cut-2', kind: 'cut', generation: 0, treeOid: 'cut2-tree', commitOid: 'c2', unitCerts: [], createdAt: '' },
        ],
      },
    } as unknown as PipelineContext;

    const unitFiles = await collectStage5UnitAuditFiles(fakeCtx, 'tree-1', units);
    expect(unitFiles.has('leaf')).toBe(false);
    expect(unitFiles.get('api')).toEqual([{ path: 'crates/api/src/lib.rs', estimatedLines: 4 }]);

    const hotspots = await collectStage4DiffHotspotFiles(fakeCtx);
    expect([...hotspots]).toEqual(['crates/api/src/lib.rs']);
  });

  it('matches each literal file once and keeps deepest ownership and lexical ties', { concurrent: false }, async () => {
    const units: CompilationUnitSpec[] = [
      { id: 'root', name: 'Root', targetPath: './', sourceFiles: [], dependsOn: [], isPublicBoundary: true },
      { id: 'z-api', name: 'API alias', targetPath: 'crates/api', sourceFiles: [], dependsOn: [], isPublicBoundary: true },
      { id: 'leaf', name: 'Leaf', targetPath: 'crates/leaf', sourceFiles: [], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: [], dependsOn: [], isPublicBoundary: true },
    ];
    const fakeCtx = {
      languagePack: { manifestNames: [], manifestExtensions: [] },
      gitRepo: {
        readTreeEntries: async () => new Map([
          ['crates/api\\literal.rs', { oid: 'literal', mode: '100644' }],
          ['README.md', { oid: 'readme', mode: '100644' }],
          ['crates/leaf/src/lib.rs', { oid: 'blob', mode: '100644' }],
          ['crates/api/src/lib.rs', { oid: 'api', mode: '100644' }],
        ]),
        readBlob: vi.fn(async (_oid: string) => 'production\n'),
      },
    } as const;
    const match = vi.spyOn(workspacePaths, 'matchPathToCompilationUnit');
    try {
      const files = await collectStage5UnitAuditFiles(fakeCtx, 'tree', units);
      expect([...files.keys()]).toEqual(['root', 'api']);
      expect(files.get('root')?.map((f) => f.path)).toEqual(['crates/api\\literal.rs', 'README.md']);
      expect(files.get('api')?.map((f) => f.path)).toEqual(['crates/api/src/lib.rs']);
      expect(match.mock.calls.filter(([, candidates]) => candidates === units).map(([path]) => path))
        .toEqual(['crates/api\\literal.rs', 'crates/api/src/lib.rs', 'crates/leaf/src/lib.rs', 'README.md']
          .sort((a, b) => a.localeCompare(b)));
      expect(fakeCtx.gitRepo.readBlob.mock.calls).toEqual([['literal'], ['readme'], ['api']]);
    } finally {
      match.mockRestore();
    }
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
    const [apiShard, engineShard, wsShard] = buildStage5CrossUnitAuditShards(makePlan(units), spec, []);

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
    const [fooShard, fooWsShard] = buildStage5CrossUnitAuditShards(makePlan(fooUnits), makeMinimalSpec(), []);
    const fooExtEdit = new Set(['crates/foo-ext/src/lib.rs']);
    expect(didChangesInvalidateShard(fooShard!, fooExtEdit, ['crates/foo', 'crates/foo-ext'])).toBe(false);
    expect(didChangesInvalidateShard(fooWsShard!, fooExtEdit, ['crates/foo', 'crates/foo-ext'])).toBe(false);

    // Linear-chain intermediate unit (`dependsOn.length === 1`) not covered by any dedicated shard
    // MUST be watched by `workspace-seam` so seam edits cannot silently evade Stage 5 auditing.
    const chainUnits: CompilationUnitSpec[] = [
      { id: 'leaf', name: 'Leaf', targetPath: 'crates/leaf', sourceFiles: ['leaf.c'], dependsOn: [] },
      { id: 'mid', name: 'Mid', targetPath: 'crates/mid', sourceFiles: ['mid.c'], dependsOn: ['leaf'] },
      { id: 'upper', name: 'Upper', targetPath: 'crates/upper', sourceFiles: ['upper.c'], dependsOn: ['mid'] },
      { id: 'pub', name: 'Pub', targetPath: 'crates/pub', sourceFiles: ['pub.c'], dependsOn: ['upper'], isPublicBoundary: true },
    ];
    const chainShards = buildStage5CrossUnitAuditShards(makePlan(chainUnits), makeMinimalSpec(), []);
    const chainWs = chainShards.find((s) => s.id === 'workspace-seam');
    expect(chainWs?.watchedPaths).toContain('crates/mid');
    expect(chainWs?.watchedPaths).not.toContain('crates/leaf');
    expect(
      didChangesInvalidateShard(
        chainWs!,
        new Set(['crates/mid/src/seam.rs']),
        ['crates/leaf', 'crates/mid', 'crates/upper', 'crates/pub'],
      ),
    ).toBe(true);
  });

  it('injects the oracle-aware note and Previously Closed as Invalid section into discovery shard prompts', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'leaf-b', name: 'Leaf B', targetPath: 'crates/leaf-b', sourceFiles: ['b.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['e.c'], dependsOn: ['leaf-a', 'leaf-b'] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['engine'], isPublicBoundary: true },
    ];
    const [apiShard] = buildStage5CrossUnitAuditShards(makePlan(units), spec, []);
    const treeOid = '0123456789abcdef0123456789abcdef01234567';

    const withOracle = buildStage5AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      discoveryPass: 1,
      operatorOraclePassed: true,
    });
    expect(withOracle['Cross-Unit Final Audit Scope']).toContain('public-boundary:api');
    expect(withOracle['Cross-Unit Final Audit Scope']).toContain('one atomic, concrete finding per distinct defect');
    expect(withOracle['Cross-Unit Final Audit Scope']).toContain('sourceRef');
    expect(withOracle['External Oracle Status']).toContain('0123456789ab');
    expect(withOracle['External Oracle Status']).toContain('Do NOT duplicate external oracle checks');
    expect(withOracle['Previously Closed as Invalid']).toBeUndefined();

    const pass2WithInvalid = buildStage5AuditShardPromptSections({
      shard: apiShard!,
      treeOid,
      discoveryPass: 2,
      operatorOraclePassed: false,
      invalidFindings: [
        { findingId: 'parity:api:false-pos', evidence: 'Verified crates/api/src/lib.rs::public_entry' },
      ],
    });
    expect(pass2WithInvalid['External Oracle Status']).toBeUndefined();
    expect(pass2WithInvalid['Previously Closed as Invalid']).toContain('parity:api:false-pos');
    expect(pass2WithInvalid['Previously Closed as Invalid']).toContain('crates/api/src/lib.rs::public_entry');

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
        maxConvergenceRounds: 4,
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

          if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
            // Diff-anchored confirmation: confirm f0-engine-wire fixed and try an out-of-diff pre-existing finding -> MUST be dropped!
            return {
              json: {
                status: 'completed',
                summary: 'Confirmed f0-engine-wire fixed',
                passed: false,
                coverage: {
                  checkedFiles: ['crates/engine/src/impl_engine.rs'],
                  checkedSymbols: ['run_engine'],
                },
                verdicts: [
                  {
                    findingId: 'f0-engine-wire',
                    status: 'confirmed-fixed',
                    evidence: 'Engine host wired in crates/engine/src/impl_engine.rs',
                  },
                ],
                findings: [
                  {
                    id: 'out-of-diff-preexisting',
                    severity: 'major',
                    category: 'tests',
                    filePath: 'crates/public-api/src/lib.rs',
                    repairPaths: ['crates/public-api/src/lib.rs'],
                    message: 'Out-of-diff nit that confirmation must drop',
                  },
                ],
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
              // Pass 1 discovery: report 1 real seam finding
              return {
                json: {
                  status: 'completed',
                  summary: 'Engine host seam incomplete',
                  passed: false,
                  coverage: {
                    checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'],
                    checkedSymbols: ['run_engine'],
                  },
                  findings: [
                    {
                      id: 'f0-engine-wire',
                      severity: 'major',
                      category: 'unwired-integration',
                      filePath: 'crates/engine/src/impl_engine.rs',
                      repairPaths: ['crates/engine/src/impl_engine.rs'],
                      message: 'Engine must call leaf_a and leaf_b hosts',
                    },
                  ],
                },
              };
            }
            // Pass 2 discovery on invalidated engine shard: clean
            return {
              json: {
                status: 'completed',
                summary: 'Engine seam clean on pass 2',
                passed: true,
                coverage: {
                  checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'],
                  checkedSymbols: ['run_engine'],
                },
                findings: [],
              },
            };
          }

          return {
            json: {
              status: 'completed',
              summary: `Shard ${shardLabel} passed`,
              passed: true,
              coverage: {
                checkedFiles: req.unitId ? ['crates/public-api/src/impl_public_api.rs', 'crates/public-api/src/lib.rs'] : ['Cargo.toml'],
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
    expect(res.status).toBe('stopped');
    expect(res.stage5?.assuranceLevel).toBe('differentially-verified');
    expect(resolverCalls).toBe(1);

    // Leaf units were never audited as dedicated Stage 4 shards.
    expect(shardAuditCalls.has('leaf-a')).toBe(false);
    expect(shardAuditCalls.has('leaf-b')).toBe(false);
    // workspace-seam ran on Round 1 and was SKIPPED on Round 2 (clean & untouched)!
    expect(shardAuditCalls.get('workspace-seam')).toBe(1);
    // integrator:engine ran on Pass 1 (discovered f0) + Pass 2 (after confirmation dropped out-of-diff nit -> passed!)
    expect(shardAuditCalls.get('integrator:engine')).toBe(2);
    // public-boundary:public-api ran on Round 1 (clean) AND re-ran on Round 2 because its direct dependency `crates/engine` changed!
    expect(shardAuditCalls.get('public-boundary:public-api')).toBe(2);

    // Every executed shard prompt received the oracle-aware note
    expect(shardPromptsWithOracleNote).toHaveLength(5);

    // Ledger recorded aggregated `verified-cross-unit-audit` gate results (Pass 1 failed + synthesized final passing) AND `stage5-audit-shard` spans
    const ledger = new RunLedger(join(stateDir, 'run.db'));
    try {
      const generation = ledger.getRunMeta()?.generation ?? 0;
      const auditGates = ledger
        .listGateResults({ generation, scopeId: 'verified' })
        .filter((g) => g.gateName === 'verified-cross-unit-audit');
      const actualAudits = auditGates.filter(g => g.verificationId);
      expect(actualAudits).toMatchObject([
        { passed: false, roundSpanId: expect.any(String) },
        { passed: true, roundSpanId: expect.any(String) },
      ]);
      const activities = ledger.listSpans({ generation, stage: 5 });
      for (const audit of actualAudits) {
        expect(activities.find(activity => activity.spanId === audit.spanId)?.roundSpanId).toBe(audit.roundSpanId);
        expect(activities.find(activity => activity.spanId === audit.roundSpanId)?.kind).toBe('stage5-round');
        expect(ledger.listVerifications(generation).find(execution => execution.id === audit.verificationId)?.roundSpanId).toBe(audit.roundSpanId);
      }
      const finalGate = auditGates.find(g => g.decisionKind === 'assurance' && g.passed)!;
      expect(finalGate.treeOid).toBe(res.stage5?.verifiedTree);

      const finalShards = finalGate.evidence?.['shards'] as Array<Record<string, unknown>>;
      expect(finalShards.map((s) => `${String(s['id'])}:${String(s['passed'])}`)).toEqual([
        'public-boundary:public-api:true',
        'integrator:engine:true',
        'workspace-seam:true',
      ]);

      const shardSpans = ledger
        .listSpans({ generation, stage: 5 })
        .filter((sp) => sp.kind === 'stage5-audit-shard');
      expect(shardSpans).toHaveLength(5);
    } finally {
      ledger.close();
    }
  });

  it('recovers from a single transient shard error during Pass 1 discovery and burns down Pass 2 findings cleanly', async () => {
    const root = await makeTempDir('e2e-transient-and-pass2');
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
      projectName: 'stage4-transient-and-pass2',
      source: { path: sourceDir, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' },
      },
      verification: {
        auditMode: 'risk-gated',
        sampleRate: 0,
        maxConvergenceRounds: 5,
        stage4ParallelWidth: 1,
      },
      agents: { runtime: 'replay', concurrency: 2 },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    let engineAuditorInvocations = 0;
    let workspaceAuditorInvocations = 0;
    let confirmInvocations = 0;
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

        if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
          confirmInvocations += 1;
          const findingId = confirmInvocations === 1 ? 'f0-wire' : 'f2-structural-export';
          return {
            json: {
              status: 'completed',
              summary: `Confirmed ${findingId}`,
              passed: true,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs'], checkedSymbols: ['run_engine'] },
              findings: [],
              verdicts: [{ findingId, status: 'confirmed-fixed', evidence: 'Verified in live tree' }],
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
          // Transient CLI error on first try -> MUST be retried once without aborting Stage 5!
          return { failExit: 1, stderr: 'transient provider timeout' };
        }
        if (engineAuditorInvocations === 2) {
          return {
            json: {
              status: 'completed',
              summary: 'Found f0-wire',
              passed: false,
              coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'], checkedSymbols: ['run_engine'] },
              findings: [
                {
                  id: 'f0-wire',
                  severity: 'major',
                  category: 'unwired-integration',
                  filePath: 'crates/engine/src/impl_engine.rs',
                  repairPaths: ['crates/engine/src/impl_engine.rs'],
                  message: 'Missing host integration',
                },
              ],
            },
          };
        }
        // Pass 2 discovery finds 1 exposed structural export defect
        return {
          json: {
            status: 'completed',
            summary: 'Pass 2 finding',
            passed: false,
            coverage: { checkedFiles: ['crates/engine/src/impl_engine.rs', 'crates/engine/src/lib.rs'], checkedSymbols: ['run_engine'] },
            findings: [
              {
                id: 'f2-structural-export',
                severity: 'major',
                category: 'missing-export',
                filePath: 'crates/engine/src/impl_engine.rs',
                repairPaths: ['crates/engine/src/impl_engine.rs'],
                message: 'Missing public re-export for engine API',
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
      runId: 'run-transient-and-pass2',
      sandbox,
      backend: new MockBackendAdapter(),
      sourceIndexService: createFakeSourceIndexService(sourceDir, [
        { path: 'src/leaf_a.c', symbolName: 'leaf_a' },
        { path: 'src/leaf_b.c', symbolName: 'leaf_b' },
        { path: 'src/engine.c', symbolName: 'engine_run' },
      ]),
    });

    const res = await runtime.run({ until: 'verified' });
    expect(res.status).toBe('stopped');
    expect(workspaceAuditorInvocations).toBe(1);
    // 1 transient failure + 1 retry (Pass 1) + Pass 2 = 3 discovery launches; 2 confirmations
    expect(engineAuditorInvocations).toBe(3);
    expect(confirmInvocations).toBe(2);
    expect(resolverPrompts).toHaveLength(2);
    expect(resolverPrompts[1]).toContain('Missing public re-export for engine API');
  });

  // ─── 3. Direct Unit/Integration Regression Tests for Edge Cases ───────────

  const directAuditLedgers: RunLedger[] = [];
  afterAll(() => directAuditLedgers.forEach(ledger => ledger.close()));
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
    const ledger = new RunLedger(':memory:');
    ledger.initRun({ runId: 'direct-audit', planHash: 'plan', activeCommit: 'commit' });
    directAuditLedgers.push(ledger);
    return {
      spec: options.spec,
      ledger,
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

  it('retries and then rejects manifest-only coverage of explicitly assigned production files', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf', name: 'Leaf', targetPath: 'leaf', sourceFiles: ['leaf.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'api', sourceFiles: ['api.c'], dependsOn: ['leaf'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({
      plan: makePlan(units), spec, routedAuditObs: [],
      unitAuditFiles: new Map([['api', ['one', 'two'].map((name) => ({ path: `api/${name}.rs`, estimatedLines: 12_000 }))]]),
    });
    const ctx = makeDirectAuditContext({
      spec,
      onLaunch: async () => ({ ok: true, output: {
        status: 'completed', summary: 'Manifest only', passed: true,
        coverage: { checkedFiles: ['Cargo.toml'], checkedSymbols: [] }, findings: [],
      } }),
    });
    const result = await runShardedCrossUnitAudit({
      ctx, commitOid: 'a'.repeat(40), treeOid: 'b'.repeat(40), scopeLabel: 'verified',
      auditState, operatorOraclePassed: true, attempt: 1,
    });
    expect(result.passed).toBe(false);
    expect(result.findings.map((f) => f.message)).toEqual([
      expect.stringContaining('api/one.rs'), expect.stringContaining('api/two.rs'),
    ]);
  });

  it('fails closed on unrecovered single-shard crash after retry (auditorInvocationFailed + resets lastPassed) while sibling shards succeed', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    // Pre-seed api shard as previously clean to prove error resets lastPassed without mutating discoveryPassesRun
    const apiState = auditState.shardStates.get('public-boundary:api')!;
    apiState.lastPassed = true;
    apiState.discoveryPassesRun = 1;
    apiState.lastAuditedTree = '1'.repeat(40);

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
    // Api shard reset lastPassed to false while preserving discoveryPassesRun
    expect(apiState.lastPassed).toBe(false);
    expect(apiState.discoveryPassesRun).toBe(1);
    // Sibling workspace-seam shard succeeded cleanly
    expect(auditState.shardStates.get('workspace-seam')!.lastPassed).toBe(true);
    expect(result.findings.some((f) => f.category === 'audit-error')).toBe(true);
  });

  it('scripts a first-pass retry and Pass 2 separately when their attempt numbers coincide', async () => {
    const spec = makeMinimalSpec();
    const script = new ScriptedMigrationIO();
    const pass = (summary: string) => ({
      output: {
        status: 'completed' as const, summary, passed: true, outputFiles: [],
        coverage: { checkedFiles: ['crates/core/src/lib.rs'], checkedSymbols: ['core'] }, findings: [],
      },
    });
    const pass1Scope = 'verified:discovery:p1:r1:workspace:0';
    const pass2Scope = 'verified:discovery:p2:r2:workspace:0';
    script.agent('auditor', { stage: 5, scope: pass1Scope, attempt: 1 }, () => ({
      raw: '', result: { exitCode: 1, stderr: 'synthetic auditor failure' },
    }));
    script.agent('auditor', { stage: 5, scope: pass1Scope, attempt: 2 }, () => pass('First-pass retry'));
    script.agent('auditor', { stage: 5, scope: pass2Scope, attempt: 2 }, () => pass('Second-pass verification'));
    const ctx = {
      ...makeDirectAuditContext({
        spec,
        diffTrees: async () => [{ path: 'crates/core/src/lib.rs' }],
        onLaunch: async () => { throw new Error('Bypassed the scripted launcher'); },
      }),
      launcher: new AgentLauncher({ spec, backend: script.backend, sandbox: script.sandbox }),
    };
    const auditState = createStage5CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
    const tree = 'b'.repeat(40);
    const inputs = { ctx, commitOid: 'a'.repeat(40), scopeLabel: 'verified', auditState, operatorOraclePassed: true };
    await expect(runShardedCrossUnitAudit({
      ...inputs, treeOid: tree, attempt: 1, discoveryPass: 1,
    })).resolves.toMatchObject({ passed: true });
    await expect(runShardedCrossUnitAudit({
      ...inputs, treeOid: 'c'.repeat(40), attempt: 2, discoveryPass: 2, onlyInvalidatedSinceTree: tree,
    })).resolves.toMatchObject({ passed: true });
    expect(script.agentCalls.map(call => [call.dispatch?.scope, call.attempt])).toEqual([
      [pass1Scope, 1], [pass1Scope, 2], [pass2Scope, 2],
    ]);
    script.assertComplete();
  });

  it('bounds Stage 5 to four in-flight requests and preserves all evidence across 129 shards', async () => {
    const base = makeMinimalSpec();
    const spec = { ...base, agents: { ...base.agents, concurrency: 4 } };
    const units: CompilationUnitSpec[] = Array.from({ length: 128 }, (_, i) => ({
      id: `api-${i}`, name: `API ${i}`, isPublicBoundary: true, sourceFiles: [`api-${i}.c`],
      targetPath: `crates/api-${i}`, dependsOn: [],
    }));
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const firstWave = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calls: string[] = [];
    let active = 0;
    let peak = 0;
    const deadline = AbortSignal.timeout(8_000);
    const stop = () => {
      firstWave.reject(new Error('Stage 5 did not admit four concurrent shards'));
      release.resolve();
    };
    deadline.addEventListener('abort', stop, { once: true });
    const ctx = makeDirectAuditContext({
      spec,
      signal: deadline,
      onLaunch: async ({ unitId }) => {
        active++;
        peak = Math.max(active, peak);
        calls.push(unitId ?? 'workspace-seam');
        if (active >= spec.agents.concurrency) firstWave.resolve();
        try {
          await release.promise;
          return {
            ok: true, output: {
              status: 'completed', summary: 'Synthetic coverage', passed: true,
              coverage: { checkedFiles: [unitId ? `crates/${unitId}/src/lib.rs` : 'Cargo.toml'], checkedSymbols: [] }, findings: [],
            },
          };
        } finally { active--; }
      },
    });
    const audit = runShardedCrossUnitAudit({
      ctx, commitOid: 'c'.repeat(40), treeOid: '3'.repeat(40), scopeLabel: 'verified',
      auditState, operatorOraclePassed: true, attempt: 1,
    });
    try {
      await Promise.race([firstWave.promise, audit.then(() => { throw new Error('Audit finished before admission was observed'); })]);
      expect(calls).toHaveLength(4);
    } finally { release.resolve(); }
    try {
      const result = await audit;
      expect(result.passed).toBe(true);
      expect(peak).toBe(4);
      expect(calls).toHaveLength(129);
      expect(new Set(calls).size).toBe(129);
      expect(result.evidence?.shards).toHaveLength(129);
    } finally { deadline.removeEventListener('abort', stop); }
  });

  it('settles all in-flight shards and closes child spans before releasing worktree lease on cancellation, and aborts before retry launch', async () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const abortController = new AbortController();
    const events: string[] = [];
    const spanLabels = new Map<string, string>();
    let spanSeq = 0;

    const ctx = makeDirectAuditContext({
      spec,
      signal: abortController.signal,
      onSpanStart: (kind, label) => {
        const id = `sp-${++spanSeq}`;
        spanLabels.set(id, `${kind}:${label ?? id}`);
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
    const spanEndIndices = events.map((e, i) => (e.startsWith('span-end:stage5-audit-shard:') || e.startsWith('span-end:stage4-audit-shard:') ? i : -1)).filter((i) => i >= 0);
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
    const freshState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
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
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });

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
  });

  it('normalizes root unit watches and persisted shard assignment paths without changing snapshot shape', () => {
    const spec = makeMinimalSpec();
    const units: CompilationUnitSpec[] = [
      { id: 'root', name: 'Root', targetPath: './', sourceFiles: [], dependsOn: [], isPublicBoundary: true },
      { id: 'leaf', name: 'Leaf', targetPath: 'crates/leaf', sourceFiles: [], dependsOn: [] },
    ];
    const state = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    const root = state.shards.find((shard) => shard.unitId === 'root')!;
    expect(root.targetPath).toBe('.');
    expect(root.watchedPaths).toEqual(['.']);
    expect(state.allUnitTargetPaths).toEqual(['.', 'crates/leaf']);
    expect(didChangesInvalidateShard(root, new Set(['./LICENSE.md']), state.allUnitTargetPaths)).toBe(true);
    expect(didChangesInvalidateShard(root, new Set(['crates/leaf/src/lib.rs']), state.allUnitTargetPaths)).toBe(false);
    expect(didChangesInvalidateShard(root, new Set(['crates/leaf\\src.rs']), state.allUnitTargetPaths)).toBe(true);
    expect(didChangesInvalidateShard(root, new Set(['crates/leaf/src/lib.rs']), state.allUnitTargetPaths, ['crates/leaf\\src/lib.rs'])).toBe(false);
    expect(didChangesInvalidateShard({ ...root, unitFiles: new Set(['README.md']) },
      new Set(['crates/leaf/src/new.rs']), state.allUnitTargetPaths)).toBe(false);
    const bounded = { ...root, watchedPaths: ['src/live.toy'], unitFiles: new Set(['src/live.toy']) };
    const pack = { testPathPatterns: [/\.check\.toy$/] };
    expect(didChangesInvalidateShard(bounded, new Set(['src/new.check.toy']), state.allUnitTargetPaths, [], pack)).toBe(false);
    expect(didChangesInvalidateShard(bounded, new Set(['src/new.toy']), state.allUnitTargetPaths, [], pack)).toBe(true);
    const workspace = state.shards.find((shard) => shard.kind === 'workspace-seam')!;
    expect(didChangesInvalidateShard(workspace, new Set(['./LICENSE.md']), state.allUnitTargetPaths)).toBe(false);

    const assigned = [{ ...root, assignedFiles: ['crates/root/src/a.rs'] }];
    const current = { ...state, shards: assigned, shardStates: new Map([[root.id, {
      discoveryPassesRun: 0, lastPassed: false, lastCheckedFiles: [], lastCheckedSymbols: [],
    }]]) };
    const prior = serializeStage5AuditState(current);
    prior[0] = { ...prior[0]!, assignedFiles: ['./crates/root/src/a.rs'], discoveryPassesRun: 2, lastPassed: true };
    hydrateStage5AuditState(current, prior);
    expect(current.shardStates.get(root.id)).toMatchObject({ discoveryPassesRun: 2, lastPassed: true });
    expect(serializeStage5AuditState(current)[0]).toEqual(expect.objectContaining({
      shardId: root.id, assignedFiles: ['crates/root/src/a.rs'], discoveryPassesRun: 2, lastPassed: true,
    }));
  });

  it('excludes policy-waived findings with evidence and passes minor-only discovery sweeps', async () => {
    const spec = makeMinimalSpec({
      waivers: [
        { id: 'w-api-1', scope: 'audit-debt:api:waived-f1', reason: 'Accepted ABI variance' },
      ],
    });
    const units: CompilationUnitSpec[] = [
      { id: 'leaf-a', name: 'Leaf A', targetPath: 'crates/leaf-a', sourceFiles: ['a.c'], dependsOn: [] },
      { id: 'api', name: 'API', targetPath: 'crates/api', sourceFiles: ['api.c'], dependsOn: ['leaf-a'], isPublicBoundary: true },
    ];
    const auditState = createStage5CrossUnitAuditState({ plan: makePlan(units), spec, routedAuditObs: [] });
    let wsSweep = 0;

    const ctx = makeDirectAuditContext({
      spec,
      diffTrees: async () => [{ path: 'Cargo.toml' }],
      onLaunch: async (req) => {
        if (req.unitId === 'api') {
          return {
            ok: true,
            output: {
              status: 'completed',
              summary: 'Only waived finding',
              passed: false,
              coverage: { checkedFiles: ['crates/api/src/ffi.rs'], checkedSymbols: [] },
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
    expect(round1.findings.map((f) => f.id)).toEqual(['f0-downgraded']);

    // Round 2: api skipped clean, ws downgrades f0-downgraded to minor -> passes!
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

    // Unified Pass 1 minor-only pass + fail-closed on passed:false with 0 findings
    const singleSpec = makeMinimalSpec();
    const minorState = createStage5CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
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

    const zeroFindingFailState = createStage5CrossUnitAuditState({ plan: undefined, spec: singleSpec, routedAuditObs: [] });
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
    const auditState = createStage5CrossUnitAuditState({ plan: undefined, spec, routedAuditObs: [] });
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
        maxConvergenceRounds: 4,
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
          if (req.prompt.includes('Open Blocking Findings Requiring Verdict')) {
            return {
              json: {
                status: 'completed',
                summary: 'confirmed api export fixed',
                outputFiles: [],
                passed: true,
                coverage: { checkedFiles: ['crates/public-api/src/impl_public_api.rs'], checkedSymbols: ['run_public_api'] },
                findings: [],
                verdicts: [
                  {
                    findingId: 'missing-export:api',
                    status: 'confirmed-fixed',
                    evidence: 'Confirmed API_EXPORT_FIXED in crates/public-api/src/impl_public_api.rs',
                  },
                ],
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
                  coverage: { checkedFiles: ['crates/public-api/src/impl_public_api.rs', 'crates/public-api/src/lib.rs'], checkedSymbols: ['run_public_api'] },
                  findings: [
                    {
                      id: 'missing-export:api',
                      severity: 'critical',
                      category: 'missing-export',
                      filePath: 'crates/public-api/src/impl_public_api.rs',
                      repairPaths: ['crates/public-api/src/impl_public_api.rs'],
                      line: 1,
                      message: 'Missing C export public_entry',
                    },
                  ],
                },
              };
            }
          }
          return {
            json: {
              status: 'completed', summary: 'shard clean', outputFiles: [], passed: true,
              coverage: {
                checkedFiles: req.unitId
                  ? [`crates/${req.unitId}/src/impl_${req.unitId.replace('-', '_')}.rs`, `crates/${req.unitId}/src/lib.rs`]
                  : ['Cargo.toml'],
                checkedSymbols: [],
              },
              findings: [],
            },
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
    expect(res.status).toBe('stopped');
    expect(resolverPrompts).toHaveLength(1);
    // Resolver received the real healthy-shard finding and NEVER the synthetic audit-error crash
    expect(resolverPrompts[0]).toContain('Missing C export public_entry');
    expect(resolverPrompts[0]).not.toContain('transient engine shard crash');
    expect(resolverPrompts[0]).not.toContain('audit-error');
    // Engine shard failed twice in Round 1 and re-ran cleanly in Round 2 (fail-closed)
    expect(engineAuditLaunches).toBe(3);
    expect(apiAuditLaunches).toBe(2);
  });

  it('routes provisional and out-of-unit debt to its owning shard and bounds the inventory', () => {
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
    const allObs: ObligationRecord[] = [
      // Already discharged obligations MUST NEVER be included
      { id: 'source-file:src/api.c', kind: 'source-file', unitId: 'api', subject: 'src/api.c', status: 'discharged' },
      { id: 'skeleton:api:1', kind: 'skeleton-placeholder', unitId: 'api', subject: 'stub', status: 'discharged' },
      // Historical Stage 3 debt still requires individual review.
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

    const debt = allObs.filter((ob) => ob.kind === 'audit-debt');
    const shards = buildStage5CrossUnitAuditShards(makePlan(units), spec, debt);
    const apiShard = shards.find((s) => s.id === 'public-boundary:api')!;
    const workspaceSeamShard = shards.find((s) => s.id === 'workspace-seam')!;
    expect(selectStage5AuditShardObligations(allObs, apiShard).map((o) => o.id)).toEqual([
      'routed-audit:api:abi',
      'build-profile:default',
      'audit-debt:api:historical',
    ]);
    // workspace-seam sees routed leaf-a + workspace-level open obligations in priority order (never api's or discharged)
    expect(selectStage5AuditShardObligations(allObs, workspaceSeamShard).map((o) => o.id)).toEqual([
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
    const [fallbackWsShard] = buildStage5CrossUnitAuditShards(makePlan(linearUnits), spec, debt);
    expect(fallbackWsShard?.kind).toBe('workspace-seam');
    expect(fallbackWsShard?.watchedPaths).toEqual(['*']);
    expect(
      selectStage5AuditShardObligations(allObs, fallbackWsShard!).map((o) => o.id),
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
    const bulkShards = buildStage5CrossUnitAuditShards(makePlan(units), spec, mixedManyObs.filter((ob) => ob.kind === 'audit-debt'));
    const cappedApi = selectStage5AuditShardObligations(mixedManyObs, bulkShards.find((s) => s.unitId === 'api')!);
    expect(cappedApi).toHaveLength(60);
    expect(cappedApi.slice(0, 3).map((o) => o.id)).toEqual([
      'routed-audit:api:abi',
      'boundary-contract:api',
      'build-profile:default',
    ]);
    const cappedWs = selectStage5AuditShardObligations(mixedManyObs, workspaceSeamShard);
    expect(cappedWs).toHaveLength(60);
    expect(cappedWs.slice(0, 2).map((o) => o.id)).toEqual([
      'routed-audit:leaf-a:edge',
      'build-profile:default',
    ]);

    // Partitioning preserves ALL >60 obligations across consecutive batches with zero silent drops
    const wsBatches = partitionStage5AuditShardObligations(mixedManyObs, workspaceSeamShard);
    expect(wsBatches).toHaveLength(2);
    expect(wsBatches[0]).toHaveLength(60);
    expect(wsBatches[1]).toHaveLength(22);
    expect(wsBatches.flat().map((o) => o.id)).toContain('non-code-asset:asset-079');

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
