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
 *   PYTORCH_ORACLE_SUITE       "full" (default, 16 scenarios) or "smoke" (4 scenarios)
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
  'fft-special-and-signal-windows',
  'distributions-and-kl',
  'sparse-and-nested-tensors',
  'amp-and-functional-autograd',
];

const SMOKE_SCENARIOS = [
  'tensor-views-and-strides',
  'blas-matmul-and-bmm',
  'autograd-dag-and-versioning',
  'optim-mlp-training-loop',
];

const SCENARIO_TOLERANCES = {
  'tensor-views-and-strides':        { atol: 1e-6, rtol: 1e-6, checkStrides: true },
  'elementwise-and-broadcast':       { atol: 1e-5, rtol: 1e-5 },
  'reductions-and-softmax':          { atol: 1e-5, rtol: 1e-5 },
  'indexing-gather-scatter':         { atol: 1e-6, rtol: 1e-6 },
  'blas-matmul-and-bmm':             { atol: 1e-4, rtol: 1e-4 },
  'lapack-linalg-decompositions':    { atol: 5e-4, rtol: 5e-4 },
  'conv2d-and-pooling':              { atol: 2e-4, rtol: 2e-4 },
  'autograd-dag-and-versioning':     { atol: 1e-4, rtol: 1e-4 },
  'nn-norms-and-activations':        { atol: 3e-4, rtol: 3e-4 },
  'attention-and-transformer-block': { atol: 5e-4, rtol: 5e-4 },
  'optim-mlp-training-loop':         { atol: 5e-4, rtol: 5e-4 },
  'dataloader-and-serialization':    { atol: 1e-6, rtol: 1e-6 },
  'fft-special-and-signal-windows':  { atol: 2e-4, rtol: 2e-4 },
  'distributions-and-kl':            { atol: 3e-4, rtol: 3e-4 },
  'sparse-and-nested-tensors':       { atol: 2e-4, rtol: 2e-4 },
  'amp-and-functional-autograd':     { atol: 5e-4, rtol: 5e-4 },
};

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'pytorch-src', 'pytorch'),
    oracleDir: process.env.AAMF_ORACLE_DIR || resolve(SCRIPT_DIR, '.aamf', 'oracle'),
    pythonBin: process.env.PYTORCH_ORACLE_PYTHON || null,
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

/**
 * Strip Rust line and nested multiline block comments across all lines,
 * handle char literals and multiline raw strings (`r#"..."#`), preserve line
 * numbers, and skip `#[cfg(test)]` items/modules (including single-line and
 * stacked-attribute forms) by brace depth without dropping subsequent
 * production code.
 */
