#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and C++ <-> Rust differential
 * oracle harness for the JoltPhysics v5.7.0 C++ -> Safe Rust migration.
 *
 * Modes:
 *   --policy        Enforces safe-Rust core with strict containment rules for
 *                   optional small foundational unsafe crates (`crates/jolt-simd`,
 *                   `crates/jolt-lowlevel`), zero FFI/prohibited physics wrappers,
 *                   upstream MIT LICENSE, and `jolt-oracle` CLI target.
 *   --capture       Executes the prebuilt C++ reference driver (`.lore-compdb/jolt-oracle-ref`)
 *                   over all 12 deterministic physics scenarios and writes
 *                   `reference-baseline.json` into `AAMF_ORACLE_DIR`.
 *   --differential  Builds and runs the Rust `jolt-oracle` CLI binary on the exact
 *                   same scenarios and verifies deterministic trajectory & query
 *                   parity against `reference-baseline.json`.
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const JOLT_VERSION = process.env.JOLT_VERSION ?? '5.7.0';

const PROHIBITED_CRATES = new Set([
  'oxijolt',
  'oxijolt-sys',
  'jolt-sys',
  'joltc-sys',
  'jolt-rust',
  'jolt-physics-rs',
  'jolt-rs',
  'rapier3d',
  'rapier2d',
  'parry3d',
  'parry2d',
  'physx',
  'physx-sys',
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
  'crates/jolt-simd',
  'crates/jolt-lowlevel',
]);

const MAX_CONTAINED_UNSAFE_CRATES = 2;
const MAX_UNSAFE_CRATE_PROD_LOC = 2500;
const MAX_UNSAFE_OCCURRENCES_PER_CRATE = 50;

const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.jolt-oracle-work']);

// Per-scenario numerical tolerances (calibrated for cross-platform f32 physics).
const SCENARIO_TOLERANCES = {
  'freefall-bounce-sphere':       { pos: 1e-3, rot: 1e-3, vel: 5e-3, bounds: 2e-3 },
  'box-stack-stability':          { pos: 2e-2, rot: 2e-2, vel: 5e-2, bounds: 3e-2 },
  'grid-boxes-determinism':       { pos: 5e-2, rot: 5e-2, vel: 1e-1, bounds: 6e-2 },
  'convex-hull-capsule-cylinder': { pos: 2e-2, rot: 2e-2, vel: 5e-2, bounds: 3e-2 },
  'compound-and-mesh-terrain':    { pos: 2e-2, rot: 2e-2, vel: 5e-2, bounds: 3e-2 },
  'heightfield-collision':        { pos: 2e-2, rot: 2e-2, vel: 5e-2, bounds: 3e-2 },
  'hinge-and-distance-pendulum':  { pos: 5e-3, rot: 5e-3, vel: 2e-2, bounds: 1e-2 },
  'sixdof-and-slider-mechanism':  { pos: 5e-3, rot: 5e-3, vel: 2e-2, bounds: 1e-2 },
  'raycast-and-shapecast-queries': { frac: 1e-4 },
  'character-virtual-walk':       { pos: 2e-2, rot: 1e-2, vel: 5e-2, bounds: 3e-2 },
  'wheeled-vehicle-drive':        { pos: 5e-2, rot: 3e-2, vel: 1e-1, bounds: 6e-2 },
  'softbody-drop':                { pos: 5e-2, rot: 5e-2, vel: 1e-1, bounds: 8e-2 },
};

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'jolt-src', `JoltPhysics-${JOLT_VERSION}`),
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
        'Usage: verify-joltphysics-rust.mjs [--policy] [--capture] [--differential] ' +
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
 * 1. Zero prohibited FFI / physics wrapper crates and zero `extern "C"` / `#[link]`.
 * 2. 100% safe Rust in every core physics crate.
 * 3. Strict containment invariants for optional allowlisted unsafe crates
 *    (`crates/jolt-simd`, `crates/jolt-lowlevel`): safe public API only,
 *    `#![deny(unsafe_op_in_unsafe_fn)]`, `// SAFETY:` comments, bounded LOC
 *    and unsafe count, and focused unit tests.
 * 4. Retained MIT `LICENSE` and `jolt-oracle` CLI target.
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
    if (/name\s*=\s*"jolt-oracle"/.test(content)) {
      hasOracleBin = true;
    }
  }
  if (!hasOracleBin && !existsSync(join(targetDir, 'crates', 'jolt-oracle', 'src', 'main.rs'))) {
    violations.push('Missing `jolt-oracle` CLI binary target in workspace.');
  }

  if (!existsSync(join(targetDir, 'LICENSE'))) {
    violations.push('Missing upstream MIT `LICENSE` file in workspace root.');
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

        // Require a `// SAFETY:` justification comment on the same line or preceding 3 lines.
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
    console.error('JoltPhysics safe-Rust policy FAILED:');
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  const unsafeSummary = activeUnsafeCrates.length === 0
    ? '0 unsafe crates (100% safe workspace)'
    : activeUnsafeCrates.map(([k, s]) => `${k} (${s.prodLoc} LOC, ${s.unsafeCount} unsafe)`).join(', ');
  console.log(`JoltPhysics safe-Rust policy PASSED (${rsFiles.length} .rs files; ${unsafeSummary}).`);
}

