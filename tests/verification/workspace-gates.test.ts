import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import type { CompilationUnitSpec, SandboxExecRequest } from '../../src/spec/contracts.js';
import { GateRunner, withVerificationTree } from '../../src/verification/gate-runner.js';
import { runConvergenceGates, runWarmDeterministicGates, VerificationService } from '../../src/verification/workspace/gates.js';
import { runRecordedGateExecution } from '../../src/verification/workspace/ledger.js';
import { convergenceWaiverOptions } from '../../src/pipeline/convergence/policy.js';
import { cargoTestReport } from '../helpers/test-reports.js';

const unit: CompilationUnitSpec = { id: 'unit-id', name: 'Unit', targetPath: 'crates/unit', sourceFiles: [], dependsOn: [] };
const common = { tier: 2, treeOid: 'candidate', worktreePath: '/target', cacheDir: '/cache' } as const;

function setup(options: { language?: string; commands?: Record<string, string>; policy?: Record<string, unknown>; offline?: boolean; timeout?: number; signal?: AbortSignal } = {}) {
  const spec = parseMigrationSpec({
    projectName: 'verification', source: { path: '/source', language: 'c' },
    target: { outputPath: '/target', language: options.language ?? 'rust', commands: options.commands ?? {
      build: 'cargo build -p {unit}', unitBuild: 'cargo check -p {unit}', test: 'cargo test -p {unit}',
      unitTest: 'cargo test -p {unit}', lint: 'cargo clippy --workspace -- -D warnings',
    } },
    policy: options.policy,
    verification: { offlineVerify: options.offline, commandTimeoutMs: options.timeout },
  });
  const sandbox = {
    confined: true,
    exec: vi.fn(async (_request: SandboxExecRequest) => ({
      exitCode: 0, stdout: cargoTestReport(1), stderr: '', durationMs: 3, timedOut: false,
    })),
  };
  const service = new VerificationService({ spec, languagePack: resolveTargetLanguagePack(spec.target.language), sandbox, signal: options.signal });
  return { spec, sandbox, service };
}

