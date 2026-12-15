#!/usr/bin/env node
/**
 * Prepare upstream google-deepmind/mujoco 4.1.0 for AAMF Stage 0 SCIP indexing
 * and C/C++ <-> Rust differential oracle runs.
 *
 * 1. Configures an out-of-tree CMake build in `.lore-compdb` targeting a
 *    portable headless IEEE-754 double-precision profile (`MUJOCO_ENABLE_AVX=OFF`,
 *    `MUJOCO_ENABLE_AVX_INTRINSICS=OFF`, `MUJOCO_ENABLE_LTO=OFF`, GPU UI/simulate/
 *    examples/Filament/OpenUSD disabled).
 * 2. Builds the C/C++ reference `mujoco` library.
 * 3. Compiles the standalone C++ reference oracle driver (`mujoco-oracle-ref`)
 *    into `.lore-compdb/mujoco-oracle-ref` with RPATH pointing to `.lore-compdb/lib`
 *    so `--capture` can execute under read-only source confinement.
 * 4. Emits a filtered `compile_commands.json` at the checkout root covering all
 *    in-scope `src/{engine,user,xml,batch}/` translation units and validates it
 *    with `@jafreck/lore`.
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCompilationDatabase, loadCompilationDatabase } from '@jafreck/lore';

const MUJOCO_VERSION = process.env.MUJOCO_VERSION ?? '4.1.0';

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}`);
  }
}

function capture(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status ?? 'unknown'}: ${result.stderr}`);
  }
  return result.stdout;
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * Self-contained C++ reference oracle runner linked against `libmujoco`.
 * Mirrors the exact CLI flags and canonical JSON rollout schema that the
 * migrated Rust `mujoco-oracle` binary must reproduce.
 */
