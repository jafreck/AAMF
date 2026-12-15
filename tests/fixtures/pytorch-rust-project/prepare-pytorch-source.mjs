#!/usr/bin/env node
/**
 * Prepare upstream pytorch/pytorch v2.15.0 for AAMF Stage 0 polyglot SCIP
 * indexing (`scip-clang` for C/C++20 + `scip-python` for Python) and
 * confinement-safe differential oracle runs.
 *
 * 1. Configures an out-of-tree CPU-only CMake build in `.lore-compdb` with
 *    `-DCMAKE_EXPORT_COMPILE_COMMANDS=ON` and Clang/Clang++ so `scip-clang`
 *    receives valid C++20 Clang compilation commands.
 * 2. Builds `c10`, `ATEN_CPU_FILES_GEN_TARGET` (`ATen/ops/*.h`, `ATen/Functions.h`),
 *    and `generate-torch-sources` (`torch/csrc/autograd/generated/*.h`) so every
 *    generated header resolves cleanly under `MIGRATION_GRADE_VALIDATION_POLICY`.
 * 3. Publishes a filtered `compile_commands.json` at the checkout root covering
 *    all in-scope C/C++ translation units (remapping CMake-copied
 *    `*.cpp.DEFAULT.cpp` build-dir entries back to `aten/src/ATen/native/cpu/*.cpp`)
 *    and validates it with `@jafreck/lore`.
 * 4. Writes a scoped `pyrightconfig.json` at the checkout root so `scip-python`
 *    indexes only in-scope Python modules instead of scanning 12,000+ test,
 *    third-party, and compiler files.
 * 5. Pre-warms `~/.cargo/registry/cache` via `cargo fetch` for the approved
 *    external Rust crates so `offline-verify` Cargo builds work offline, and
 *    optionally prepares `.lore-compdb/oracle-venv` inside `sourceRoot` so
 *    `verify-pytorch-rust.mjs --capture` can import upstream `torch` under
 *    OS confinement even when `$HOME` and `PYTORCH_ORACLE_PYTHON` are stripped.
 *
 * Options:
 *   --build-libtorch     Also compile the full `torch_cpu` C++ target (slower)
 *   --python <path>      Python executable to pass to CMake / torchgen
 *   --jobs <N>           Parallel build jobs (defaults to CPU count)
 *   --skip-cargo-fetch   Skip pre-warming `~/.cargo/registry/cache`
 *   --setup-oracle-venv  Create `.lore-compdb/oracle-venv` with upstream CPU `torch`
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { cpus } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverCompilationDatabase, loadCompilationDatabase } from '@jafreck/lore';

function parseArgs(argv) {
  const opts = {
    buildLibtorch: false,
    skipCargoFetch: false,
    setupOracleVenv: false,
    torchVersion: process.env.PYTORCH_ORACLE_TORCH_VERSION || '2.15.0',
    pythonBin: process.env.PYTORCH_PREP_PYTHON || process.env.PYTORCH_ORACLE_PYTHON || 'python3',
    jobs: Math.max(1, Number(process.env.PYTORCH_PREP_JOBS || cpus().length) || 4),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--build-libtorch') {
      opts.buildLibtorch = true;
    } else if (arg === '--skip-cargo-fetch') {
      opts.skipCargoFetch = true;
    } else if (arg === '--setup-oracle-venv') {
      opts.setupOracleVenv = true;
    } else if (arg === '--torch-version' && i + 1 < argv.length) {
      opts.torchVersion = argv[++i];
    } else if (arg === '--python' && i + 1 < argv.length) {
      opts.pythonBin = argv[++i];
    } else if (arg === '--jobs' && i + 1 < argv.length) {
      opts.jobs = Math.max(1, Number(argv[++i]) || 4);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: prepare-pytorch-source.mjs [--build-libtorch] [--skip-cargo-fetch] ' +
        '[--setup-oracle-venv] [--torch-version <ver>] [--python <path>] [--jobs N]',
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
  'c10/macros/',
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
  'aten/src/ATen/native/ufunc/',
  'aten/src/ATen/native/transformers/cuda/',
  'aten/src/ATen/native/transformers/hip/',
  'aten/src/ATen/native/transformers/xpu/',
  'aten/src/ATen/native/sparse/cuda/',
  'aten/src/ATen/native/sparse/eigen/',
  'aten/src/ATen/native/sparse/mps/',
  'aten/src/ATen/native/nested/cuda/',
  'torch/csrc/autograd/generated/',
];

const EXCLUDED_EXACT_TUS = new Set([
  'c10/core/SymNodeImpl.cpp',
  'c10/util/Optional.cpp',
  'c10/util/TypeList.cpp',
  'c10/util/TypeTraits.cpp',
  'c10/util/LeftRight.cpp',
  'c10/util/flags_use_gflags.cpp',
  'aten/src/ATen/ParallelOpenMP.cpp',
  'aten/src/ATen/FakeTensorDispatchTables.cpp',
  'aten/src/ATen/DTensorState.cpp',
  'aten/src/ATen/PythonTorchFunctionTLS.cpp',
  'aten/src/ATen/ThreadLocalPythonObjects.cpp',
  'aten/src/ATen/native/NNPACK.cpp',
  'aten/src/ATen/native/QuantizedLinear.cpp',
  'aten/src/ATen/native/AmpKernels.cpp',
  'aten/src/ATen/native/LegacyBatching.cpp',
  'aten/src/ATen/record_function.cpp',
  'torch/csrc/autograd/init.cpp',
  'torch/csrc/autograd/TraceTypeManual.cpp',
  'torch/csrc/autograd/jit_decomp_interface.cpp',
  'torch/csrc/autograd/record_function_ops.cpp',
  'torch/csrc/autograd/functions/init.cpp',
  'torch/csrc/autograd/functions/comm.cpp',
]);

export function isInScopeTranslationUnit(relPosix) {
  if (!/\.(?:c|cc|cpp|cxx)$/i.test(relPosix)) return false;
  if (/(?:^|\/).*_test\.(?:c|cc|cpp|cxx)$/i.test(relPosix)) return false;
  if (EXCLUDED_EXACT_TUS.has(relPosix)) return false;
  if (EXCLUDED_REL_PREFIXES.some((prefix) => relPosix.startsWith(prefix))) return false;

  if (
    relPosix.startsWith('aten/src/ATen/LegacyBatched') ||
    relPosix.startsWith('aten/src/ATen/LegacyBatching') ||
    relPosix.startsWith('aten/src/ATen/LegacyVmap')
  ) {
    return false;
  }
  if (relPosix.startsWith('torch/csrc/autograd/')) {
    const base = relPosix.slice('torch/csrc/autograd/'.length);
    if (base.startsWith('profiler') || base.startsWith('python_') || base.startsWith('utils/python_')) {
      return false;
    }
    return true;
  }
  if (relPosix.startsWith('c10/core/') || relPosix.startsWith('c10/util/')) return true;
  if (relPosix.startsWith('aten/src/ATen/core/')) return true;
  if (relPosix.startsWith('aten/src/ATen/native/utils/')) return true;
  for (const dir of [
    'aten/src/ATen/native/cpu/',
    'aten/src/ATen/native/transformers/',
    'aten/src/ATen/native/sparse/',
    'aten/src/ATen/native/nested/',
    'aten/src/ATen/native/',
    'aten/src/ATen/',
  ]) {
    if (relPosix.startsWith(dir) && !relPosix.slice(dir.length).includes('/')) {
      return true;
    }
  }
  return false;
}

function tokenizeCompilerCommand(cmd) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let escape = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function remapSourceTokenInArguments(args, directory, resolvedOldFile, candidate) {
  const out = [];
  let skipNextAsOutput = false;
  for (const tok of args) {
    if (skipNextAsOutput) {
      out.push(tok);
      skipNextAsOutput = false;
      continue;
    }
    if (tok === '-o' || tok === '-MF' || tok === '-MT' || tok === '-MQ') {
      out.push(tok);
      skipNextAsOutput = true;
      continue;
    }
    if (!tok.startsWith('-') && resolve(directory, tok) === resolvedOldFile) {
      out.push(candidate);
    } else {
      out.push(tok);
    }
  }
  return out;
}

/**
 * Filter raw CMake `compile_commands.json` entries to in-scope TUs and remap
 * CMake-generated `*.cpp.DEFAULT.cpp` copies (including Ninja build-dir-relative
 * `-c` tokens) back to `aten/src/ATen/native/cpu/*.cpp`.
 */