function extractProductionLines(source) {
  const rawLines = source.split(/\r?\n/);
  const noCommentLines = [];
  const codeLines = [];
  let blockDepth = 0;
  let inString = false;
  let rawHashes = -1; // >= 0 while inside a Rust raw string `r#*"..."#*`

  for (const raw of rawLines) {
    let noComment = '';
    let code = '';
    let escape = false;

    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      const next = raw[i + 1];

      if (blockDepth > 0) {
        if (ch === '/' && next === '*') {
          blockDepth++;
          i++;
        } else if (ch === '*' && next === '/') {
          blockDepth--;
          i++;
        }
        continue;
      }

      if (rawHashes >= 0) {
        if (ch === '"') {
          let matched = true;
          for (let h = 1; h <= rawHashes; h++) {
            if (raw[i + h] !== '#') {
              matched = false;
              break;
            }
          }
          if (matched) {
            noComment += '"';
            code += '"';
            i += rawHashes;
            rawHashes = -1;
            continue;
          }
        }
        continue;
      }

      if (inString) {
        noComment += ch;
        if (escape) {
          escape = false;
        } else if (ch === '\\') {
          escape = true;
        } else if (ch === '"') {
          code += '"';
          inString = false;
        }
        continue;
      }

      // Line and nested block comments
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        blockDepth++;
        i++;
        continue;
      }

      // Rust raw strings: r"...", r#"..."#, br#"..."#, cr#"..."#
      const isRawPrefix =
        (ch === 'r' && (next === '"' || next === '#')) ||
        ((ch === 'b' || ch === 'c') && next === 'r' && (raw[i + 2] === '"' || raw[i + 2] === '#'));
      if (isRawPrefix) {
        const start = ch === 'r' ? i + 1 : i + 2;
        let hashes = 0;
        while (raw[start + hashes] === '#') hashes++;
        if (raw[start + hashes] === '"') {
          noComment += '"';
          code += '"';
          rawHashes = hashes;
          i = start + hashes;
          continue;
        }
      }

      // Char / byte-char literals: 'x', '\n', '\'', '"', b'"' (never lifetimes like `'a`)
      const charStart = ch === '\'' ? i : (ch === 'b' && next === '\'' ? i + 1 : -1);
      if (charStart !== -1) {
        const c1 = raw[charStart + 1];
        if (c1 === '\\') {
          const endQuote = raw.indexOf('\'', charStart + 3);
          if (endQuote !== -1 && endQuote - charStart <= 12) {
            noComment += "''";
            code += "''";
            i = endQuote;
            continue;
          }
        } else if (c1 !== undefined && c1 !== '\'' && raw[charStart + 2] === '\'') {
          noComment += "''";
          code += "''";
          i = charStart + 2;
          continue;
        }
      }

      if (ch === '"') {
        inString = true;
        noComment += '"';
        code += '"';
        continue;
      }

      noComment += ch;
      code += ch;
    }

    noCommentLines.push(noComment);
    codeLines.push(code);
  }

  const prod = [];
  let pendingCfgTest = false;
  let skipBraceDepth = 0;

  const stripLeadingAttrs = (s) => {
    let rest = s.trim();
    while (rest.startsWith('#[')) {
      const close = rest.indexOf(']');
      if (close === -1) return '';
      rest = rest.slice(close + 1).trim();
    }
    return rest;
  };

  for (let idx = 0; idx < rawLines.length; idx++) {
    const noComments = noCommentLines[idx];
    const code = codeLines[idx];

    if (skipBraceDepth > 0) {
      for (const ch of code) {
        if (ch === '{') skipBraceDepth++;
        else if (ch === '}') skipBraceDepth = Math.max(0, skipBraceDepth - 1);
      }
      continue;
    }

    const cfgMatch = /^\s*#\[cfg\([^)]*\btest\b[^)]*\)\]/.exec(code);
    if (cfgMatch) {
      pendingCfgTest = true;
      const remainder = stripLeadingAttrs(code.slice(cfgMatch[0].length));
      if (remainder.length > 0) {
        let opened = false;
        for (const ch of remainder) {
          if (ch === '{') {
            skipBraceDepth++;
            opened = true;
          } else if (ch === '}') {
            skipBraceDepth = Math.max(0, skipBraceDepth - 1);
          }
        }
        if (opened || remainder.endsWith(';')) {
          pendingCfgTest = false;
        }
      }
      continue;
    }

    if (pendingCfgTest) {
      const remainder = stripLeadingAttrs(code);
      if (remainder.length === 0) continue;
      let opened = false;
      for (const ch of remainder) {
        if (ch === '{') {
          skipBraceDepth++;
          opened = true;
        } else if (ch === '}') {
          skipBraceDepth = Math.max(0, skipBraceDepth - 1);
        }
      }
      if (opened || remainder.endsWith(';')) {
        pendingCfgTest = false;
      }
      continue;
    }

    prod.push({ lineNo: idx + 1, raw: rawLines[idx], noComments, code });
  }

  return { rawLines, prod };
}

function resolveCrateDirRel(targetDir, absPath) {
  const rel = relative(targetDir, absPath).replaceAll('\\', '/');
  const parts = rel.split('/');
  if (parts[0] === 'crates' && parts.length >= 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return '.';
}

/**
 * Parse Cargo.toml dependencies, resolving `package = "..."` renames across
 * inline tables, dotted keys, and `[dependencies.<alias>]` subtables, while
 * distinguishing `[workspace.dependencies]` from package dependency sections.
 */
function parseCargoDependencies(tomlText) {
  const deps = [];
  let inDepSection = false;
  let isWorkspaceDep = false;
  let subtableAlias = null;
  let subtablePkg = null;

  const flushSubtable = () => {
    if (subtableAlias) {
      deps.push({ name: subtablePkg ?? subtableAlias, isWorkspaceDep });
    }
    subtableAlias = null;
    subtablePkg = null;
  };

  for (const rawLine of tomlText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      flushSubtable();
      const sec = header[1].trim();
      isWorkspaceDep = sec === 'workspace.dependencies' || sec.startsWith('workspace.dependencies.');
      const named = /^(?:workspace\.|target\.[^.]+\.)?(?:dependencies|build-dependencies|dev-dependencies)\.([A-Za-z0-9_-]+)$/.exec(sec);
      if (named) {
        inDepSection = false;
        subtableAlias = named[1];
        continue;
      }
      inDepSection =
        sec === 'dependencies' ||
        sec === 'build-dependencies' ||
        sec === 'dev-dependencies' ||
        sec === 'workspace.dependencies' ||
        /^target\.[^.]+\.(?:dependencies|build-dependencies|dev-dependencies)$/.test(sec);
      continue;
    }

    if (subtableAlias) {
      const pkgMatch = /^package\s*=\s*"([^"]+)"/.exec(line);
      if (pkgMatch) subtablePkg = pkgMatch[1];
      continue;
    }

    if (!inDepSection) continue;

    const dottedPkg = /^([A-Za-z0-9_-]+)\.package\s*=\s*"([^"]+)"/.exec(line);
    if (dottedPkg) {
      deps.push({ name: dottedPkg[2], isWorkspaceDep });
      continue;
    }

    const kv = /^([A-Za-z0-9_-]+)(?:\.[A-Za-z0-9_-]+)?\s*=\s*(.+)$/.exec(line);
    if (kv) {
      const inlinePkg = /\bpackage\s*=\s*"([^"]+)"/.exec(kv[2]);
      deps.push({ name: inlinePkg ? inlinePkg[1] : kv[1], isWorkspaceDep });
    }
  }
  flushSubtable();
  return deps;
}

