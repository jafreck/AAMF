import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { resolveTargetLanguagePack } from '../../../src/languages/index.js';
import { parseMigrationSpec, type SandboxExecutor } from '../../../src/spec/index.js';
import { createCommandGate } from '../../../src/verification/gate-runner.js';
import { bindResolvedDependencyGate } from '../../../src/verification/resolved-dependencies.js';
import { prohibitedDepsGate } from '../../../src/verification/static-gates.js';
import { GitWorkspaceRepo } from '../../../src/workspace/index.js';
import { writeFixture } from '../../helpers/migration-fixture.js';
import { processResult } from '../../helpers/scripted-migration-io.js';

const exec = promisify(execFile);
const unavailable = ['git', 'cargo', 'rustc'].filter(binary => spawnSync(binary, ['--version'], { stdio: 'ignore' }).status !== 0);

it.skipIf(unavailable.length > 0)('23: a green locked Cargo build and compliant direct dependencies do not excuse the resolved transitive dependency', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aamf-coverage-integration-cargo-'));
  try {
    const app = join(root, 'app');
    const vendor = join(root, 'vendor');
    const cargoHome = join(root, 'cargo-home');
    const registry = 'registry+https://github.com/rust-lang/crates.io-index';
    const leaf = 'coverage-prohibited';
    const direct = 'coverage-allowed';
    const checksum = (digit: string) => digit.repeat(64);
    for (const [name, digit, dependency] of [[leaf, '1', ''], [direct, '2', leaf]] as const) {
      const location = join(vendor, name);
      await writeFixture(location, 'Cargo.toml', `[package]\nname = "${name}"\nversion = "1.0.0"\nedition = "2021"\n`
        + (dependency ? `[dependencies]\n${dependency} = "1.0.0"\n` : ''));
      await writeFixture(location, 'src/lib.rs', dependency
        ? 'pub fn value() -> u32 { coverage_prohibited::value() }\n'
        : 'pub fn value() -> u32 { 42 }\n');
      await writeFixture(location, '.cargo-checksum.json', JSON.stringify({ files: {}, package: checksum(digit) }));
    }
    await writeFixture(cargoHome, 'config.toml', [
      '[source.crates-io]', 'replace-with = "coverage-vendor"', '[source.coverage-vendor]',
      `directory = ${JSON.stringify(vendor)}`, '[net]', 'offline = true', '',
    ].join('\n'));
    const manifest = '[package]\nname = "coverage-app"\nversion = "1.0.0"\nedition = "2021"\n'
      + `[dependencies]\n${direct} = "1.0.0"\n`;
    const lock = [
      'version = 4', '[[package]]', 'name = "coverage-app"', 'version = "1.0.0"', `dependencies = ["${direct}"]`,
      '[[package]]', `name = "${direct}"`, 'version = "1.0.0"', `source = "${registry}"`,
      `checksum = "${checksum('2')}"`, `dependencies = ["${leaf}"]`,
      '[[package]]', `name = "${leaf}"`, 'version = "1.0.0"', `source = "${registry}"`, `checksum = "${checksum('1')}"`, '',
    ].join('\n');
    await writeFixture(app, 'Cargo.toml', manifest);
    await writeFixture(app, 'Cargo.lock', lock);
    await writeFixture(app, 'src/lib.rs', 'pub fn value() -> u32 { coverage_allowed::value() }\n');
    const gitRepo = new GitWorkspaceRepo({ targetRoot: join(root, 'repo'), stateDir: join(root, 'state'), runId: 'coverage-cargo' });
    const treeOid = await gitRepo.writeTreeFromDir(app);
    const spec = parseMigrationSpec({
      projectName: 'coverage-cargo', source: { language: 'python', path: join(root, 'source') },
      target: { language: 'rust', outputPath: app, commands: { build: 'cargo build --locked --offline' } },
      policy: { prohibitedDependencies: [leaf] },
    });
    const languagePack = resolveTargetLanguagePack('rust');
    const seen: string[] = [];
    const sandbox: SandboxExecutor = {
      confined: false,
      async exec(req) {
        expect(req.profile).toBe('offline-verify');
        const [binary, ...args] = req.command.split(' ');
        expect(binary).toBe('cargo');
        expect(args).toContain('--locked');
        expect(args).toContain('--offline');
        seen.push(req.command);
        const { stdout, stderr } = await exec('cargo', args, {
          cwd: req.cwd, env: { ...process.env, CARGO_HOME: cargoHome, CARGO_TARGET_DIR: join(root, 'build-output'), CARGO_NET_OFFLINE: 'true' },
        });
        return processResult(stdout, 0, stderr);
      },
    };
    const tracked = await gitRepo.readTreeEntries(treeOid);
    const staticGate = await prohibitedDepsGate.run({
      treeOid, prohibitedDependencies: [leaf], languagePack,
      manifests: [{ path: 'Cargo.toml', content: await gitRepo.readBlob(tracked.get('Cargo.toml')!.oid) }],
    });
    expect(staticGate).toMatchObject({ passed: true, evidence: { manifestsScanned: 1 } });
    await expect(createCommandGate({
      kind: 'build', name: 'coverage-cargo-build', tier: 2, command: spec.target.commands.build!, cwd: app, sandbox,
    }).run({ treeOid })).resolves.toMatchObject({ passed: true, treeOid });
    const [gate] = bindResolvedDependencyGate({ ctx: { spec, languagePack, gitRepo, sandbox }, treeOid, profileId: 'coverage-cargo', worktreePath: app });
    expect(await gate!.run()).toMatchObject({
      passed: false, treeOid,
      findings: [{ category: 'prohibited-dependency', message: expect.stringContaining(`${leaf}@1.0.0`) }],
      evidence: { provider: 'cargo-metadata', dependencyGraphStatus: 'verified', lockPaths: ['Cargo.lock'], dependencyCount: 2 },
    });
    expect(seen).toEqual(['cargo build --locked --offline', 'cargo metadata --locked --offline --format-version 1 --all-features']);
    expect(await gitRepo.writeTreeFromDir(app)).toBe(treeOid);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 60_000);
