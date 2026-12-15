#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and C/C++ <-> Rust differential
 * oracle harness for the MuJoCo 4.1.0 C/C++ -> Safe Rust migration.
 *
 * Modes:
 *   --policy        Enforces safe-Rust core with strict containment rules for
 *                   optional small foundational unsafe crates (`crates/mujoco-simd`,
 *                   `crates/mujoco-arena`), zero FFI/prohibited C wrappers,
 *                   upstream Apache-2.0 LICENSE, and `mujoco-oracle` CLI target.
 *   --capture       Executes the prebuilt C++ reference driver (`.lore-compdb/mujoco-oracle-ref`)
 *                   over official upstream `model/` MJCF scenes plus built-in
 *                   integrator/solver/URDF/raycast fixtures, writing
 *                   `reference-baseline.json` into `AAMF_ORACLE_DIR`.
 *   --differential  Builds and runs the Rust `mujoco-oracle` CLI binary on the exact
 *                   same models and verifies trajectory, inverse-dynamics, sensor,
 *                   energy, and raycast parity against `reference-baseline.json`.
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MUJOCO_VERSION = process.env.MUJOCO_VERSION ?? '4.1.0';

const PROHIBITED_CRATES = new Set([
  'mujoco-rs',
  'mujoco-sys',
  'rusty_mujoco',
  'bevy_mujoco',
  'libmujoco',
  'qhull-sys',
  'libccd-sys',
  'tinyxml2-sys',
  'lodepng',
  'miniz-sys',
  'rapier3d',
  'bindgen',
  'cc',
  'cmake',
  'pkg-config',
  'libloading',
]);

/**
 * Only these small foundational crates may contain `unsafe` code, and ONLY
 * behind 100% safe public interfaces with bounded size and `// SAFETY:` invariants.
 */
const ALLOWED_UNSAFE_CRATE_DIRS = new Set([
  'crates/mujoco-simd',
  'crates/mujoco-arena',
]);

const MAX_CONTAINED_UNSAFE_CRATES = 2;
const MAX_UNSAFE_CRATE_PROD_LOC = 2500;
const MAX_UNSAFE_OCCURRENCES_PER_CRATE = 50;

const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.mujoco-oracle-work']);

// Official upstream MJCF models from `model/` covering articulated robotics,
// tendons, vehicles, closed kinematic loops, contact stacks, meshes, sleep, and flex.
const UPSTREAM_MODEL_CASES = [
  { id: 'humanoid',     relPath: 'model/humanoid/humanoid.xml',          steps: 100, ctrlMode: 'sine', checkInverse: true,  checkRay: true,  tol: 1e-4 },
  { id: 'arm26',        relPath: 'model/tendon_arm/arm26.xml',           steps: 100, ctrlMode: 'sine', checkInverse: true,  checkRay: false, tol: 1e-5 },
  { id: 'car',          relPath: 'model/car/car.xml',                    steps: 100, ctrlMode: 'sine', checkInverse: true,  checkRay: true,  tol: 1e-4 },
  { id: 'slider_crank', relPath: 'model/slider_crank/slider_crank.xml',  steps: 100, ctrlMode: 'sine', checkInverse: true,  checkRay: false, tol: 1e-5 },
  { id: 'cube_3x3x3',   relPath: 'model/cube/cube_3x3x3.xml',            steps: 80,  ctrlMode: 'zero', checkInverse: false, checkRay: true,  tol: 1e-3 },
  { id: 'mug',          relPath: 'model/mug/mug.xml',                    steps: 80,  ctrlMode: 'zero', checkInverse: false, checkRay: true,  tol: 1e-3 },
  { id: 'hammock',      relPath: 'model/hammock/hammock.xml',            steps: 80,  ctrlMode: 'zero', checkInverse: false, checkRay: false, tol: 1e-3 },
  { id: 'winch',        relPath: 'model/tendon/winch.xml',               steps: 100, ctrlMode: 'sine', checkInverse: true,  checkRay: false, tol: 1e-4 },
  { id: 'carousel',     relPath: 'model/surfacevel/carousel.xml',        steps: 80,  ctrlMode: 'zero', checkInverse: false, checkRay: false, tol: 1e-3 },
  { id: 'dominos',      relPath: 'model/sleep/dominos.xml',              steps: 100, ctrlMode: 'zero', checkInverse: false, checkRay: true,  tol: 5e-3 },
  { id: 'flex_softbox', relPath: 'model/flex/softbox.xml',               steps: 60,  ctrlMode: 'zero', checkInverse: false, checkRay: false, tol: 5e-3 },
];

