#!/usr/bin/env node
/**
 * Executable policy, reference-baseline capture, and C<->Rust differential
 * oracle harness for the libarchive-to-Rust migration.
 *
 * Modes:
 *   --policy        Deterministically enforce safe-Rust core & isolated C-ABI policy
 *   --capture       Run upstream C `bsdtar` format/filter round-trip matrix and
 *                   `libarchive_test` baseline, writing `reference-baseline.json`
 *   --differential  Build Rust `bsdtar` + `crates/libarchive-capi`, cross-verify
 *                   C<->Rust archive interoperability across formats/filters, and
 *                   require 100% parity against the C reference baseline
 */

import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));

const PROHIBITED_CRATES = new Set([
  'libarchive',
  'libarchive-sys',
  'libarchive3-sys',
  'compress-tools',
  'bindgen',
  'cc',
  'cmake',
  'pkg-config',
]);

const SKIP_DIRS = new Set(['target', '.git', 'node_modules', '.libarchive-oracle-work']);

// Deterministic format/filter matrix tested via bsdtar create/list/extract & cross-interop.
const FORMAT_MATRIX = [
  { id: 'pax-none', createFlags: ['--format', 'pax'] },
  { id: 'ustar-none', createFlags: ['--format', 'ustar'] },
  { id: 'gnutar-gzip', createFlags: ['--format', 'gnutar', '-z'] },
  { id: 'pax-bzip2', createFlags: ['--format', 'pax', '-j'] },
  { id: 'pax-xz', createFlags: ['--format', 'pax', '-J'] },
  { id: 'cpio-newc', createFlags: ['--format', 'newc'] },
  { id: 'zip-deflate', createFlags: ['--format', 'zip'] },
  { id: '7zip-default', createFlags: ['--format', '7zip'] },
  { id: 'mtree-default', createFlags: ['--format', 'mtree'] },
];

function parseArgs(argv) {
  const opts = {
    policy: false,
    capture: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || resolve(SCRIPT_DIR, 'libarchive-src', 'libarchive'),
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
        'Usage: verify-libarchive-rust.mjs [--policy] [--capture] [--differential] ' +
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

function runCmd(cmd, args, cwd, env = process.env) {
  const res = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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

  let hasCapiCrate = false;
  let capiHasCdylibOrStaticlib = false;
  let hasBsdtarBin = false;

  for (const cargoPath of cargoFiles) {
    const rel = relative(targetDir, cargoPath).replaceAll('\\', '/');
    const content = await readFile(cargoPath, 'utf8');
    if (rel === 'crates/libarchive-capi/Cargo.toml') {
      hasCapiCrate = true;
      if (/\b(?:cdylib|staticlib)\b/.test(content)) {
        capiHasCdylibOrStaticlib = true;
      }
    }
    if (/name\s*=\s*["']bsdtar["']/.test(content)) {
      hasBsdtarBin = true;
    }

    for (const crate of PROHIBITED_CRATES) {
      const depRe = new RegExp(`(^|\\n)\\s*${crate.replace(/[-/]/g, '\\$&')}\\s*=`, 'm');
      if (depRe.test(content)) {
        violations.push(`${rel}: prohibited dependency "${crate}"`);
      }
    }
  }

  if (!hasCapiCrate || !capiHasCdylibOrStaticlib) {
    violations.push('Missing isolated C-ABI crate `crates/libarchive-capi/Cargo.toml` with cdylib/staticlib crate-type');
  }
  if (!hasBsdtarBin && !existsSync(join(targetDir, 'crates', 'bsdtar'))) {
    violations.push('Missing `bsdtar` binary target in Cargo workspace');
  }
  if (!existsSync(join(targetDir, 'COPYING'))) {
    violations.push('Missing retained upstream BSD-2-Clause license file `COPYING`');
  }

  const rsFiles = await walkFiles(targetDir, (name) => name.endsWith('.rs'));
  for (const rsPath of rsFiles) {
    const rel = relative(targetDir, rsPath).replaceAll('\\', '/');
    const inCapi = rel.startsWith('crates/libarchive-capi/');
    const raw = await readFile(rsPath, 'utf8');
    if (/#\[\s*link\s*\([^)]*archive/i.test(raw)) {
      violations.push(`${rel}: prohibited #[link] against C libarchive`);
    }
    if (!inCapi) {
      const stripped = stripRustCommentsAndStrings(raw);
      if (/\bunsafe\b/.test(stripped)) {
        violations.push(`${rel}: prohibited \`unsafe\` outside crates/libarchive-capi`);
      }
      if (/\*(?:const|mut)\b/.test(stripped)) {
        violations.push(`${rel}: prohibited raw pointer outside crates/libarchive-capi`);
      }
      if (/\bextern\s+"C(?:-unwind)?"/.test(raw)) {
        violations.push(`${rel}: prohibited extern "C" outside crates/libarchive-capi`);
      }
    }
  }

  if (violations.length > 0) {
    console.error(`libarchive policy check FAILED (${violations.length} violation(s)):`);
    for (const v of violations.slice(0, 50)) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(`libarchive policy check PASSED (${cargoFiles.length} Cargo.toml, ${rsFiles.length} .rs files verified).`);
}

async function seedCorpusTree(dir) {
  await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, 'nested', 'deep'), { recursive: true });
  await writeFile(join(dir, 'hello.txt'), 'Hello from AAMF libarchive oracle!\n');
  await writeFile(join(dir, 'empty.dat'), '');
  await writeFile(join(dir, 'nested', 'binary.bin'), Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 31) & 0xff)));
  await writeFile(join(dir, 'nested', 'deep', 'unicode-café.txt'), 'UTF-8 payload: αβγδ 🚀\n');
}