async function runCapture(sourceDir, oracleDir) {
  const refBin = join(sourceDir, '.lore-compdb', 'jolt-oracle-ref');
  if (!existsSync(refBin)) {
    throw new Error(
      `Reference C++ oracle binary not found at ${refBin}. ` +
      'Run `node tests/fixtures/joltphysics-rust-project/prepare-joltphysics-source.mjs` first.',
    );
  }

  await mkdir(oracleDir, { recursive: true });
  const res = runCmd(refBin, ['--scenario', 'all'], sourceDir);
  if (res.status !== 0) {
    throw new Error(`jolt-oracle-ref failed (exit ${res.status}): ${res.stderr}`);
  }

  const parsed = JSON.parse(res.stdout);
  if (!Array.isArray(parsed.scenarios) || parsed.scenarios.length < 12) {
    throw new Error(`Expected >= 12 reference scenarios, got ${parsed.scenarios?.length ?? 0}`);
  }

  const baselinePath = join(oracleDir, 'reference-baseline.json');
  await writeFile(baselinePath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
  console.log(`Captured JoltPhysics C++ reference baseline (${parsed.scenarios.length} scenarios) -> ${baselinePath}`);
}

function maxVecDiff(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    if (typeof a[i] !== 'number' || typeof b[i] !== 'number' || !Number.isFinite(a[i]) || !Number.isFinite(b[i])) {
      return Number.POSITIVE_INFINITY;
    }
    m = Math.max(m, Math.abs(a[i] - b[i]));
  }
  return m;
}

function quatDiff(a, b) {
  // Quaternions q and -q represent the identical 3D rotation.
  const dPos = maxVecDiff(a, b);
  const negB = Array.isArray(b) ? b.map((x) => -x) : b;
  const dNeg = maxVecDiff(a, negB);
  return Math.min(dPos, dNeg);
}

