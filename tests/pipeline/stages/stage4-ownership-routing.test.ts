import { describe, expect, it } from 'vitest';
import { filterFindingsForCluster, mergeOwnershipBlockedFindings, partitionStage4FailureClusters, reconcileStage4PendingHandoff, resolveClusterPathBoundaries, validateOwnershipBlockedFindings } from '../../../src/pipeline/index.js';
import { buildDiagnosticPack, extractStage4FailureItems } from '../../../src/verification/index.js';
import { normalizeRepoRelativePath } from '../../../src/workspace/paths.js';
import type { CompilationUnitSpec, GateFinding, GateResult } from '../../../src/spec/index.js';

describe('Stage 4: Ownership-Blocked Validation, Footprint Routing & Gate-Scoped Aliases', () => {
  it('validates worker ownership-blocked findings and routes clusters by repair footprint without over-merging static dependencies', () => {
    // 1. Path normalization rejects traversal, absolute, drive-letter, and empty paths
    expect(normalizeRepoRelativePath('./crates/engine/src/catalog.rs')).toBe('crates/engine/src/catalog.rs');
    expect(normalizeRepoRelativePath('crates\\engine\\src\\catalog.rs')).toBe('crates/engine/src/catalog.rs');
    expect(normalizeRepoRelativePath('/etc/passwd')).toBeUndefined();
    expect(normalizeRepoRelativePath('../outside/file.rs')).toBeUndefined();
    expect(normalizeRepoRelativePath('crates/engine/../../escape.rs')).toBeUndefined();
    expect(normalizeRepoRelativePath('C:\\windows\\system32')).toBeUndefined();
    expect(normalizeRepoRelativePath('.')).toBeUndefined();

    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/pragma.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: ['compiler'] },
      { id: 'capi', name: 'C-API', targetPath: 'crates/capi', sourceFiles: ['src/capi.c'], dependsOn: ['engine'] },
    ];

    // 2. Findings with evidence in `compiler` but repairPaths in `engine` route to `engine`,
    //    and `capi` stays independent despite depending on `engine` in `dependsOn`.
    const auditGate: GateResult = {
      gateName: 'verified-cross-unit-audit',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        {
          id: 'unwired:pragma:busy',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'busy_timeout reaches CompileHost default in ConnectionRuntime',
        },
        {
          id: 'unwired:pragma:threads',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 526,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'threads setter reaches CompileHost default in ConnectionRuntime',
        },
        {
          id: 'compiler:expr:bug',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 40,
          message: 'compiler-only expression folding bug',
        },
        {
          id: 'cross:host:signature',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/host.rs',
          line: 12,
          repairPaths: ['crates/compiler/src/host.rs', 'crates/engine/src/runtime/catalog.rs'],
          message: 'host hook signature mismatch across compiler and engine',
        },
        {
          id: 'capi:export:1',
          severity: 'critical',
          category: 'missing-export',
          filePath: 'crates/capi/src/lib.rs',
          line: 10,
          message: 'missing sqlite3_expanded_sql export',
        },
        {
          id: 'capi:export:2',
          severity: 'critical',
          category: 'missing-export',
          filePath: 'crates/capi/src/lib.rs',
          line: 20,
          message: 'missing sqlite3_column_value export',
        },
      ],
    };

    const partition = partitionStage4FailureClusters({
      results: [auditGate],
      maxClusters: 3,
      units,
    });
    expect(partition.clusters).toHaveLength(2);
    const capiCluster = partition.clusters.find((c) => c.targetUnits.includes('capi'));
    const compilerEngineCluster = partition.clusters.find((c) => c.targetUnits.includes('engine'));
    expect(capiCluster?.targetUnits).toEqual(['capi']);
    expect(compilerEngineCluster?.targetUnits).toEqual(['compiler', 'engine']);

    // Evidence in `compiler` with repairPaths exclusively in `engine` is excluded from a pure `compiler` cluster
    const pureRouteGate: GateResult = {
      ...auditGate,
      findings: [
        {
          id: 'unwired:pragma:busy',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 506,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'busy_timeout missing on ConnectionRuntime',
        },
        {
          id: 'unwired:pragma:threads',
          severity: 'critical',
          category: 'unwired-integration',
          filePath: 'crates/compiler/src/pragma.rs',
          line: 526,
          repairPaths: ['crates/engine/src/runtime/catalog.rs'],
          message: 'threads setter missing on ConnectionRuntime',
        },
        {
          id: 'compiler:expr:1',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 10,
          message: 'expr bug 1',
        },
        {
          id: 'compiler:expr:2',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/expr.rs',
          line: 20,
          message: 'expr bug 2',
        },
      ],
    };
    const purePartition = partitionStage4FailureClusters({
      results: [pureRouteGate],
      maxClusters: 2,
      units,
    });
    expect(purePartition.clusters).toHaveLength(2);
    const pureCompiler = purePartition.clusters.find((c) => c.targetUnits.includes('compiler'))!;
    const pureEngine = purePartition.clusters.find((c) => c.targetUnits.includes('engine'))!;
    const pureBoundaries = resolveClusterPathBoundaries(purePartition.clusters, units);
    const purePack = buildDiagnosticPack([pureRouteGate]);
    const compilerFiltered = filterFindingsForCluster(
      purePack.findings,
      pureCompiler,
      pureBoundaries.get(pureCompiler.clusterIndex)!.ownedPaths,
    );
    const engineFiltered = filterFindingsForCluster(
      purePack.findings,
      pureEngine,
      pureBoundaries.get(pureEngine.clusterIndex)!.ownedPaths,
    );
    expect(compilerFiltered.map((f) => f.message).sort()).toEqual(['expr bug 1', 'expr bug 2']);
    expect(engineFiltered.map((f) => f.message).sort()).toEqual([
      'busy_timeout missing on ConnectionRuntime',
      'threads setter missing on ConnectionRuntime',
    ]);

    // 3. When all multi-unit findings share one overlapping workspace-root repair file, fall back cleanly to serial
    const sharedRootGate: GateResult = {
      ...auditGate,
      findings: [
        {
          id: 'f1',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/a.rs',
          repairPaths: ['crates/compiler/src/a.rs', 'Cargo.toml'],
          message: 'compiler workspace manifest issue 1',
        },
        {
          id: 'f2',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/compiler/src/b.rs',
          repairPaths: ['crates/compiler/src/b.rs', 'Cargo.toml'],
          message: 'compiler workspace manifest issue 2',
        },
        {
          id: 'f3',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/capi/src/a.rs',
          repairPaths: ['crates/capi/src/a.rs', 'Cargo.toml'],
          message: 'capi workspace manifest issue 1',
        },
        {
          id: 'f4',
          severity: 'critical',
          category: 'parity',
          filePath: 'crates/capi/src/b.rs',
          repairPaths: ['crates/capi/src/b.rs', 'Cargo.toml'],
          message: 'capi workspace manifest issue 2',
        },
      ],
    };
    const overlapPartition = partitionStage4FailureClusters({
      results: [sharedRootGate],
      maxClusters: 2,
      units,
    });
    expect(overlapPartition.clusters).toEqual([]);
    expect(overlapPartition.fallbackReason).toBe('overlapping-repair-footprints');

    // 4. validateOwnershipBlockedFindings enforces assignment membership, repo-relative paths, and external ownership
    const exprFindingId = compilerFiltered[0]!.id;
    const validation = validateOwnershipBlockedFindings({
      output: {
        blockedFindings: [
          {
            findingId: exprFindingId,
            reason: 'ownership',
            requiredPaths: ['./crates/engine/src/runtime/catalog.rs', '../escape.rs'],
            note: 'needs live host override',
          },
          {
            findingId: 'unassigned-fabricated-id',
            reason: 'ownership',
            requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'ownership',
            requiredPaths: ['crates/compiler/src/expr.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'ownership',
            requiredPaths: ['/abs/path.rs'],
          },
          {
            findingId: compilerFiltered[1]!.id,
            reason: 'external-dependency',
            requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
          },
        ],
      },
      cluster: pureCompiler,
      clusterFindings: compilerFiltered,
      boundaries: pureBoundaries.get(pureCompiler.clusterIndex)!,
    });
    expect(validation.accepted).toHaveLength(1);
    expect(validation.accepted[0]).toMatchObject({
      findingId: exprFindingId,
      gateName: 'verified-cross-unit-audit',
      clusterLabel: 'compiler',
      requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
      note: 'needs live host override',
    });
    expect(validation.rejectedReasons).toHaveLength(3);

    // 5. reconcileStage4PendingHandoff clears only empirically verified fixes and defers unevaluated gates
    const handoff = {
      scopeLabel: 'verified',
      generation: 0,
      sourceRound: 51,
      baseTreeOid: 'b'.repeat(40),
      blockedFindings: [
        {
          findingId: purePack.findings.find((finding) => finding.rawId === 'unwired:pragma:busy')!.id,
          rawFindingId: 'unwired:pragma:busy',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:506',
          clusterId: 'cluster-2',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
        },
        {
          findingId: purePack.findings.find((finding) => finding.rawId === 'unwired:pragma:threads')!.id,
          rawFindingId: 'unwired:pragma:threads',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:526',
          clusterId: 'cluster-2',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/runtime/catalog.rs'],
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    // When audit gate did not run (e.g., oracle failed earlier), both findings remain deferred (NOT cleared)
    const deferredRecon = reconcileStage4PendingHandoff(
      handoff,
      [
        {
          gateName: 'oracle-verify',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [{ id: 'oracle:1', severity: 'critical', category: 'oracle', message: 'mismatch' }],
        },
      ],
      units,
    );
    expect(deferredRecon.activeInCurrentRound).toHaveLength(0);
    expect(deferredRecon.deferredUntilGateRuns).toHaveLength(2);
    expect(deferredRecon.cleared).toHaveLength(0);

    // When audit gate ran and only 1 finding remains, the fixed finding is empirically cleared
    const partialRecon = reconcileStage4PendingHandoff(
      handoff,
      [
        {
          ...pureRouteGate,
          findings: [pureRouteGate.findings[0]!],
        },
      ],
      units,
    );
    expect(partialRecon.activeInCurrentRound.map((b) => b.rawFindingId)).toEqual(['unwired:pragma:busy']);
    expect(partialRecon.cleared.map((b) => b.rawFindingId)).toEqual(['unwired:pragma:threads']);
  });

  it('keeps raw/diagnostic handoff aliases compatible and isolates colliding IDs by gate', () => {
    const cluster = {
      clusterIndex: 0, clusterId: 'cluster-1', label: 'app', families: ['unit:app'], targetUnits: ['app'],
      items: [
        { gateName: 'gate-a', subject: 'src/a.rs:2', family: 'unit:app', targetUnit: 'app', findingId: 'raw', diagnosticFindingId: 'hash', reason: 'a', rawLine: 'a' },
        { gateName: 'gate-b', subject: 'src/b.rs:2', family: 'unit:app', targetUnit: 'app', findingId: 'raw', diagnosticFindingId: 'hash-b', reason: 'b', rawLine: 'b' },
      ],
      summary: 'app',
    };
    const findings = [
      { id: 'hash', rawId: 'raw', gateName: 'gate-a', tier: 3 as const, severity: 'major' as const, category: 'parity', message: 'a', filePath: 'src/a.rs', occurrences: 1 },
      { id: 'hash-b', rawId: 'raw', gateName: 'gate-b', tier: 3 as const, severity: 'major' as const, category: 'parity', message: 'b', filePath: 'src/b.rs', occurrences: 1 },
    ];
    const validation = validateOwnershipBlockedFindings({
      cluster, clusterFindings: findings, boundaries: { ownedPaths: ['src/a.rs'], siblingOwnedPaths: [] },
      output: { blockedFindings: [
        { findingId: 'raw', reason: 'ownership', requiredPaths: ['src/shared.rs'] },
        { findingId: 'hash', reason: 'ownership', requiredPaths: ['./src/shared.rs'] },
      ] },
    });
    expect(validation.accepted).toEqual([expect.objectContaining({ findingId: 'hash', rawFindingId: 'raw', gateName: 'gate-a' })]);
    expect(validation.rejectedReasons).toHaveLength(1);
    expect(filterFindingsForCluster(findings, cluster, ['src/a.rs', 'src/b.rs']).map((finding) => finding.id))
      .toEqual(['hash', 'hash-b']);
    const first = validation.accepted[0]!;
    const next = { ...first, findingId: 'new-hash', requiredPaths: ['src/extra.rs'] };
    expect(mergeOwnershipBlockedFindings([[first], [next]])).toEqual([
      { ...first, requiredPaths: ['src/extra.rs', 'src/shared.rs'] },
    ]);
  });

  it('preserves root repairs in extracted failures and isolates gate-scoped subjects and persisted handoffs', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'root', name: 'Root', targetPath: '.', sourceFiles: [], dependsOn: [] },
      { id: 'app', name: 'App', targetPath: 'src/app', sourceFiles: [], dependsOn: [] },
    ];
    const finding = (id: string, filePath: string, repairPaths?: string[]): GateFinding => ({
      id, filePath, ...(repairPaths ? { repairPaths } : {}), severity: 'major', category: 'parity', message: id,
    });
    const gate = (gateName: string, findings: GateFinding[]): GateResult => ({
      gateName, findings, tier: 3, passed: false, treeOid: 'a'.repeat(40), durationMs: 1,
    });
    const gateA = gate('gate-a', [finding('shared', 'src/app/a.rs', ['.'])]);
    const gateB = gate('gate-b', [finding('shared', 'src/app/b.rs')]);
    const extracted = extractStage4FailureItems([gateA, gateB], units);
    expect(extracted.map((item) => [item.gateName, item.targetUnit, item.repairPaths])).toEqual([
      ['gate-a', 'root', ['.']], ['gate-b', 'app', ['src/app/b.rs']],
    ]);
    const partition = partitionStage4FailureClusters({
      results: [gateA, gateB, gate('gate-c', [
        finding('extra-1', 'src/other.rs'), finding('extra-2', 'src/third.rs'),
      ])],
      maxClusters: 2, units,
    });
    expect(partition.fallbackReason).toBe('overlapping-repair-footprints');

    const cluster = {
      clusterIndex: 0, clusterId: 'cluster-1', label: 'a', families: ['unit:root'], targetUnits: ['root'],
      items: [{ gateName: 'gate-a', subject: 'shared', family: 'unit:root', findingId: 'shared', reason: 'a', rawLine: 'shared' }],
      summary: 'a',
    };
    const other = {
      id: 'shared', gateName: 'gate-b', tier: 3 as const, severity: 'major' as const, category: 'parity', message: 'b', occurrences: 1,
    };
    expect(filterFindingsForCluster([other], cluster, [])).toEqual([other]);
    expect(filterFindingsForCluster([{ ...other, filePath: 'src/app/b.rs' }], cluster, [])).toEqual([]);

    const blocked = (gateName: string, subject: string, requiredPaths: string[]) => ({
      findingId: 'shared', gateName, subject, clusterId: 'cluster-1', clusterLabel: 'a', requiredPaths,
    });
    const a = blocked('gate-a', 'src/a.rs', ['src/shared.rs']);
    const b = blocked('gate-b', 'src/b.rs', ['src/other.rs']);
    const legacy = { ...a, gateName: undefined, subject: undefined };
    expect(mergeOwnershipBlockedFindings([[a, b], [a, b]])).toEqual([a, b]);
    expect(mergeOwnershipBlockedFindings([[legacy], [{ ...a, findingId: 'diagnostic', rawFindingId: 'shared' }]]))
      .toEqual([{ ...a, findingId: 'shared', rawFindingId: 'shared' }]);
    expect(mergeOwnershipBlockedFindings([[a, b], [{ ...legacy, findingId: 'diagnostic', rawFindingId: 'shared' }]]))
      .toHaveLength(3);
    expect(mergeOwnershipBlockedFindings([[a], [{ ...a, subject: './src/a.rs', requiredPaths: ['src/extra.rs'] }]]))
      .toEqual([{ ...a, requiredPaths: ['src/extra.rs', 'src/shared.rs'] }]);
    const reconciled = reconcileStage4PendingHandoff({
      scopeLabel: 'verified', generation: 0, sourceRound: 1, baseTreeOid: 'a'.repeat(40),
      blockedFindings: [{ ...a, findingId: 'old', subject: './src/app/a.rs', gateName: 'gate-a' }], updatedAt: '',
    }, [gateA], units);
    expect(reconciled.activeInCurrentRound).toHaveLength(1);
  });

  it('handles edge cases in reconcileStage4PendingHandoff, effective footprint merging, and filterFindingsForCluster isolation', () => {
    const units: CompilationUnitSpec[] = [
      { id: 'compiler', name: 'Compiler', targetPath: 'crates/compiler', sourceFiles: ['src/pragma.c'], dependsOn: [] },
      { id: 'engine', name: 'Engine', targetPath: 'crates/engine', sourceFiles: ['src/engine.c'], dependsOn: [] },
    ];

    // 1. A structured oracle ID survives diagnostic message changes between rounds.
    const activeOracleId = 'oracle-verify:verify:pragma-1';
    const oracleRound1: GateResult = {
      gateName: 'oracle-verify',
      tier: 3,
      passed: false,
      treeOid: 'a'.repeat(40),
      durationMs: 10,
      findings: [
        { id: activeOracleId, severity: 'critical', category: 'oracle-mismatch', message: 'pragma mismatch 1', repairPaths: ['crates/compiler/src/pragma.rs'] },
        { id: 'oracle-verify:verify:pragma-2', severity: 'critical', category: 'oracle-mismatch', message: 'pragma mismatch 2', repairPaths: ['crates/compiler/src/pragma.rs'] },
        { id: 'oracle-verify:verify:engine-1', severity: 'critical', category: 'oracle-mismatch', message: 'engine mismatch 1', repairPaths: ['crates/engine/src/runtime.rs'] },
        { id: 'oracle-verify:verify:engine-2', severity: 'critical', category: 'oracle-mismatch', message: 'engine mismatch 2', repairPaths: ['crates/engine/src/runtime.rs'] },
      ],
      evidence: { gateKind: 'oracle' },
    };
    const oraclePart = partitionStage4FailureClusters({ results: [oracleRound1], maxClusters: 2, units });
    const oraclePack = buildDiagnosticPack([oracleRound1]);
    const activeOracleFinding = oraclePack.findings.find((finding) => finding.rawId === activeOracleId)!;
    const compilerCluster = oraclePart.clusters.find((c) => c.families.includes('unit:compiler'))!;
    const oracleBounds = resolveClusterPathBoundaries(oraclePart.clusters, units);
    const compilerFiltered = filterFindingsForCluster(
      oraclePack.findings,
      compilerCluster,
      oracleBounds.get(compilerCluster.clusterIndex)!.ownedPaths,
    );
    expect(compilerFiltered).toHaveLength(2);
    expect(compilerFiltered.map((finding) => finding.rawId)).toEqual(expect.arrayContaining([activeOracleId, 'oracle-verify:verify:pragma-2']));
    const oracleBlocked = validateOwnershipBlockedFindings({
      output: {
        blockedFindings: [
          {
            findingId: activeOracleFinding.id,
            reason: 'ownership',
            requiredPaths: ['crates/engine/src/runtime.rs'],
          },
        ],
      },
      cluster: compilerCluster,
      clusterFindings: compilerFiltered,
      boundaries: oracleBounds.get(compilerCluster.clusterIndex)!,
    });
    expect(oracleBlocked.accepted).toHaveLength(1);
    expect(oracleBlocked.accepted[0]?.rawFindingId).toBe(activeOracleId);

    // The sibling findings were cleared; the remaining finding has a new message but the same raw ID.
    const oracleRound2: GateResult = {
      ...oracleRound1,
      findings: [
        {
          ...oracleRound1.findings[0]!,
          message: 'same pragma mismatch with details from the new snapshot',
        },
      ],
    };
    const oracleRecon = reconcileStage4PendingHandoff(
      {
        scopeLabel: 'verified',
        generation: 0,
        sourceRound: 1,
        baseTreeOid: 'a'.repeat(40),
        blockedFindings: [...oracleBlocked.accepted],
        updatedAt: new Date().toISOString(),
      },
      [oracleRound2],
      units,
    );
    expect(oracleRecon.activeInCurrentRound).toHaveLength(1);
    expect(oracleRecon.cleared).toHaveLength(0);

    // 2. Same-file/same-line collision & cross-gate collision do not falsely retain a fixed structured finding
    const sameLineHandoff = {
      scopeLabel: 'verified',
      generation: 0,
      sourceRound: 1,
      baseTreeOid: 'a'.repeat(40),
      blockedFindings: [
        {
          findingId: 'aaaaaaaaaaaa',
          rawFindingId: 'unwired:pragma:busy',
          gateName: 'verified-cross-unit-audit',
          subject: 'crates/compiler/src/pragma.rs:506',
          clusterId: 'cluster-1',
          clusterLabel: 'compiler',
          requiredPaths: ['crates/engine/src/catalog.rs'],
        },
      ],
      updatedAt: new Date().toISOString(),
    };
    const sameLineRecon = reconcileStage4PendingHandoff(
      sameLineHandoff,
      [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'parity:pragma:different-finding',
              severity: 'major',
              category: 'parity',
              filePath: 'crates/compiler/src/pragma.rs',
              line: 506,
              message: 'different finding on same line',
            },
          ],
        },
        {
          gateName: 'verified-lint',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [
            {
              id: 'lint:pragma',
              severity: 'major',
              category: 'lint',
              filePath: 'crates/compiler/src/pragma.rs',
              line: 506,
              message: 'lint warning on same line in another gate',
            },
          ],
        },
      ],
      units,
    );
    expect(sameLineRecon.activeInCurrentRound).toHaveLength(0);
    expect(sameLineRecon.cleared).toHaveLength(1);

    // 4. Raw-stream gate with empty findings[] clears fixed subject instead of falsely matching coarseGateMatch
    const rawStreamRecon = reconcileStage4PendingHandoff(
      {
        scopeLabel: 'verified',
        generation: 0,
        sourceRound: 1,
        baseTreeOid: 'a'.repeat(40),
        blockedFindings: [
          {
            findingId: 'alpha1.test',
            gateName: 'oracle-verify',
            subject: 'alpha1.test',
            clusterId: 'cluster-1',
            clusterLabel: 'alpha',
            requiredPaths: ['crates/engine/src/catalog.rs'],
          },
        ],
        updatedAt: new Date().toISOString(),
      },
      [
        {
          gateName: 'oracle-verify',
          tier: 3,
          passed: false,
          treeOid: 'b'.repeat(40),
          durationMs: 5,
          findings: [],
          evidence: { stderr: '  [TCL FAIL] beta1.test: unrelated failure\n' },
        },
      ],
      units,
    );
    expect(rawStreamRecon.cleared).toHaveLength(1);
    expect(rawStreamRecon.activeInCurrentRound).toHaveLength(0);

    // 5. Effective-footprint union-find merges mixed explicit repairPaths + plain filePath AND parent-dir repairPaths
    const mixedManifestPartition = partitionStage4FailureClusters({
      results: [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            {
              id: 'f1',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/compiler/src/a.rs',
              repairPaths: ['crates/compiler/src/a.rs', 'Cargo.toml'],
              message: 'm1',
            },
            {
              id: 'f2',
              severity: 'critical',
              category: 'parity',
              filePath: 'crates/compiler/src/b.rs',
              repairPaths: ['crates/compiler/src/b.rs', 'Cargo.toml'],
              message: 'm2',
            },
            { id: 'f3', severity: 'critical', category: 'parity', filePath: 'Cargo.toml', message: 'm3' },
            { id: 'f4', severity: 'critical', category: 'parity', filePath: 'Cargo.toml', message: 'm4' },
          ],
        },
      ],
      maxClusters: 2,
      units,
    });
    expect(mixedManifestPartition.clusters).toEqual([]);
    expect(mixedManifestPartition.fallbackReason).toBe('overlapping-repair-footprints');

    const parentDirPartition = partitionStage4FailureClusters({
      results: [
        {
          gateName: 'verified-cross-unit-audit',
          tier: 3,
          passed: false,
          treeOid: 'a'.repeat(40),
          durationMs: 10,
          findings: [
            { id: 'p1', severity: 'critical', category: 'parity', filePath: 'crates/compiler/src/a.rs', message: 'p1' },
            { id: 'p2', severity: 'critical', category: 'parity', filePath: 'crates/compiler/src/b.rs', message: 'p2' },
            { id: 'p3', severity: 'critical', category: 'parity', filePath: 'scripts/gen.sh', repairPaths: ['crates'], message: 'p3' },
            { id: 'p4', severity: 'critical', category: 'parity', filePath: 'scripts/gen2.sh', repairPaths: ['crates'], message: 'p4' },
          ],
        },
      ],
      maxClusters: 2,
      units,
    });
    expect(parentDirPartition.clusters).toEqual([]);
    expect(parentDirPartition.fallbackReason).toBe('overlapping-repair-footprints');

    // 7. filterFindingsForCluster does not leak file-scoped sibling findings to a debt-only cluster
    const debtOnlyCluster = {
      clusterIndex: 1,
      clusterId: 'cluster-2',
      label: 'engine',
      families: ['unit:engine'],
      targetUnits: ['engine'],
      items: [
        {
          gateName: 'open-audit-debt',
          subject: 'engine:debt-1',
          family: 'unit:engine',
          targetUnit: 'engine',
          targetUnits: ['engine'],
          findingId: 'debt-1',
          reason: 'open debt in engine',
          rawLine: '[audit-debt] engine:debt-1: open debt in engine',
        },
      ],
      summary: 'engine debt',
    };
    const siblingOnlyFindings = [
      {
        id: 'comp-1',
        severity: 'critical' as const,
        category: 'parity',
        filePath: 'crates/compiler/src/a.rs',
        message: 'compiler bug 1',
      },
      {
        id: 'comp-2',
        severity: 'critical' as const,
        category: 'parity',
        filePath: 'crates/compiler/src/b.rs',
        message: 'compiler bug 2',
      },
    ];
    expect(filterFindingsForCluster(siblingOnlyFindings, debtOnlyCluster, ['crates/engine'])).toEqual([]);
  });
});
