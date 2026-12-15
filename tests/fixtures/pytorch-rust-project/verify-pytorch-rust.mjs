#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and PyTorch <-> Rust
 * differential oracle harness for the PyTorch v2.15.0 (C++/Python -> Rust)
 * showcase migration.
 *
 * Architecture ("Rust Brain + Isolated FFI Muscle + Isolated PyO3 Bridge"):
 *   - Every core crate (anything outside `crates/torch-ffi` and `crates/torch-py`)
 *     MUST be 100% safe Rust (`#![forbid(unsafe_code)]`, zero `unsafe`, zero
 *     `extern "C"`, zero `#[link(...)]`, zero FFI sys crates).
 *   - `crates/torch-ffi` is the ONLY crate permitted to wrap native CPU
 *     BLAS/LAPACK (`Accelerate` / `OpenBLAS`) and optional GPU backends
 *     (`metal` for Metal/MPS, `cuda` for CUDA/cuBLAS/cuDNN). It MUST expose a
 *     100% safe public API, declare `#![deny(unsafe_op_in_unsafe_fn)]`, attach
 *     `// SAFETY:` invariants to every `unsafe` block/impl, include unit tests,
 *     and NEVER link against `libtorch`, `torch_cpu`, `torch_cuda`, `c10`, or `ATen`.
 *   - `crates/torch-py` is the ONLY crate permitted to depend on `pyo3` and
 *     expose a `cdylib` Python extension module. It MUST NOT import upstream
 *     Python `torch` or link against `libtorch`.
 *
 * Modes:
 *   --policy        Deterministically enforce Brain + Muscle + PyO3 containment,
 *                   prohibited wrapper checks, LICENSE/NOTICE, and `torch-oracle` bin.
 *   --capture       Run upstream PyTorch over the deterministic scenario suite and
 *                   write `reference-baseline.json` into `AAMF_ORACLE_DIR`.
 *   --differential  Build and run the Rust `torch-oracle` binary on the exact same
 *                   scenarios and verify numerical/structural parity against
 *                   `reference-baseline.json`.
 *
 * Options / Environment:
 *   AAMF_SOURCE_PATH           Path to upstream pytorch/pytorch checkout
 *   AAMF_TARGET_PATH           Path to Rust Cargo workspace (defaults to cwd)
 *   AAMF_ORACLE_DIR            Directory for oracle baseline & scratch artifacts
 *   PYTORCH_ORACLE_PYTHON      Python binary with upstream `torch` (default: python3)
 *   PYTORCH_ORACLE_SUITE       "full" (default, 12 scenarios) or "smoke" (4 scenarios)
 *   PYTORCH_ORACLE_CHECK_PYO3  "1" to also build-check `crates/torch-py` in --differential
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

/** Crates strictly prohibited everywhere in the workspace (no libtorch / rival ML delegation). */
const PROHIBITED_CRATES = new Set([
  'tch',
  'torch-sys',
  'libtorch',
  'libtorch-sys',
  'pytorch-sys',
  'candle-core',
  'candle-nn',
  'candle-transformers',
  'burn',
  'burn-core',
  'burn-tensor',
  'burn-ndarray',
  'dfdx',
  'ort',
  'onnxruntime',
  'tract-core',
  'tract-onnx',
]);

/** Native FFI / sys crates permitted ONLY inside `crates/torch-ffi`. */
const FFI_MUSCLE_ONLY_CRATES = new Set([
  'libc',
  'accelerate-src',
  'openblas-src',
  'blas-src',
  'lapack-src',
  'cblas-sys',
  'lapack-sys',
  'cudarc',
  'objc2',
  'objc2-foundation',
  'objc2-metal',
  'objc2-metal-performance-shaders',
  'objc2-metal-performance-shaders-graph',
  'metal',
  'libloading',
  'cc',
  'bindgen',
  'cmake',
  'pkg-config',
]);

/** Crates permitted ONLY inside `crates/torch-py`. */
const PYO3_ONLY_CRATES = new Set([
  'pyo3',
  'pyo3-ffi',
  'pyo3-build-config',
]);

const FFI_CRATE_DIR = 'crates/torch-ffi';
const PY_CRATE_DIR = 'crates/torch-py';
const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.pytorch-oracle-work']);

/** Forbidden native library link targets (never link upstream PyTorch/libtorch). */
const FORBIDDEN_LINK_LIBS = /(?:^|[^a-z0-9_])(lib)?(torch|torch_cpu|torch_cuda|torch_python|c10|c10_cuda|aten)(?:[^a-z0-9_]|$)/i;

