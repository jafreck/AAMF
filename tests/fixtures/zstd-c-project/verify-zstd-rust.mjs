#!/usr/bin/env node
/**
 * Executable policy & C<->Rust interoperability acceptance harness for zstd.
 *
 * Modes:
 *   --policy        Deterministically scan AAMF_TARGET_PATH (.rs and Cargo.toml,
 *                   excluding target/) for unsafe Rust, raw pointers, FFI, and
 *                   prohibited C-wrapper / FFI crates.
 *   --differential  Run interoperable C<->Rust codec verification: standard
 *                   frames, streaming, dictionary round-trips, malformed input
 *                   error handling (no panics), and compression ratio bounds
 *                   (without requiring bit-identical compressed bytes).
 *
 * Environment variables (also overridable via CLI flags):
 *   AAMF_SOURCE_PATH  Path to C zstd source directory
 *   AAMF_TARGET_PATH  Path to Rust target workspace (defaults to cwd)
 *   AAMF_ORACLE_DIR   Optional artifact directory for differential scratch work
 *   ZSTD_C_BIN        Explicit path to reference C zstd CLI binary
 *   ZSTD_RUST_BIN     Explicit path to migrated Rust zstd CLI binary
 */

import { access, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, join, relative, resolve } from 'node:path';

const PROHIBITED_CRATES = new Set([
  'zstd',
  'zstd-sys',
  'zstd-safe',
  'lz4-sys',
  'libc',
  'bindgen',
  'cc',
]);

const SKIP_DIRS = new Set([
  'target',
  '.git',
  'node_modules',
  '.zstd-differential-work',
]);

function parseArgs(argv) {
  const opts = {
    policy: false,
    differential: false,
    targetDir: process.env.AAMF_TARGET_PATH || process.cwd(),
    sourceDir: process.env.AAMF_SOURCE_PATH || '',
    oracleDir: process.env.AAMF_ORACLE_DIR || '',
    cBin: process.env.ZSTD_C_BIN || '',
    rustBin: process.env.ZSTD_RUST_BIN || '',
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--policy') {
      opts.policy = true;
    } else if (arg === '--differential') {
      opts.differential = true;
    } else if (arg === '--target' && i + 1 < argv.length) {
      opts.targetDir = argv[++i];
    } else if (arg === '--source' && i + 1 < argv.length) {
      opts.sourceDir = argv[++i];
    } else if (arg === '--oracle-dir' && i + 1 < argv.length) {
      opts.oracleDir = argv[++i];
    } else if (arg === '--c-bin' && i + 1 < argv.length) {
      opts.cBin = argv[++i];
    } else if (arg === '--rust-bin' && i + 1 < argv.length) {
      opts.rustBin = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: verify-zstd-rust.mjs [--policy] [--differential] ' +
        '[--target <dir>] [--source <dir>] [--c-bin <path>] [--rust-bin <path>]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!opts.policy && !opts.differential) {
    throw new Error('Specify at least one mode: --policy and/or --differential');
  }

  opts.targetDir = resolve(opts.targetDir);
  if (opts.sourceDir) opts.sourceDir = resolve(opts.sourceDir);
  if (opts.oracleDir) opts.oracleDir = resolve(opts.oracleDir);
  return opts;
}

async function collectFiles(rootDir) {
  const rsFiles = [];
  const cargoTomls = [];

  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(join(dir, entry.name));
      } else if (entry.isFile()) {
        const fullPath = join(dir, entry.name);
        if (entry.name.endsWith('.rs')) {
          rsFiles.push(fullPath);
        } else if (entry.name === 'Cargo.toml') {
          cargoTomls.push(fullPath);
        }
      }
    }
  }

  await walk(rootDir);
  return { rsFiles, cargoTomls };
}

/**
 * Strip Rust comments, strings, raw strings, and character literals while
 * preserving exact 1-based line numbers. Also records any `extern "C"` /
 * `extern "C-unwind"` ABI declarations encountered outside comments/strings.
 */
