import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadMigrationSpec, resolvePolicySpec } from '../../src/spec/index.js';

const FIXTURES_ROOT = resolve(import.meta.dirname, '..', 'fixtures');

interface ShowcaseCase {
  readonly name: string;
  readonly dir: string;
  readonly projectName: string;
  readonly verifyScript: string;
  readonly oracleBin: string;
  readonly allowedUnsafeCrate: string;
  readonly coreCrate: string;
  readonly prohibitedDep: string;
}

const SHOWCASE_CASES: readonly ShowcaseCase[] = [
  {
    name: 'JoltPhysics v5.7.0',
    dir: join(FIXTURES_ROOT, 'joltphysics-rust-project'),
    projectName: 'joltphysics-to-rust',
    verifyScript: join(FIXTURES_ROOT, 'joltphysics-rust-project', 'verify-joltphysics-rust.mjs'),
    oracleBin: 'jolt-oracle',
    allowedUnsafeCrate: 'crates/jolt-simd',
    coreCrate: 'crates/jolt-physics',
    prohibitedDep: 'oxijolt',
  },
  {
    name: 'MuJoCo 4.1.0',
    dir: join(FIXTURES_ROOT, 'mujoco-rust-project'),
    projectName: 'mujoco-to-rust',
    verifyScript: join(FIXTURES_ROOT, 'mujoco-rust-project', 'verify-mujoco-rust.mjs'),
    oracleBin: 'mujoco-oracle',
    allowedUnsafeCrate: 'crates/mujoco-simd',
    coreCrate: 'crates/mujoco-solver',
    prohibitedDep: 'mujoco-rs',
  },
];

async function createMinimalWorkspace(
  root: string,
  opts: {
    oracleBin: string;
    coreCrate: string;
    coreLibRs: string;
    extraCrate?: { dir: string; libRs: string };
    extraDep?: string;
  },
): Promise<void> {
  const members = [opts.coreCrate, `crates/${opts.oracleBin}`];
  if (opts.extraCrate) members.push(opts.extraCrate.dir);

  await mkdir(join(root, opts.coreCrate, 'src'), { recursive: true });
  await mkdir(join(root, 'crates', opts.oracleBin, 'src'), { recursive: true });

  await writeFile(join(root, 'LICENSE'), 'Upstream license\n', 'utf8');
  await writeFile(
    join(root, 'Cargo.toml'),
    `[workspace]\nmembers = [${members.map((m) => `"${m}"`).join(', ')}]\n`,
    'utf8',
  );

  const depLine = opts.extraDep ? `${opts.extraDep} = "0.1"\n` : '';
  await writeFile(
    join(root, opts.coreCrate, 'Cargo.toml'),
    `[package]\nname = "core-pkg"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\n${depLine}`,
    'utf8',
  );
  await writeFile(join(root, opts.coreCrate, 'src', 'lib.rs'), opts.coreLibRs, 'utf8');

  await writeFile(
    join(root, 'crates', opts.oracleBin, 'Cargo.toml'),
    `[package]\nname = "${opts.oracleBin}"\nversion = "0.1.0"\nedition = "2024"\n\n[[bin]]\nname = "${opts.oracleBin}"\npath = "src/main.rs"\n`,
    'utf8',
  );
  await writeFile(join(root, 'crates', opts.oracleBin, 'src', 'main.rs'), 'fn main() {}\n', 'utf8');

  if (opts.extraCrate) {
    await mkdir(join(root, opts.extraCrate.dir, 'src'), { recursive: true });
    await writeFile(
      join(root, opts.extraCrate.dir, 'Cargo.toml'),
      '[package]\nname = "simd-helper"\nversion = "0.1.0"\nedition = "2024"\n',
      'utf8',
    );
    await writeFile(join(root, opts.extraCrate.dir, 'src', 'lib.rs'), opts.extraCrate.libRs, 'utf8');
  }
}

function runPolicyScript(scriptPath: string, targetDir: string) {
  return spawnSync(process.execPath, [scriptPath, '--policy', '--target', targetDir], {
    encoding: 'utf8',
  });
}

