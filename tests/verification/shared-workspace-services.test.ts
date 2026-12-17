import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '../../src/logging/logger.js';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { applyDeclarativeWiring } from '../../src/languages/wiring.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import { buildWorkspaceDeterministicGateSteps, VerificationService } from '../../src/verification/workspace/gates.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, normalizeRepoRelativePath } from '../../src/workspace/paths.js';
import { convergenceGatePredicate, convergenceSpanKinds } from '../../src/observability/convergence/projection.js';
import { UnitBranch, UnitBranchCheckpoint } from '../../src/pipeline/units/branch.js';
import { IntegrationCursor, stageInput } from '../../src/pipeline/runtime/context.js';
import type { UnitWipState } from '../../src/spec/contracts.js';

describe('shared workspace services', () => {
  it('owns normalization, containment and authored deltas independently of stages', () => {
    expect(normalizeRepoRelativePath('./crates\\core/src/lib.rs')).toBe('crates/core/src/lib.rs');
    expect(normalizeRepoRelativePath('../crates/core')).toBeUndefined();
    expect(isPathInsidePrefix('crates/core/src/lib.rs', 'crates/core')).toBe(true);
    expect(isPathInsidePrefix('crates/core-other/src/lib.rs', 'crates/core')).toBe(false);
    expect(authoredDeltaFromDiffs([
      { path: 'a', status: 'A' }, { path: 'b', status: 'M' }, { path: 'c', status: 'T' }, { path: 'd', status: 'D' },
    ])).toEqual({ added: ['a'], modified: ['b', 'c'], deleted: ['d'] });
  });

  it('allows verification callers to choose waiver scope and tiers without stage coupling', () => {
    const spec = parseMigrationSpec({
      projectName: 'shared-gates', source: { path: '/source', language: 'c' },
      target: { outputPath: '/target', language: 'rust', commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test' } },
    });
    const ctx = { spec, languagePack: resolveTargetLanguagePack('rust'), sandbox: { confined: true, exec: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false }) } };
    const lease = { leaseId: 'l', path: '/target', leaseRoot: '/target', baseCommit: 'base', env: {}, usedCowCheckout: false, release: async () => {} };
    const steps = buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'adopt', undefined, {
      waiverScope: 'adopt', tiers: { build: 1, lint: 2, test: 2 },
    });
    expect(steps.map((s) => [s.name, s.tier, s.waiverScope])).toEqual([
      ['adopt-build', 1, undefined], ['adopt-lint', 2, undefined], ['adopt-test', 2, 'adopt'],
    ]);
    expect(buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'final', undefined, { waiverScope: 'stage5' })[2]?.waiverScope).toBe('stage5');
    expect(buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'neutral')[2]?.waiverScope).toBeUndefined();
    expect(convergenceGatePredicate(4)).toContain("id LIKE 'stage4:%'");
    expect(convergenceGatePredicate(5)).toContain("id LIKE 'stage5:%'");
    expect(convergenceSpanKinds(4)).toContain('stage4-wave');
    expect(convergenceSpanKinds(5)).toContain('stage5-audit-shard');
  });

  it('binds explicit upstream stage inputs and scopes verification commands by task, unit and workspace', () => {
    const explicit = { plan: 'explicit' };
    expect(stageInput(explicit, { plan: 'hydrated' }, 'Stage 3')).toBe(explicit);
    expect(stageInput(undefined, explicit, 'Stage 3')).toBe(explicit);
    expect(() => stageInput(undefined, undefined, 'Stage 3')).toThrow('Stage 3 requires its explicit upstream input');
    const spec = parseMigrationSpec({
      projectName: 'verification-service', source: { path: '/source', language: 'c' },
      target: { outputPath: '/target', language: 'rust', commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitTest: 'mock-unit {unit}' } },
    });
    const sandbox = { confined: true, exec: vi.fn(async () => ({ exitCode: 0, stdout: 'test result: ok. 1 passed', stderr: '', durationMs: 0, timedOut: false })) };
    const service = new VerificationService({ spec, sandbox, languagePack: resolveTargetLanguagePack('rust') });
    const unit = { id: 'u', name: 'Unit', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] };
    const common = { kind: 'test' as const, tier: 2 as const, treeOid: 'tree', worktreePath: '/target', packageName: 'actual-package' };
    const task = service.command({ ...common, scope: { kind: 'task', unit, taskId: 'task' }, name: 'task' });
    const unitGate = service.command({ ...common, scope: { kind: 'unit', unit }, name: 'unit' });
    const workspace = service.command({ ...common, scope: { kind: 'workspace', operation: 'adopt' }, name: 'adopt' });
    expect(task?.waiverScope).toBe('task');
    expect(unitGate?.waiverScope).toBe('u');
    expect(workspace?.waiverScope).toBe('adopt');
    expect(service.command({ ...common, scope: { kind: 'unit', unit }, name: 'explicit', waiverScope: 'override' })?.waiverScope).toBe('override');
  });

  it('fences successive unit WIP saves against the prior ref and copies checkpoint overrides', async () => {
    const state: UnitWipState = {
      version: 1, runId: 'run', generation: 1, planHash: 'plan', unitId: 'unit', mode: 'wide-unit',
      forkCommit: 'fork', forkTreeOid: 'fork-tree', completedTaskIds: [], spineDone: false,
      integrateDone: false, wiringDeltas: [], dischargedObligationIds: [], updatedAt: 'old',
    };
    const saveUnitWip = vi.fn(async (input: Parameters<ConstructorParameters<typeof UnitBranchCheckpoint>[0]['saveUnitWip']>[0]) => ({
      commitOid: `commit-${input.treeOid}`, treeOid: input.treeOid, state: input.state,
    }));
    const checkpoint = new UnitBranchCheckpoint({ saveUnitWip });
    const branch = new UnitBranch({ saveUnitWip }, 'unit', 'wide-unit', { commitOid: 'initial', state });
    branch.completeTask('first');
    expect(branch.completedTaskIds).toEqual(new Set(['first']));
    expect(branch.mode).toBe('wide-unit');
    expect(branch.commit).toBe('initial');
    const completed = ['a'];
    await checkpoint.save('first', 'first', state, { completedTaskIds: completed });
    completed.push('b');
    await checkpoint.save('second', 'second', state);
    expect(saveUnitWip.mock.calls.map(([input]) => input.expectedOldCommit)).toEqual(['', 'commit-first']);
    expect(saveUnitWip.mock.calls[0]?.[0].state.completedTaskIds).toEqual(['a']);
    expect(saveUnitWip.mock.calls[1]?.[0].state.completedTaskIds).toEqual([]);
    expect(checkpoint.commit).toBe('commit-second');
  });

  it('owns recoverable unit transitions and keeps an explicit integration cursor pinned through promotions', async () => {
    const state: UnitWipState = {
      version: 1, runId: 'run', generation: 1, planHash: 'plan', unitId: 'unit', mode: 'wide-unit',
      forkCommit: 'fork', forkTreeOid: 'fork-tree', completedTaskIds: [], spineDone: false,
      integrateDone: false, wiringDeltas: [], dischargedObligationIds: [], updatedAt: 'old',
    };
    const saveUnitWip = vi.fn(async (input: Parameters<ConstructorParameters<typeof UnitBranchCheckpoint>[0]['saveUnitWip']>[0]) => ({
      commitOid: `commit-${input.treeOid}`, treeOid: input.treeOid, state: input.state,
    }));
    const branch = new UnitBranch({ saveUnitWip }, 'unit', 'wide-unit', { commitOid: 'initial', state });
    branch.setFork('new-fork', 'new-tree');
    branch.setSpineDone(true);
    branch.completeTask('task');
    branch.addWiring({ taskId: 'task', delta: { modules: ['module'] } });
    branch.discharge('obligation');
    branch.recordAuditedBlobs({ 'a.rs': 'blob' });
    branch.recordRaceNote('race');
    branch.setIntegrateDone(true);
    await branch.save('next', 'checkpoint');
    expect(saveUnitWip.mock.calls[0]?.[0].state).toMatchObject({
      forkCommit: 'new-fork', forkTreeOid: 'new-tree', spineDone: true, integrateDone: true,
      completedTaskIds: ['task'], wiringDeltas: [{ taskId: 'task', delta: { modules: ['module'] } }],
      dischargedObligationIds: ['obligation'], auditedFileBlobs: { 'a.rs': 'blob' }, parallelTestRaceNotes: ['race'],
    });
    expect(branch.snapshot()).toMatchObject({ spineDone: true, integrateDone: true });
    const read = vi.fn(async () => ({ commitOid: 'ledger', treeOid: 'ledger-tree' }));
    const cursor = new IntegrationCursor(read, { commitOid: 'supplied', treeOid: 'supplied-tree' });
    expect(await cursor.read()).toEqual({ commitOid: 'supplied', treeOid: 'supplied-tree' });
    cursor.advance('promoted', 'promoted-tree');
    expect(await cursor.read()).toEqual({ commitOid: 'promoted', treeOid: 'promoted-tree' });
    expect(read).not.toHaveBeenCalled();
    await expect(cursor.assertAuthoritative()).rejects.toThrow('Integration changed');
  });

  it('applies supported manifest entries through pack hooks, preserving existing entries and rejecting unsafe keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aamf-shared-wiring-'));
    try {
      const rust = join(dir, 'Cargo.toml');
      const js = join(dir, 'package.json');
      await writeFile(rust, '[package]\nname = "u"\n\n[features]\ndefault = []\n');
      await writeFile(js, '{"name":"u","scripts":{"build":"keep"}}');
      const rustPack = resolveTargetLanguagePack('rust');
      const jsPack = resolveTargetLanguagePack('typescript');
      expect(rustPack.mergeManifestWiring).toBeTypeOf('function');
      expect(jsPack.mergeManifestWiring).toBeTypeOf('function');
      const logger = new Logger({ logDir: dir, level: 'warn', console: false });
      const warnings = vi.spyOn(logger, 'warn');
      const rustDelta = { manifestEntries: { features: { default: ['not-applied'], extra: ['dep:optional'] }, dependencies: {} } };
      const jsDelta = { manifestEntries: { scripts: { build: 'replace', test: 'run' }, dependencies: { injected: 'bad' } } };
      await applyDeclarativeWiring(dir, rustDelta, { added: [], modified: [], deleted: [] }, rustPack, undefined, logger);
      await applyDeclarativeWiring(dir, jsDelta, { added: [], modified: [], deleted: [] }, jsPack, undefined, logger);
      await applyDeclarativeWiring(dir, rustDelta, { added: [], modified: [], deleted: [] }, rustPack);
      await applyDeclarativeWiring(dir, jsDelta, { added: [], modified: [], deleted: [] }, jsPack);
      const cargo = await readFile(rust, 'utf8');
      expect(cargo.match(/extra =/g)).toHaveLength(1);
      expect(cargo).toContain('default = []');
      expect(cargo).not.toContain('not-applied');
      expect(JSON.parse(await readFile(js, 'utf8'))).toEqual({ name: 'u', scripts: { build: 'keep', test: 'run' } });
      expect(warnings.mock.calls.flat()).toEqual(expect.arrayContaining([expect.stringContaining('unsupported manifest entry "dependencies"')]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