function stripRustSource(source) {
  const out = [];
  const externCViolations = [];
  let line = 1;
  let i = 0;
  const len = source.length;
  let lastIdent = '';

  const isIdentStart = (ch) => /[A-Za-z_]/.test(ch);
  const isIdentChar = (ch) => /[A-Za-z0-9_]/.test(ch);

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Nested block comment
    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++;
          out.push(' ', ' ');
          i += 2;
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--;
          out.push(' ', ' ');
          i += 2;
        } else if (source[i] === '\n') {
          line++;
          out.push('\n');
          i++;
        } else {
          out.push(' ');
          i++;
        }
      }
      continue;
    }

    // Raw string literal: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === 'r' && (next === '"' || next === '#')) ||
      ((ch === 'b' || ch === 'c') && next === 'r' && i + 2 < len && (source[i + 2] === '"' || source[i + 2] === '#'))
    ) {
      let j = ch === 'r' ? i + 1 : i + 2;
      let hashes = 0;
      while (j < len && source[j] === '#') {
        hashes++;
        j++;
      }
      if (j < len && source[j] === '"') {
        const closing = '"' + '#'.repeat(hashes);
        const start = i;
        j++; // past opening quote
        while (j < len) {
          if (source.startsWith(closing, j)) {
            j += closing.length;
            break;
          }
          if (source[j] === '\n') line++;
          j++;
        }
        for (let k = start; k < j; k++) {
          out.push(source[k] === '\n' ? '\n' : ' ');
        }
        i = j;
        lastIdent = '';
        continue;
      }
    }

    // Standard / byte / C string literal: "...", b"...", c"..."
    if (ch === '"' || ((ch === 'b' || ch === 'c') && next === '"')) {
      const startLine = line;
      const isPlainString = ch === '"';
      if (!isPlainString) {
        out.push(' ');
        i++;
      }
      out.push(' ');
      i++; // past opening quote
      let literalContent = '';
      while (i < len && source[i] !== '"') {
        if (source[i] === '\\' && i + 1 < len) {
          literalContent += source[i] + source[i + 1];
          out.push(' ', source[i + 1] === '\n' ? '\n' : ' ');
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (source[i] === '\n') {
          line++;
          out.push('\n');
        } else {
          out.push(' ');
        }
        literalContent += source[i];
        i++;
      }
      if (i < len && source[i] === '"') {
        out.push(' ');
        i++;
      }
      if (isPlainString && lastIdent === 'extern' && (literalContent === 'C' || literalContent === 'C-unwind')) {
        externCViolations.push({
          line: startLine,
          message: `prohibited extern "${literalContent}" ABI declaration`,
        });
      }
      lastIdent = '';
      continue;
    }

    // Character literal (distinguished from Rust lifetimes like 'a / 'static)
    if (ch === '\'' || (ch === 'b' && next === '\'')) {
      const quotePos = ch === '\'' ? i : i + 1;
      const afterQuote = quotePos + 1;
      let endPos = -1;
      if (afterQuote < len && source[afterQuote] === '\\') {
        let j = afterQuote + 2;
        while (j < len && j - afterQuote <= 12 && source[j] !== '\n') {
          if (source[j] === '\'') {
            endPos = j + 1;
            break;
          }
          j++;
        }
      } else if (afterQuote + 1 < len && source[afterQuote] !== '\'' && source[afterQuote] !== '\n' && source[afterQuote + 1] === '\'') {
        endPos = afterQuote + 2;
      }
      if (endPos !== -1) {
        for (let k = i; k < endPos; k++) out.push(' ');
        i = endPos;
        lastIdent = '';
        continue;
      }
    }

    if (ch === '\n') {
      line++;
      out.push('\n');
      i++;
      continue;
    }

    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentChar(source[j])) j++;
      const ident = source.slice(i, j);
      lastIdent = ident;
      out.push(ident);
      i = j;
      continue;
    }

    if (!/\s/.test(ch)) {
      lastIdent = '';
    }
    out.push(ch);
    i++;
  }

  return { cleaned: out.join(''), externCViolations };
}