const ALL_SCENARIOS = [
  'tensor-views-and-strides',
  'elementwise-and-broadcast',
  'reductions-and-softmax',
  'indexing-gather-scatter',
  'blas-matmul-and-bmm',
  'lapack-linalg-decompositions',
  'conv2d-and-pooling',
  'autograd-dag-and-versioning',
  'nn-norms-and-activations',
  'attention-and-transformer-block',
  'optim-mlp-training-loop',
  'dataloader-and-serialization',
];

const SMOKE_SCENARIOS = [
  'tensor-views-and-strides',
  'blas-matmul-and-bmm',
  'autograd-dag-and-versioning',
  'optim-mlp-training-loop',
];

const SCENARIO_TOLERANCES = {
  'tensor-views-and-strides':        { atol: 1e-6, rtol: 1e-6 },
  'elementwise-and-broadcast':       { atol: 1e-5, rtol: 1e-5 },
  'reductions-and-softmax':          { atol: 1e-5, rtol: 1e-5 },
  'indexing-gather-scatter':         { atol: 1e-6, rtol: 1e-6 },
  'blas-matmul-and-bmm':             { atol: 1e-4, rtol: 1e-4 },
  'lapack-linalg-decompositions':    { atol: 5e-4, rtol: 5e-4 },
  'conv2d-and-pooling':              { atol: 1e-4, rtol: 1e-4 },
  'autograd-dag-and-versioning':     { atol: 1e-4, rtol: 1e-4 },
  'nn-norms-and-activations':        { atol: 2e-4, rtol: 2e-4 },
  'attention-and-transformer-block': { atol: 5e-4, rtol: 5e-4 },
  'optim-mlp-training-loop':         { atol: 5e-4, rtol: 5e-4 },
  'dataloader-and-serialization':    { atol: 1e-6, rtol: 1e-6 },
};

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'pytorch-src', 'pytorch'),
    oracleDir: process.env.AAMF_ORACLE_DIR || resolve(SCRIPT_DIR, '.aamf', 'oracle'),
    pythonBin: process.env.PYTORCH_ORACLE_PYTHON || 'python3',
    suite: process.env.PYTORCH_ORACLE_SUITE || 'full',
    scenario: null,
    checkPyo3: process.env.PYTORCH_ORACLE_CHECK_PYO3 === '1',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--policy') opts.policy = true;
    else if (arg === '--capture') opts.capture = true;
    else if (arg === '--differential') opts.differential = true;
    else if (arg === '--target' && i + 1 < argv.length) opts.targetDir = argv[++i];
    else if (arg === '--source' && i + 1 < argv.length) opts.sourceDir = argv[++i];
    else if (arg === '--oracle-dir' && i + 1 < argv.length) opts.oracleDir = argv[++i];
    else if (arg === '--python' && i + 1 < argv.length) opts.pythonBin = argv[++i];
    else if (arg === '--suite' && i + 1 < argv.length) opts.suite = argv[++i];
    else if (arg === '--scenario' && i + 1 < argv.length) opts.scenario = argv[++i];
    else if (arg === '--check-pyo3') opts.checkPyo3 = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: verify-pytorch-rust.mjs [--policy] [--capture] [--differential] ' +
        '[--suite full|smoke] [--scenario <id>] [--python <bin>] [--check-pyo3] ' +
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

function runCmd(cmd, args, cwd, input) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(input !== undefined ? { input } : {}),
  });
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

function resolveCrateDirRel(targetDir, absPath) {
  const rel = relative(targetDir, absPath).replaceAll('\\', '/');
  const parts = rel.split('/');
  if (parts[0] === 'crates' && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return '.';
}

function parseCargoDependencyNames(tomlText) {
  const deps = [];
  let inDepSection = false;
  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      const sec = header[1].trim();
      inDepSection =
        sec === 'dependencies' ||
        sec === 'build-dependencies' ||
        sec === 'dev-dependencies' ||
        sec === 'workspace.dependencies' ||
        /^target\.[^.]+\.(?:dependencies|build-dependencies|dev-dependencies)$/.test(sec);
      const named = /(?:^|\.)(?:dependencies|build-dependencies|dev-dependencies)\.([A-Za-z0-9_-]+)$/.exec(sec);
      if (named) deps.push(named[1]);
      continue;
    }
    if (!inDepSection) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*(?:\.[A-Za-z0-9_-]+\s*)?=/.exec(line);
    if (kv) deps.push(kv[1]);
  }
  return deps;
}

function hasSafetyCommentNearby(lines, index) {
  for (let j = Math.max(0, index - 3); j <= index; j++) {
    if (/\/\/\s*SAFETY\s*:/.test(lines[j])) return true;
  }
  return false;
}

/**
 * Deterministic policy enforcement for the Brain + FFI Muscle + PyO3 workspace.
 */