export function filterAndRemapCompdbEntries(rawEntries, sourceRoot) {
  const filtered = [];
  const seenFiles = new Set();

  for (const entry of rawEntries) {
    if (!entry || typeof entry.file !== 'string' || typeof entry.directory !== 'string') continue;
    const resolvedOldFile = resolve(entry.directory, entry.file);
    let absFile = resolvedOldFile;
    let updatedEntry = entry;

    // PyTorch CMake copies `aten/src/ATen/native/cpu/<Name>.cpp` to
    // `.lore-compdb/.../<Name>.cpp.DEFAULT.cpp` (and `.AVX2.cpp`, etc.).
    // Remap the portable `.DEFAULT.cpp` TU back to the real in-tree source file.
    if (/\.cpp\.DEFAULT\.cpp$/i.test(absFile)) {
      const origName = basename(absFile).replace(/\.DEFAULT\.cpp$/i, '');
      const candidate = resolve(sourceRoot, 'aten', 'src', 'ATen', 'native', 'cpu', origName);
      if (existsSync(candidate)) {
        absFile = candidate;
        const rawArgs = Array.isArray(entry.arguments)
          ? entry.arguments
          : typeof entry.command === 'string'
            ? tokenizeCompilerCommand(entry.command)
            : null;
        if (rawArgs) {
          const { command: _discardCmd, ...rest } = entry;
          updatedEntry = {
            ...rest,
            file: candidate,
            arguments: remapSourceTokenInArguments(rawArgs, entry.directory, resolvedOldFile, candidate),
          };
        } else {
          updatedEntry = { ...entry, file: candidate };
        }
      } else {
        continue;
      }
    }

    if (!isWithin(sourceRoot, absFile)) continue;
    const relPosix = relative(sourceRoot, absFile).replaceAll('\\', '/');
    if (!isInScopeTranslationUnit(relPosix)) continue;
    if (seenFiles.has(absFile)) continue;
    seenFiles.add(absFile);
    filtered.push({
      ...updatedEntry,
      file: absFile,
    });
  }

  return filtered;
}