function lineNumberAtOffset(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function checkRustFile(relPath, source) {
  const violations = [];
  const { cleaned, externCViolations } = stripRustSource(source);

  for (const v of externCViolations) {
    violations.push({ file: relPath, line: v.line, message: v.message });
  }

  const patterns = [
    {
      re: /\bunsafe\s*(?:\{|fn\b|impl\b|trait\b|extern\b|static\b|mod\b)/g,
      message: 'prohibited `unsafe` Rust construct',
    },
    {
      re: /#!?\[\s*allow\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]/g,
      message: 'prohibited `allow(unsafe_code)` attribute',
    },
    {
      re: /\*\s*(?:const|mut)\b/g,
      message: 'prohibited raw pointer type (`*const` / `*mut`)',
    },
    {
      re: /\bcore\s*::\s*ffi\b/g,
      message: 'prohibited FFI import/usage (`std::ffi` / `core::ffi`)',
    },
    {
      re: /\bcore\s*::\s*\{[^}]*\bffi\b[^}]*\}/g,
      message: 'prohibited FFI import/usage (`std::ffi` / `core::ffi`)',
    },
  ];

  for (const { re, message } of patterns) {
    let match;
    while ((match = re.exec(cleaned)) !== null) {
      violations.push({
        file: relPath,
        line: lineNumberAtOffset(cleaned, match.index),
        message,
      });
    }
  }

  // Allow pure safe Rust OS string types (`std::ffi::OsStr`, `std::ffi::OsString`)
  // used by `std::env::args_os()` / `Path`, while rejecting all C FFI items under `std::ffi`.
  const SAFE_STD_FFI_ITEM_RE = /^(?:OsStr|OsString)(?:\s+as\s+[A-Za-z_][A-Za-z0-9_]*)?$/;
  const isSafeStdFfiSuffix = (afterFfi) => {
    const single = afterFfi.match(/^\s*::\s*([A-Za-z_][A-Za-z0-9_]*)\b/);
    if (single) {
      return single[1] === 'OsStr' || single[1] === 'OsString';
    }
    const group = afterFfi.match(/^\s*::\s*\{([^}]*)\}/);
    if (group) {
      const items = group[1].split(',').map(s => s.trim()).filter(Boolean);
      return items.length > 0 && items.every(item => SAFE_STD_FFI_ITEM_RE.test(item));
    }
    return false;
  };

  const stdFfiRe = /\bstd\s*::\s*ffi\b/g;
  let stdFfiMatch;
  while ((stdFfiMatch = stdFfiRe.exec(cleaned)) !== null) {
    const afterFfi = cleaned.slice(stdFfiMatch.index + stdFfiMatch[0].length);
    if (!isSafeStdFfiSuffix(afterFfi)) {
      violations.push({
        file: relPath,
        line: lineNumberAtOffset(cleaned, stdFfiMatch.index),
        message: 'prohibited FFI import/usage (`std::ffi` / `core::ffi`)',
      });
    }
  }

  const stdGroupedFfiRe = /\bstd\s*::\s*\{([^}]*\bffi\b[^}]*)\}/g;
  let groupedMatch;
  while ((groupedMatch = stdGroupedFfiRe.exec(cleaned)) !== null) {
    const inner = groupedMatch[1];
    const ffiInGroupRe = /\bffi\b/g;
    let innerMatch;
    while ((innerMatch = ffiInGroupRe.exec(inner)) !== null) {
      const afterFfi = inner.slice(innerMatch.index + innerMatch[0].length);
      if (!isSafeStdFfiSuffix(afterFfi)) {
        violations.push({
          file: relPath,
          line: lineNumberAtOffset(cleaned, groupedMatch.index),
          message: 'prohibited FFI import/usage (`std::ffi` / `core::ffi`)',
        });
        break;
      }
    }
  }

  return violations;
}

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '\'' && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquoteTomlKey(raw) {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith('\'') && trimmed.endsWith('\''))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function classifyCargoSection(header) {
  const trimmed = header.trim();
  // Match [dependencies], [dev-dependencies], [build-dependencies],
  // [workspace.dependencies], [target.*.dependencies], and subtables like [dependencies.zstd-sys].
  const depTableRe = /^(?:(?:workspace|target\.[^.\]]+(?:\.[^.\]]+)*)\.)?(?:dev-|build-)?dependencies(?:\.(.+))?$/;
  const match = depTableRe.exec(trimmed);
  if (!match) return { isDepSection: false, subCrate: undefined };
  const subCrate = match[1] ? unquoteTomlKey(match[1].split('.')[0]) : undefined;
  return { isDepSection: true, subCrate };
}

