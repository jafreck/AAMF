import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadMigrationSpec, resolvePolicySpec } from '../../src/spec/index.js';
import { resolveAgentModel } from '../../src/agents/model-router.js';
import type { AgentRole } from '../../src/spec/contracts.js';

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

describe('PyTorch v2.15.0 showcase migration fixture (Rust brain + FFI muscle + PyO3)', () => {
  const pytorchDir = join(FIXTURES_ROOT, 'pytorch-rust-project');
  const verifyScript = join(pytorchDir, 'verify-pytorch-rust.mjs');
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = join(import.meta.dirname, `.tmp-pytorch-showcase-${randomUUID()}`);
    await mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  async function createPytorchWorkspace(opts: {
    brainLibRs?: string;
    brainExtraDep?: string;
    ffiLibRs?: string;
    ffiExtraDep?: string;
    pyLibRs?: string;
    pyCrateType?: string;
    omitNotice?: boolean;
  } = {}): Promise<void> {
    const members = [
      'crates/torch-autograd',
      'crates/torch-ffi',
      'crates/torch-py',
      'crates/torch-oracle',
    ];
    for (const m of members) {
      await mkdir(join(tmpDir, m, 'src'), { recursive: true });
    }
    await writeFile(join(tmpDir, 'LICENSE'), 'BSD-3-Clause\n', 'utf8');
    if (!opts.omitNotice) {
      await writeFile(join(tmpDir, 'NOTICE'), 'Upstream PyTorch notices\n', 'utf8');
    }
    await writeFile(
      join(tmpDir, 'Cargo.toml'),
      `[workspace]\nmembers = [${members.map((m) => `"${m}"`).join(', ')}]\n`,
      'utf8',
    );

    const brainDep = opts.brainExtraDep ? `${opts.brainExtraDep} = "0.1"\n` : '';
    await writeFile(
      join(tmpDir, 'crates/torch-autograd/Cargo.toml'),
      `[package]\nname = "torch-autograd"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\n${brainDep}`,
      'utf8',
    );
    await writeFile(
      join(tmpDir, 'crates/torch-autograd/src/lib.rs'),
      opts.brainLibRs ?? '#![forbid(unsafe_code)]\npub fn backward(x: f32) -> f32 { x }\n',
      'utf8',
    );

    const ffiDep = opts.ffiExtraDep ? `${opts.ffiExtraDep} = "0.2"\n` : 'libc = "0.2"\n';
    await writeFile(
      join(tmpDir, 'crates/torch-ffi/Cargo.toml'),
      `[package]\nname = "torch-ffi"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\n${ffiDep}`,
      'utf8',
    );
    await writeFile(
      join(tmpDir, 'crates/torch-ffi/src/lib.rs'),
      opts.ffiLibRs ?? [
        '#![deny(unsafe_op_in_unsafe_fn)]',
        'extern "C" {',
        '    fn cblas_sgemm();',
        '}',
        'pub fn gemm_available() -> bool {',
        '    // SAFETY: taking function address does not invoke foreign code.',
        '    let _ptr = unsafe { cblas_sgemm as *const () };',
        '    !_ptr.is_null()',
        '}',
        '#[cfg(test)]',
        'mod tests {',
        '    #[test]',
        '    fn test_gemm_hook() { assert!(super::gemm_available()); }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const crateType = opts.pyCrateType ?? '["cdylib", "rlib"]';
    await writeFile(
      join(tmpDir, 'crates/torch-py/Cargo.toml'),
      `[package]\nname = "torch-py"\nversion = "0.1.0"\nedition = "2024"\n\n[lib]\ncrate-type = ${crateType}\n\n[dependencies]\npyo3 = "0.24"\n`,
      'utf8',
    );
    await writeFile(
      join(tmpDir, 'crates/torch-py/src/lib.rs'),
      opts.pyLibRs ?? '#![deny(unsafe_op_in_unsafe_fn)]\npub fn init_module() -> bool { true }\n',
      'utf8',
    );

    await writeFile(
      join(tmpDir, 'crates/torch-oracle/Cargo.toml'),
      '[package]\nname = "torch-oracle"\nversion = "0.1.0"\nedition = "2024"\n\n[[bin]]\nname = "torch-oracle"\npath = "src/main.rs"\n',
      'utf8',
    );
    await writeFile(join(tmpDir, 'crates/torch-oracle/src/main.rs'), 'fn main() {}\n', 'utf8');
  }

  it('loads strictly against MigrationSpecSchema and routes architect to gpt-6.2-astra xhigh and all other roles to gemini-4-neon high (long_context)', async () => {
    const spec = await loadMigrationSpec(join(pytorchDir, 'migration.config.json'));
    expect(spec.projectName).toBe('pytorch-to-rust');
    expect(spec.source.language).toBe('cpp');
    expect(spec.source.languages).toEqual(['cpp', 'c', 'python']);
    expect(spec.target.language).toBe('rust');
    expect(spec.source.buildProfiles.length).toBeGreaterThan(0);
    expect(spec.source.assets.length).toBeGreaterThanOrEqual(4);
    expect(spec.guidance.length).toBeGreaterThanOrEqual(8);

    const policy = resolvePolicySpec(spec.policy);
    expect(policy.style).toBe('native-rewrite');
    expect(policy.ffi).toBe('allow-internal');
    expect(policy.prohibitedDependencies).toContain('tch');
    expect(policy.prohibitedDependencies).toContain('candle-core');
    expect(policy.waivers.some((w) => w.id === 'W-PYTORCH-FFI-MUSCLE')).toBe(true);
    expect(policy.waivers.some((w) => w.id === 'W-PYTORCH-PYO3-BINDINGS')).toBe(true);

    expect(spec.oracle.captureCommand).toContain('--capture');
    expect(spec.oracle.policyCommand).toContain('--policy');
    expect(spec.oracle.differentialCommand).toContain('--differential');

    const architectModel = resolveAgentModel(spec, 'architect');
    expect(architectModel.model).toBe('gpt-6.2-astra');
    expect(architectModel.effort).toBe('xhigh');
    expect(architectModel.context).toBe('long_context');

    const nonArchitectRoles: readonly AgentRole[] = [
      'implementer',
      'auditor',
      'resolver',
      'e2e-tester',
      'doc-writer',
      'refactorer',
    ];
    for (const role of nonArchitectRoles) {
      for (const difficulty of ['low', 'medium', 'high'] as const) {
        const resolved = resolveAgentModel(spec, role, { difficulty });
        expect(resolved.model).toBe('gemini-4-neon');
        expect(resolved.effort).toBe('high');
        expect(resolved.context).toBe('long_context');
      }
    }
  });

  it('passes --policy with safe Rust brain, isolated BLAS/GPU torch-ffi muscle, and cdylib torch-py', async () => {
    await createPytorchWorkspace();
    const res = runPolicyScript(verifyScript, tmpDir);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain('PASSED');
    expect(res.stdout).toContain('crates/torch-ffi');
    expect(res.stdout).toContain('crates/torch-py');
  });

  it('rejects unsafe, extern "C", and FFI/pyo3 dependencies in core brain crates', async () => {
    await createPytorchWorkspace({
      brainExtraDep: 'libc',
      brainLibRs: [
        'extern "C" { fn native_gemm(); }',
        'pub fn bad(x: &[f32]) -> f32 {',
        '    // SAFETY: disallowed in core brain crate',
        '    unsafe { *x.get_unchecked(0) }',
        '}',
      ].join('\n'),
    });
    const res = runPolicyScript(verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Native FFI dependency 'libc'");
    expect(res.stderr).toContain('Prohibited FFI/extern construct in core crate');
    expect(res.stderr).toContain('Disallowed `unsafe` in core brain crate');
  });

  it('rejects libtorch linking, pub unsafe API leaks, and missing SAFETY/deny/tests in crates/torch-ffi', async () => {
    await createPytorchWorkspace({
      ffiExtraDep: 'tch',
      ffiLibRs: [
        '#[link(name = "torch_cpu")]',
        'extern "C" { fn at_matmul(); }',
        'pub unsafe fn leaked() { unsafe { at_matmul(); } }',
      ].join('\n'),
    });
    const res = runPolicyScript(verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("Prohibited dependency 'tch'");
    expect(res.stderr).toContain("Forbidden libtorch/ATen native link 'torch_cpu'");
    expect(res.stderr).toContain('leaks unsafe public API');
    expect(res.stderr).toContain('Missing `// SAFETY:`');
    expect(res.stderr).toContain('unsafe_op_in_unsafe_fn');
    expect(res.stderr).toContain('unit tests');
  });

  it('rejects upstream Python torch delegation, missing cdylib, and missing NOTICE', async () => {
    await createPytorchWorkspace({
      omitNotice: true,
      pyCrateType: '["rlib"]',
      pyLibRs: 'pub fn cheat(py: &Py) { let _ = py.import("torch"); }\n',
    });
    const res = runPolicyScript(verifyScript, tmpDir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('Missing upstream PyTorch `NOTICE`');
    expect(res.stderr).toContain('cdylib');
    expect(res.stderr).toContain('Forbidden upstream Python `torch` delegation');
  });
});