const MUJOCO_ORACLE_REF_CC = `
#include <mujoco/mujoco.h>

#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <iomanip>
#include <iostream>
#include <sstream>
#include <string>
#include <vector>

static std::string fmtNum(double v) {
  if (!std::isfinite(v)) return "null";
  if (std::fabs(v) < 1e-15) v = 0.0;
  std::ostringstream os;
  os << std::setprecision(12) << v;
  return os.str();
}

static std::string fmtArray(const mjtNum *arr, int n) {
  std::ostringstream os;
  os << "[";
  for (int i = 0; i < n; ++i) {
    if (i > 0) os << ",";
    os << fmtNum(static_cast<double>(arr[i]));
  }
  os << "]";
  return os.str();
}

int main(int argc, char **argv) {
  std::string modelPath;
  int steps = 100;
  std::string ctrlMode = "zero";
  bool checkInverse = false;
  bool checkRay = false;

  for (int i = 1; i < argc; ++i) {
    if (std::strcmp(argv[i], "--model") == 0 && i + 1 < argc) {
      modelPath = argv[++i];
    } else if (std::strcmp(argv[i], "--steps") == 0 && i + 1 < argc) {
      steps = std::atoi(argv[++i]);
    } else if (std::strcmp(argv[i], "--ctrl-mode") == 0 && i + 1 < argc) {
      ctrlMode = argv[++i];
    } else if (std::strcmp(argv[i], "--check-inverse") == 0) {
      checkInverse = true;
    } else if (std::strcmp(argv[i], "--check-ray") == 0) {
      checkRay = true;
    }
  }

  if (modelPath.empty()) {
    std::cerr << "Usage: mujoco-oracle-ref --model <path> [--steps N] [--ctrl-mode zero|sine] [--check-inverse] [--check-ray]\\n";
    return 2;
  }

  char error[1024] = {0};
  mjModel *m = mj_loadXML(modelPath.c_str(), nullptr, error, sizeof(error));
  if (!m) {
    std::cerr << "mj_loadXML failed for " << modelPath << ": " << error << "\\n";
    return 1;
  }
  mjData *d = mj_makeData(m);
  if (!d) {
    mj_deleteModel(m);
    std::cerr << "mj_makeData failed\\n";
    return 1;
  }

  // Enable energy computation so potential + kinetic energy are always populated.
  m->opt.enableflags |= mjENBL_ENERGY;
  mj_forward(m, d);

  for (int s = 0; s < steps; ++s) {
    if (ctrlMode == "sine" && m->nu > 0) {
      for (int i = 0; i < m->nu; ++i) {
        mjtNum u = 0.25 * std::sin(static_cast<double>(d->time) * 3.0 + static_cast<double>(i) * 0.7);
        if (m->actuator_ctrllimited[i]) {
          mjtNum lo = m->actuator_ctrlrange[2 * i];
          mjtNum hi = m->actuator_ctrlrange[2 * i + 1];
          if (u < lo) u = lo;
          if (u > hi) u = hi;
        }
        d->ctrl[i] = u;
      }
    }
    mj_step(m, d);
  }
  mj_forward(m, d);

  // Capture forward state before optional mj_inverse overwrites qfrc_inverse.
  std::vector<mjtNum> qpos(d->qpos, d->qpos + m->nq);
  std::vector<mjtNum> qvel(d->qvel, d->qvel + m->nv);
  std::vector<mjtNum> qacc(d->qacc, d->qacc + m->nv);
  std::vector<mjtNum> qfrcBias(d->qfrc_bias, d->qfrc_bias + m->nv);
  std::vector<mjtNum> sensordata(d->sensordata, d->sensordata + m->nsensordata);
  double energyPot = static_cast<double>(d->energy[0]);
  double energyKin = static_cast<double>(d->energy[1]);
  double simTime = static_cast<double>(d->time);
  int ncon = d->ncon;
  int nefc = d->nefc;

  std::vector<mjtNum> qfrcInverse;
  if (checkInverse) {
    mj_inverse(m, d);
    qfrcInverse.assign(d->qfrc_inverse, d->qfrc_inverse + m->nv);
  }

  double rayDist = -1.0;
  int rayGeom = -1;
  if (checkRay) {
    mjtNum pnt[3] = {0.0, 0.0, 5.0};
    mjtNum vec[3] = {0.0, 0.0, -1.0};
    rayDist = static_cast<double>(mj_ray(m, d, pnt, vec, nullptr, 1, -1, &rayGeom));
  }

  std::cout << "{"
            << "\\"engine\\":\\"mujoco-c\\","
            << "\\"version\\":\\"4.1.0\\","
            << "\\"nq\\":" << m->nq << ","
            << "\\"nv\\":" << m->nv << ","
            << "\\"nu\\":" << m->nu << ","
            << "\\"nbody\\":" << m->nbody << ","
            << "\\"njnt\\":" << m->njnt << ","
            << "\\"ngeom\\":" << m->ngeom << ","
            << "\\"nsensor\\":" << m->nsensor << ","
            << "\\"time\\":" << fmtNum(simTime) << ","
            << "\\"ncon\\":" << ncon << ","
            << "\\"nefc\\":" << nefc << ","
            << "\\"energy\\":[" << fmtNum(energyPot) << "," << fmtNum(energyKin) << "],"
            << "\\"qpos\\":" << fmtArray(qpos.data(), static_cast<int>(qpos.size())) << ","
            << "\\"qvel\\":" << fmtArray(qvel.data(), static_cast<int>(qvel.size())) << ","
            << "\\"qacc\\":" << fmtArray(qacc.data(), static_cast<int>(qacc.size())) << ","
            << "\\"qfrc_bias\\":" << fmtArray(qfrcBias.data(), static_cast<int>(qfrcBias.size())) << ","
            << "\\"sensordata\\":" << fmtArray(sensordata.data(), static_cast<int>(sensordata.size()));
  if (checkInverse) {
    std::cout << ",\\"qfrc_inverse\\":" << fmtArray(qfrcInverse.data(), static_cast<int>(qfrcInverse.size()));
  }
  if (checkRay) {
    std::cout << ",\\"ray\\":{\\"dist\\":" << fmtNum(rayDist) << ",\\"geomid\\":" << rayGeom << "}";
  }
  std::cout << "}\\n";

  mj_deleteData(d);
  mj_deleteModel(m);
  return 0;
}
`;

