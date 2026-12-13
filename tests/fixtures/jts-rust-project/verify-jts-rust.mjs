#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and Java<->Rust differential
 * oracle harness for the JTS Topology Suite (Java -> Rust) migration.
 *
 * Modes:
 *   --policy        Deterministically enforce 100% safe-Rust workspace (zero unsafe,
 *                   zero GEOS/GDAL/JNI FFI wrappers, BSD-3 LICENSE, `jts-xml-runner` binary)
 *   --capture       Execute upstream Java JTS XMLTestRunner across the official
 *                   `modules/tests/src/test/resources/testxml/{general,validate,robust}`
 *                   suites and write `reference-baseline.json` into AAMF_ORACLE_DIR
 *   --differential  Build Rust `jts-xml-runner`, execute every reference-passing XML
 *                   conformance file, and require 100% pass parity
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const PROHIBITED_CRATES = new Set([
  'geos',
  'geos-sys',
  'gdal',
  'gdal-sys',
  'jni',
  'j4rs',
  'bindgen',
  'cc',
  'cmake',
  'pkg-config',
]);

const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.jts-oracle-work']);
const XML_SUITES = ['general', 'validate', 'robust'];

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'jts-src', 'jts'),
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
        'Usage: verify-jts-rust.mjs [--policy] [--capture] [--differential] ' +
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

  let hasRunnerBin = false;
  for (const cargoPath of cargoFiles) {
    const rel = relative(targetDir, cargoPath).replaceAll('\\', '/');
    const content = await readFile(cargoPath, 'utf8');
    if (/name\s*=\s*["']jts-xml-runner["']/.test(content)) hasRunnerBin = true;
    for (const crate of PROHIBITED_CRATES) {
      const depRe = new RegExp(`(^|\\n)\\s*${crate.replace(/[-/]/g, '\\$&')}\\s*=`, 'm');
      if (depRe.test(content)) {
        violations.push(`${rel}: prohibited dependency "${crate}"`);
      }
    }
  }

  if (!hasRunnerBin && !existsSync(join(targetDir, 'crates', 'jts-xml-runner'))) {
    violations.push('Missing `jts-xml-runner` CLI binary target in Cargo workspace');
  }
  if (!existsSync(join(targetDir, 'LICENSE')) && !existsSync(join(targetDir, 'LICENSE_EDLv1.txt'))) {
    violations.push('Missing retained upstream EDL-1.0 (BSD-3-Clause) license file (`LICENSE`)');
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
    console.error(`JTS policy check FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 50)) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(`JTS policy check PASSED (${cargoFiles.length} Cargo.toml, ${rsFiles.length} .rs files verified).`);
}

async function discoverXmlSuites(sourceDir) {
  const xmlRoot = join(sourceDir, 'modules', 'tests', 'src', 'test', 'resources', 'testxml');
  if (!existsSync(xmlRoot)) {
    throw new Error(`JTS testxml directory not found at ${xmlRoot}`);
  }
  const files = [];
  for (const suite of XML_SUITES) {
    const suiteDir = join(xmlRoot, suite);
    const suiteFiles = (await walkFiles(suiteDir, (name) => name.endsWith('.xml'))).sort((a, b) => a.localeCompare(b));
    for (const f of suiteFiles) {
      files.push({
        id: relative(xmlRoot, f).replaceAll('\\', '/'),
        file: f,
      });
    }
  }
  return files;
}

async function loadJavaClasspath(sourceDir) {
  const cpFile = join(sourceDir, '.lore-compdb', 'jts-oracle-classpath.txt');
  if (!existsSync(cpFile)) {
    throw new Error(`JTS oracle classpath not found at ${cpFile}; run prepare-jts-source.mjs first`);
  }
  return (await readFile(cpFile, 'utf8')).trim();
}

async function runCapture(sourceDir, oracleDir) {
  const classpath = await loadJavaClasspath(sourceDir);
  const xmlFiles = await discoverXmlSuites(sourceDir);
  await mkdir(oracleDir, { recursive: true });

  const results = {};
  let passedCount = 0;

  for (const item of xmlFiles) {
    const res = runCmd(
      'java',
      ['-cp', classpath, 'org.locationtech.jtstest.testrunner.JTSTestRunnerCmd', '-files', item.file],
      sourceDir,
    );
    const combined = `${res.stdout}\n${res.stderr}`;
    const passed = res.status === 0 && !/\b(?:Failures|Exceptions):\s*[1-9]/.test(combined);
    if (passed) passedCount++;
    results[item.id] = {
      file: item.file,
      passed,
      exitCode: res.status ?? 1,
    };
  }

  const baselinePath = join(oracleDir, 'reference-baseline.json');
  await writeFile(baselinePath, `${JSON.stringify({
    capturedAt: new Date().toISOString(),
    totalXmlFiles: xmlFiles.length,
    referencePassedCount: passedCount,
    results,
  }, null, 2)}\n`);
  console.log(`Captured JTS reference baseline (${passedCount}/${xmlFiles.length} XML suites passed) -> ${baselinePath}`);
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
    throw new Error('Failed to build Rust workspace during JTS differential verification');
  }

  const rustRunner = join(targetDir, 'target', 'release', 'jts-xml-runner');
  if (!existsSync(rustRunner)) {
    throw new Error(`Rust jts-xml-runner binary not found at ${rustRunner}`);
  }

  const failures = [];
  let checked = 0;

  for (const [id, ref] of Object.entries(baseline.results)) {
    if (!ref.passed) continue;
    checked++;
    const res = runCmd(rustRunner, ['--file', ref.file], targetDir);
    if (res.status !== 0) {
      failures.push(`${id}: jts-xml-runner failed (exit ${res.status}): ${(res.stderr || res.stdout).trim().slice(0, 300)}`);
    }
  }

  if (failures.length > 0) {
    console.error(`JTS differential oracle FAILED (${failures.length}/${checked} XML suite(s) failed):`);
    for (const f of failures.slice(0, 50)) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`JTS differential oracle PASSED (${checked}/${checked} reference-passing XML suites matched).`);
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicyCheck(opts.targetDir);
if (opts.capture) await runCapture(opts.sourceDir, opts.oracleDir);
if (opts.differential) await runDifferential(opts.sourceDir, opts.targetDir, opts.oracleDir);