// Synthetic MJCF/URDF models exercising every integrator, solver, sensor, and URDF path.
const SYNTHETIC_MODEL_CASES = [
  {
    id: 'synth-rk4-pgs-pendulum',
    filename: 'synth_rk4_pgs.xml',
    steps: 120,
    ctrlMode: 'sine',
    checkInverse: true,
    checkRay: true,
    tol: 1e-6,
    content: `<mujoco model="rk4_pgs_pendulum">
  <option timestep="0.005" integrator="RK4" solver="PGS" iterations="60"/>
  <worldbody>
    <geom name="floor" type="plane" size="5 5 0.1"/>
    <body name="link1" pos="0 0 1.5">
      <joint name="j1" type="hinge" axis="0 1 0" damping="0.1" stiffness="1.5"/>
      <geom type="capsule" fromto="0 0 0 0.6 0 0" size="0.05" density="1000"/>
      <body name="link2" pos="0.6 0 0">
        <joint name="j2" type="hinge" axis="0 1 0" damping="0.05" limited="true" range="-90 90"/>
        <geom type="sphere" pos="0.4 0 0" size="0.08" density="1500"/>
        <site name="tip" pos="0.4 0 0"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <motor joint="j1" gear="2.0" ctrllimited="true" ctrlrange="-1 1"/>
    <position joint="j2" kp="5.0" ctrllimited="true" ctrlrange="-1 1"/>
  </actuator>
  <sensor>
    <jointpos joint="j1"/>
    <jointvel joint="j2"/>
    <framepos objtype="site" objname="tip"/>
  </sensor>
</mujoco>`,
  },
  {
    id: 'synth-implicitfast-cg-contact',
    filename: 'synth_implicitfast_cg.xml',
    steps: 100,
    ctrlMode: 'zero',
    checkInverse: true,
    checkRay: true,
    tol: 1e-5,
    content: `<mujoco model="implicitfast_cg_contact">
  <option timestep="0.005" integrator="implicitfast" solver="CG" cone="elliptic" iterations="80"/>
  <worldbody>
    <geom name="floor" type="plane" size="10 10 0.1" friction="0.8 0.01 0.001"/>
    <body name="box1" pos="0 0 0.6">
      <freejoint/>
      <geom type="box" size="0.2 0.2 0.2" density="1000"/>
    </body>
    <body name="box2" pos="0.05 0 1.15">
      <freejoint/>
      <geom type="box" size="0.18 0.18 0.18" density="1200"/>
    </body>
  </worldbody>
</mujoco>`,
  },
  {
    id: 'synth-implicit-newton-noslip',
    filename: 'synth_implicit_newton.xml',
    steps: 100,
    ctrlMode: 'sine',
    checkInverse: true,
    checkRay: false,
    tol: 1e-5,
    content: `<mujoco model="implicit_newton_noslip">
  <option timestep="0.005" integrator="implicit" solver="Newton" noslip_iterations="5"/>
  <worldbody>
    <geom name="ramp" type="box" pos="0 0 0" euler="0 12 0" size="3 2 0.1" friction="0.6 0.005 0.001"/>
    <body name="cart" pos="-0.5 0 0.45">
      <joint name="slide_x" type="slide" axis="1 0 0" damping="0.2"/>
      <joint name="slide_z" type="slide" axis="0 0 1"/>
      <geom type="cylinder" size="0.15 0.1" euler="90 0 0" density="800"/>
    </body>
  </worldbody>
  <actuator>
    <velocity joint="slide_x" kv="4.0"/>
  </actuator>
</mujoco>`,
  },
  {
    id: 'synth-urdf-two-link',
    filename: 'synth_two_link.urdf',
    steps: 80,
    ctrlMode: 'zero',
    checkInverse: true,
    checkRay: false,
    tol: 1e-6,
    content: `<robot name="two_link">
  <link name="base_link">
    <inertial><mass value="1.0"/><inertia ixx="0.1" ixy="0" ixz="0" iyy="0.1" iyz="0" izz="0.1"/></inertial>
  </link>
  <link name="arm_link">
    <inertial><origin xyz="0.5 0 0"/><mass value="2.0"/><inertia ixx="0.05" ixy="0" ixz="0" iyy="0.2" iyz="0" izz="0.2"/></inertial>
    <collision><origin xyz="0.5 0 0"/><geometry><box size="1.0 0.1 0.1"/></geometry></collision>
  </link>
  <joint name="shoulder" type="revolute">
    <parent link="base_link"/>
    <child link="arm_link"/>
    <origin xyz="0 0 1.0"/>
    <axis xyz="0 1 0"/>
    <limit lower="-1.57" upper="1.57" effort="10" velocity="5"/>
    <dynamics damping="0.1"/>
  </joint>
</robot>`,
  },
];

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'mujoco-src', `mujoco-${MUJOCO_VERSION}`),
    oracleDir: process.env.AAMF_ORACLE_DIR || resolve(SCRIPT_DIR, '.aamf', 'oracle'),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--policy') opts.policy = true;
    else if (arg === '--capture') opts.capture = true;
    else if (arg === '--differential') opts.differential = true;
    else if (arg === '--target' && i + 1 < argv.length) opts.targetDir = argv[++i];
    else if (arg === '--source' && i + 1 < argv.length) opts.sourceDir = argv[++i];
    else if (arg === '--oracle-dir' && i + 1 < argv.length) opts.oracleDir = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: verify-mujoco-rust.mjs [--policy] [--capture] [--differential] ' +
        '[--target <dir>] [--source <dir>] [--oracle-dir <dir>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.policy && !opts.capture && !opts.differential) {
    throw new Error('Specify at least one mode: --policy, --capture, and/or --differential');
  }
  return opts;
}