describe.each(SHOWCASE_CASES)('$name showcase migration fixture', (sc) => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = join(import.meta.dirname, `.tmp-showcase-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('loads and validates strictly against AAMF v2 MigrationSpecSchema', async () => {
    const spec = await loadMigrationSpec(join(sc.dir, 'migration.config.json'));
    expect(spec.projectName).toBe(sc.projectName);
    expect(spec.target.language).toBe('rust');
    expect(spec.source.buildProfiles.length).toBeGreaterThan(0);
    expect(spec.source.assets.length).toBeGreaterThan(0);
    expect(spec.guidance.length).toBeGreaterThanOrEqual(6);

    const policy = resolvePolicySpec(spec.policy);
    expect(policy.style).toBe('native-rewrite');
    expect(policy.ffi).toBe('forbid');
    expect(policy.prohibitedDependencies).toContain(sc.prohibitedDep);
    expect(policy.waivers.some((w) => w.id.includes('CONTAINED-UNSAFE'))).toBe(true);

    expect(spec.oracle.captureCommand).toContain('--capture');
    expect(spec.oracle.policyCommand).toContain('--policy');
    expect(spec.oracle.differentialCommand).toContain('--differential');
  });

  it('passes --policy on a 100% safe Rust workspace', async () => {
    await createMinimalWorkspace(tmpDir, {
      oracleBin: sc.oracleBin,
      coreCrate: sc.coreCrate,
      coreLibRs: '#![forbid(unsafe_code)]\npub fn step(dt: f64) -> f64 { dt }\n',
    });

    const res = runPolicyScript(sc.verifyScript, tmpDir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('PASSED');
  });

  it('passes --policy with a small contained allowlisted unsafe crate exposing a safe API', async () => {
    await createMinimalWorkspace(tmpDir, {
      oracleBin: sc.oracleBin,
      coreCrate: sc.coreCrate,
      coreLibRs: '#![forbid(unsafe_code)]\npub fn step(dt: f64) -> f64 { dt }\n',
      extraCrate: {
        dir: sc.allowedUnsafeCrate,
        libRs: [
          '#![deny(unsafe_op_in_unsafe_fn)]',
          'pub fn dot4(a: &[f64; 4], b: &[f64; 4]) -> f64 {',
          '    // SAFETY: fixed-length 4-element arrays guarantee valid in-bounds reads.',
          '    unsafe { *a.get_unchecked(0) * *b.get_unchecked(0) }',
          '}',
          '#[cfg(test)]',
          'mod tests {',
          '    #[test]',
          '    fn test_dot4() { assert_eq!(super::dot4(&[1.0; 4], &[2.0; 4]), 2.0); }',
          '}',
        ].join('\n'),
      },
    });

    const res = runPolicyScript(sc.verifyScript, tmpDir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(sc.allowedUnsafeCrate);
  });

  it('rejects unsafe code in a non-allowlisted core physics crate', async () => {
    await createMinimalWorkspace(tmpDir, {
      oracleBin: sc.oracleBin,
      coreCrate: sc.coreCrate,
      coreLibRs: [
        'pub fn bad(x: &[f64]) -> f64 {',
        '    // SAFETY: invalid placement in core crate',
        '    unsafe { *x.get_unchecked(0) }',
        '}',
      ].join('\n'),
    });

    const res = runPolicyScript(sc.verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Disallowed `unsafe` in core crate');
  });

  it('rejects pub unsafe fn, missing SAFETY comments, and missing deny(unsafe_op_in_unsafe_fn) in allowlisted crates', async () => {
    await createMinimalWorkspace(tmpDir, {
      oracleBin: sc.oracleBin,
      coreCrate: sc.coreCrate,
      coreLibRs: '#![forbid(unsafe_code)]\n',
      extraCrate: {
        dir: sc.allowedUnsafeCrate,
        libRs: 'pub unsafe fn leaked(p: *const f64) -> f64 { unsafe { *p } }\n',
      },
    });

    const res = runPolicyScript(sc.verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('leaks unsafe public API');
    expect(res.stderr).toContain('Missing `// SAFETY:`');
    expect(res.stderr).toContain('unsafe_op_in_unsafe_fn');
    expect(res.stderr).toContain('unit tests');
  });

  it('rejects prohibited wrapper crates and extern "C" FFI', async () => {
    await createMinimalWorkspace(tmpDir, {
      oracleBin: sc.oracleBin,
      coreCrate: sc.coreCrate,
      coreLibRs: 'extern "C" { fn foreign(); }\n',
      extraDep: sc.prohibitedDep,
    });

    const res = runPolicyScript(sc.verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain(`Prohibited dependency '${sc.prohibitedDep}'`);
    expect(res.stderr).toContain('Prohibited FFI/extern construct');
  });
});
