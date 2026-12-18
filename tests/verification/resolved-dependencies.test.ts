import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveTargetLanguagePack } from '../../src/languages/registry.js';
import { hasColdCertificationOnTree, verificationProfileId } from '../../src/pipeline/convergence/helpers.js';
import type { GateResult, SandboxExecRequest } from '../../src/spec/contracts.js';
import { parseMigrationSpec } from '../../src/spec/loader.js';
import { bindResolvedDependencyGate } from '../../src/verification/resolved-dependencies.js';
import { SOURCE_POLICY_GATE, SOURCE_POLICY_PROTOCOL } from '../../src/verification/source-policy.js';
import { runRecordedGateExecution } from '../../src/verification/workspace/ledger.js';
import { RunLedger } from '../../src/workspace/index.js';

const source = 'registry+https://github.com/rust-lang/crates.io-index';
const execFileAsync = promisify(execFile);
const lock = `version = 4
[[package]]
name = "app"
version = "1.0.0"
dependencies = ["allowed"]
[[package]]
name = "allowed"
version = "1.0.0"
source = "${source}"
dependencies = ["transitive"]
[[package]]
name = "transitive"
version = "1.2.0"
source = "${source}"
`;

const worktrees: string[] = [];
afterEach(async () => {
  for (const dir of worktrees.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup(options: { policy?: Record<string, unknown>; language?: string; commands?: Record<string, string> } = {}) {
  const worktreePath = resolve(`.dependency-evidence-test-${randomUUID()}`);
  worktrees.push(worktreePath);
  await mkdir(worktreePath);
  await writeFile(join(worktreePath, 'Cargo.toml'), '[package]\nname = "app"\nversion = "1.0.0"\n');
  const root = await realpath(worktreePath);
  const spec = parseMigrationSpec({
    projectName: 'graph',
    source: { language: 'c', path: '/source' },
    target: { language: options.language ?? 'rust', outputPath: worktreePath, commands: options.commands },
    policy: options.policy ?? { prohibitedDependencies: ['transitive'] },
  });
  const entries = new Map([
    ['Cargo.toml', { mode: '100644', oid: 'manifest' }],
    ['Cargo.lock', { mode: '100644', oid: 'tracked-lock' }],
  ]);
  const gitRepo = { readTreeEntries: vi.fn(async () => entries), readBlob: vi.fn(async () => lock) };
  const exec = vi.fn(async (_req: SandboxExecRequest) => ok(cargoReport(root)));
  const ctx = { spec, languagePack: resolveTargetLanguagePack(spec.target.language), gitRepo, sandbox: { exec, confined: true } };
  return {
    ctx, root, exec, entries, gitRepo, spec,
    steps: (verificationTreeOid?: string) =>
      bindResolvedDependencyGate({ ctx, treeOid: 'candidate', profileId: 'profile', worktreePath, verificationTreeOid }),
  };
}

const ok = (output: unknown) => ({ exitCode: 0, stdout: JSON.stringify(output), stderr: '', durationMs: 1, timedOut: false });

function cargoReport(root: string) {
  const packages = [
    { name: 'app', version: '1.0.0', id: 'app', source: null, manifest_path: join(root, 'Cargo.toml') },
    { name: 'allowed', version: '1.0.0', id: 'allowed', source, manifest_path: '/registry/allowed/Cargo.toml' },
    { name: 'transitive', version: '1.2.0', id: 'transitive', source, manifest_path: '/registry/transitive/Cargo.toml' },
  ];
  const edges = (id: string, dependencies: string[]) => ({ id, dependencies, deps: dependencies.map(pkg => ({ pkg })) });
  return {
    version: 1, workspace_root: root, workspace_members: ['app'], packages,
    resolve: { nodes: [edges('app', ['allowed']), edges('allowed', ['transitive']), edges('transitive', [])] },
  };
}

function analyzerReport(req: SandboxExecRequest, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1, complete: true, manifests: ['Cargo.toml'], roots: ['app'],
    treeOid: req.env?.['AAMF_DEPENDENCY_TREE_OID'],
    profileId: req.env?.['AAMF_DEPENDENCY_PROFILE_ID'],
    lockDigest: req.env?.['AAMF_DEPENDENCY_LOCK_DIGEST'],
    packages: [{ id: 'app', name: 'app', version: '1.0.0', manifestPath: 'Cargo.toml', dependencies: [] }],
    ...overrides,
  };
}

describe('resolved dependency certification', () => {
  it('checks actual transitive identities under both policies with locked, offline Cargo', async () => {
    const { exec, steps, gitRepo } = await setup({
      policy: { prohibitedDependencies: ['TRANSITIVE'], allowExternalDependencies: false, allowedDependencies: ['allowed'] },
      commands: { build: 'cargo +stable build --workspace', test: 'cargo +stable test', lint: 'cargo +stable clippy' },
    });
    const result = await steps()[0]!.run();
    expect(result).toMatchObject({
      passed: false, treeOid: 'candidate',
      evidence: { provider: 'cargo-metadata', dependencyGraphStatus: 'verified', dependencyCount: 2, verificationProfileId: 'profile' },
    });
    expect(result.findings.map(f => [f.category, f.message])).toEqual([
      ['prohibited-dependency', expect.stringContaining('transitive@1.2.0')],
      ['external-dependency-forbidden', expect.stringContaining('transitive@1.2.0')],
    ]);
    expect(gitRepo.readBlob).toHaveBeenCalledWith('tracked-lock');
    expect(exec).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: 'cargo +stable metadata --locked --offline --format-version 1 --all-features', profile: 'offline-verify', writableRoots: [],
    }));
  });

  it('requires a tracked lock and rejects an apparently valid graph omitting locked dependencies', async () => {
    const { exec, steps, entries, root } = await setup();
    const entry = entries.get('Cargo.lock')!;
    entries.delete('Cargo.lock');
    expect((await steps()[0]!.run()).findings[0]?.message).toContain('tracked root Cargo.toml and Cargo.lock');
    expect(exec).not.toHaveBeenCalled();
    entries.set('Cargo.lock', entry);
    const report = cargoReport(root);
    report.packages.pop();
    report.resolve.nodes.pop();
    report.resolve.nodes[1] = { id: 'allowed', dependencies: [], deps: [] };
    exec.mockResolvedValueOnce(ok(report));
    const incomplete = await steps()[0]!.run();
    expect(incomplete.findings[0]?.message).toContain('disagree with the candidate Cargo.lock');
    expect(incomplete.evidence?.['dependencyGraphStatus']).toBe('unavailable');
  });

  it.skipIf(spawnSync('cargo', ['--version'], { stdio: 'ignore' }).status !== 0)(
    'accepts real locked Cargo metadata and refuses a stale lock without updating it', async () => {
      const { steps, root, entries, gitRepo, exec } = await setup();
      const packageManifest = '[package]\nname = "app"\nversion = "1.0.0"\n';
      const lockfile = 'version = 4\n[[package]]\nname = "app"\nversion = "1.0.0"\n';
      await mkdir(join(root, 'src'));
      await writeFile(join(root, 'src', 'lib.rs'), '');
      await writeFile(join(root, 'Cargo.toml'), packageManifest);
      await writeFile(join(root, 'Cargo.lock'), lockfile);
      gitRepo.readBlob.mockResolvedValue(lockfile);
      exec.mockImplementation(async ({ cwd }) => {
        try {
          const { stdout, stderr } = await execFileAsync('cargo', ['metadata', '--locked', '--offline', '--format-version', '1', '--all-features'], { cwd });
          return { ...ok(null), stdout, stderr };
        } catch {
          return { ...ok(null), exitCode: 101 };
        }
      });
      expect(await steps()[0]!.run()).toMatchObject({
        passed: true, evidence: { provider: 'cargo-metadata', packageCount: 1, dependencyCount: 0 },
      });
      await mkdir(join(root, 'helper', 'src'), { recursive: true });
      await writeFile(join(root, 'helper', 'src', 'lib.rs'), '');
      await writeFile(join(root, 'helper', 'Cargo.toml'), packageManifest.replace('"app"', '"helper"'));
      await writeFile(join(root, 'Cargo.toml'), `${packageManifest}\n[dependencies]\nhelper = { path = "helper" }\n`);
      entries.set('helper/Cargo.toml', { mode: '100644', oid: 'helper-manifest' });
      expect(await steps()[0]!.run()).toMatchObject({
        passed: false, evidence: { dependencyGraphStatus: 'unavailable' },
      });
      expect(await readFile(join(root, 'Cargo.lock'), 'utf8')).toBe(lockfile);
    },
  );

  it('does not silently certify unsupported ecosystems, alternative Cargo manifests, or plain passing output', async () => {
    const unsupported = await setup({ language: 'typescript' });
    expect((await unsupported.steps()[0]!.run()).findings[0]?.message).toContain('no built-in graph provider');
    expect(unsupported.exec).not.toHaveBeenCalled();
    const overridden = await setup({ commands: { build: 'cargo build --manifest-path alt/Cargo.toml' } });
    expect((await overridden.steps()[0]!.run()).findings[0]?.message).toContain('nonstandard Cargo invocation');
    expect(overridden.exec).not.toHaveBeenCalled();
    const opaque = await setup();
    opaque.exec.mockResolvedValueOnce(ok('ok'));
    expect((await opaque.steps()[0]!.run()).findings[0]?.message).toContain('invalid or incomplete machine graph schema');
  });

  it('validates analyzer bindings and requires complete, traversable graph data', async () => {
    const { exec, steps, entries } = await setup({ commands: { dependencyGraph: 'operator-graph' } });
    for (const overrides of [{ treeOid: 'older' }, { profileId: 'different' }, { lockDigest: 'stale' }]) {
      exec.mockImplementationOnce(async req => ok(analyzerReport(req, overrides)));
      expect((await steps()[0]!.run()).findings[0]?.message).toContain('does not match');
    }
    exec.mockImplementationOnce(async req => ok(analyzerReport(req, {
      packages: [{ id: 'app', name: 'app', version: '1.0.0', manifestPath: 'Cargo.toml', dependencies: ['missing'] }],
    })));
    expect((await steps()[0]!.run()).findings[0]?.message).toContain('unresolved dependency edges');
    entries.set('other/Cargo.toml', { mode: '100644', oid: 'other-manifest' });
    exec.mockImplementationOnce(async req => ok(analyzerReport(req, { manifests: ['Cargo.toml', 'other/Cargo.toml'] })));
    expect((await steps()[0]!.run()).findings[0]?.message).toContain('without reachable local nodes');
    entries.delete('other/Cargo.toml');
    exec.mockImplementationOnce(async req => ok(analyzerReport(req)));
    expect(await steps()[0]!.run()).toMatchObject({
      passed: true, evidence: { provider: 'operator', dependencyGraphStatus: 'verified', packageCount: 1 },
    });
  });

  it('resolves against the prepared verification tree without replacing the unit certificate subject', async () => {
    const { exec, steps, gitRepo } = await setup({ commands: { dependencyGraph: 'operator-graph' } });
    exec.mockImplementationOnce(async req => ok(analyzerReport(req, { treeOid: 'candidate' })));
    expect((await steps('wired-with-prepared-lock')[0]!.run()).passed).toBe(false);
    exec.mockImplementationOnce(async req => ok(analyzerReport(req)));
    expect(await steps('wired-with-prepared-lock')[0]!.run()).toMatchObject({
      passed: true, treeOid: 'candidate',
      evidence: { verificationTreeOid: 'wired-with-prepared-lock', dependencyGraphStatus: 'verified' },
    });
    expect(gitRepo.readTreeEntries).toHaveBeenLastCalledWith('wired-with-prepared-lock');
  });

  it('rejects external resolution without a tracked lock but accepts a lockless local-only graph', async () => {
    const { exec, steps, entries } = await setup({
      commands: { dependencyGraph: 'operator-graph' },
      policy: {
        prohibitedDependencies: ['transitive'],
        waivers: [{ id: 'missing-graph', scope: 'dependency-graph', reason: 'Missing analyzer offline' }],
      },
    });
    const external = (req: SandboxExecRequest) => ok(analyzerReport(req, {
      packages: [
        { id: 'app', name: 'app', version: '1.0.0', manifestPath: 'Cargo.toml', dependencies: ['external'] },
        { id: 'external', name: 'external', version: '1.0.0', source, dependencies: [] },
      ],
    }));
    exec.mockImplementationOnce(async req => external(req));
    expect((await steps()[0]!.run()).passed).toBe(true);
    entries.delete('Cargo.lock');
    exec.mockImplementationOnce(async req => external(req));
    const lockless = await steps()[0]!.run();
    expect(lockless.passed).toBe(false);
    expect(lockless.findings[0]?.message).toContain('no tracked lockfile');
    exec.mockImplementationOnce(async req => ok(analyzerReport(req)));
    expect((await steps()[0]!.run()).passed).toBe(true);
  });

  it('attributes explicit evidence waivers without excusing proved violations or requiring a graph under default policy', async () => {
    const waivers = [{ id: 'operator-approval', scope: 'dependency-graph', reason: 'Missing analyzer offline' }];
    const { steps, exec } = await setup({ policy: { prohibitedDependencies: ['transitive'], waivers } });
    exec.mockResolvedValueOnce({ ...ok(null), exitCode: 101 });
    expect(await steps()[0]!.run()).toMatchObject({
      passed: true, evidence: { dependencyGraphStatus: 'waived', waiverIds: ['operator-approval'] },
    });
    exec.mockResolvedValueOnce({ ...ok(null), exitCode: 101, timedOut: true });
    expect((await steps()[0]!.run()).evidence?.['dependencyGraphStatus']).toBe('unavailable');
    expect((await steps()[0]!.run()).passed).toBe(false);
    const broadWaiver = await setup({ language: 'typescript', policy: {
      prohibitedDependencies: ['transitive'], waivers: [{ ...waivers[0], scope: '*' }],
    } });
    expect((await broadWaiver.steps()[0]!.run()).passed).toBe(false);
    expect((await setup({ policy: {} })).steps()).toEqual([]);
  });

  it('invalidates verification profiles when the analyzer, test adapters, or active source profiles change', async () => {
    const { spec } = await setup();
    const before = verificationProfileId(spec);
    for (const input of [
      { ...spec, target: { ...spec.target, commands: { ...spec.target.commands, testRunner: 'vitest' } } },
      { ...spec, target: { ...spec.target, commands: { ...spec.target.commands, unitTestRunner: 'cargo' } } },
      { ...spec, target: { ...spec.target, commands: { ...spec.target.commands, dependencyGraph: 'analyze-new-profile' } } },
      { ...spec, source: { ...spec.source, buildProfiles: [{ name: 'new-profile', defines: [] }] } },
    ]) expect(verificationProfileId(input)).not.toBe(before);
  });

  it('only reuses a cold execution that itself contains usable graph evidence', async () => {
    const { spec } = await setup();
    const ledger = new RunLedger(':memory:');
    try {
      ledger.initRun({ runId: 'dependency-certification', planHash: 'plan', activeCommit: 'commit' });
      const ctx = { spec, ledger };
      const profileId = verificationProfileId(spec);
      const gate = (gateName: string, evidence: Record<string, unknown> = { gateKind: gateName }): GateResult =>
        ({ tier: 0, treeOid: 'candidate', durationMs: 1, passed: true, findings: [], gateName, evidence });
      const common = [
        ...['build', 'lint', 'test'].map(kind => gate(kind)),
        gate(SOURCE_POLICY_GATE, { sourcePolicyVersion: SOURCE_POLICY_PROTOCOL, sourcePolicyScope: 'workspace' }),
      ];
      const record = (results: GateResult[]) => runRecordedGateExecution(ctx, 0,
        { stage: 4, kind: 'stage', id: 'cold', treeOid: 'candidate', profileId, cold: true }, async () => ({ passed: true, results }));
      const graph = (status: string) => ({
        ...gate('resolved-dependencies'),
        evidence: { gateKind: 'resolved-dependencies', verificationProfileId: profileId, dependencyGraphStatus: status },
      });
      await record(common);
      await record([graph('verified')]);
      await record([...common, graph('unavailable')]);
      expect(hasColdCertificationOnTree(ctx, 0, 'candidate')).toBe(false);
      await record([...common, graph('verified')]);
      expect(hasColdCertificationOnTree(ctx, 0, 'candidate')).toBe(true);
    } finally {
      ledger.close();
    }
  });
});
