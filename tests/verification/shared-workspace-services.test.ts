import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Logger } from '../../src/logging/logger.js';
import { resolveLanguagePack } from '../../src/languages/metadata.js';
import { applyDeclarativeWiring } from '../../src/languages/wiring.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import { boundLine } from '../../src/verification/index.js';
import { convergenceWaiverOptions } from '../../src/verification/workspace/gates.js';
import { buildWorkspaceDeterministicGateSteps, VerificationService } from '../../src/verification/workspace/gates.js';
import { formatDiagnosticExcerpt, recordGateResultsToLedger } from '../../src/verification/workspace/index.js';
import { recordGateDispositionToLedger, runRecordedGate } from '../../src/verification/workspace/ledger.js';
import { RunLedger } from '../../src/workspace/run-ledger.js';
import { GateRunner } from '../../src/verification/gate-runner.js';
import { cargoTestReport } from '../helpers/test-reports.js';
import { authoredDeltaFromDiffs, isPathInsidePrefix, normalizeRepoRelativePath } from '../../src/workspace/paths.js';
import { UnitRevisions } from '../../src/pipeline/units/revision.js';
import { IntegrationCursor } from '../../src/pipeline/runtime/context.js';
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
    const ctx = { spec, languagePack: resolveLanguagePack('rust'), sandbox: { confined: true, exec: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 0, timedOut: false }) } };
    const lease = { leaseId: 'l', path: '/target', leaseRoot: '/target', baseCommit: 'base', env: {}, usedCowCheckout: false, release: async () => {} };
    const steps = buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'adopt', undefined, {
      waiverScope: 'adopt', tiers: { build: 1, lint: 2, test: 2 },
    });
    expect(steps.map((s) => [s.name, s.tier, s.waiverScope])).toEqual([
      ['adopt-build', 1, undefined], ['adopt-lint', 2, undefined], ['adopt-test', 2, 'adopt'],
    ]);
    expect(buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'final', undefined, { waiverScope: 'stage5' })[2]?.waiverScope).toBe('stage5');
    expect(buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'neutral')[2]?.waiverScope).toBeUndefined();
  });

  it('isolates Stage 4, Stage 5 and neutral zero-test waivers', async () => {
    const spec = parseMigrationSpec({
      projectName: 'waiver-alias', source: { path: '/source', language: 'c' },
      target: { outputPath: '/target', language: 'rust', commands: { test: 'mock-test' } },
    });
    const ctx = { spec, languagePack: resolveLanguagePack('rust'), sandbox: { confined: true, exec: async () => ({ exitCode: 0, stdout: cargoTestReport(0), stderr: '', durationMs: 0, timedOut: false }) } };
    const lease = { leaseId: 'l', path: '/target', leaseRoot: '/target', baseCommit: 'base', env: {}, usedCowCheckout: false, release: async () => {} };
    const stage5 = convergenceWaiverOptions(5);
    expect(stage5).toEqual({ waiverScope: 'stage5' });
    expect(convergenceWaiverOptions(4)).toEqual({ waiverScope: 'stage4' });
    const steps = buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'verified', undefined, stage5);
    expect(steps.find((step) => step.gateKind === 'test')).toMatchObject({ waiverScope: 'stage5' });
    for (const scope of ['stage5', 'zero-tests:stage5', 'zero-tests:verified-test', '*', 'zero-tests:*']) {
      const runner = new GateRunner({ waivers: [{ id: 'w', scope, reason: 'known empty suite' }] });
      expect((await runner.runAll('tree', steps)).passed, scope).toBe(scope === 'zero-tests:stage5');
    }
    const unrelated = new GateRunner({ waivers: [{ id: 'w', scope: 'zero-tests:unrelated', reason: 'not applicable' }] });
    expect((await unrelated.runAll('tree', steps)).passed).toBe(false);
    const stage4 = buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'oracle', undefined, convergenceWaiverOptions(4));
    const stage5Only = new GateRunner({ waivers: [{ id: 'w', scope: 'zero-tests:stage5', reason: 'only Stage 5' }] });
    expect((await stage5Only.runAll('tree', stage4)).passed).toBe(false);
    const neutral = buildWorkspaceDeterministicGateSteps(ctx, lease, 'tree', 'neutral');
    const legacy = new GateRunner({ waivers: [{ id: 'w', scope: 'zero-tests:stage4', reason: 'only Stage 4' }] });
    expect((await legacy.runAll('tree', stage4)).passed).toBe(true);
    expect((await legacy.runAll('tree', steps)).passed).toBe(false);
    expect((await legacy.runAll('tree', neutral)).passed).toBe(false);
  });

  it('shares diagnostic excerpts and persists execution before its work or a separate policy decision', async () => {
    expect(boundLine('a\n b')).toBe('a b');
    const pack = { failedGates: [], findings: [], totalRawFindings: 0, deduplicatedCount: 0, truncatedFindings: 0, diffExcerpts: [], summary: 'failure' };
    expect(formatDiagnosticExcerpt(pack)).toBe('');
    expect(formatDiagnosticExcerpt({ ...pack, commandOutput: ' output ' })).toBe('output');
    expect(formatDiagnosticExcerpt({ ...pack, commandOutput: 'abc def' }, 4)).toBe('abc...');
    const ledger = new RunLedger(':memory:');
    try {
      ledger.initRun({ runId: 'gates', planHash: 'plan', activeCommit: 'commit' });
      ledger.startSession({ sessionId: 'owner', generation: 0, pid: 1, hostname: 'host', command: 'run' });
      const spanId = ledger.startSpan({ sessionId: 'owner', generation: 0, stage: 3, kind: 'unit-gate-det', unitId: 'u' });
      const ctx = { ledger, sessionId: 'owner', getActivity: () => ({ stage: 3, spanId }) };
      const raw = { gateName: 'test', tier: 2 as const, treeOid: 'tree', passed: false, durationMs: 3, findings: [] };
      const run = vi.fn(async () => {
        expect(ledger.listVerifications()).toMatchObject([{
          status: 'started', spanId, sessionId: 'owner', treeOid: 'tree', verificationTreeOid: 'wired-tree',
        }]);
        expect(ledger.listGateResults()).toEqual([]);
        return raw;
      });
      const result = await runRecordedGate(ctx, 0, {
        stage: 3, kind: 'unit', id: 'u', treeOid: 'tree', verificationTreeOid: 'wired-tree',
      }, run);
      recordGateResultsToLedger(ctx, 0, 'unit', 'u', [result]);
      expect(ledger.listGateResults()).toHaveLength(1);
      expect(() => recordGateResultsToLedger(ctx, 0, 'unit', 'u', [raw])).toThrow(/Missing or mismatched execution receipt/);
      expect(() => recordGateResultsToLedger(ctx, 0, 'unit', 'other', [result])).toThrow(/Missing or mismatched execution receipt/);
      expect(() => recordGateResultsToLedger(ctx, 1, 'unit', 'u', [result])).toThrow(/Missing or mismatched execution receipt/);
      recordGateResultsToLedger(ctx, 0, 'unit', 'u', [{ ...result, passed: true, deferred: true, deferralReason: 'later' }]);
      recordGateDispositionToLedger(ctx, 0, 'unit', 'u', { ...raw, gateName: 'audit', passed: true, deferred: true },
        'deferral', 'Risk policy did not select this audit');
      expect(ledger.listGateResults()).toMatchObject([
        { id: result.gateReceiptId, verificationId: result.verificationId, passed: false, spanId, durationMs: 3,
          evidence: { verificationTreeOid: 'wired-tree' } },
        { sourceGateId: result.gateReceiptId, decisionKind: 'deferral', deferred: true, durationMs: 0 },
        { decisionKind: 'deferral', evidence: { decisionContext: 'Risk policy did not select this audit' }, durationMs: 0 },
      ]);
      expect(ledger.listVerifications()).toHaveLength(1);
      run.mockClear();
      await expect(runRecordedGate(ctx, 0, { stage: 3, kind: 'unit', id: 'other', treeOid: 'tree' }, run)).rejects.toThrow(/does not match unit/);
      expect(run).not.toHaveBeenCalled();
    } finally {
      ledger.close();
    }
  });

  it('scopes verification commands by task, unit and workspace', () => {
    const spec = parseMigrationSpec({
      projectName: 'verification-service', source: { path: '/source', language: 'c' },
      target: { outputPath: '/target', language: 'rust', commands: { build: 'mock-build', lint: 'mock-lint', test: 'mock-test', unitTest: 'mock-unit {unit}' } },
    });
    const sandbox = { confined: true, exec: vi.fn(async () => ({ exitCode: 0, stdout: cargoTestReport(1), stderr: '', durationMs: 0, timedOut: false })) };
    const service = new VerificationService({ spec, sandbox, languagePack: resolveLanguagePack('rust') });
    const unit = { id: 'u', name: 'Unit', targetPath: 'crates/u', sourceFiles: [], dependsOn: [] };
    const common = { kind: 'test' as const, tier: 2 as const, treeOid: 'tree', worktreePath: '/target', packageName: 'actual-package' };
    const task = service.command({ ...common, scope: { kind: 'task', unit, taskId: 'task' }, name: 'task' });
    const unitGate = service.command({ ...common, scope: { kind: 'unit', unit }, name: 'unit' });
    const workspace = service.command({ ...common, scope: { kind: 'workspace' }, name: 'adopt', waiverScope: 'adopt' });
    expect(task?.waiverScope).toBe('task');
    expect(unitGate?.waiverScope).toBe('u');
    expect(workspace?.waiverScope).toBe('adopt');
    expect(service.command({ ...common, scope: { kind: 'unit', unit }, name: 'explicit', waiverScope: 'override' })?.waiverScope).toBe('override');
  });

  it('keeps the prior fork and evidence when the next revision fails to commit', async () => {
    const state: UnitWipState = {
      version: 1, runId: 'run', generation: 1, planHash: 'plan', unitId: 'unit', mode: 'wide-unit',
      forkCommit: 'fork', forkTreeOid: 'fork-tree', dependencyVersions: {}, zeroSpine: false, updatedAt: 'old',
    };
    const ledger = new RunLedger(':memory:');
    try {
      ledger.initRun({ runId: 'run', planHash: 'plan', generation: 1, activeCommit: 'fork' });
      const revisions = new UnitRevisions(async input => {
        if (input.treeOid === 'reject') throw new Error('stale');
        return ledger.saveUnitWip({ ...input, commitOid: `commit-${input.treeOid}` }, input.expectedOldCommit);
      }, false);
      revisions.start(state);
      await revisions.accept('spine', 'spine', { kind: 'spine', taskId: 'spine:unit' });
      ledger.upsertObligation(1, {
        id: 'obligation', unitId: 'unit', ownerTaskId: 'task', kind: 'skeleton-placeholder', subject: 'a.rs', status: 'open',
      });
      ledger.retainObject(1, 'attempt:task', 'prior-attempt', 'generation');
      await revisions.accept('leaf', 'leaf', {
        kind: 'task', taskId: 'task',
        wiringDelta: { modules: ['module'] }, dischargedObligationIds: ['obligation'],
        auditedFileBlobs: { 'a.rs': 'blob' }, deferredParallelTestRaceNote: 'race',
      });
      expect(ledger.listObjectPins().some(pin => pin.holder === 'attempt:task')).toBe(false);
      expect(ledger.getObligation('obligation')).toMatchObject({
        status: 'discharged', evidenceTreeOid: 'leaf', witness: { kind: 'task-completion', taskId: 'task', unitId: 'unit' },
      });
      await expect(revisions.rebase('reject', 'rebase', {
        forkCommit: 'another', forkTreeOid: 'new-tree', dependencyVersions: { core: 'new' },
      })).rejects.toThrow('stale');
      expect(revisions.state).toMatchObject({ forkCommit: 'fork', forkTreeOid: 'fork-tree', dependencyVersions: {} });
      expect(revisions.commit).toBe('commit-leaf');
      await revisions.repair('repair', 'resolve');
      expect(revisions.progress).toMatchObject({
        spineDone: true, integrateDone: false, tasks: new Set(['task']),
        wiringDeltas: [{ modules: ['module'] }], auditedFileBlobs: { 'a.rs': 'blob' }, parallelTestRaceNotes: ['race'],
      });
      expect(ledger.getUnitWip('unit', 1)?.work[1]).toMatchObject({
        commitOid: 'commit-leaf', dischargedObligationIds: ['obligation'],
      });
    } finally { ledger.close(); }
  });

  it('keeps an explicit integration cursor pinned through promotions', async () => {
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
      const rustPack = resolveLanguagePack('rust');
      const jsPack = resolveLanguagePack('typescript');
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

  it('reads existing Cargo dependencies structurally and never writes an unparseable manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aamf-shared-wiring-cargo-'));
    try {
      const rust = join(dir, 'Cargo.toml');
      const pack = resolveLanguagePack('rust');
      const authored = { added: [], modified: [], deleted: [] };
      const original = '[package]\nname = "u"\n\n[ dependencies ]\nserde = "1"\n';
      await writeFile(rust, original);
      await applyDeclarativeWiring(dir, { manifestDeps: { 'foo-bar': '1' } }, authored, pack);
      expect(await readFile(rust, 'utf8')).toBe(original);

      const dotted = 'dependencies.serde = "1"\n\n[package]\nname = "u"\n';
      await writeFile(rust, dotted);
      await applyDeclarativeWiring(dir, { manifestDeps: { serde: '2' } }, authored, pack);
      expect(await readFile(rust, 'utf8')).toBe(dotted);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('does not overwrite malformed manifest groups or create empty groups when another change succeeds', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'aamf-shared-wiring-preserve-'));
    try {
      const js = join(dir, 'package.json');
      const pack = resolveLanguagePack('javascript');
      const logger = new Logger({ logDir: dir, level: 'warn', console: false });
      const warnings = vi.spyOn(logger, 'warn');
      const authored = { added: [], modified: [], deleted: [] };
      await writeFile(js, '{"name":"u","scripts":"keep","engines":{"node":">=20"}}');
      await applyDeclarativeWiring(dir, {
        manifestDeps: { first: '1' }, manifestEntries: { scripts: { bad: 42 }, engines: { node: 'replace' } },
      }, authored, pack, undefined, logger);
      expect(JSON.parse(await readFile(js, 'utf8'))).toEqual({
        name: 'u', scripts: 'keep', engines: { node: '>=20' }, dependencies: { first: '1' },
      });
      expect(warnings).toHaveBeenCalledWith(expect.stringContaining('skipping non-object manifest entry "scripts"'));

      await writeFile(js, '{"name":"u","scripts":{"build":"keep"},"engines":[]}');
      await applyDeclarativeWiring(dir, {
        manifestDeps: { second: '2' }, manifestEntries: { scripts: { test: 'run' }, engines: { node: '>=20' } },
      }, authored, pack, undefined, logger);
      expect(JSON.parse(await readFile(js, 'utf8'))).toEqual({
        name: 'u', scripts: { build: 'keep', test: 'run' }, engines: [], dependencies: { second: '2' },
      });

      await writeFile(js, '{"name":"u"}');
      await applyDeclarativeWiring(dir, {
        manifestDeps: { third: '3' }, manifestEntries: { scripts: { bad: 42 }, engines: {} },
      }, authored, pack, undefined, logger);
      expect(JSON.parse(await readFile(js, 'utf8'))).toEqual({ name: 'u', dependencies: { third: '3' } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