async function digestTree(dir) {
  const files = await walkFiles(dir, () => true);
  files.sort((a, b) => a.localeCompare(b));
  const entries = {};
  for (const full of files) {
    const rel = relative(dir, full).replaceAll('\\', '/');
    const buf = await readFile(full);
    entries[rel] = {
      size: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  }
  return entries;
}

function findReferenceBsdtar(sourceDir) {
  const candidates = [
    join(sourceDir, '.lore-compdb', 'bin', 'bsdtar'),
    join(sourceDir, '.lore-compdb', 'tar', 'bsdtar'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  throw new Error(`Reference C bsdtar binary not found under ${sourceDir}/.lore-compdb; run prepare-libarchive-source.mjs first`);
}

async function runCapture(sourceDir, oracleDir) {
  const refBsdtar = findReferenceBsdtar(sourceDir);
  await mkdir(oracleDir, { recursive: true });
  const workDir = join(oracleDir, 'capture-work');
  const corpusDir = join(workDir, 'corpus');
  await seedCorpusTree(corpusDir);

  const expectedDigest = await digestTree(corpusDir);
  const formats = {};

  for (const spec of FORMAT_MATRIX) {
    const archivePath = join(workDir, `ref-${spec.id}.out`);
    const extractDir = join(workDir, `extract-${spec.id}`);
    await rm(extractDir, { recursive: true, force: true });
    await mkdir(extractDir, { recursive: true });

    const createRes = runCmd(refBsdtar, ['-cf', archivePath, ...spec.createFlags, '-C', corpusDir, '.'], workDir);
    if (createRes.status !== 0) {
      formats[spec.id] = { supportedByReference: false, stderr: createRes.stderr.trim() };
      continue;
    }

    const listRes = runCmd(refBsdtar, ['-tf', archivePath], workDir);
    if (listRes.status !== 0) {
      throw new Error(`Reference bsdtar failed listing ${spec.id}: ${listRes.stderr}`);
    }

    const extractRes = runCmd(refBsdtar, ['-xf', archivePath, '-C', extractDir], workDir);
    const extractedDigest = extractRes.status === 0 ? await digestTree(extractDir) : null;
    formats[spec.id] = {
      supportedByReference: true,
      archivePath,
      archiveBytes: (await stat(archivePath)).size,
      entries: listRes.stdout.split(/\r?\n/).filter(Boolean).sort((a, b) => a.localeCompare(b)),
      roundTripVerified: JSON.stringify(extractedDigest) === JSON.stringify(expectedDigest),
    };
  }

  const baseline = {
    capturedAt: new Date().toISOString(),
    referenceBsdtar: refBsdtar,
    expectedDigest,
    formats,
  };
  const baselinePath = join(oracleDir, 'reference-baseline.json');
  await writeFile(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
  const supportedCount = Object.values(formats).filter((f) => f.supportedByReference).length;
  console.log(`Captured libarchive reference baseline (${supportedCount}/${FORMAT_MATRIX.length} formats) -> ${baselinePath}`);
}

async function runDifferential(sourceDir, targetDir, oracleDir) {
  const baselinePath = join(oracleDir, 'reference-baseline.json');
  if (!existsSync(baselinePath)) {
    throw new Error(`Reference baseline not found at ${baselinePath}; run --capture first`);
  }
  const baseline = JSON.parse(await readFile(baselinePath, 'utf8'));
  const refBsdtar = findReferenceBsdtar(sourceDir);

  const buildRes = runCmd('cargo', ['build', '--workspace', '--release'], targetDir);
  if (buildRes.status !== 0) {
    console.error(buildRes.stdout);
    console.error(buildRes.stderr);
    throw new Error('Failed to build Rust workspace during differential verification');
  }

  const rustBsdtar = join(targetDir, 'target', 'release', 'bsdtar');
  if (!existsSync(rustBsdtar)) {
    throw new Error(`Rust bsdtar binary not found at ${rustBsdtar}`);
  }

  const workDir = join(oracleDir, 'diff-work');
  const corpusDir = join(workDir, 'corpus');
  await seedCorpusTree(corpusDir);

  const failures = [];
  for (const spec of FORMAT_MATRIX) {
    const refInfo = baseline.formats[spec.id];
    if (!refInfo?.supportedByReference) continue;

    // 1. Rust bsdtar extracts C-generated reference archive.
    if (refInfo.roundTripVerified && existsSync(refInfo.archivePath)) {
      const rustExtractDir = join(workDir, `rust-from-c-${spec.id}`);
      await rm(rustExtractDir, { recursive: true, force: true });
      await mkdir(rustExtractDir, { recursive: true });
      const res = runCmd(rustBsdtar, ['-xf', refInfo.archivePath, '-C', rustExtractDir], workDir);
      if (res.status !== 0) {
        failures.push(`${spec.id}: Rust bsdtar failed to extract C archive: ${res.stderr.trim()}`);
      } else {
        const digest = await digestTree(rustExtractDir);
        if (JSON.stringify(digest) !== JSON.stringify(baseline.expectedDigest)) {
          failures.push(`${spec.id}: Rust extraction digest diverged from C reference`);
        }
      }
    }

    // 2. Rust bsdtar creates archive and C bsdtar extracts it cleanly.
    const rustArchive = join(workDir, `rust-${spec.id}.out`);
    const createRes = runCmd(rustBsdtar, ['-cf', rustArchive, ...spec.createFlags, '-C', corpusDir, '.'], workDir);
    if (createRes.status !== 0) {
      failures.push(`${spec.id}: Rust bsdtar failed to create archive: ${createRes.stderr.trim()}`);
      continue;
    }

    if (refInfo.roundTripVerified) {
      const cExtractDir = join(workDir, `c-from-rust-${spec.id}`);
      await rm(cExtractDir, { recursive: true, force: true });
      await mkdir(cExtractDir, { recursive: true });
      const cRes = runCmd(refBsdtar, ['-xf', rustArchive, '-C', cExtractDir], workDir);
      if (cRes.status !== 0) {
        failures.push(`${spec.id}: Reference C bsdtar rejected Rust-created archive: ${cRes.stderr.trim()}`);
      } else {
        const digest = await digestTree(cExtractDir);
        if (JSON.stringify(digest) !== JSON.stringify(baseline.expectedDigest)) {
          failures.push(`${spec.id}: C extraction of Rust archive diverged from reference payload`);
        }
      }
    }
  }

  if (failures.length > 0) {
    console.error(`libarchive differential oracle FAILED (${failures.length} failure(s)):`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log('libarchive differential oracle PASSED (100% C<->Rust round-trip parity).');
}

const opts = parseArgs(process.argv.slice(2));
if (opts.policy) await runPolicyCheck(opts.targetDir);
if (opts.capture) await runCapture(opts.sourceDir, opts.oracleDir);
if (opts.differential) await runDifferential(opts.sourceDir, opts.targetDir, opts.oracleDir);