function runCmd(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (res.error) throw res.error;
  return res;
}

async function walkFiles(dir, predicate, out = []) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkFiles(join(dir, entry.name), predicate, out);
    } else if (entry.isFile() && predicate(entry.name, join(dir, entry.name))) {
      out.push(join(dir, entry.name));
    }
  }
  return out;
}

function stripCommentsForScan(line) {
  return line
    .replace(/\/\*.*?\*\//g, '')
    .replace(/\/\/.*$/, '');
}

function stripStringsForScan(line) {
  return line.replace(/"(?:\\.|[^"\\])*"/g, '""');
}

function splitProductionLines(source) {
  const lines = source.split(/\r?\n/);
  const cfgTestIdx = lines.findIndex((l) => /^\s*#\[cfg\(test\)\]/.test(l));
  return cfgTestIdx === -1 ? lines : lines.slice(0, cfgTestIdx);
}

function resolveCrateDirRel(targetDir, absRsPath) {
  const rel = relative(targetDir, absRsPath).replaceAll('\\', '/');
  const parts = rel.split('/');
  if (parts[0] === 'crates' && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return '.';
}

function parseCargoDependencies(toml) {
  const deps = [];
  let inDepSection = false;
  for (const rawLine of toml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      const sec = secMatch[1].trim();
      inDepSection = /(?:^|\.)(?:dependencies|build-dependencies|dev-dependencies)$/.test(sec);
      continue;
    }
    if (!inDepSection) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=/);
    if (kv) deps.push(kv[1]);
    const pkgMatch = line.match(/package\s*=\s*"([^"]+)"/);
    if (pkgMatch) deps.push(pkgMatch[1]);
  }
  return deps;
}

/**
 * Deterministic policy verifier enforcing:
 * 1. Zero prohibited FFI / C-library wrapper crates and zero `extern "C"` / `#[link]` / `libloading`.
 * 2. 100% safe Rust in every core engine, compiler, and XML crate.
 * 3. Strict containment invariants for optional allowlisted unsafe crates
 *    (`crates/mujoco-simd`, `crates/mujoco-arena`): safe public API only,
 *    `#![deny(unsafe_op_in_unsafe_fn)]`, `// SAFETY:` comments, bounded LOC
 *    and unsafe count, and focused unit tests.
 * 4. Retained Apache-2.0 `LICENSE` and `mujoco-oracle` CLI target.
 */