function formatCompdbValidation(validation) {
  if (!validation) return 'invalid';
  const details = [validation.reason, ...(validation.warnings ?? [])].filter(Boolean);
  return details.length > 0 ? details.join('; ') : (validation.status ?? 'invalid');
}

/**
 * Validate the published root `compile_commands.json` using `@jafreck/lore`'s
 * exact discovery and loading API.
 */
export function validateCompdbWithLore(sourceRoot, rootCompdbPath) {
  const discovered = discoverCompilationDatabase(sourceRoot);
  if (!discovered.database) {
    const diag = discovered.candidates
      .map((c) => `${c.path}: ${formatCompdbValidation(c.validation)}`)
      .join('\n  ');
    throw new Error(`@jafreck/lore failed to discover a usable compile_commands.json under ${sourceRoot}:\n  ${diag}`);
  }
  const loaded = loadCompilationDatabase(rootCompdbPath, undefined, sourceRoot);
  if (!loaded.database || !loaded.validation.valid) {
    throw new Error(`@jafreck/lore rejected ${rootCompdbPath}: ${formatCompdbValidation(loaded.validation)}`);
  }
  return loaded.database.entries.length;
}

const SCOPED_PYRIGHT_CONFIG = {
  include: [
    'torch/_tensor.py',
    'torch/functional.py',
    'torch/random.py',
    'torch/storage.py',
    'torch/serialization.py',
    'torch/_weights_only_unpickler.py',
    'torch/autograd',
    'torch/nn',
    'torch/optim',
    'torch/utils/data',
    'torch/linalg/__init__.py',
    'torch/fft/__init__.py',
    'torch/special/__init__.py',
    'torch/signal/windows',
    'torch/distributions',
    'torch/amp',
    'torch/sparse/__init__.py',
    'torch/nested/__init__.py',
    'torch/func/__init__.py',
    'torch/_functorch/eager_transforms.py',
    'torch/_functorch/vmap.py',
    'torch/_functorch/apis.py',
  ],
  exclude: [
    '**/__pycache__',
    '**/test_*.py',
    '.git',
    '.lore-compdb',
    'build',
    'test',
    'third_party',
    'benchmarks',
    'docs',
    'caffe2',
    'torchgen',
    'tools',
    'scripts',
    'android',
    'binaries',
    'torch/_dynamo',
    'torch/_inductor',
    'torch/distributed',
    'torch/jit',
    'torch/onnx',
    'torch/export',
    'torch/fx',
    'torch/ao',
    'torch/quantization',
    'torch/profiler',
    'torch/testing',
    'torch/autograd/profiler*.py',
    'torch/nn/backends',
    'torch/nn/intrinsic',
    'torch/nn/qat',
    'torch/nn/quantizable',
    'torch/nn/quantized',
    'torch/nn/parallel',
    'torch/nn/attention/flex_attention.py',
    'torch/nn/attention/_fa3.py',
    'torch/nn/attention/_fa4.py',
    'torch/nn/attention/varlen.py',
    'torch/nn/attention/experimental',
    'torch/nn/utils/_expanded_weights',
    'torch/optim/_adafactor.py',
    'torch/optim/_muon.py',
    'torch/utils/data/datapipes',
    'torch/utils/data/distributed.py',
    'torch/utils/data/graph.py',
    'torch/utils/data/graph_settings.py',
    'torch/utils/data/backward_compatibility.py',
    'torch/utils/data/_utils/pin_memory.py',
    'torch/utils/data/_utils/signal_handling.py',
  ],
};

