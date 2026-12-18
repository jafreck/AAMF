import { describe, expect, it, vi } from 'vitest';
import {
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
  selectStage5AuditShardObligations,
  serializeStage5AuditState,
  type PipelineContext,
} from '../../../src/pipeline/index.js';
import { type CompilationUnitSpec, type FrozenPlan, type GateResult, type ObligationRecord } from '../../../src/spec/index.js';
import type { AuditFileInfo } from '../../../src/verification/index.js';
import * as workspacePaths from '../../../src/workspace/paths.js';
import { makePlan, makeMinimalSpec } from '../../helpers/shard-audit-fixtures.js';

describe.concurrent('Cross-unit audit shard contracts', () => {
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

  it('collects live audit files including tests and highlights Stage 4 changes', async () => {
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
    expect(unitFiles.get('api')).toEqual([
      { path: 'crates/api/src/lib.rs', estimatedLines: 4 },
      { path: 'crates/api/tests/it.rs', estimatedLines: 2 },
    ]);

    const hotspots = await collectStage4DiffHotspotFiles(fakeCtx);
    expect([...hotspots]).toEqual(['crates/api/src/lib.rs', 'crates/api/tests/it.rs']);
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
    expect(didChangesInvalidateShard(bounded, new Set(['src/new.test.toy']), state.allUnitTargetPaths)).toBe(true);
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