async function runPolicy(targetDir) {
  const violations = [];
  const cargoFiles = await walkFiles(targetDir, (name) => name === 'Cargo.toml');
  if (cargoFiles.length === 0) {
    violations.push('No Cargo.toml files found in target workspace.');
  }

  let hasOracleBin = false;
  for (const manifest of cargoFiles) {
    const rel = relative(targetDir, manifest).replaceAll('\\', '/');
    const content = await readFile(manifest, 'utf8');
    for (const dep of parseCargoDependencies(content)) {
      if (PROHIBITED_CRATES.has(dep)) {
        violations.push(`Prohibited dependency '${dep}' found in ${rel}`);
      }
    }
    if (/name\s*=\s*"mujoco-oracle"/.test(content)) {
      hasOracleBin = true;
    }
  }
  if (!hasOracleBin && !existsSync(join(targetDir, 'crates', 'mujoco-oracle', 'src', 'main.rs'))) {
    violations.push('Missing `mujoco-oracle` CLI binary target in workspace.');
  }

  if (!existsSync(join(targetDir, 'LICENSE'))) {
    violations.push('Missing upstream Apache-2.0 `LICENSE` file in workspace root.');
  }

  const rsFiles = await walkFiles(targetDir, (name) => name.endsWith('.rs'));
  const crateStats = new Map();

  for (const rsFile of rsFiles) {
    const rel = relative(targetDir, rsFile).replaceAll('\\', '/');
    const crateRel = resolveCrateDirRel(targetDir, rsFile);
    const content = await readFile(rsFile, 'utf8');
    const allLines = content.split(/\r?\n/);
    const prodLines = splitProductionLines(content);

    let stat = crateStats.get(crateRel);
    if (!stat) {
      stat = {
        prodLoc: 0,
        unsafeCount: 0,
        hasDenyUnsafeOp: false,
        hasUnitTests: false,
        hasLibRs: false,
      };
      crateStats.set(crateRel, stat);
    }

    if (rel === `${crateRel}/src/lib.rs`) {
      stat.hasLibRs = true;
      if (/^\s*#!\[(?:deny|forbid)\([^)]*unsafe_op_in_unsafe_fn[^)]*\)\]/m.test(content)) {
        stat.hasDenyUnsafeOp = true;
      }
    }
    if (/#\[(?:cfg\(test\)|test)\b/.test(content)) {
      stat.hasUnitTests = true;
    }

    const isTestFile = rel.includes('/tests/') || rel.startsWith('tests/');
    if (!isTestFile) {
      stat.prodLoc += prodLines.filter((l) => l.trim().length > 0 && !l.trim().startsWith('//')).length;
    }

    for (let idx = 0; idx < allLines.length; idx++) {
      const noComments = stripCommentsForScan(allLines[idx]);
      const cleaned = stripStringsForScan(noComments);

      if (/\bextern\s+"(?:C|C-unwind|system|stdcall|cdecl)"|\b#\[link\s*\(|\bunsafe\s+extern\b|\blibloading\b/.test(noComments)) {
        violations.push(`Prohibited FFI/extern construct in ${rel}:${idx + 1}`);
      }

      if (/\bunsafe\b/.test(cleaned) && !/#!\[(?:forbid|deny)\([^)]*unsafe_code/.test(cleaned) && !/unsafe_op_in_unsafe_fn/.test(cleaned)) {
        if (!ALLOWED_UNSAFE_CRATE_DIRS.has(crateRel)) {
          violations.push(
            `Disallowed \`unsafe\` in core crate '${crateRel}' at ${rel}:${idx + 1} ` +
            `(only ${[...ALLOWED_UNSAFE_CRATE_DIRS].join(', ')} may contain bounded unsafe internals)`,
          );
          continue;
        }

        if (/\bpub\s+(?:async\s+)?unsafe\s+(?:fn|trait)\b/.test(cleaned)) {
          violations.push(
            `Contained unsafe crate '${crateRel}' leaks unsafe public API at ${rel}:${idx + 1} ` +
            '(all public interfaces must be 100% safe)',
          );
        }

        stat.unsafeCount += 1;

        if (/\bunsafe\s*(?:\{|impl\b)/.test(cleaned)) {
          const windowStart = Math.max(0, idx - 3);
          const hasSafetyComment = allLines
            .slice(windowStart, idx + 1)
            .some((l) => /\/\/\s*SAFETY:/i.test(l));
          if (!hasSafetyComment) {
            violations.push(
              `Missing \`// SAFETY:\` invariant comment for unsafe block/impl in ${rel}:${idx + 1}`,
            );
          }
        }
      }
    }
  }

  const activeUnsafeCrates = [...crateStats.entries()].filter(([, s]) => s.unsafeCount > 0);
  if (activeUnsafeCrates.length > MAX_CONTAINED_UNSAFE_CRATES) {
    violations.push(
      `Too many crates using unsafe (${activeUnsafeCrates.length} > ${MAX_CONTAINED_UNSAFE_CRATES}): ` +
      activeUnsafeCrates.map(([k]) => k).join(', '),
    );
  }

  for (const [crateRel, stat] of activeUnsafeCrates) {
    if (stat.prodLoc > MAX_UNSAFE_CRATE_PROD_LOC) {
      violations.push(
        `Contained unsafe crate '${crateRel}' exceeds size cap (${stat.prodLoc} > ${MAX_UNSAFE_CRATE_PROD_LOC} prod LOC)`,
      );
    }
    if (stat.unsafeCount > MAX_UNSAFE_OCCURRENCES_PER_CRATE) {
      violations.push(
        `Contained unsafe crate '${crateRel}' exceeds unsafe-occurrence cap ` +
        `(${stat.unsafeCount} > ${MAX_UNSAFE_OCCURRENCES_PER_CRATE})`,
      );
    }
    if (stat.hasLibRs && !stat.hasDenyUnsafeOp) {
      violations.push(
        `Contained unsafe crate '${crateRel}' must declare \`#![deny(unsafe_op_in_unsafe_fn)]\` in src/lib.rs`,
      );
    }
    if (!stat.hasUnitTests) {
      violations.push(
        `Contained unsafe crate '${crateRel}' must include focused unit tests (\`#[test]\`)`,
      );
    }
  }

  if (violations.length > 0) {
    console.error('MuJoCo safe-Rust policy FAILED:');
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  const unsafeSummary = activeUnsafeCrates.length === 0
    ? '0 unsafe crates (100% safe workspace)'
    : activeUnsafeCrates.map(([k, s]) => `${k} (${s.prodLoc} LOC, ${s.unsafeCount} unsafe)`).join(', ');
  console.log(`MuJoCo safe-Rust policy PASSED (${rsFiles.length} .rs files; ${unsafeSummary}).`);
}

function buildCaseArgs(modelPath, c) {
  const args = ['--model', modelPath, '--steps', String(c.steps), '--ctrl-mode', c.ctrlMode];
  if (c.checkInverse) args.push('--check-inverse');
  if (c.checkRay) args.push('--check-ray');
  return args;
}

async function runCasesWithBinary(binPath, sourceDir, synthDir) {
  await mkdir(synthDir, { recursive: true });
  const results = [];

  for (const c of UPSTREAM_MODEL_CASES) {
    const modelPath = join(sourceDir, c.relPath);
    if (!existsSync(modelPath)) {
      throw new Error(`Expected upstream MuJoCo model at ${modelPath}`);
    }
    const res = runCmd(binPath, buildCaseArgs(modelPath, c), dirname(modelPath));
    if (res.status !== 0) {
      throw new Error(`${binPath} failed on '${c.id}' (exit ${res.status}):\n${res.stderr}`);
    }
    results.push({ id: c.id, tol: c.tol, output: JSON.parse(res.stdout) });
  }

  for (const c of SYNTHETIC_MODEL_CASES) {
    const modelPath = join(synthDir, c.filename);
    await writeFile(modelPath, c.content, 'utf8');
    const res = runCmd(binPath, buildCaseArgs(modelPath, c), synthDir);
    if (res.status !== 0) {
      throw new Error(`${binPath} failed on '${c.id}' (exit ${res.status}):\n${res.stderr}`);
    }
    results.push({ id: c.id, tol: c.tol, output: JSON.parse(res.stdout) });
  }

  return results;
}

async function runCapture(sourceDir, oracleDir) {
  const refBin = join(sourceDir, '.lore-compdb', 'mujoco-oracle-ref');
  if (!existsSync(refBin)) {
    throw new Error(
      `Reference C++ oracle binary not found at ${refBin}. ` +
      'Run `node tests/fixtures/mujoco-rust-project/prepare-mujoco-source.mjs` first.',
    );
  }

  await mkdir(oracleDir, { recursive: true });
  const synthDir = join(oracleDir, '.tmp-synth-models');
  try {
    const cases = await runCasesWithBinary(refBin, sourceDir, synthDir);
    const baseline = { engine: 'mujoco-c', version: MUJOCO_VERSION, cases };
    const baselinePath = join(oracleDir, 'reference-baseline.json');
    await writeFile(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
    console.log(`Captured MuJoCo C reference baseline (${cases.length} models) -> ${baselinePath}`);
  } finally {
    await rm(synthDir, { recursive: true, force: true });
  }
}

function maxArrayDiff(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    if (typeof a[i] !== 'number' || typeof b[i] !== 'number' || !Number.isFinite(a[i]) || !Number.isFinite(b[i])) {
      return Number.POSITIVE_INFINITY;
    }
    const scale = Math.max(1.0, Math.abs(a[i]));
    m = Math.max(m, Math.abs(a[i] - b[i]) / scale);
  }
  return m;
}

async function runDifferential(targetDir, sourceDir, oracleDir) {
  const baselinePath = join(oracleDir, 'reference-baseline.json');
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing reference baseline at ${baselinePath}. Run --capture first.`);
  }
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));

  const buildRes = runCmd('cargo', ['build', '--release', '--bin', 'mujoco-oracle'], targetDir);
  if (buildRes.status !== 0) {
    throw new Error(`Failed building Rust mujoco-oracle (exit ${buildRes.status}):\n${buildRes.stderr}`);
  }

  const rustBin = join(targetDir, 'target', 'release', process.platform === 'win32' ? 'mujoco-oracle.exe' : 'mujoco-oracle');
  if (!existsSync(rustBin)) {
    throw new Error(`Expected compiled Rust oracle binary at ${rustBin}`);
  }

  const workDir = join(targetDir, '.mujoco-oracle-work');
  try {
    const actualCases = await runCasesWithBinary(rustBin, sourceDir, join(workDir, 'synth'));
    const actualById = new Map(actualCases.map((c) => [c.id, c.output]));
    const mismatches = [];

    for (const refCase of baseline.cases) {
      const refOut = refCase.output;
      const actOut = actualById.get(refCase.id);
      if (!actOut) {
        mismatches.push(`Missing model case '${refCase.id}' in Rust output`);
        continue;
      }

      for (const dim of ['nq', 'nv', 'nu', 'nbody', 'njnt', 'ngeom', 'nsensor']) {
        if (refOut[dim] !== actOut[dim]) {
          mismatches.push(`${refCase.id}.${dim}: expected ${refOut[dim]}, got ${actOut[dim]}`);
        }
      }

      const tol = refCase.tol ?? 1e-4;
      for (const field of ['qpos', 'qvel', 'qacc', 'qfrc_bias', 'sensordata', 'energy']) {
        const diff = maxArrayDiff(refOut[field], actOut[field]);
        const fieldTol = (field === 'qacc' || field === 'qfrc_bias') ? tol * 10 : tol;
        if (diff > fieldTol) {
          mismatches.push(`${refCase.id}.${field}: max rel/abs diff ${diff} > ${fieldTol}`);
        }
      }

      if (refOut.qfrc_inverse !== undefined) {
        const invDiff = maxArrayDiff(refOut.qfrc_inverse, actOut.qfrc_inverse);
        if (invDiff > tol * 10) {
          mismatches.push(`${refCase.id}.qfrc_inverse: max rel/abs diff ${invDiff} > ${tol * 10}`);
        }
      }

      if (refOut.ray !== undefined) {
        if (refOut.ray.geomid !== actOut.ray?.geomid) {
          mismatches.push(`${refCase.id}.ray.geomid: expected ${refOut.ray.geomid}, got ${actOut.ray?.geomid}`);
        }
        const rDiff = Math.abs((refOut.ray.dist ?? NaN) - (actOut.ray?.dist ?? NaN));
        if (!Number.isFinite(rDiff) || rDiff > Math.max(tol, 1e-4)) {
          mismatches.push(`${refCase.id}.ray.dist: diff ${rDiff} (ref=${refOut.ray.dist}, rust=${actOut.ray?.dist})`);
        }
      }
    }

    if (mismatches.length > 0) {
      console.error(`MuJoCo differential oracle FAILED (${mismatches.length} mismatches):`);
      for (const m of mismatches.slice(0, 40)) console.error(`  - ${m}`);
      process.exit(1);
    }

    console.log(`MuJoCo differential oracle PASSED across all ${baseline.cases.length} models.`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicy(opts.targetDir);
if (opts.capture) await runCapture(opts.sourceDir, opts.oracleDir);
if (opts.differential) await runDifferential(opts.targetDir, opts.sourceDir, opts.oracleDir);