async function prewarmCargoRegistryCache(buildDir) {
  if (!hasExecutable('cargo')) {
    console.log('[prepare-pytorch] Skipping Cargo cache pre-warm (cargo not found on PATH).');
    return;
  }
  const prewarmDir = join(buildDir, '.cargo-prewarm');
  await mkdir(join(prewarmDir, 'src'), { recursive: true });
  await writeFile(
    join(prewarmDir, 'Cargo.toml'),
    [
      '[package]',
      'name = "pytorch-offline-cache-prewarm"',
      'version = "0.1.0"',
      'edition = "2024"',
      '',
      '[dependencies]',
      'bytemuck = { version = "1", features = ["derive"] }',
      'cc = "1"',
      'flate2 = "1"',
      'half = "2"',
      'libc = "0.2"',
      'libloading = "0.8"',
      'num-complex = "0.4"',
      'num-traits = "0.2"',
      'pkg-config = "0.3"',
      'pyo3 = { version = "0.24", features = ["auto-initialize", "extension-module"] }',
      'pyo3-build-config = "0.24"',
      'rayon = "1"',
      'serde = { version = "1", features = ["derive"] }',
      'serde_json = "1"',
      'thiserror = "2"',
      'zip = { version = "2", default-features = false, features = ["deflate"] }',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(join(prewarmDir, 'src', 'lib.rs'), 'pub fn prewarm() {}\n', 'utf8');
  console.log('[prepare-pytorch] Pre-warming ~/.cargo/registry/cache for offline-verify builds...');
  const res = spawnSync('cargo', ['fetch'], { cwd: prewarmDir, stdio: 'inherit' });
  if (res.status !== 0) {
    console.warn('[prepare-pytorch] Warning: `cargo fetch` pre-warm failed; offline Cargo builds may fail if crates are not cached.');
  }
}

async function main() {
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
  const pyrightConfigPath = resolve(sourceRoot, 'pyrightconfig.json');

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

  // Build c10 + PyTorch v2.15.0's real codegen targets so every generated header
  // (`c10/macros/cmake_macros.h`, `ATen/ops/*.h`, `ATen/Functions.h`,
  // `torch/csrc/autograd/generated/*.h`) exists on disk for scip-clang.
  const buildTargets = opts.buildLibtorch
    ? ['c10', 'ATEN_CPU_FILES_GEN_TARGET', 'generate-torch-sources', 'torch_cpu']
    : ['c10', 'ATEN_CPU_FILES_GEN_TARGET', 'generate-torch-sources'];
  for (const target of buildTargets) {
    console.log(`[prepare-pytorch] Building CMake target '${target}' (-j ${opts.jobs})...`);
    run('cmake', ['--build', buildDir, '--target', target, '-j', String(opts.jobs)], sourceRoot);
  }

  const rawCompdbPath = join(buildDir, 'compile_commands.json');
  if (!existsSync(rawCompdbPath)) {
    throw new Error(`CMake did not emit ${rawCompdbPath}`);
  }

  const rawEntries = JSON.parse(await readFile(rawCompdbPath, 'utf8'));
  const filtered = filterAndRemapCompdbEntries(rawEntries, sourceRoot);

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

  const validatedCount = validateCompdbWithLore(sourceRoot, rootCompdbPath);
  console.log(
    `[prepare-pytorch] Lore validated compile_commands.json (${validatedCount} entries).`,
  );

  // Emit scoped pyrightconfig.json so `scip-python` indexes only in-scope Python modules.
  await writeFile(pyrightConfigPath, `${JSON.stringify(SCOPED_PYRIGHT_CONFIG, null, 2)}\n`, 'utf8');
  console.log(`[prepare-pytorch] Published scoped pyrightconfig.json to ${pyrightConfigPath}.`);

  if (!opts.skipCargoFetch) {
    await prewarmCargoRegistryCache(buildDir);
  }

  const oracleVenvDir = join(buildDir, 'oracle-venv');
  const oracleVenvPython = join(oracleVenvDir, 'bin', 'python');
  if (opts.setupOracleVenv) {
    // Warn if the base Python interpreter lives outside Cadre's system-readable
    // sandbox roots (`/usr`, `/opt/homebrew`, `/nix/store`), because venv symlinks
    // and `pyvenv.cfg` point back to the base interpreter prefix.
    const whichPy = spawnSync(
      opts.pythonBin,
      ['-c', 'import os, sys; print(os.path.realpath(sys.executable))'],
      { cwd: buildDir, encoding: 'utf8' },
    );
    const resolvedBasePy = whichPy.status === 0 ? whichPy.stdout.trim() : '';
    if (
      resolvedBasePy &&
      !['/usr/', '/opt/homebrew/', '/nix/store/'].some((prefix) => resolvedBasePy.startsWith(prefix))
    ) {
      console.warn(
        `[prepare-pytorch] Warning: base Python '${resolvedBasePy}' is outside standard sandbox-readable roots ` +
        '(/usr, /opt/homebrew, /nix/store). Under `offline-verify` confinement, prefer a Homebrew or system Python.',
      );
    }
    console.log(`[prepare-pytorch] Creating confinement-safe oracle venv (torch==${opts.torchVersion}) at ${oracleVenvDir}...`);
    run(opts.pythonBin, ['-m', 'venv', oracleVenvDir], buildDir);
    run(oracleVenvPython, ['-m', 'pip', 'install', '--upgrade', 'pip'], buildDir);
    run(oracleVenvPython, ['-m', 'pip', 'install', `torch==${opts.torchVersion}`], buildDir);
  }

  // Non-fatal tooling readiness report (run Python from buildDir with -I to avoid checkout shadowing).
  const hasScipClang = hasExecutable('scip-clang');
  const hasScipPython = hasExecutable('scip-python');
  const effectivePy = existsSync(oracleVenvPython) ? oracleVenvPython : opts.pythonBin;
  const pyTorchCheck = spawnSync(
    effectivePy,
    ['-I', '-c', 'import torch; print(torch.__version__)'],
    { cwd: buildDir, encoding: 'utf8' },
  );
  const pyTorchVersion = pyTorchCheck.status === 0 ? pyTorchCheck.stdout.trim() : null;

  console.log(
    `[prepare-pytorch] Readiness: scip-clang=${hasScipClang ? 'ok' : 'MISSING'}, ` +
    `scip-python=${hasScipPython ? 'ok' : 'MISSING'}, ` +
    `python torch (${effectivePy})=${pyTorchVersion ?? 'not installed (run with --setup-oracle-venv for confinement-safe --capture)'}`,
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
