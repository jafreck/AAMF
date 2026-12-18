import { describe, expect, it } from 'vitest';
import {
  ObligationLedger,
  STRUCTURAL_BLOCKING_AUDIT_CATEGORIES,
  buildUnitAuditShards,
  determineUnitCertificationStatus,
  explainAssuranceLevel,
  externalDepsGuardGate,
  extractChangedDiffInfo,
  filterCausalReauditFindings,
  getStructuralBlockingAuditFindings,
  FindingIndex,
  findingIdentityKey,
  partitionUnitAuditRepairs,
  reconcileAuditVerdicts,
  routeAuditFindings,
  uniqueFindingId,
  verifyPlaceholderWitnesses,
} from '../../src/verification/index.js';
import { resolveLanguagePack } from '../../src/languages/index.js';
import {
  classifyUnitExecutionMode,
  computeStage3SchedulePriorities, computeUnitPriorities,
} from '../../src/analysis/index.js';
import { runReadyUnits } from '../../src/pipeline/stages/stage3/ready-units.js';
import { resolveSourceAssetRole, type FrozenPlan, type GateFinding, type TaskSpec } from '../../src/spec/index.js';

function makeTask(partial: Partial<TaskSpec> & Pick<TaskSpec, 'id' | 'unitId'>): TaskSpec {
  return {
    name: partial.id,
    description: `Task ${partial.id}`,
    sourceFiles: [`src/${partial.id}.c`],
    symbolNames: [partial.id],
    ownedPaths: [`crates/${partial.unitId}/src/${partial.id}.rs`],
    dependsOn: [],
    difficulty: 'medium',
    estimatedLines: 1000,
    acceptanceCriteria: ['Pass'],
    ...partial,
  };
}