async function runDifferential(targetDir, oracleDir) {
  const baselinePath = join(oracleDir, 'reference-baseline.json');
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing reference baseline at ${baselinePath}. Run --capture first.`);
  }
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));

  const buildRes = runCmd('cargo', ['build', '--release', '--bin', 'jolt-oracle'], targetDir);
  if (buildRes.status !== 0) {
    throw new Error(`Failed building Rust jolt-oracle (exit ${buildRes.status}):\n${buildRes.stderr}`);
  }

  const rustBin = join(targetDir, 'target', 'release', process.platform === 'win32' ? 'jolt-oracle.exe' : 'jolt-oracle');
  if (!existsSync(rustBin)) {
    throw new Error(`Expected compiled Rust oracle binary at ${rustBin}`);
  }

  const workDir = join(targetDir, '.jolt-oracle-work');
  await mkdir(workDir, { recursive: true });
  try {
    const runRes = runCmd(rustBin, ['--scenario', 'all'], workDir);
    if (runRes.status !== 0) {
      throw new Error(`Rust jolt-oracle failed (exit ${runRes.status}):\n${runRes.stderr}`);
    }
    const actual = JSON.parse(runRes.stdout);
    const actualById = new Map((actual.scenarios ?? []).map((s) => [s.id, s]));
    const mismatches = [];

    for (const refSc of baseline.scenarios) {
      const actSc = actualById.get(refSc.id);
      if (!actSc) {
        mismatches.push(`Missing scenario '${refSc.id}' in Rust output`);
        continue;
      }
      const tol = SCENARIO_TOLERANCES[refSc.id] ?? { pos: 2e-2, rot: 2e-2, vel: 5e-2, bounds: 3e-2, frac: 1e-4 };

      if (refSc.queries) {
        const rq = refSc.queries;
        const aq = actSc.queries ?? {};
        for (const k of ['ray1Hit', 'ray2Hit', 'shapeCastHit']) {
          if (rq[k] !== aq[k]) mismatches.push(`${refSc.id}.${k}: expected ${rq[k]}, got ${aq[k]}`);
        }
        for (const k of ['ray1Fraction', 'ray2Fraction', 'shapeCastFraction']) {
          const diff = Math.abs((rq[k] ?? NaN) - (aq[k] ?? NaN));
          if (!Number.isFinite(diff) || diff > (tol.frac ?? 1e-4)) {
            mismatches.push(`${refSc.id}.${k}: diff ${diff} > ${tol.frac ?? 1e-4} (ref=${rq[k]}, rust=${aq[k]})`);
          }
        }
        continue;
      }

      const refSnaps = refSc.snapshots ?? [];
      const actSnaps = actSc.snapshots ?? [];
      if (refSnaps.length !== actSnaps.length) {
        mismatches.push(`${refSc.id}: snapshot count mismatch (ref=${refSnaps.length}, rust=${actSnaps.length})`);
        continue;
      }

      for (let si = 0; si < refSnaps.length; si++) {
        const rs = refSnaps[si];
        const as = actSnaps[si];
        const actBodies = new Map((as.bodies ?? []).map((b) => [b.name, b]));
        for (const rb of rs.bodies ?? []) {
          const ab = actBodies.get(rb.name);
          if (!ab) {
            mismatches.push(`${refSc.id} step ${rs.step}: missing body '${rb.name}'`);
            continue;
          }
          const dPos = maxVecDiff(rb.pos, ab.pos);
          const dRot = quatDiff(rb.rot, ab.rot);
          const dVel = maxVecDiff(rb.linVel, ab.linVel);
          const dAng = maxVecDiff(rb.angVel, ab.angVel);
          if (dPos > tol.pos) mismatches.push(`${refSc.id} step ${rs.step} ${rb.name}: pos diff ${dPos} > ${tol.pos}`);
          if (dRot > tol.rot) mismatches.push(`${refSc.id} step ${rs.step} ${rb.name}: rot diff ${dRot} > ${tol.rot}`);
          if (dVel > tol.vel) mismatches.push(`${refSc.id} step ${rs.step} ${rb.name}: linVel diff ${dVel} > ${tol.vel}`);
          if (dAng > tol.vel * 2) mismatches.push(`${refSc.id} step ${rs.step} ${rb.name}: angVel diff ${dAng} > ${tol.vel * 2}`);
        }
      }
    }

    if (mismatches.length > 0) {
      console.error(`JoltPhysics differential oracle FAILED (${mismatches.length} mismatches):`);
      for (const m of mismatches.slice(0, 40)) console.error(`  - ${m}`);
      process.exit(1);
    }

    console.log(`JoltPhysics differential oracle PASSED across all ${baseline.scenarios.length} scenarios.`);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicy(opts.targetDir);
if (opts.capture) await runCapture(opts.sourceDir, opts.oracleDir);
if (opts.differential) await runDifferential(opts.targetDir, opts.oracleDir);