describe('verification command service', () => {
  it('resolves manifest package names before unit metadata and ID, and expands each command once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'aamf-verification-package-'));
    try {
      await mkdir(join(root, unit.targetPath), { recursive: true });
      await writeFile(join(root, unit.targetPath, 'Cargo.toml'), '[package]\nname = "actual-package"\n');
      const controller = new AbortController();
      const { service, sandbox } = setup({ offline: true, timeout: 1234, signal: controller.signal });
      const withMetadata = { ...unit, packageName: 'metadata' };
      expect(await service.resolvePackageName(withMetadata, root)).toBe('actual-package');
      expect(await service.resolvePackageName({ ...withMetadata, targetPath: 'missing' }, root)).toBe('metadata');
      expect(await service.resolvePackageName({ ...unit, targetPath: 'missing' }, root)).toBe('unit-id');
      const resolved = await service.resolvePackageName(unit, root);
      const gate = service.command({ ...common, scope: { kind: 'task', unit, taskId: 'task' }, kind: 'build', name: 'build', packageName: resolved })!;
      expect(gate.command).toBe('cargo check -p actual-package --offline');
      expect((await gate.run()).treeOid).toBe('candidate');
      expect(sandbox.exec).toHaveBeenLastCalledWith(expect.objectContaining({
        command: 'cargo check -p actual-package --offline', cwd: '/target', writableRoots: ['/target', '/cache'], timeoutMs: 1234, profile: 'offline-verify', signal: controller.signal,
      }));
      await service.unit({ unit, worktreePath: root, treeOid: 'wip', env: {}, namePrefix: 'wip', tier: 1 });
      expect(sandbox.exec.mock.calls[1]?.[0].command).toBe('cargo check -p actual-package --offline');
      const fallback = service.command({ ...common, scope: { kind: 'unit', unit }, kind: 'test', name: 'fallback' });
      expect(fallback?.command).toBe('cargo test -p unit-id --offline');
      const fromMetadata = service.command({ ...common, scope: { kind: 'unit', unit: withMetadata }, kind: 'test', name: 'metadata' });
      expect(fromMetadata?.command).toBe('cargo test -p metadata --offline');
      expect(service.command({ ...common, scope: { kind: 'workspace', operation: 'convergence' }, kind: 'build', name: 'workspace' })?.command)
        .toBe('cargo build -p {unit} --offline');
      expect(service.command({ ...common, scope: { kind: 'unit', unit }, kind: 'build', name: 'offline', command: 'cargo check -p {unit} --offline', packageName: resolved })?.command)
        .toBe('cargo check -p actual-package --offline');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('owns scoped lint, strict dead-code policy, and serial/leaf test probes without re-expanding templates', async () => {
    const { service, sandbox } = setup({ offline: true, policy: { strictDeadCodeLint: false } });
    const scope = { kind: 'task', unit, taskId: 'task' } as const;
    const lint = service.command({ ...common, scope, kind: 'lint', name: 'lint', packageName: 'actual', requireUnitScope: true });
    expect(lint?.command).toBe('cargo clippy -p actual --offline -- -D warnings -A dead_code');
    expect(service.command({ ...common, scope, kind: 'lint', name: 'strict', packageName: 'actual', strictDeadCode: true })?.command)
      .toBe('cargo clippy -p actual --offline -- -D warnings');
    expect(service.command({ ...common, scope, kind: 'lint', name: 'unsupported', command: 'echo lint', requireUnitScope: true })).toBeUndefined();
    expect(service.command({ ...common, scope, kind: 'lint', name: 'explicit-scope', command: 'cargo clippy -p {unit} -- -D warnings', packageName: 'actual', requireUnitScope: true })?.command)
      .toBe('cargo clippy -p actual --offline -- -D warnings -A dead_code');
    expect(service.command({ ...common, scope, kind: 'lint', name: 'other-scope', command: 'cargo clippy -p other', packageName: 'actual', requireUnitScope: true })).toBeUndefined();
    expect(service.command({ ...common, scope, kind: 'lint', name: 'fallback', command: 'echo lint' })?.command).toBe('echo lint');
    expect(service.command({ ...common, scope: { kind: 'workspace', operation: 'convergence' }, kind: 'lint', name: 'workspace' })?.command)
      .toBe('cargo clippy --workspace --offline -- -D warnings');
    const serial = service.command({ ...common, scope, kind: 'test', name: 'serial', packageName: 'actual', testProbe: { kind: 'serial' } })!;
    const leaf = service.command({ ...common, scope, kind: 'test', name: 'leaf', packageName: 'actual', testProbe: { kind: 'scoped', allowedWritePaths: ['crates/unit/src/leaf.rs'] } })!;
    expect(serial.command).toBe('cargo test -p actual --offline -- --test-threads=1');
    expect(leaf.command).toBe('cargo test -p actual --offline --lib -- leaf::');
    expect(serial.waiverScope).toBe('task');
    expect(leaf.waiverScope).toBe('task');
    expect(service.command({ ...common, scope, kind: 'test', name: 'invalid', testProbe: { kind: 'scoped', allowedWritePaths: ['outside.rs'] } })).toBeUndefined();
    await serial.run();
    await leaf.run();
    expect(sandbox.exec.mock.calls.map(([request]) => request.command)).toEqual([serial.command, leaf.command]);
  });

  it('uses explicit workspace and unit adapters and preserves the nightly Cargo toolchain in offline mode', async () => {
    const { service, sandbox } = setup({ offline: true, commands: {
      test: 'go test ./...', testRunner: 'go',
      unitTest: 'cargo +nightly test -p {unit} -- -Z unstable-options --format json', unitTestRunner: 'cargo',
    } });
    const workspace = service.command({ ...common, scope: { kind: 'workspace', operation: 'convergence' }, kind: 'test', name: 'workspace' })!;
    const unitTest = service.command({ ...common, scope: { kind: 'unit', unit }, kind: 'test', name: 'unit' })!;
    expect((await workspace.run()).evidence).toMatchObject({ testRunner: 'go', testsPassed: 0 });
    expect((await unitTest.run()).evidence).toMatchObject({ testRunner: 'cargo', testsPassed: 1 });
    expect(sandbox.exec.mock.calls.map(([request]) => request.command)).toEqual([
      'go test -json -count=1 ./...', 'cargo +nightly test -p unit-id --offline -- -Z unstable-options --format json',
    ]);
  });

  it('resolves a supplied candidate manifest exactly once for a batch of unit commands', async () => {
    const { service, sandbox } = setup();
    const readUnitFile = vi.fn(async (path: string) => path === 'Cargo.toml' ? '[package]\nname = "actual"\n' : undefined);
    const result = await service.unit({ unit, worktreePath: '/target', treeOid: 'candidate', env: {}, namePrefix: 'wip', tier: 1, includeLint: true, readUnitFile });
    expect(result.passed).toBe(true);
    expect(readUnitFile.mock.calls).toEqual([['Cargo.toml']]);
    expect(sandbox.exec.mock.calls.map(([request]) => request.command)).toEqual([
      'cargo check -p actual', 'cargo test -p actual', 'cargo clippy -p actual -- -D warnings',
    ]);
  });

  it('distinguishes explicit boundary checks from builds and records their witness without reusing an ordinary build', async () => {
    const { service, sandbox } = setup({ offline: true, commands: {
      unitBuild: 'cargo check -p {unit}', unitBoundaryCheck: 'cargo check --unit {unit}',
    } });
    const publicUnit = { ...unit, isPublicBoundary: true };
    const build = service.command({ ...common, scope: { kind: 'unit', unit: publicUnit }, kind: 'build', name: 'unit-build:unit-id', packageName: 'actual' })!;
    const boundary = service.boundaryCheck({ ...common, unit: publicUnit, packageName: 'actual', env: { KEEP: 'yes' } })!;
    const witness = service.publicBoundaryWitness({ unit: publicUnit, treeOid: 'candidate', build, boundaryCheck: boundary });
    expect(build.gateKind).toBe('build');
    expect(boundary.gateKind).toBe('contract-witness');
    expect(boundary.tier).toBe(2);
    expect(boundary.command).toBe('cargo check --unit actual --offline');
    const summary = await new GateRunner().runAll('candidate', [witness.build!, witness.boundaryCheck!, witness.witness!]);
    expect(summary.passed).toBe(true);
    expect(summary.results.map((r) => [r.gateName, r.evidence?.['gateKind']])).toEqual([
      ['unit-build:unit-id', 'build'], ['unit-boundary-check:unit-id', 'contract-witness'], ['contract-witness:unit-id', 'contract-witness'],
    ]);
    expect(summary.results[2]?.evidence).toMatchObject({ witnessCommand: boundary.command, boundaryGate: boundary.name });
    expect(summary.results[2]?.evidence).not.toHaveProperty('reusedGate');
    expect(sandbox.exec).toHaveBeenLastCalledWith(expect.objectContaining({
      command: boundary.command, env: { KEEP: 'yes', AAMF_UNIT_ID: unit.id, AAMF_UNIT_PACKAGE: 'actual', AAMF_UNIT_PATH: unit.targetPath },
    }));
    expect(service.boundaryCheck({ ...common, unit })).toBeUndefined();
    expect(service.publicBoundaryWitness({ unit, treeOid: 'candidate', build })).toEqual({ build, boundaryCheck: undefined });
    const external = { ...unit, externalContract: 'public ABI' };
    expect(service.boundaryCheck({ ...common, unit: external })?.gateKind).toBe('contract-witness');
    const standalone = service.publicBoundaryWitness({ unit: external, treeOid: 'candidate', boundaryCheck: boundary });
    expect((await new GateRunner().runAll('candidate', [standalone.boundaryCheck!, standalone.witness!])).passed).toBe(true);
    sandbox.exec.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'boundary failed', durationMs: 3, timedOut: false });
    expect((await boundary.run()).evidence?.['gateKind']).toBe('contract-witness');
    const failed = service.publicBoundaryWitness({ unit: publicUnit, treeOid: 'candidate', boundaryCheck: boundary });
    sandbox.exec.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'boundary failed', durationMs: 3, timedOut: false });
    const failedSummary = await new GateRunner({ failFast: false }).runAll('candidate', [failed.boundaryCheck!, failed.witness!]);
    expect(failedSummary.results[1]?.findings[0]?.message).toContain('unit-boundary-check did not pass');
    expect(failedSummary.results[0]?.evidence?.['gateKind']).toBe('contract-witness');
  });

  it('preserves the legacy build-backed witness when no boundary command is configured', async () => {
    const { service } = setup({ commands: { unitBuild: 'cargo check -p {unit}' } });
    const publicUnit = { ...unit, isPublicBoundary: true };
    const build = service.command({ ...common, scope: { kind: 'unit', unit: publicUnit }, kind: 'build', name: 'unit-build:unit-id' })!;
    expect(service.boundaryCheck({ ...common, unit: publicUnit })).toBeUndefined();
    const witness = service.publicBoundaryWitness({ unit: publicUnit, treeOid: 'candidate', build });
    const summary = await new GateRunner().runAll('candidate', [witness.build!, witness.witness!]);
    expect(summary.passed).toBe(true);
    expect(summary.results[1]?.evidence).toMatchObject({ reusedGate: 'unit-build:unit-id', witnessCommand: build.command });
    const missing = service.publicBoundaryWitness({ unit: publicUnit, treeOid: 'candidate' });
    expect((await new GateRunner().runAll('candidate', [missing.witness!])).failedResults[0]?.findings[0]?.message)
      .toContain('no unit-build or unit-boundary-check was configured');
    expect(service.publicBoundaryWitness({ unit, treeOid: 'candidate' })).toEqual({ build: undefined, boundaryCheck: undefined });
  });

  it('never attributes a configured boundary to an ordinary build and preserves compiler diagnostics', async () => {
    const { service, sandbox } = setup({ commands: { unitBuild: 'cargo check -p {unit}', unitBoundaryCheck: 'cargo check --unit {unit}' } });
    const publicUnit = { ...unit, isPublicBoundary: true };
    const build = service.command({ ...common, scope: { kind: 'unit', unit: publicUnit }, kind: 'build', name: 'unit-build:unit-id' })!;
    const missing = service.publicBoundaryWitness({ unit: publicUnit, treeOid: 'candidate', build });
    const missingSummary = await new GateRunner().runAll('candidate', [missing.build!, missing.witness!]);
    expect(missingSummary.passed).toBe(false);
    expect(missingSummary.results[1]?.findings[0]?.message).toContain('configured unit-boundary-check was not supplied');
    expect(missingSummary.results[1]?.evidence).not.toHaveProperty('witnessCommand');
    expect(missingSummary.results[1]?.evidence).not.toHaveProperty('reusedGate');
    sandbox.exec.mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: ' --> crates/unit/src/lib.rs:12:3\n  --> crates/unit/src/other.rs:4:2', durationMs: 3, timedOut: false });
    const boundary = service.boundaryCheck({ ...common, unit: publicUnit })!;
    const failed = await boundary.run();
    expect(failed.findings[0]).not.toHaveProperty('repairPaths');
    expect(failed.evidence?.['diagnosticPaths']).toBeUndefined();
    expect(failed.evidence?.['stderr']).toContain('crates/unit/src/lib.rs:12:3');
  });

  it('keeps a candidate subject separate from wired provenance and rejects mismatched subjects', async () => {
    const { service } = setup();
    const build = service.command({ ...common, scope: { kind: 'unit', unit }, kind: 'build', name: 'build' })!;
    const wired = { ...build, run: async () => withVerificationTree(await build.run(), 'wired') };
    const summary = await new GateRunner().runAll('candidate', [wired]);
    expect(summary.results[0]).toMatchObject({ treeOid: 'candidate', evidence: { verificationTreeOid: 'wired' } });
    const mismatch = await new GateRunner().runAll('other', [wired]);
    expect(mismatch.passed).toBe(false);
    expect(mismatch.results[0]?.findings[0]?.category).toBe('tree-oid-mismatch');
  });

  it('runs convergence manifest policy before building and keeps waiver aliases scoped to Stage 5', async () => {
    const { spec, sandbox } = setup({ commands: { build: 'mock-build', test: 'mock-test' }, policy: { allowExternalDependencies: false } });
    const gitRepo = {
      readTreeEntries: vi.fn(async () => new Map([['Cargo.toml', { mode: '100644', oid: 'manifest' }]])),
      readBlob: vi.fn(async () => '[dependencies]\nexternal = "1"\n'),
      writeTreeFromDir: vi.fn(async () => 'candidate'),
      diffTrees: vi.fn(async () => []),
    };
    const ctx = { spec, sandbox, languagePack: resolveTargetLanguagePack('rust'), gitRepo, excludeMatcher: () => false };
    const lease = { leaseId: 'lease', path: '/target', leaseRoot: '/target', baseCommit: 'base', env: {}, usedCowCheckout: false, release: async () => {} };
    const build = vi.fn(async () => ({ gateName: 'build', tier: 3 as const, passed: true, treeOid: 'candidate', durationMs: 0, findings: [] }));
    const assertTreeUnchanged = async () => {};
    const rejected = await runConvergenceGates(ctx, 'candidate', [{ name: 'build', tier: 3, run: build }], { failFast: false, assertTreeUnchanged });
    expect(rejected.passed).toBe(false);
    expect(rejected.results[0]?.gateName).toBe('external-deps-guard');
    const ledger = { beginVerification: vi.fn(() => 'execution'), endVerification: vi.fn(), getGateResult: vi.fn(), recordGateDisposition: vi.fn() };
    const recorded = await runRecordedGateExecution({ ledger }, 0, { stage: 4, kind: 'stage', id: 'oracle', treeOid: 'candidate' },
      () => runConvergenceGates(ctx, 'candidate', [{ name: 'build', tier: 3, run: build }], {
        failFast: false, assertTreeUnchanged, includeExecutionResults: true,
      }));
    expect(recorded.results.map((result) => result.gateName)).toEqual(['external-deps-guard']);
    expect(recorded.results[0]?.gateReceiptId).toBe('execution:1');
    expect(ledger.endVerification).toHaveBeenCalledWith(0, 'execution', false, [
      expect.objectContaining({ id: 'execution:0', gateName: 'prohibited-deps', passed: true }),
      expect.objectContaining({ id: 'execution:1', gateName: 'external-deps-guard', passed: false }),
    ]);
    expect(build).not.toHaveBeenCalled();
    expect(gitRepo.readBlob).toHaveBeenCalledWith('manifest');
    expect((await runConvergenceGates(ctx, 'candidate', [{ name: 'build', tier: 3, run: build }], { changedManifestPaths: [], failFast: false, assertTreeUnchanged })).passed).toBe(true);
    expect(build).toHaveBeenCalledOnce();
    const warmed = await runWarmDeterministicGates(ctx, lease, 'candidate', 'warm', [], 'stage5', ['stage4']);
    expect(warmed.results.map((r) => r.gateName)).toEqual(['warm-build', 'warm-lint', 'warm-test']);
    expect(warmed.passed).toBe(true);
    expect(convergenceWaiverOptions(5)).toEqual({ waiverScope: 'stage5', waiverScopes: ['stage4'] });
    expect(convergenceWaiverOptions(4)).toEqual({ waiverScope: 'stage4' });
  });

  it('does not construct command gates directly in Stage 3 task or certification', async () => {
    for (const file of ['task.ts', 'certification.ts']) {
      const source = await readFile(new URL(`../../src/pipeline/stages/stage3/${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/\b(?:createCommandGate|createContractWitnessGate|applyOffline|expandUnitCommand|resolveUnitPackageName)\s*\(/);
      expect(source).toContain('verificationService(ctx)');
    }
  });
});