describe('Pillar 4 & 5: Sharded Causal Auditing, External-Dep Guard, Offline Flag & Critical-Path Scheduling', () => {
  it('only credits tracked placeholders with a unique passing auditor witness on an exact changed and checked path', () => {
    const pending = [{ id: 'stub-1' }, { id: 'stub-2' }];
    const authored = new Set(['units/core/src/impl.rs']);
    const audit = {
      status: 'completed' as const,
      findings: [],
      coverage: { checkedFiles: ['units/core/src/impl.rs', 'units/core/src/untouched.rs'], checkedSymbols: [] },
      placeholderWitnesses: [
        { obligationId: 'stub-1', targetPath: 'units/core/src/impl.rs' },
        { obligationId: 'stub-2', targetPath: 'units/core/src/untouched.rs' },
      ],
    };
    const result = verifyPlaceholderWitnesses(pending, authored, audit);
    expect(result.witnesses).toEqual([audit.placeholderWitnesses[0]]);
    expect(result.findings).toMatchObject([{ id: 'placeholder-witness:stub-2', severity: 'critical' }]);
    expect(verifyPlaceholderWitnesses(pending, authored, {
      ...audit, placeholderWitnesses: [...audit.placeholderWitnesses, audit.placeholderWitnesses[0]!],
    }).witnesses).toEqual([]);
    expect(verifyPlaceholderWitnesses(pending, authored, { ...audit, status: 'failed' }).witnesses).toEqual([]);
  });

  it('groups repair footprints, keeps ancestor/barrel barriers, and requires explicit evidenced closure', () => {
    const finding = (id: string, path?: string): GateFinding => ({ id, severity: 'major', category: 'parity', message: id, ...(path ? { filePath: 'crates/core/src/symptom.rs', repairPaths: [path] } : {}) });
    const groups = partitionUnitAuditRepairs([
      finding('a', 'crates/core/src/a.rs'), finding('b', 'crates/core/src/b.rs'),
      finding('c', 'crates/core/src/a.rs'), finding('d', 'crates/core/src/lib.rs'),
      finding('e', 'crates/core/src/mod.rs'), finding('f'),
    ], 'crates/core');
    expect(groups.map((g) => g.map((f) => f.id))).toEqual([['a', 'c'], ['b'], ['d', 'e'], ['f']]);
    const prior = [finding('a', 'crates/core/src/a.rs'), finding('b', 'crates/core/src/b.rs')];
    const audit = {
      status: 'completed' as const,
      findings: [],
      coverage: { checkedFiles: ['crates/core/src/a.rs'], checkedSymbols: [] },
      verdicts: [{ findingId: 'a', status: 'confirmed-fixed' as const, evidence: 'checked crates/core/src/a.rs' }],
    };
    const files = audit.coverage.checkedFiles;
    expect(reconcileAuditVerdicts(prior, [], audit, files).findings.map(f => f.id)).toEqual(['b']);
    expect(reconcileAuditVerdicts(prior, [], audit, ['crates/core/src/b.rs']).findings).toEqual(prior);
    expect(reconcileAuditVerdicts(prior, [], { ...audit, status: 'failed' }, files).findings).toEqual(prior);
    expect(reconcileAuditVerdicts(prior, [], { ...audit, coverage: { checkedFiles: [], checkedSymbols: [] } }, files).findings).toEqual(prior);
    const verdict = audit.verdicts[0]!;
    expect(reconcileAuditVerdicts(prior, [], { ...audit, verdicts: [{ ...verdict, evidence: 'ok' }] }, files).findings).toEqual(prior);
    expect(reconcileAuditVerdicts(prior, [], { ...audit, verdicts: [{ ...verdict, status: 'incomplete' }] }, files).findings).toEqual(prior);
    for (const findingId of ['a', 'foreign']) {
      const verdicts = [verdict, { ...verdict, findingId }];
      expect(reconcileAuditVerdicts(prior, [], { ...audit, verdicts }, files)).toMatchObject({
        error: expect.stringContaining(findingId), findings: prior,
      });
    }
    const routed = routeAuditFindings([finding('cross', 'crates/vfs/src/io.rs')], 'crates/core', [{ id: 'core', targetPath: 'crates/core' }, { id: 'vfs', targetPath: 'crates/vfs' }]);
    expect(routed.outOfUnitFindings[0]?.owningUnitId).toBe('vfs');
  });

  it('normalizes unit root and repair footprints without confusing sibling barrels or unscoped findings', () => {
    const finding = (id: string, repairPaths?: string[]): GateFinding => ({
      id, severity: 'major', category: 'parity', message: id, ...(repairPaths ? { repairPaths } : {}),
    });
    const groups = partitionUnitAuditRepairs([
      finding('a', ['./crates/core/src/lib.rs']),
      finding('b', ['crates/core/src/sub/mod.rs']),
      finding('c', ['crates/core/src/sub/deep/file.rs']),
      finding('d', ['crates\\core\\src\\sub\\deep']),
      finding('e', ['crates/core-extra/src/lib.rs']),
      finding('f'),
    ], './crates/core/');
    expect(groups.map((group) => group.map((f) => f.id))).toEqual([['a', 'b'], ['c', 'd'], ['e', 'f']]);
    expect(partitionUnitAuditRepairs([
      finding('a', ['.']), finding('b', ['src/file.rs']), finding('c'),
    ], '.').map((group) => group.map((f) => f.id))).toEqual([['a', 'b'], ['c']]);

    const units = [
      { id: 'root', targetPath: '.' },
      { id: 'core', targetPath: './crates/core/' },
      { id: 'nested', targetPath: 'crates/core/nested' },
      { id: 'sibling', targetPath: 'crates/core-extra' },
    ];
    const routed = routeAuditFindings([
      finding('nested', ['crates\\core\\nested\\file.rs']),
      finding('sibling', ['crates/core-extra/lib.rs']),
      finding('root', ['LICENSE.md']),
      finding('unscoped'),
    ], 'crates/core', units);
    expect(routed.inUnitFindings.map((f) => f.id)).toEqual(['unscoped']);
    expect(routed.outOfUnitFindings.map((entry) => [entry.finding.id, entry.owningUnitId])).toEqual([
      ['nested', 'nested'], ['sibling', 'sibling'], ['root', 'root'],
    ]);
    expect(routeAuditFindings([finding('nested', ['crates/core/nested/file.rs'])], '.', units)
      .outOfUnitFindings[0]?.owningUnitId).toBe('nested');
  });

  it('indexes raw and diagnostic aliases without conflating ambiguous IDs and preserves shard collision IDs', () => {
    const index = new FindingIndex<string>();
    index.add({ id: 'hash-1', gateName: 'gate', aliases: ['raw-1', 'ambiguous'], value: 'one' });
    index.add({ id: 'hash-2', gateName: 'gate', aliases: ['ambiguous'], value: 'two' });
    index.add({ id: 'raw-1', gateName: 'other', aliases: ['hash-1'], value: 'three' });
    expect(index.get('hash-1', 'gate')?.value).toBe('one');
    expect(index.get('raw-1', 'gate')?.value).toBe('one');
    expect(index.get('raw-1', 'other')?.value).toBe('three');
    expect(index.get('ambiguous', 'gate')).toBeUndefined();
    expect(index.get('hash-1')?.value).toBe('one');
    const f: GateFinding = { id: 'F1', filePath: './src/a.rs', line: 2, category: 'parity', severity: 'major', message: 'first' };
    const changed = { ...f, filePath: 'src\\a.rs', message: 'changed' };
    expect(findingIdentityKey(f)).toBe(findingIdentityKey(changed));
    expect(findingIdentityKey(f)).not.toBe(findingIdentityKey({ ...f, line: 3 }));
    const used = new Set(['F1', 'shard:F1']);
    expect(uniqueFindingId('F1', 'shard', used)).toBe('shard:F1:2');
    expect(uniqueFindingId('F1', 'shard', used)).toBe('shard:F1:3');
    expect(uniqueFindingId('shard:F1', 'other', used)).toBe('other:shard:F1');
  });
  it('shards large units (> 5k LOC or > 6 files) deterministically into bounded logical submodule shards', () => {
    const small = buildUnitAuditShards([
      { path: 'crates/core/src/a.rs', estimatedLines: 1200 },
      { path: 'crates/core/src/b.rs', estimatedLines: 800 },
    ]);
    expect(small).toHaveLength(1);
    expect(small[0]?.files).toEqual(['crates/core/src/a.rs', 'crates/core/src/b.rs']);

    // 41k-LOC unit like sql-compiler across 10 files
    const largeFiles = Array.from({ length: 10 }, (_, i) => ({
      path: `crates/sql-compiler/src/${i < 5 ? 'parser' : 'planner'}/mod_${String(i).padStart(2, '0')}.rs`,
      estimatedLines: 4100,
    }));
    const shards = buildUnitAuditShards(largeFiles);
    expect(shards.length).toBeGreaterThanOrEqual(5);
    const allCovered = shards.flatMap((s) => s.files).sort();
    expect(allCovered).toEqual(largeFiles.map((f) => f.path).sort());
    for (const s of shards) {
      expect(s.files.length).toBeLessThanOrEqual(6);
    }
  });

  it('retains exact patch paths and new-side added lines without inferring symbols', () => {
    const patch = [
      'diff --git a/api.toy b/api.toy', '--- a/api.toy', '+++ b/api.toy',
      '@@ -1 +1 @@ expose earlier', '-expose removed', '+expose added',
      'diff --git "a/lib/caf\\303\\251.py" "b/lib/caf\\303\\251.py"',
      '--- "a/lib/caf\\303\\251.py"', '+++ "b/lib/caf\\303\\251.py"',
      '@@ -2,0 +3,3 @@ def caller():', '+async def handle():', '+fn wrong_syntax()', '+++ b/not_a_patch_header.toy',
      'diff --git a/deleted.rs b/deleted.rs', '--- a/deleted.rs', '+++ /dev/null',
      '@@ -1 +0,0 @@', '-pub fn old_code() {}',
      'diff --git a/unknown.txt b/unknown.txt', '--- a/unknown.txt', '+++ b/unknown.txt',
      '@@ -0,0 +1 @@', '+pub fn fabricated() {}',
      'diff --git a/stream.js b/stream.js', '--- a/stream.js', '+++ b/stream.js',
      '@@ -0,0 +1,2 @@', '+function*stream() { yield 1; }', '+let first, second;',
    ].join('\n');
    const result = extractChangedDiffInfo(patch);
    expect([...result.changedFiles]).toEqual(['api.toy', 'lib/café.py', 'deleted.rs', 'unknown.txt', 'stream.js']);
    expect(result.changedLinesByFile.get('lib/café.py')).toEqual([[3, 5]]);

    const findings: GateFinding[] = [
      { id: 'wrong-path', severity: 'minor', category: 'parity', message: 'not linked', causedByChange: { filePath: 'café.py', line: 3 } },
      { id: 'wrong-line', severity: 'major', category: 'parity', message: 'unverified', causedByChange: { filePath: 'lib/café.py', line: 2 } },
      { id: 'exact', severity: 'minor', category: 'parity', message: 'linked', causedByChange: { filePath: 'lib/café.py', line: 3 } },
    ];
    const causal = filterCausalReauditFindings(findings, new Set(), result.changedFiles, result);
    expect(causal.retainedFindings).toMatchObject([
      { id: 'wrong-line', message: 'Unverified causal evidence: unverified' }, findings[2]!,
    ]);
    expect(causal.retainedFindings[0]?.causedByChange).toBeUndefined();
    expect(causal.droppedUnlinkedFindings).toEqual([findings[0]]);
  });

  it('routes out-of-unit audit findings away from the unit resolver and drops unlinked nitpicks on causal re-audit', () => {
    const allUnits = [
      { id: 'core', targetPath: 'crates/core' },
      { id: 'vfs', targetPath: 'crates/vfs' },
    ];
    const findings: GateFinding[] = [
      { id: 'f-in', severity: 'critical', category: 'parity', message: 'bug in core', filePath: 'crates/core/src/a.rs' },
      { id: 'f-sibling', severity: 'major', category: 'parity', message: 'bug in vfs', filePath: 'crates/vfs/src/io.rs' },
      { id: 'f-root', severity: 'major', category: 'doc', message: 'missing license header', filePath: 'LICENSE.md' },
    ];

    const routed = routeAuditFindings(findings, 'crates/core', allUnits);
    expect(routed.inUnitFindings.map((f) => f.id)).toEqual(['f-in']);
    expect(routed.outOfUnitFindings).toEqual([
      { finding: findings[1], target: 'owning-unit', owningUnitId: 'vfs' },
      { finding: findings[2], target: 'workspace' },
    ]);

    // Causal re-audit: retain F_0 items + causally linked regressions, drop unlinked nitpicks
    const frozenQueueIds = new Set(['f-in']);
    const resolverChangedFiles = new Set(['crates/core/src/a.rs']);
    const reauditFindings: GateFinding[] = [
      { id: 'f-in', severity: 'critical', category: 'parity', message: 'still open', filePath: 'crates/core/src/a.rs' },
      {
        id: 'f-regressed',
        severity: 'major',
        category: 'regression',
        message: 'introduced panic in a.rs',
        filePath: 'crates/core/src/a.rs',
        causedByChange: { filePath: 'crates/core/src/a.rs' },
      },
      {
        id: 'f-unlinked-nit',
        severity: 'minor',
        category: 'style',
        message: 'pre-existing untouched file nitpick',
        filePath: 'crates/core/src/untouched.rs',
      },
    ];

    const filtered = filterCausalReauditFindings(reauditFindings, frozenQueueIds, resolverChangedFiles);
    expect(filtered.retainedFindings.map((f) => f.id)).toEqual(['f-in', 'f-regressed']);
    expect(filtered.droppedUnlinkedFindings.map((f) => f.id)).toEqual(['f-unlinked-nit']);

    // Hardened causal filter: bare non-empty causedByChange string on a modified file does NOT bypass,
    // and findings far from changed hunks are dropped when diff line evidence is available.
    const diffPatch = [
      'diff --git a/crates/core/src/a.rs b/crates/core/src/a.rs',
      '--- a/crates/core/src/a.rs',
      '+++ b/crates/core/src/a.rs',
      '@@ -10,3 +10,6 @@ fn fix_overflow(x: i32) -> i32 {',
      '+// check the type of entry',
      '+pub const fn decode_varint(x: u8) -> u8 { x }',
      '+static mut GLOBAL_STATE: usize = 0;',
      '+impl Default for crate::Engine {}',
      '+/* doc */ pub fn inline_doc_fn() {}',
      '-    x + 1',
      '+    x.saturating_add(1)',
    ].join('\n');
    const diffInfo = extractChangedDiffInfo(diffPatch);
    const strictFiltered = filterCausalReauditFindings(
      [
        {
          id: 'f-bare-pretext',
          severity: 'minor',
          category: 'parity',
          message: 'unrelated pretext',
          filePath: 'crates/core/src/a.rs',
          line: 400,
          causedByChange: { filePath: 'modified file' },
        },
        {
          id: 'f-distant-hunk',
          severity: 'minor',
          category: 'parity',
          message: 'far away from edited hunk',
          filePath: 'crates/core/src/a.rs',
          line: 400,
          causedByChange: { filePath: 'crates/core/src/a.rs', line: 400 },
        },
        {
          id: 'f-substring-filename-collision',
          severity: 'minor',
          category: 'parity',
          message: 'unrelated file whose name is a suffix of lib.rs',
          filePath: 'crates/core/src/other.rs',
          causedByChange: { filePath: 'b.rs' },
        },
        {
          id: 'f-real-symbol-regression',
          severity: 'major',
          category: 'parity',
          message: 'regression in fix_overflow',
          filePath: 'crates/core/src/a.rs',
          line: 12,
          causedByChange: { filePath: 'crates/core/src/a.rs', line: 12 },
        },
      ],
      frozenQueueIds,
      new Set([...diffInfo.changedFiles, 'crates/core/src/lib.rs']),
      diffInfo,
    );
    expect(strictFiltered.retainedFindings.map((f) => f.id)).toEqual(['f-real-symbol-regression']);
    expect(strictFiltered.droppedUnlinkedFindings.map((f) => f.id)).toEqual([
      'f-bare-pretext',
      'f-distant-hunk',
      'f-substring-filename-collision',
    ]);

    // Small-file sharding packs up to 16 files per shard within the 5k LOC budget
    const smallHeaderFiles = Array.from({ length: 20 }, (_, i) => ({
      path: `crates/abi/src/hdr_${String(i).padStart(2, '0')}.rs`,
      estimatedLines: 200,
    }));
    const headerShards = buildUnitAuditShards(smallHeaderFiles);
    expect(headerShards).toHaveLength(2);
    expect(headerShards[0]?.files.length).toBe(16);
    expect(headerShards[1]?.files.length).toBe(4);
  });

  it('enforces three-state unit certification and blocks Stage 4 verified assurance when provisional audit debt lacks a passing differential oracle', () => {
    expect(
      determineUnitCertificationStatus({ deterministicPassed: false, remainingAuditFindings: [], auditRoundsExhausted: false }),
    ).toBe('blocked');
    expect(
      determineUnitCertificationStatus({ deterministicPassed: true, remainingAuditFindings: [], auditRoundsExhausted: false }),
    ).toBe('certified');
    expect(
      determineUnitCertificationStatus({
        deterministicPassed: true,
        remainingAuditFindings: [{ id: 'f1', severity: 'major', category: 'parity', message: 'contested' }],
        auditRoundsExhausted: true,
      }),
    ).toBe('provisional');

    // Structural completeness categories NEVER silently age out into 'provisional'
    expect(STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has('unwired-integration')).toBe(true);
    expect(STRUCTURAL_BLOCKING_AUDIT_CATEGORIES.has('missing-export')).toBe(true);
    const unwiredFinding: GateFinding = {
      id: 'unwired-integration:crates/app/src/lib.rs:host',
      severity: 'critical',
      category: 'unwired-integration',
      message: 'Production host only wired in test fixtures',
    };
    const missingExportFinding: GateFinding = {
      id: 'missing-export:crates/capi/src/lib.rs:exports',
      severity: 'major',
      category: 'missing-export',
      message: '88/90 public boundary exports missing',
    };
    expect(getStructuralBlockingAuditFindings([unwiredFinding, missingExportFinding])).toHaveLength(2);
    expect(
      determineUnitCertificationStatus({
        deterministicPassed: true,
        remainingAuditFindings: [unwiredFinding],
        auditRoundsExhausted: true,
      }),
    ).toBe('blocked');
    expect(
      determineUnitCertificationStatus({
        deterministicPassed: true,
        remainingAuditFindings: [missingExportFinding],
        auditRoundsExhausted: true,
      }),
    ).toBe('blocked');
    // Minor structural findings do not block; explicit operator waiver allows provisional
    expect(
      determineUnitCertificationStatus({
        deterministicPassed: true,
        remainingAuditFindings: [{ ...missingExportFinding, severity: 'minor' }],
        auditRoundsExhausted: true,
      }),
    ).toBe('certified');
    expect(
      determineUnitCertificationStatus({
        deterministicPassed: true,
        remainingAuditFindings: [missingExportFinding],
        auditRoundsExhausted: true,
        unitId: 'capi',
        waivers: [{ id: 'W-1', scope: 'missing-export', reason: 'staged rollout' }],
      }),
    ).toBe('provisional');

    // Unified waiver matching: certification AND ObligationLedger settlement MUST agree on
    // finding ID, category, unit-scoped category, and full `audit-debt:<unitId>:<findingId>` scopes,
    // and both MUST reject wrong-unit scopes.
    const matchingScopes = [
      'missing-export',
      missingExportFinding.id,
      `audit-debt:capi:${missingExportFinding.id}`,
      'audit-debt:capi:missing-export',
      'audit-debt:capi',
    ];
    for (const scope of matchingScopes) {
      const waiver = { id: `W-${scope}`, scope, reason: 'approved' };
      expect(
        determineUnitCertificationStatus({
          deterministicPassed: true,
          remainingAuditFindings: [missingExportFinding],
          auditRoundsExhausted: true,
          unitId: 'capi',
          waivers: [waiver],
        }),
      ).toBe('provisional');
      const ledger = new ObligationLedger({ waivers: [waiver] });
      const obId = `audit-debt:capi:${missingExportFinding.id}`;
      ledger.seed([
        {
          id: obId,
          kind: 'audit-debt',
          subject: `[${missingExportFinding.category}] crates/capi/src/lib.rs: ${missingExportFinding.message}`,
          unitId: 'capi',
        },
      ]);
      expect(ledger.waive(obId, waiver).status).toBe('waived');
    }

    const wrongUnitScopes = [
      'audit-debt:other:missing-export',
      `audit-debt:other:${missingExportFinding.id}`,
    ];
    for (const scope of wrongUnitScopes) {
      const waiver = { id: `W-wrong-${scope}`, scope, reason: 'wrong unit' };
      expect(
        determineUnitCertificationStatus({
          deterministicPassed: true,
          remainingAuditFindings: [missingExportFinding],
          auditRoundsExhausted: true,
          unitId: 'capi',
          waivers: [waiver],
        }),
      ).toBe('blocked');
      const ledger = new ObligationLedger({ waivers: [waiver] });
      const obId = `audit-debt:capi:${missingExportFinding.id}`;
      ledger.seed([
        {
          id: obId,
          kind: 'audit-debt',
          subject: `[${missingExportFinding.category}] crates/capi/src/lib.rs: ${missingExportFinding.message}`,
          unitId: 'capi',
        },
      ]);
      expect(() => ledger.waive(obId, waiver)).toThrow(/does not cover/);
    }

    const treeOid = 'a'.repeat(40);
    const baseGates = [
      { gateName: 'test', tier: 3 as const, passed: true, treeOid, durationMs: 10, findings: [], evidence: { gateKind: 'test', testsDiscovered: 5, testsPassed: 5, verificationProfileId: 'v1' } },
      { gateName: 'audit', tier: 3 as const, passed: true, treeOid, durationMs: 10, findings: [], evidence: { gateKind: 'semantic-audit', checkedFiles: ['a.rs'], checkedSymbols: ['f'] } },
    ];
    const closedObligations = { total: 1, discharged: 1, waived: 0, unverified: 0, open: 0, closed: true, openIds: [], unverifiedIds: [], mismatchedTreeIds: [] };

    // Without differential oracle, provisional unit debt forces 'unverified'
    const blockedAssurance = explainAssuranceLevel({
      finalTreeOid: treeOid, verificationProfileId: 'v1',
      gateResults: baseGates,
      obligationClosure: closedObligations,
      operatorOraclePassed: false,
      openAuditDebtUnits: ['sql-compiler'],
    });
    expect(blockedAssurance.level).toBe('unverified');
    expect(blockedAssurance.reasons.join(' ')).toContain('sql-compiler');

    // A passing differential suite is not proof that outstanding audit debt was resolved.
    const passedAssurance = explainAssuranceLevel({
      finalTreeOid: treeOid, verificationProfileId: 'v1',
      gateResults: [...baseGates, {
        gateName: 'oracle-verify', tier: 3, passed: true, treeOid, durationMs: 1, findings: [],
        evidence: { gateKind: 'oracle', mode: 'full', commandsRun: ['differential'], verificationProfileId: 'v1' },
      }],
      obligationClosure: closedObligations,
      operatorOraclePassed: true,
      openAuditDebtUnits: ['sql-compiler'],
    });
    expect(passedAssurance.level).toBe('unverified');
  });

  it('enforces pre-build externalDepsGuardGate and Rust --offline flag cleanly', async () => {
    const cargoWithExternal = [
      '[package]',
      'name = "demo-app"',
      '[dependencies]',
      'demo-core = { path = "../core" }',
      'serde = "1.0"',
    ].join('\n');

    const blocked = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoWithExternal }],
      allowExternalDependencies: false,
      workspacePackageNames: ['demo-core'],
    });
    expect(blocked.passed).toBe(false);
    expect(blocked.findings).toHaveLength(1);
    expect(blocked.findings[0]?.message).toContain("External non-workspace dependency 'serde'");

    const allowed = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoWithExternal }],
      allowExternalDependencies: false,
      allowedDependencies: ['serde'],
      workspacePackageNames: ['demo-core'],
    });
    expect(allowed.passed).toBe(true);

    // Waived external dependency + allowExternalDependencies=true pass-through + package.json + go.mod
    const waived = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoWithExternal }],
      allowExternalDependencies: false,
      waivers: [{ id: 'w1', scope: 'external-dep:serde', reason: 'approved' }],
    });
    expect(waived.passed).toBe(true);

    const noop = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoWithExternal }],
      allowExternalDependencies: true,
    });
    expect(noop.passed).toBe(true);

    const pkgAndGoBlocked = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [
        {
          path: 'packages/app/package.json',
          content: JSON.stringify({
            name: 'app',
            dependencies: { '@ws/core': 'workspace:*', local: 'file:../local', axios: '^1.7.0' },
          }),
        },
        {
          path: 'go.mod',
          content: 'module example.com/app\n\nrequire (\n\tgithub.com/pkg/errors v0.9.1\n)\nrequire golang.org/x/sys v0.20.0\n',
        },
      ],
      allowExternalDependencies: false,
    });
    expect(pkgAndGoBlocked.passed).toBe(false);
    expect(pkgAndGoBlocked.findings.map((f) => f.id)).toEqual([
      'external-dep:packages/app/package.json:axios',
      'external-dep:go.mod:github.com/pkg/errors',
      'external-dep:go.mod:golang.org/x/sys',
    ]);

    // Issue 11: Cargo TOML sub-tables & dotted keys
    const cargoSubtablesAndDotted = [
      '[package]',
      'name = "subtable-demo"',
      '[dependencies]',
      'ws_core.workspace = true',
      'local_util.path = "../util"',
      'ext_dotted.version = "2.0"',
      'ext_dotted.features = ["derive"]',
      '[dependencies.serde]',
      'version = "1.0"',
      '[dev-dependencies.local_test]',
      'path = "../local-test"',
      '[target.\'cfg(unix)\'.dependencies.libc]',
      'version = "0.2"',
    ].join('\n');
    const subtableRes = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoSubtablesAndDotted }],
      allowExternalDependencies: false,
    });
    expect(subtableRes.passed).toBe(false);
    expect(subtableRes.findings.map((f) => f.id).sort()).toEqual([
      'external-dep:crates/app/Cargo.toml:ext_dotted',
      'external-dep:crates/app/Cargo.toml:libc',
      'external-dep:crates/app/Cargo.toml:serde',
    ]);

    // Cargo `package = "..."` alias bypass guard (inline table, quoted inline key, dotted key, and subtable)
    const cargoPackageAlias = [
      '[package]',
      'name = "alias-demo"',
      '[dependencies]',
      'workspace_pkg = { package = "external-crate", version = "1.0" }',
      'workspace_quoted = { "package" = "external-quoted", version = "1.0" }',
      'workspace_dotted.package = "external-dotted"',
      'workspace_dotted.version = "2.0"',
      '[dependencies.workspace_sub]',
      "package = 'external-sub'",
      'version = "3.0"',
    ].join('\n');
    const aliasRes = await externalDepsGuardGate.run({
      treeOid: 'b'.repeat(40),
      manifests: [{ path: 'crates/app/Cargo.toml', content: cargoPackageAlias }],
      allowExternalDependencies: false,
      workspacePackageNames: ['workspace_pkg', 'workspace_quoted', 'workspace_dotted', 'workspace_sub'],
    });
    expect(aliasRes.passed).toBe(false);
    expect(aliasRes.findings.map((f) => f.id).sort()).toEqual([
      'external-dep:crates/app/Cargo.toml:external-crate',
      'external-dep:crates/app/Cargo.toml:external-dotted',
      'external-dep:crates/app/Cargo.toml:external-quoted',
      'external-dep:crates/app/Cargo.toml:external-sub',
    ]);

    // Issue 14: Offline flag helper for Rust (env-prefixed, chained, -- args) vs non-Rust
    const { applyOfflineVerifyFlag } = resolveLanguagePack('rust');
    expect(applyOfflineVerifyFlag('cargo test -p core')).toBe('cargo test -p core --offline');
    expect(applyOfflineVerifyFlag('cargo clippy --workspace -- -D warnings')).toBe(
      'cargo clippy --workspace --offline -- -D warnings',
    );
    expect(
      applyOfflineVerifyFlag(
        'RUSTFLAGS="-D warnings" cargo build --workspace && RUST_LOG=info cargo test -- --nocapture',
      ),
    ).toBe(
      'RUSTFLAGS="-D warnings" cargo build --workspace --offline && RUST_LOG=info cargo test --offline -- --nocapture',
    );
    expect(applyOfflineVerifyFlag('cargo test --offline')).toBe('cargo test --offline');
    expect(applyOfflineVerifyFlag('cargo +stable -q --color always test -p core'))
      .toBe('cargo +stable -q --color always test -p core --offline');
    expect(applyOfflineVerifyFlag('cargo --locked -Z unstable-options build'))
      .toBe('cargo --locked -Z unstable-options build --offline');
    expect(applyOfflineVerifyFlag('cargo run -- test')).toBe('cargo run -- test');
    expect(resolveLanguagePack('go').applyOfflineVerifyFlag('go test ./...')).toBe('go test ./...');
  });

  it('schedules hub units ahead of independent leaf units (zero priority inversion) and classifies wide-unit mode', async () => {
    const plan: FrozenPlan = {
      planHash: 'c'.repeat(64),
      units: [
        { id: 'big-leaf', name: 'Big Leaf', targetPath: 'crates/big-leaf', sourceFiles: ['l.c'], dependsOn: [] },
        { id: 'hub-core', name: 'Hub Core', targetPath: 'crates/core', sourceFiles: ['c.c'], dependsOn: [] },
        { id: 'mid-a', name: 'Mid A', targetPath: 'crates/mid-a', sourceFiles: ['a.c'], dependsOn: ['hub-core'] },
        { id: 'mid-b', name: 'Mid B', targetPath: 'crates/mid-b', sourceFiles: ['b.c'], dependsOn: ['hub-core'] },
        { id: 'top-app', name: 'Top App', targetPath: 'crates/app', sourceFiles: ['t.c'], dependsOn: ['mid-a', 'mid-b'] },
      ],
      tasks: [
        makeTask({ id: 'leaf-1', unitId: 'big-leaf', estimatedLines: 2000 }),
        makeTask({ id: 'core-1', unitId: 'hub-core', estimatedLines: 500 }),
        makeTask({ id: 'mid-a-1', unitId: 'mid-a', estimatedLines: 3000 }),
        makeTask({ id: 'mid-b-1', unitId: 'mid-b', estimatedLines: 3000 }),
        makeTask({ id: 'app-1', unitId: 'top-app', estimatedLines: 2000 }),
      ],
      effectiveParallelWidth: 2,
      serializationRatio: 0.5,
      createdAt: '2026-12-11T00:00:00.000Z',
    };

    const priorities = computeUnitPriorities(plan);
    expect(priorities[0]?.unitId).toBe('hub-core');

    // Even with concurrency=1, hub-core MUST execute before big-leaf (no hub starvation!)
    const startOrder: string[] = [];
    await runReadyUnits(
      plan,
      async (unit) => {
        startOrder.push(unit.id);
        return unit.id;
      },
      { concurrency: 1, schedulePriorities: computeStage3SchedulePriorities(plan) },
    );
    expect(startOrder[0]).toBe('hub-core');
    expect(startOrder.indexOf('top-app')).toBeGreaterThan(startOrder.indexOf('mid-a'));
    expect(startOrder.indexOf('top-app')).toBeGreaterThan(startOrder.indexOf('mid-b'));

    // Wide-unit classification: requires maxParallelWidth >= 3 AND totalEstimatedLines >= 10_000
    const wideDecision = classifyUnitExecutionMode([
      makeTask({ id: 'w1', unitId: 'sql', estimatedLines: 4000 }),
      makeTask({ id: 'w2', unitId: 'sql', estimatedLines: 4000 }),
      makeTask({ id: 'w3', unitId: 'sql', estimatedLines: 4000 }),
    ]);
    expect(wideDecision.mode).toBe('wide-unit');

    const defaultDecision = classifyUnitExecutionMode([
      makeTask({ id: 's1', unitId: 'small', estimatedLines: 500 }),
      makeTask({ id: 's2', unitId: 'small', estimatedLines: 500, dependsOn: ['s1'] }),
    ]);
    expect(defaultDecision.mode).toBe('stateful-unit-branch');

    // Asset role resolution (deliverable vs fixture/schema/reference)
    expect(resolveSourceAssetRole({ path: 'LICENSE.md', kind: 'asset', targetPath: 'LICENSE.md' })).toBe('deliverable');
    expect(resolveSourceAssetRole({ path: 'test/data.sql', kind: 'fixture', targetPath: 'test/data.sql' })).toBe('fixture');
    expect(resolveSourceAssetRole({ path: 'parse.y', kind: 'schema', targetPath: 'parse.y' })).toBe('schema');
    expect(resolveSourceAssetRole({ path: 'README.txt', kind: 'asset', role: 'reference' })).toBe('reference');
  });
});