function checkCargoToml(relPath, content) {
  const violations = [];
  const lines = content.split(/\r?\n/);
  let inDepSection = false;
  let inDepSubtable = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const raw = stripTomlComment(lines[idx]).trim();
    if (!raw) continue;

    // Section header: [foo] or [[foo]]
    const headerMatch = /^\[{1,2}\s*([^\]]+?)\s*\]{1,2}$/.exec(raw);
    if (headerMatch) {
      const { isDepSection, subCrate } = classifyCargoSection(headerMatch[1]);
      inDepSection = isDepSection;
      inDepSubtable = Boolean(subCrate);
      if (subCrate && PROHIBITED_CRATES.has(subCrate)) {
        violations.push({
          file: relPath,
          line: lineNo,
          message: `prohibited dependency crate "${subCrate}"`,
        });
      }
      continue;
    }

    if (!inDepSection) continue;

    const kvMatch = /^("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(raw);
    if (!kvMatch) continue;
    const key = unquoteTomlKey(kvMatch[1]);
    const value = kvMatch[2].trim();

    if (!inDepSubtable && PROHIBITED_CRATES.has(key)) {
      violations.push({
        file: relPath,
        line: lineNo,
        message: `prohibited dependency crate "${key}"`,
      });
      continue;
    }

    // Check renamed crate via `package = "zstd-sys"` in either subtable or inline table
    const pkgMatch = /\bpackage\s*=\s*["']([^"']+)["']/.exec(value);
    if (pkgMatch && PROHIBITED_CRATES.has(pkgMatch[1])) {
      violations.push({
        file: relPath,
        line: lineNo,
        message: `prohibited renamed dependency crate "${pkgMatch[1]}" (aliased as "${key}")`,
      });
    } else if (inDepSubtable && key === 'package') {
      const valPkg = unquoteTomlKey(value);
      if (PROHIBITED_CRATES.has(valPkg)) {
        violations.push({
          file: relPath,
          line: lineNo,
          message: `prohibited dependency package "${valPkg}"`,
        });
      }
    }
  }

  return violations;
}

