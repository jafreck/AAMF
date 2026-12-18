import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMigrationSpec } from '../../../src/spec/index.js';
import { SandboxUnavailableError } from '../../../src/workspace/index.js';
import { runPreflight } from '../../../src/pipeline/index.js';

const SCRATCH_ROOT = join(tmpdir(), 'aamf-tests', 'pipeline-tests', 'preflight');
const createdDirs: string[] = [];

async function makeTempDir(label: string): Promise<string> {
  const dir = join(SCRATCH_ROOT, `${label}-${randomUUID().slice(0, 8)}`);
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('pipeline/preflight (runPreflight)', () => {
  it('passes all checks when source, git, confinement, SCIP indexer, backend, and toolchain are available', async () => {
    const root = await makeTempDir('pass');
    const sourceDir = join(root, 'src');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    const replayDir = join(root, 'replays');
    await mkdir(sourceDir, { recursive: true });
    await mkdir(replayDir, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: 'preflight-demo',
      source: { path: sourceDir, language: 'typescript' },
      target: { outputPath: targetDir, language: 'rust', commands: { build: 'cargo build', test: 'cargo test' } },
      agents: { runtime: 'replay', replayDir },
      pipeline: { stateDir, confinement: { enabled: true } },
    });

    const report = await runPreflight(spec, {
      sandbox: {
        confined: true,
        preflightCheck: async () => ({
          ok: true,
          confined: true,
          platform: process.platform,
          mechanism: 'sandbox-exec',
        }),
      },
      whichFn: async (bin) => `/usr/local/bin/${bin}`,
    });

    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.ok)).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual([
      'source-path',
      'target-git',
      'sandbox-confinement',
      'scip-indexer',
      'agent-backend',
      'target-toolchain',
      'source-policy-evidence',
    ]);
    expect(report.checks.at(-1)).toMatchObject({
      severity: 'warning', message: expect.stringContaining('Certification requires analyzer coverage'),
    });
  });

  it('fails closed when confinement is enabled and host OS confinement is unavailable', async () => {
    const root = await makeTempDir('confinement-fail');
    const sourceDir = join(root, 'src');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(sourceDir, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: 'preflight-fail',
      source: { path: sourceDir, language: 'c' },
      target: { outputPath: targetDir, language: 'rust' },
      agents: { runtime: 'copilot' },
      pipeline: { stateDir, confinement: { enabled: true } },
    });

    const report = await runPreflight(spec, {
      skipIndex: true,
      sandbox: {
        confined: true,
        preflightCheck: async () => {
          throw new SandboxUnavailableError('bwrap missing on host');
        },
      },
      whichFn: async (bin) => `/usr/bin/${bin}`,
    });

    expect(report.ok).toBe(false);
    const confinement = report.checks.find((c) => c.name === 'sandbox-confinement');
    expect(confinement?.ok).toBe(false);
    expect(confinement?.severity).toBe('error');
    expect(confinement?.message).toContain('fail-closed');
  });

  it('warns when confinement is disabled and fails on missing SCIP indexer or backend CLI', async () => {
    const root = await makeTempDir('missing-bins');
    const sourceDir = join(root, 'src');
    const targetDir = join(root, 'target');
    const stateDir = join(root, 'state');
    await mkdir(sourceDir, { recursive: true });

    const spec = parseMigrationSpec({
      projectName: 'preflight-missing',
      source: { path: sourceDir, language: 'python' },
      target: { outputPath: targetDir, language: 'go', commands: { build: 'go build ./...' } },
      agents: { runtime: 'claude-code' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });

    const report = await runPreflight(spec, {
      whichFn: async (bin) => (bin === 'git' || bin === 'go' ? `/usr/bin/${bin}` : undefined),
    });

    expect(report.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'sandbox-confinement')?.severity).toBe('warning');
    expect(report.checks.find((c) => c.name === 'scip-indexer')?.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'agent-backend')?.ok).toBe(false);
    expect(report.checks.find((c) => c.name === 'target-toolchain')?.ok).toBe(true);
  });

  it('covers missing source/git, healthy vs unhealthy target git, autoInit=false, unconfined sandbox, replay missing dir, custom SCIP lang, and missing toolchain', async () => {
    const root = await makeTempDir('edge-branches');
    const missingSrc = join(root, 'does-not-exist');
    const targetDir = join(root, 'target-no-git');
    const stateDir = join(root, 'state');
    await mkdir(targetDir, { recursive: true });

    // 1. Missing source, missing git binary, unconfined sandbox result, replay missing dir, missing toolchain binary
    const spec1 = parseMigrationSpec({
      projectName: 'pf-edge-1',
      source: { path: missingSrc, language: 'cobol' },
      target: {
        outputPath: targetDir,
        language: 'rust',
        commands: { build: 'RUSTFLAGS=-Dwarnings nonexistent-cargo build' },
      },
      agents: { runtime: 'replay', replayDir: join(root, 'missing-replay') },
      pipeline: { stateDir, confinement: { enabled: true } },
    });

    const rep1 = await runPreflight(spec1, {
      sandbox: {
        confined: false,
        preflightCheck: async () => ({
          ok: true,
          confined: false,
          platform: process.platform,
          mechanism: 'disabled',
        }),
      },
      whichFn: async () => undefined,
    });
    expect(rep1.ok).toBe(false);
    expect(rep1.checks.find((c) => c.name === 'source-path')?.ok).toBe(false);
    expect(rep1.checks.find((c) => c.name === 'target-git')?.ok).toBe(false);
    expect(rep1.checks.find((c) => c.name === 'sandbox-confinement')?.ok).toBe(false);
    expect(rep1.checks.find((c) => c.name === 'scip-indexer')?.ok).toBe(true); // custom/unspecified lang
    expect(rep1.checks.find((c) => c.name === 'agent-backend')?.ok).toBe(false);
    expect(rep1.checks.find((c) => c.name === 'target-toolchain')?.ok).toBe(false);

    // 2. autoInit: false on non-git target + copilot CLI resolved + no build/test commands
    const validSrc = join(root, 'valid-src');
    await mkdir(validSrc, { recursive: true });
    const spec2 = parseMigrationSpec({
      projectName: 'pf-edge-2',
      source: { path: validSrc, language: 'c' },
      target: {
        outputPath: targetDir,
        language: 'custom-lang',
        git: { autoInit: false },
        commands: {},
      },
      agents: { runtime: 'copilot', cliCommand: 'my-copilot' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });
    const rep2 = await runPreflight(spec2, {
      skipIndex: true,
      whichFn: async (bin) => (bin === 'git' || bin === 'my-copilot' ? `/bin/${bin}` : undefined),
    });
    expect(rep2.ok).toBe(false);
    expect(rep2.checks.find((c) => c.name === 'target-git')?.message).toContain('autoInit is false');
    expect(rep2.checks.find((c) => c.name === 'agent-backend')?.ok).toBe(true);
    expect(rep2.checks.find((c) => c.name === 'target-toolchain')?.ok).toBe(true);

    // 3. Unhealthy `.git` pointer inside target dir (corrupt gitdir file)
    const badGitTarget = join(root, 'bad-git');
    await mkdir(badGitTarget, { recursive: true });
    await writeFile(join(badGitTarget, '.git'), 'gitdir: /nonexistent/broken/gitdir\n', 'utf-8');
    const spec3 = parseMigrationSpec({
      projectName: 'pf-edge-3',
      source: { path: validSrc, language: 'c' },
      target: { outputPath: badGitTarget, language: 'custom-lang', commands: {} },
      agents: { runtime: 'copilot' },
      pipeline: { stateDir, confinement: { enabled: false } },
    });
    const rep3 = await runPreflight(spec3, {
      skipIndex: true,
      whichFn: async (bin) => (bin === 'git' ? '/usr/bin/git' : `/usr/bin/${bin}`),
    });
    expect(rep3.checks.find((c) => c.name === 'target-git')?.ok).toBe(false);
    expect(rep3.checks.find((c) => c.name === 'target-git')?.message).toContain('unhealthy');
  });
});