async function runPolicyCheck(targetDir) {
  const violations = [];
  const resolvedTarget = resolve(targetDir);

  if (!existsSync(join(resolvedTarget, 'Cargo.toml'))) {
    violations.push(`Missing workspace Cargo.toml at '${resolvedTarget}'`);
  }
  if (!existsSync(join(resolvedTarget, 'LICENSE'))) {
    violations.push('Missing upstream PyTorch BSD-3-Clause `LICENSE` file in target workspace root.');
  }
  if (!existsSync(join(resolvedTarget, 'NOTICE'))) {
    violations.push('Missing upstream PyTorch `NOTICE` file in target workspace root.');
  }

  const cargoTomls = await walkFiles(resolvedTarget, (name) => name === 'Cargo.toml');
  let foundOracleBin = false;
  let foundFfiCrate = false;
  let foundPyCrate = false;
  let pyCrateHasCdylib = false;

  for (const tomlPath of cargoTomls) {
    const relPath = relative(resolvedTarget, tomlPath).replaceAll('\\', '/');
    const crateDir = resolveCrateDirRel(resolvedTarget, tomlPath);
    const content = await readFile(tomlPath, 'utf8');

    if (crateDir === FFI_CRATE_DIR) foundFfiCrate = true;
    if (crateDir === PY_CRATE_DIR) {
      foundPyCrate = true;
      if (/crate-type\s*=\s*\[[^\]]*"cdylib"/.test(content)) {
        pyCrateHasCdylib = true;
      }
    }

    if (
      /\[\[bin\]\][\s\S]*?name\s*=\s*"torch-oracle"/.test(content) ||
      (/name\s*=\s*"torch-oracle"/.test(content) && existsSync(join(dirname(tomlPath), 'src', 'main.rs')))
    ) {
      foundOracleBin = true;
    }

    for (const dep of parseCargoDependencyNames(content)) {
      const norm = dep.toLowerCase();
      if (PROHIBITED_CRATES.has(norm)) {
        violations.push(`Prohibited dependency '${dep}' in '${relPath}' (delegating to libtorch or rival ML framework is forbidden).`);
        continue;
      }
      if (FFI_MUSCLE_ONLY_CRATES.has(norm) && crateDir !== FFI_CRATE_DIR && crateDir !== '.') {
        violations.push(
          `Native FFI dependency '${dep}' in '${relPath}' is only permitted inside '${FFI_CRATE_DIR}'.`,
        );
      }
      if (PYO3_ONLY_CRATES.has(norm) && crateDir !== PY_CRATE_DIR && crateDir !== '.') {
        violations.push(
          `Python binding dependency '${dep}' in '${relPath}' is only permitted inside '${PY_CRATE_DIR}'.`,
        );
      }
    }
  }

  if (!foundOracleBin) {
    violations.push('Missing required workspace CLI binary target `torch-oracle` (`[[bin]] name = "torch-oracle"`).');
  }
  if (foundPyCrate && !pyCrateHasCdylib) {
    violations.push(`Python binding crate '${PY_CRATE_DIR}' must declare \`crate-type = ["cdylib", ...]\` in its Cargo.toml.`);
  }

  const rsFiles = await walkFiles(resolvedTarget, (name) => name.endsWith('.rs'));
  const crateStats = new Map();
  const ensureStats = (crateDir) => {
    let s = crateStats.get(crateDir);
    if (!s) {
      s = { unsafeCount: 0, hasDenyUnsafeOp: false, hasUnitTest: false };
      crateStats.set(crateDir, s);
    }
    return s;
  };

  for (const rsPath of rsFiles) {
    const relPath = relative(resolvedTarget, rsPath).replaceAll('\\', '/');
    const crateDir = resolveCrateDirRel(resolvedTarget, rsPath);
    const isFfiCrate = crateDir === FFI_CRATE_DIR;
    const isPyCrate = crateDir === PY_CRATE_DIR;
    const content = await readFile(rsPath, 'utf8');
    const stats = ensureStats(crateDir);

    if (/^\s*#\[(?:tokio::)?test\]/m.test(content)) {
      stats.hasUnitTest = true;
    }
    if (/#!\[deny\([^\]]*unsafe_op_in_unsafe_fn/.test(content)) {
      stats.hasDenyUnsafeOp = true;
    }

    const prodLines = splitProductionLines(content);
    for (let i = 0; i < prodLines.length; i++) {
      const raw = prodLines[i];
      const noComments = stripCommentsForScan(raw);
      const code = stripStringsForScan(noComments);

      // Never allow linking libtorch / c10 / ATen anywhere, including build.rs or torch-ffi.
      const linkMatch = /#\[link\([^)]*name\s*=\s*"([^"]+)"/.exec(noComments);
      if (linkMatch && FORBIDDEN_LINK_LIBS.test(linkMatch[1])) {
        violations.push(`Forbidden libtorch/ATen native link '${linkMatch[1]}' at '${relPath}:${i + 1}'.`);
      }
      const cargoLinkMatch = /cargo:rustc-link-lib=(?:[a-zA-Z0-9_-]+=)?([^\s"']+)/.exec(noComments);
      if (cargoLinkMatch && FORBIDDEN_LINK_LIBS.test(cargoLinkMatch[1])) {
        violations.push(`Forbidden libtorch/ATen build.rs link '${cargoLinkMatch[1]}' at '${relPath}:${i + 1}'.`);
      }

      // Never allow torch-py to import upstream Python `torch`.
      if (isPyCrate && /\bimport(?:_bound)?\s*\(\s*"torch(?:\.[^"]*)?"\s*\)/.test(noComments)) {
        violations.push(`Forbidden upstream Python \`torch\` delegation in '${relPath}:${i + 1}'.`);
      }

      const hasFfiConstruct =
        /\bextern\s+"(?:C|system|C-unwind)"/.test(noComments) ||
        /#\[link\s*\(/.test(noComments) ||
        /\blibloading\b/.test(code);

      if (hasFfiConstruct && !isFfiCrate) {
        violations.push(
          `Prohibited FFI/extern construct in core crate at '${relPath}:${i + 1}' (FFI is permitted only in '${FFI_CRATE_DIR}').`,
        );
      }

      // Ignore lint attributes like `#![forbid(unsafe_code)]` and `#![deny(unsafe_op_in_unsafe_fn)]`.
      const codeNoAttrs = code.replace(/#!?\[[^\]]*\]/g, '');
      const hasUnsafeToken = /\bunsafe\b/.test(codeNoAttrs);
      if (!hasUnsafeToken) continue;

      if (!isFfiCrate && !isPyCrate) {
        violations.push(
          `Disallowed \`unsafe\` in core brain crate '${crateDir}' at '${relPath}:${i + 1}'. Core crates must be 100% safe Rust.`,
        );
        continue;
      }

      stats.unsafeCount++;

      // Public API of both `torch-ffi` and `torch-py` MUST stay 100% safe.
      if (/\bpub(?:\s*\([^)]*\))?\s+unsafe\s+(?:fn|trait)\b/.test(codeNoAttrs)) {
        violations.push(
          `Crate '${crateDir}' leaks unsafe public API at '${relPath}:${i + 1}' (public API must be 100% safe).`,
        );
      }

      // Every unsafe block / impl must have a nearby `// SAFETY:` justification.
      if (/\bunsafe\s*(?:\{|impl\b|extern\b)/.test(codeNoAttrs) && !hasSafetyCommentNearby(prodLines, i)) {
        violations.push(
          `Missing \`// SAFETY:\` invariant comment immediately above \`unsafe\` at '${relPath}:${i + 1}'.`,
        );
      }
    }
  }

  for (const [crateDir, stats] of crateStats.entries()) {
    if ((crateDir === FFI_CRATE_DIR || crateDir === PY_CRATE_DIR) && stats.unsafeCount > 0) {
      if (!stats.hasDenyUnsafeOp) {
        violations.push(
          `Crate '${crateDir}' uses \`unsafe\` (${stats.unsafeCount} occurrence(s)) without declaring \`#![deny(unsafe_op_in_unsafe_fn)]\`.`,
        );
      }
      if (!stats.hasUnitTest) {
        violations.push(
          `Crate '${crateDir}' uses \`unsafe\` without focused unit tests (\`#[test]\`).`,
        );
      }
    }
  }

  if (violations.length > 0) {
    console.error(`[pytorch-policy] FAILED with ${violations.length} violation(s):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }

  const ffiCount = crateStats.get(FFI_CRATE_DIR)?.unsafeCount ?? 0;
  const pyCount = crateStats.get(PY_CRATE_DIR)?.unsafeCount ?? 0;
  console.log(
    `[pytorch-policy] PASSED (safe Rust brain verified; ` +
    `${FFI_CRATE_DIR}: ${foundFfiCrate ? `present, ${ffiCount} unsafe` : 'not yet scaffolded'}; ` +
    `${PY_CRATE_DIR}: ${foundPyCrate ? `present (cdylib), ${pyCount} unsafe` : 'not yet scaffolded'}; ` +
    `torch-oracle binary present; LICENSE & NOTICE verified).`,
  );
}

/**
 * Self-contained deterministic Python driver executed against upstream PyTorch
 * during `--capture`. Every scenario uses purely analytical deterministic inputs
 * (trig index formulas) so the migrated Rust `torch-oracle` binary constructs
 * bit-identical inputs without RNG stream divergence.
 */
const PYTORCH_ORACLE_CAPTURE_PY = `
import json
import math
import sys
import torch
import torch.nn as nn
import torch.nn.functional as F
from torch.utils.data import TensorDataset, DataLoader

def det_tensor(shape, scale=1.0, offset=0.0, dtype=torch.float32):
    n = 1
    for d in shape:
        n *= d
    vals = [offset + scale * math.sin(0.37 * (i + 1) + 0.13 * ((i % 7) - 3)) for i in range(n)]
    return torch.tensor(vals, dtype=dtype).reshape(shape)

def pack(t):
    t_cpu = t.detach().to(dtype=torch.float64).contiguous().reshape(-1)
    return {
        "shape": list(t.shape),
        "strides": list(t.stride()),
        "data": [0.0 if abs(float(x)) < 1e-15 else round(float(x), 10) for x in t_cpu.tolist()],
    }

def run_tensor_views_and_strides():
    base = det_tensor([2, 3, 4], scale=2.0)
    t1 = base.transpose(1, 2)
    t2 = base.permute(2, 0, 1)
    t3 = base[:, 1:3, 0:4:2]
    t4 = base.narrow(2, 1, 2).expand(2, 3, 2)
    t5 = torch.as_strided(base.contiguous(), size=(2, 3, 2), stride=(12, 4, 2), storage_offset=1)
    t6 = t1.reshape(4, 6)
    return {
        "transpose": pack(t1),
        "permute": pack(t2),
        "slice_step": pack(t3),
        "narrow_expand": pack(t4),
        "as_strided": pack(t5),
        "reshaped_sum": pack(t6 + det_tensor([4, 6], scale=0.5)),
    }

def run_elementwise_and_broadcast():
    a = det_tensor([2, 1, 4], scale=1.5, offset=0.2)
    b = det_tensor([1, 3, 4], scale=0.8, offset=1.5)
    c = (a + b) * (b - 0.3 * a)
    d = torch.exp(a.clamp(-1.0, 1.0)) + torch.log(b.abs() + 0.5) + torch.sin(a) - torch.tanh(b)
    w = torch.where(a > 0.0, c, d)
    return {"arith": pack(c), "transcendental": pack(d), "where_out": pack(w)}

def run_reductions_and_softmax():
    x = det_tensor([3, 4, 5], scale=1.8)
    return {
        "sum_dim1": pack(x.sum(dim=1, keepdim=True)),
        "mean_dim2": pack(x.mean(dim=2)),
        "var_dim1": pack(x.var(dim=1, unbiased=True)),
        "max_dim2": pack(x.max(dim=2).values),
        "argmax_dim2": pack(x.argmax(dim=2).to(torch.float32)),
        "softmax": pack(F.softmax(x, dim=-1)),
        "log_softmax": pack(F.log_softmax(x, dim=1)),
    }

def run_indexing_gather_scatter():
    x = det_tensor([4, 5], scale=2.0)
    idx_sel = torch.tensor([3, 0, 2, 2], dtype=torch.long)
    sel = torch.index_select(x, 0, idx_sel)
    g_idx = torch.tensor([[0, 4, 2], [1, 3, 0], [4, 2, 1], [2, 0, 3]], dtype=torch.long)
    gathered = torch.gather(x, 1, g_idx)
    src = det_tensor([4, 3], scale=1.0, offset=0.5)
    scattered = torch.zeros(4, 5).scatter_add(1, g_idx, src)
    masked = x.masked_fill(x < 0.0, -9.0)
    cat_out = torch.cat([x[:, :2], x[:, 2:]], dim=1)
    stack_out = torch.stack([x[:2], x[2:]], dim=0)
    return {
        "index_select": pack(sel),
        "gather": pack(gathered),
        "scatter_add": pack(scattered),
        "masked_fill": pack(masked),
        "cat": pack(cat_out),
        "stack": pack(stack_out),
    }

def run_blas_matmul_and_bmm():
    a = det_tensor([6, 8], scale=1.0)
    b = det_tensor([8, 5], scale=1.0, offset=0.1)
    bias = det_tensor([6, 5], scale=0.5)
    mm_out = torch.mm(a, b)
    addmm_out = torch.addmm(bias, a, b, beta=0.5, alpha=1.5)
    ba = det_tensor([3, 4, 6], scale=0.8)
    bb = det_tensor([3, 6, 5], scale=0.8, offset=-0.1)
    bmm_out = torch.bmm(ba, bb)
    bt = torch.matmul(ba.transpose(1, 2), det_tensor([1, 4, 3], scale=0.6))
    return {
        "mm": pack(mm_out),
        "addmm": pack(addmm_out),
        "bmm": pack(bmm_out),
        "broadcast_t_matmul": pack(bt),
    }

def run_lapack_linalg_decompositions():
    raw = det_tensor([4, 4], scale=0.6)
    spd = raw @ raw.T + 2.5 * torch.eye(4)
    rhs = det_tensor([4, 2], scale=1.0)
    chol = torch.linalg.cholesky(spd)
    sol = torch.linalg.solve(spd, rhs)
    q, r = torch.linalg.qr(raw + 1.5 * torch.eye(4))
    s = torch.linalg.svdvals(raw + 1.5 * torch.eye(4))
    det = torch.linalg.det(spd).reshape(1)
    inv = torch.linalg.inv(spd)
    return {
        "cholesky": pack(chol),
        "solve": pack(sol),
        "qr_recon": pack(q @ r),
        "svdvals": pack(s),
        "det": pack(det),
        "inv_check": pack(spd @ inv),
    }

def run_conv2d_and_pooling():
    x = det_tensor([2, 3, 6, 6], scale=0.8).requires_grad_(True)
    w = det_tensor([4, 3, 3, 3], scale=0.4).requires_grad_(True)
    b = det_tensor([4], scale=0.2).requires_grad_(True)
    y = F.conv2d(x, w, b, stride=1, padding=1)
    p1 = F.max_pool2d(y, kernel_size=2, stride=2)
    p2 = F.avg_pool2d(y, kernel_size=2, stride=2)
    loss = (p1.pow(2).mean() + p2.mean())
    loss.backward()
    return {
        "conv_out": pack(y),
        "max_pool": pack(p1),
        "avg_pool": pack(p2),
        "x_grad": pack(x.grad),
        "w_grad": pack(w.grad),
        "b_grad": pack(b.grad),
    }

def run_autograd_dag_and_versioning():
    x = det_tensor([3, 4], scale=0.7).requires_grad_(True)
    y = det_tensor([3, 4], scale=0.5, offset=0.3).requires_grad_(True)
    h1 = (x * y).sin()
    h2 = (x + 2.0 * y).tanh()
    out = (h1 * h2 + x.pow(2)).sum()
    gx, gy = torch.autograd.grad(out, (x, y), create_graph=True)
    second_loss = (gx.pow(2).sum() + gy.sum())
    second_loss.backward()
    # Verify version-counter detection on in-place modification of a saved tensor.
    a = det_tensor([4], scale=0.5, offset=1.0).requires_grad_(True)
    z = a * 2.0
    w = z.pow(2).sum()
    z.add_(1.0)
    version_error_caught = False
    try:
        w.backward()
    except RuntimeError:
        version_error_caught = True
    return {
        "out": pack(out.reshape(1)),
        "first_gx": pack(gx),
        "first_gy": pack(gy),
        "second_x_grad": pack(x.grad),
        "second_y_grad": pack(y.grad),
        "inplace_version_error": version_error_caught,
    }

def run_nn_norms_and_activations():
    x = det_tensor([2, 4, 6], scale=0.9).requires_grad_(True)
    ln_w = det_tensor([6], scale=0.2, offset=1.0).requires_grad_(True)
    ln_b = det_tensor([6], scale=0.1).requires_grad_(True)
    ln_out = F.layer_norm(x, [6], ln_w, ln_b, eps=1e-5)
    act = F.gelu(ln_out) + F.silu(ln_out)
    logits = act.mean(dim=1)
    targets = torch.tensor([1, 4], dtype=torch.long)
    loss = F.cross_entropy(logits, targets)
    loss.backward()
    return {
        "layer_norm": pack(ln_out),
        "act": pack(act),
        "loss": pack(loss.reshape(1)),
        "x_grad": pack(x.grad),
        "ln_w_grad": pack(ln_w.grad),
    }

def run_attention_and_transformer_block():
    q = det_tensor([2, 2, 4, 8], scale=0.5).requires_grad_(True)
    k = det_tensor([2, 2, 4, 8], scale=0.5, offset=0.1).requires_grad_(True)
    v = det_tensor([2, 2, 4, 8], scale=0.5, offset=-0.1).requires_grad_(True)
    out = F.scaled_dot_product_attention(q, k, v, is_causal=True)
    loss = out.pow(2).mean()
    loss.backward()
    return {
        "sdpa_out": pack(out),
        "q_grad": pack(q.grad),
        "k_grad": pack(k.grad),
        "v_grad": pack(v.grad),
    }

def run_optim_mlp_training_loop():
    x = det_tensor([8, 4], scale=0.8)
    y = det_tensor([8, 2], scale=0.5, offset=0.1)
    w1 = nn.Parameter(det_tensor([6, 4], scale=0.4))
    b1 = nn.Parameter(det_tensor([6], scale=0.1))
    w2 = nn.Parameter(det_tensor([2, 6], scale=0.4, offset=0.05))
    b2 = nn.Parameter(det_tensor([2], scale=0.1))
    opt = torch.optim.AdamW([w1, b1, w2, b2], lr=0.05, betas=(0.9, 0.999), eps=1e-8, weight_decay=0.01)
    losses = []
    for _ in range(10):
        opt.zero_grad()
        h = F.relu(F.linear(x, w1, b1))
        pred = F.linear(h, w2, b2)
        loss = F.mse_loss(pred, y)
        loss.backward()
        opt.step()
        losses.append(round(float(loss.item()), 10))
    return {
        "losses": {"shape": [len(losses)], "strides": [1], "data": losses},
        "final_w1": pack(w1),
        "final_w2": pack(w2),
    }

def run_dataloader_and_serialization():
    xs = det_tensor([10, 3], scale=1.0)
    ys = det_tensor([10, 1], scale=0.5, offset=0.2)
    loader = DataLoader(TensorDataset(xs, ys), batch_size=4, shuffle=False)
    batch_sums = []
    for bx, by in loader:
        batch_sums.append(round(float((bx.sum() + by.sum()).item()), 10))
    return {
        "batch_count": len(batch_sums),
        "batch_sums": {"shape": [len(batch_sums)], "strides": [1], "data": batch_sums},
    }

HANDLERS = {
    "tensor-views-and-strides": run_tensor_views_and_strides,
    "elementwise-and-broadcast": run_elementwise_and_broadcast,
    "reductions-and-softmax": run_reductions_and_softmax,
    "indexing-gather-scatter": run_indexing_gather_scatter,
    "blas-matmul-and-bmm": run_blas_matmul_and_bmm,
    "lapack-linalg-decompositions": run_lapack_linalg_decompositions,
    "conv2d-and-pooling": run_conv2d_and_pooling,
    "autograd-dag-and-versioning": run_autograd_dag_and_versioning,
    "nn-norms-and-activations": run_nn_norms_and_activations,
    "attention-and-transformer-block": run_attention_and_transformer_block,
    "optim-mlp-training-loop": run_optim_mlp_training_loop,
    "dataloader-and-serialization": run_dataloader_and_serialization,
}

selected = sys.argv[1:]
results = {}
for name in selected:
    results[name] = HANDLERS[name]()
print(json.dumps({
    "torch_version": torch.__version__,
    "scenarios": results,
}))
`;

function selectScenarios(opts) {
  if (opts.scenario) {
    if (!ALL_SCENARIOS.includes(opts.scenario)) {
      throw new Error(`Unknown scenario '${opts.scenario}'. Valid: ${ALL_SCENARIOS.join(', ')}`);
    }
    return [opts.scenario];
  }
  return opts.suite === 'smoke' ? [...SMOKE_SCENARIOS] : [...ALL_SCENARIOS];
}

async function runCapture(opts) {
  const scenarios = selectScenarios(opts);
  const res = runCmd(opts.pythonBin, ['-', ...scenarios], opts.sourceDir, PYTORCH_ORACLE_CAPTURE_PY);
  if (res.status !== 0) {
    throw new Error(
      `Upstream PyTorch capture failed using '${opts.pythonBin}' (exit ${res.status}):\n${res.stderr || res.stdout}`,
    );
  }
  const parsed = JSON.parse(res.stdout);
  await mkdir(opts.oracleDir, { recursive: true });
  const baselinePath = join(opts.oracleDir, 'reference-baseline.json');
  const payload = {
    schemaVersion: 1,
    suite: opts.scenario ? `scenario:${opts.scenario}` : opts.suite,
    torchVersion: parsed.torch_version,
    capturedAt: new Date().toISOString(),
    scenarios: parsed.scenarios,
  };
  await writeFile(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(
    `[pytorch-oracle] Captured ${scenarios.length} PyTorch ${parsed.torch_version} reference scenario(s) -> ${baselinePath}`,
  );
}

function compareScenarioValue(path, expected, actual, tol, mismatches) {
  if (typeof expected === 'boolean' || typeof expected === 'number' || typeof expected === 'string') {
    if (typeof expected === 'number' && typeof actual === 'number') {
      if (Math.abs(actual - expected) > tol.atol + tol.rtol * Math.abs(expected)) {
        mismatches.push(`${path}: expected ${expected}, got ${actual}`);
      }
    } else if (expected !== actual) {
      mismatches.push(`${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
    return;
  }

  if (expected && typeof expected === 'object' && Array.isArray(expected.data) && Array.isArray(expected.shape)) {
    if (!actual || typeof actual !== 'object' || !Array.isArray(actual.data) || !Array.isArray(actual.shape)) {
      mismatches.push(`${path}: expected packed tensor {shape, strides, data}`);
      return;
    }
    if (JSON.stringify(expected.shape) !== JSON.stringify(actual.shape)) {
      mismatches.push(`${path}.shape: expected ${JSON.stringify(expected.shape)}, got ${JSON.stringify(actual.shape)}`);
      return;
    }
    if (expected.data.length !== actual.data.length) {
      mismatches.push(`${path}.data.length: expected ${expected.data.length}, got ${actual.data.length}`);
      return;
    }
    let maxErr = 0;
    let worstIdx = -1;
    for (let i = 0; i < expected.data.length; i++) {
      const e = expected.data[i];
      const a = actual.data[i];
      if (!Number.isFinite(a)) {
        mismatches.push(`${path}.data[${i}]: non-finite value ${a} (expected ${e})`);
        return;
      }
      const err = Math.abs(a - e);
      const limit = tol.atol + tol.rtol * Math.abs(e);
      if (err > limit && err > maxErr) {
        maxErr = err;
        worstIdx = i;
      }
    }
    if (worstIdx !== -1) {
      mismatches.push(
        `${path}.data[${worstIdx}]: expected ${expected.data[worstIdx]}, got ${actual.data[worstIdx]} ` +
        `(abs diff ${maxErr.toExponential(3)} > atol=${tol.atol}, rtol=${tol.rtol})`,
      );
    }
    return;
  }

  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object') {
      mismatches.push(`${path}: expected object, got ${typeof actual}`);
      return;
    }
    for (const key of Object.keys(expected)) {
      compareScenarioValue(`${path}.${key}`, expected[key], actual[key], tol, mismatches);
    }
  }
}

async function runDifferential(opts) {
  const baselinePath = join(opts.oracleDir, 'reference-baseline.json');
  if (!existsSync(baselinePath)) {
    throw new Error(`Missing reference baseline at '${baselinePath}'. Run --capture first.`);
  }
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
  const resolvedTarget = resolve(opts.targetDir);

  console.log('[pytorch-oracle] Building Rust `torch-oracle` binary...');
  const buildRes = runCmd('cargo', ['build', '--bin', 'torch-oracle'], resolvedTarget);
  if (buildRes.status !== 0) {
    throw new Error(`cargo build --bin torch-oracle failed:\n${buildRes.stderr || buildRes.stdout}`);
  }

  const binName = process.platform === 'win32' ? 'torch-oracle.exe' : 'torch-oracle';
  const oracleBin = join(resolvedTarget, 'target', 'debug', binName);
  if (!existsSync(oracleBin)) {
    throw new Error(`Expected built oracle binary at '${oracleBin}'`);
  }

  const scenarios = opts.scenario ? [opts.scenario] : Object.keys(baseline.scenarios);
  const failures = [];

  for (const name of scenarios) {
    const expected = baseline.scenarios[name];
    if (!expected) {
      failures.push(`${name}: missing from reference-baseline.json`);
      continue;
    }
    const runRes = runCmd(oracleBin, ['--scenario', name], resolvedTarget);
    if (runRes.status !== 0) {
      failures.push(`${name}: torch-oracle exited with ${runRes.status}: ${(runRes.stderr || runRes.stdout).trim()}`);
      continue;
    }
    let actual;
    try {
      actual = JSON.parse(runRes.stdout);
    } catch (err) {
      failures.push(`${name}: invalid JSON from torch-oracle: ${err.message}`);
      continue;
    }
    const tol = SCENARIO_TOLERANCES[name] ?? { atol: 1e-4, rtol: 1e-4 };
    const mismatches = [];
    compareScenarioValue(name, expected, actual, tol, mismatches);
    if (mismatches.length > 0) {
      failures.push(...mismatches);
    } else {
      console.log(`  [PASS] ${name}`);
    }
  }

  if (opts.checkPyo3 && existsSync(join(resolvedTarget, PY_CRATE_DIR, 'Cargo.toml'))) {
    console.log('[pytorch-oracle] Checking `crates/torch-py` build...');
    const pyBuild = runCmd('cargo', ['build', '-p', 'torch-py'], resolvedTarget);
    if (pyBuild.status !== 0) {
      failures.push(`torch-py build failed: ${(pyBuild.stderr || pyBuild.stdout).trim()}`);
    } else {
      console.log('  [PASS] crates/torch-py build');
    }
  }

  if (failures.length > 0) {
    console.error(`[pytorch-oracle] DIFFERENTIAL FAILED (${failures.length} mismatch(es)):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }

  console.log(`[pytorch-oracle] DIFFERENTIAL PASSED (${scenarios.length}/${scenarios.length} scenarios matched PyTorch ${baseline.torchVersion}).`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicyCheck(opts.targetDir);
if (opts.capture) await runCapture(opts);
if (opts.differential) await runDifferential(opts);