async function runPolicyCheck(targetDir) {
  try {
    const info = await stat(targetDir);
    if (!info.isDirectory()) {
      throw new Error(`Target path is not a directory: ${targetDir}`);
    }
  } catch (err) {
    console.error(`Policy check failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }

  const { rsFiles, cargoTomls } = await collectFiles(targetDir);
  if (rsFiles.length === 0 && cargoTomls.length === 0) {
    console.error(`Policy check failed: no .rs or Cargo.toml files found under ${targetDir}`);
    return false;
  }

  const violations = [];
  for (const rsPath of rsFiles) {
    const source = await readFile(rsPath, 'utf8');
    violations.push(...checkRustFile(relative(targetDir, rsPath), source));
  }
  for (const cargoPath of cargoTomls) {
    const content = await readFile(cargoPath, 'utf8');
    violations.push(...checkCargoToml(relative(targetDir, cargoPath), content));
  }

  if (violations.length > 0) {
    console.error(
      `Policy check failed with ${violations.length} violation(s) across ` +
      `${rsFiles.length} .rs file(s) and ${cargoTomls.length} Cargo.toml file(s):`,
    );
    for (const v of violations) {
      console.error(`  - ${v.file}:${v.line}: ${v.message}`);
    }
    return false;
  }

  console.log(
    `Policy check passed: scanned ${rsFiles.length} .rs file(s) and ` +
    `${cargoTomls.length} Cargo.toml file(s) under ${targetDir} (0 violations).`,
  );
  return true;
}

async function isExecutable(filePath) {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(binaryName) {
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, binaryName);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function resolveCBinary(opts) {
  const candidates = [
    opts.cBin,
    opts.sourceDir ? join(opts.sourceDir, 'programs', 'zstd') : '',
    opts.sourceDir ? join(opts.sourceDir, 'zstd') : '',
    opts.sourceDir ? join(opts.sourceDir, '.lore-compdb', 'programs', 'zstd') : '',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  const onPath = await findOnPath('zstd');
  if (onPath) return onPath;
  throw new Error(
    `Reference C zstd binary not found (checked: ${[...candidates, 'PATH:zstd'].join(', ')}). ` +
    'Set ZSTD_C_BIN or build the reference zstd binary.',
  );
}

async function resolveRustBinary(opts) {
  const candidates = [
    opts.rustBin,
    join(opts.targetDir, 'target', 'release', 'zstd'),
    join(opts.targetDir, 'target', 'debug', 'zstd'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }

  // Attempt to build if Cargo.toml exists
  const cargoToml = join(opts.targetDir, 'Cargo.toml');
  try {
    await stat(cargoToml);
    const build = spawnSync('cargo', ['build'], {
      cwd: opts.targetDir,
      encoding: 'utf8',
    });
    if (build.status === 0) {
      for (const candidate of candidates) {
        if (await isExecutable(candidate)) return candidate;
      }
    }
  } catch {
    // Cargo.toml missing; fall through to explicit error
  }

  throw new Error(
    `Migrated Rust zstd binary not found (checked: ${candidates.join(', ')}). ` +
    'Set ZSTD_RUST_BIN or ensure `cargo build` produces target/{debug,release}/zstd.',
  );
}

function runBin(bin, args, inputBuffer) {
  const res = spawnSync(bin, args, {
    input: inputBuffer,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return {
    status: res.status,
    signal: res.signal,
    stdout: Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || ''),
    stderr: Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr || ''),
  };
}

function assertSuccess(label, result) {
  if (result.status !== 0 || result.signal !== null) {
    throw new Error(
      `${label} failed (status=${result.status}, signal=${result.signal}): ${result.stderr.trim()}`,
    );
  }
}

function makePrngBytes(size, seed = 0x12345678) {
  const buf = Buffer.alloc(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 24) & 0xff;
  }
  return buf;
}

function makeRepetitivePayload(targetBytes) {
  const unit = Buffer.from(
    '{"id":42,"service":"zstd-oracle","status":"ok","payload":"the quick brown fox jumps over the lazy dog"}\n',
    'utf8',
  );
  const chunks = [];
  let total = 0;
  while (total < targetBytes) {
    chunks.push(unit);
    total += unit.length;
  }
  return Buffer.concat(chunks).subarray(0, targetBytes);
}

async function runDifferentialCheck(opts) {
  const cBin = await resolveCBinary(opts);
  const rustBin = await resolveRustBinary(opts);
  const workDir = opts.oracleDir
    ? join(opts.oracleDir, `zstd-diff-${process.pid}-${Date.now()}`)
    : join(opts.targetDir, `.zstd-differential-work-${process.pid}-${Date.now()}`);

  await mkdir(workDir, { recursive: true });

  try {
    const fixtures = [
      { name: 'empty', data: Buffer.alloc(0) },
      { name: 'small-ascii', data: Buffer.from('hello zstd interoperability!\n', 'utf8') },
      { name: 'repetitive-64k', data: makeRepetitivePayload(64 * 1024) },
      { name: 'incompressible-64k', data: makePrngBytes(64 * 1024) },
      { name: 'multiblock-256k', data: Buffer.concat([makeRepetitivePayload(128 * 1024), makePrngBytes(128 * 1024, 0x9e3779b9)]) },
    ];

    const levels = ['1', '3', '9'];

    // 1. Standard frame round-trips (C->Rust, Rust->C, Rust->Rust) & compression ratio bounds
    for (const fixture of fixtures) {
      const inPath = join(workDir, `${fixture.name}.bin`);
      await writeFile(inPath, fixture.data);

      for (const level of levels) {
        const cZst = join(workDir, `${fixture.name}.c-l${level}.zst`);
        const rZst = join(workDir, `${fixture.name}.r-l${level}.zst`);
        const rOutFromC = join(workDir, `${fixture.name}.c2r-l${level}.out`);
        const cOutFromR = join(workDir, `${fixture.name}.r2c-l${level}.out`);

        assertSuccess(
          `C compress (${fixture.name}, -${level})`,
          runBin(cBin, [`-${level}`, '-f', '-q', inPath, '-o', cZst]),
        );
        assertSuccess(
          `Rust decompress C frame (${fixture.name}, -${level})`,
          runBin(rustBin, ['-d', '-f', '-q', cZst, '-o', rOutFromC]),
        );
        const decodedByRust = await readFile(rOutFromC);
        if (!decodedByRust.equals(fixture.data)) {
          throw new Error(`C->Rust round-trip mismatch for ${fixture.name} at level ${level}`);
        }

        assertSuccess(
          `Rust compress (${fixture.name}, -${level})`,
          runBin(rustBin, [`-${level}`, '-f', '-q', inPath, '-o', rZst]),
        );
        assertSuccess(
          `C decompress Rust frame (${fixture.name}, -${level})`,
          runBin(cBin, ['-d', '-f', '-q', rZst, '-o', cOutFromR]),
        );
        const decodedByC = await readFile(cOutFromR);
        if (!decodedByC.equals(fixture.data)) {
          throw new Error(`Rust->C round-trip mismatch for ${fixture.name} at level ${level}`);
        }

        // Compression ratio check (without requiring bit-identical compressed output)
        if (fixture.name === 'repetitive-64k' && level === '3') {
          const cCompressed = await readFile(cZst);
          const rCompressed = await readFile(rZst);
          const maxAllowed = Math.max(cCompressed.length * 3 + 1024, Math.floor(fixture.data.length * 0.5));
          if (rCompressed.length >= fixture.data.length || rCompressed.length > maxAllowed) {
            throw new Error(
              `Rust compression ratio out of bounds on ${fixture.name}: ` +
              `rust=${rCompressed.length}B, c=${cCompressed.length}B, raw=${fixture.data.length}B, maxAllowed=${maxAllowed}B`,
            );
          }
        }
      }

      // Rust->Rust round-trip
      const rSelfZst = join(workDir, `${fixture.name}.r-l3.zst`);
      const rSelfOut = join(workDir, `${fixture.name}.r2r.out`);
      assertSuccess(
        `Rust decompress own frame (${fixture.name})`,
        runBin(rustBin, ['-d', '-f', '-q', rSelfZst, '-o', rSelfOut]),
      );
      if (!(await readFile(rSelfOut)).equals(fixture.data)) {
        throw new Error(`Rust->Rust round-trip mismatch for ${fixture.name}`);
      }
    }

    // 2. Streaming stdin -> stdout interoperability
    const streamPayload = makeRepetitivePayload(96 * 1024);
    const cStreamComp = runBin(cBin, ['-c', '-3', '-q'], streamPayload);
    assertSuccess('C stream compress', cStreamComp);
    const rStreamDecomp = runBin(rustBin, ['-d', '-c', '-q'], cStreamComp.stdout);
    assertSuccess('Rust stream decompress C', rStreamDecomp);
    if (!rStreamDecomp.stdout.equals(streamPayload)) {
      throw new Error('C->Rust streaming round-trip mismatch');
    }

    const rStreamComp = runBin(rustBin, ['-c', '-3', '-q'], streamPayload);
    assertSuccess('Rust stream compress', rStreamComp);
    const cStreamDecomp = runBin(cBin, ['-d', '-c', '-q'], rStreamComp.stdout);
    assertSuccess('C stream decompress Rust', cStreamDecomp);
    if (!cStreamDecomp.stdout.equals(streamPayload)) {
      throw new Error('Rust->C streaming round-trip mismatch');
    }

    // 3. Dictionary compression / decompression interoperability
    const dictDir = join(workDir, 'dict-samples');
    await mkdir(dictDir, { recursive: true });
    const samplePaths = [];
    for (let s = 0; s < 16; s++) {
      const samplePath = join(dictDir, `sample-${s}.json`);
      await writeFile(
        samplePath,
        `{"record":${s},"service":"zstd-dict-check","region":"us-west-2","payload":"shared dictionary prefix value ${s * 17}"}\n`.repeat(8),
        'utf8',
      );
      samplePaths.push(samplePath);
    }
    const dictPath = join(workDir, 'test.dict');
    const trainRes = runBin(cBin, ['--train', '-q', '-o', dictPath, ...samplePaths]);
    if (trainRes.status !== 0) {
      // Fallback to a raw dictionary file if --train is unavailable in the reference binary
      await writeFile(dictPath, makeRepetitivePayload(8 * 1024));
    }

    const dictInput = Buffer.from(
      '{"record":999,"service":"zstd-dict-check","region":"us-west-2","payload":"shared dictionary prefix value 12345"}\n'.repeat(12),
      'utf8',
    );
    const dictInPath = join(workDir, 'dict-input.json');
    const cDictZst = join(workDir, 'dict-c.zst');
    const rDictZst = join(workDir, 'dict-r.zst');
    const rDictOut = join(workDir, 'dict-c2r.out');
    const cDictOut = join(workDir, 'dict-r2c.out');
    await writeFile(dictInPath, dictInput);

    assertSuccess(
      'C dictionary compress',
      runBin(cBin, ['-D', dictPath, '-3', '-f', '-q', dictInPath, '-o', cDictZst]),
    );
    assertSuccess(
      'Rust dictionary decompress C frame',
      runBin(rustBin, ['-D', dictPath, '-d', '-f', '-q', cDictZst, '-o', rDictOut]),
    );
    if (!(await readFile(rDictOut)).equals(dictInput)) {
      throw new Error('C->Rust dictionary round-trip mismatch');
    }

    assertSuccess(
      'Rust dictionary compress',
      runBin(rustBin, ['-D', dictPath, '-3', '-f', '-q', dictInPath, '-o', rDictZst]),
    );
    assertSuccess(
      'C dictionary decompress Rust frame',
      runBin(cBin, ['-D', dictPath, '-d', '-f', '-q', rDictZst, '-o', cDictOut]),
    );
    if (!(await readFile(cDictOut)).equals(dictInput)) {
      throw new Error('Rust->C dictionary round-trip mismatch');
    }

    // 4. Malformed input resilience (clean non-zero exit, no panic / crash signal)
    const validChecked = runBin(cBin, ['-c', '--check', '-3', '-q'], Buffer.from('checksummed zstd frame payload\n'.repeat(16), 'utf8'));
    assertSuccess('C checksummed frame generation', validChecked);
    const corrupted = Buffer.from(validChecked.stdout);
    if (corrupted.length > 6) {
      corrupted[corrupted.length - 2] ^= 0xff;
    }

    const malformedCases = [
      { name: 'invalid-magic', data: Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]) },
      { name: 'truncated-frame', data: validChecked.stdout.subarray(0, Math.max(4, Math.floor(validChecked.stdout.length / 2))) },
      { name: 'corrupted-checksum', data: corrupted },
      { name: 'single-byte', data: Buffer.from([0x28]) },
    ];

    for (const tc of malformedCases) {
      const res = runBin(rustBin, ['-d', '-c', '-q'], tc.data);
      if (res.signal !== null) {
        throw new Error(`Rust decompressor crashed with signal ${res.signal} on malformed input "${tc.name}"`);
      }
      if (/panicked at|SIGSEGV|SIGABRT|stack overflow/i.test(res.stderr)) {
        throw new Error(`Rust decompressor panicked on malformed input "${tc.name}": ${res.stderr.trim()}`);
      }
      if (res.status === 0) {
        throw new Error(`Rust decompressor unexpectedly accepted malformed input "${tc.name}" (exit 0)`);
      }
    }

    console.log(
      `Differential check passed: C (${cBin}) <-> Rust (${rustBin}) verified across ` +
      `${fixtures.length} frame fixture(s), streaming, dictionary round-trips, ` +
      `compression ratio bounds, and ${malformedCases.length} malformed input case(s).`,
    );
    return true;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let ok = true;

  if (opts.policy) {
    const policyOk = await runPolicyCheck(opts.targetDir);
    if (!policyOk) ok = false;
  }

  if (opts.differential) {
    try {
      const diffOk = await runDifferentialCheck(opts);
      if (!diffOk) ok = false;
    } catch (err) {
      console.error(`Differential check failed: ${err instanceof Error ? err.message : String(err)}`);
      ok = false;
    }
  }

  process.exit(ok ? 0 : 1);
}

await main();
