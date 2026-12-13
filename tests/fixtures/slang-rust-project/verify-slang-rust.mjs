#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and C++<->Rust differential
 * oracle harness for the Slang (IEEE 1800-2023 SystemVerilog) to Rust migration.
 *
 * Modes:
 *   --policy        Deterministically enforce 100% safe-Rust workspace (zero unsafe,
 *                   zero FFI/Wasmtime wrappers, MIT LICENSE, `slang` CLI target)
 *   --capture       Run reference C++ `slang --ast-json` over upstream regression
 *                   SystemVerilog fixtures and built-in SV2023 elaboration tests,
 *                   writing `reference-baseline.json` into AAMF_ORACLE_DIR
 *   --differential  Build Rust `slang`, run the identical inputs, and require exact
 *                   exit-code and normalized JSON AST parity against C++ Slang
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const PROHIBITED_CRATES = new Set([
  'slang-rs',
  'sv-lang',
  'sv-lang-sys',
  'sv-lang-wasm',
  'bindgen',
  'cc',
  'cmake',
  'pkg-config',
]);

const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.slang-oracle-work']);

// Built-in IEEE 1800-2023 smoke/elaboration corpus supplementing tests/regression/*.sv.
const BUILTIN_SV_CASES = [
  {
    id: 'builtin-param-generate',
    source: [
      'module adder #(parameter int W = 8) (input logic [W-1:0] a, b, output logic [W:0] sum);',
      '  assign sum = a + b;',
      'endmodule',
      'module top;',
      '  logic [15:0] x, y;',
      '  logic [16:0] s;',
      '  for (genvar i = 0; i < 2; i++) begin : g',
      '    localparam int WIDTH = (i + 1) * 8;',
      '    logic [WIDTH-1:0] a_i, b_i;',
      '    logic [WIDTH:0] s_i;',
      '    adder #(.W(WIDTH)) u_add (.a(a_i), .b(b_i), .sum(s_i));',
      '  end',
      'endmodule',
    ].join('\n'),
  },
  {
    id: 'builtin-package-struct-enum',
    source: [
      'package alu_pkg;',
      '  typedef enum logic [1:0] { OP_ADD = 2\'d0, OP_SUB = 2\'d1, OP_AND = 2\'d2, OP_OR = 2\'d3 } op_e;',
      '  typedef struct packed { op_e op; logic [7:0] lhs; logic [7:0] rhs; } req_t;',
      '  function automatic logic [7:0] eval(input req_t r);',
      '    case (r.op)',
      '      OP_ADD: return r.lhs + r.rhs;',
      '      OP_SUB: return r.lhs - r.rhs;',
      '      OP_AND: return r.lhs & r.rhs;',
      '      default: return r.lhs | r.rhs;',
      '    endcase',
      '  endfunction',
      'endpackage',
      'module top;',
      '  import alu_pkg::*;',
      '  localparam req_t R = \'{op: OP_ADD, lhs: 8\'d17, rhs: 8\'d25};',
      '  localparam logic [7:0] OUT = eval(R);',
      'endmodule',
    ].join('\n'),
  },
  {
    id: 'builtin-interface-modport',
    source: [
      'interface bus_if #(parameter int DW = 32);',
      '  logic valid, ready;',
      '  logic [DW-1:0] data;',
      '  modport master (output valid, data, input ready);',
      '  modport slave (input valid, data, output ready);',
      'endinterface',
      'module consumer (bus_if.slave s);',
      '  assign s.ready = s.valid;',
      'endmodule',
      'module top;',
      '  bus_if #(.DW(16)) b();',
      '  consumer u_c (.s(b.slave));',
      'endmodule',
    ].join('\n'),
  },
  {
    id: 'builtin-type-error-diagnostic',
    source: [
      'module bad;',
      '  int x = undefined_symbol_xyz;',
      'endmodule',
    ].join('\n'),
  },
];

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'slang-src', 'slang'),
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
        'Usage: verify-slang-rust.mjs [--policy] [--capture] [--differential] ' +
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

function stripRustCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/r#*"[\s\S]*?"#*/g, '""')
    .replace(/"(?:\\.|[^"\\])*"/g, '""');
}

async function runPolicyCheck(targetDir) {
  const violations = [];
  const cargoFiles = await walkFiles(targetDir, (name) => name === 'Cargo.toml');
  if (cargoFiles.length === 0) {
    throw new Error(`No Cargo.toml found under target workspace: ${targetDir}`);
  }

  let hasSlangBin = false;
  for (const cargoPath of cargoFiles) {
    const rel = relative(targetDir, cargoPath).replaceAll('\\', '/');
    const content = await readFile(cargoPath, 'utf8');
    if (/name\s*=\s*["']slang["']/.test(content)) hasSlangBin = true;
    for (const crate of PROHIBITED_CRATES) {
      const depRe = new RegExp(`(^|\\n)\\s*${crate.replace(/[-/]/g, '\\$&')}\\s*=`, 'm');
      if (depRe.test(content)) {
        violations.push(`${rel}: prohibited dependency "${crate}"`);
      }
    }
  }

  if (!hasSlangBin && !existsSync(join(targetDir, 'crates', 'slang-cli'))) {
    violations.push('Missing `slang` CLI binary target in Cargo workspace');
  }
  if (!existsSync(join(targetDir, 'LICENSE'))) {
    violations.push('Missing retained upstream MIT license file `LICENSE`');
  }

  const rsFiles = await walkFiles(targetDir, (name) => name.endsWith('.rs'));
  for (const rsPath of rsFiles) {
    const rel = relative(targetDir, rsPath).replaceAll('\\', '/');
    const raw = await readFile(rsPath, 'utf8');
    const stripped = stripRustCommentsAndStrings(raw);
    if (/\bunsafe\b/.test(stripped)) {
      violations.push(`${rel}: prohibited \`unsafe\` block or declaration`);
    }
    if (/\*(?:const|mut)\b/.test(stripped)) {
      violations.push(`${rel}: prohibited raw pointer`);
    }
    if (/\bextern\s+"C(?:-unwind)?"/.test(raw)) {
      violations.push(`${rel}: prohibited extern "C" declaration`);
    }
    if (/#\[\s*link\s*\(/.test(raw)) {
      violations.push(`${rel}: prohibited #[link(...)] FFI attribute`);
    }
  }

  if (violations.length > 0) {
    console.error(`Slang policy check FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 50)) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(`Slang policy check PASSED (${cargoFiles.length} Cargo.toml, ${rsFiles.length} .rs files verified).`);
}

function findReferenceSlang(sourceDir) {
  const candidates = [
    join(sourceDir, '.lore-compdb', 'bin', 'slang'),
    join(sourceDir, '.lore-compdb', 'tools', 'driver', 'slang'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Reference C++ slang binary not found under ${sourceDir}/.lore-compdb; run prepare-slang-source.mjs first`);
}

function normalizeAstJson(value) {
  if (Array.isArray(value)) return value.map(normalizeAstJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      // Strip volatile pointer addresses (`addr`) emitted by C++ Slang's JSON serializer.
      if (key === 'addr') continue;
      out[key] = normalizeAstJson(value[key]);
    }
    return out;
  }
  return value;
}

async function collectCases(sourceDir, workDir) {
  const cases = [];
  const builtinDir = join(workDir, 'builtin');
  await mkdir(builtinDir, { recursive: true });
  for (const spec of BUILTIN_SV_CASES) {
    const file = join(builtinDir, `${spec.id}.sv`);
    await writeFile(file, `${spec.source}\n`);
    cases.push({ id: spec.id, file });
  }

  const allSv = join(sourceDir, 'tests', 'regression', 'all.sv');
  if (existsSync(allSv)) {
    cases.push({ id: 'regression-all.sv', file: allSv });
  }

  const astRegDir = join(sourceDir, 'tests', 'regression', 'ast');
  const regFiles = (await walkFiles(astRegDir, (name) => /\.(?:sv|v)$/.test(name))).sort((a, b) => a.localeCompare(b));
  for (const file of regFiles) {
    cases.push({
      id: `regression-${relative(join(sourceDir, 'tests', 'regression'), file).replaceAll('\\', '/')}`,
      file,
    });
  }
  return cases;
}

function runSlangCase(slangBin, file, cwd) {
  const res = runCmd(slangBin, ['--ast-json', '-', '--quiet', file], cwd);
  let astHash = null;
  if (res.status === 0 && res.stdout.trim().length > 0) {
    const parsed = JSON.parse(res.stdout);
    const canonical = JSON.stringify(normalizeAstJson(parsed));
    astHash = createHash('sha256').update(canonical).digest('hex');
  }
  return {
    exitCode: res.status ?? 1,
    astHash,
    hasDiagnostics: res.stderr.trim().length > 0,
  };
}

async function runCapture(sourceDir, oracleDir) {
  const refSlang = findReferenceSlang(sourceDir);
  await mkdir(oracleDir, { recursive: true });
  const workDir = join(oracleDir, 'capture-work');
  const cases = await collectCases(sourceDir, workDir);

  const results = {};
  for (const item of cases) {
    results[item.id] = {
      file: item.file,
      ...runSlangCase(refSlang, item.file, workDir),
    };
  }

  const baselinePath = join(oracleDir, 'reference-baseline.json');
  await writeFile(baselinePath, `${JSON.stringify({
    capturedAt: new Date().toISOString(),
    referenceSlang: refSlang,
    caseCount: cases.length,
    results,
  }, null, 2)}\n`);
  console.log(`Captured Slang reference baseline (${cases.length} SV case(s)) -> ${baselinePath}`);
}

async function runDifferential(sourceDir, targetDir, oracleDir) {
  const baselinePath = join(oracleDir, 'reference-baseline.json');
  if (!existsSync(baselinePath)) {
    throw new Error(`Reference baseline not found at ${baselinePath}; run --capture first`);
  }
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));

  const buildRes = runCmd('cargo', ['build', '--workspace', '--release'], targetDir);
  if (buildRes.status !== 0) {
    console.error(buildRes.stdout);
    console.error(buildRes.stderr);
    throw new Error('Failed to build Rust workspace during Slang differential verification');
  }

  const rustSlang = join(targetDir, 'target', 'release', 'slang');
  if (!existsSync(rustSlang)) {
    throw new Error(`Rust slang binary not found at ${rustSlang}`);
  }

  const workDir = join(oracleDir, 'diff-work');
  await mkdir(workDir, { recursive: true });
  const failures = [];

  for (const [id, ref] of Object.entries(baseline.results)) {
    const actual = runSlangCase(rustSlang, ref.file, workDir);
    if (actual.exitCode !== ref.exitCode) {
      failures.push(`${id}: exit code mismatch (ref=${ref.exitCode}, rust=${actual.exitCode})`);
      continue;
    }
    if (ref.astHash && actual.astHash !== ref.astHash) {
      failures.push(`${id}: normalized JSON AST mismatch (ref=${ref.astHash}, rust=${actual.astHash})`);
    }
  }

  if (failures.length > 0) {
    console.error(`Slang differential oracle FAILED (${failures.length} failure(s)):`);
    for (const f of failures.slice(0, 50)) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`Slang differential oracle PASSED (${Object.keys(baseline.results).length} SV case(s) matched).`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicyCheck(opts.targetDir);
if (opts.capture) await runCapture(opts.sourceDir, opts.oracleDir);
if (opts.differential) await runDifferential(opts.sourceDir, opts.targetDir, opts.oracleDir);