const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const candidateSource = resolve(fixtureRoot, 'mujoco-src', `mujoco-${MUJOCO_VERSION}`);
if (!existsSync(candidateSource)) {
  throw new Error(
    `MuJoCo ${MUJOCO_VERSION} source checkout not found at ${candidateSource}. ` +
    'Follow tests/fixtures/mujoco-rust-project/README.md to download and extract the pinned release first.',
  );
}
const sourceRoot = realpathSync(candidateSource);
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a MuJoCo checkout outside the fixture: ${sourceRoot}`);
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await mkdir(buildDir, { recursive: true });

run('cmake', [
  '-S', sourceRoot,
  '-B', buildDir,
  '-DCMAKE_BUILD_TYPE=Release',
  '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  '-DCMAKE_C_COMPILER=clang',
  '-DCMAKE_CXX_COMPILER=clang++',
  '-DMUJOCO_BUILD_EXAMPLES=OFF',
  '-DMUJOCO_BUILD_SIMULATE=OFF',
  '-DMUJOCO_BUILD_STUDIO=OFF',
  '-DMUJOCO_BUILD_TESTS=OFF',
  '-DMUJOCO_TEST_PYTHON_UTIL=OFF',
  '-DMUJOCO_WITH_USD=OFF',
  '-DMUJOCO_USE_FILAMENT=OFF',
  '-DMUJOCO_ENABLE_LTO=OFF',
  '-DMUJOCO_ENABLE_AVX=OFF',
  '-DMUJOCO_ENABLE_AVX_INTRINSICS=OFF',
], sourceRoot);

const jobs = String(Math.max(1, cpus().length));
run('cmake', ['--build', buildDir, '--parallel', jobs, '--target', 'mujoco'], sourceRoot);

// Build the standalone C++ reference oracle driver inside `.lore-compdb`.
const refCcPath = join(buildDir, 'mujoco-oracle-ref.cc');
const refBinPath = join(buildDir, 'mujoco-oracle-ref');
const libDir = join(buildDir, 'lib');
await writeFile(refCcPath, MUJOCO_ORACLE_REF_CC, 'utf8');

const cxxArgs = [
  '-std=c++20',
  '-O2',
  `-I${join(sourceRoot, 'include')}`,
  refCcPath,
  `-L${libDir}`,
  '-lmujoco',
  `-Wl,-rpath,${libDir}`,
  '-pthread',
  '-o', refBinPath,
];
run('clang++', cxxArgs, sourceRoot);

// Emit filtered root compile_commands.json covering only in-scope headless MuJoCo TUs.
const rawCompdb = JSON.parse(await readFile(join(buildDir, 'compile_commands.json'), 'utf8'));
const macosSysroot = process.platform === 'darwin'
  ? capture('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], sourceRoot).trim()
  : undefined;

const IN_SCOPE_PREFIXES = [
  'src/engine/',
  'src/user/',
  'src/xml/',
  'src/batch/',
];

const filteredEntries = [];
for (const entry of rawCompdb) {
  const absFile = resolve(entry.directory, entry.file);
  if (!isWithin(sourceRoot, absFile)) continue;
  const rel = relative(sourceRoot, absFile).replaceAll('\\', '/');
  if (!IN_SCOPE_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;

  let command = entry.command;
  if (macosSysroot && command && !command.includes('-isysroot')) {
    command = `${command} -isysroot ${macosSysroot}`;
  }
  filteredEntries.push({
    ...entry,
    file: absFile,
    ...(command ? { command } : {}),
  });
}

if (filteredEntries.length === 0) {
  throw new Error('Filtered compile_commands.json has zero in-scope MuJoCo translation units.');
}

await writeFile(rootCompdbPath, `${JSON.stringify(filteredEntries, null, 2)}\n`, 'utf8');

const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered) {
  throw new Error(`@jafreck/lore failed to discover ${rootCompdbPath}`);
}
const loaded = loadCompilationDatabase(discovered);
console.log(
  `Prepared MuJoCo ${MUJOCO_VERSION}: ${filteredEntries.length} in-scope TUs ` +
  `(Lore validated ${loaded.entries.length} entries) and built ${refBinPath}`,
);