function hasSafetyCommentNearby(rawLines, oneBasedLineNo) {
  const idx = oneBasedLineNo - 1;
  for (let j = Math.max(0, idx - 3); j <= idx; j++) {
    if (/\/\/\s*SAFETY\s*:/.test(rawLines[j])) return true;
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

    for (const dep of parseCargoDependencies(content)) {
      const norm = dep.name.toLowerCase();
      if (PROHIBITED_CRATES.has(norm)) {
        violations.push(`Prohibited dependency '${dep.name}' in '${relPath}' (delegating to libtorch or rival ML framework is forbidden).`);
        continue;
      }
      const allowInWorkspaceSection = crateDir === '.' && dep.isWorkspaceDep;
      if (FFI_MUSCLE_ONLY_CRATES.has(norm) && crateDir !== FFI_CRATE_DIR && !allowInWorkspaceSection) {
        violations.push(
          `Native FFI dependency '${dep.name}' in '${relPath}' is only permitted inside '${FFI_CRATE_DIR}' (or root [workspace.dependencies]).`,
        );
      }
      if (PYO3_ONLY_CRATES.has(norm) && crateDir !== PY_CRATE_DIR && !allowInWorkspaceSection) {
        violations.push(
          `Python binding dependency '${dep.name}' in '${relPath}' is only permitted inside '${PY_CRATE_DIR}' (or root [workspace.dependencies]).`,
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
      s = {
        unsafeCount: 0,
        hasDenyUnsafeOp: false,
        hasForbidUnsafe: false,
        hasCrateRoot: false,
        hasUnitTest: false,
      };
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
    if (relPath === `${crateDir}/src/lib.rs` || relPath === `${crateDir}/src/main.rs`) {
      stats.hasCrateRoot = true;
      if (/#!\[forbid\([^\]]*unsafe_code/.test(content)) {
        stats.hasForbidUnsafe = true;
      }
    }

    const { rawLines, prod } = extractProductionLines(content);
    for (const { lineNo, noComments, code } of prod) {
      // Never allow linking libtorch / c10 / ATen anywhere, including build.rs or torch-ffi.
      const linkMatch = /#\[link\([^)]*name\s*=\s*"([^"]+)"/.exec(noComments);
      if (linkMatch && FORBIDDEN_LINK_LIBS.test(linkMatch[1])) {
        violations.push(`Forbidden libtorch/ATen native link '${linkMatch[1]}' at '${relPath}:${lineNo}'.`);
      }
      const cargoLinkMatch = /cargo::?rustc-link-lib=(?:[a-zA-Z0-9_-]+=)?([^\s"']+)/.exec(noComments);
      if (cargoLinkMatch && FORBIDDEN_LINK_LIBS.test(cargoLinkMatch[1])) {
        violations.push(`Forbidden libtorch/ATen build.rs link '${cargoLinkMatch[1]}' at '${relPath}:${lineNo}'.`);
      }

      // Never allow torch-py to import upstream Python `torch`.
      if (isPyCrate && /\bimport(?:_bound)?\s*\(\s*"torch(?:\.[^"]*)?"\s*\)/.test(noComments)) {
        violations.push(`Forbidden upstream Python \`torch\` delegation in '${relPath}:${lineNo}'.`);
      }

      const hasFfiConstruct =
        /\bextern\s+"(?:C|system|C-unwind)"/.test(noComments) ||
        /#\[link\s*\(/.test(noComments) ||
        /\blibloading\b/.test(code);

      if (hasFfiConstruct && !isFfiCrate) {
        violations.push(
          `Prohibited FFI/extern construct in core crate at '${relPath}:${lineNo}' (FFI is permitted only in '${FFI_CRATE_DIR}').`,
        );
      }

      // Ignore lint attributes like `#![forbid(unsafe_code)]` and `#![deny(unsafe_op_in_unsafe_fn)]`.
      const codeNoAttrs = code.replace(/#!?\[[^\]]*\]/g, '');
      const hasUnsafeToken = /\bunsafe\b/.test(codeNoAttrs);
      if (!hasUnsafeToken) continue;

      if (!isFfiCrate && !isPyCrate) {
        violations.push(
          `Disallowed \`unsafe\` in core brain crate '${crateDir}' at '${relPath}:${lineNo}'. Core crates must be 100% safe Rust.`,
        );
        continue;
      }

      stats.unsafeCount++;

      // Public API of both `torch-ffi` and `torch-py` MUST stay 100% safe.
      if (/\bpub(?:\s*\([^)]*\))?\s+unsafe\s+(?:fn|trait)\b/.test(codeNoAttrs)) {
        violations.push(
          `Crate '${crateDir}' leaks unsafe public API at '${relPath}:${lineNo}' (public API must be 100% safe).`,
        );
      }

      // Every unsafe block / impl / extern / private unsafe fn must have a nearby `// SAFETY:` justification.
      if (/\bunsafe\s*(?:\{|impl\b|extern\b|fn\b)/.test(codeNoAttrs) && !hasSafetyCommentNearby(rawLines, lineNo)) {
        violations.push(
          `Missing \`// SAFETY:\` invariant comment immediately above \`unsafe\` at '${relPath}:${lineNo}'.`,
        );
      }
    }
  }

  for (const [crateDir, stats] of crateStats.entries()) {
    const isBrainCrate = crateDir !== '.' && crateDir !== FFI_CRATE_DIR && crateDir !== PY_CRATE_DIR;
    if (isBrainCrate && stats.hasCrateRoot && !stats.hasForbidUnsafe) {
      violations.push(
        `Core brain crate '${crateDir}' must declare \`#![forbid(unsafe_code)]\` in its crate root (\`src/lib.rs\` or \`src/main.rs\`).`,
      );
    }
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
import base64
import json
import math
import struct
import sys
import torch
import torch.nn as nn
import torch.nn.functional as F
import torch.distributions as dist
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
    ein = torch.einsum("bij,bjk->bik", det_tensor([2, 3, 4], scale=0.5), det_tensor([2, 4, 2], scale=0.5))
    return {"arith": pack(c), "transcendental": pack(d), "where_out": pack(w), "einsum": pack(ein)}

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
    mat = raw + 1.5 * torch.eye(4)
    q, r = torch.linalg.qr(mat)
    s = torch.linalg.svdvals(mat)
    det = torch.linalg.det(spd).reshape(1)
    inv = torch.linalg.inv(spd)
    return {
        "cholesky": pack(chol),
        "solve": pack(sol),
        "qr_recon": pack(q @ r),
        "qr_ortho": pack(q.T @ q),
        "qr_lower_zero": pack(torch.tril(r, diagonal=-1)),
        "svdvals": pack(s),
        "det": pack(det),
        "inv_check": pack(spd @ inv),
    }

def run_conv2d_and_pooling():
    x = det_tensor([2, 4, 8, 8], scale=0.8).requires_grad_(True)
    w1 = det_tensor([4, 4, 3, 3], scale=0.35).requires_grad_(True)
    b1 = det_tensor([4], scale=0.2).requires_grad_(True)
    y1 = F.conv2d(x, w1, b1, stride=1, padding=1)
    # Grouped + strided + dilated conv2d
    w2 = det_tensor([4, 2, 3, 3], scale=0.3).requires_grad_(True)
    b2 = det_tensor([4], scale=0.1).requires_grad_(True)
    y2 = F.conv2d(y1, w2, b2, stride=2, padding=2, dilation=2, groups=2)
    p_max = F.max_pool2d(y1, kernel_size=2, stride=2)
    p_avg = F.avg_pool2d(y1, kernel_size=2, stride=2)
    p_adapt = F.adaptive_avg_pool2d(y2, output_size=(2, 2))
    loss = p_max.pow(2).mean() + p_avg.mean() + p_adapt.pow(2).mean()
    loss.backward()
    return {
        "conv_basic": pack(y1),
        "conv_grouped_dilated": pack(y2),
        "max_pool": pack(p_max),
        "avg_pool": pack(p_avg),
        "adaptive_avg_pool": pack(p_adapt),
        "x_grad": pack(x.grad),
        "w1_grad": pack(w1.grad),
        "w2_grad": pack(w2.grad),
    }

def run_autograd_dag_and_versioning():
    x = det_tensor([3, 4], scale=0.7).requires_grad_(True)
    y = det_tensor([3, 4], scale=0.5, offset=0.3).requires_grad_(True)
    h1 = (x * y).sin()
    h2 = (x + 2.0 * y).tanh()
    # Verify detach stops gradient flow along the detached branch.
    detached_term = (x.detach() * y).sum()
    with torch.no_grad():
        nograd_val = (x + y) * 0.5
    out = (h1 * h2 + x.pow(2)).sum() + detached_term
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
        "nograd_requires_grad": bool(nograd_val.requires_grad),
        "inplace_version_error": version_error_caught,
    }

def run_nn_norms_and_activations():
    emb_w = det_tensor([10, 6], scale=0.5).requires_grad_(True)
    ids = torch.tensor([[0, 3, 7, 2], [9, 1, 4, 5]], dtype=torch.long)
    x = F.embedding(ids, emb_w)
    ln_w = det_tensor([6], scale=0.2, offset=1.0).requires_grad_(True)
    ln_b = det_tensor([6], scale=0.1).requires_grad_(True)
    ln_out = F.layer_norm(x, [6], ln_w, ln_b, eps=1e-5)
    rms_w = det_tensor([6], scale=0.15, offset=1.0).requires_grad_(True)
    rms_out = F.rms_norm(x, [6], rms_w, eps=1e-5)
    # BatchNorm2d in training mode
    bn_in = det_tensor([2, 3, 4, 4], scale=0.8).requires_grad_(True)
    bn_w = det_tensor([3], scale=0.2, offset=1.0).requires_grad_(True)
    bn_b = det_tensor([3], scale=0.1).requires_grad_(True)
    bn_rm = torch.zeros(3)
    bn_rv = torch.ones(3)
    bn_out = F.batch_norm(bn_in, bn_rm, bn_rv, bn_w, bn_b, training=True, momentum=0.1, eps=1e-5)
    act = F.gelu(ln_out) + F.silu(rms_out)
    logits = act.mean(dim=1)
    targets = torch.tensor([1, 4], dtype=torch.long)
    loss = F.cross_entropy(logits, targets) + bn_out.pow(2).mean()
    loss.backward()
    return {
        "layer_norm": pack(ln_out),
        "rms_norm": pack(rms_out),
        "batch_norm": pack(bn_out),
        "bn_running_mean": pack(bn_rm),
        "loss": pack(loss.reshape(1)),
        "emb_w_grad": pack(emb_w.grad),
        "ln_w_grad": pack(ln_w.grad),
        "bn_in_grad": pack(bn_in.grad),
    }

def run_attention_and_transformer_block():
    q = det_tensor([2, 2, 4, 8], scale=0.5).requires_grad_(True)
    k = det_tensor([2, 2, 4, 8], scale=0.5, offset=0.1).requires_grad_(True)
    v = det_tensor([2, 2, 4, 8], scale=0.5, offset=-0.1).requires_grad_(True)
    sdpa_out = F.scaled_dot_product_attention(q, k, v, is_causal=True)
    # Deterministic TransformerEncoderLayer (d_model=8, nhead=2, dim_feedforward=16, dropout=0)
    layer = nn.TransformerEncoderLayer(d_model=8, nhead=2, dim_feedforward=16, dropout=0.0, batch_first=True)
    with torch.no_grad():
        for idx, p in enumerate(layer.parameters()):
            p.copy_(det_tensor(list(p.shape), scale=0.25, offset=0.02 * (idx % 3)))
    seq = det_tensor([2, 4, 8], scale=0.6).requires_grad_(True)
    enc_out = layer(seq)
    loss = sdpa_out.pow(2).mean() + enc_out.pow(2).mean()
    loss.backward()
    return {
        "sdpa_out": pack(sdpa_out),
        "enc_out": pack(enc_out),
        "q_grad": pack(q.grad),
        "seq_grad": pack(seq.grad),
    }

def run_optim_mlp_training_loop():
    x = det_tensor([8, 4], scale=0.8)
    y = det_tensor([8, 2], scale=0.5, offset=0.1)

    def train_with(opt_kind):
        w1 = nn.Parameter(det_tensor([6, 4], scale=0.4))
        b1 = nn.Parameter(det_tensor([6], scale=0.1))
        w2 = nn.Parameter(det_tensor([2, 6], scale=0.4, offset=0.05))
        b2 = nn.Parameter(det_tensor([2], scale=0.1))
        if opt_kind == "adamw":
            opt = torch.optim.AdamW([w1, b1, w2, b2], lr=0.05, betas=(0.9, 0.999), eps=1e-8, weight_decay=0.01)
        else:
            opt = torch.optim.SGD([w1, b1, w2, b2], lr=0.05, momentum=0.9, weight_decay=0.005)
        losses = []
        for _ in range(10):
            opt.zero_grad()
            h = F.relu(F.linear(x, w1, b1))
            pred = F.linear(h, w2, b2)
            loss = F.mse_loss(pred, y)
            loss.backward()
            opt.step()
            losses.append(round(float(loss.item()), 10))
        return losses, w1, w2

    adamw_losses, adamw_w1, adamw_w2 = train_with("adamw")
    sgd_losses, sgd_w1, sgd_w2 = train_with("sgd")
    return {
        "adamw_losses": {"shape": [len(adamw_losses)], "strides": [1], "data": adamw_losses},
        "adamw_final_w1": pack(adamw_w1),
        "adamw_final_w2": pack(adamw_w2),
        "sgd_losses": {"shape": [len(sgd_losses)], "strides": [1], "data": sgd_losses},
        "sgd_final_w1": pack(sgd_w1),
        "sgd_final_w2": pack(sgd_w2),
    }

def encode_safetensors_f32(state_dict):
    # Pure-Python canonical SafeTensors v1 binary encoder (little-endian u64 header len + JSON + raw f32 bytes).
    header = {}
    payload = bytearray()
    for key in sorted(state_dict.keys()):
        t = state_dict[key].detach().to(dtype=torch.float32).contiguous()
        raw = struct.pack("<" + "f" * t.numel(), *t.reshape(-1).tolist())
        start = len(payload)
        payload.extend(raw)
        header[key] = {"dtype": "F32", "shape": list(t.shape), "data_offsets": [start, len(payload)]}
    header_bytes = json.dumps(header, separators=(",", ":"), sort_keys=True).encode("utf-8")
    return struct.pack("<Q", len(header_bytes)) + header_bytes + bytes(payload)

def decode_safetensors_f32(blob):
    (header_len,) = struct.unpack("<Q", blob[:8])
    header = json.loads(blob[8:8 + header_len].decode("utf-8"))
    data_start = 8 + header_len
    out = {}
    for key, meta in header.items():
        s, e = meta["data_offsets"]
        raw = blob[data_start + s:data_start + e]
        vals = struct.unpack("<" + "f" * ((e - s) // 4), raw)
        out[key] = torch.tensor(vals, dtype=torch.float32).reshape(meta["shape"])
    return out

def run_dataloader_and_serialization():
    xs = det_tensor([10, 3], scale=1.0)
    ys = det_tensor([10, 1], scale=0.5, offset=0.2)
    loader = DataLoader(TensorDataset(xs, ys), batch_size=4, shuffle=False)
    batch_sums = []
    for bx, by in loader:
        batch_sums.append(round(float((bx.sum() + by.sum()).item()), 10))
    state = {"fc.weight": det_tensor([2, 3], scale=0.5), "fc.bias": det_tensor([2], scale=0.1)}
    blob = encode_safetensors_f32(state)
    restored = decode_safetensors_f32(blob)
    return {
        "batch_count": len(batch_sums),
        "batch_sums": {"shape": [len(batch_sums)], "strides": [1], "data": batch_sums},
        "safetensors_blob_b64": base64.b64encode(blob).decode("ascii"),
        "restored_weight": pack(restored["fc.weight"]),
        "restored_bias": pack(restored["fc.bias"]),
    }

def run_fft_special_and_signal_windows():
    sig = det_tensor([2, 8], scale=1.2)
    spec = torch.fft.rfft(sig, dim=-1)
    recon = torch.fft.irfft(spec, n=8, dim=-1)
    x_pos = det_tensor([6], scale=0.8, offset=1.5)
    return {
        "rfft_real": pack(spec.real),
        "rfft_imag": pack(spec.imag),
        "irfft_recon": pack(recon),
        "erf": pack(torch.special.erf(sig[0])),
        "erfc": pack(torch.special.erfc(sig[0])),
        "lgamma": pack(torch.special.gammaln(x_pos)),
        "digamma": pack(torch.special.digamma(x_pos)),
        "i0": pack(torch.special.i0(sig[0])),
        "hann": pack(torch.signal.windows.hann(8, sym=False)),
        "hamming": pack(torch.signal.windows.hamming(8, sym=False)),
    }

def run_distributions_and_kl():
    loc1 = det_tensor([4], scale=0.5).requires_grad_(True)
    scale1 = (det_tensor([4], scale=0.2, offset=1.2).abs() + 0.1).requires_grad_(True)
    n1 = dist.Normal(loc1, scale1)
    n2 = dist.Normal(torch.zeros(4), torch.ones(4))
    sample_pt = det_tensor([4], scale=0.7, offset=0.1)
    lp = n1.log_prob(sample_pt)
    kl = dist.kl_divergence(n1, n2)
    (lp.sum() + kl.sum()).backward()
    cat = dist.Categorical(logits=det_tensor([3, 5], scale=0.9))
    beta = dist.Beta(det_tensor([3], scale=0.3, offset=1.5), det_tensor([3], scale=0.3, offset=2.0))
    return {
        "normal_log_prob": pack(lp),
        "normal_kl": pack(kl),
        "normal_entropy": pack(n1.entropy()),
        "loc1_grad": pack(loc1.grad),
        "scale1_grad": pack(scale1.grad),
        "cat_entropy": pack(cat.entropy()),
        "beta_log_prob": pack(beta.log_prob(torch.tensor([0.2, 0.5, 0.8]))),
    }

def run_sparse_and_nested_tensors():
    indices = torch.tensor([[0, 1, 1, 2, 0], [1, 0, 2, 1, 1]], dtype=torch.long)
    values = torch.tensor([1.5, -2.0, 0.5, 3.0, 0.25], dtype=torch.float32)
    coo = torch.sparse_coo_tensor(indices, values, size=(3, 3)).coalesce()
    csr = coo.to_sparse_csr()
    dense = det_tensor([3, 4], scale=0.8)
    spmm = torch.sparse.mm(coo, dense)
    csr_mm = torch.matmul(csr, dense)
    nt = torch.nested.nested_tensor([det_tensor([2, 3], scale=0.5), det_tensor([4, 3], scale=0.5)])
    nt_scaled = (nt * 2.0 + 0.5)
    return {
        "coo_dense": pack(coo.to_dense()),
        "spmm": pack(spmm),
        "csr_mm": pack(csr_mm),
        "nested_item0": pack(nt_scaled[0]),
        "nested_item1": pack(nt_scaled[1]),
    }

def run_amp_and_functional_autograd():
    # AMP autocast on CPU (bfloat16) + GradScaler step
    a = det_tensor([4, 4], scale=0.6)
    b = det_tensor([4, 4], scale=0.6, offset=0.1)
    with torch.amp.autocast(device_type="cpu", dtype=torch.bfloat16):
        amp_mm = a @ b
    scaler = torch.amp.GradScaler("cpu", init_scale=1024.0, growth_factor=2.0, backoff_factor=0.5, growth_interval=2)
    scaled_loss = scaler.scale(amp_mm.float().sum())
    # Functional autograd: vmap + jacrev + jvp
    def f(v):
        return (v.pow(2) + v.sin()).sum()
    batch_v = det_tensor([3, 4], scale=0.6)
    vmap_grads = torch.func.vmap(torch.func.grad(f))(batch_v)
    jac = torch.func.jacrev(lambda v: v.pow(2) + 0.5 * v.cos())(batch_v[0])
    primal, tangent = torch.func.jvp(f, (batch_v[0],), (torch.ones(4),))
    return {
        "amp_mm": pack(amp_mm.float()),
        "scaled_loss": pack(scaled_loss.reshape(1)),
        "vmap_grads": pack(vmap_grads),
        "jacrev": pack(jac),
        "jvp_primal": pack(primal.reshape(1)),
        "jvp_tangent": pack(tangent.reshape(1)),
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
    "fft-special-and-signal-windows": run_fft_special_and_signal_windows,
    "distributions-and-kl": run_distributions_and_kl,
    "sparse-and-nested-tensors": run_sparse_and_nested_tensors,
    "amp-and-functional-autograd": run_amp_and_functional_autograd,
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

function resolveOraclePython(opts) {
  if (opts.pythonBin) return opts.pythonBin;
  const localVenvPy = join(resolve(opts.sourceDir), '.lore-compdb', 'oracle-venv', 'bin', 'python');
  if (existsSync(localVenvPy)) return localVenvPy;
  return 'python3';
}

async function runCapture(opts) {
  const scenarios = selectScenarios(opts);
  await mkdir(opts.oracleDir, { recursive: true });
  const pythonBin = resolveOraclePython(opts);
  // Run from `opts.oracleDir` with `-I` (isolated mode) so Python never prepends
  // the unbuilt `pytorch/pytorch` source checkout to `sys.path` and shadows the
  // installed PyTorch wheel.
  const res = runCmd(pythonBin, ['-I', '-', ...scenarios], opts.oracleDir, PYTORCH_ORACLE_CAPTURE_PY);
  if (res.status !== 0) {
    throw new Error(
      `Upstream PyTorch capture failed using '${pythonBin}' (exit ${res.status}):\n${res.stderr || res.stdout}`,
    );
  }
  const parsed = JSON.parse(res.stdout);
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

/**
 * Structurally validate a base64-encoded SafeTensors v1 binary buffer against
 * expected tensors (`restored_weight` / `restored_bias`), permitting any valid
 * JSON key order and optional 8-byte `0x20` header alignment padding.
 */
function validateSafeTensorsBase64(path, actualB64, expectedParent, tol, mismatches) {
  if (typeof actualB64 !== 'string' || actualB64.length === 0) {
    mismatches.push(`${path}: expected non-empty base64 SafeTensors v1 blob`);
    return;
  }
  const buf = Buffer.from(actualB64, 'base64');
  if (buf.length < 8) {
    mismatches.push(`${path}: SafeTensors buffer too short (${buf.length} bytes)`);
    return;
  }
  const headerLenBig = buf.readBigUInt64LE(0);
  const headerLen = Number(headerLenBig);
  if (!Number.isSafeInteger(headerLen) || headerLen === 0 || 8 + headerLen > buf.length) {
    mismatches.push(`${path}: invalid SafeTensors header length ${headerLenBig}`);
    return;
  }
  let header;
  try {
    header = JSON.parse(buf.subarray(8, 8 + headerLen).toString('utf8'));
  } catch (err) {
    mismatches.push(`${path}: invalid SafeTensors JSON header: ${err.message}`);
    return;
  }
  const dataStart = 8 + headerLen;
  const payloadLen = buf.length - dataStart;
  const expectedTensors = [
    { key: 'fc.weight', expected: expectedParent?.restored_weight },
    { key: 'fc.bias', expected: expectedParent?.restored_bias },
  ];
  for (const { key, expected } of expectedTensors) {
    if (!expected) continue;
    const meta = header[key];
    if (!meta || typeof meta !== 'object') {
      mismatches.push(`${path}: SafeTensors header missing tensor '${key}'`);
      continue;
    }
    if (meta.dtype !== 'F32') {
      mismatches.push(`${path}['${key}'].dtype: expected 'F32', got '${meta.dtype}'`);
      continue;
    }
    if (JSON.stringify(meta.shape) !== JSON.stringify(expected.shape)) {
      mismatches.push(`${path}['${key}'].shape: expected ${JSON.stringify(expected.shape)}, got ${JSON.stringify(meta.shape)}`);
      continue;
    }
    const offsets = meta.data_offsets;
    if (!Array.isArray(offsets) || offsets.length !== 2 || offsets[0] < 0 || offsets[1] > payloadLen || offsets[1] < offsets[0]) {
      mismatches.push(`${path}['${key}'].data_offsets: out of bounds ${JSON.stringify(offsets)} (payload=${payloadLen})`);
      continue;
    }
    const byteCount = offsets[1] - offsets[0];
    if (byteCount !== expected.data.length * 4) {
      mismatches.push(`${path}['${key}'].byteCount: expected ${expected.data.length * 4}, got ${byteCount}`);
      continue;
    }
    const decoded = [];
    for (let i = 0; i < expected.data.length; i++) {
      decoded.push(buf.readFloatLE(dataStart + offsets[0] + i * 4));
    }
    compareScenarioValue(
      `${path}['${key}']`,
      { shape: expected.shape, strides: expected.strides, data: expected.data },
      { shape: meta.shape, strides: expected.strides, data: decoded },
      tol,
      mismatches,
    );
  }
}

function compareScenarioValue(path, expected, actual, tol, mismatches, expectedParent = null) {
  if (path.endsWith('.safetensors_blob_b64')) {
    validateSafeTensorsBase64(path, actual, expectedParent, tol, mismatches);
    return;
  }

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
    if (tol.checkStrides && Array.isArray(expected.strides)) {
      if (!Array.isArray(actual.strides) || JSON.stringify(expected.strides) !== JSON.stringify(actual.strides)) {
        mismatches.push(
          `${path}.strides: expected ${JSON.stringify(expected.strides)}, got ${JSON.stringify(actual.strides)} (view must preserve zero-copy PyTorch strides)`,
        );
        return;
      }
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
      compareScenarioValue(`${path}.${key}`, expected[key], actual[key], tol, mismatches, expected);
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
  const offlineArgs = process.env.PYTORCH_ORACLE_ONLINE === '1' ? [] : ['--offline'];

  console.log('[pytorch-oracle] Building Rust `torch-oracle` binary...');
  const buildRes = runCmd('cargo', ['build', ...offlineArgs, '--bin', 'torch-oracle'], resolvedTarget);
  if (buildRes.status !== 0) {
    throw new Error(`cargo build --bin torch-oracle failed:\n${buildRes.stderr || buildRes.stdout}`);
  }

  const binName = process.platform === 'win32' ? 'torch-oracle.exe' : 'torch-oracle';
  const cargoTargetDir = process.env.CARGO_TARGET_DIR
    ? resolve(resolvedTarget, process.env.CARGO_TARGET_DIR)
    : join(resolvedTarget, 'target');
  const oracleBin = join(cargoTargetDir, 'debug', binName);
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
    const pyBuild = runCmd('cargo', ['build', ...offlineArgs, '-p', 'torch-py'], resolvedTarget);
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
