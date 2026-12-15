#!/usr/bin/env node
/**
 * Prepare upstream pytorch/pytorch v2.15.0 for AAMF Stage 0 polyglot SCIP
 * indexing (`scip-clang` for C/C++ + `scip-python` for Python) and differential
 * oracle runs.
 *
 * 1. Configures an out-of-tree CPU-only CMake build in `.lore-compdb` with
 *    `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON` and Clang/Clang++ so `scip-clang`
 *    receives valid Clang compilation commands.
 * 2. Generates ATen/c10 build-time headers (`c10` and `torchgen` outputs) so
 *    headers referenced by `ATen/native/*.cpp` and `torch/csrc/autograd/*.cpp`
 *    resolve cleanly during SCIP indexing.
 * 3. Publishes a filtered `compile_commands.json` at the checkout root covering
 *    all in-scope C/C++ translation units (`c10/{core,util}/`, `aten/src/ATen/`,
 *    and `torch/csrc/autograd/` excluding GPU/vendor/test/profiler/python_* TUs)
 *    and validates it with `@jafreck/lore`.
 * 4. Checks availability of `scip-clang`, `scip-python`, and a reference Python
 *    `torch` installation for `verify-pytorch-rust.mjs --capture`.
 *
 * Options:
 *   --build-libtorch   Also compile the full `torch_cpu` C++ target (slower)
 *   --python <path>    Python executable to pass to CMake / torchgen
 *   --jobs <N>         Parallel build jobs (defaults to CPU count)
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCompilationDatabase, loadCompilationDatabase } from '@jafreck/lore';

function parseArgs(argv) {
  const opts = {
    buildLibtorch: false,
    pythonBin: process.env.PYTORCH_PREP_PYTHON || process.env.PYTORCH_ORACLE_PYTHON || 'python3',
    jobs: Math.max(1, Number(process.env.PYTORCH_PREP_JOBS || cpus().length) || 4),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--build-libtorch') {
      opts.buildLibtorch = true;
    } else if (arg === '--python' && i + 1 < argv.length) {
      opts.pythonBin = argv[++i];
    } else if (arg === '--jobs' && i + 1 < argv.length) {
      opts.jobs = Math.max(1, Number(argv[++i]) || 4);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: prepare-pytorch-source.mjs [--build-libtorch] [--python <path>] [--jobs N]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited with status ${result.status ?? 'unknown'}`);
  }
}

function hasExecutable(bin) {
  const probe = spawnSync(bin, ['--version'], { encoding: 'utf8' });
  return !probe.error && probe.status === 0;
}

function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

const EXCLUDED_REL_PREFIXES = [
  'c10/cuda/',
  'c10/hip/',
  'c10/xpu/',
  'c10/metal/',
  'c10/mobile/',
  'c10/test/',
  'c10/benchmark/',
  'aten/src/ATen/cuda/',
  'aten/src/ATen/cudnn/',
  'aten/src/ATen/hip/',
  'aten/src/ATen/miopen/',
  'aten/src/ATen/mps/',
  'aten/src/ATen/metal/',
  'aten/src/ATen/xpu/',
  'aten/src/ATen/vulkan/',
  'aten/src/ATen/nnapi/',
  'aten/src/ATen/mkl/',
  'aten/src/ATen/quantized/',
  'aten/src/ATen/test/',
  'aten/src/ATen/benchmarks/',
  'aten/src/ATen/native/cpu/',
  'aten/src/ATen/native/cuda/',
  'aten/src/ATen/native/cudnn/',
  'aten/src/ATen/native/hip/',
  'aten/src/ATen/native/miopen/',
  'aten/src/ATen/native/mps/',
  'aten/src/ATen/native/metal/',
  'aten/src/ATen/native/mkl/',
  'aten/src/ATen/native/mkldnn/',
  'aten/src/ATen/native/xnnpack/',
  'aten/src/ATen/native/kleidiai/',
  'aten/src/ATen/native/vulkan/',
  'aten/src/ATen/native/quantized/',
  'aten/src/ATen/native/ao_sparse/',
  'aten/src/ATen/native/sparse/',
  'aten/src/ATen/native/nested/',
  'aten/src/ATen/native/transformers/',
  'aten/src/ATen/native/ufunc/',
];

function isInScopeTranslationUnit(relPosix) {
  if (!/\.(?:c|cc|cpp|cxx)$/i.test(relPosix)) return false;
  if (/(?:^|\/).*_test\.(?:c|cc|cpp|cxx)$/i.test(relPosix)) return false;
  if (EXCLUDED_REL_PREFIXES.some((prefix) => relPosix.startsWith(prefix))) return false;
  if (relPosix.startsWith('torch/csrc/autograd/')) {
    const base = relPosix.slice('torch/csrc/autograd/'.length);
    if (base.startsWith('profiler') || base.startsWith('python_')) return false;
    return true;
  }
  if (relPosix.startsWith('c10/core/') || relPosix.startsWith('c10/util/')) return true;
  if (relPosix.startsWith('aten/src/ATen/core/')) return true;
  if (relPosix.startsWith('aten/src/ATen/native/utils/')) return true;
  if (relPosix.startsWith('aten/src/ATen/native/') && !relPosix.slice('aten/src/ATen/native/'.length).includes('/')) {
    return true;
  }
  if (relPosix.startsWith('aten/src/ATen/') && !relPosix.slice('aten/src/ATen/'.length).includes('/')) {
    return true;
  }
  return false;
}

const opts = parseArgs(process.argv.slice(2));
const fixtureRoot = realpathSync(dirname(fileURLToPath(import.meta.url)));
const rawSourceRoot = resolve(fixtureRoot, 'pytorch-src', 'pytorch');
if (!existsSync(rawSourceRoot)) {
  throw new Error(
    `PyTorch checkout not found at ${rawSourceRoot}.\n` +
    'Clone v2.15.0 first:\n' +
    '  mkdir -p tests/fixtures/pytorch-rust-project/pytorch-src\n' +
    '  git clone --depth 1 --branch v2.15.0 --recurse-submodules --shallow-submodules \\\n' +
    '    https://github.com/pytorch/pytorch.git \\\n' +
    '    tests/fixtures/pytorch-rust-project/pytorch-src/pytorch',
  );
}

const sourceRoot = realpathSync(rawSourceRoot);
if (sourceRoot === fixtureRoot || !isWithin(fixtureRoot, sourceRoot)) {
  throw new Error(`Refusing to prepare a PyTorch checkout outside the fixture: ${sourceRoot}`);
}

for (const required of ['CMakeLists.txt', 'c10', 'aten', 'torch']) {
  if (!existsSync(join(sourceRoot, required))) {
    throw new Error(`Invalid PyTorch checkout at ${sourceRoot}: missing '${required}'`);
  }
}

const buildDir = resolve(sourceRoot, '.lore-compdb');
const rootCompdbPath = resolve(sourceRoot, 'compile_commands.json');

await rm(rootCompdbPath, { force: true });
await mkdir(buildDir, { recursive: true });

const generator = hasExecutable('ninja') ? 'Ninja' : 'Unix Makefiles';
const cmakeArgs = [
  '-S', sourceRoot,
  '-B', buildDir,
  '-G', generator,
  '-DCMAKE_BUILD_TYPE=Release',
  '-DCMAKE_EXPORT_COMPILE_COMMANDS=ON',
  '-DCMAKE_C_COMPILER=clang',
  '-DCMAKE_CXX_COMPILER=clang++',
  `-DPython_EXECUTABLE=${opts.pythonBin}`,
  `-DPYTHON_EXECUTABLE=${opts.pythonBin}`,
  '-DBUILD_PYTHON=OFF',
  '-DBUILD_TEST=OFF',
  '-DBUILD_BINARY=OFF',
  '-DBUILD_CAFFE2=OFF',
  '-DUSE_CUDA=OFF',
  '-DUSE_ROCM=OFF',
  '-DUSE_MPS=OFF',
  '-DUSE_XPU=OFF',
  '-DUSE_VULKAN=OFF',
  '-DUSE_DISTRIBUTED=OFF',
  '-DUSE_MKLDNN=OFF',
  '-DUSE_QNNPACK=OFF',
  '-DUSE_PYTORCH_QNNPACK=OFF',
  '-DUSE_XNNPACK=OFF',
  '-DUSE_NNPACK=OFF',
  '-DUSE_FBGEMM=OFF',
  '-DUSE_KINETO=OFF',
  '-DUSE_OPENMP=OFF',
  '-DUSE_GLOG=OFF',
];

console.log(`[prepare-pytorch] Configuring CMake (${generator}) in ${buildDir}...`);
run('cmake', cmakeArgs, sourceRoot);

// Build c10 + generated ATen headers so scip-clang sees all generated headers
// (`c10/macros/cmake_macros.h`, `ATen/ops/*.h`, `ATen/Functions.h`, etc.).
const buildTargets = opts.buildLibtorch ? ['c10', 'torch_cpu'] : ['c10'];
for (const target of buildTargets) {
  console.log(`[prepare-pytorch] Building CMake target '${target}' (-j ${opts.jobs})...`);
  run('cmake', ['--build', buildDir, '--target', target, '-j', String(opts.jobs)], sourceRoot);
}

// Trigger ATen header codegen if a dedicated header generation target exists.
if (!opts.buildLibtorch) {
  const probe = spawnSync(
    'cmake',
    ['--build', buildDir, '--target', 'aten_cpu_headers', '-j', String(opts.jobs)],
    { cwd: sourceRoot, stdio: 'pipe', encoding: 'utf8' },
  );
  if (probe.status !== 0) {
    console.log(
      '[prepare-pytorch] Optional target aten_cpu_headers unavailable; ' +
      'if scip-clang reports missing generated ATen/ops/*.h headers, re-run with --build-libtorch.',
    );
  }
}

const rawCompdbPath = join(buildDir, 'compile_commands.json');
if (!existsSync(rawCompdbPath)) {
  throw new Error(`CMake did not emit ${rawCompdbPath}`);
}

const rawEntries = JSON.parse(await readFile(rawCompdbPath, 'utf8'));
const filtered = [];
const seenFiles = new Set();

for (const entry of rawEntries) {
  if (!entry || typeof entry.file !== 'string' || typeof entry.directory !== 'string') continue;
  const absFile = resolve(entry.directory, entry.file);
  if (!isWithin(sourceRoot, absFile)) continue;
  const relPosix = relative(sourceRoot, absFile).replaceAll('\\', '/');
  if (!isInScopeTranslationUnit(relPosix)) continue;
  if (seenFiles.has(absFile)) continue;
  seenFiles.add(absFile);
  filtered.push({
    ...entry,
    file: absFile,
  });
}

if (filtered.length === 0) {
  throw new Error(
    `Filtered compile_commands.json had 0 in-scope translation units (raw entries: ${rawEntries.length}).`,
  );
}

await writeFile(rootCompdbPath, `${JSON.stringify(filtered, null, 2)}\n`, 'utf8');
console.log(
  `[prepare-pytorch] Published ${filtered.length} in-scope translation units to ${rootCompdbPath} ` +
  `(from ${rawEntries.length} total CMake entries).`,
);

// Validate compile_commands.json with @jafreck/lore.
const discovered = discoverCompilationDatabase(sourceRoot);
if (!discovered) {
  throw new Error(`@jafreck/lore failed to discover ${rootCompdbPath}`);
}
const loaded = loadCompilationDatabase(discovered, { rootDir: sourceRoot });
console.log(
  `[prepare-pytorch] Lore validated compile_commands.json (${loaded.entries.length} entries).`,
);

// Non-fatal tooling readiness report for Stage 0 polyglot SCIP + oracle capture.
const hasScipClang = hasExecutable('scip-clang');
const hasScipPython = hasExecutable('scip-python');
const pyTorchCheck = spawnSync(
  opts.pythonBin,
  ['-c', 'import torch; print(torch.__version__)'],
  { encoding: 'utf8' },
);
const pyTorchVersion = pyTorchCheck.status === 0 ? pyTorchCheck.stdout.trim() : null;

console.log(
  `[prepare-pytorch] Readiness: scip-clang=${hasScipClang ? 'ok' : 'MISSING'}, ` +
  `scip-python=${hasScipPython ? 'ok' : 'MISSING'}, ` +
  `python torch (${opts.pythonBin})=${pyTorchVersion ?? 'not installed (needed for --capture)'}`,
);
